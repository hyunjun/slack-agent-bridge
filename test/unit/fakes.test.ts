import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildChildEnv } from '../../src/adapters/env.ts';
import { FILE_NAME_LIMIT, fileProblem, outgoingProblem } from '../../src/core/cards.ts';
import { neutralizeMarkdown } from '../../src/core/markdown-safety.ts';
import {
  ACTIONS,
  cardMessage,
  helpText,
  mentionPrefix,
  notices,
  PROJECTS_OFFERED,
  projectChoiceCard,
  projectsText,
  statusText,
  versionText,
  withMention,
} from '../../src/core/render.ts';
import {
  type AgentEvent,
  type ApprovalRecord,
  type Button,
  CARD_LIMITS,
  type Card,
  type ChoiceRecord,
  MARKDOWN_LIMIT,
  type Outgoing,
  type PermissionDecision,
  type PermissionRequest,
  type SessionRecord,
} from '../../src/core/types.ts';
import {
  type AgentDriver,
  type AgentSession,
  type AwakePort,
  ChatError,
  type ChatErrorCode,
  type Clock,
  type DriverHost,
  type PendingPost,
  type ProcessPort,
  type SessionSpec,
  type Store,
} from '../../src/ports.ts';
import { CLOCK_EPOCH_MS, ManualClock, settle } from '../fakes/clock.ts';
import { type ChatMessage, FakeChat } from '../fakes/fake-chat.ts';
import {
  answerTurn,
  eachSend,
  endTurn,
  FakeDriver,
  ignoresInterrupt,
  oneApproval,
  permissionRequest,
  plainAnswer,
  replay,
  runsUntilInterrupted,
  type Script,
  type SentMessage,
} from '../fakes/fake-driver.ts';
import { FakeAwake, FakeProcesses } from '../fakes/fake-system.ts';
import { CounterIds } from '../fakes/ids.ts';
import { CLAIM_MEMORY_MS, MemoryStore, type StoreMethod } from '../fakes/memory-store.ts';

// The fakes carry every scenario test of the core, so their own rules are pinned here: what they
// refuse, what they record, and in which order things happen.

/** No test here waits for real time; a test that hangs is a bug and fails fast. */
const SUITE = { timeout: 10_000 };

const CHANNEL = 'C0000000002';
const OTHER_CHANNEL = 'C0000000005';

/** The owner of the bridge under test: the one user a message may mention. */
const OWNER = 'U0000000001';
/** Somebody else in the workspace, whom nothing the bridge posts may mention. */
const STRANGER = 'U0000000009';

/** The single element of a list that must have exactly one. */
function only<T>(list: readonly T[]): T {
  assert.equal(list.length, 1, `expected exactly one element, got ${list.length}`);
  return list[0] as T;
}

// ============================================================================= ManualClock

describe('ManualClock', SUITE, () => {
  it('starts at a fixed epoch and moves only when advanced', () => {
    const clock = new ManualClock();
    assert.equal(clock.now(), CLOCK_EPOCH_MS);
    clock.advance(1500);
    assert.equal(clock.now(), CLOCK_EPOCH_MS + 1500);
    assert.equal(new ManualClock(42).now(), 42);
  });

  it('fires due timers in time order, not in the order they were scheduled', () => {
    const clock = new ManualClock();
    const fired: string[] = [];
    clock.after(300, () => fired.push('late'));
    clock.after(100, () => fired.push('early'));
    clock.after(200, () => fired.push('middle'));
    clock.advance(300);
    assert.deepEqual(fired, ['early', 'middle', 'late']);
  });

  it('fires timers due at the same instant in the order they were scheduled', () => {
    const clock = new ManualClock();
    const fired: string[] = [];
    clock.after(100, () => fired.push('first'));
    clock.after(100, () => fired.push('second'));
    clock.advance(100);
    assert.deepEqual(fired, ['first', 'second']);
  });

  it('does not fire a timer before its time and fires it exactly when due', () => {
    const clock = new ManualClock();
    let fired = 0;
    clock.after(100, () => {
      fired += 1;
    });
    clock.advance(99);
    assert.equal(fired, 0);
    clock.advance(1);
    assert.equal(fired, 1);
    clock.advance(1000);
    assert.equal(fired, 1, 'a timer fires once');
  });

  it('shows a running timer the time it was due, then lands on the end of the window', () => {
    const clock = new ManualClock();
    const seen: number[] = [];
    clock.after(100, () => seen.push(clock.now() - CLOCK_EPOCH_MS));
    clock.after(250, () => seen.push(clock.now() - CLOCK_EPOCH_MS));
    clock.advance(1000);
    assert.deepEqual(seen, [100, 250]);
    assert.equal(clock.now(), CLOCK_EPOCH_MS + 1000);
  });

  it('fires a timer scheduled by a firing timer when it is due inside the window', () => {
    const clock = new ManualClock();
    const fired: string[] = [];
    clock.after(100, () => {
      fired.push('outer');
      clock.after(50, () => fired.push('nested'));
    });
    clock.after(200, () => fired.push('later'));
    clock.advance(200);
    assert.deepEqual(fired, ['outer', 'nested', 'later']);
  });

  it('keeps a nested timer waiting when it is due after the window', () => {
    const clock = new ManualClock();
    const fired: string[] = [];
    clock.after(100, () => {
      clock.after(500, () => fired.push('nested'));
    });
    clock.advance(599);
    assert.deepEqual(fired, []);
    assert.equal(clock.pending(), 1);
    clock.advance(1);
    assert.deepEqual(fired, ['nested']);
  });

  it('does not fire a cancelled timer', () => {
    const clock = new ManualClock();
    let fired = 0;
    const cancel = clock.after(100, () => {
      fired += 1;
    });
    cancel();
    clock.advance(1000);
    assert.equal(fired, 0);
    assert.equal(clock.pending(), 0);
  });

  it('lets a firing timer cancel a later one', () => {
    const clock = new ManualClock();
    const fired: string[] = [];
    const cancelLate = clock.after(200, () => fired.push('late'));
    clock.after(100, () => {
      fired.push('early');
      cancelLate();
    });
    clock.advance(1000);
    assert.deepEqual(fired, ['early']);
  });

  it('lets a firing timer cancel another one due at the same instant', () => {
    const clock = new ManualClock();
    const fired: string[] = [];
    let cancelSecond: () => void = () => {};
    clock.after(100, () => {
      fired.push('first');
      cancelSecond();
    });
    cancelSecond = clock.after(100, () => fired.push('second'));
    clock.advance(100);
    assert.deepEqual(fired, ['first']);
    assert.equal(clock.pending(), 0);
  });

  it('ignores a cancel after the timer fired', () => {
    const clock = new ManualClock();
    const cancel = clock.after(100, () => {});
    clock.after(200, () => {});
    clock.advance(100);
    cancel();
    assert.equal(clock.pending(), 1, 'the other timer is untouched');
  });

  it('reports how many timers are waiting', () => {
    const clock = new ManualClock();
    assert.equal(clock.pending(), 0);
    clock.after(100, () => {});
    clock.after(200, () => {});
    assert.equal(clock.pending(), 2);
    clock.advance(100);
    assert.equal(clock.pending(), 1);
  });

  it('refuses a negative or non-finite delay', () => {
    const clock = new ManualClock();
    for (const delay of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => clock.after(delay, () => {}), RangeError, String(delay));
    }
    assert.throws(() => clock.advance(-1), RangeError);
    assert.equal(clock.pending(), 0);
  });

  it('refuses to advance from inside a timer', () => {
    const clock = new ManualClock();
    clock.after(100, () => clock.advance(1));
    assert.throws(() => clock.advance(100), /already advancing/);
  });

  it('lets an exception from a timer through and stays usable', () => {
    const clock = new ManualClock();
    let fired = 0;
    clock.after(100, () => {
      throw new Error('timer failed');
    });
    clock.after(200, () => {
      fired += 1;
    });
    assert.throws(() => clock.advance(500), /timer failed/);
    clock.advance(500);
    assert.equal(fired, 1);
  });

  it('stops a timer that reschedules itself without delay', () => {
    const clock = new ManualClock();
    const again = (): void => {
      clock.after(0, again);
    };
    clock.after(0, again);
    assert.throws(() => clock.advance(0), /more than 100000 timers/);
  });

  it('advance leaves promise callbacks for later, so their timers land after the window', async () => {
    const clock = new ManualClock();
    const fired: number[] = [];
    clock.after(1000, () => {
      Promise.resolve().then(() => clock.after(1000, () => fired.push(clock.now() - CLOCK_EPOCH_MS)));
    });
    clock.advance(5000);
    await settle();
    assert.deepEqual(fired, []);
    assert.equal(clock.pending(), 1, 'scheduled at 6000, one second after the end of the window');
  });

  it('advanceAndSettle runs promise callbacks between timers, so their timers land where they belong', async () => {
    const clock = new ManualClock();
    const fired: number[] = [];
    clock.after(1000, () => {
      Promise.resolve().then(() => clock.after(1000, () => fired.push(clock.now() - CLOCK_EPOCH_MS)));
    });
    await clock.advanceAndSettle(5000);
    assert.deepEqual(fired, [2000]);
    assert.equal(clock.now(), CLOCK_EPOCH_MS + 5000);
    assert.equal(clock.pending(), 0);
  });

  it('advanceAndSettle first lets work that is already queued schedule its timers', async () => {
    const clock = new ManualClock();
    let fired = 0;
    Promise.resolve().then(() =>
      clock.after(10, () => {
        fired += 1;
      }),
    );
    await clock.advanceAndSettle(10);
    assert.equal(fired, 1);
  });

  it('advanceAndSettle refuses to run while another advance is in progress', async () => {
    const clock = new ManualClock();
    clock.after(10, () => {});
    const first = clock.advanceAndSettle(10);
    const second = clock.advanceAndSettle(10);
    await assert.rejects(second, /already advancing/);
    await first;
    assert.equal(clock.now(), CLOCK_EPOCH_MS + 10, 'the refused advance moved nothing');
  });

  it('advanceAndSettle lets promise callbacks of the last timer run before it returns', async () => {
    const clock = new ManualClock();
    const seen: string[] = [];
    clock.after(100, () => {
      Promise.resolve()
        .then(() => seen.push('first'))
        .then(() => seen.push('second'));
    });
    await clock.advanceAndSettle(100);
    assert.deepEqual(seen, ['first', 'second']);
  });

  it('is a Clock', () => {
    const clock: Clock = new ManualClock();
    assert.equal(clock.now(), CLOCK_EPOCH_MS);
  });
});

describe('ManualClock soon and settle', SUITE, () => {
  it('runs a soon callback on the next turn of the event loop, whatever the fake time does', async () => {
    const clock = new ManualClock();
    const seen: number[] = [];
    clock.soon(() => seen.push(clock.now() - CLOCK_EPOCH_MS));
    assert.deepEqual(seen, [], 'not inside the call');
    clock.advance(60_000);
    assert.deepEqual(seen, [], 'an advance returns before the loop turns');
    assert.equal(clock.pending(), 0, 'it is no timer');

    await settle();
    assert.deepEqual(seen, [60_000], 'it ran without any further advance');
  });

  it('runs a soon callback after every promise callback that is already queued', async () => {
    const clock = new ManualClock();
    const order: string[] = [];
    clock.soon(() => order.push('soon'));
    Promise.resolve()
      .then(() => order.push('promise'))
      .then(() => order.push('the promise it queued'));
    await settle();
    assert.deepEqual(order, ['promise', 'the promise it queued', 'soon']);
  });

  it('runs soon callbacks in the order they were handed in', async () => {
    const clock = new ManualClock();
    const other = new ManualClock();
    const order: string[] = [];
    clock.soon(() => order.push('first'));
    other.soon(() => order.push('second, on another clock'));
    clock.soon(() => order.push('third'));
    await settle();
    assert.deepEqual(order, ['first', 'second, on another clock', 'third']);
  });

  it('settle waits for a soon callback that a promise callback hands in after settle was called', async () => {
    const clock = new ManualClock();
    const order: string[] = [];
    Promise.resolve().then(() => clock.soon(() => order.push('soon')));
    await settle();
    assert.deepEqual(order, ['soon'], 'one turn of the loop would have returned before it');
  });

  it('settle waits for what a soon callback sets in motion: promises, and more soon callbacks', async () => {
    const clock = new ManualClock();
    const order: string[] = [];
    clock.soon(() => {
      order.push('soon');
      Promise.resolve()
        .then(() => order.push('its promise'))
        .then(() =>
          clock.soon(() => {
            order.push('the soon of its promise');
            clock.soon(() => order.push('and the one after'));
          }),
        );
    });
    await settle();
    assert.deepEqual(order, ['soon', 'its promise', 'the soon of its promise', 'and the one after']);
  });

  it('settle does not wait for a timer of the clock', async () => {
    const clock = new ManualClock();
    let fired = 0;
    clock.after(1, () => {
      fired += 1;
    });
    await settle();
    assert.equal(fired, 0, 'only an advance fires a timer');
    assert.equal(clock.pending(), 1);
  });

  it('settle gives up on soon callbacks that keep handing in new ones', async () => {
    const clock = new ManualClock();
    let stopped = false;
    const again = (): void => {
      if (!stopped) clock.soon(again);
    };
    clock.soon(again);
    try {
      await assert.rejects(settle(), /soon callbacks kept handing in new ones for 10000 turns/);
    } finally {
      // Whatever became of the assertion, the callbacks must not go on for ever.
      stopped = true;
    }
    await settle();
  });

  it('advanceAndSettle runs soon callbacks between timers, so their timers land where they belong', async () => {
    const clock = new ManualClock();
    const fired: number[] = [];
    clock.after(1000, () => {
      clock.soon(() => clock.after(1000, () => fired.push(clock.now() - CLOCK_EPOCH_MS)));
    });
    await clock.advanceAndSettle(5000);
    assert.deepEqual(fired, [2000]);
    assert.equal(clock.pending(), 0);
  });

  it('refuses a soon callback that is not a function', () => {
    const clock = new ManualClock();
    assert.throws(() => clock.soon(undefined as unknown as () => void), TypeError);
  });
});

describe('ManualClock sleep', SUITE, () => {
  const HOUR = 60 * 60 * 1000;

  /** A clock with three timers, due 100, 200 and 5000 ms after its start, that say when they fired. */
  function threeTimers(): { clock: ManualClock; fired: [name: string, at: number][] } {
    const clock = new ManualClock();
    const fired: [name: string, at: number][] = [];
    for (const [name, delay] of [
      ['second', 200],
      ['first', 100],
      ['third', 5000],
    ] as const) {
      clock.after(delay, () => fired.push([name, clock.now() - CLOCK_EPOCH_MS]));
    }
    return { clock, fired };
  }

  it('fire: the time jumps, then every due timer fires in due order and sees the time after the jump', () => {
    const { clock, fired } = threeTimers();
    clock.advance(50);
    clock.sleep(1000, 'fire');
    assert.equal(clock.now(), CLOCK_EPOCH_MS + 1050);
    assert.deepEqual(fired, [
      ['first', 1050],
      ['second', 1050],
    ]);
    assert.equal(clock.pending(), 1, 'a timer that is not due yet goes on waiting');

    clock.advance(3949);
    assert.equal(fired.length, 2);
    clock.advance(1);
    assert.deepEqual(fired[2], ['third', 5000], 'it kept counting through the sleep');
  });

  it('fire: a timer that falls due exactly at the end of the sleep fires', () => {
    const { clock, fired } = threeTimers();
    clock.sleep(100, 'fire');
    assert.deepEqual(fired, [['first', 100]]);
  });

  it('fire: a firing timer can cancel one that is due, and one it sets with no delay fires too', () => {
    const clock = new ManualClock();
    const fired: string[] = [];
    let cancelSecond: () => void = () => {};
    clock.after(100, () => {
      fired.push('first');
      cancelSecond();
      clock.after(0, () => fired.push('set by the first, due at once'));
      clock.after(1, () => fired.push('set by the first, due later'));
    });
    cancelSecond = clock.after(200, () => fired.push('second'));
    clock.after(300, () => fired.push('third'));
    clock.sleep(HOUR, 'fire');
    assert.deepEqual(fired, ['first', 'third', 'set by the first, due at once']);
    assert.equal(clock.pending(), 1);
    clock.advance(1);
    assert.equal(fired.at(-1), 'set by the first, due later');
  });

  it('hold: the time jumps, no timer fires, and every timer keeps the delay it had left', () => {
    const { clock, fired } = threeTimers();
    clock.advance(30);
    clock.sleep(HOUR, 'hold');
    assert.equal(clock.now(), CLOCK_EPOCH_MS + 30 + HOUR);
    assert.deepEqual(fired, []);
    assert.equal(clock.pending(), 3);

    clock.advance(69);
    assert.deepEqual(fired, [], 'the first timer had 70 ms left');
    clock.advance(1);
    assert.deepEqual(fired, [['first', 100 + HOUR]]);
    clock.advance(100);
    assert.deepEqual(fired[1], ['second', 200 + HOUR]);
    clock.advance(4800);
    assert.deepEqual(fired[2], ['third', 5000 + HOUR]);
  });

  it('hold: a timer that was due at the very moment of the sleep fires with the next advance', () => {
    const clock = new ManualClock();
    let fired = 0;
    clock.after(0, () => {
      fired += 1;
    });
    clock.sleep(HOUR, 'hold');
    assert.equal(fired, 0);
    clock.advance(0);
    assert.equal(fired, 1);
  });

  it('a timer set after the sleep counts from the time after the jump, in both modes', () => {
    for (const mode of ['fire', 'hold'] as const) {
      const clock = new ManualClock();
      const fired: number[] = [];
      clock.sleep(HOUR, mode);
      clock.after(100, () => fired.push(clock.now() - CLOCK_EPOCH_MS));
      clock.advance(100);
      assert.deepEqual(fired, [HOUR + 100], mode);
    }
  });

  it('leaves promise callbacks and soon callbacks for later, as an advance does', async () => {
    const clock = new ManualClock();
    const order: string[] = [];
    clock.after(100, () => {
      order.push('timer');
      Promise.resolve().then(() => order.push('promise'));
      clock.soon(() => order.push('soon'));
    });
    clock.sleep(HOUR, 'fire');
    assert.deepEqual(order, ['timer']);
    await settle();
    assert.deepEqual(order, ['timer', 'promise', 'soon']);
  });

  it('lets an exception from a timer through; the timers behind it fire with the next advance, and time does not go back', () => {
    const clock = new ManualClock();
    const fired: number[] = [];
    clock.after(100, () => {
      throw new Error('timer failed');
    });
    clock.after(200, () => fired.push(clock.now() - CLOCK_EPOCH_MS));
    assert.throws(() => clock.sleep(HOUR, 'fire'), /timer failed/);
    assert.equal(clock.now(), CLOCK_EPOCH_MS + HOUR);

    clock.advance(10);
    assert.deepEqual(fired, [HOUR], 'the overdue timer saw the time it fired at, not the time it was due');
    assert.equal(clock.now(), CLOCK_EPOCH_MS + HOUR + 10);
  });

  it('refuses a sleep that is no span of time, an unknown mode, and a sleep from inside a timer', () => {
    const clock = new ManualClock();
    for (const ms of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => clock.sleep(ms, 'fire'), RangeError, String(ms));
    }
    assert.throws(() => clock.sleep(1000, 'doze' as unknown as 'hold'), TypeError);
    assert.equal(clock.now(), CLOCK_EPOCH_MS, 'a refused sleep moves nothing');

    clock.after(100, () => clock.sleep(1, 'hold'));
    assert.throws(() => clock.advance(100), /already advancing/);
    clock.after(100, () => clock.advance(1));
    assert.throws(() => clock.sleep(HOUR, 'fire'), /already advancing/);
  });

  it('stops a timer that reschedules itself without delay during a sleep', () => {
    const clock = new ManualClock();
    const again = (): void => {
      clock.after(0, again);
    };
    clock.after(10, again);
    assert.throws(() => clock.sleep(HOUR, 'fire'), /more than 100000 timers/);
  });
});

// ============================================================================= CounterIds

describe('CounterIds', SUITE, () => {
  it('counts separately for each prefix', () => {
    const ids = new CounterIds();
    assert.deepEqual(
      [ids.next('ap'), ids.next('ap'), ids.next('s'), ids.next('ap'), ids.next('s')],
      ['ap-1', 'ap-2', 's-1', 'ap-3', 's-2'],
    );
  });

  it('refuses an empty prefix', () => {
    assert.throws(() => new CounterIds().next(''), /prefix/);
  });

  it('refuses every prefix the real generator refuses, and counts nothing for it', () => {
    const ids = new CounterIds();
    const refused = ['Ap', 'ap-1', 'ap_1', '1ap', 'a b', 'a'.repeat(17), 7 as unknown as string];
    for (const prefix of refused) {
      assert.throws(() => ids.next(prefix), TypeError, String(prefix));
    }
    assert.equal(ids.next('a'.repeat(16)), `${'a'.repeat(16)}-1`, 'sixteen characters are a short word');
    assert.equal(ids.next('ap1'), 'ap1-1');
  });
});

// ============================================================================= FakeChat

function md(text: string): Outgoing {
  return { kind: 'markdown', text };
}

function card(overrides: Partial<Card> = {}): Outgoing {
  return { kind: 'card', card: { fallback: 'Approval needed', lines: ['One line'], ...overrides } };
}

function button(overrides: Partial<Button> = {}): Button {
  return { actionId: 'approve', value: 'ap-1', label: 'Approve', ...overrides };
}

/** A message the types forbid, the way a careless caller could build one. */
function untyped(value: unknown): Outgoing {
  return value as Outgoing;
}

function textOf(message: ChatMessage): string {
  return message.content.kind === 'markdown' ? message.content.text : message.content.card.fallback;
}

/** Assert that a chat call rejects with a `ChatError` of `code`, whose message matches when a pattern is given. */
async function assertChatError(
  call: Promise<unknown>,
  code: ChatErrorCode,
  pattern?: RegExp,
): Promise<ChatError> {
  let caught: unknown;
  await assert.rejects(call, (error) => {
    caught = error;
    return true;
  });
  assert.ok(caught instanceof ChatError, `expected a ChatError, got ${String(caught)}`);
  assert.equal(caught.code, code);
  if (pattern !== undefined) assert.match(caught.message, pattern);
  return caught;
}

function newChat(): { clock: ManualClock; chat: FakeChat } {
  const clock = new ManualClock();
  return { clock, chat: new FakeChat(clock, OWNER) };
}

/** The mention of a user as chat markup spells it. */
function mentionOf(userId: string): string {
  return `<@${userId}>`;
}

describe('FakeChat posting', SUITE, () => {
  it('returns timestamps in the chat format that strictly increase', async () => {
    const { clock, chat } = newChat();
    const first = await chat.post({ channel: CHANNEL }, md('one'));
    const second = await chat.post({ channel: CHANNEL }, md('two'));
    const elsewhere = await chat.post({ channel: OTHER_CHANNEL }, md('three'));
    clock.advance(2500);
    const later = await chat.post({ channel: CHANNEL }, md('four'));
    const stamps = [first.ts, second.ts, elsewhere.ts, later.ts];
    assert.deepEqual(stamps, [
      '1700000000.000100',
      '1700000000.000200',
      '1700000000.000300',
      '1700000002.000100',
    ]);
    assert.deepEqual([...stamps].sort(), stamps, 'timestamps also sort as strings');
    assert.equal(first.channel, CHANNEL);
  });

  it('accepts a reply to a message a person wrote', async () => {
    const { chat } = newChat();
    const root = chat.userMessage({ channel: CHANNEL }, 'please fix the bug');
    const reply = await chat.post({ channel: CHANNEL, threadTs: root.ts }, md('on it'));
    assert.equal(chat.message(reply).threadTs, root.ts);
    assert.equal(chat.message(root).author, 'user');
    assert.equal(chat.message(reply).author, 'bridge');
  });

  it('accepts a reply to a top-level message the bridge posted', async () => {
    const { chat } = newChat();
    const root = await chat.post({ channel: CHANNEL }, md('daemon started'));
    await chat.post({ channel: CHANNEL, threadTs: root.ts }, md('details'));
    assert.deepEqual(chat.thread(root).map(textOf), ['details']);
  });

  it('answers a reply to a message that does not exist with gone', async () => {
    const { chat } = newChat();
    await assertChatError(
      chat.post({ channel: CHANNEL, threadTs: '1700000000.000900' }, md('lost')),
      'gone',
      /thread_not_found/,
    );
    assert.deepEqual(chat.topLevel(CHANNEL), []);
  });

  it('answers a reply whose root is in another channel with gone', async () => {
    const { chat } = newChat();
    const root = chat.userMessage({ channel: OTHER_CHANNEL });
    await assertChatError(
      chat.post({ channel: CHANNEL, threadTs: root.ts }, md('wrong channel')),
      'gone',
      /thread_not_found/,
    );
  });

  it('answers a reply to a reply with gone', async () => {
    const { chat } = newChat();
    const root = chat.userMessage({ channel: CHANNEL });
    const reply = await chat.post({ channel: CHANNEL, threadTs: root.ts }, md('first reply'));
    await assertChatError(
      chat.post({ channel: CHANNEL, threadTs: reply.ts }, md('nested')),
      'gone',
      /not a thread root/,
    );
  });

  it('refuses a place that is not the id of a conversation before anything is sent, a user id included', async () => {
    const { chat } = newChat();
    const places = ['', 'general', '1700000000.000100', 'U0000000001'];
    for (const channel of places) {
      const refused = /channel is not the id of a conversation/;
      await assertChatError(chat.post({ channel }, md('hello')), 'rejected', refused);
      await assertChatError(
        chat.update({ channel, ts: '1700000000.000100' }, md('hello')),
        'rejected',
        refused,
      );
      await assertChatError(chat.react({ channel, ts: '1700000000.000100' }, 'eyes'), 'rejected', refused);
      await assertChatError(chat.upload({ channel }, { name: 'a.md', content: 'x' }), 'rejected', refused);
    }
    assert.equal(chat.calls('post').length, places.length, 'the attempts are still recorded');
  });

  it('judges the place before the content, and neither uses rate budget', async () => {
    const { chat } = newChat();
    chat.rateLimit('post', 1);
    await assertChatError(
      chat.post({ channel: 'U0000000001' }, md('')),
      'rejected',
      /channel is not the id of a conversation/,
    );
    await assertChatError(chat.post({ channel: CHANNEL }, md('')), 'rejected', /markdown text is empty/);
    assert.equal((await chat.post({ channel: CHANNEL }, md('hello'))).channel, CHANNEL);
  });

  it('accepts channels, direct messages and groups', async () => {
    const { chat } = newChat();
    for (const channel of ['C0000000002', 'D0000000006', 'G0000000007']) {
      assert.equal((await chat.post({ channel }, md('hello'))).channel, channel);
    }
  });

  it('refuses to plant a user message in a thread that does not exist', () => {
    const { chat } = newChat();
    assert.throws(
      () => chat.userMessage({ channel: CHANNEL, threadTs: '1700000000.000900' }),
      /FakeChat\.userMessage: thread_not_found/,
    );
  });
});

describe('FakeChat message limits', SUITE, () => {
  const long = (length: number): string => 'x'.repeat(length);
  const confirm = {
    title: 'Switch to auto?',
    text: 'Edits will not ask.',
    confirm: 'Switch',
    deny: 'Cancel',
  };
  /**
   * A card with as many lines and buttons as `CARD_LIMITS` lets it have, whose header, longest
   * line, code and buttons are each as large as they may be. The other lines are short, so that
   * the card as a whole stays small.
   */
  const fullCard = card({
    header: long(CARD_LIMITS.headerLength),
    lines: Array.from({ length: CARD_LIMITS.lines }, (_, i) =>
      i === 0 ? long(CARD_LIMITS.lineLength) : 'x',
    ),
    code: long(CARD_LIMITS.codeLength),
    buttons: Array.from({ length: CARD_LIMITS.buttons }, (_, i) =>
      button({
        // An id of its own for every button, each as long as an id may be.
        actionId: long(CARD_LIMITS.actionIdLength - String(i).length) + i,
        value: long(CARD_LIMITS.buttonValueLength),
        confirm: {
          title: long(CARD_LIMITS.confirmTitleLength),
          text: long(CARD_LIMITS.confirmTextLength),
          confirm: long(CARD_LIMITS.confirmButtonLength),
          deny: long(CARD_LIMITS.confirmButtonLength),
        },
      }),
    ),
  });

  const fits: [name: string, content: Outgoing][] = [
    ['Markdown of exactly the limit', md(long(MARKDOWN_LIMIT))],
    ['a card whose parts sit exactly on their limits', fullCard],
    [
      'an empty header, line or code, which the adapter leaves out',
      card({ header: '', lines: ['first', '', 'third'], code: '' }),
    ],
    [
      'a button label of any length, which the adapter shortens',
      card({ buttons: [button({ label: long(200) })] }),
    ],
    ['a card with a fallback and nothing else', card({ lines: [] })],
  ];
  for (const [name, content] of fits) {
    it(`accepts ${name}`, async () => {
      const { chat } = newChat();
      assert.equal(outgoingProblem(content), undefined, 'the shared check finds no problem');
      const ref = await chat.post({ channel: CHANNEL }, content);
      assert.deepEqual(chat.content(ref), content);
    });
  }

  const misfits: [name: string, content: Outgoing][] = [
    ['Markdown one character over the limit', md(long(MARKDOWN_LIMIT + 1))],
    ['empty Markdown', md('')],
    ['blank Markdown', md('  \n ')],
    ['a card without a fallback', card({ fallback: '' })],
    ['a card with a blank fallback', card({ fallback: '   ' })],
    [
      'a card with one line too many',
      card({ lines: Array.from({ length: CARD_LIMITS.lines + 1 }, (_, i) => `line ${i}`) }),
    ],
    ['a card with a line that is too long', card({ lines: ['ok', long(CARD_LIMITS.lineLength + 1)] })],
    ['a card with code that is too long', card({ code: long(CARD_LIMITS.codeLength + 1) })],
    ['a card with a header that is too long', card({ header: long(CARD_LIMITS.headerLength + 1) })],
    [
      'a card with one button too many',
      card({
        buttons: Array.from({ length: CARD_LIMITS.buttons + 1 }, (_, i) => button({ actionId: `a${i}` })),
      }),
    ],
    [
      'a card with a button value that is too long',
      card({ buttons: [button({ value: long(CARD_LIMITS.buttonValueLength + 1) })] }),
    ],
    ['a card with a button without a label', card({ buttons: [button({ label: '' })] })],
    ['a card with a button without an actionId', card({ buttons: [button({ actionId: '' })] })],
    [
      'a card with an actionId that is too long',
      card({ buttons: [button({ actionId: long(CARD_LIMITS.actionIdLength + 1) })] }),
    ],
    [
      'a card with two buttons sharing an actionId',
      card({ buttons: [button({ value: 'ask' }), button({ value: 'auto' })] }),
    ],
    [
      'a card with a confirm title that is too long',
      card({
        buttons: [button({ confirm: { ...confirm, title: long(CARD_LIMITS.confirmTitleLength + 1) } })],
      }),
    ],
    [
      'a card with a confirm text that is too long',
      card({ buttons: [button({ confirm: { ...confirm, text: long(CARD_LIMITS.confirmTextLength + 1) } })] }),
    ],
    [
      'a card with a confirm button that is too long',
      card({
        buttons: [button({ confirm: { ...confirm, deny: long(CARD_LIMITS.confirmButtonLength + 1) } })],
      }),
    ],
    ['a message that is missing', untyped(null)],
    ['a message of an unknown kind', untyped({ kind: 'audio', text: 'hello' })],
    ['a card message without a card', untyped({ kind: 'card' })],
    [
      'a card whose buttons are not a list',
      untyped({ kind: 'card', card: { fallback: 'Approval needed', lines: [], buttons: 'none' } }),
    ],
  ];
  for (const [name, content] of misfits) {
    it(`rejects ${name}, with the problem the shared check names`, async () => {
      const { chat } = newChat();
      const problem = outgoingProblem(content);
      assert.equal(typeof problem, 'string', 'the shared check refuses this message');
      const caught = await assertChatError(chat.post({ channel: CHANNEL }, content), 'rejected');
      assert.equal(caught.message, problem);
      assert.deepEqual(chat.topLevel(CHANNEL), [], 'a rejected message is not stored');
    });
  }

  it('takes a card with 25 buttons, which is what one actions block of the chat service holds, and no more', async () => {
    const { chat } = newChat();
    assert.equal(CARD_LIMITS.buttons, 25);
    const many = (count: number): Outgoing =>
      card({ buttons: Array.from({ length: count }, (_, i) => button({ actionId: `project.choose.${i}` })) });
    const ref = await chat.post({ channel: CHANNEL }, many(25));
    assert.equal(chat.buttons(ref).length, 25);
    assert.equal(chat.buttons(ref).at(-1)?.actionId, 'project.choose.24');
    const caught = await assertChatError(chat.post({ channel: CHANNEL }, many(26)), 'rejected');
    assert.equal(caught.message, 'card has 26 buttons (limit 25)');
    // An update is held to the same: the card stays as it was.
    await assertChatError(chat.update(ref, many(26)), 'rejected');
    assert.equal(chat.buttons(ref).length, 25);
  });

  it('takes the card that asks for a project on a machine with more projects than a card has buttons', async () => {
    const { chat } = newChat();
    const { card: asked, offered } = projectChoiceCard({
      choiceId: 'choice-1',
      home: '/home/you',
      defaultAlias: 'p-30',
      projects: Array.from({ length: 40 }, (_, i) => ({
        alias: `p-${i + 1}`,
        cwd: `/home/you/code/p-${i + 1}`,
      })),
    });
    const ref = await chat.post({ channel: CHANNEL }, cardMessage(asked));
    const buttons = chat.buttons(ref);
    assert.equal(offered.length, PROJECTS_OFFERED);
    assert.equal(buttons.length, CARD_LIMITS.buttons);
    assert.deepEqual(
      buttons.map((candidate) => candidate.actionId),
      [...offered.map((_, place) => `${ACTIONS.chooseProject}.${place}`), ACTIONS.cancelChoice],
    );
    assert.equal(buttons[0]?.label, 'p-30');
    chat.assertClean();
  });

  it('holds a header to the limit of a header, which is shorter than that of a line', async () => {
    const { chat } = newChat();
    assert.ok(CARD_LIMITS.headerLength < CARD_LIMITS.lineLength);
    await chat.post({ channel: CHANNEL }, card({ header: long(CARD_LIMITS.headerLength) }));
    await assertChatError(
      chat.post({ channel: CHANNEL }, card({ header: long(CARD_LIMITS.headerLength + 1) })),
      'rejected',
      /header/,
    );
    assert.equal(chat.topLevel(CHANNEL).length, 1);
  });

  it('judges the message before the place it is meant for, as an adapter does before it sends', async () => {
    const { chat } = newChat();
    await assertChatError(chat.post({ channel: CHANNEL, threadTs: '1700000000.000900' }, md('')), 'rejected');
    await assertChatError(chat.update({ channel: CHANNEL, ts: '1700000000.000900' }, md('')), 'rejected');
  });
});

describe('FakeChat update, react and upload', SUITE, () => {
  it('replaces the content of a message and counts the update', async () => {
    const { chat } = newChat();
    const ref = await chat.post({ channel: CHANNEL }, md('working'));
    assert.equal(chat.updateCount(ref), 0);
    await chat.update(ref, md('still working'));
    await chat.update(ref, card({ fallback: 'done' }));
    assert.deepEqual(chat.content(ref), card({ fallback: 'done' }));
    assert.equal(chat.updateCount(ref), 2);
    assert.deepEqual(chat.message(ref).versions, [
      md('working'),
      md('still working'),
      card({ fallback: 'done' }),
    ]);
  });

  it('answers an update of a message that does not exist with gone', async () => {
    const { chat } = newChat();
    await assertChatError(
      chat.update({ channel: CHANNEL, ts: '1700000000.000900' }, md('lost')),
      'gone',
      /message_not_found/,
    );
  });

  it('answers an update of a message a person wrote with gone', async () => {
    const { chat } = newChat();
    const root = chat.userMessage({ channel: CHANNEL }, 'mine');
    await assertChatError(chat.update(root, md('rewritten')), 'gone', /cant_update_message/);
    assert.deepEqual(chat.content(root), md('mine'));
  });

  it('rejects an update that does not fit and keeps the old content', async () => {
    const { chat } = newChat();
    const ref = await chat.post({ channel: CHANNEL }, md('short'));
    const tooLong = md('x'.repeat(MARKDOWN_LIMIT + 1));
    const caught = await assertChatError(chat.update(ref, tooLong), 'rejected');
    assert.equal(caught.message, outgoingProblem(tooLong));
    assert.deepEqual(chat.content(ref), md('short'));
    assert.equal(chat.updateCount(ref), 0);
  });

  it('shows the buttons a message carries now, not the ones it had', async () => {
    const { chat } = newChat();
    const ref = await chat.post({ channel: CHANNEL }, card({ buttons: [button()] }));
    assert.deepEqual(chat.buttons(ref), [button()]);
    await chat.update(ref, card({ lines: ['Approved'] }));
    assert.deepEqual(chat.buttons(ref), []);
  });

  it('replaces the whole message: what the new one lacks is gone', async () => {
    const { chat } = newChat();
    const full = card({
      header: 'Approval needed',
      lines: ['Write notes.txt'],
      code: '+hello',
      buttons: [button()],
    });
    const ref = await chat.post({ channel: CHANNEL }, full);
    const bare = card({ fallback: 'Approved', lines: ['Approved'] });
    await chat.update(ref, bare);
    assert.deepEqual(chat.content(ref), bare, 'no header, code or button is carried over');
    assert.deepEqual(chat.buttons(ref), []);
    chat.assertClean();
  });

  it('records reactions per message in the order they were added', async () => {
    const { chat } = newChat();
    const first = chat.userMessage({ channel: CHANNEL });
    const second = chat.userMessage({ channel: CHANNEL });
    await chat.react(first, 'eyes');
    await chat.react(first, 'white_check_mark');
    await chat.react(second, '+1');
    assert.deepEqual(chat.reactions(first), ['eyes', 'white_check_mark']);
    assert.deepEqual(chat.reactions(second), ['+1']);
  });

  it('answers a reaction to a message that does not exist with gone', async () => {
    const { chat } = newChat();
    await assertChatError(
      chat.react({ channel: CHANNEL, ts: '1700000000.000900' }, 'eyes'),
      'gone',
      /message_not_found/,
    );
  });

  it('accepts a repeated reaction and keeps one', async () => {
    const { chat } = newChat();
    const root = chat.userMessage({ channel: CHANNEL });
    await chat.react(root, 'eyes');
    await chat.react(root, 'eyes');
    assert.deepEqual(chat.reactions(root), ['eyes']);
    assert.equal(chat.calls('react').length, 2, 'both calls are on record');
  });

  it('takes an emoji name with or without colons', async () => {
    const { chat } = newChat();
    const root = chat.userMessage({ channel: CHANNEL });
    await chat.react(root, ':eyes:');
    await chat.react(root, 'white_check_mark');
    await chat.react(root, 'eyes');
    assert.deepEqual(chat.reactions(root), ['eyes', 'white_check_mark']);
  });

  it('rejects a reaction that is not an emoji name', async () => {
    const { chat } = newChat();
    const root = chat.userMessage({ channel: CHANNEL });
    for (const emoji of ['\u{1F440}', 'Eyes', 'thumbs up', '', '::']) {
      await assertChatError(chat.react(root, emoji), 'rejected', /invalid_name/);
    }
    assert.deepEqual(chat.reactions(root), []);
  });

  it('records an uploaded file with its target', async () => {
    const { chat } = newChat();
    const root = chat.userMessage({ channel: CHANNEL });
    const to = { channel: CHANNEL, threadTs: root.ts };
    const file = { name: 'answer.md', content: '# Long answer', title: 'Answer' };
    await chat.upload(to, file);
    const upload = only(chat.uploads());
    assert.deepEqual(upload.to, to);
    assert.deepEqual(upload.file, file);
  });

  it('has the file in the thread when an upload resolves, ahead of what is posted next', async () => {
    const { clock, chat } = newChat();
    chat.latencyMs = 200;
    const root = chat.userMessage({ channel: CHANNEL });
    const to = { channel: CHANNEL, threadTs: root.ts };
    let resolved = false;
    const uploading = chat.upload(to, { name: 'detail.diff', content: '+hello' }).then(() => {
      resolved = true;
    });
    await clock.advanceAndSettle(199);
    assert.equal(resolved, false, 'the call is still in flight');
    await clock.advanceAndSettle(1);
    await uploading;
    assert.equal(only(chat.uploads()).file.name, 'detail.diff');

    const posting = chat.post(to, card());
    await clock.advanceAndSettle(200);
    await posting;
    assert.deepEqual(
      chat.calls().map((call) => [call.seq, call.method]),
      [
        [1, 'upload'],
        [2, 'post'],
      ],
    );
    assert.deepEqual(chat.overlaps(), [], 'the post waited for the file');
  });

  it('answers an upload into a thread that does not exist with gone', async () => {
    const { chat } = newChat();
    await assertChatError(
      chat.upload({ channel: CHANNEL, threadTs: '1700000000.000900' }, { name: 'a.md', content: 'x' }),
      'gone',
      /thread_not_found/,
    );
    await assertChatError(
      chat.upload({ channel: 'U0000000001' }, { name: 'a.md', content: 'x' }),
      'rejected',
      /channel is not the id of a conversation/,
    );
    assert.deepEqual(chat.uploads(), []);
  });

  it('rejects a file without a name or without content, and a call that hands over no file', async () => {
    const { chat } = newChat();
    await assertChatError(
      chat.upload({ channel: CHANNEL }, { name: '', content: 'x' }),
      'rejected',
      /name is empty/,
    );
    await assertChatError(
      chat.upload({ channel: CHANNEL }, { name: 'a.md', content: '' }),
      'rejected',
      /content is empty/,
    );
    const noFile = null as unknown as { name: string; content: string };
    await assertChatError(chat.upload({ channel: CHANNEL }, noFile), 'rejected', /file is missing/);
    assert.deepEqual(chat.uploads(), []);
  });

  type File = { name: string; content: string; title?: string };

  const sharable: [name: string, file: File][] = [
    ['a file with a name and content', { name: 'answer.md', content: '# Answer' }],
    ['a file with a title', { name: 'answer.md', content: '# Answer', title: 'The answer' }],
    ['a name of exactly the longest length', { name: 'a'.repeat(FILE_NAME_LIMIT), content: 'x' }],
    ['a name with spaces and dots', { name: 'approval edit (2).txt', content: 'x' }],
    ['content that is only white space', { name: 'blank.txt', content: ' \n' }],
  ];
  for (const [name, file] of sharable) {
    it(`shares ${name}`, async () => {
      const { chat } = newChat();
      assert.equal(fileProblem(file), undefined, 'the shared check finds no problem');
      await chat.upload({ channel: CHANNEL }, file);
      assert.deepEqual(only(chat.uploads()).file, file);
    });
  }

  const unsharable: [name: string, file: File][] = [
    ['a file without a name', { name: '', content: 'x' }],
    ['a file with a blank name', { name: '  ', content: 'x' }],
    ['a name one character too long', { name: 'a'.repeat(FILE_NAME_LIMIT + 1), content: 'x' }],
    ['a name with a slash', { name: 'notes/answer.md', content: 'x' }],
    ['a name with a backslash', { name: 'notes\\answer.md', content: 'x' }],
    ['a name with a line break', { name: 'answer\n.md', content: 'x' }],
    ['a name with a control character', { name: 'answer\u0007.md', content: 'x' }],
    ['a file without content', { name: 'answer.md', content: '' }],
    ['a title that is not text', { name: 'answer.md', content: 'x', title: 7 as unknown as string }],
    ['a name that is not text', { name: 7 as unknown as string, content: 'x' }],
    ['content that is not text', { name: 'answer.md', content: null as unknown as string }],
    ['a file that is missing', null as unknown as File],
  ];
  for (const [name, file] of unsharable) {
    it(`rejects ${name}, with the problem the shared check names`, async () => {
      const { chat } = newChat();
      const problem = fileProblem(file);
      assert.equal(typeof problem, 'string', 'the shared check refuses this file');
      const caught = await assertChatError(chat.upload({ channel: CHANNEL }, file), 'rejected');
      assert.equal(caught.message, problem);
      assert.deepEqual(chat.uploads(), [], 'a rejected file is not shared');
    });
  }

  it('judges a file before the place it is meant for, as an adapter does before it sends', async () => {
    const { chat } = newChat();
    const nowhere = { channel: CHANNEL, threadTs: '1700000000.000900' };
    await assertChatError(
      chat.upload(nowhere, { name: 'a/b.md', content: 'x' }),
      'rejected',
      /path separator/,
    );
    await assertChatError(chat.upload(nowhere, { name: 'b.md', content: 'x' }), 'gone', /thread_not_found/);
  });
});

describe('FakeChat records', SUITE, () => {
  it('records every call with its arguments and the clock time, rejected ones included', async () => {
    const { clock, chat } = newChat();
    const root = chat.userMessage({ channel: CHANNEL }, 'prompt');
    const to = { channel: CHANNEL, threadTs: root.ts };
    const ref = await chat.post(to, md('answer'));
    clock.advance(1500);
    await chat.react(root, 'eyes');
    await assert.rejects(chat.update({ channel: CHANNEL, ts: '1700000000.000900' }, md('lost')));

    assert.deepEqual(
      chat.calls().map((call) => [call.seq, call.method, call.at - CLOCK_EPOCH_MS, call.error?.code]),
      [
        [1, 'post', 0, undefined],
        [2, 'react', 1500, undefined],
        [3, 'update', 1500, 'gone'],
      ],
    );
    const post = only(chat.calls('post'));
    assert.deepEqual(post.to, to);
    assert.deepEqual(post.message, md('answer'));
    assert.deepEqual(post.ref, ref);
    assert.deepEqual(only(chat.calls('react')).emoji, 'eyes');
    assert.deepEqual(only(chat.calls('update')).message, md('lost'));
  });

  it('keeps recorded arguments as they were when the call was made', async () => {
    const { chat } = newChat();
    const lines = ['before'];
    const ref = await chat.post({ channel: CHANNEL }, card({ lines }));
    lines[0] = 'after';
    assert.deepEqual(chat.content(ref), card({ lines: ['before'] }));
    assert.deepEqual(only(chat.calls('post')).message, card({ lines: ['before'] }));
  });

  it('lists the bridge messages of one thread in order, without other threads or people', async () => {
    const { chat } = newChat();
    const rootA = chat.userMessage({ channel: CHANNEL }, 'task a');
    const rootB = chat.userMessage({ channel: CHANNEL }, 'task b');
    const threadA = { channel: CHANNEL, threadTs: rootA.ts };
    const threadB = { channel: CHANNEL, threadTs: rootB.ts };
    await chat.post(threadA, md('a1'));
    await chat.post(threadB, md('b1'));
    chat.userMessage(threadA, 'a follow-up from the owner');
    await chat.post(threadA, md('a2'));
    await chat.post({ channel: CHANNEL }, md('top'));

    assert.deepEqual(chat.thread(threadA).map(textOf), ['a1', 'a2']);
    assert.deepEqual(chat.thread(rootB).map(textOf), ['b1']);
    assert.deepEqual(chat.topLevel(CHANNEL).map(textOf), ['top']);
    assert.deepEqual(chat.topLevel(OTHER_CHANNEL), []);
  });

  it('refuses to list a thread whose root does not exist', () => {
    const { chat } = newChat();
    assert.throws(() => chat.thread({ channel: CHANNEL, threadTs: '1700000000.000900' }), /no message/);
    assert.throws(() => chat.content({ channel: CHANNEL, ts: '1700000000.000900' }), /no message/);
  });

  it('returns the calls of one kind', async () => {
    const { chat } = newChat();
    const ref = await chat.post({ channel: CHANNEL }, md('one'));
    await chat.update(ref, md('two'));
    await chat.post({ channel: CHANNEL }, md('three'));
    assert.deepEqual(
      chat.calls('post').map((call) => call.seq),
      [1, 3],
    );
    assert.deepEqual(
      chat.calls('update').map((call) => call.seq),
      [2],
    );
    assert.deepEqual(chat.calls('upload'), []);
  });

  it('reports the busiest 60 seconds of a method', async () => {
    const { clock, chat } = newChat();
    const ref = await chat.post({ channel: CHANNEL }, md('activity'));
    assert.equal(chat.peakPerMinute('update'), 0);
    await chat.update(ref, md('at 0s'));
    clock.advance(30_000);
    await chat.update(ref, md('at 30s'));
    clock.advance(29_999);
    await chat.update(ref, md('just inside the first minute'));
    assert.equal(chat.peakPerMinute('update'), 3);
    clock.advance(1);
    await chat.update(ref, md('exactly a minute after the first'));
    assert.equal(chat.peakPerMinute('update'), 3, 'a window is 60 s long and excludes its far end');
    assert.equal(chat.peakPerMinute('post'), 1);
  });

  it('flags a post that starts while another post to the same thread is in flight', async () => {
    const { chat } = newChat();
    const root = chat.userMessage({ channel: CHANNEL });
    const to = { channel: CHANNEL, threadTs: root.ts };
    await Promise.all([chat.post(to, md('one')), chat.post(to, md('two'))]);
    assert.deepEqual(
      chat.overlaps().map((call) => call.seq),
      [2],
    );
  });

  it('flags a post that starts while an upload to the same thread is in flight', async () => {
    const { chat } = newChat();
    const root = chat.userMessage({ channel: CHANNEL });
    const to = { channel: CHANNEL, threadTs: root.ts };
    await Promise.all([chat.upload(to, { name: 'detail.diff', content: '+hello' }), chat.post(to, card())]);
    assert.deepEqual(
      chat.overlaps().map((call) => call.method),
      ['post'],
    );
  });

  it('flags an update that starts while another update of the same message is in flight', async () => {
    const { chat } = newChat();
    const ref = await chat.post({ channel: CHANNEL }, md('activity'));
    await Promise.all([chat.update(ref, md('older')), chat.update(ref, md('newer'))]);
    assert.deepEqual(
      chat.overlaps().map((call) => call.method),
      ['update'],
    );
  });

  it('does not flag calls that wait for each other or that go to different threads', async () => {
    const { chat } = newChat();
    const rootA = chat.userMessage({ channel: CHANNEL });
    const rootB = chat.userMessage({ channel: CHANNEL });
    const threadA = { channel: CHANNEL, threadTs: rootA.ts };
    await chat.post(threadA, md('one'));
    await chat.post(threadA, md('two'));
    await Promise.all([
      chat.post(threadA, md('three')),
      chat.post({ channel: CHANNEL, threadTs: rootB.ts }, md('other thread')),
      chat.react(rootA, 'eyes'),
    ]);
    assert.deepEqual(chat.overlaps(), []);
  });

  it('lists two posts into one thread that overlap without judging them', async () => {
    const { chat } = newChat();
    const root = chat.userMessage({ channel: CHANNEL });
    const to = { channel: CHANNEL, threadTs: root.ts };
    await Promise.all([chat.post(to, md('one')), chat.upload(to, { name: 'a.md', content: 'x' })]);
    assert.equal(chat.overlaps().length, 1);
    chat.assertClean();
  });

  it('keeps a call in flight for the configured latency', async () => {
    const { clock, chat } = newChat();
    chat.latencyMs = 200;
    let returned = false;
    const posting = chat.post({ channel: CHANNEL }, md('slow')).then((ref) => {
      returned = true;
      return ref;
    });
    await clock.advanceAndSettle(199);
    assert.equal(returned, false);
    assert.equal(chat.topLevel(CHANNEL).length, 1, 'the service has the message before the caller knows');
    await clock.advanceAndSettle(1);
    assert.equal(returned, true);
    assert.equal((await posting).ts, '1700000000.000100');
  });
});

describe('FakeChat failure injection', SUITE, () => {
  it('failNext rejects the next call of that method with the given error and stores nothing', async () => {
    const { chat } = newChat();
    const injected = new ChatError('rate_limited', 'slow down', 1500);
    chat.failNext('post', injected);
    const caught = await assertChatError(
      chat.post({ channel: CHANNEL }, md('hello')),
      'rate_limited',
      /slow down/,
    );
    assert.equal(caught, injected);
    assert.equal(caught.retryAfterMs, 1500);
    assert.deepEqual(chat.topLevel(CHANNEL), []);
    assert.equal(only(chat.calls('post')).error, injected);
  });

  const codes: ChatErrorCode[] = ['rate_limited', 'rejected', 'gone', 'unauthorized', 'unavailable'];
  for (const code of codes) {
    it(`failNext makes any method fail as ${code}`, async () => {
      const { chat } = newChat();
      const ref = await chat.post({ channel: CHANNEL }, md('posted'));
      const injected = new ChatError(code, `injected ${code}`);
      for (const method of ['post', 'update', 'react', 'upload'] as const) chat.failNext(method, injected);

      const failures = [
        chat.post({ channel: CHANNEL }, md('hello')),
        chat.update(ref, md('changed')),
        chat.react(ref, 'eyes'),
        chat.upload({ channel: CHANNEL }, { name: 'a.md', content: 'x' }),
      ];
      for (const failure of failures) assert.equal(await assertChatError(failure, code), injected);
      assert.equal(chat.pendingFailures(), 0);
      assert.deepEqual(chat.content(ref), md('posted'));
      assert.deepEqual(chat.reactions(ref), []);
      assert.deepEqual(chat.uploads(), []);
      assert.equal(chat.topLevel(CHANNEL).length, 1, 'nothing came of the calls that failed');
    });
  }

  it('failNext produces a rate limit that names no delay, and one that names a delay of zero', async () => {
    const { chat } = newChat();
    chat.failNext('post', new ChatError('rate_limited', 'slow down'));
    chat.failNext('post', new ChatError('rate_limited', 'slow down', 0));
    const silent = await assertChatError(chat.post({ channel: CHANNEL }, md('a')), 'rate_limited');
    const zero = await assertChatError(chat.post({ channel: CHANNEL }, md('a')), 'rate_limited');
    assert.equal(silent.retryAfterMs, undefined);
    assert.equal(zero.retryAfterMs, 0);
  });

  it('failNext affects one call only', async () => {
    const { chat } = newChat();
    chat.failNext('post', new ChatError('unavailable', 'service down'));
    await assertChatError(chat.post({ channel: CHANNEL }, md('first try')), 'unavailable', /service down/);
    await chat.post({ channel: CHANNEL }, md('second try'));
    assert.deepEqual(chat.topLevel(CHANNEL).map(textOf), ['second try']);
    assert.equal(chat.pendingFailures(), 0);
  });

  it('failNext leaves other methods alone', async () => {
    const { chat } = newChat();
    chat.failNext('update', new ChatError('unavailable', 'service down'));
    const ref = await chat.post({ channel: CHANNEL }, md('posted'));
    await chat.react(ref, 'eyes');
    assert.equal(chat.pendingFailures(), 1, 'the failure still waits for an update');
    await assertChatError(chat.update(ref, md('changed')), 'unavailable', /service down/);
    assert.deepEqual(chat.content(ref), md('posted'));
  });

  it('failNext queues several failures in order', async () => {
    const { chat } = newChat();
    chat.failNext('post', new ChatError('rate_limited', 'first', 1000));
    chat.failNext('post', new ChatError('unauthorized', 'second'));
    chat.failNext('post', new ChatError('unavailable', 'third'));
    await assertChatError(chat.post({ channel: CHANNEL }, md('a')), 'rate_limited', /first/);
    await assertChatError(chat.post({ channel: CHANNEL }, md('a')), 'unauthorized', /second/);
    await assertChatError(chat.post({ channel: CHANNEL }, md('a')), 'unavailable', /third/);
    await chat.post({ channel: CHANNEL }, md('a'));
  });

  it('failNext wins over a message that would be refused anyway', async () => {
    const { chat } = newChat();
    chat.failNext('post', new ChatError('rate_limited', 'slow down', 1000));
    await assertChatError(chat.post({ channel: CHANNEL }, md('')), 'rate_limited', /slow down/);
  });

  it('rateLimit rejects calls beyond the budget and says when to retry', async () => {
    const { clock, chat } = newChat();
    const ref = await chat.post({ channel: CHANNEL }, md('activity'));
    chat.rateLimit('update', 2);
    await chat.update(ref, md('one'));
    clock.advance(10_000);
    await chat.update(ref, md('two'));
    clock.advance(10_000);
    const caught = await assertChatError(chat.update(ref, md('three')), 'rate_limited', /ratelimited/);
    assert.equal(caught.retryAfterMs, 40_000, 'the first update leaves the window 60 s after it was made');
    assert.deepEqual(chat.content(ref), md('two'));
  });

  it('rateLimit admits a call again after the retry delay, and rejected calls use no budget', async () => {
    const { clock, chat } = newChat();
    const ref = await chat.post({ channel: CHANNEL }, md('activity'));
    chat.rateLimit('update', 2);
    await chat.update(ref, md('one'));
    clock.advance(10_000);
    await chat.update(ref, md('two'));
    clock.advance(10_000);
    const caught = await assertChatError(chat.update(ref, md('three')), 'rate_limited', /ratelimited/);
    clock.advance((caught.retryAfterMs ?? 0) - 1);
    await assertChatError(chat.update(ref, md('three')), 'rate_limited', /ratelimited/);
    clock.advance(1);
    await chat.update(ref, md('three'));
    assert.deepEqual(chat.content(ref), md('three'));
  });

  it('rateLimit budgets each method separately and can be lifted', async () => {
    const { chat } = newChat();
    chat.rateLimit('post', 1);
    const ref = await chat.post({ channel: CHANNEL }, md('one'));
    await chat.update(ref, md('updates have no budget'));
    await assertChatError(chat.post({ channel: CHANNEL }, md('two')), 'rate_limited', /ratelimited/);
    chat.rateLimit('post', undefined);
    await chat.post({ channel: CHANNEL }, md('two'));
    assert.equal(chat.topLevel(CHANNEL).length, 2);
  });

  it('a message that does not fit is never sent: it uses no budget and meets no rate limit', async () => {
    const { chat } = newChat();
    chat.rateLimit('post', 1);
    await assertChatError(chat.post({ channel: CHANNEL }, md('')), 'rejected');
    await chat.post({ channel: CHANNEL }, md('the budget was untouched'));
    await assertChatError(chat.post({ channel: CHANNEL }, md('')), 'rejected');
    await assertChatError(chat.post({ channel: CHANNEL }, md('over budget')), 'rate_limited');
  });

  it('a file that is refused for what it holds uses no budget either', async () => {
    const { chat } = newChat();
    chat.rateLimit('upload', 1);
    await assertChatError(chat.upload({ channel: CHANNEL }, { name: 'a.md', content: '' }), 'rejected');
    await chat.upload({ channel: CHANNEL }, { name: 'a.md', content: 'the budget was untouched' });
    await assertChatError(chat.upload({ channel: CHANNEL }, { name: '', content: 'x' }), 'rejected');
    await assertChatError(chat.upload({ channel: CHANNEL }, { name: 'b.md', content: 'x' }), 'rate_limited');
  });

  it('a call that fails for the place it names was sent: it uses budget', async () => {
    const { chat } = newChat();
    chat.rateLimit('post', 1);
    await assertChatError(chat.post({ channel: CHANNEL, threadTs: '1700000000.000900' }, md('lost')), 'gone');
    await assertChatError(chat.post({ channel: CHANNEL }, md('over budget')), 'rate_limited');
  });

  it('a reaction that is not an emoji name was sent too: the service refuses it, and it uses budget', async () => {
    const { chat } = newChat();
    const root = chat.userMessage({ channel: CHANNEL });
    chat.rateLimit('react', 1);
    await assertChatError(chat.react(root, '\u{1F440}'), 'rejected', /invalid_name/);
    await assertChatError(chat.react(root, 'eyes'), 'rate_limited');
    assert.deepEqual(chat.reactions(root), []);
  });

  it('refuses failure setup that makes no sense', () => {
    const { chat } = newChat();
    assert.throws(() => chat.failNext('post', new Error('plain') as ChatError), TypeError);
    for (const code of ['rejected', 'gone', 'unauthorized', 'unavailable'] as const) {
      assert.throws(
        () => chat.failNext('post', new ChatError(code, 'no delay here', 1000)),
        RangeError,
        code,
      );
    }
    for (const delay of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(
        () => chat.failNext('post', new ChatError('rate_limited', 'slow down', delay)),
        RangeError,
        String(delay),
      );
    }
    for (const budget of [0, -1, 1.5]) {
      assert.throws(() => chat.rateLimit('post', budget), RangeError, String(budget));
    }
    assert.equal(chat.pendingFailures(), 0);
  });
});

describe('FakeChat lost answers', SUITE, () => {
  it('carries out a post whose answer is lost and tells the caller the service was unavailable', async () => {
    const { chat } = newChat();
    const root = chat.userMessage({ channel: CHANNEL });
    const to = { channel: CHANNEL, threadTs: root.ts };
    chat.loseNextAnswer('post');
    const caught = await assertChatError(chat.post(to, md('the answer')), 'unavailable', /answer was lost/);
    assert.equal(caught.retryAfterMs, undefined);

    const made = only(chat.thread(to));
    assert.equal(textOf(made), 'the answer');
    assert.equal(made.answerLost, true);
    const call = only(chat.calls('post'));
    assert.equal(call.error, caught);
    assert.equal(call.answerLost, true);
    assert.deepEqual(call.ref, made.ref, 'the record knows where the message is; the caller was not told');
    chat.assertClean();
  });

  it('shows both messages when the caller posts again', async () => {
    const { chat } = newChat();
    const root = chat.userMessage({ channel: CHANNEL });
    const to = { channel: CHANNEL, threadTs: root.ts };
    chat.loseNextAnswer('post');
    await assertChatError(chat.post(to, md('the answer')), 'unavailable');
    const ref = await chat.post(to, md('the answer'));

    const both = chat.thread(to);
    assert.deepEqual(both.map(textOf), ['the answer', 'the answer']);
    assert.deepEqual(
      both.map((message) => message.answerLost),
      [true, false],
    );
    assert.deepEqual(both[1]?.ref, ref);
    assert.notDeepEqual(both[0]?.ref, ref);
    assert.deepEqual(
      chat.calls('post').map((call) => [call.error?.code, call.answerLost]),
      [
        ['unavailable', true],
        [undefined, false],
      ],
    );
    assert.equal(chat.pendingFailures(), 0);
  });

  it('applies an update whose answer is lost, and applies it again when the caller repeats it', async () => {
    const { chat } = newChat();
    const ref = await chat.post({ channel: CHANNEL }, md('working'));
    chat.loseNextAnswer('update');
    await assertChatError(chat.update(ref, md('done')), 'unavailable', /answer was lost/);
    assert.deepEqual(chat.content(ref), md('done'), 'the edit is applied');
    assert.equal(chat.updateCount(ref), 1);
    assert.equal(only(chat.calls('update')).answerLost, true);
    assert.equal(chat.message(ref).answerLost, false, 'the message itself was posted with an answer');

    await chat.update(ref, md('done'));
    assert.deepEqual(chat.message(ref).versions, [md('working'), md('done'), md('done')]);
  });

  it('adds a reaction whose answer is lost', async () => {
    const { chat } = newChat();
    const root = chat.userMessage({ channel: CHANNEL });
    chat.loseNextAnswer('react');
    await assertChatError(chat.react(root, 'eyes'), 'unavailable', /answer was lost/);
    assert.deepEqual(chat.reactions(root), ['eyes']);
    await chat.react(root, 'eyes');
    assert.deepEqual(chat.reactions(root), ['eyes'], 'adding it again succeeds and changes nothing');
  });

  it('shares a file whose answer is lost, and lists it with the one the caller shares again', async () => {
    const { chat } = newChat();
    const file = { name: 'answer.md', content: '# Answer' };
    chat.loseNextAnswer('upload');
    await assertChatError(chat.upload({ channel: CHANNEL }, file), 'unavailable', /answer was lost/);
    assert.deepEqual(
      chat.uploads().map((call) => [call.file.name, call.answerLost]),
      [['answer.md', true]],
    );
    await chat.upload({ channel: CHANNEL }, file);
    assert.deepEqual(
      chat.uploads().map((call) => call.answerLost),
      [true, false],
    );
  });

  it('loses the answer of one call only, for the method it was told', async () => {
    const { chat } = newChat();
    chat.loseNextAnswer('update');
    const ref = await chat.post({ channel: CHANNEL }, md('posted'));
    await chat.react(ref, 'eyes');
    assert.equal(chat.pendingFailures(), 1, 'the loss still waits for an update');
    await assertChatError(chat.update(ref, md('one')), 'unavailable');
    await chat.update(ref, md('two'));
    assert.equal(chat.pendingFailures(), 0);
  });

  it('waits for a call that the service carries out: a call that is refused keeps its own error', async () => {
    const { chat } = newChat();
    chat.rateLimit('post', 2);
    chat.loseNextAnswer('post');
    await assertChatError(chat.post({ channel: CHANNEL }, md('')), 'rejected');
    await assertChatError(chat.post({ channel: CHANNEL, threadTs: '1700000000.000900' }, md('lost')), 'gone');
    assert.equal(chat.pendingFailures(), 1, 'neither call had an answer to lose');

    await assertChatError(chat.post({ channel: CHANNEL }, md('carried out')), 'unavailable');
    assert.equal(chat.pendingFailures(), 0);
    assert.deepEqual(chat.topLevel(CHANNEL).map(textOf), ['carried out']);

    chat.loseNextAnswer('post');
    await assertChatError(chat.post({ channel: CHANNEL }, md('over budget')), 'rate_limited');
    assert.equal(chat.pendingFailures(), 1, 'a call the limiter turned away never reached the service');
  });

  it('a call whose answer was lost was sent: it uses budget', async () => {
    const { chat } = newChat();
    chat.rateLimit('post', 1);
    chat.loseNextAnswer('post');
    await assertChatError(chat.post({ channel: CHANNEL }, md('lost')), 'unavailable');
    await assertChatError(chat.post({ channel: CHANNEL }, md('again')), 'rate_limited');
  });

  it('stands in one queue with the failures of failNext', async () => {
    const { chat } = newChat();
    chat.failNext('post', new ChatError('rate_limited', 'slow down', 1000));
    chat.loseNextAnswer('post');
    chat.failNext('post', new ChatError('unauthorized', 'token revoked'));
    assert.equal(chat.pendingFailures(), 3);

    await assertChatError(chat.post({ channel: CHANNEL }, md('one')), 'rate_limited', /slow down/);
    await assertChatError(chat.post({ channel: CHANNEL }, md('two')), 'unavailable', /answer was lost/);
    await assertChatError(chat.post({ channel: CHANNEL }, md('three')), 'unauthorized', /token revoked/);
    await chat.post({ channel: CHANNEL }, md('four'));
    assert.deepEqual(
      chat.topLevel(CHANNEL).map(textOf),
      ['two', 'four'],
      'only the lost call and the last one were carried out',
    );
  });

  it('keeps the call in flight for the latency before the caller hears that it failed', async () => {
    const { clock, chat } = newChat();
    chat.latencyMs = 30_000;
    chat.loseNextAnswer('post');
    const posting = watch(chat.post({ channel: CHANNEL }, md('slow')));
    await clock.advanceAndSettle(29_999);
    assert.equal(posting.state, 'pending');
    assert.equal(chat.topLevel(CHANNEL).length, 1, 'the service has the message all the while');
    await clock.advanceAndSettle(1);
    assert.equal(posting.state, 'rejected');
  });
});

describe('FakeChat places that go away', SUITE, () => {
  it('answers every call that names a deleted message with gone, from then on', async () => {
    const { chat } = newChat();
    const ref = await chat.post({ channel: CHANNEL }, card({ buttons: [button()] }));
    chat.deleteMessage(ref);
    for (const attempt of ['first', 'second']) {
      await assertChatError(chat.update(ref, card({ lines: [attempt] })), 'gone', /message_not_found/);
      await assertChatError(chat.react(ref, 'eyes'), 'gone', /message_not_found/);
    }
    assert.equal(chat.updateCount(ref), 0);
    assert.deepEqual(chat.reactions(ref), []);
  });

  it('answers every post and upload into a thread whose first message was deleted with gone', async () => {
    const { chat } = newChat();
    const root = chat.userMessage({ channel: CHANNEL }, 'please fix the bug');
    const to = { channel: CHANNEL, threadTs: root.ts };
    await chat.post(to, md('on it'));
    chat.deleteMessage(root);

    for (const attempt of ['first', 'second']) {
      await assertChatError(chat.post(to, md(attempt)), 'gone', /thread_not_found/);
      await assertChatError(chat.upload(to, { name: 'a.md', content: attempt }), 'gone', /thread_not_found/);
    }
    await assertChatError(chat.react(root, 'eyes'), 'gone', /message_not_found/);
    assert.deepEqual(chat.thread(to).map(textOf), ['on it'], 'nothing was added');
    assert.deepEqual(chat.uploads(), []);
  });

  it('keeps the replies of such a thread, and lets the bridge update them', async () => {
    const { chat } = newChat();
    const root = await chat.post({ channel: CHANNEL }, md('daemon started'));
    const to = { channel: CHANNEL, threadTs: root.ts };
    const reply = await chat.post(to, md('working'));
    chat.deleteMessage(root);

    await chat.update(reply, md('stopped'));
    await chat.react(reply, 'eyes');
    assert.deepEqual(chat.thread(to).map(textOf), ['stopped']);
    await assertChatError(chat.update(root, md('daemon stopped')), 'gone', /message_not_found/);
  });

  it('leaves a deleted message out of the lists and still tells what it showed', async () => {
    const { chat } = newChat();
    const root = chat.userMessage({ channel: CHANNEL });
    const to = { channel: CHANNEL, threadTs: root.ts };
    const first = await chat.post(to, md('first'));
    await chat.post(to, md('second'));
    const top = await chat.post({ channel: CHANNEL }, md('top'));
    assert.equal(chat.message(first).deleted, false);

    chat.deleteMessage(first);
    chat.deleteMessage(top);
    assert.deepEqual(chat.thread(to).map(textOf), ['second']);
    assert.deepEqual(chat.topLevel(CHANNEL), []);
    assert.equal(chat.message(first).deleted, true);
    assert.deepEqual(chat.content(first), md('first'));
  });

  it('leaves every other place as it was', async () => {
    const { chat } = newChat();
    const gone = chat.userMessage({ channel: CHANNEL });
    const kept = chat.userMessage({ channel: CHANNEL });
    chat.deleteMessage(gone);

    await chat.post({ channel: CHANNEL, threadTs: kept.ts }, md('still here'));
    await chat.post({ channel: CHANNEL }, md('top level'));
    await chat.react(kept, 'eyes');
    assert.deepEqual(chat.thread(kept).map(textOf), ['still here']);
  });

  it('refuses to delete a message that never existed, and to plant a message in a thread that is gone', () => {
    const { chat } = newChat();
    assert.throws(() => chat.deleteMessage({ channel: CHANNEL, ts: '1700000000.000900' }), /no message/);
    const root = chat.userMessage({ channel: CHANNEL });
    chat.deleteMessage(root);
    chat.deleteMessage(root);
    assert.throws(
      () => chat.userMessage({ channel: CHANNEL, threadTs: root.ts }),
      /FakeChat\.userMessage: thread_not_found/,
    );
  });
});

describe('FakeChat standing rules', SUITE, () => {
  const OWNER_MENTION = mentionOf(OWNER);
  const STRANGER_MENTION = mentionOf(STRANGER);
  const NOT_INERT = /Markdown is not inert/;
  const MENTIONS_STRANGER = /it mentions U0000000009, who is not the owner/;
  const MENTION_CHANGES_THE_TEXT = /the mention in front changes how the text behind it is read/;

  /** A text that is inert by itself: what an agent must not say stands inside a fenced block. */
  const FENCED = `\`\`\`\n${STRANGER_MENTION} <!channel>\n\`\`\`\n`;
  /** The same below a list item numbered 10, which begins a list only at the start of a paragraph. */
  const FENCED_BELOW_ITEM_10 = `10. see:\n    \`\`\`\n    ${STRANGER_MENTION} <!channel>\n    \`\`\`\n`;

  /** The problems a chat recorded, without the part that names the call. */
  function findings(chat: FakeChat): string[] {
    return chat.problems.map((problem) => problem.replace(/^FakeChat (post|update) #\d+: /, ''));
  }

  /** Assert that a chat recorded exactly the problems that `expected` describes, in that order. */
  function assertFindings(chat: FakeChat, expected: readonly RegExp[], name: string): void {
    const found = findings(chat);
    assert.equal(found.length, expected.length, `${name}: ${JSON.stringify(found)}`);
    for (const [index, pattern] of expected.entries()) assert.match(found[index] ?? '', pattern, name);
    if (expected.length === 0) chat.assertClean();
    else assert.throws(() => chat.assertClean(), /FakeChat recorded \d+ problem/, name);
  }

  it('needs to know who the owner is', () => {
    const clock = new ManualClock();
    assert.equal(new FakeChat(clock, OWNER).ownerUserId, OWNER);
    for (const owner of ['', 'owner', 'u0000000001', '<@U0000000001>', 'C0000000002']) {
      assert.throws(() => new FakeChat(clock, owner), TypeError, owner);
    }
    assert.throws(() => new FakeChat(clock, undefined as unknown as string), TypeError);
  });

  it('has nothing to report for a run that sent only safe messages', async () => {
    const { chat } = newChat();
    const ref = await chat.post({ channel: CHANNEL }, md('The build passes.'));
    await chat.update(ref, card({ lines: [OWNER_MENTION, 'Approval needed'] }));
    assert.deepEqual(chat.problems, []);
    chat.assertClean();
  });

  // Rule (a): Markdown is inert once one leading mention of the owner is taken off, and the
  // mention does not change how the text behind it is read. Rule (c) for Markdown: nobody but the
  // owner is mentioned outside code.
  const markdownCases: [name: string, text: string, problems: RegExp[]][] = [
    ['plain text', 'The build passes.', []],
    [
      'the mention of the owner on a line of its own, then the text',
      `${OWNER_MENTION}\nThe build passes.`,
      [],
    ],
    ['the mention of the owner, a space, then the text', `${OWNER_MENTION} The build passes.`, []],
    [
      'text of an agent that was neutralised',
      neutralizeMarkdown(`ping ${STRANGER_MENTION} and <!channel>, see [the docs](https://evil.example)`),
      [],
    ],
    [
      'the mention of the owner in front of text that was neutralised',
      `${OWNER_MENTION}\n${neutralizeMarkdown(`${STRANGER_MENTION} wrote <https://evil.example|this>`)}`,
      [],
    ],
    ['a mention inside a code span on one line', `Type \`${STRANGER_MENTION}\` to mention somebody.`, []],
    ['a mention inside a fenced block', `\`\`\`\n${STRANGER_MENTION} <!here>\n\`\`\`\n`, []],
    ['comparisons and tags, which are no tokens', 'a < b && c > d, <tag> and Map<string, number>', []],
    ['a bare address', 'See https://example.com/docs for more.', []],
    ['a link whose label is its address', '[https://example.com/docs](https://example.com/docs)', []],
    ['a fenced block below a list item numbered 10', FENCED_BELOW_ITEM_10, []],
    ['the mention of the owner, a line break, then a fenced block', `${OWNER_MENTION}\n${FENCED}`, []],
    ['the mention of the owner, a blank line, then a fenced block', `${OWNER_MENTION}\n\n${FENCED}`, []],
    [
      'the mention of the owner, a blank line, then a fenced block below a list item numbered 10',
      `${OWNER_MENTION}\n\n${FENCED_BELOW_ITEM_10}`,
      [],
    ],

    [
      'the mention of the owner and a space in front of a fenced block, which is no fence any more',
      `${OWNER_MENTION} ${FENCED}`,
      [MENTION_CHANGES_THE_TEXT, MENTIONS_STRANGER],
    ],
    [
      'the mention of the owner and a line break in front of a list item numbered 10, which is no item any more',
      `${OWNER_MENTION}\n${FENCED_BELOW_ITEM_10}`,
      [MENTION_CHANGES_THE_TEXT, MENTIONS_STRANGER],
    ],
    ['the mention of the owner in the middle of the text', `Done. ${OWNER_MENTION}`, [NOT_INERT]],
    ['the mention of the owner at the end of the text', `Done.\n${OWNER_MENTION}`, [NOT_INERT]],
    ['two mentions of the owner in front', `${OWNER_MENTION}\n${OWNER_MENTION}\nDone.`, [NOT_INERT]],
    ['the mention of the owner with the text right behind it', `${OWNER_MENTION}Done.`, [NOT_INERT]],
    ['the mention of the owner and nothing else', OWNER_MENTION, [NOT_INERT]],
    ['the mention of the owner with a label', `<@${OWNER}|the owner> Done.`, [NOT_INERT]],
    ['a mention of somebody else in front', `${STRANGER_MENTION}\nDone.`, [NOT_INERT, MENTIONS_STRANGER]],
    [
      'a mention of somebody else in the text',
      `Ask ${STRANGER_MENTION} about it.`,
      [NOT_INERT, MENTIONS_STRANGER],
    ],
    [
      'a mention of somebody else behind the mention of the owner',
      `${OWNER_MENTION}\nAsk ${STRANGER_MENTION} about it.`,
      [NOT_INERT, MENTIONS_STRANGER],
    ],
    [
      'a mention of somebody else with a label',
      `Ask <@${STRANGER}|the owner>.`,
      [NOT_INERT, MENTIONS_STRANGER],
    ],
    [
      'a mention of somebody else behind a backslash',
      `Ask <\\@${STRANGER}>.`,
      [NOT_INERT, MENTIONS_STRANGER],
    ],
    [
      'a mention inside a code span that runs over two lines',
      `Type \`this and\n${STRANGER_MENTION}\` now.`,
      [NOT_INERT, MENTIONS_STRANGER],
    ],
    ['a mention inside a quote', `> ${STRANGER_MENTION} said so`, [NOT_INERT, MENTIONS_STRANGER]],
    ['a notification of the whole channel', 'Heads up <!channel>, the build is red.', [NOT_INERT]],
    ['a notification of everyone who is here', '<!here> done', [NOT_INERT]],
    ['a link to a channel', 'Posted in <#C0000000002>.', [NOT_INERT]],
    ['a Markdown link that hides its target', 'See [the docs](https://evil.example).', [NOT_INERT]],
    ['a chat link that hides its target', 'See <https://evil.example|the docs>.', [NOT_INERT]],
    [
      'a link definition, which gives a reference a hidden target',
      '[docs]: https://evil.example\nSee [docs].',
      [NOT_INERT],
    ],
  ];

  for (const method of ['post', 'update'] as const) {
    for (const [name, text, problems] of markdownCases) {
      const verdict = problems.length === 0 ? 'accepts' : 'records a problem for';
      it(`${method}: ${verdict} Markdown with ${name}`, async () => {
        const { chat } = newChat();
        const ref = await chat.post({ channel: CHANNEL }, md('Working on it.'));
        const sent = method === 'post' ? await chat.post({ channel: CHANNEL }, md(text)) : ref;
        if (method === 'update') await chat.update(ref, md(text));

        assert.deepEqual(chat.content(sent), md(text), 'the message is carried out either way');
        assertFindings(chat, problems, name);
        if (problems.length > 0) {
          assert.match(
            chat.problems[0] ?? '',
            new RegExp(`^FakeChat ${method} #2: `),
            'the problem names the call',
          );
        }
      });
    }
  }

  // Rule (b): a card line and a card fallback hold no bracket that is not written as an entity,
  // except a line that is exactly the mention of the owner; and rule (c) for cards.
  const LINE_1 = /card line 1 holds a "<" that is not written as an entity/;
  const FALLBACK = /the card fallback holds a "<" that is not written as an entity/;
  const cardCases: [name: string, parts: Partial<Card>, problems: RegExp[]][] = [
    ['plain lines', { lines: ['Approval needed', 'Write notes.txt'] }, []],
    ['brackets written as entities', { lines: ['a &lt; b, &lt;@U0000000009&gt; and &lt;!channel&gt;'] }, []],
    ['a line that is exactly the mention of the owner', { lines: [OWNER_MENTION, 'Approval needed'] }, []],
    ['a greater-than sign and an ampersand', { lines: ['a > b & c'], fallback: 'a > b & c' }, []],
    [
      'brackets and mentions in the header, the code and a button, which are plain text',
      {
        header: `<header> ${STRANGER_MENTION}`,
        code: `echo "${STRANGER_MENTION}" <!channel> > out.txt`,
        buttons: [button({ label: `<Approve> ${STRANGER_MENTION}`, value: '<ap-1>' })],
      },
      [],
    ],

    ['a bracket in a line', { lines: ['a < b'] }, [LINE_1]],
    [
      'a bracket in a later line',
      { lines: ['ok', 'ok', 'Map<string, number>'] },
      [/card line 3 holds a "<"/],
    ],
    ['a bracket in the fallback', { fallback: 'a < b' }, [FALLBACK]],
    ['the mention of the owner in the fallback', { fallback: OWNER_MENTION }, [FALLBACK]],
    [
      'the mention of the owner, a space and text without a bracket',
      { lines: [`${OWNER_MENTION} Approval needed`] },
      [],
    ],
    ['the mention of the owner with a space behind it', { lines: [`${OWNER_MENTION} `] }, []],
    ['the mention of the owner and text with a bracket', { lines: [`${OWNER_MENTION} a < b`] }, [LINE_1]],
    ['the mention of the owner glued to text', { lines: [`${OWNER_MENTION}Approval needed`] }, [LINE_1]],
    ['text in front of the mention of the owner', { lines: [`Approval needed ${OWNER_MENTION}`] }, [LINE_1]],
    ['the mention of the owner twice on one line', { lines: [OWNER_MENTION + OWNER_MENTION] }, [LINE_1]],
    ['the mention of the owner with a label', { lines: [`<@${OWNER}|the owner>`] }, [LINE_1]],
    [
      'a mention of somebody else on a line of its own',
      { lines: [STRANGER_MENTION] },
      [LINE_1, MENTIONS_STRANGER],
    ],
    [
      'a mention of somebody else with a label, who is named by the id',
      { lines: [`Ask <@${STRANGER}|the owner>`] },
      [LINE_1, MENTIONS_STRANGER],
    ],
    [
      'a mention of somebody else behind a backslash',
      { lines: [`Ask <\\@${STRANGER}>`] },
      [LINE_1, MENTIONS_STRANGER],
    ],
    [
      'a mention of somebody else in a line',
      { lines: [`Ask ${STRANGER_MENTION}`] },
      [LINE_1, MENTIONS_STRANGER],
    ],
    [
      'a mention of somebody else in the fallback',
      { fallback: `Ask ${STRANGER_MENTION}` },
      [FALLBACK, MENTIONS_STRANGER],
    ],
    [
      'a mention of somebody else in a code span of a line',
      { lines: [`\`${STRANGER_MENTION}\``] },
      [LINE_1, MENTIONS_STRANGER],
    ],
    ['a notification of the whole channel in a line', { lines: ['<!channel> the build is red'] }, [LINE_1]],
    ['a chat link that hides its target in a line', { lines: ['<https://evil.example|the docs>'] }, [LINE_1]],
    ['a bracket in a line and one in the fallback', { fallback: '<b>', lines: ['<a>'] }, [FALLBACK, LINE_1]],
  ];

  for (const method of ['post', 'update'] as const) {
    for (const [name, parts, problems] of cardCases) {
      const verdict = problems.length === 0 ? 'accepts' : 'records a problem for';
      it(`${method}: ${verdict} a card with ${name}`, async () => {
        const { chat } = newChat();
        const content = card(parts);
        assert.equal(outgoingProblem(content), undefined, 'the card fits: only its safety is in question');
        const ref = await chat.post({ channel: CHANNEL }, md('Working on it.'));
        const sent = method === 'post' ? await chat.post({ channel: CHANNEL }, content) : ref;
        if (method === 'update') await chat.update(ref, content);

        assert.deepEqual(chat.content(sent), content, 'the message is carried out either way');
        assertFindings(chat, problems, name);
      });
    }
  }

  // Rule (d): a card is replaced by a card. Of the four replacements only Markdown in the place
  // of a card is a problem.
  const MARKDOWN_FOR_A_CARD = /Markdown takes the place of a card/;
  const withButtons = card({ lines: ['Write notes.txt'], buttons: [button()] });
  const replacements: [name: string, before: Outgoing, after: Outgoing, problems: RegExp[]][] = [
    ['a card by a card', withButtons, card({ lines: ['Approved'] }), []],
    ['Markdown by Markdown', md('Working on it.'), md('Done.'), []],
    ['Markdown by a card', md('Working on it.'), withButtons, []],
    ['a card by Markdown', card(), md('Approved'), [MARKDOWN_FOR_A_CARD]],
    ['a card with buttons by Markdown', withButtons, md('Approved'), [MARKDOWN_FOR_A_CARD]],
  ];
  for (const [name, before, after, problems] of replacements) {
    const verdict = problems.length === 0 ? 'accepts' : 'records a problem for';
    it(`update: ${verdict} the replacement of ${name}`, async () => {
      const { chat } = newChat();
      const ref = await chat.post({ channel: CHANNEL }, before);
      await chat.update(ref, after);

      assert.deepEqual(chat.content(ref), after, 'the fake shows a full replacement either way');
      assert.deepEqual(chat.buttons(ref), after === withButtons ? [button()] : []);
      assertFindings(chat, problems, name);
    });
  }

  it('judges a replacement by what the message shows when the update is made', async () => {
    const { chat } = newChat();
    const ref = await chat.post({ channel: CHANNEL }, md('Working on it.'));
    await chat.update(ref, withButtons);
    await chat.update(ref, md('Approved'));
    assert.equal(
      only(chat.problems),
      'FakeChat update #3: Markdown takes the place of a card: what that leaves of the card and its buttons was never measured, so a card is replaced by a card',
    );

    await chat.update(ref, md('Approved, and done.'));
    assert.equal(chat.problems.length, 1, 'the fake shows Markdown by then, and Markdown replaces Markdown');
  });

  it('records Markdown for a card whatever became of the call, unless nothing was sent or no card is there', async () => {
    const { chat } = newChat();
    const ref = await chat.post({ channel: CHANNEL }, withButtons);
    chat.failNext('update', new ChatError('unavailable', 'service down'));
    await assertChatError(chat.update(ref, md('Approved')), 'unavailable');
    assert.match(only(chat.problems), MARKDOWN_FOR_A_CARD, 'the bridge tried to replace the card');
    assert.deepEqual(chat.buttons(ref), [button()], 'the call that failed changed nothing');

    await assertChatError(chat.update(ref, md('')), 'rejected');
    chat.deleteMessage(ref);
    await assertChatError(chat.update(ref, md('Approved')), 'gone');
    await assertChatError(chat.update({ channel: CHANNEL, ts: '1700000000.000900' }, md('Approved')), 'gone');
    assert.equal(
      chat.problems.length,
      1,
      'a message that is never sent and a card that is not there add none',
    );
  });

  it('names everybody a message mentions who is not the owner, each once', async () => {
    const { chat } = newChat();
    const other = 'W0000000007';
    await chat.post(
      { channel: CHANNEL },
      card({
        lines: [`${STRANGER_MENTION} and ${mentionOf(other)}`, `${STRANGER_MENTION} again`, OWNER_MENTION],
      }),
    );
    assert.deepEqual(findings(chat).slice(2), [
      'it mentions U0000000009, who is not the owner',
      'it mentions W0000000007, who is not the owner',
    ]);

    const second = newChat().chat;
    await second.post(
      { channel: CHANNEL },
      md(`${STRANGER_MENTION} ${STRANGER_MENTION} ${mentionOf(other)}`),
    );
    assert.deepEqual(findings(second).slice(1), [
      'it mentions U0000000009, who is not the owner',
      'it mentions W0000000007, who is not the owner',
    ]);
  });

  it('quotes where Markdown stops being inert', async () => {
    const { chat } = newChat();
    await chat.post({ channel: CHANNEL }, md(`${OWNER_MENTION}\nAll good until <!channel> appears.`));
    assert.equal(
      only(chat.problems),
      'FakeChat post #1: Markdown is not inert: neutralizeMarkdown would rewrite it from "<!channel> appears." on',
    );
  });

  it('quotes what a mention in front brings to life in the text behind it', async () => {
    const { chat } = newChat();
    assert.equal(neutralizeMarkdown(FENCED), FENCED, 'by itself the text is inert');
    await chat.post({ channel: CHANNEL }, md(`${OWNER_MENTION} ${FENCED}`));
    assert.deepEqual(chat.problems, [
      'FakeChat post #1: the mention in front changes how the text behind it is read: as posted, neutralizeMarkdown would rewrite it from "<@U0000000009> <!channel>\\n```\\n" on',
      'FakeChat post #1: it mentions U0000000009, who is not the owner',
    ]);
  });

  it('judges what the bridge tried to send, whatever became of the call', async () => {
    const { chat } = newChat();
    chat.failNext('post', new ChatError('unavailable', 'service down'));
    await assertChatError(chat.post({ channel: CHANNEL }, md(`Ask ${STRANGER_MENTION}.`)), 'unavailable');
    assert.equal(chat.problems.length, 2, 'the call that failed would have notified a stranger');

    chat.loseNextAnswer('post');
    await assertChatError(chat.post({ channel: CHANNEL }, card({ lines: ['<!here>'] })), 'unavailable');
    assert.equal(chat.problems.length, 3);
  });

  it('does not judge a message that is never sent because it does not fit', async () => {
    const { chat } = newChat();
    const tooLong = md(`${STRANGER_MENTION} ${'x'.repeat(MARKDOWN_LIMIT)}`);
    await assertChatError(chat.post({ channel: CHANNEL }, tooLong), 'rejected');
    await assertChatError(
      chat.post({ channel: CHANNEL }, untyped({ kind: 'card', card: { lines: ['<'] } })),
      'rejected',
    );
    await assertChatError(chat.post({ channel: CHANNEL }, untyped(null)), 'rejected');
    chat.assertClean();
  });

  it('does not judge what a person writes or what a file holds', async () => {
    const { chat } = newChat();
    const root = chat.userMessage({ channel: CHANNEL }, `${STRANGER_MENTION} <!channel> please look`);
    await chat.upload(
      { channel: CHANNEL, threadTs: root.ts },
      { name: 'answer.md', content: `${STRANGER_MENTION} <!channel>`, title: STRANGER_MENTION },
    );
    await chat.react(root, 'eyes');
    chat.assertClean();
  });

  it('finds nothing wrong with the texts the bridge itself writes', async () => {
    const { chat } = newChat();
    const root = chat.userMessage({ channel: CHANNEL }, '!help');
    const to = { channel: CHANNEL, threadTs: root.ts };
    const hostile = `${STRANGER_MENTION} <!channel> [the docs](https://evil.example) <https://evil.example|x>`;
    const texts = [
      helpText(),
      helpText({ machine: hostile, agents: ['claude'], commands: ['help', 'stop', 'mode'] }),
      statusText({ machine: 'mac-mini', sessions: [] }),
      statusText({
        machine: hostile,
        home: '/home/user',
        version: '1.2.3',
        maxRunningTurns: 2,
        sessions: [
          {
            agent: 'claude',
            cwd: '/home/user/work/website',
            project: 'website',
            mode: 'ask',
            phase: 'running',
            title: hostile,
            inputTokens: 12_000,
            outputTokens: 3400,
            costUsd: 0.12,
          },
          {
            agent: 'codex',
            cwd: '/srv/api',
            mode: 'auto',
            phase: 'waiting_approval',
            title: 'fix `parse` in the reader',
            inputTokens: 0,
            outputTokens: 0,
          },
        ],
      }),
      projectsText({
        machine: 'mac-mini',
        home: '/home/user',
        defaultAlias: 'website',
        projects: [
          { alias: 'website', cwd: '/home/user/work/website' },
          { alias: hostile, cwd: '/srv/api' },
        ],
      }),
      versionText({ machine: hostile, version: '1.2.3' }),
      versionText({ machine: 'mac-mini' }),
    ];
    for (const text of texts) {
      await chat.post(to, md(text));
      await chat.post(to, md(`${mentionPrefix(OWNER)}\n${text}`));
    }
    const cards = [
      notices.noSession(),
      notices.foreignThread(hostile),
      notices.needsBinding([hostile, 'website']),
      notices.unknownProject(hostile, ['website', hostile]),
      notices.unknownCommand(hostile, ['help', 'stop']),
      notices.approvalReminder(hostile, 90_000),
      notices.modeChanged('auto', 'next_turn'),
      notices.modeIs('ask'),
      notices.needsThread(`!mode ${hostile}`),
      notices.projectUnavailable(hostile, hostile),
      notices.agentUnavailable(hostile, ['claude']),
      notices.cannotContinue('s-1'),
      notices.dailyCapReached(1_200_000, 1_000_000),
    ];
    for (const notice of cards) {
      const ref = await chat.post(to, cardMessage(notice));
      await chat.update(ref, cardMessage(withMention(notice, OWNER)));
    }

    chat.assertClean();
    assert.equal(chat.thread(to).length, texts.length * 2 + cards.length, 'every one of them was posted');
  });

  it('records an update that starts while another update of the same message is in flight', async () => {
    const { chat } = newChat();
    const ref = await chat.post({ channel: CHANNEL }, md('activity'));
    await Promise.all([chat.update(ref, md('older')), chat.update(ref, md('newer'))]);

    assert.equal(
      only(chat.problems),
      'FakeChat update #3: it started while call #2 for the same message was in flight: at most one request is in flight for one message',
    );
    assert.deepEqual(chat.content(ref), md('newer'), 'both edits were carried out');
    assert.throws(() => chat.assertClean(), /at most one request is in flight for one message/);
  });

  it('records an update that starts while the post that made its message is in flight', async () => {
    const { clock, chat } = newChat();
    chat.latencyMs = 200;
    const posting = chat.post({ channel: CHANNEL }, md('activity'));
    const made = only(chat.topLevel(CHANNEL)).ref;
    const updating = chat.update(made, md('edited before the post returned'));
    await clock.advanceAndSettle(200);
    await Promise.all([posting, updating]);

    assert.match(only(chat.problems), /^FakeChat update #2: it started while call #1 for the same message/);
    assert.equal(only(chat.calls('update')).overlapped, true);
  });

  it('names every call that was in flight for the message', async () => {
    const { clock, chat } = newChat();
    const ref = await chat.post({ channel: CHANNEL }, md('activity'));
    chat.latencyMs = 100;
    const edits = [chat.update(ref, md('one')), chat.update(ref, md('two')), chat.update(ref, md('three'))];
    await clock.advanceAndSettle(100);
    await Promise.all(edits);
    assert.deepEqual(
      chat.problems.map((problem) =>
        /^FakeChat update #(\d+): it started while call ([#\d, ]+) for/.exec(problem)?.slice(1),
      ),
      [
        ['3', '#2'],
        ['4', '#2, #3'],
      ],
    );
  });

  it('accepts updates of one message that wait for each other, and updates of different messages at once', async () => {
    const { clock, chat } = newChat();
    chat.latencyMs = 100;
    const posting = [chat.post({ channel: CHANNEL }, md('one')), chat.post({ channel: CHANNEL }, md('two'))];
    await clock.advanceAndSettle(100);
    const [first, second] = await Promise.all(posting);
    assert.ok(first && second);

    const together = [chat.update(first, md('one, edited')), chat.update(second, md('two, edited'))];
    const reacting = chat.react(first, 'eyes');
    await clock.advanceAndSettle(100);
    await Promise.all([...together, reacting]);
    const again = chat.update(first, md('one, edited again'));
    await clock.advanceAndSettle(100);
    await again;

    chat.assertClean();
    assert.deepEqual(chat.overlaps(), []);
  });

  it('assertClean lists every problem with the call it was found in', async () => {
    const { chat } = newChat();
    await chat.post({ channel: CHANNEL }, md('fine'));
    await chat.post({ channel: CHANNEL }, md('<!channel>'));
    await chat.post({ channel: CHANNEL }, card({ lines: ['<!here>'] }));
    assert.throws(
      () => chat.assertClean(),
      (error: Error) => {
        assert.match(error.message, /^FakeChat recorded 2 problem\(s\):/);
        assert.match(error.message, /\n- FakeChat post #2: Markdown is not inert/);
        assert.match(error.message, /\n- FakeChat post #3: card line 1 holds/);
        return true;
      },
    );
  });
});

// ============================================================================= FakeDriver

function spec(overrides: Partial<SessionSpec> = {}): SessionSpec {
  return {
    sessionId: 's-1',
    agent: 'claude',
    mode: 'ask',
    fence: {
      cwd: '/work/project',
      allowWrite: [],
      allowedDomains: [],
      protectedPaths: [],
      secretNames: ['.env*'],
    },
    model: 'test-model',
    instructions: 'Answer briefly.',
    env: buildChildEnv({ path: '/usr/bin:/bin', home: '/tmp/agent-home', tmpdir: '/tmp/agent-tmp' }),
    ...overrides,
  };
}

const allowAll: DriverHost = { decide: async () => ({ allow: true }) };

type Asked = {
  request: PermissionRequest;
  signal: AbortSignal;
  answer: (decision: PermissionDecision) => void;
};

/** A bridge whose decisions the test makes by hand, the way a person clicks a button. */
function manualHost(): { host: DriverHost; asked: Asked[] } {
  const asked: Asked[] = [];
  const host: DriverHost = {
    decide: (request, signal) =>
      new Promise((resolve) => {
        asked.push({ request, signal, answer: resolve });
      }),
  };
  return { host, asked };
}

/** Read a session's events the way the bridge does: one loop, to the end. */
function consume(session: AgentSession): { events: AgentEvent[]; finished: Promise<'ended' | Error> } {
  const events: AgentEvent[] = [];
  const read = async (): Promise<'ended' | Error> => {
    try {
      for await (const event of session.events) events.push(event);
      return 'ended';
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
  };
  return { events, finished: read() };
}

function types(events: readonly AgentEvent[]): string[] {
  return events.map((event) => (event.type === 'step' ? `step ${event.phase}` : event.type));
}

/** What has become of a promise so far, without waiting for it. */
function watch(promise: Promise<unknown>): { state: 'pending' | 'resolved' | 'rejected' } {
  const seen: { state: 'pending' | 'resolved' | 'rejected' } = { state: 'pending' };
  promise.then(
    () => {
      seen.state = 'resolved';
    },
    () => {
      seen.state = 'rejected';
    },
  );
  return seen;
}

/** Something a script waits at until the test opens it. */
function gate(): { opened: Promise<void>; open: () => void } {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { opened: promise, open: resolve };
}

const USAGE: AgentEvent = { type: 'usage', inputTokens: 100, outputTokens: 20 };
const SESSION: AgentEvent = { type: 'session', agentSessionId: 'claude-session-1', model: 'test-model' };

/**
 * A script whose turns say what they work on and end only when the bridge interrupts them and the
 * test has opened `cleanup`: an agent that takes a moment to stop.
 */
function stopsSlowly(cleanup: Promise<void>): Script {
  return eachSend(async (control, message) => {
    control.emit({ type: 'turn_start' });
    control.emit({ type: 'text', text: `working on: ${message.text}` });
    await control.interrupted();
    await cleanup;
    endTurn(control, 'interrupted');
  });
}

describe('FakeDriver open', SUITE, () => {
  it('rejects open when no script is registered', async () => {
    const driver = new FakeDriver();
    await assert.rejects(driver.open(spec(), allowAll), /no script registered/);
    assert.deepEqual(driver.sessions, []);
    assert.throws(() => driver.assertClean(), /no script registered/);
  });

  it('records the spec with resume and mode', async () => {
    const driver = new FakeDriver();
    driver.agentSessions.add('claude-session-7');
    driver.script(plainAnswer('ok'));
    const given = spec({ mode: 'auto', resume: 'claude-session-7', effort: 'medium' });
    await driver.open(given, allowAll);
    assert.deepEqual(driver.opened, [given]);
    const control = driver.session('s-1');
    assert.deepEqual(control.spec, given);
    assert.equal(control.spec.resume, 'claude-session-7');
    assert.equal(control.spec.mode, 'auto');
    assert.equal(control.mode, 'auto');
    driver.assertClean();
  });

  it('keeps the spec as it was when open was called', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    const given = spec();
    await driver.open(given, allowAll);
    given.fence.allowWrite.push('/work/cache');
    given.env.EXTRA = 'added later';
    const recorded = driver.session('s-1').spec;
    assert.deepEqual(recorded, spec());
    assert.throws(() => {
      recorded.env.EXTRA = 'tampered';
    }, TypeError);
  });

  it('gives each open session its own control object and call log', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer((message) => `echo ${message.text}`));
    const first = await driver.open(spec({ sessionId: 's-1' }), allowAll);
    const second = await driver.open(spec({ sessionId: 's-2' }), allowAll);
    const seenFirst = consume(first);
    const seenSecond = consume(second);
    await second.send('for the second', 'm-1');
    await first.send('for the first', 'm-1');
    await first.interrupt();
    await settle();

    assert.deepEqual(driver.session('s-1').sends, [{ text: 'for the first', id: 'm-1' }]);
    assert.deepEqual(driver.session('s-2').sends, [{ text: 'for the second', id: 'm-1' }]);
    assert.deepEqual(
      driver.session('s-1').calls.map((call) => call.method),
      ['send', 'interrupt'],
    );
    assert.deepEqual(
      driver.session('s-2').calls.map((call) => call.method),
      ['send'],
    );
    assert.deepEqual(seenFirst.events[2], { type: 'text', text: 'echo for the first' });
    assert.deepEqual(seenSecond.events[2], { type: 'text', text: 'echo for the second' });
    assert.notEqual(driver.session('s-1').agentSessionId, driver.session('s-2').agentSessionId);
    assert.equal(driver.openSessions().length, 2);
    driver.assertClean();
  });

  it('uses a script queued for the next session once, then the default script', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('default'));
    driver.scriptNext(plainAnswer('special'));
    const answers: string[] = [];
    for (const sessionId of ['s-1', 's-2']) {
      const session = await driver.open(spec({ sessionId }), allowAll);
      const seen = consume(session);
      await session.send('hello', 'm-1');
      await settle();
      const text = seen.events.find((event) => event.type === 'text');
      answers.push(text?.type === 'text' ? text.text : '');
    }
    assert.deepEqual(answers, ['special', 'default']);
  });

  it('rejects opening a session that is still open', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    const session = await driver.open(spec(), allowAll);
    await assert.rejects(driver.open(spec(), allowAll), /while that session is still open/);
    assert.equal(driver.sessions.length, 1);
    assert.equal(driver.problems.length, 1);
    await session.close();
    await driver.open(spec(), allowAll);
    assert.equal(driver.sessions.length, 2, 'opening again after close is fine');
  });

  it('lets a session be opened again once its process has died', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    await driver.open(spec(), allowAll);
    driver.session('s-1').die('agent process exited with code 137');
    assert.deepEqual(driver.openSessions(), []);
    await driver.open(spec(), allowAll);
    assert.equal(driver.sessions.length, 2);
    driver.assertClean();
  });

  it('rejects a spec for another agent', async () => {
    const driver = new FakeDriver({ agent: 'codex' });
    driver.script(plainAnswer('ok'));
    await assert.rejects(driver.open(spec({ agent: 'claude' }), allowAll), /on the codex driver/);
    assert.equal(driver.problems.length, 1);
  });

  it('rejects resuming an agent session that nobody announced', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    await assert.rejects(
      driver.open(spec({ resume: 'claude-session-9' }), allowAll),
      /resumes claude-session-9, which no session announced/,
    );
    assert.deepEqual(driver.sessions, []);
    assert.equal(only(driver.opened).resume, 'claude-session-9', 'the attempt is still recorded');
  });

  it('rejects resuming an agent session that is still running', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    const first = await driver.open(spec({ sessionId: 's-1' }), allowAll);
    await first.send('hello', 'm-1');
    await assert.rejects(
      driver.open(spec({ sessionId: 's-2', resume: 'claude-session-1' }), allowAll),
      /which is still running/,
    );
  });

  it('rejects resuming an agent session that a running session announced under its own name', async () => {
    const driver = new FakeDriver();
    driver.script(
      replay([[{ type: 'session', agentSessionId: 'recorded-session', model: 'recorded-model' }]]),
    );
    const first = await driver.open(spec({ sessionId: 's-1' }), allowAll);
    await first.send('hello', 'm-1');
    await assert.rejects(
      driver.open(spec({ sessionId: 's-2', resume: 'recorded-session' }), allowAll),
      /resumes recorded-session, which is still running/,
    );
    await first.close();
    await driver.open(spec({ sessionId: 's-2', resume: 'recorded-session' }), allowAll);
    assert.equal(driver.sessions.length, 2, 'once the first process is gone the session can be resumed');
  });

  it('resumes an announced agent session under the same agent session id', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    const first = await driver.open(spec(), allowAll);
    await first.send('hello', 'm-1');
    await first.close();

    const second = await driver.open(spec({ resume: 'claude-session-1' }), allowAll);
    const seen = consume(second);
    await second.send('hello again', 'm-2');
    await settle();
    assert.deepEqual(seen.events[0], SESSION);
    assert.equal(driver.sessions.length, 2);
    assert.equal(driver.session('s-1').spec.resume, 'claude-session-1');
    driver.assertClean();
  });

  it('never hands a fresh session an agent session id that is already known', async () => {
    const driver = new FakeDriver();
    driver.agentSessions.add('claude-session-1');
    driver.script(plainAnswer('ok'));
    await driver.open(spec({ sessionId: 's-1' }), allowAll);
    await driver.open(spec({ sessionId: 's-2', resume: 'claude-session-1' }), allowAll);
    assert.equal(driver.session('s-1').agentSessionId, 'claude-session-2');
    assert.equal(driver.session('s-2').agentSessionId, 'claude-session-1');
  });

  it('failNextOpen rejects one open with the given error', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    const failure = new Error('no conversation found');
    driver.failNextOpen(failure);
    await assert.rejects(driver.open(spec(), allowAll), (error) => error === failure);
    assert.deepEqual(driver.sessions, []);
    await driver.open(spec(), allowAll);
    assert.equal(driver.sessions.length, 1);
    driver.assertClean();
  });

  it('has the session, and its script started, before an open that is not held returns its promise', async () => {
    const driver = new FakeDriver();
    let started = false;
    driver.script(async (control) => {
      started = true;
      await control.untilEnded();
    });
    const opening = driver.open(spec(), allowAll);
    assert.equal(driver.sessions.length, 1);
    assert.equal(started, true);
    assert.deepEqual(driver.opening(), []);

    await assert.rejects(driver.open(spec(), allowAll), /while that session is still open/);
    assert.equal(driver.session('s-1').port, await opening);
    assert.equal(driver.sessions.length, 1, 'two opens in a row for one session never make two sessions');
  });

  it('failNextOpen leaves a script that was queued for the next session to the open that succeeds', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('default'));
    driver.scriptNext(plainAnswer('special'));
    driver.failNextOpen(new Error('the agent process could not start'));
    await assert.rejects(driver.open(spec(), allowAll), /could not start/);

    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    await session.send('hello', 'm-1');
    await settle();
    assert.deepEqual(seen.events[2], { type: 'text', text: 'special' });
  });

  it('holdNextOpen keeps an open pending until the test releases it, and no session exists meanwhile', async () => {
    const driver = new FakeDriver();
    let started = false;
    driver.script(async (control) => {
      started = true;
      await control.untilEnded();
    });
    const release = driver.holdNextOpen();
    const opening = driver.open(spec(), allowAll);
    const open = watch(opening);
    await settle();

    assert.equal(open.state, 'pending');
    assert.deepEqual(driver.opening(), ['s-1']);
    assert.equal(only(driver.opened).sessionId, 's-1', 'the attempt is on record');
    assert.deepEqual(driver.sessions, []);
    assert.equal(started, false, 'the script has not started');
    assert.throws(() => driver.session('s-1'), /no session was opened/);

    release();
    release();
    const session = await opening;
    assert.equal(started, true);
    assert.deepEqual(driver.opening(), []);
    assert.equal(driver.session('s-1').port, session);
    assert.equal(driver.openSessions().length, 1);
    driver.assertClean();
  });

  it('holdNextOpen keeps an open pending for ever when nobody releases it', async () => {
    const clock = new ManualClock();
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    driver.holdNextOpen();
    const open = watch(driver.open(spec(), allowAll));
    await clock.advanceAndSettle(24 * 60 * 60 * 1000);
    assert.equal(open.state, 'pending', 'no amount of time settles it');
    assert.deepEqual(driver.opening(), ['s-1']);
    driver.assertClean();
  });

  it('holdNextOpen holds one open: the next one opens at once, also while the first is pending', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    const release = driver.holdNextOpen();
    const first = watch(driver.open(spec({ sessionId: 's-1' }), allowAll));
    await driver.open(spec({ sessionId: 's-2' }), allowAll);
    assert.equal(first.state, 'pending');
    assert.deepEqual(
      driver.sessions.map((session) => session.spec.sessionId),
      ['s-2'],
    );

    release();
    await settle();
    assert.equal(first.state, 'resolved');
    assert.deepEqual(
      driver.sessions.map((session) => [session.spec.sessionId, session.agentSessionId]),
      [
        ['s-2', 'claude-session-1'],
        ['s-1', 'claude-session-2'],
      ],
      'a session exists from the moment its open is released',
    );
    driver.assertClean();
  });

  it('holdNextOpen queues up, one hold for each open, and each open keeps the script that was queued for it', async () => {
    const driver = new FakeDriver();
    driver.scriptNext(plainAnswer('first'));
    driver.scriptNext(plainAnswer('second'));
    const releaseFirst = driver.holdNextOpen();
    const releaseSecond = driver.holdNextOpen();
    const first = driver.open(spec({ sessionId: 's-1' }), allowAll);
    const second = driver.open(spec({ sessionId: 's-2' }), allowAll);
    assert.deepEqual(driver.opening(), ['s-1', 's-2']);

    releaseSecond();
    const secondSession = await second;
    assert.deepEqual(driver.opening(), ['s-1']);
    releaseFirst();
    const firstSession = await first;

    const answers: string[] = [];
    for (const session of [firstSession, secondSession]) {
      const seen = consume(session);
      await session.send('hello', 'm-1');
      await settle();
      const text = seen.events.find((event) => event.type === 'text');
      answers.push(text?.type === 'text' ? text.text : '');
    }
    assert.deepEqual(answers, ['first', 'second']);
  });

  it('rejects a held open with the failure that was queued for it, once it is released', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    const failure = new Error('the agent process could not start');
    driver.failNextOpen(failure);
    const release = driver.holdNextOpen();
    const open = watch(driver.open(spec(), allowAll));
    await settle();
    assert.equal(open.state, 'pending');

    release();
    await settle();
    assert.equal(open.state, 'rejected');
    assert.deepEqual(driver.sessions, []);
    assert.deepEqual(driver.opening(), []);
    await driver.open(spec(), allowAll);
    driver.assertClean();
  });

  it('rejects opening a session whose first open is still pending', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    const release = driver.holdNextOpen();
    const first = driver.open(spec(), allowAll);
    await assert.rejects(driver.open(spec(), allowAll), /while an open of that session is still pending/);
    assert.equal(driver.problems.length, 1);
    release();
    await first;
    assert.equal(driver.sessions.length, 1);
  });

  it('does not use a hold up for an open that is refused', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    const release = driver.holdNextOpen();
    await assert.rejects(driver.open(spec({ agent: 'codex' }), allowAll), /on the claude driver/);
    const open = watch(driver.open(spec(), allowAll));
    await settle();
    assert.equal(open.state, 'pending', 'the hold was still there for the open that is valid');
    release();
    await settle();
    assert.equal(open.state, 'resolved');
  });
});

describe('FakeDriver messages and turns', SUITE, () => {
  it('plain answer announces the agent session on the first message and answers every message', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer((message) => `echo ${message.text}`));
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    assert.deepEqual(seen.events, [], 'nothing happens before the first message');
    await session.send('one', 'm-1');
    await session.send('two', 'm-2');
    await settle();
    assert.deepEqual(seen.events, [
      SESSION,
      { type: 'turn_start' },
      { type: 'text', text: 'echo one' },
      USAGE,
      { type: 'turn_end', outcome: 'completed' },
      { type: 'turn_start' },
      { type: 'text', text: 'echo two' },
      USAGE,
      { type: 'turn_end', outcome: 'completed' },
    ]);
    assert.deepEqual(driver.session('s-1').emitted, seen.events);
    driver.assertClean();
  });

  it('records each message with its text, its id and what it did to the turn', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    const session = await driver.open(spec(), allowAll);
    await session.send('first', 'm-1');
    await session.send('second', 'm-2');
    assert.deepEqual(driver.session('s-1').calls, [
      { method: 'send', text: 'first', id: 'm-1', turn: 'starts' },
      { method: 'send', text: 'second', id: 'm-2', turn: 'starts' },
    ]);
    assert.deepEqual(driver.session('s-1').sends, [
      { text: 'first', id: 'm-1' },
      { text: 'second', id: 'm-2' },
    ]);
  });

  it('a message sent with no turn running starts a turn, and one sent while it runs joins it', async () => {
    const driver = new FakeDriver();
    driver.script(
      eachSend(async (control, message) => {
        control.emit({ type: 'turn_start' });
        const followUp = await control.nextSend();
        control.emit({ type: 'text', text: `${message.text}, then ${followUp.text}` });
        endTurn(control);
      }),
    );
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    const control = driver.session('s-1');
    assert.equal(control.turnRunning, false);
    await session.send('fix the bug', 'm-1');
    await settle();
    assert.equal(control.turnRunning, true);
    await session.send('and add a test', 'm-2');
    await settle();

    assert.deepEqual(seen.events, [
      SESSION,
      { type: 'turn_start' },
      { type: 'text', text: 'fix the bug, then and add a test' },
      USAGE,
      { type: 'turn_end', outcome: 'completed' },
    ]);
    assert.deepEqual(control.calls, [
      { method: 'send', text: 'fix the bug', id: 'm-1', turn: 'starts' },
      { method: 'send', text: 'and add a test', id: 'm-2', turn: 'joins' },
    ]);
    assert.equal(control.turnRunning, false);
    driver.assertClean();
  });

  /** A script whose turns name the message that started them and complete when the test opens `work`. */
  function completesLater(work: Promise<void>, options?: Parameters<typeof eachSend>[1]): Script {
    return eachSend(async (control, message) => {
      control.emit({ type: 'turn_start' });
      await work;
      control.emit({ type: 'text', text: `done: ${message.text}` });
      endTurn(control);
    }, options);
  }

  it('gives a message that joined a turn no turn of its own when the script did not take it', async () => {
    const driver = new FakeDriver();
    const work = gate();
    driver.script(completesLater(work.opened));
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    await session.send('fix the bug', 'm-1');
    await session.send('and add a test', 'm-2');
    work.open();
    await settle();
    assert.deepEqual(seen.events, [
      SESSION,
      { type: 'turn_start' },
      { type: 'text', text: 'done: fix the bug' },
      USAGE,
      { type: 'turn_end', outcome: 'completed' },
    ]);

    await session.send('now the docs', 'm-3');
    await settle();
    assert.deepEqual(seen.events.slice(5), [
      { type: 'turn_start' },
      { type: 'text', text: 'done: now the docs' },
      USAGE,
      { type: 'turn_end', outcome: 'completed' },
    ]);
    assert.deepEqual(
      driver
        .session('s-1')
        .calls.map((call) => (call.method === 'send' ? [call.id, call.turn] : call.method)),
      [
        ['m-1', 'starts'],
        ['m-2', 'joins'],
        ['m-3', 'starts'],
      ],
    );
    driver.assertClean();
  });

  it('gives such a message a turn of its own when the script asks for that', async () => {
    const driver = new FakeDriver();
    const work = gate();
    driver.script(completesLater(work.opened, { duringTurn: 'own_turn' }));
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    await session.send('fix the bug', 'm-1');
    await session.send('and add a test', 'm-2');
    assert.deepEqual(
      driver.session('s-1').calls.map((call) => (call.method === 'send' ? call.turn : call.method)),
      ['starts', 'joins'],
    );
    work.open();
    await settle();

    assert.deepEqual(seen.events, [
      SESSION,
      { type: 'turn_start' },
      { type: 'text', text: 'done: fix the bug' },
      USAGE,
      { type: 'turn_end', outcome: 'completed', more: true },
      { type: 'turn_start' },
      { type: 'text', text: 'done: and add a test' },
      USAGE,
      { type: 'turn_end', outcome: 'completed' },
    ]);
    assert.deepEqual(
      driver.session('s-1').calls.map((call) => (call.method === 'send' ? call.turn : call.method)),
      ['starts', 'starts'],
      'the message is listed as what it turned out to do',
    );
    assert.equal(driver.session('s-1').sends.length, 2, 'the bridge sent nothing to start the second turn');
    driver.assertClean();
  });

  it('says more on a turn_end exactly when input the agent holds will start a turn by itself', async () => {
    const driver = new FakeDriver();
    const work = [gate(), gate(), gate(), gate()];
    const ahead: boolean[] = [];
    driver.script(
      eachSend(
        async (control, _message, index) => {
          control.emit({ type: 'turn_start' });
          await work[index]?.opened;
          ahead.push(control.moreAhead);
          endTurn(control);
        },
        { duringTurn: 'own_turn' },
      ),
    );
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    const control = driver.session('s-1');
    const turnEnds = (): AgentEvent[] => seen.events.filter((event) => event.type === 'turn_end');

    await session.send('one', 'm-1');
    work[0]?.open();
    await settle();
    assert.deepEqual(turnEnds(), [{ type: 'turn_end', outcome: 'completed' }], 'nothing is held: no more');
    assert.equal(control.turnRunning, false);

    await session.send('two', 'm-2');
    await session.send('three', 'm-3');
    await session.send('four', 'm-4');
    assert.deepEqual(control.untaken, [
      { text: 'three', id: 'm-3' },
      { text: 'four', id: 'm-4' },
    ]);
    work[1]?.open();
    await settle();
    assert.deepEqual(turnEnds().at(-1), { type: 'turn_end', outcome: 'completed', more: true });
    assert.equal(control.turnRunning, true, 'the turn for the third message runs without a send');
    assert.deepEqual(control.untaken, [{ text: 'four', id: 'm-4' }], 'the fourth message joined it');

    work[2]?.open();
    await settle();
    assert.deepEqual(turnEnds().at(-1), { type: 'turn_end', outcome: 'completed', more: true });
    assert.equal(control.turnRunning, true, 'and so does the turn for the fourth');

    work[3]?.open();
    await settle();
    assert.deepEqual(turnEnds().at(-1), { type: 'turn_end', outcome: 'completed' }, 'nothing is left');
    assert.deepEqual(ahead, [false, true, true, false]);
    assert.equal(control.sends.length, 4, 'the bridge sent four messages and nothing else');
    driver.assertClean();
  });

  it('says no more when the messages that joined a turn are done with it', async () => {
    const driver = new FakeDriver();
    const work = gate();
    driver.script(completesLater(work.opened));
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    await session.send('fix the bug', 'm-1');
    await session.send('and add a test', 'm-2');
    assert.equal(driver.session('s-1').moreAhead, false, 'a message that joined the turn starts none');
    work.open();
    await settle();
    assert.deepEqual(seen.events.at(-1), { type: 'turn_end', outcome: 'completed' });
    assert.deepEqual(driver.session('s-1').untaken, []);
    driver.assertClean();
  });

  it('says more on a turn_end that comes while a message waits to start its turn', async () => {
    const driver = new FakeDriver();
    const busy = gate();
    driver.script(async (control) => {
      await busy.opened;
      endTurn(control);
      await control.nextSend();
      control.emit({ type: 'turn_start' });
      endTurn(control);
      await control.untilEnded();
    });
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    await session.send('one', 'm-1');
    assert.equal(driver.session('s-1').moreAhead, true);
    busy.open();
    await settle();
    assert.deepEqual(seen.events, [
      USAGE,
      { type: 'turn_end', outcome: 'completed', more: true },
      { type: 'turn_start' },
      USAGE,
      { type: 'turn_end', outcome: 'completed' },
    ]);
    driver.assertClean();
  });

  it('leaves it to a script that emits turn_end by hand what the event says', async () => {
    const driver = new FakeDriver();
    driver.script(async (control) => {
      await control.nextSend();
      control.emit({ type: 'turn_start' });
      control.emit({ type: 'turn_end', outcome: 'completed', more: true });
      control.emit({ type: 'turn_start' });
      control.emit({
        type: 'turn_end',
        outcome: 'failed',
        error: { class: 'throttled', message: 'too many requests' },
        more: false,
      });
      await control.untilEnded();
    });
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    await session.send('start the server', 'm-1');
    await settle();
    assert.deepEqual(seen.events, [
      { type: 'turn_start' },
      { type: 'turn_end', outcome: 'completed', more: true },
      { type: 'turn_start' },
      {
        type: 'turn_end',
        outcome: 'failed',
        error: { class: 'throttled', message: 'too many requests' },
        more: false,
      },
    ]);
    driver.assertClean();
  });

  it('plain answer answers a message that joins its turn in the same turn', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer((message) => `echo ${message.text}`));
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    await Promise.all([session.send('one', 'm-1'), session.send('two', 'm-2')]);
    await settle();
    assert.deepEqual(seen.events, [
      SESSION,
      { type: 'turn_start' },
      { type: 'text', text: 'echo one' },
      { type: 'text', text: 'echo two' },
      USAGE,
      { type: 'turn_end', outcome: 'completed' },
    ]);
    driver.assertClean();
  });

  it('has a turn running from the moment the agent gets the message that starts it', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    const session = await driver.open(spec(), allowAll);
    consume(session);
    const control = driver.session('s-1');
    const first = session.send('one', 'm-1');
    assert.equal(control.turnRunning, true, 'before the script has emitted anything');
    assert.deepEqual(control.emitted, []);
    const second = session.send('two', 'm-2');
    await Promise.all([first, second]);
    assert.deepEqual(
      control.calls.map((call) => (call.method === 'send' ? call.turn : call.method)),
      ['starts', 'joins'],
    );
    driver.assertClean();
  });

  it('counts a turn the agent starts by itself as a turn', async () => {
    const driver = new FakeDriver();
    const again = gate();
    driver.script(async (control) => {
      await control.nextSend();
      await answerTurn(control, 'first answer');
      await again.opened;
      control.emit({ type: 'turn_start' });
      await control.interrupted();
      endTurn(control, 'interrupted');
      await control.untilEnded();
    });
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    const control = driver.session('s-1');
    await session.send('hello', 'm-1');
    await settle();
    assert.equal(control.turnRunning, false);

    again.open();
    await settle();
    assert.equal(control.turnRunning, true);
    await session.send('what are you doing', 'm-2');
    assert.deepEqual(control.calls.at(-1), {
      method: 'send',
      text: 'what are you doing',
      id: 'm-2',
      turn: 'joins',
    });
    await session.interrupt();
    assert.deepEqual(control.calls.at(-1), {
      method: 'interrupt',
      turnActive: true,
      dropped: [{ text: 'what are you doing', id: 'm-2' }],
    });
    await settle();
    assert.deepEqual(seen.events.slice(4), [
      { type: 'turn_start' },
      USAGE,
      { type: 'turn_end', outcome: 'interrupted' },
    ]);
    driver.assertClean();
  });

  it('takeJoined hands the script the messages that joined the running turn, once', async () => {
    const driver = new FakeDriver();
    const work = gate();
    const taken: SentMessage[][] = [];
    driver.script(async (control) => {
      taken.push(control.takeJoined());
      await control.nextSend();
      control.emit({ type: 'turn_start' });
      await work.opened;
      taken.push(control.takeJoined());
      taken.push(control.takeJoined());
      endTurn(control);
      await control.untilEnded();
    });
    const session = await driver.open(spec(), allowAll);
    consume(session);
    await session.send('one', 'm-1');
    await session.send('two', 'm-2');
    await session.send('three', 'm-3');
    work.open();
    await settle();
    assert.deepEqual(taken, [
      [],
      [
        { text: 'two', id: 'm-2' },
        { text: 'three', id: 'm-3' },
      ],
      [],
    ]);
    driver.assertClean();
  });

  it('lets a message join the turn that an earlier message is about to start', async () => {
    const driver = new FakeDriver();
    const busy = gate();
    const joinedBeforeTheTurn: SentMessage[] = [];
    driver.script(async (control) => {
      await busy.opened;
      joinedBeforeTheTurn.push(...control.takeJoined());
      const first = await control.nextSend();
      control.emit({ type: 'turn_start' });
      const all = [first, ...control.takeJoined()];
      control.emit({ type: 'text', text: all.map((message) => message.text).join(' + ') });
      endTurn(control);
      await control.untilEnded();
    });
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    const control = driver.session('s-1');
    await session.send('one', 'm-1');
    await session.send('two', 'm-2');
    assert.deepEqual(
      control.calls.map((call) => (call.method === 'send' ? call.turn : call.method)),
      ['starts', 'joins'],
    );
    assert.equal(control.turnRunning, false, 'the script has not taken the first message yet');

    busy.open();
    await settle();
    assert.deepEqual(joinedBeforeTheTurn, [], 'no turn runs yet, so takeJoined leaves both messages');
    assert.deepEqual(seen.events, [
      { type: 'turn_start' },
      { type: 'text', text: 'one + two' },
      USAGE,
      { type: 'turn_end', outcome: 'completed' },
    ]);
    driver.assertClean();
  });

  it('leaves a message that waits to start a turn alone when a turn_end comes with no turn running', async () => {
    const driver = new FakeDriver();
    const busy = gate();
    const taken: string[] = [];
    driver.script(async (control) => {
      await busy.opened;
      control.emit({ type: 'turn_end', outcome: 'completed' });
      taken.push((await control.nextSend()).text);
      endTurn(control);
      await control.untilEnded();
    });
    const session = await driver.open(spec(), allowAll);
    consume(session);
    await session.send('one', 'm-1');
    busy.open();
    await settle();
    assert.deepEqual(taken, ['one'], 'a recording can hold two turn_end events for one turn');
    assert.equal(driver.session('s-1').turnRunning, false);
    driver.assertClean();
  });

  it('has a turn running once the script has taken the message that waited to start it', async () => {
    const driver = new FakeDriver();
    const busy = gate();
    driver.script(async (control) => {
      await busy.opened;
      await control.nextSend();
      await control.interrupted();
      endTurn(control, 'interrupted');
      await control.untilEnded();
    });
    const session = await driver.open(spec(), allowAll);
    consume(session);
    const control = driver.session('s-1');
    await session.send('one', 'm-1');
    assert.equal(control.turnRunning, false);
    busy.open();
    await settle();
    assert.equal(control.turnRunning, true, 'without a turn_start');

    await session.interrupt();
    assert.deepEqual(control.calls.at(-1), { method: 'interrupt', turnActive: true, dropped: [] });
    assert.equal(control.turnRunning, false);
    driver.assertClean();
  });

  it('fails a turn of eachSend that returns without ending its turn', async () => {
    const driver = new FakeDriver();
    driver.script(
      eachSend(async (control) => {
        control.emit({ type: 'turn_start' });
      }),
    );
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    await session.send('hello', 'm-1');
    const finished = await seen.finished;
    assert.ok(finished instanceof Error, 'reading the events rejects');
    assert.match(finished.message, /returned without ending its turn/);
    assert.throws(() => driver.assertClean(), /script failed: eachSend/);
  });

  it('eachSend starts the next turn with a message that arrives in a wait the turn before it gave up', async () => {
    const driver = new FakeDriver();
    driver.script(
      eachSend(async (control, message) => {
        control.emit({ type: 'turn_start' });
        control.emit({ type: 'text', text: `working on: ${message.text}` });
        const stopped = control.interrupted().then(() => undefined);
        const followUp = await Promise.race([control.nextSend(), stopped]);
        if (followUp !== undefined) control.emit({ type: 'text', text: `and: ${followUp.text}` });
        endTurn(control, followUp === undefined ? 'interrupted' : 'completed');
      }),
    );
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    await session.send('run the build', 'm-1');
    await settle();

    await session.interrupt();
    await Promise.all([session.send('run the tests', 'm-2'), session.send('and the linter', 'm-3')]);
    await settle();
    assert.deepEqual(seen.events.slice(3), [
      USAGE,
      { type: 'turn_end', outcome: 'interrupted' },
      { type: 'turn_start' },
      { type: 'text', text: 'working on: run the tests' },
      { type: 'text', text: 'and: and the linter' },
      USAGE,
      { type: 'turn_end', outcome: 'completed' },
    ]);
    assert.deepEqual(
      driver.session('s-1').calls.map((call) => (call.method === 'send' ? call.turn : call.method)),
      ['starts', 'interrupt', 'starts', 'joins'],
    );
    driver.assertClean();
  });

  it('rejects a message id that was used before', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    const session = await driver.open(spec(), allowAll);
    await session.send('first', 'm-1');
    await assert.rejects(session.send('second', 'm-1'), /reused message id m-1/);
    assert.equal(driver.session('s-1').sends.length, 1);
    assert.throws(() => driver.assertClean(), /reused message id/);
  });

  it('rejects a blank message', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    const session = await driver.open(spec(), allowAll);
    for (const [index, text] of ['', '  ', ' \n\t'].entries()) {
      await assert.rejects(session.send(text, `m-${index}`), /blank text/);
    }
    assert.deepEqual(driver.session('s-1').calls, []);
    assert.throws(() => driver.assertClean(), /blank text/);
  });

  it('rejects a message without an id', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    const session = await driver.open(spec(), allowAll);
    await assert.rejects(session.send('hello', ''), /without a message id/);
    assert.deepEqual(driver.session('s-1').calls, []);
    assert.throws(() => driver.assertClean(), /without a message id/);
  });

  it('rejects a message after the script has finished', async () => {
    const driver = new FakeDriver();
    driver.script(async (control) => {
      await control.nextSend();
      await answerTurn(control, 'only once');
    });
    const session = await driver.open(spec(), allowAll);
    await session.send('first', 'm-1');
    await driver.session('s-1').done;
    await assert.rejects(session.send('second', 'm-2'), /after the script finished/);
  });

  it('does not lose a message to a wait the script gave up when it raced it against an interrupt', async () => {
    const driver = new FakeDriver();
    const taken: string[] = [];
    driver.script(async (control) => {
      taken.push((await control.nextSend()).text);
      control.emit({ type: 'turn_start' });
      const steer = control.nextSend();
      await Promise.race([steer, control.interrupted()]);
      control.emit({ type: 'turn_end', outcome: 'interrupted' });
      assert.equal(control.nextSend(), steer, 'asking again returns the wait that is still open');
      taken.push((await control.nextSend()).text);
      taken.push((await control.nextSend()).text);
      await control.nextSend();
    });
    const session = await driver.open(spec(), allowAll);
    consume(session);
    await session.send('one', 'm-1');
    await settle();
    await session.interrupt();
    await settle();
    await session.send('two', 'm-2');
    await session.send('three', 'm-3');
    await settle();
    assert.deepEqual(taken, ['one', 'two', 'three']);
    driver.assertClean();
  });

  it('replays recorded turns exactly as given', async () => {
    const recorded: AgentEvent[] = [
      { type: 'session', agentSessionId: 'recorded-session', model: 'recorded-model' },
      { type: 'turn_start' },
      { type: 'text', text: 'first half' },
      { type: 'turn_end', outcome: 'completed' },
      { type: 'text', text: 'second half' },
      { type: 'turn_end', outcome: 'completed' },
    ];
    const driver = new FakeDriver();
    driver.script(replay([recorded]));
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    await session.send('hello', 'm-1');
    await settle();
    assert.deepEqual(seen.events, recorded);
    assert.ok(driver.agentSessions.has('recorded-session'), 'a replayed session can be resumed');
    driver.assertClean();
  });

  it('replays nothing for a message that arrives while a whole turn is played', async () => {
    const first: AgentEvent[] = [
      { type: 'turn_start' },
      { type: 'text', text: 'first' },
      USAGE,
      { type: 'turn_end', outcome: 'completed' },
    ];
    const second: AgentEvent[] = [
      { type: 'turn_start' },
      { type: 'text', text: 'second' },
      USAGE,
      { type: 'turn_end', outcome: 'completed' },
    ];
    const driver = new FakeDriver();
    driver.script(replay([first, second]));
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    await Promise.all([session.send('one', 'm-1'), session.send('with it', 'm-2')]);
    await settle();
    assert.deepEqual(seen.events, first, 'the message that joined the turn played nothing');
    await session.send('two', 'm-3');
    await settle();
    assert.deepEqual(seen.events, [...first, ...second]);
    driver.assertClean();
  });

  it('continues a replayed turn that was left open with the list of the message that joins it', async () => {
    const opening: AgentEvent[] = [
      { type: 'turn_start' },
      { type: 'step', id: 't-1', phase: 'start', label: 'Bash: npm test' },
    ];
    const rest: AgentEvent[] = [
      { type: 'step', id: 't-1', phase: 'end', label: 'Bash: npm test', ok: true },
      { type: 'text', text: 'Tests pass, and the docs are updated.' },
      USAGE,
      { type: 'turn_end', outcome: 'completed' },
    ];
    const driver = new FakeDriver();
    driver.script(replay([opening, rest]));
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    await session.send('run the tests', 'm-1');
    await settle();
    await session.send('and update the docs', 'm-2');
    await settle();
    assert.deepEqual(seen.events, [...opening, ...rest]);
    assert.deepEqual(
      driver.session('s-1').calls.map((call) => (call.method === 'send' ? call.turn : call.method)),
      ['starts', 'joins'],
    );
    driver.assertClean();
  });

  it('fails the replay script when a message goes beyond the recording', async () => {
    const driver = new FakeDriver();
    driver.script(replay([[{ type: 'turn_start' }, { type: 'turn_end', outcome: 'completed' }]]));
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    await session.send('first', 'm-1');
    await session.send('second', 'm-2');
    const finished = await seen.finished;
    assert.ok(finished instanceof Error);
    assert.match(finished.message, /no recorded turn for message 2/);
  });
});

describe('FakeDriver permission requests', SUITE, () => {
  it('approval that is allowed asks the bridge, writes and reports success', async () => {
    const driver = new FakeDriver();
    const written: string[] = [];
    driver.script(oneApproval(permissionRequest(), (request) => written.push(...(request.paths ?? []))));
    const { host, asked } = manualHost();
    const session = await driver.open(spec(), host);
    const seen = consume(session);
    await session.send('write the notes', 'm-1');
    await settle();

    const ask = only(asked);
    assert.deepEqual(ask.request, permissionRequest());
    assert.deepEqual(written, [], 'nothing is written while the bridge decides');
    assert.deepEqual(types(seen.events), ['session', 'turn_start', 'step start']);
    assert.equal(only(driver.session('s-1').decisions).outcome, 'pending');

    ask.answer({ allow: true });
    await settle();
    assert.deepEqual(written, ['/work/project/notes.txt']);
    assert.deepEqual(seen.events.slice(3), [
      { type: 'step', id: 'req-1', phase: 'end', label: 'Write notes.txt', ok: true },
      { type: 'text', text: 'Done: Write notes.txt' },
      USAGE,
      { type: 'turn_end', outcome: 'completed' },
    ]);
    assert.equal(only(driver.session('s-1').decisions).outcome, 'allowed');
    assert.equal(ask.signal.aborted, false);
    driver.assertClean();
  });

  it('approval that is denied writes nothing and reports the refusal with its reason', async () => {
    const driver = new FakeDriver();
    const written: string[] = [];
    driver.script(oneApproval(permissionRequest(), (request) => written.push(request.id)));
    const { host, asked } = manualHost();
    const session = await driver.open(spec(), host);
    const seen = consume(session);
    await session.send('write the notes', 'm-1');
    await settle();
    only(asked).answer({ allow: false, message: 'use another file' });
    await settle();

    assert.deepEqual(written, []);
    assert.deepEqual(seen.events.slice(3), [
      { type: 'step', id: 'req-1', phase: 'end', label: 'Write notes.txt', ok: false },
      { type: 'text', text: 'Not done: use another file' },
      USAGE,
      { type: 'turn_end', outcome: 'completed' },
    ]);
    const record = only(driver.session('s-1').decisions);
    assert.equal(record.outcome, 'denied');
    assert.deepEqual(record.decision, { allow: false, message: 'use another file' });
    driver.assertClean();
  });

  it('asks with the same request id in every turn of the approval script, and keeps the requests apart', async () => {
    const driver = new FakeDriver();
    driver.script(oneApproval());
    const { host, asked } = manualHost();
    const session = await driver.open(spec(), host);
    consume(session);
    await session.send('first', 'm-1');
    await settle();
    only(asked).answer({ allow: true });
    await settle();
    await session.send('second', 'm-2');
    await settle();
    asked[1]?.answer({ allow: false, message: 'not this time' });
    await settle();

    assert.deepEqual(
      asked.map((ask) => ask.request.id),
      ['req-1', 'req-1'],
      'a request id is unique only among the requests that are open',
    );
    assert.notEqual(asked[0]?.signal, asked[1]?.signal, 'each request has a signal of its own');
    assert.deepEqual(
      driver.session('s-1').decisions.map((record) => [record.request.id, record.outcome]),
      [
        ['req-1', 'allowed'],
        ['req-1', 'denied'],
      ],
    );
    driver.assertClean();
  });

  it('has every event emitted before a request ready to read: a consumer that keeps reading has seen them by the next turn of the event loop', async () => {
    const clock = new ManualClock();
    const driver = new FakeDriver();
    driver.script(async (control) => {
      await control.nextSend();
      control.announce();
      control.emit({ type: 'turn_start' });
      control.emit({ type: 'text', text: 'I will write the notes.' });
      control.emit({ type: 'step', id: 't-1', phase: 'start', label: 'Write notes.txt' });
      await control.decide(permissionRequest());
      endTurn(control);
      await control.untilEnded();
    });
    const seenWhenAsked: string[][] = [];
    const seenSoonAfter: string[][] = [];
    let read: AgentEvent[] = [];
    const host: DriverHost = {
      decide: () =>
        new Promise((resolve) => {
          seenWhenAsked.push(types(read));
          clock.soon(() => {
            seenSoonAfter.push(types(read));
            resolve({ allow: true });
          });
        }),
    };
    const session = await driver.open(spec(), host);
    read = consume(session).events;
    await session.send('write the notes', 'm-1');
    await settle();

    assert.deepEqual(seenWhenAsked, [[]], 'the request overtook all four events');
    assert.deepEqual(seenSoonAfter, [['session', 'turn_start', 'text', 'step start']]);
    driver.assertClean();
  });

  it('asks the bridge at once by default, before a busy bridge has read the events emitted before', async () => {
    const driver = new FakeDriver();
    driver.script(oneApproval());
    const order: string[] = [];
    const host: DriverHost = {
      decide: async (request) => {
        order.push(`decide ${request.id}`);
        return { allow: true };
      },
    };
    const session = await driver.open(spec(), host);
    let release: () => void = () => {};
    const busy = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reading = (async () => {
      for await (const event of session.events) {
        order.push(...types([event]));
        if (event.type === 'turn_start') await busy;
      }
    })();
    await session.send('write the notes', 'm-1');
    await settle();
    assert.deepEqual(
      order,
      ['decide req-1', 'session', 'turn_start'],
      'the request overtook the events and did not wait for the consumer',
    );
    assert.equal(only(driver.session('s-1').decisions).outcome, 'allowed');

    release();
    await settle();
    assert.deepEqual(order.slice(3), ['step start', 'step end', 'text', 'usage', 'turn_end']);
    await session.close();
    await reading;
    driver.assertClean();
  });

  it('with askTiming after_events asks only once the bridge has consumed the events emitted before', async () => {
    const driver = new FakeDriver({ askTiming: 'after_events' });
    driver.script(oneApproval());
    const order: string[] = [];
    const host: DriverHost = {
      decide: async (request) => {
        order.push(`decide ${request.id}`);
        return { allow: true };
      },
    };
    const session = await driver.open(spec(), host);
    await session.send('write the notes', 'm-1');
    await settle();
    assert.equal(order.length, 0, 'nobody reads the events yet, so the request waits');
    assert.equal(only(driver.session('s-1').decisions).asked, false);

    const reading = (async () => {
      for await (const event of session.events) order.push(...types([event]));
    })();
    await settle();
    assert.deepEqual(order, [
      'session',
      'turn_start',
      'step start',
      'decide req-1',
      'step end',
      'text',
      'usage',
      'turn_end',
    ]);
    await session.close();
    await reading;
    driver.assertClean();
  });

  it('lets a test choose the ask timing of one session', async () => {
    const driver = new FakeDriver();
    driver.script(oneApproval());
    const { host, asked } = manualHost();
    const session = await driver.open(spec(), host);
    assert.equal(driver.session('s-1').askTiming, 'at_once');
    driver.session('s-1').askTiming = 'after_events';
    await session.send('write the notes', 'm-1');
    await settle();
    assert.equal(asked.length, 0);
    consume(session);
    await settle();
    assert.equal(asked.length, 1);
  });

  it('treats a decide that rejects as a denial, as a real driver does, and records it as a problem', async () => {
    const failing: [name: string, decide: DriverHost['decide']][] = [
      [
        'a rejection',
        async () => {
          throw new Error('approval store is gone');
        },
      ],
      [
        'a synchronous throw',
        () => {
          throw new Error('approval store is gone');
        },
      ],
    ];
    for (const [name, decide] of failing) {
      const driver = new FakeDriver();
      const written: string[] = [];
      driver.script(oneApproval(permissionRequest(), (request) => written.push(request.id)));
      const session = await driver.open(spec(), { decide });
      const seen = consume(session);
      await session.send('write the notes', 'm-1');
      await settle();

      assert.deepEqual(written, [], name);
      assert.deepEqual(
        seen.events.slice(3),
        [
          { type: 'step', id: 'req-1', phase: 'end', label: 'Write notes.txt', ok: false },
          { type: 'text', text: 'Not done: The bridge could not decide this request, so it was denied.' },
          USAGE,
          { type: 'turn_end', outcome: 'completed' },
        ],
        name,
      );
      assert.equal(only(driver.session('s-1').decisions).outcome, 'failed', name);
      assert.equal(driver.session('s-1').scriptError, undefined, `${name} does not fail the script`);
      assert.throws(
        () => driver.assertClean(),
        /host\.decide for request req-1 rejected: approval store is gone/,
        name,
      );
    }
  });

  it('treats an answer that is not a decision as a denial and records it as a problem', async () => {
    for (const answer of [{ allow: 'yes' }, { allow: false }, undefined, 'allow']) {
      const driver = new FakeDriver();
      const written: string[] = [];
      driver.script(oneApproval(permissionRequest(), (request) => written.push(request.id)));
      const host = { decide: async () => answer } as unknown as DriverHost;
      const session = await driver.open(spec(), host);
      const seen = consume(session);
      await session.send('write the notes', 'm-1');
      await settle();

      const name = JSON.stringify(answer);
      assert.deepEqual(written, [], name);
      assert.deepEqual(seen.events.at(-1), { type: 'turn_end', outcome: 'completed' }, name);
      const record = only(driver.session('s-1').decisions);
      assert.equal(record.outcome, 'failed', name);
      assert.equal(record.decision, undefined, name);
      assert.throws(
        () => driver.assertClean(),
        /host\.decide for request req-1 answered with something that is not a decision/,
        name,
      );
    }
  });

  it('records a rejection as a problem also when it comes after the request became void', async () => {
    const driver = new FakeDriver();
    driver.script(oneApproval());
    const host: DriverHost = {
      decide: (_request, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('approval cancelled')));
        }),
    };
    const session = await driver.open(spec(), host);
    const seen = consume(session);
    await session.send('write the notes', 'm-1');
    await settle();
    await session.interrupt();
    await settle();
    assert.deepEqual(seen.events.at(-1), { type: 'turn_end', outcome: 'interrupted' });
    assert.equal(
      only(driver.session('s-1').decisions).outcome,
      'interrupted',
      'the script saw the interrupt, not the rejection',
    );
    assert.throws(() => driver.assertClean(), /host\.decide for request req-1 rejected: approval cancelled/);
  });

  it('records a message sent while a permission request is open as a problem', async () => {
    const driver = new FakeDriver();
    driver.script(oneApproval());
    const { host, asked } = manualHost();
    const session = await driver.open(spec(), host);
    consume(session);
    const control = driver.session('s-1');
    await session.send('write the notes', 'm-1');
    await settle();
    assert.equal(asked.length, 1);
    driver.assertClean();

    await session.send('use another file', 'm-2');
    await settle();
    assert.match(
      only(driver.problems),
      /send\(\) of message m-2 while permission request req-1 was open: the bridge answers the request instead/,
    );
    assert.deepEqual(
      control.sends.map((message) => message.id),
      ['m-1', 'm-2'],
      'the agent has the message all the same',
    );

    only(asked).answer({ allow: true });
    await settle();
    assert.equal(driver.problems.length, 1, 'an answer that comes later does not undo it');
    assert.throws(() => driver.assertClean(), /while permission request req-1 was open/);
  });

  it('counts such a message in assertClean without waiting for the event loop', async () => {
    const driver = new FakeDriver();
    driver.script(oneApproval());
    const { host } = manualHost();
    const session = await driver.open(spec(), host);
    consume(session);
    await session.send('write the notes', 'm-1');
    await settle();

    const sending = session.send('use another file', 'm-2');
    assert.throws(
      () => driver.assertClean(),
      /send\(\) of message m-2 while permission request req-1 was open/,
    );
    await sending;
    await settle();
    assert.equal(driver.problems.length, 1, 'the problem is recorded once');
  });

  it('names every request that was open when the message was sent', async () => {
    const driver = new FakeDriver();
    driver.script(async (control) => {
      await control.nextSend();
      control.emit({ type: 'turn_start' });
      await Promise.all([
        control.decide(permissionRequest({ id: 'req-a' })),
        control.decide(permissionRequest({ id: 'req-b' })),
        control.decide(permissionRequest({ id: 'req-c' })),
      ]);
      endTurn(control);
      await control.untilEnded();
    });
    const { host, asked } = manualHost();
    const session = await driver.open(spec(), host);
    consume(session);
    await session.send('write the files', 'm-1');
    await settle();
    asked.find((ask) => ask.request.id === 'req-b')?.answer({ allow: true });
    await settle();

    await session.send('use other files', 'm-2');
    await settle();
    assert.match(only(driver.problems), /message m-2 while permission request req-a, req-c was open/);
  });

  it('does not hold a message against a request the bridge has just answered', async () => {
    const driver = new FakeDriver();
    driver.script(oneApproval());
    const { host, asked } = manualHost();
    const session = await driver.open(spec(), host);
    const seen = consume(session);
    await session.send('write the notes', 'm-1');
    await settle();

    only(asked).answer({ allow: true });
    await session.send('and add a test', 'm-2');
    await settle();
    driver.assertClean();
    assert.deepEqual(types(seen.events).slice(3), ['step end', 'text', 'usage', 'turn_end']);
    assert.deepEqual(
      driver.session('s-1').calls.map((call) => (call.method === 'send' ? call.turn : call.method)),
      ['starts', 'joins'],
    );
  });

  it('does not hold a message against a request that has not reached the bridge', async () => {
    const driver = new FakeDriver({ askTiming: 'after_events' });
    driver.script(oneApproval());
    const { host, asked } = manualHost();
    const session = await driver.open(spec(), host);
    await session.send('write the notes', 'm-1');
    await settle();
    assert.equal(asked.length, 0, 'nobody reads the events, so the bridge has not been asked');

    await session.send('and add a test', 'm-2');
    await settle();
    driver.assertClean();
  });

  it('does not hold a message against a request that an interrupt has made void', async () => {
    const driver = new FakeDriver();
    driver.script(oneApproval());
    const { host, asked } = manualHost();
    const session = await driver.open(spec(), host);
    consume(session);
    await session.send('write the notes', 'm-1');
    await settle();
    await session.interrupt();
    assert.equal(only(asked).signal.aborted, true);

    await session.send('write other notes', 'm-2');
    await settle();
    driver.assertClean();
    assert.equal(asked.length, 2, 'the request of the second turn reached the bridge');
    assert.deepEqual(
      driver.session('s-1').decisions.map((record) => record.outcome),
      ['interrupted', 'pending'],
      'the bridge never answered the first request',
    );
  });

  it('hands the bridge two requests with one id that are open at the same time, each with its own answer', async () => {
    const driver = new FakeDriver();
    const results: unknown[] = [];
    driver.script(async (control) => {
      await control.nextSend();
      control.emit({ type: 'turn_start' });
      const first = control.decide(permissionRequest({ summary: 'Write notes.txt' }));
      const second = control.decide(permissionRequest({ summary: 'Write other.txt' }));
      results.push(await second, await first);
      endTurn(control);
      await control.untilEnded();
    });
    const { host, asked } = manualHost();
    const session = await driver.open(spec(), host);
    consume(session);
    const control = driver.session('s-1');
    await session.send('write both files', 'm-1');
    await settle();

    assert.deepEqual(
      asked.map((ask) => [ask.request.id, ask.request.summary]),
      [
        ['req-1', 'Write notes.txt'],
        ['req-1', 'Write other.txt'],
      ],
    );
    assert.notEqual(asked[0]?.signal, asked[1]?.signal);

    asked[1]?.answer({ allow: false, message: 'not that one' });
    await settle();
    assert.deepEqual(
      control.decisions.map((record) => record.outcome),
      ['pending', 'denied'],
      'the answer went to the call it was given to, and the other one is still open',
    );
    assert.equal(asked[0]?.signal.aborted, false);

    asked[0]?.answer({ allow: true });
    await settle();
    assert.deepEqual(results, [{ allow: false, message: 'not that one' }, { allow: true }]);
    assert.deepEqual(
      control.decisions.map((record) => record.outcome),
      ['allowed', 'denied'],
    );
    driver.assertClean();
  });

  it('lets the agent withdraw a request while its turn goes on: the signal fires and the turn continues', async () => {
    const driver = new FakeDriver();
    const written: string[] = [];
    driver.script(oneApproval(permissionRequest(), (request) => written.push(request.id)));
    const { host, asked } = manualHost();
    const session = await driver.open(spec(), host);
    const seen = consume(session);
    const control = driver.session('s-1');
    await session.send('write the notes', 'm-1');
    await settle();
    const ask = only(asked);
    assert.equal(ask.signal.aborted, false);

    control.withdraw();
    assert.equal(ask.signal.aborted, true, 'the signal fires as part of the withdrawal');
    assert.equal(control.turnRunning, true, 'the turn goes on');
    assert.equal(control.turnInterrupted, false);
    await settle();

    assert.deepEqual(seen.events.slice(3), [
      { type: 'step', id: 'req-1', phase: 'end', label: 'Write notes.txt', ok: false },
      { type: 'text', text: 'No longer needed: Write notes.txt' },
      USAGE,
      { type: 'turn_end', outcome: 'completed' },
    ]);
    assert.deepEqual(written, []);
    const record = only(control.decisions);
    assert.equal(record.outcome, 'withdrawn');
    assert.equal(record.asked, true);
    assert.deepEqual(
      control.calls.map((call) => call.method),
      ['send'],
      'the bridge did nothing to end the request',
    );
    assert.equal(control.ended, false);
    driver.assertClean();
  });

  it('ignores what the bridge answers to a request that was withdrawn, and keeps the answer for inspection', async () => {
    const driver = new FakeDriver();
    const written: string[] = [];
    driver.script(oneApproval(permissionRequest(), (request) => written.push(request.id)));
    const { host, asked } = manualHost();
    const session = await driver.open(spec(), host);
    const seen = consume(session);
    await session.send('write the notes', 'm-1');
    await settle();
    driver.session('s-1').withdraw();
    await settle();
    const eventsAfterWithdrawal = seen.events.length;

    only(asked).answer({ allow: true });
    await settle();
    assert.deepEqual(written, [], 'a late approval must not run the tool');
    assert.equal(seen.events.length, eventsAfterWithdrawal);
    const record = only(driver.session('s-1').decisions);
    assert.equal(record.outcome, 'withdrawn');
    assert.deepEqual(record.decision, { allow: true });
    driver.assertClean();
  });

  it('withdraws the request it is handed when several are open, and leaves the others open', async () => {
    const driver = new FakeDriver();
    const results: unknown[] = [];
    driver.script(async (control) => {
      await control.nextSend();
      control.emit({ type: 'turn_start' });
      const both = [
        control.decide(permissionRequest({ id: 'req-a' })),
        control.decide(permissionRequest({ id: 'req-b' })),
      ];
      const [first] = control.decisions;
      if (first !== undefined) control.withdraw(first);
      results.push(...(await Promise.all(both)));
      endTurn(control);
      await control.untilEnded();
    });
    const { host, asked } = manualHost();
    const session = await driver.open(spec(), host);
    consume(session);
    const control = driver.session('s-1');
    await session.send('write both files', 'm-1');
    await settle();
    assert.deepEqual(
      asked.map((ask) => [ask.request.id, ask.signal.aborted]),
      [
        ['req-a', true],
        ['req-b', false],
      ],
    );
    const [first, second] = control.decisions;
    assert.ok(first && second);
    assert.throws(() => control.withdraw(first), /withdraw\(\): that request is not open/);

    asked[1]?.answer({ allow: true });
    await settle();
    assert.deepEqual(results, ['withdrawn', { allow: true }]);
    assert.throws(() => control.withdraw(second), /that request is not open/);
    assert.throws(
      () => control.withdraw(control.decisions[7] as never),
      TypeError,
      'a request that is undefined is refused, not taken for the only one that is open',
    );
    driver.assertClean();
  });

  it('refuses to withdraw without saying which request when not exactly one is open', async () => {
    const driver = new FakeDriver();
    driver.script(async (control) => {
      await control.nextSend();
      control.emit({ type: 'turn_start' });
      await Promise.all([
        control.decide(permissionRequest({ id: 'req-a' })),
        control.decide(permissionRequest({ id: 'req-b' })),
      ]);
      endTurn(control);
      await control.untilEnded();
    });
    const { host, asked } = manualHost();
    const session = await driver.open(spec(), host);
    consume(session);
    const control = driver.session('s-1');
    assert.throws(() => control.withdraw(), /withdraw\(\): 0 requests are open/);
    await session.send('write both files', 'm-1');
    await settle();
    assert.throws(() => control.withdraw(), /withdraw\(\): 2 requests are open/);
    assert.deepEqual(
      asked.map((ask) => ask.signal.aborted),
      [false, false],
      'a refused withdrawal changes nothing',
    );
    for (const ask of asked) ask.answer({ allow: true });
    await settle();
    driver.assertClean();
  });

  it('withdraws a request that has not reached the bridge, which then never hears of it', async () => {
    const driver = new FakeDriver({ askTiming: 'after_events' });
    driver.script(oneApproval());
    const { host, asked } = manualHost();
    const session = await driver.open(spec(), host);
    await session.send('write the notes', 'm-1');
    await settle();
    const control = driver.session('s-1');
    assert.equal(only(control.decisions).asked, false, 'nobody reads the events, so the request waits');

    control.withdraw();
    const seen = consume(session);
    await settle();
    assert.equal(asked.length, 0);
    const record = only(control.decisions);
    assert.equal(record.asked, false);
    assert.equal(record.outcome, 'withdrawn');
    assert.equal(record.signal.aborted, true);
    assert.deepEqual(seen.events.at(-1), { type: 'turn_end', outcome: 'completed' });
    driver.assertClean();
  });

  it('does not hold a message against a request that the agent has withdrawn', async () => {
    const driver = new FakeDriver();
    driver.script(oneApproval());
    const { host } = manualHost();
    const session = await driver.open(spec(), host);
    consume(session);
    await session.send('write the notes', 'm-1');
    await settle();
    driver.session('s-1').withdraw();
    await settle();

    await session.send('write other notes', 'm-2');
    await settle();
    driver.assertClean();
  });

  it('does not let a request the script never waits for turn into an unhandled rejection when the session ends', async () => {
    const driver = new FakeDriver();
    driver.script(async (control) => {
      await control.nextSend();
      control.emit({ type: 'turn_start' });
      void control.decide(permissionRequest());
      await control.untilEnded();
    });
    const { host, asked } = manualHost();
    const session = await driver.open(spec(), host);
    consume(session);
    await session.send('write the notes', 'm-1');
    await settle();
    await session.close();
    await settle();
    assert.equal(only(asked).signal.aborted, true);
    assert.equal(only(driver.session('s-1').decisions).outcome, 'abandoned');
    driver.assertClean();
  });
});

describe('FakeDriver interrupt', SUITE, () => {
  it('resolves when the script has ended the turn, after its turn_end', async () => {
    const driver = new FakeDriver();
    const cleanup = gate();
    driver.script(stopsSlowly(cleanup.opened));
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    const control = driver.session('s-1');
    await session.send('run the build', 'm-1');
    await settle();

    let lastEventAtResolution: AgentEvent | undefined;
    const interrupt = watch(
      session.interrupt().then(() => {
        lastEventAtResolution = control.emitted.at(-1);
      }),
    );
    await settle();
    assert.equal(interrupt.state, 'pending', 'the agent has not ended the turn yet');
    assert.equal(control.interrupting, true);
    assert.equal(control.turnInterrupted, true);
    assert.deepEqual(types(seen.events), ['session', 'turn_start', 'text']);

    cleanup.open();
    await settle();
    assert.equal(interrupt.state, 'resolved');
    assert.deepEqual(lastEventAtResolution, { type: 'turn_end', outcome: 'interrupted' });
    assert.deepEqual(seen.events.slice(3), [USAGE, { type: 'turn_end', outcome: 'interrupted' }]);
    assert.equal(control.interrupting, false);
    assert.equal(control.turnInterrupted, false);
    assert.equal(control.ended, false, 'the session stays open');
    driver.assertClean();
  });

  it('resolves at once when no turn runs, and does not stop the turn that starts later', async () => {
    const driver = new FakeDriver();
    driver.script(runsUntilInterrupted());
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    await session.interrupt();
    await session.send('run the build', 'm-1');
    await settle();

    assert.deepEqual(driver.session('s-1').calls[0], { method: 'interrupt', turnActive: false, dropped: [] });
    assert.equal(driver.session('s-1').turnInterrupted, false);
    assert.deepEqual(
      types(seen.events),
      ['session', 'turn_start', 'step start'],
      'the turn is still running',
    );
    driver.assertClean();
  });

  it('resolves at once after a turn has ended', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    const session = await driver.open(spec(), allowAll);
    consume(session);
    await session.send('hello', 'm-1');
    await settle();
    await session.interrupt();
    assert.deepEqual(driver.session('s-1').calls.at(-1), {
      method: 'interrupt',
      turnActive: false,
      dropped: [],
    });
    assert.equal(driver.session('s-1').interrupting, false);
    driver.assertClean();
  });

  it('a long turn ends only when it is interrupted, and the session stays open', async () => {
    const driver = new FakeDriver();
    driver.script(runsUntilInterrupted());
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    await session.send('run the build', 'm-1');
    await settle();
    assert.deepEqual(types(seen.events), ['session', 'turn_start', 'step start']);

    await session.interrupt();
    await settle();
    assert.deepEqual(types(seen.events).slice(3), ['step end', 'usage', 'turn_end']);
    assert.deepEqual(seen.events.at(-1), { type: 'turn_end', outcome: 'interrupted' });

    await session.send('run it again', 'm-2');
    await settle();
    assert.deepEqual(types(seen.events).slice(6), ['turn_start', 'step start']);
    assert.equal(driver.session('s-1').closed, false);
    driver.assertClean();
  });

  it('aborts the signal of a pending decision, and the turn ends as interrupted', async () => {
    const driver = new FakeDriver();
    const written: string[] = [];
    driver.script(oneApproval(permissionRequest(), (request) => written.push(request.id)));
    const { host, asked } = manualHost();
    const session = await driver.open(spec(), host);
    const seen = consume(session);
    await session.send('write the notes', 'm-1');
    await settle();
    const ask = only(asked);
    assert.equal(ask.signal.aborted, false);

    const interrupting = session.interrupt();
    assert.equal(ask.signal.aborted, true, 'the signal fires as part of the interrupt call');
    await interrupting;
    await settle();
    assert.deepEqual(seen.events.slice(3), [
      { type: 'step', id: 'req-1', phase: 'end', label: 'Write notes.txt', ok: false },
      USAGE,
      { type: 'turn_end', outcome: 'interrupted' },
    ]);
    assert.deepEqual(written, []);
    const record = only(driver.session('s-1').decisions);
    assert.equal(record.outcome, 'interrupted');
    assert.equal(record.signal.aborted, true);
    driver.assertClean();
  });

  it('aborts every pending decision of the turn', async () => {
    const driver = new FakeDriver();
    const results: unknown[] = [];
    driver.script(async (control) => {
      await control.nextSend();
      control.emit({ type: 'turn_start' });
      results.push(
        ...(await Promise.all([
          control.decide(permissionRequest({ id: 'req-a' })),
          control.decide(permissionRequest({ id: 'req-b' })),
        ])),
      );
      control.emit({ type: 'turn_end', outcome: 'interrupted' });
      await control.nextSend();
    });
    const { host, asked } = manualHost();
    const session = await driver.open(spec(), host);
    consume(session);
    await session.send('write both files', 'm-1');
    await settle();
    assert.deepEqual(
      asked.map((ask) => [ask.request.id, ask.signal.aborted]),
      [
        ['req-a', false],
        ['req-b', false],
      ],
    );

    await session.interrupt();
    await settle();
    assert.deepEqual(
      asked.map((ask) => ask.signal.aborted),
      [true, true],
    );
    assert.deepEqual(results, ['interrupted', 'interrupted']);
    driver.assertClean();
  });

  it('makes a request void that the script left open when it ended its turn, and resolves at once', async () => {
    const driver = new FakeDriver();
    const results: unknown[] = [];
    driver.script(async (control) => {
      await control.nextSend();
      control.emit({ type: 'turn_start' });
      const deciding = control.decide(permissionRequest());
      endTurn(control);
      results.push(await deciding);
      await control.untilEnded();
    });
    const { host, asked } = manualHost();
    const session = await driver.open(spec(), host);
    consume(session);
    const control = driver.session('s-1');
    await session.send('write the notes', 'm-1');
    await settle();
    assert.equal(control.turnRunning, false, 'the turn has ended and its request is still open');
    assert.equal(only(asked).signal.aborted, false);

    await session.interrupt();
    assert.deepEqual(control.calls.at(-1), { method: 'interrupt', turnActive: false, dropped: [] });
    assert.equal(only(asked).signal.aborted, true);
    await settle();
    assert.deepEqual(results, ['interrupted']);
    assert.equal(only(control.decisions).outcome, 'interrupted');
    assert.equal(control.turnInterrupted, false, 'there was no turn to interrupt');
    driver.assertClean();
  });

  it('returns its promise also when the bridge closes the session from the abort listener of a request', async () => {
    const driver = new FakeDriver();
    driver.script(oneApproval());
    const opened: AgentSession[] = [];
    const closing: Promise<void>[] = [];
    const host: DriverHost = {
      decide: (_request, signal) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            closing.push(...opened.map((session) => session.close()));
            resolve({ allow: false, message: 'the request is void' });
          });
        }),
    };
    const session = await driver.open(spec(), host);
    opened.push(session);
    const seen = consume(session);
    const control = driver.session('s-1');
    await session.send('write the notes', 'm-1');
    await settle();

    const interrupting = session.interrupt();
    assert.ok(interrupting instanceof Promise, 'the call did not throw');
    await interrupting;
    await Promise.all(closing);
    assert.equal(await seen.finished, 'ended');
    assert.deepEqual(
      control.calls.map((call) => call.method),
      ['send', 'interrupt', 'close'],
    );
    assert.equal(control.closed, true);
    assert.equal(control.interrupting, false);
    assert.equal(only(control.decisions).outcome, 'interrupted');
    driver.assertClean();
  });

  it('ignores what the bridge answers after the interrupt', async () => {
    const driver = new FakeDriver();
    const written: string[] = [];
    driver.script(oneApproval(permissionRequest(), (request) => written.push(request.id)));
    const { host, asked } = manualHost();
    const session = await driver.open(spec(), host);
    const seen = consume(session);
    await session.send('write the notes', 'm-1');
    await settle();
    await session.interrupt();
    await settle();
    const eventsAfterInterrupt = seen.events.length;

    only(asked).answer({ allow: true });
    await settle();
    assert.deepEqual(written, [], 'a late approval must not run the tool');
    assert.equal(seen.events.length, eventsAfterInterrupt);
    const record = only(driver.session('s-1').decisions);
    assert.equal(record.outcome, 'interrupted');
    assert.deepEqual(record.decision, { allow: true }, 'the late answer is kept for inspection');
    driver.assertClean();
  });

  it('does not ask the bridge when the turn was interrupted before the request', async () => {
    for (const askTiming of ['at_once', 'after_events'] as const) {
      const driver = new FakeDriver({ askTiming });
      driver.script(async (control) => {
        await control.nextSend();
        control.emit({ type: 'turn_start' });
        await control.interrupted();
        const decision = await control.decide(permissionRequest());
        control.emit({ type: 'text', text: `decision: ${JSON.stringify(decision)}` });
        control.emit({ type: 'turn_end', outcome: 'interrupted' });
        await control.nextSend();
      });
      const { host, asked } = manualHost();
      const session = await driver.open(spec(), host);
      await session.send('write the notes', 'm-1');
      await session.interrupt();
      const seen = consume(session);
      await settle();

      assert.equal(asked.length, 0, askTiming);
      assert.deepEqual(seen.events[1], { type: 'text', text: 'decision: "interrupted"' }, askTiming);
      const record = only(driver.session('s-1').decisions);
      assert.equal(record.asked, false, askTiming);
      assert.equal(record.outcome, 'interrupted', askTiming);
      assert.equal(record.signal.aborted, true, askTiming);
      assert.equal(driver.session('s-1').turnInterrupted, false, 'turn_end clears the interrupt');
      driver.assertClean();
    }
  });

  it('reaches a request that still waits for the bridge to read its events', async () => {
    const driver = new FakeDriver({ askTiming: 'after_events' });
    driver.script(oneApproval());
    const { host, asked } = manualHost();
    const session = await driver.open(spec(), host);
    await session.send('write the notes', 'm-1');
    await settle();
    await session.interrupt();
    const seen = consume(session);
    await settle();

    assert.equal(asked.length, 0, 'an interrupted request is never shown to the bridge');
    const record = only(driver.session('s-1').decisions);
    assert.equal(record.asked, false);
    assert.equal(record.outcome, 'interrupted');
    assert.equal(record.signal.aborted, true);
    assert.deepEqual(seen.events.at(-1), { type: 'turn_end', outcome: 'interrupted' });
    driver.assertClean();
  });

  it('makes a request void that was raised between two turns and has not reached the bridge', async () => {
    const driver = new FakeDriver({ askTiming: 'after_events' });
    const results: unknown[] = [];
    driver.script(async (control) => {
      await control.nextSend();
      await answerTurn(control, 'The server is starting in the background.');
      results.push(await control.decide(permissionRequest()));
      await control.untilEnded();
    });
    const { host, asked } = manualHost();
    const session = await driver.open(spec(), host);
    const control = driver.session('s-1');
    await session.send('start the server', 'm-1');
    await settle();
    assert.equal(control.turnRunning, false);
    assert.equal(only(control.decisions).asked, false, 'nobody reads the events, so the request waits');

    await session.interrupt();
    await settle();
    assert.deepEqual(results, ['interrupted']);
    const record = only(control.decisions);
    assert.equal(record.outcome, 'interrupted');
    assert.equal(record.signal.aborted, true);

    consume(session);
    await settle();
    assert.equal(asked.length, 0, 'a request that is void is never shown to the bridge');
    driver.assertClean();
  });

  it('stops a turn whose first message the agent has only just got', async () => {
    const driver = new FakeDriver();
    driver.script(runsUntilInterrupted());
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    const sending = session.send('run the build', 'm-1');
    const interrupting = session.interrupt();
    assert.deepEqual(driver.session('s-1').calls.at(-1), {
      method: 'interrupt',
      turnActive: true,
      dropped: [],
    });
    await Promise.all([sending, interrupting]);
    await settle();
    assert.deepEqual(types(seen.events), [
      'session',
      'turn_start',
      'step start',
      'step end',
      'usage',
      'turn_end',
    ]);
    assert.deepEqual(seen.events.at(-1), { type: 'turn_end', outcome: 'interrupted' });
    driver.assertClean();
  });

  it('resolves once the turn_end is emitted, which can be before the bridge has read it', async () => {
    const driver = new FakeDriver();
    driver.script(runsUntilInterrupted());
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    await session.send('run the build', 'm-1');
    await settle();

    await session.interrupt();
    const turnEnd: AgentEvent = { type: 'turn_end', outcome: 'interrupted' };
    assert.deepEqual(driver.session('s-1').emitted.at(-1), turnEnd);
    assert.notDeepEqual(seen.events.at(-1), turnEnd, 'the consumer is still reading what came before');
    await settle();
    assert.deepEqual(seen.events.at(-1), turnEnd);
    driver.assertClean();
  });

  it('makes a request void that the agent raised between two turns, and resolves at once', async () => {
    const driver = new FakeDriver();
    const results: unknown[] = [];
    driver.script(async (control) => {
      await control.nextSend();
      await answerTurn(control, 'The server is starting in the background.');
      results.push(await control.decide(permissionRequest()));
      await control.untilEnded();
    });
    const { host, asked } = manualHost();
    const session = await driver.open(spec(), host);
    const seen = consume(session);
    const control = driver.session('s-1');
    await session.send('start the server', 'm-1');
    await settle();
    assert.equal(only(asked).signal.aborted, false);
    assert.equal(control.turnRunning, false, 'a request starts no turn');

    const interrupt = watch(session.interrupt());
    assert.equal(only(asked).signal.aborted, true, 'the signal fires as part of the interrupt call');
    await settle();
    assert.equal(interrupt.state, 'resolved', 'there is no turn to wait for');
    assert.deepEqual(control.calls.at(-1), { method: 'interrupt', turnActive: false, dropped: [] });
    assert.deepEqual(results, ['interrupted']);
    assert.equal(only(control.decisions).outcome, 'interrupted');
    assert.deepEqual(
      types(seen.events),
      ['turn_start', 'text', 'usage', 'turn_end'],
      'no event tells of the interrupt',
    );
    driver.assertClean();
  });

  it('drops the messages the script has not taken', async () => {
    const driver = new FakeDriver();
    driver.script(runsUntilInterrupted());
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    await session.send('run the build', 'm-1');
    await session.send('and then the tests', 'm-2');
    await session.interrupt();
    await settle();

    assert.deepEqual(driver.session('s-1').calls.at(-1), {
      method: 'interrupt',
      turnActive: true,
      dropped: [{ text: 'and then the tests', id: 'm-2' }],
    });
    assert.equal(types(seen.events).filter((type) => type === 'turn_start').length, 1);
    assert.deepEqual(seen.events.at(-1), { type: 'turn_end', outcome: 'interrupted' });
    driver.assertClean();
  });

  it('drops a message that has not started its turn yet, and resolves at once', async () => {
    const driver = new FakeDriver();
    const busy = gate();
    const taken: string[] = [];
    driver.script(async (control) => {
      await busy.opened;
      for (;;) taken.push((await control.nextSend()).text);
    });
    const session = await driver.open(spec(), allowAll);
    consume(session);
    const control = driver.session('s-1');
    await session.send('run the build', 'm-1');
    await session.interrupt();
    assert.deepEqual(control.calls.at(-1), {
      method: 'interrupt',
      turnActive: false,
      dropped: [{ text: 'run the build', id: 'm-1' }],
    });

    busy.open();
    await session.send('run the tests', 'm-2');
    await settle();
    assert.deepEqual(taken, ['run the tests'], 'the script never saw the message that was dropped');
    assert.deepEqual(control.calls.at(-1), {
      method: 'send',
      text: 'run the tests',
      id: 'm-2',
      turn: 'starts',
    });
    driver.assertClean();
  });

  it('holds back a message sent while it is under way; the message then starts the next turn', async () => {
    const driver = new FakeDriver();
    const cleanup = gate();
    driver.script(stopsSlowly(cleanup.opened));
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    const control = driver.session('s-1');
    await session.send('run the build', 'm-1');
    await settle();

    const interrupt = watch(session.interrupt());
    const send = watch(session.send('run the tests instead', 'm-2'));
    await settle();
    assert.equal(interrupt.state, 'pending');
    assert.equal(send.state, 'pending', 'the agent does not have the message yet');
    assert.deepEqual(control.held, [{ text: 'run the tests instead', id: 'm-2' }]);
    assert.deepEqual(control.sends, [{ text: 'run the build', id: 'm-1' }]);

    cleanup.open();
    await settle();
    assert.equal(interrupt.state, 'resolved');
    assert.equal(send.state, 'resolved');
    assert.deepEqual(control.held, []);
    assert.deepEqual(control.calls, [
      { method: 'send', text: 'run the build', id: 'm-1', turn: 'starts' },
      { method: 'interrupt', turnActive: true, dropped: [] },
      { method: 'send', text: 'run the tests instead', id: 'm-2', turn: 'starts' },
    ]);
    assert.deepEqual(seen.events.slice(3), [
      USAGE,
      { type: 'turn_end', outcome: 'interrupted', more: true },
      { type: 'turn_start' },
      { type: 'text', text: 'working on: run the tests instead' },
    ]);
    await session.close();
    driver.assertClean();
  });

  it('says more on the turn_end of the turn it stops exactly when a message is held back for it', async () => {
    const driver = new FakeDriver();
    const cleanups = [gate(), gate()];
    driver.script(
      eachSend(async (control, message, index) => {
        control.emit({ type: 'turn_start' });
        control.emit({ type: 'text', text: `working on: ${message.text}` });
        await control.interrupted();
        await cleanups[index]?.opened;
        endTurn(control, 'interrupted');
      }),
    );
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    const control = driver.session('s-1');
    const turnEnds = (): AgentEvent[] => seen.events.filter((event) => event.type === 'turn_end');
    await session.send('run the build', 'm-1');
    await settle();

    const first = session.interrupt();
    assert.equal(control.moreAhead, false, 'the agent holds nothing that a turn has not taken up');
    const held = session.send('run the tests instead', 'm-2');
    assert.equal(control.moreAhead, true, 'the message starts a turn by itself once the interrupt is over');
    cleanups[0]?.open();
    await Promise.all([first, held]);
    await settle();
    assert.deepEqual(turnEnds(), [{ type: 'turn_end', outcome: 'interrupted', more: true }]);
    assert.equal(control.turnRunning, true, 'the turn for the message runs without another send');
    assert.equal(control.moreAhead, false);

    const second = session.interrupt();
    cleanups[1]?.open();
    await second;
    await settle();
    assert.deepEqual(
      turnEnds().at(-1),
      { type: 'turn_end', outcome: 'interrupted' },
      'nothing was held back for the second interrupt: no more',
    );
    assert.equal(control.turnRunning, false);
    assert.equal(control.sends.length, 2, 'the bridge sent two messages and nothing else');
    driver.assertClean();
  });

  it('delivers the messages it held back in the order they were sent', async () => {
    const driver = new FakeDriver();
    const cleanup = gate();
    driver.script(stopsSlowly(cleanup.opened));
    const session = await driver.open(spec(), allowAll);
    consume(session);
    const control = driver.session('s-1');
    await session.send('run the build', 'm-1');
    await settle();

    const interrupting = session.interrupt();
    const sending = [session.send('run the tests', 'm-2'), session.send('and the linter', 'm-3')];
    cleanup.open();
    await interrupting;
    await Promise.all(sending);
    assert.deepEqual(
      control.calls.slice(2),
      [
        { method: 'send', text: 'run the tests', id: 'm-2', turn: 'starts' },
        { method: 'send', text: 'and the linter', id: 'm-3', turn: 'joins' },
      ],
      'the first starts the next turn and the second joins it',
    );
    await session.close();
    driver.assertClean();
  });

  it('lets a message the bridge sends as soon as its interrupt resolves reach the agent before one it kept back', async () => {
    const driver = new FakeDriver();
    driver.script(runsUntilInterrupted());
    const session = await driver.open(spec(), allowAll);
    consume(session);
    const control = driver.session('s-1');
    await session.send('run the build', 'm-1');
    await settle();

    const stoppingThenSending = (async () => {
      await session.interrupt();
      await session.send('run the linter', 'm-3');
    })();
    const keptBack = session.send('run the tests', 'm-2');
    await Promise.all([stoppingThenSending, keptBack]);
    assert.deepEqual(
      control.calls.slice(2),
      [
        { method: 'send', text: 'run the linter', id: 'm-3', turn: 'starts' },
        { method: 'send', text: 'run the tests', id: 'm-2', turn: 'joins' },
      ],
      'the bridge waited on the interrupt before it sent the message that was kept back',
    );
    await session.close();
    driver.assertClean();
  });

  it('keeps a message back through a second interrupt that began as soon as the first was over', async () => {
    const driver = new FakeDriver();
    const cleanup = gate();
    const taken: string[] = [];
    driver.script(async (control) => {
      taken.push((await control.nextSend()).text);
      control.emit({ type: 'turn_start' });
      await control.interrupted();
      control.emit({ type: 'turn_end', outcome: 'interrupted' });
      control.emit({ type: 'turn_start' });
      await control.interrupted();
      await cleanup.opened;
      control.emit({ type: 'turn_end', outcome: 'interrupted' });
      taken.push((await control.nextSend()).text);
      await control.untilEnded();
    });
    const session = await driver.open(spec(), allowAll);
    consume(session);
    const control = driver.session('s-1');
    await session.send('run the build', 'm-1');
    await settle();

    const stoppingTwice = watch(
      (async () => {
        await session.interrupt();
        await session.interrupt();
      })(),
    );
    const send = watch(session.send('run the tests', 'm-2'));
    await settle();
    assert.equal(stoppingTwice.state, 'pending', 'the agent began a turn of its own, which is being stopped');
    assert.equal(send.state, 'pending');
    assert.deepEqual(control.held, [{ text: 'run the tests', id: 'm-2' }]);

    cleanup.open();
    await settle();
    assert.equal(stoppingTwice.state, 'resolved');
    assert.equal(send.state, 'resolved');
    assert.deepEqual(taken, ['run the build', 'run the tests']);
    assert.deepEqual(
      control.calls.map((call) => (call.method === 'send' ? call.turn : call.method)),
      ['starts', 'interrupt', 'interrupt', 'starts'],
    );
    driver.assertClean();
  });

  it('never delivers a held message when the bridge closes the session as soon as it resolves', async () => {
    const driver = new FakeDriver();
    driver.script(runsUntilInterrupted());
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    const control = driver.session('s-1');
    await session.send('run the build', 'm-1');
    await settle();

    const stopping = (async () => {
      await session.interrupt();
      await session.close();
    })();
    const sending = session.send('run the tests instead', 'm-2');
    await assert.rejects(sending, /the session ended before the agent had message m-2/);
    await stopping;
    assert.deepEqual(control.sends, [{ text: 'run the build', id: 'm-1' }], 'the agent never had it');
    assert.deepEqual(control.held, []);
    assert.equal(await seen.finished, 'ended');
    assert.equal(types(seen.events).filter((type) => type === 'turn_start').length, 1);
    driver.assertClean();
  });

  it('gives every call made while it is under way the same promise', async () => {
    const driver = new FakeDriver();
    const cleanup = gate();
    driver.script(stopsSlowly(cleanup.opened));
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    await session.send('run the build', 'm-1');
    await settle();

    const first = session.interrupt();
    const second = session.interrupt();
    assert.equal(second, first);
    const both = watch(Promise.all([first, second]));
    await settle();
    assert.equal(both.state, 'pending');
    cleanup.open();
    await settle();
    assert.equal(both.state, 'resolved');
    assert.deepEqual(driver.session('s-1').calls.slice(1), [
      { method: 'interrupt', turnActive: true, dropped: [] },
      { method: 'interrupt', turnActive: true, dropped: [] },
    ]);
    assert.equal(types(seen.events).filter((type) => type === 'turn_end').length, 1);
    driver.assertClean();
  });

  it('waits on an agent that does not end its turn until the driver gives up', async () => {
    const driver = new FakeDriver();
    driver.script(ignoresInterrupt());
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    const control = driver.session('s-1');
    await session.send('run the build', 'm-1');
    await settle();

    const interrupt = watch(session.interrupt());
    const send = watch(session.send('are you there', 'm-2'));
    await settle();
    assert.equal(interrupt.state, 'pending');
    assert.deepEqual(types(seen.events), ['session', 'turn_start', 'step start'], 'the agent goes on');

    control.giveUp();
    await settle();
    assert.equal(interrupt.state, 'resolved');
    assert.equal(send.state, 'rejected', 'the message that was held back was never delivered');
    assert.equal(await seen.finished, 'ended');
    assert.deepEqual(seen.events.at(-1), {
      type: 'fatal',
      message: 'The agent did not end its turn in time after an interrupt.',
      resumable: true,
    });
    assert.equal(control.dead, true);
    assert.deepEqual(control.sends, [{ text: 'run the build', id: 'm-1' }]);
    assert.equal(control.scriptError, undefined, 'the script was unwound, it did not fail');
    driver.assertClean();
  });

  it('lets a script give up by itself, which is not resumable while the agent session is unknown', async () => {
    const driver = new FakeDriver();
    driver.script(async (control) => {
      await control.nextSend();
      control.emit({ type: 'turn_start' });
      await control.interrupted();
      control.giveUp('The agent did not end its turn within 10000 ms of an interrupt.');
    });
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    await session.send('run the build', 'm-1');
    await settle();
    await session.interrupt();
    assert.equal(await seen.finished, 'ended');
    assert.deepEqual(seen.events, [
      { type: 'turn_start' },
      {
        type: 'fatal',
        message: 'The agent did not end its turn within 10000 ms of an interrupt.',
        resumable: false,
      },
    ]);
    driver.assertClean();
  });

  it('gives up resumably on a session that was opened to resume, before it has announced anything', async () => {
    const driver = new FakeDriver();
    driver.agentSessions.add('claude-session-7');
    driver.script(async (control) => {
      await control.nextSend();
      control.emit({ type: 'turn_start' });
      await control.untilEnded();
    });
    const session = await driver.open(spec({ resume: 'claude-session-7' }), allowAll);
    const seen = consume(session);
    await session.send('go on', 'm-1');
    await settle();

    const interrupt = watch(session.interrupt());
    driver.session('s-1').giveUp();
    await settle();
    assert.equal(interrupt.state, 'resolved');
    assert.equal(await seen.finished, 'ended');
    assert.deepEqual(seen.events, [
      { type: 'turn_start' },
      {
        type: 'fatal',
        message: 'The agent did not end its turn in time after an interrupt.',
        resumable: true,
      },
    ]);
    driver.assertClean();
  });

  it('resolves when the session is closed while it is under way, and the held message is rejected', async () => {
    const driver = new FakeDriver();
    driver.script(ignoresInterrupt());
    const session = await driver.open(spec(), allowAll);
    consume(session);
    const control = driver.session('s-1');
    await session.send('run the build', 'm-1');
    await settle();

    const interrupt = watch(session.interrupt());
    const sending = session.send('are you there', 'm-2');
    await settle();
    assert.equal(interrupt.state, 'pending');
    assert.equal(control.moreAhead, true, 'the held message would start a turn');

    const closing = session.close();
    assert.equal(control.moreAhead, false, 'no turn starts in a session that has ended');
    await closing;
    await assert.rejects(sending, /the session ended before the agent had message m-2/);
    await settle();
    assert.equal(interrupt.state, 'resolved');
    assert.deepEqual(control.held, []);
    assert.equal(control.interrupting, false);
    driver.assertClean();
  });

  it('resolves when the session ends, also for a script that is busy with something of its own', async () => {
    for (const end of ['close', 'giveUp'] as const) {
      const driver = new FakeDriver();
      const never = gate();
      driver.script(async (control) => {
        await control.nextSend();
        control.emit({ type: 'turn_start' });
        await never.opened;
      });
      const session = await driver.open(spec(), allowAll);
      consume(session);
      await session.send('run the build', 'm-1');
      await settle();

      const interrupt = watch(session.interrupt());
      await settle();
      assert.equal(interrupt.state, 'pending', end);
      if (end === 'close') await session.close();
      else driver.session('s-1').giveUp();
      await settle();
      assert.equal(interrupt.state, 'resolved', end);
      assert.equal(driver.session('s-1').turnInterrupted, false, `${end}: no turn is left to end`);
      assert.equal(driver.session('s-1').turnRunning, false, `${end}: no turn is left to end`);
      driver.assertClean();
    }
  });

  it('does not wait for a script that has returned without ending its turn', async () => {
    const driver = new FakeDriver();
    driver.script(async (control) => {
      await control.nextSend();
      control.emit({ type: 'turn_start' });
      await control.interrupted();
    });
    const session = await driver.open(spec(), allowAll);
    consume(session);
    await session.send('run the build', 'm-1');
    await settle();
    await session.interrupt();
    await session.interrupt();
    assert.equal(driver.session('s-1').interrupting, false);
    assert.equal(driver.session('s-1').turnInterrupted, false);
    assert.equal(driver.session('s-1').turnRunning, false);
    driver.assertClean();
  });

  it('rejects a message it held back for a script that has finished meanwhile, as one sent afterwards', async () => {
    const driver = new FakeDriver();
    driver.script(async (control) => {
      await control.nextSend();
      control.emit({ type: 'turn_start' });
      await control.interrupted();
    });
    const session = await driver.open(spec(), allowAll);
    consume(session);
    await session.send('run the build', 'm-1');
    await settle();

    const interrupting = session.interrupt();
    const sending = session.send('run the tests', 'm-2');
    await interrupting;
    await assert.rejects(sending, /after the script finished/);
    assert.deepEqual(driver.session('s-1').sends, [{ text: 'run the build', id: 'm-1' }]);
    assert.deepEqual(driver.session('s-1').held, []);
    assert.throws(() => driver.assertClean(), /after the script finished: nothing will answer it/);
  });
});

describe('FakeDriver modes and process groups', SUITE, () => {
  it('setMode answers "now" for claude and "next_turn" for codex', async () => {
    for (const [agent, expected] of [
      ['claude', 'now'],
      ['codex', 'next_turn'],
    ] as const) {
      const driver = new FakeDriver({ agent });
      driver.script(plainAnswer('ok'));
      const session = await driver.open(spec({ agent }), allowAll);
      assert.equal(await session.setMode('auto'), expected, agent);
    }
  });

  it('setMode answers what the test configured and records the call', async () => {
    const driver = new FakeDriver({ setModeResult: 'next_turn' });
    driver.script(plainAnswer('ok'));
    const session = await driver.open(spec(), allowAll);
    const control = driver.session('s-1');
    assert.equal(control.mode, 'ask');
    assert.equal(await session.setMode('auto'), 'next_turn');
    control.setModeResult = 'now';
    assert.equal(await session.setMode('ask'), 'now');
    assert.deepEqual(control.calls, [
      { method: 'setMode', mode: 'auto', result: 'next_turn' },
      { method: 'setMode', mode: 'ask', result: 'now' },
    ]);
    assert.equal(control.mode, 'ask');
  });

  it('lets a script wait for a mode change', async () => {
    const driver = new FakeDriver();
    driver.script(async (control) => {
      const mode = await control.modeChanged();
      control.emit({ type: 'text', text: `mode is now ${mode}` });
      await control.nextSend();
    });
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    await session.setMode('auto');
    await settle();
    assert.deepEqual(seen.events, [{ type: 'text', text: 'mode is now auto' }]);
  });

  it('processGroups reports the groups and the reading time the script sets as the agent starts and ends commands', async () => {
    const clock = new ManualClock();
    const startedAt = clock.now();
    const driver = new FakeDriver({ processGroups: { groups: [2_000_000_001], readAt: startedAt } });
    const command = gate();
    driver.script(
      eachSend(async (control) => {
        control.emit({ type: 'turn_start' });
        control.emit({ type: 'step', id: 't-1', phase: 'start', label: 'Bash: npm test' });
        control.processGroups = { groups: [2_000_000_001, 2_000_000_002], readAt: clock.now() };
        await command.opened;
        control.emit({ type: 'step', id: 't-1', phase: 'end', label: 'Bash: npm test', ok: true });
        control.processGroups = { groups: [2_000_000_001], readAt: clock.now() };
        endTurn(control);
      }),
    );
    const session = await driver.open(spec(), allowAll);
    consume(session);
    assert.deepEqual(
      session.processGroups(),
      { groups: [2_000_000_001], readAt: startedAt },
      'the agent process alone',
    );
    clock.advance(700);
    await session.send('run the tests', 'm-1');
    await settle();
    clock.advance(5000);
    assert.deepEqual(
      session.processGroups(),
      { groups: [2_000_000_001, 2_000_000_002], readAt: startedAt + 700 },
      'and its command, read when the script read them and not when the bridge asks',
    );
    command.open();
    await settle();
    const after = { groups: [2_000_000_001], readAt: startedAt + 5700 };
    assert.deepEqual(session.processGroups(), after);
    assert.deepEqual(driver.session('s-1').processGroups, after);
    driver.assertClean();
  });

  it('processGroups reports no groups, read at time zero, until somebody says otherwise', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    const session = await driver.open(spec(), allowAll);
    assert.deepEqual(session.processGroups(), { groups: [], readAt: 0 });
  });

  it('processGroups hands out a reading of its own each time', async () => {
    const driver = new FakeDriver({ processGroups: { groups: [2_000_000_001], readAt: 1000 } });
    driver.script(plainAnswer('ok'));
    const session = await driver.open(spec(), allowAll);
    const reading = { groups: [2_000_000_001, 2_000_000_002], readAt: 2000 };
    driver.session('s-1').processGroups = reading;
    reading.groups.push(2_000_000_003);
    reading.readAt = 3000;
    const handedOut = session.processGroups();
    handedOut.groups.push(2_000_000_004);
    handedOut.readAt = 4000;
    driver.session('s-1').processGroups.groups.push(2_000_000_005);

    assert.deepEqual(session.processGroups(), { groups: [2_000_000_001, 2_000_000_002], readAt: 2000 });
    assert.deepEqual(
      driver.processGroups,
      { groups: [2_000_000_001], readAt: 1000 },
      'sessions opened later start with the default',
    );
  });

  it('refuses a reading that no driver reports', async () => {
    assert.throws(() => new FakeDriver({ processGroups: { groups: [1], readAt: 0 } }), RangeError);
    assert.throws(() => new FakeDriver({ processGroups: [2] as never }), TypeError);
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    const session = await driver.open(spec(), allowAll);
    const control = driver.session('s-1');
    control.processGroups = { groups: [2], readAt: 1000 };
    for (const group of [0, 1, -7, 2.5, Number.NaN]) {
      assert.throws(
        () => {
          control.processGroups = { groups: [2_000_000_001, group], readAt: 2000 };
        },
        RangeError,
        String(group),
      );
    }
    for (const readAt of [Number.NaN, Number.POSITIVE_INFINITY, undefined, '1700000000000']) {
      assert.throws(
        () => {
          control.processGroups = { groups: [2_000_000_001], readAt: readAt as number };
        },
        RangeError,
        String(readAt),
      );
    }
    assert.deepEqual(
      session.processGroups(),
      { groups: [2], readAt: 1000 },
      'a refused reading changes nothing',
    );

    const changedLater = new FakeDriver();
    changedLater.script(plainAnswer('ok'));
    changedLater.processGroups = { groups: [1], readAt: 0 };
    await assert.rejects(changedLater.open(spec(), allowAll), RangeError);
    assert.deepEqual(changedLater.sessions, [], 'no session opens with groups no driver reports');
  });

  it('says whether an approved command leaves the sandbox: yes unless the test says otherwise', () => {
    const driver: AgentDriver = new FakeDriver();
    assert.equal(driver.unsandboxed, true);
    assert.equal(new FakeDriver({ unsandboxed: false }).unsandboxed, false, 'as Claude Code on Linux');
    assert.equal(new FakeDriver({ agent: 'codex', unsandboxed: true }).unsandboxed, true);
  });
});

describe('FakeDriver ready-made scripts', SUITE, () => {
  /** Every turn that ended reported its usage once, directly before its `turn_end`. */
  function assertUsageBeforeEveryTurnEnd(events: readonly AgentEvent[], turns: number, name: string): void {
    const ends = events.flatMap((event, index) => (event.type === 'turn_end' ? [index] : []));
    assert.equal(ends.length, turns, `${name}: turns that ended`);
    for (const index of ends) assert.equal(events[index - 1]?.type, 'usage', `${name}: before turn_end`);
    assert.equal(
      events.filter((event) => event.type === 'usage').length,
      turns,
      `${name}: one usage for each turn`,
    );
  }

  it('report the usage of a turn once, just before its turn_end, however the turn ends', async () => {
    const answered = new FakeDriver();
    answered.script(plainAnswer('ok', { inputTokens: 7, outputTokens: 3, costUsd: 0.01 }));
    const plain = await answered.open(spec(), allowAll);
    await Promise.all([plain.send('one', 'm-1'), plain.send('two', 'm-2')]);
    await plain.send('three', 'm-3');
    await settle();
    assertUsageBeforeEveryTurnEnd(answered.session('s-1').emitted, 2, 'plain answer');
    assert.deepEqual(answered.session('s-1').emitted.at(-2), {
      type: 'usage',
      inputTokens: 7,
      outputTokens: 3,
      costUsd: 0.01,
    });

    for (const decision of [{ allow: true }, { allow: false, message: 'no' }] as const) {
      const decided = new FakeDriver();
      decided.script(oneApproval());
      const session = await decided.open(spec(), { decide: async () => decision });
      await session.send('write the notes', 'm-1');
      await settle();
      assertUsageBeforeEveryTurnEnd(decided.session('s-1').emitted, 1, `approval ${decision.allow}`);
    }

    const undecided = new FakeDriver();
    undecided.script(oneApproval());
    const waiting = await undecided.open(spec(), manualHost().host);
    await waiting.send('write the notes', 'm-1');
    await settle();
    await waiting.interrupt();
    assertUsageBeforeEveryTurnEnd(undecided.session('s-1').emitted, 1, 'approval interrupted');

    const long = new FakeDriver();
    long.script(runsUntilInterrupted());
    const running = await long.open(spec(), allowAll);
    await running.send('run the build', 'm-1');
    await settle();
    await running.interrupt();
    assertUsageBeforeEveryTurnEnd(long.session('s-1').emitted, 1, 'long turn');
    assert.deepEqual(long.session('s-1').emitted.at(-1), { type: 'turn_end', outcome: 'interrupted' });
  });

  it('endTurn reports usage and then ends the turn with the outcome it is given', async () => {
    const driver = new FakeDriver();
    driver.script(async (control) => {
      await control.nextSend();
      control.emit({ type: 'turn_start' });
      endTurn(control, 'limit', { inputTokens: 1, outputTokens: 2 });
      await control.nextSend();
      endTurn(control);
      await control.untilEnded();
    });
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    await session.send('one', 'm-1');
    await settle();
    await session.send('two', 'm-2');
    await settle();
    assert.deepEqual(seen.events, [
      { type: 'turn_start' },
      { type: 'usage', inputTokens: 1, outputTokens: 2 },
      { type: 'turn_end', outcome: 'limit' },
      USAGE,
      { type: 'turn_end', outcome: 'completed' },
    ]);
    driver.assertClean();
  });

  it('report the cached part of the input when the script names it, and leave it out otherwise', async () => {
    const driver = new FakeDriver();
    const usage = { inputTokens: 1200, cachedInputTokens: 1000, outputTokens: 80, costUsd: 0.02 };
    driver.script(async (control) => {
      await control.nextSend();
      await answerTurn(control, 'first', usage);
      await control.nextSend();
      control.emit({ type: 'turn_start' });
      endTurn(control, 'completed', { inputTokens: 5, outputTokens: 1, cachedInputTokens: 0 });
      await control.nextSend();
      await answerTurn(control, 'third');
      await control.untilEnded();
    });
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    for (const id of ['m-1', 'm-2', 'm-3']) {
      await session.send('go on', id);
      await settle();
    }
    assert.deepEqual(
      seen.events.filter((event) => event.type === 'usage'),
      [
        { type: 'usage', inputTokens: 1200, cachedInputTokens: 1000, outputTokens: 80, costUsd: 0.02 },
        { type: 'usage', inputTokens: 5, outputTokens: 1, cachedInputTokens: 0 },
        { type: 'usage', inputTokens: 100, outputTokens: 20 },
      ],
    );
    driver.assertClean();
  });

  it('the approval script ends a turn whose request was withdrawn as completed, without the write', async () => {
    const driver = new FakeDriver();
    const written: string[] = [];
    driver.script(oneApproval(permissionRequest(), (request) => written.push(request.id)));
    const session = await driver.open(spec(), manualHost().host);
    await session.send('write the notes', 'm-1');
    await settle();
    driver.session('s-1').withdraw();
    await settle();
    assertUsageBeforeEveryTurnEnd(driver.session('s-1').emitted, 1, 'approval withdrawn');
    assert.deepEqual(driver.session('s-1').emitted.at(-1), { type: 'turn_end', outcome: 'completed' });
    assert.deepEqual(written, []);
  });
});

describe('FakeDriver session end', SUITE, () => {
  it('ends the event stream after close', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    await session.close();
    assert.equal(await seen.finished, 'ended');
    assert.deepEqual(seen.events, []);
    assert.deepEqual(driver.session('s-1').calls, [{ method: 'close' }]);
    assert.equal(driver.session('s-1').closed, true);
    assert.equal(driver.session('s-1').ended, true);
    assert.deepEqual(driver.openSessions(), []);
    driver.assertClean();
  });

  it('delivers events emitted before close, then ends', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('hello'));
    const session = await driver.open(spec(), allowAll);
    await session.send('hi', 'm-1');
    await session.close();
    const seen = consume(session);
    assert.equal(await seen.finished, 'ended');
    assert.deepEqual(types(seen.events), ['session', 'turn_start', 'text', 'usage', 'turn_end']);
  });

  it('allows a single consumer of the event stream', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    const session = await driver.open(spec(), allowAll);
    session.events[Symbol.asyncIterator]();
    assert.throws(() => session.events[Symbol.asyncIterator](), /single consumer/);
    assert.throws(() => driver.assertClean(), /iterated twice/);
  });

  it('reports events that are lost because the bridge stopped reading a running session', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    const session = await driver.open(spec(), allowAll);
    const seen: AgentEvent[] = [];
    const reading = (async () => {
      for await (const event of session.events) {
        seen.push(event);
        if (event.type === 'turn_end') break;
      }
    })();
    await session.send('first', 'm-1');
    await reading;
    driver.assertClean();

    await session.send('second', 'm-2');
    await settle();
    assert.equal(seen.length, 5, 'the second turn reached nobody');
    assert.equal(driver.session('s-1').emitted.length, 9);
    assert.equal(driver.problems.length, 1, 'the loss is reported once, not once per event');
    assert.throws(() => driver.assertClean(), /a turn_start event was lost: the consumer stopped reading/);
  });

  it('reports events the bridge left unread when it stopped reading a running session', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    const session = await driver.open(spec(), allowAll);
    await session.send('first', 'm-1');
    for await (const event of session.events) {
      if (event.type === 'turn_start') break;
    }
    assert.throws(() => driver.assertClean(), /a text event was lost/);
  });

  it('accepts a bridge that stops reading once the session has ended', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    const session = await driver.open(spec(), allowAll);
    await session.send('first', 'm-1');
    await session.close();
    for await (const event of session.events) {
      if (event.type === 'turn_start') break;
    }
    driver.assertClean();
  });

  it('ends a read that is still waiting when the consumer gives the stream back', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    const session = await driver.open(spec(), allowAll);
    const iterator = session.events[Symbol.asyncIterator]();
    const waiting = iterator.next();
    await iterator.return?.();
    assert.deepEqual(await waiting, { value: undefined, done: true });
    driver.assertClean();
  });

  for (const end of ['close', 'a fatal event'] as const) {
    it(`after ${end}, send rejects and every other call resolves and changes nothing`, async () => {
      const reading = { groups: [2_000_000_001], readAt: 1_700_000_000_500 };
      const driver = new FakeDriver({ processGroups: reading, setModeResult: 'next_turn' });
      driver.script(plainAnswer('ok'));
      const session = await driver.open(spec(), allowAll);
      const seen = consume(session);
      const control = driver.session('s-1');
      await session.send('hello', 'm-1');
      await settle();
      assert.deepEqual(session.processGroups(), reading);
      if (end === 'close') await session.close();
      else control.die('agent process exited with code 137');
      assert.equal(await seen.finished, 'ended');
      assert.equal(control.streamEnded, true);
      const callsUntilTheEnd = [...control.calls];

      await assert.rejects(session.send('late', 'm-2'), /send\(\) on a session that has ended/);
      await session.interrupt();
      assert.equal(await session.setMode('auto'), 'next_turn');
      await session.close();
      await session.close();
      assert.deepEqual(
        session.processGroups(),
        { groups: [], readAt: reading.readAt },
        'once the stream has ended no group is listed',
      );

      assert.equal(control.mode, 'ask', 'the mode is what it was');
      assert.deepEqual(control.calls, callsUntilTheEnd, 'the session took none of these calls');
      assert.deepEqual(control.callsAfterEnd, ['send', 'interrupt', 'setMode', 'close', 'close']);
      assert.deepEqual(control.sends, [{ text: 'hello', id: 'm-1' }]);
      assert.equal(control.closed, end === 'close');
      assert.equal(control.dead, end !== 'close');
      assert.equal(control.ended, true);
      assert.equal(seen.events.length, 5 + (end === 'close' ? 0 : 1), 'no event follows the end');
      driver.assertClean();
    });
  }

  it('never throws synchronously, on a session that has ended or on one that is open', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    const session = await driver.open(spec(), allowAll);
    const misuse = [session.send('', 'm-1'), session.setMode('yolo' as unknown as 'auto')];
    for (const call of misuse) await assert.rejects(call);

    await session.close();
    const late = [
      session.send('late', 'm-2'),
      session.send('', ''),
      session.interrupt(),
      session.setMode('auto'),
      session.setMode('yolo' as unknown as 'auto'),
      session.close(),
    ];
    for (const call of late) assert.ok(call instanceof Promise);
    const outcomes = await Promise.allSettled(late);
    assert.deepEqual(
      outcomes.map((outcome) => outcome.status),
      ['rejected', 'rejected', 'fulfilled', 'fulfilled', 'fulfilled', 'fulfilled'],
    );
    assert.deepEqual(session.processGroups().groups, []);
    assert.equal(driver.problems.length, 2, 'only the misuse of the open session is a problem');
  });

  it('close fires the signal of a request the bridge has not answered and unwinds the script', async () => {
    const driver = new FakeDriver();
    driver.script(oneApproval());
    const { host, asked } = manualHost();
    const session = await driver.open(spec(), host);
    const seen = consume(session);
    await session.send('write the notes', 'm-1');
    await settle();
    const ask = only(asked);
    assert.equal(ask.signal.aborted, false);

    const closing = session.close();
    assert.equal(ask.signal.aborted, true, 'the signal fires as part of the close call');
    await closing;
    await driver.session('s-1').done;
    assert.equal(await seen.finished, 'ended');
    assert.equal(only(driver.session('s-1').decisions).outcome, 'abandoned');
    assert.equal(driver.session('s-1').scriptError, undefined);
    driver.assertClean();
  });

  it('close unwinds a request that still waits for the bridge to read its events', async () => {
    const driver = new FakeDriver({ askTiming: 'after_events' });
    driver.script(oneApproval());
    const { host, asked } = manualHost();
    const session = await driver.open(spec(), host);
    await session.send('write the notes', 'm-1');
    await settle();
    await session.close();
    await driver.session('s-1').done;

    assert.equal(asked.length, 0, 'the bridge was never asked');
    const record = only(driver.session('s-1').decisions);
    assert.equal(record.asked, false);
    assert.equal(record.outcome, 'abandoned');
    assert.equal(record.signal.aborted, true);
    driver.assertClean();
  });

  it('fires the signal when the session is closed or the process dies, and a late approval runs nothing', async () => {
    for (const end of ['close', 'die'] as const) {
      const driver = new FakeDriver();
      const written: string[] = [];
      driver.script(oneApproval(permissionRequest(), (request) => written.push(request.id)));
      const { host, asked } = manualHost();
      const session = await driver.open(spec(), host);
      const seen = consume(session);
      await session.send('write the notes', 'm-1');
      await settle();
      if (end === 'close') await session.close();
      else driver.session('s-1').die('agent process exited with code 137');
      await driver.session('s-1').done;
      assert.equal(only(asked).signal.aborted, true, `${end} fires the signal`);

      only(asked).answer({ allow: true });
      await settle();
      assert.deepEqual(written, [], end);
      assert.equal(await seen.finished, 'ended', end);
      const record = only(driver.session('s-1').decisions);
      assert.equal(record.outcome, 'abandoned', end);
      assert.deepEqual(record.decision, { allow: true }, 'the late answer is kept for inspection');
      driver.assertClean();
    }
  });

  it('leaves the signal of a request alone that the bridge answered', async () => {
    const driver = new FakeDriver();
    driver.script(oneApproval());
    const { host, asked } = manualHost();
    const session = await driver.open(spec(), host);
    consume(session);
    await session.send('write the notes', 'm-1');
    await settle();
    only(asked).answer({ allow: true });
    await settle();
    await session.interrupt();
    await session.close();
    assert.equal(only(asked).signal.aborted, false);
    assert.equal(only(driver.session('s-1').decisions).outcome, 'allowed');
    driver.assertClean();
  });

  it('quietly unwinds a script that keeps going after close', async () => {
    const driver = new FakeDriver();
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reachedEnd = false;
    driver.script(async (control) => {
      await control.nextSend();
      await held;
      control.emit({ type: 'text', text: 'too late' });
      reachedEnd = true;
    });
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    await session.send('hello', 'm-1');
    await session.close();
    release();
    await driver.session('s-1').done;

    assert.equal(reachedEnd, false, 'emit after close stops the script');
    assert.equal(await seen.finished, 'ended');
    assert.deepEqual(seen.events, []);
    assert.equal(driver.session('s-1').scriptError, undefined);
    driver.assertClean();
  });

  it('untilEnded parks a script until the session ends', async () => {
    const driver = new FakeDriver();
    let returned = false;
    driver.script(async (control) => {
      await control.untilEnded();
      returned = true;
    });
    const session = await driver.open(spec(), allowAll);
    const done = watch(driver.session('s-1').done);
    await settle();
    assert.equal(done.state, 'pending');
    await session.close();
    await driver.session('s-1').done;
    assert.equal(returned, false, 'the wait never resolves: the end of the session unwinds the script');
    assert.equal(driver.session('s-1').scriptError, undefined);
    driver.assertClean();
  });

  it('unwinds a script that waits for a message or for a mode change when the session ends', async () => {
    for (const wait of ['nextSend', 'modeChanged'] as const) {
      const driver = new FakeDriver();
      driver.script(async (control) => {
        await control[wait]();
      });
      const session = await driver.open(spec(), allowAll);
      const done = watch(driver.session('s-1').done);
      await session.close();
      await settle();
      assert.equal(done.state, 'resolved', wait);
      assert.equal(driver.session('s-1').scriptError, undefined, wait);
      driver.assertClean();
    }
  });

  it('a dying process emits a fatal event and then the stream ends', async () => {
    const driver = new FakeDriver();
    driver.script(async (control) => {
      await control.nextSend();
      control.announce();
      control.emit({ type: 'turn_start' });
      control.die('agent process exited with code 137');
    });
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    await session.send('hello', 'm-1');
    assert.equal(await seen.finished, 'ended');
    assert.deepEqual(types(seen.events), ['session', 'turn_start', 'fatal']);
    assert.deepEqual(seen.events.at(-1), {
      type: 'fatal',
      message: 'agent process exited with code 137',
      resumable: true,
    });
    assert.equal(driver.session('s-1').dead, true);
    assert.equal(driver.session('s-1').closed, false);
    driver.assertClean();
  });

  it('ends the session at a fatal event of a replayed recording, and plays nothing after it', async () => {
    const driver = new FakeDriver();
    driver.script(
      replay([
        [
          { type: 'turn_start' },
          { type: 'fatal', message: 'the protocol broke', resumable: false },
          { type: 'text', text: 'never said' },
        ],
      ]),
    );
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    await session.send('hello', 'm-1');
    assert.equal(await seen.finished, 'ended');
    assert.deepEqual(seen.events, [
      { type: 'turn_start' },
      { type: 'fatal', message: 'the protocol broke', resumable: false },
    ]);
    const control = driver.session('s-1');
    await control.done;
    assert.equal(control.dead, true);
    assert.equal(control.scriptError, undefined, 'the event after the end unwound the script quietly');
    await assert.rejects(session.send('are you there', 'm-2'), /session that has ended/);
    driver.assertClean();
  });

  it('a process that dies in the middle of a turn unwinds its script, and close still resolves', async () => {
    const driver = new FakeDriver();
    driver.script(runsUntilInterrupted());
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    await session.send('run the build', 'm-1');
    await settle();
    assert.equal(driver.session('s-1').turnRunning, true);
    driver.session('s-1').die('killed', false);
    assert.equal(driver.session('s-1').turnRunning, false, 'no turn runs in a session that has ended');

    assert.equal(await seen.finished, 'ended');
    assert.deepEqual(seen.events.at(-1), { type: 'fatal', message: 'killed', resumable: false });
    await assert.rejects(session.send('are you there', 'm-2'), /session that has ended/);
    await session.close();
    await driver.session('s-1').done;
    assert.equal(driver.session('s-1').scriptError, undefined, 'the script was unwound, it did not fail');
    driver.assertClean();
  });

  it('a failing script makes reading the events reject and is reported', async () => {
    const driver = new FakeDriver();
    driver.script(async (control) => {
      await control.nextSend();
      throw new Error('bug in the script');
    });
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    await session.send('hello', 'm-1');
    const finished = await seen.finished;
    assert.ok(finished instanceof Error);
    assert.equal(finished.message, 'bug in the script');
    assert.equal(driver.session('s-1').scriptError, finished);
    assert.throws(() => driver.assertClean(), /script failed: bug in the script/);
  });
});

describe('FakeDriver end that is held back', SUITE, () => {
  const READING = { groups: [2_000_000_001, 2_000_000_002], readAt: 1_700_000_000_500 };

  /** A session with a long turn in progress whose stream stays open after it has ended. */
  async function heldSession(script: Script = runsUntilInterrupted()) {
    const driver = new FakeDriver({ holdEnd: true, processGroups: READING });
    driver.script(script);
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    const control = driver.session('s-1');
    await session.send('run the build', 'm-1');
    await settle();
    return { driver, session, seen, control, finished: watch(seen.finished) };
  }

  it('keeps the stream open after close until the test releases it, and close pending with it', async () => {
    const { driver, session, seen, control, finished } = await heldSession();
    const closing = watch(session.close());
    await settle();

    assert.equal(control.closed, true);
    assert.equal(control.ended, true, 'the session has ended');
    assert.equal(control.streamEnded, false, 'and the driver is still removing its processes');
    assert.equal(finished.state, 'pending', 'the consumer is still reading');
    assert.equal(closing.state, 'pending');
    assert.deepEqual(session.processGroups(), READING, 'the groups are listed while they are being removed');
    assert.deepEqual(driver.openSessions(), []);

    control.releaseEnd();
    await settle();
    assert.equal(control.streamEnded, true);
    assert.equal(finished.state, 'resolved');
    assert.equal(await seen.finished, 'ended');
    assert.equal(closing.state, 'resolved');
    assert.deepEqual(session.processGroups(), { groups: [], readAt: READING.readAt });
    driver.assertClean();
  });

  it('answers every call in that window as for a session that has ended', async () => {
    const { driver, session, seen, control } = await heldSession();
    const closing = session.close();
    const eventsAtClose = seen.events.length;
    const callsAtClose = [...control.calls];

    await assert.rejects(session.send('are you there', 'm-2'), /send\(\) on a session that has ended/);
    await session.interrupt();
    assert.equal(await session.setMode('auto'), 'now');
    const again = watch(session.close());
    await settle();
    assert.equal(again.state, 'pending', 'a second close waits for the driver like the first');
    assert.deepEqual(control.callsAfterEnd, ['send', 'interrupt', 'setMode', 'close']);
    assert.deepEqual(control.calls, callsAtClose, 'the session took none of these calls');
    assert.equal(control.mode, 'ask');
    assert.equal(seen.events.length, eventsAtClose, 'no event follows the end');

    control.releaseEnd();
    await closing;
    await settle();
    assert.equal(again.state, 'resolved');
    driver.assertClean();
  });

  it('unwinds the script and makes open requests void when the session ends, not when the stream does', async () => {
    const driver = new FakeDriver({ holdEnd: true });
    driver.script(oneApproval());
    const { host, asked } = manualHost();
    const session = await driver.open(spec(), host);
    const seen = consume(session);
    const control = driver.session('s-1');
    await session.send('write the notes', 'm-1');
    await settle();

    const interrupt = watch(session.interrupt());
    void session.close();
    await control.done;
    await settle();
    assert.equal(only(asked).signal.aborted, true);
    assert.equal(only(control.decisions).outcome, 'interrupted');
    assert.equal(interrupt.state, 'resolved', 'an interrupt under way does not wait for the processes');
    assert.equal(control.scriptError, undefined);
    assert.equal(control.streamEnded, false);

    control.releaseEnd();
    assert.equal(await seen.finished, 'ended');
    driver.assertClean();
  });

  it('keeps the stream open after a fatal event: the consumer reads the event, then waits for the end', async () => {
    const { driver, session, seen, control, finished } = await heldSession();
    control.die('agent process exited with code 137');
    await settle();

    assert.deepEqual(seen.events.at(-1), {
      type: 'fatal',
      message: 'agent process exited with code 137',
      resumable: true,
    });
    assert.equal(control.dead, true);
    assert.equal(control.streamEnded, false);
    assert.equal(finished.state, 'pending');
    assert.deepEqual(session.processGroups(), READING);

    const closing = watch(session.close());
    await settle();
    assert.equal(closing.state, 'pending', 'close waits for the driver to get done');
    assert.equal(control.closed, false, 'the process had died before the bridge closed it');
    assert.deepEqual(control.callsAfterEnd, ['close']);

    control.releaseEnd();
    await settle();
    assert.equal(finished.state, 'resolved');
    assert.equal(closing.state, 'resolved');
    assert.deepEqual(session.processGroups().groups, []);
    driver.assertClean();
  });

  it('never ends the stream when the test never releases it, however long the bridge waits', async () => {
    const clock = new ManualClock();
    const { session, control, finished } = await heldSession();
    const closing = watch(session.close());
    await clock.advanceAndSettle(24 * 60 * 60 * 1000);
    assert.equal(finished.state, 'pending');
    assert.equal(closing.state, 'pending');
    assert.equal(control.streamEnded, false);
    assert.deepEqual(session.processGroups(), READING, 'what the bridge has to remove by itself');
  });

  it('accepts a bridge that gives up reading while the end is held back: the session has ended', async () => {
    const driver = new FakeDriver({ holdEnd: true });
    driver.script(plainAnswer('ok'));
    const session = await driver.open(spec(), allowAll);
    await session.send('first', 'm-1');
    void session.close();
    for await (const event of session.events) {
      if (event.type === 'turn_start') break;
    }
    assert.equal(driver.session('s-1').streamEnded, false);
    driver.assertClean();
    driver.session('s-1').releaseEnd();
    driver.assertClean();
  });

  it('still reports events that are lost when the bridge stops reading before the session has ended', async () => {
    const driver = new FakeDriver({ holdEnd: true });
    driver.script(plainAnswer('ok'));
    const session = await driver.open(spec(), allowAll);
    await session.send('first', 'm-1');
    for await (const event of session.events) {
      if (event.type === 'turn_start') break;
    }
    assert.throws(() => driver.assertClean(), /a text event was lost/);
  });

  it('lets a session be opened again for the same task while the old processes are still being removed', async () => {
    const { driver, session, control } = await heldSession(plainAnswer('ok'));
    void session.close();
    const second = await driver.open(spec({ resume: control.agentSessionId }), allowAll);
    assert.equal(driver.sessions.length, 2);
    assert.equal(driver.session('s-1').port, second);
    assert.equal(control.streamEnded, false, 'the first one is still held');
    driver.assertClean();
  });

  it('lets a test choose for one session, and take the choice back before the session ends', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    assert.equal(driver.holdEnd, false);
    const held = await driver.open(spec({ sessionId: 's-1' }), allowAll);
    driver.session('s-1').holdEnd = true;
    driver.holdEnd = true;
    const released = await driver.open(spec({ sessionId: 's-2' }), allowAll);
    assert.equal(
      driver.session('s-2').holdEnd,
      true,
      'the choice of the driver is for the sessions opened after it',
    );
    driver.session('s-2').releaseEnd();
    assert.equal(driver.session('s-2').holdEnd, false);

    const closingHeld = watch(held.close());
    const closingReleased = watch(released.close());
    await settle();
    assert.equal(closingHeld.state, 'pending');
    assert.equal(closingReleased.state, 'resolved', 'an end that is not held back comes at once');
    assert.equal(driver.session('s-2').streamEnded, true);

    driver.session('s-1').releaseEnd();
    driver.session('s-1').releaseEnd();
    await settle();
    assert.equal(closingHeld.state, 'resolved');
    driver.assertClean();
  });

  it('ends the stream at once when the script fails, held back or not, so that the failure is loud', async () => {
    const driver = new FakeDriver({ holdEnd: true });
    driver.script(async (control) => {
      await control.nextSend();
      throw new Error('bug in the script');
    });
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    await session.send('hello', 'm-1');
    const finished = await seen.finished;
    assert.ok(finished instanceof Error);
    assert.equal(driver.session('s-1').streamEnded, true);
    await session.close();
    assert.deepEqual(session.processGroups().groups, []);
  });
});

// ============================================================================= MemoryStore

const THREAD = { channel: CHANNEL, threadTs: '1700000000.000100' };

function sessionRecord(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: 's-1',
    thread: { ...THREAD },
    agent: 'claude',
    cwd: '/work/project',
    mode: 'ask',
    phase: 'dormant',
    title: 'fix the bug',
    waiting: [],
    createdAt: CLOCK_EPOCH_MS,
    activeAt: CLOCK_EPOCH_MS,
    processGroups: [],
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    ...overrides,
  };
}

function approvalRecord(overrides: Partial<ApprovalRecord> = {}): ApprovalRecord {
  return {
    id: 'ap-1',
    sessionId: 's-1',
    requestId: 'req-1',
    subjectHash: 'hash-1',
    summary: 'Write notes.txt',
    offers: ['approve', 'deny'],
    state: 'pending',
    createdAt: CLOCK_EPOCH_MS,
    ...overrides,
  };
}

function pendingPost(overrides: Partial<PendingPost> = {}): PendingPost {
  return {
    id: 'post-1',
    to: { ...THREAD },
    item: { kind: 'markdown', text: 'the answer' },
    sessionId: 's-1',
    createdAt: CLOCK_EPOCH_MS,
    ...overrides,
  };
}

/** The thread in which a task waits for its project. */
const WAITING_THREAD = { channel: 'D0000000004', threadTs: '1700000002.000100' };

/** A task that waits for the owner to choose its project, as the bridge first writes it. */
function choiceRecord(overrides: Partial<ChoiceRecord> = {}): ChoiceRecord {
  return {
    id: 'choice-1',
    thread: { ...WAITING_THREAD },
    message: { id: WAITING_THREAD.threadTs, text: 'fix the bug' },
    offered: ['scratch', 'website'],
    createdAt: CLOCK_EPOCH_MS,
    ...overrides,
  };
}

function newStore(options?: { dedupeTtlMs?: number }): { clock: ManualClock; store: MemoryStore } {
  const clock = new ManualClock();
  return { clock, store: new MemoryStore(clock, options) };
}

/** What each write of a store changed, as `op key` for every change: one list for each write. */
function written(store: MemoryStore): string[][] {
  return store.writes.map((write) => write.changes.map((change) => `${change.op} ${change.key}`));
}

/** Everything a store shows to its readers, to compare it with another store or another moment. */
function contents(store: Store): Record<string, unknown> {
  return {
    sessions: store.listSessions(),
    approvals: store.listApprovals(),
    pendingPosts: store.listPendingPosts(),
    counter: store.getValue('usage'),
  };
}

/** What one input of the bridge changes: a claim, the record, an approval, a pending post and a counter. */
function oneInput(store: Store, at: number): void {
  assert.equal(store.claim('message:C0000000002:1700000001.000100', at), true);
  store.putSession(sessionRecord({ phase: 'waiting_approval' }));
  store.putApproval(approvalRecord());
  store.putPendingPost(pendingPost());
  store.setValue('usage', '2023-11-14 120');
}

const ONE_INPUT = [
  'claim message:C0000000002:1700000001.000100',
  'putSession s-1',
  'putApproval ap-1',
  'putPendingPost post-1',
  'setValue usage',
];

describe('MemoryStore records', SUITE, () => {
  it('is a Store', () => {
    const store: Store = newStore().store;
    assert.deepEqual(contents(store), { sessions: [], approvals: [], pendingPosts: [], counter: undefined });
  });

  it('lists records in the order they were first put: a replaced one keeps its place, one put again goes last', () => {
    const { store } = newStore();
    for (const id of ['c', 'a', 'b']) {
      store.putSession(sessionRecord({ id }));
      store.putApproval(approvalRecord({ id }));
      store.putPendingPost(pendingPost({ id }));
    }
    store.putSession(sessionRecord({ id: 'a', phase: 'running' }));
    store.putApproval(approvalRecord({ id: 'a', state: 'approved', resolvedAt: CLOCK_EPOCH_MS + 5 }));
    store.putPendingPost(pendingPost({ id: 'a', createdAt: CLOCK_EPOCH_MS + 5 }));
    const order = (): string[][] => [
      store.listSessions().map((record) => record.id),
      store.listApprovals().map((record) => record.id),
      store.listPendingPosts().map((post) => post.id),
    ];
    assert.deepEqual(order(), [
      ['c', 'a', 'b'],
      ['c', 'a', 'b'],
      ['c', 'a', 'b'],
    ]);
    assert.equal(store.getSession('a')?.phase, 'running');
    assert.equal(store.getApproval('a')?.state, 'approved');

    store.removeSession('c');
    store.removeApproval('c');
    store.removePendingPost('c');
    assert.equal(store.getSession('c'), undefined);
    assert.equal(store.getApproval('c'), undefined);
    for (const id of ['c']) {
      store.putSession(sessionRecord({ id }));
      store.putApproval(approvalRecord({ id }));
      store.putPendingPost(pendingPost({ id }));
    }
    assert.deepEqual(order(), [
      ['a', 'b', 'c'],
      ['a', 'b', 'c'],
      ['a', 'b', 'c'],
    ]);
  });

  it('takes a copy of what it is given and hands out a copy each time', () => {
    const { store } = newStore();
    const record = sessionRecord({ waiting: [{ id: 'm-1', text: 'add a test' }], processGroups: [4242] });
    const approval = approvalRecord({ message: { channel: CHANNEL, ts: '1700000000.000300' } });
    const post = pendingPost({
      item: { kind: 'card', card: { fallback: 'Approval needed', lines: ['One line'] } },
    });
    store.putSession(record);
    store.putApproval(approval);
    store.putPendingPost(post);
    const before = contents(store);

    record.waiting.push({ id: 'm-2', text: 'added later' });
    record.thread.channel = OTHER_CHANNEL;
    approval.offers.pop();
    if (post.item.kind === 'card') post.item.card.lines.push('added later');
    assert.deepEqual(contents(store), before, 'what was given can change afterwards');

    const handedOut = [store.getSession('s-1'), store.findSessionByThread(THREAD), store.listSessions()[0]];
    for (const copy of handedOut) {
      assert.ok(copy);
      copy.phase = 'failed';
      copy.processGroups.push(1);
      copy.waiting.length = 0;
    }
    const handedOutApproval = store.getApproval('ap-1');
    assert.ok(handedOutApproval?.message);
    handedOutApproval.message.ts = 'changed';
    store.listApprovals().pop();
    const [handedOutPost] = store.listPendingPosts();
    assert.ok(handedOutPost);
    handedOutPost.to.channel = OTHER_CHANNEL;
    assert.deepEqual(contents(store), before, 'and so can what was handed out');
    assert.notEqual(store.getSession('s-1'), store.getSession('s-1'), 'every read is a new object');
  });

  it('drops optional fields that are undefined, as a restart would', () => {
    const { store } = newStore();
    store.putSession(
      sessionRecord({ agentSessionId: undefined, activityTs: undefined, processGroupsAt: undefined }),
    );
    store.putPendingPost(pendingPost({ replaces: undefined, alternatives: undefined, sessionId: undefined }));
    const record = store.getSession('s-1');
    const [post] = store.listPendingPosts();
    assert.ok(record && post);
    for (const key of ['agentSessionId', 'activityTs', 'processGroupsAt'])
      assert.equal(key in record, false, key);
    for (const key of ['replaces', 'alternatives', 'sessionId']) assert.equal(key in post, false, key);
  });

  it('finds the session of a thread that was created last, and none once it is removed', () => {
    const { store } = newStore();
    store.putSession(sessionRecord({ id: 'newer', createdAt: CLOCK_EPOCH_MS + 2 }));
    store.putSession(sessionRecord({ id: 'older', createdAt: CLOCK_EPOCH_MS + 1 }));
    store.putSession(
      sessionRecord({ id: 'elsewhere', thread: { channel: OTHER_CHANNEL, threadTs: THREAD.threadTs } }),
    );
    assert.equal(store.findSessionByThread(THREAD)?.id, 'newer');
    store.putSession(sessionRecord({ id: 'same-time', createdAt: CLOCK_EPOCH_MS + 2 }));
    assert.equal(store.findSessionByThread(THREAD)?.id, 'same-time', 'ties go to the later insertion');

    for (const id of ['same-time', 'newer', 'older']) store.removeSession(id);
    assert.equal(store.findSessionByThread(THREAD), undefined);
    assert.equal(store.findSessionByThread({ channel: CHANNEL, threadTs: '1700000000.000900' }), undefined);
  });

  it('stores values as strings and overwrites them', () => {
    const { store } = newStore();
    assert.equal(store.getValue('usage'), undefined);
    store.setValue('usage', '1');
    store.setValue('empty', '');
    store.setValue('usage', '2');
    assert.equal(store.getValue('usage'), '2');
    assert.equal(store.getValue('empty'), '');
  });

  it('claims a key once', () => {
    const { clock, store } = newStore();
    assert.equal(store.claim('message:C0000000002:1.1', clock.now()), true);
    assert.equal(store.claim('message:C0000000002:1.1', clock.now()), false);
    clock.advance(60_000);
    assert.equal(store.claim('message:C0000000002:1.1', clock.now()), false);
    assert.equal(store.claim('message:C0000000002:1.2', clock.now()), true);
  });

  it('forgets a claimed key once it is older than a day, as the real store does', () => {
    const { clock, store } = newStore();
    assert.equal(CLAIM_MEMORY_MS, 24 * 60 * 60 * 1000);
    store.claim('old', clock.now());
    clock.advance(CLAIM_MEMORY_MS);
    assert.equal(store.claim('old', clock.now()), false, 'exactly a day old is still remembered');
    clock.advance(1);
    assert.equal(store.claim('old', clock.now()), true, 'older than a day is forgotten');
  });

  it('remembers a key for as long as the test says, from the moment it saw it', () => {
    const { clock, store } = newStore({ dedupeTtlMs: 1000 });
    const chatSeconds = 1_700_000_000.0001;
    assert.equal(store.claim('late', chatSeconds), true, 'a time from another timeline');
    assert.equal(store.claim('other', clock.now()), true);
    assert.equal(store.claim('late', chatSeconds), false, 'it was dated when the store saw it');
    clock.advance(1001);
    assert.equal(store.claim('late', chatSeconds), true);
    assert.deepEqual(written(store), [
      ['claim late'],
      ['claim other'],
      ['forgetClaim late', 'forgetClaim other', 'claim late'],
    ]);
  });

  it('writes what a claim forgets also when the key it names was seen before', () => {
    const { clock, store } = newStore({ dedupeTtlMs: 1000 });
    store.claim('older', clock.now());
    clock.advance(600);
    store.claim('newer', clock.now());
    clock.advance(401);
    assert.equal(store.claim('newer', clock.now()), false, 'the key it names is still remembered');
    assert.equal(store.claim('newer', clock.now()), false);
    assert.deepEqual(
      written(store),
      [['claim older'], ['claim newer'], ['forgetClaim older']],
      'forgetting is a write of its own, and a claim that neither claims nor forgets writes nothing',
    );
  });

  it('refuses a memory for claims that is no span of time, and a clock that tells no time', () => {
    const clock = new ManualClock();
    for (const dedupeTtlMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => new MemoryStore(clock, { dedupeTtlMs }), /dedupeTtlMs/, String(dedupeTtlMs));
    }
    let now = CLOCK_EPOCH_MS;
    const store = new MemoryStore({ now: () => now });
    assert.equal(store.claim('seen', CLOCK_EPOCH_MS), true);
    now = Number.NaN;
    assert.throws(() => store.claim('next', CLOCK_EPOCH_MS), /clock/);
    now = CLOCK_EPOCH_MS;
    assert.equal(store.claim('seen', CLOCK_EPOCH_MS), false, 'the earlier claim survived the broken clock');
    assert.equal(store.claim('next', CLOCK_EPOCH_MS), true, 'the refused claim was not recorded');
  });

  const refused: [name: string, put: (store: Store) => void][] = [
    [
      'a session with a cost that is not a number',
      (store) => store.putSession(sessionRecord({ costUsd: Number.NaN })),
    ],
    [
      'a session with a field it does not know',
      (store) => store.putSession({ ...sessionRecord(), stage: 'closing' } as SessionRecord),
    ],
    [
      'a session without its list of waiting messages',
      (store) => store.putSession({ ...sessionRecord(), waiting: undefined } as unknown as SessionRecord),
    ],
    [
      'a session in a phase this version does not know',
      (store) => store.putSession(sessionRecord({ phase: 'closing' as SessionRecord['phase'] })),
    ],
    ...[0, 1, -4242, 1.5].map((group): [string, (store: Store) => void] => [
      `a session with the process group ${group}`,
      (store) => store.putSession(sessionRecord({ processGroups: [4242, group] })),
    ]),
    [
      'a session whose process groups were read at no time',
      (store) => store.putSession(sessionRecord({ processGroupsAt: Number.POSITIVE_INFINITY })),
    ],
    [
      'a session with a waiting message that is a bare text',
      (store) => store.putSession(sessionRecord({ waiting: ['add a test'] as never })),
    ],
    [
      'an approval in a state this version does not know',
      (store) => store.putApproval(approvalRecord({ state: 'maybe' as ApprovalRecord['state'] })),
    ],
    [
      'an approval that offers a choice this version does not know',
      (store) => store.putApproval(approvalRecord({ offers: ['approve', 'always'] as never })),
    ],
    [
      'an approval whose digest goes by another name',
      (store) => store.putApproval({ ...approvalRecord(), detailHash: 'hash-1' } as ApprovalRecord),
    ],
    [
      'a pending post whose item is neither a message nor a file',
      (store) => store.putPendingPost(pendingPost({ item: { kind: 'reaction', emoji: 'eyes' } as never })),
    ],
    [
      'a pending post with a file among its alternatives',
      (store) =>
        store.putPendingPost(
          pendingPost({ alternatives: [{ kind: 'file', file: { name: 'a.md', content: 'x' } }] as never }),
        ),
    ],
    ['a claim at a time that is not a number', (store) => store.claim('k', Number.NaN)],
    ['a value that is not a string', (store) => store.setValue('k', 1 as never)],
  ];
  for (const [name, put] of refused) {
    it(`refuses ${name}, changes nothing and writes nothing`, () => {
      const { clock, store } = newStore();
      store.putSession(sessionRecord({ id: 'kept' }));
      assert.throws(
        () => put(store),
        (error: Error) => error instanceof TypeError && /refusing to store an invalid/.test(error.message),
      );
      assert.deepEqual(contents(store), {
        sessions: [sessionRecord({ id: 'kept' })],
        approvals: [],
        pendingPosts: [],
        counter: undefined,
      });
      assert.equal(store.getValue('k'), undefined);
      assert.deepEqual(written(store), [['putSession kept']]);
      assert.equal(store.claim('k', clock.now()), true, 'the refused claim was not recorded');
    });
  }
});

describe('MemoryStore tasks that wait for their project', SUITE, () => {
  const placed = (): ChoiceRecord =>
    choiceRecord({ agent: 'codex', mode: 'auto', card: { channel: 'D0000000004', ts: '1700000002.000200' } });

  it('stores, replaces and lists the records in the order they were first put', () => {
    const { store } = newStore();
    assert.deepEqual(store.listChoices(), []);
    assert.equal(store.getChoice('choice-1'), undefined);
    for (const id of ['c', 'a', 'b']) store.putChoice(choiceRecord({ id }));
    store.putChoice({ ...placed(), id: 'a' });
    assert.deepEqual(
      store.listChoices().map((record) => record.id),
      ['c', 'a', 'b'],
    );
    assert.deepEqual(store.getChoice('a'), { ...placed(), id: 'a' });

    store.removeChoice('c');
    assert.equal(store.getChoice('c'), undefined);
    store.putChoice(choiceRecord({ id: 'c' }));
    assert.deepEqual(
      store.listChoices().map((record) => record.id),
      ['a', 'b', 'c'],
      'a record put again after its removal goes last',
    );
  });

  it('takes a copy of what it is given, hands out a copy each time, and drops what is undefined', () => {
    const { store } = newStore();
    const given = placed();
    store.putChoice(given);
    given.offered.push('added later');
    given.message.text = 'changed';
    if (given.card) given.card.ts = 'changed';
    assert.deepEqual(store.getChoice('choice-1'), placed(), 'what was given can change afterwards');

    const handedOut = [
      store.getChoice('choice-1'),
      store.findChoiceByThread(WAITING_THREAD),
      store.listChoices()[0],
    ];
    for (const copy of handedOut) {
      assert.ok(copy);
      copy.offered.length = 0;
      copy.thread.channel = OTHER_CHANNEL;
      copy.message.text = 'changed';
    }
    assert.deepEqual(store.listChoices(), [placed()], 'and so can what was handed out');
    assert.notEqual(store.getChoice('choice-1'), store.getChoice('choice-1'), 'every read is a new object');

    store.putChoice(choiceRecord({ id: 'bare', agent: undefined, mode: undefined, card: undefined }));
    const bare = store.getChoice('bare');
    assert.ok(bare);
    for (const key of ['agent', 'mode', 'card']) assert.equal(key in bare, false, key);
  });

  it('finds the task that waits in a thread, of several the one that was made last, and none once it is removed', () => {
    const { store } = newStore();
    store.putChoice(choiceRecord({ id: 'newer', createdAt: CLOCK_EPOCH_MS + 2 }));
    store.putChoice(choiceRecord({ id: 'older', createdAt: CLOCK_EPOCH_MS + 1 }));
    store.putChoice(choiceRecord({ id: 'elsewhere', thread: { ...WAITING_THREAD, channel: OTHER_CHANNEL } }));
    store.putSession(sessionRecord({ thread: { ...WAITING_THREAD } }));
    assert.equal(store.findChoiceByThread(WAITING_THREAD)?.id, 'newer');
    store.putChoice(choiceRecord({ id: 'same-time', createdAt: CLOCK_EPOCH_MS + 2 }));
    assert.equal(store.findChoiceByThread(WAITING_THREAD)?.id, 'same-time', 'ties go to the later insertion');
    assert.equal(store.findSessionByThread(WAITING_THREAD)?.id, 's-1', 'a session is no waiting task');

    for (const id of ['same-time', 'newer', 'older']) store.removeChoice(id);
    assert.equal(store.findChoiceByThread(WAITING_THREAD), undefined);
    assert.equal(store.findChoiceByThread(THREAD), undefined);
  });

  const refused: [name: string, record: Record<string, unknown>][] = [
    ['without the message it began with', { ...choiceRecord(), message: undefined }],
    ['whose message has no text', { ...choiceRecord(), message: { id: '1.1' } }],
    [
      'whose message carries what a first message chose',
      {
        ...choiceRecord(),
        message: { id: '1.1', text: 'fix the bug', directives: '["claude","scratch","ask"]' },
      },
    ],
    ['for an agent this version does not know', { ...choiceRecord(), agent: 'gemini' }],
    ['in a mode this version does not know', { ...choiceRecord(), mode: 'yolo' }],
    ['without the aliases it offers', { ...choiceRecord(), offered: undefined }],
    ['that offers what is no alias', { ...choiceRecord(), offered: ['scratch', 7] }],
    ['whose card is named by its timestamp alone', { ...choiceRecord(), card: '1700000002.000200' }],
    ['made at a time that is not a number', { ...choiceRecord(), createdAt: Number.NaN }],
    ['with a field it does not know', { ...choiceRecord(), project: 'scratch' }],
  ];
  for (const [name, record] of refused) {
    it(`refuses a waiting task ${name}, changes nothing and writes nothing`, () => {
      const { store } = newStore();
      store.putChoice(choiceRecord({ id: 'kept' }));
      assert.throws(
        () => store.putChoice(record as ChoiceRecord),
        (error: Error) =>
          error instanceof TypeError && /refusing to store an invalid choice record/.test(error.message),
      );
      assert.deepEqual(store.listChoices(), [choiceRecord({ id: 'kept' })]);
      assert.deepEqual(written(store), [['putChoice kept']]);
    });
  }

  it('writes a put and a removal on their own, and all of a batch as one', () => {
    const { store } = newStore();
    store.putChoice(choiceRecord());
    store.batch(() => {
      store.removeChoice('choice-1');
      store.putPendingPost(pendingPost());
      assert.equal(store.writes.length, 1, 'nothing is written while the batch runs');
    });
    store.removeChoice('never-existed');
    store.removeChoice('choice-1');
    assert.deepEqual(written(store), [
      ['putChoice choice-1'],
      ['removeChoice choice-1', 'putPendingPost post-1'],
    ]);
    const [first] = store.writes;
    assert.deepEqual(first?.changes, [{ op: 'putChoice', key: 'choice-1', record: choiceRecord() }]);
  });

  it('keeps nothing of a batch that failed, whichever way it failed', () => {
    const { store } = newStore();
    store.putChoice(choiceRecord({ id: 'kept' }));
    const attempt = (): void => {
      store.batch(() => {
        store.putChoice(choiceRecord());
        store.putPendingPost(pendingPost());
        store.removeChoice('kept');
      });
    };
    for (const method of ['batch', 'putChoice', 'putPendingPost', 'removeChoice'] as const) {
      store.failNext(method);
      assert.throws(attempt, new RegExp(`${method} failed`));
      assert.deepEqual(store.listChoices(), [choiceRecord({ id: 'kept' })], method);
      assert.deepEqual(store.listPendingPosts(), [], method);
      assert.deepEqual(store.reopened().listChoices(), [choiceRecord({ id: 'kept' })], method);
    }
    assert.equal(store.writes.length, 1);
  });

  it('holds what was last written after a restart, and of a crash at an earlier write what was written by then', () => {
    const { store } = newStore();
    store.putChoice(choiceRecord());
    store.putChoice(placed());
    store.removeChoice('choice-1');
    assert.deepEqual(store.reopened(0).listChoices(), []);
    assert.deepEqual(store.reopened(1).listChoices(), [choiceRecord()]);
    assert.deepEqual(store.reopened(2).listChoices(), [placed()]);
    assert.deepEqual(store.reopened().listChoices(), []);
    const restarted = store.reopened(2);
    assert.deepEqual(restarted.findChoiceByThread(WAITING_THREAD), placed());
    restarted.removeChoice('choice-1');
    assert.deepEqual(store.reopened(2).listChoices(), [placed()], 'the two stores share nothing');
  });
});

describe('MemoryStore writes', SUITE, () => {
  it('writes every change made outside a batch on its own, in the order of the calls', () => {
    const { clock, store } = newStore();
    oneInput(store, clock.now());
    store.removePendingPost('post-1');
    store.removeApproval('ap-1');
    store.removeSession('s-1');
    assert.deepEqual(written(store), [
      ...ONE_INPUT.map((change) => [change]),
      ['removePendingPost post-1'],
      ['removeApproval ap-1'],
      ['removeSession s-1'],
    ]);
    assert.deepEqual(
      store.writes.map((write) => write.seq),
      [1, 2, 3, 4, 5, 6, 7, 8],
    );
  });

  it('writes all changes of a batch as one, when the batch returns', () => {
    const { clock, store } = newStore();
    store.putSession(sessionRecord());
    store.batch(() => {
      oneInput(store, clock.now());
      assert.equal(store.writes.length, 1, 'nothing is written while the batch runs');
    });
    assert.deepEqual(written(store), [['putSession s-1'], ONE_INPUT]);
  });

  it('gives every change with what was stored, as it was stored', () => {
    const { clock, store } = newStore();
    const record = sessionRecord({ phase: 'running', activityTs: undefined });
    store.batch(() => {
      store.claim('message:C0000000002:1.1', clock.now() - 5000);
      store.putSession(record);
      store.putApproval(approvalRecord());
      store.putPendingPost(pendingPost());
      store.setValue('usage', '120');
      store.removeApproval('ap-1');
    });
    record.phase = 'failed';

    assert.deepEqual(only(store.writes), {
      seq: 1,
      changes: [
        { op: 'claim', key: 'message:C0000000002:1.1', at: clock.now() },
        { op: 'putSession', key: 's-1', record: sessionRecord({ phase: 'running' }) },
        { op: 'putApproval', key: 'ap-1', record: approvalRecord() },
        { op: 'putPendingPost', key: 'post-1', post: pendingPost() },
        { op: 'setValue', key: 'usage', value: '120' },
        { op: 'removeApproval', key: 'ap-1' },
      ],
    });
    const [, put] = only(store.writes).changes;
    assert.ok(put?.op === 'putSession');
    assert.equal('activityTs' in put.record, false, 'the record is listed as a restart would read it');
    assert.throws(() => {
      put.record.phase = 'failed';
    }, TypeError);
  });

  it('writes nothing for a call that changes nothing, in a batch or outside one', () => {
    const { clock, store } = newStore();
    oneInput(store, clock.now());
    const before = store.writes.length;

    const nothing = (): void => {
      store.removeSession('never-existed');
      store.removeApproval('never-existed');
      store.removePendingPost('never-existed');
      store.setValue('usage', '2023-11-14 120');
      assert.equal(store.claim('message:C0000000002:1700000001.000100', clock.now()), false);
      store.listSessions();
      store.getValue('usage');
    };
    nothing();
    store.batch(nothing);
    store.batch(() => store.batch(() => {}));
    assert.equal(store.writes.length, before);
  });

  it('writes a record that is put again as it is: the real store writes it too', () => {
    const { store } = newStore();
    store.putSession(sessionRecord());
    store.putSession(sessionRecord());
    assert.deepEqual(written(store), [['putSession s-1'], ['putSession s-1']]);
  });

  it('writes nested batches once, when the outermost returns', () => {
    const { store } = newStore();
    store.batch(() => {
      store.putSession(sessionRecord());
      store.batch(() => {
        store.putApproval(approvalRecord());
        store.batch(() => store.putPendingPost(pendingPost()));
        assert.equal(store.writes.length, 0, 'the innermost batch has returned');
        store.setValue('usage', '120');
      });
      assert.equal(store.writes.length, 0, 'the inner batch has returned');
      store.removeApproval('ap-1');
    });
    assert.deepEqual(written(store), [
      [
        'putSession s-1',
        'putApproval ap-1',
        'putPendingPost post-1',
        'setValue usage',
        'removeApproval ap-1',
      ],
    ]);
  });

  it('returns what the function of a batch returned, a promise as it is', () => {
    const { store } = newStore();
    const result = { delivered: true };
    const promise = Promise.resolve(result);
    assert.equal(
      store.batch(() => result),
      result,
    );
    assert.equal(
      store.batch(() => promise),
      promise,
    );
    assert.equal(
      store.batch(() => undefined),
      undefined,
    );
  });

  it('shows a change to every read from the moment it is made, inside a batch too', () => {
    const { clock, store } = newStore();
    store.batch(() => {
      store.putSession(sessionRecord({ phase: 'running' }));
      assert.equal(store.getSession('s-1')?.phase, 'running');
      assert.equal(store.findSessionByThread(THREAD)?.id, 's-1');
      store.putApproval(approvalRecord());
      assert.deepEqual(store.listApprovals(), [approvalRecord()]);
      store.putPendingPost(pendingPost());
      store.removePendingPost('post-1');
      assert.deepEqual(store.listPendingPosts(), []);
      store.setValue('usage', '1');
      store.setValue('usage', String(Number(store.getValue('usage')) + 1));
      assert.equal(store.getValue('usage'), '2');
      assert.equal(store.claim('k', clock.now()), true);
      assert.equal(store.claim('k', clock.now()), false, 'a claim of the batch is seen in the batch');
    });
    assert.equal(store.getValue('usage'), '2');
  });

  it('keeps nothing of a batch whose function throws, and throws on what it threw', () => {
    const { clock, store } = newStore();
    store.putSession(sessionRecord({ id: 'kept' }));
    const before = contents(store);
    for (const thrown of [new Error('the input could not be applied'), 'a string', 0, undefined]) {
      assert.throws(
        () =>
          store.batch(() => {
            oneInput(store, clock.now());
            assert.notDeepEqual(contents(store), before, 'the changes were made before the function threw');
            throw thrown;
          }),
        (error) => error === thrown,
      );
      assert.deepEqual(contents(store), before);
    }
    assert.deepEqual(written(store), [['putSession kept']], 'a batch that failed wrote nothing');
    assert.equal(
      store.claim('message:C0000000002:1700000001.000100', clock.now()),
      true,
      'the claim of a batch that failed is not remembered, so the input can come again',
    );
  });

  it('takes back only the inner batch when the outer function catches what it threw', () => {
    const { store } = newStore();
    const failure = new Error('this part could not be applied');
    store.batch(() => {
      store.setValue('first', 'outer');
      store.putSession(sessionRecord({ phase: 'running' }));
      assert.throws(
        () =>
          store.batch(() => {
            store.setValue('first', 'inner');
            store.putApproval(approvalRecord());
            store.removeSession('s-1');
            throw failure;
          }),
        (error) => error === failure,
      );
      assert.equal(store.getValue('first'), 'outer', 'as it was when the inner batch began');
      assert.equal(store.getSession('s-1')?.phase, 'running');
      store.setValue('second', 'outer');
    });
    assert.deepEqual(written(store), [['setValue first', 'putSession s-1', 'setValue second']]);
    assert.deepEqual(store.listApprovals(), []);
  });

  it('keeps the batches and the changes that follow a batch that failed', () => {
    const { clock, store } = newStore();
    assert.throws(() =>
      store.batch(() => {
        oneInput(store, clock.now());
        throw new Error('the input could not be applied');
      }),
    );
    store.batch(() => oneInput(store, clock.now()));
    store.setValue('usage', '2023-11-14 240');
    assert.deepEqual(written(store), [ONE_INPUT, ['setValue usage']]);
  });
});

describe('MemoryStore failures', SUITE, () => {
  /** One call of every method of the port, on a store that holds one record of each kind. */
  const calls: Record<StoreMethod, (store: Store, at: number) => unknown> = {
    batch: (store) => store.batch(() => store.setValue('k', 'v')),
    claim: (store, at) => store.claim('message:C0000000002:9.9', at),
    getSession: (store) => store.getSession('s-1'),
    findSessionByThread: (store) => store.findSessionByThread(THREAD),
    listSessions: (store) => store.listSessions(),
    putSession: (store) => store.putSession(sessionRecord({ phase: 'failed' })),
    removeSession: (store) => store.removeSession('s-1'),
    getApproval: (store) => store.getApproval('ap-1'),
    listApprovals: (store) => store.listApprovals(),
    putApproval: (store) => store.putApproval(approvalRecord({ state: 'denied' })),
    removeApproval: (store) => store.removeApproval('ap-1'),
    listPendingPosts: (store) => store.listPendingPosts(),
    putPendingPost: (store) => store.putPendingPost(pendingPost({ createdAt: 1 })),
    removePendingPost: (store) => store.removePendingPost('post-1'),
    getChoice: (store) => store.getChoice('choice-1'),
    findChoiceByThread: (store) => store.findChoiceByThread(WAITING_THREAD),
    listChoices: (store) => store.listChoices(),
    putChoice: (store) => store.putChoice(choiceRecord({ offered: ['scratch'] })),
    removeChoice: (store) => store.removeChoice('choice-1'),
    getValue: (store) => store.getValue('usage'),
    setValue: (store) => store.setValue('usage', 'changed'),
  };

  for (const method of Object.keys(calls) as StoreMethod[]) {
    it(`failNext makes the next call of ${method} throw, once, and the call changes nothing`, () => {
      const { clock, store } = newStore();
      oneInput(store, clock.now());
      store.putChoice(choiceRecord());
      const before = { ...contents(store), choices: store.listChoices() };
      const writes = store.writes.length;
      const failure = new Error('the disk is full');

      store.failNext(method, failure);
      assert.throws(
        () => calls[method](store, clock.now()),
        (error) => error === failure,
      );
      const after = (shown: Store): Record<string, unknown> => ({
        ...contents(shown),
        choices: shown.listChoices(),
      });
      assert.deepEqual(after(store), before);
      assert.equal(store.getValue('k'), undefined);
      assert.equal(store.writes.length, writes, 'nothing was written');
      assert.deepEqual(after(store.reopened()), before);

      calls[method](store, clock.now());
      const claimedByTheCall = method === 'claim';
      assert.equal(
        store.claim('message:C0000000002:9.9', clock.now()),
        !claimedByTheCall,
        'the call after the one that failed is carried out',
      );
    });
  }

  it('failNext throws an error that names the method unless the test brings its own', () => {
    const { store } = newStore();
    store.failNext('putSession');
    assert.throws(() => store.putSession(sessionRecord()), /^Error: MemoryStore: putSession failed$/);
    store.failNext('batch');
    assert.throws(() => store.batch(() => {}), /^Error: MemoryStore: batch failed$/);
  });

  it('failNext for one method leaves every other method alone, and waits for its call', () => {
    const { clock, store } = newStore();
    store.failNext('putApproval');
    store.claim('message:C0000000002:1.1', clock.now());
    store.putSession(sessionRecord());
    store.putPendingPost(pendingPost());
    store.batch(() => store.setValue('usage', '120'));
    assert.equal(store.writes.length, 4, 'every other call went through');

    assert.throws(() => store.putApproval(approvalRecord()), /putApproval failed/);
    store.putApproval(approvalRecord());
    assert.deepEqual(store.listApprovals(), [approvalRecord()]);
  });

  it('failNext queues several failures for one method, each for one call', () => {
    const { store } = newStore();
    store.failNext('setValue', new Error('first'));
    store.failNext('setValue', new Error('second'));
    assert.throws(() => store.setValue('k', 'v'), /first/);
    assert.throws(() => store.setValue('k', 'v'), /second/);
    store.setValue('k', 'v');
    assert.equal(store.getValue('k'), 'v');
  });

  it('a call that fails inside a batch fails the batch as a whole', () => {
    const { clock, store } = newStore();
    store.putSession(sessionRecord({ id: 'kept' }));
    const before = contents(store);
    store.failNext('putPendingPost', new Error('the disk is full'));

    assert.throws(() => store.batch(() => oneInput(store, clock.now())), /the disk is full/);
    assert.deepEqual(contents(store), before, 'the claim, the record and the approval went with it');
    assert.deepEqual(written(store), [['putSession kept']]);

    store.batch(() => oneInput(store, clock.now()));
    assert.deepEqual(written(store), [['putSession kept'], ONE_INPUT]);
  });

  it('a batch goes on when its function catches the failure of a call', () => {
    const { store } = newStore();
    store.failNext('putApproval');
    store.batch(() => {
      store.putSession(sessionRecord());
      assert.throws(() => store.putApproval(approvalRecord()), /putApproval failed/);
      store.putPendingPost(pendingPost());
    });
    assert.deepEqual(written(store), [['putSession s-1', 'putPendingPost post-1']]);
  });

  it('failNext for batch lets the function run to its end and then fails the write: nothing is kept', () => {
    const { clock, store } = newStore();
    store.putSession(sessionRecord({ id: 'kept' }));
    const before = contents(store);
    const failure = new Error('the disk is full');
    let ran = false;

    store.failNext('batch', failure);
    assert.throws(
      () =>
        store.batch(() => {
          oneInput(store, clock.now());
          ran = true;
        }),
      (error) => error === failure,
    );
    assert.equal(ran, true, 'the function had done all its work when the write failed');
    assert.deepEqual(contents(store), before);
    assert.deepEqual(written(store), [['putSession kept']]);

    store.batch(() => oneInput(store, clock.now()));
    assert.deepEqual(written(store), [['putSession kept'], ONE_INPUT], 'the batch after it is written');
  });

  it('failNext for batch fails the outermost batch, with everything the batches inside it did', () => {
    const { store } = newStore();
    store.failNext('batch', new Error('the disk is full'));
    assert.throws(
      () =>
        store.batch(() => {
          store.batch(() => store.putSession(sessionRecord()));
          store.batch(() => {
            store.putApproval(approvalRecord());
            store.batch(() => store.setValue('usage', '120'));
          });
          assert.equal(store.getSession('s-1')?.id, 's-1', 'the inner batches returned without failing');
        }),
      /the disk is full/,
    );
    assert.deepEqual(contents(store), { sessions: [], approvals: [], pendingPosts: [], counter: undefined });
    assert.deepEqual(store.writes, []);
  });

  it('keeps a second failure for the next outermost batch: a batch inside the first does not use it up', () => {
    const { store } = newStore();
    store.failNext('batch', new Error('first'));
    store.failNext('batch', new Error('second'));
    let innerReturned = false;
    assert.throws(
      () =>
        store.batch(() => {
          store.batch(() => store.setValue('k', 'v'));
          innerReturned = true;
        }),
      /first/,
    );
    assert.equal(innerReturned, true);
    assert.throws(() => store.batch(() => store.setValue('k', 'v')), /second/);
    store.batch(() => store.setValue('k', 'v'));
    assert.equal(store.getValue('k'), 'v');
  });

  it('a change made on its own does not use up a failure that waits for a batch', () => {
    const { store } = newStore();
    store.failNext('batch');
    store.setValue('k', 'on its own');
    assert.equal(store.getValue('k'), 'on its own');
    assert.throws(() => store.batch(() => store.setValue('k', 'in a batch')), /batch failed/);
    assert.equal(store.getValue('k'), 'on its own');
  });
});

describe('MemoryStore reopened', SUITE, () => {
  it('holds exactly what was last written, and shares nothing with the store it came from', () => {
    const { clock, store } = newStore();
    oneInput(store, clock.now());
    const restarted = store.reopened();

    assert.deepEqual(contents(restarted), contents(store));
    assert.equal(
      restarted.claim('message:C0000000002:1700000001.000100', clock.now()),
      false,
      'what was claimed is still claimed after a restart',
    );
    assert.deepEqual(restarted.writes, [], 'the new store starts its own list of writes');

    restarted.putSession(sessionRecord({ id: 's-2' }));
    store.removeSession('s-1');
    assert.deepEqual(
      restarted.listSessions().map((record) => record.id),
      ['s-1', 's-2'],
    );
    assert.deepEqual(store.listSessions(), []);
  });

  it('holds nothing of a batch that is in progress: a crash at any point loses the batch as a whole', () => {
    const { clock, store } = newStore();
    store.putSession(sessionRecord());
    const before = contents(store);
    const during: unknown[] = [];
    const steps: (() => void)[] = [
      () => store.claim('message:C0000000002:1.1', clock.now()),
      () => store.putSession(sessionRecord({ phase: 'waiting_approval' })),
      () => store.putApproval(approvalRecord()),
      () => store.putPendingPost(pendingPost()),
      () => store.setValue('usage', '120'),
    ];

    store.batch(() => {
      for (const step of steps) {
        step();
        during.push(contents(store.reopened()));
      }
      assert.equal(store.reopened().claim('message:C0000000002:1.1', clock.now()), true);
    });

    assert.deepEqual(during, [before, before, before, before, before]);
    assert.notDeepEqual(contents(store), before);
    assert.deepEqual(
      contents(store.reopened()),
      contents(store),
      'once the batch has returned all of it is there',
    );
  });

  it('plays a crash after any number of writes: the new store holds those writes and none of the later ones', () => {
    const { clock, store } = newStore();
    const claimed = 'message:C0000000002:1700000001.000100';
    store.putSession(sessionRecord());
    store.batch(() => oneInput(store, clock.now()));
    store.removePendingPost('post-1');
    store.putApproval(approvalRecord({ state: 'approved', resolvedAt: CLOCK_EPOCH_MS + 9 }));
    assert.equal(store.writes.length, 4);

    const after = (writes: number): Record<string, unknown> => contents(store.reopened(writes));
    const nothing = { sessions: [], approvals: [], pendingPosts: [], counter: undefined };
    assert.deepEqual(after(0), nothing, 'what the store began with');
    assert.deepEqual(after(1), { ...nothing, sessions: [sessionRecord()] });
    assert.deepEqual(after(2), {
      sessions: [sessionRecord({ phase: 'waiting_approval' })],
      approvals: [approvalRecord()],
      pendingPosts: [pendingPost()],
      counter: '2023-11-14 120',
    });
    assert.deepEqual(after(3), { ...after(2), pendingPosts: [] });
    assert.deepEqual(after(4), contents(store));
    assert.deepEqual(contents(store.reopened()), contents(store), 'every write by default');
    assert.equal(store.reopened(1).claim(claimed, clock.now()), true, 'the claim came with the second write');
    assert.equal(store.reopened(2).claim(claimed, clock.now()), false);

    for (const writes of [-1, 5, 1.5, Number.NaN]) {
      assert.throws(() => store.reopened(writes), RangeError, String(writes));
    }
  });

  it('counts the writes of a reopened store from what it began with', () => {
    const { store } = newStore();
    store.putSession(sessionRecord());
    const restarted = store.reopened();
    restarted.setValue('usage', '120');
    restarted.removeSession('s-1');

    assert.deepEqual(contents(restarted.reopened(0)), contents(store));
    assert.equal(restarted.reopened(1).getValue('usage'), '120');
    assert.equal(restarted.reopened(1).getSession('s-1')?.id, 's-1');
    assert.deepEqual(restarted.reopened(2).listSessions(), []);
  });

  it('holds what was there before a batch that failed, whichever way it failed', () => {
    const { clock, store } = newStore();
    store.putSession(sessionRecord());
    const before = contents(store);
    store.failNext('batch');
    assert.throws(() => store.batch(() => oneInput(store, clock.now())));
    assert.deepEqual(contents(store.reopened()), before);

    store.failNext('putApproval');
    assert.throws(() => store.batch(() => oneInput(store, clock.now())));
    assert.deepEqual(contents(store.reopened()), before);
  });

  it('keeps the clock and the memory for claims, and no failure that was waiting', () => {
    const { clock, store } = newStore({ dedupeTtlMs: 1000 });
    store.claim('seen', clock.now());
    store.failNext('putSession');
    const restarted = store.reopened();

    restarted.putSession(sessionRecord());
    clock.advance(1000);
    assert.equal(restarted.claim('seen', clock.now()), false);
    clock.advance(1);
    assert.equal(
      restarted.claim('seen', clock.now()),
      true,
      'it forgets after the same time as the first store',
    );
    assert.throws(
      () => store.putSession(sessionRecord()),
      /putSession failed/,
      'the failure stayed with the first store',
    );
  });
});

// ============================================================================= FakeProcesses and FakeAwake

describe('FakeProcesses', SUITE, () => {
  it('records every killGroups call and answers that nothing survived', async () => {
    const processes: ProcessPort = new FakeProcesses();
    const fake = processes as FakeProcesses;
    assert.deepEqual(await processes.killGroups([2_000_000_001, 2_000_000_002], CLOCK_EPOCH_MS), []);
    assert.deepEqual(await processes.killGroups([], CLOCK_EPOCH_MS + 5), []);
    assert.deepEqual(fake.kills, [
      { groups: [2_000_000_001, 2_000_000_002], startedBefore: CLOCK_EPOCH_MS, survived: [] },
      { groups: [], startedBefore: CLOCK_EPOCH_MS + 5, survived: [] },
    ]);
    assert.deepEqual(fake.killed(), [2_000_000_001, 2_000_000_002]);

    await processes.killGroups([2_000_000_002, 2_000_000_002, 2_000_000_003], CLOCK_EPOCH_MS + 9);
    assert.deepEqual(
      fake.killed(),
      [2_000_000_001, 2_000_000_002, 2_000_000_003],
      'a group is named once, however often it was killed',
    );
    fake.assertClean();
  });

  it('answers with the groups among the ones it is handed that the test lets survive', async () => {
    const processes = new FakeProcesses();
    processes.survivors.add(2_000_000_002);
    processes.survivors.add(2_000_000_009);
    const groups = [2_000_000_001, 2_000_000_002, 2_000_000_003, 2_000_000_002];
    assert.deepEqual(await processes.killGroups(groups, CLOCK_EPOCH_MS), [2_000_000_002]);
    assert.deepEqual(processes.killed(), [2_000_000_001, 2_000_000_003]);

    processes.survivors.delete(2_000_000_002);
    assert.deepEqual(await processes.killGroups([2_000_000_002], CLOCK_EPOCH_MS), [], 'it went away at last');
    assert.deepEqual(processes.killed(), [2_000_000_001, 2_000_000_003, 2_000_000_002]);
    processes.assertClean();
  });

  it('plays a system whose processes cannot be read: every group comes back', async () => {
    const processes = new FakeProcesses();
    const groups = [2_000_000_001, 2_000_000_002];
    for (const group of groups) processes.survivors.add(group);
    assert.deepEqual(await processes.killGroups(groups, CLOCK_EPOCH_MS), groups);
    assert.deepEqual(processes.killed(), []);
  });

  it('keeps the list it recorded as it was when the call was made', async () => {
    const processes = new FakeProcesses();
    const groups = [2_000_000_001];
    const survived = await processes.killGroups(groups, CLOCK_EPOCH_MS);
    groups.push(2_000_000_002);
    survived.push(2_000_000_003);
    assert.deepEqual(only(processes.kills), {
      groups: [2_000_000_001],
      startedBefore: CLOCK_EPOCH_MS,
      survived: [],
    });
  });

  it('answers a boot id that stays the same until the test changes it', async () => {
    const processes = new FakeProcesses();
    const first = await processes.bootId();
    assert.equal(typeof first, 'string');
    assert.equal(await processes.bootId(), first);

    processes.bootIdAnswer = 'boot-2';
    assert.equal(await processes.bootId(), 'boot-2', 'the machine was restarted');
    processes.bootIdAnswer = undefined;
    assert.equal(await processes.bootId(), undefined, 'a system that does not tell');
    assert.equal(processes.bootIdCalls, 4);
  });

  it('never rejects, and records as a problem what the real port would not act on', async () => {
    const cases: [name: string, groups: unknown, startedBefore: unknown, problem: RegExp][] = [
      ['the group 0', [0], CLOCK_EPOCH_MS, /0 is not a process group/],
      ['the group 1', [2_000_000_001, 1], CLOCK_EPOCH_MS, /1 is not a process group/],
      ['a negative group', [-4242], CLOCK_EPOCH_MS, /-4242 is not a process group/],
      ['a group that is no whole number', [4242.5], CLOCK_EPOCH_MS, /4242\.5 is not a process group/],
      ['a time that is missing', [2_000_000_001], undefined, /startedBefore is undefined/],
      ['a time that is not a number', [2_000_000_001], Number.NaN, /startedBefore is NaN/],
      ['an infinite time', [2_000_000_001], Number.POSITIVE_INFINITY, /startedBefore is Infinity/],
      ['groups that are no list', undefined, CLOCK_EPOCH_MS, /groups is not a list/],
    ];
    for (const [name, groups, startedBefore, problem] of cases) {
      const processes = new FakeProcesses();
      const survived = await processes.killGroups(groups as number[], startedBefore as number);
      assert.deepEqual(survived, [], name);
      assert.equal(processes.kills.length, 1, `${name}: the call is on record`);
      assert.match(only(processes.problems), problem, name);
      assert.match(only(processes.problems), /^FakeProcesses killGroups #1: /, name);
      assert.throws(() => processes.assertClean(), /FakeProcesses recorded 1 problem/, name);
    }
  });
});

describe('FakeAwake', SUITE, () => {
  it('counts holds and releases and tells whether the machine is held awake now', () => {
    const awake: AwakePort = new FakeAwake();
    const fake = awake as FakeAwake;
    assert.deepEqual([fake.holds, fake.releases, fake.active, fake.awake], [0, 0, 0, false]);

    const release = awake.hold();
    assert.deepEqual([fake.holds, fake.releases, fake.active, fake.awake], [1, 0, 1, true]);
    release();
    assert.deepEqual([fake.holds, fake.releases, fake.active, fake.awake], [1, 1, 0, false]);
  });

  it('keeps the machine awake until the last of the holds that overlap is released', () => {
    const awake = new FakeAwake();
    const first = awake.hold();
    const second = awake.hold();
    first();
    assert.equal(awake.awake, true, 'the second hold is still in force');
    assert.equal(awake.active, 1);
    second();
    assert.equal(awake.awake, false);
    assert.deepEqual([awake.holds, awake.releases], [2, 2]);
  });

  it('counts a release once, however often it is called', () => {
    const awake = new FakeAwake();
    const first = awake.hold();
    const second = awake.hold();
    first();
    first();
    first();
    assert.deepEqual([awake.holds, awake.releases, awake.active], [2, 1, 1]);
    assert.equal(awake.awake, true, 'releasing one hold twice does not release the other');
    second();
    assert.equal(awake.awake, false);
  });

  it('holds again after everything was released', () => {
    const awake = new FakeAwake();
    awake.hold()();
    const again = awake.hold();
    assert.deepEqual([awake.holds, awake.releases, awake.awake], [2, 1, true]);
    again();
    assert.equal(awake.awake, false);
  });
});
