import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildChildEnv } from '../../src/adapters/env.ts';
import { outgoingProblem } from '../../src/core/cards.ts';
import {
  type AgentEvent,
  type Button,
  CARD_LIMITS,
  type Card,
  MARKDOWN_LIMIT,
  type Outgoing,
  type PermissionDecision,
  type PermissionRequest,
} from '../../src/core/types.ts';
import {
  type AgentSession,
  ChatError,
  type ChatErrorCode,
  type DriverHost,
  type SessionSpec,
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
import { CounterIds } from '../fakes/ids.ts';

// The fakes carry every scenario test of the core, so their own rules are pinned here: what they
// refuse, what they record, and in which order things happen.

/** No test here waits for real time; a test that hangs is a bug and fails fast. */
const SUITE = { timeout: 10_000 };

const CHANNEL = 'C0000000002';
const OTHER_CHANNEL = 'C0000000005';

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
  return { clock, chat: new FakeChat(clock) };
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

  it('answers a channel that is not a conversation id with gone, a user id included', async () => {
    const { chat } = newChat();
    for (const channel of ['', 'general', '1700000000.000100', 'U0000000001']) {
      await assertChatError(chat.post({ channel }, md('hello')), 'gone', /channel_not_found/);
    }
    assert.equal(chat.calls('post').length, 4, 'the attempts are still recorded');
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
  /** A card whose every part is as large as `CARD_LIMITS` lets it be. */
  const fullCard = card({
    header: long(CARD_LIMITS.headerLength),
    lines: Array.from({ length: CARD_LIMITS.lines }, () => long(CARD_LIMITS.lineLength)),
    code: long(CARD_LIMITS.codeLength),
    buttons: Array.from({ length: CARD_LIMITS.buttons }, (_, i) =>
      button({
        actionId: long(CARD_LIMITS.actionIdLength - 1) + i,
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
    ['a card that sits exactly on every limit', fullCard],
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
    await chat.update(ref, md('Approved'));
    assert.deepEqual(chat.content(ref), md('Approved'));
    assert.deepEqual(chat.buttons(ref), []);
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
      'gone',
      /channel_not_found/,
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
      { type: 'turn_end', outcome: 'completed' },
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

  it('gives every turn of the approval script its own request id', async () => {
    const driver = new FakeDriver();
    driver.script(oneApproval());
    const session = await driver.open(spec(), allowAll);
    consume(session);
    await session.send('first', 'm-1');
    await settle();
    await session.send('second', 'm-2');
    await settle();
    assert.deepEqual(
      driver.session('s-1').decisions.map((record) => [record.request.id, record.outcome]),
      [
        ['req-1', 'allowed'],
        ['req-1-2', 'allowed'],
      ],
    );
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
    assert.deepEqual(
      asked.map((ask) => ask.request.id),
      ['req-1', 'req-1-2'],
      'the bridge never answered the first request',
    );
  });

  it('fails a script that raises the same permission request id twice', async () => {
    const driver = new FakeDriver();
    driver.script(async (control) => {
      await control.nextSend();
      await control.decide(permissionRequest());
      await control.decide(permissionRequest());
    });
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    await session.send('write the notes', 'm-1');
    const finished = await seen.finished;
    assert.ok(finished instanceof Error);
    assert.match(finished.message, /permission request id req-1 twice/);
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
      { type: 'turn_end', outcome: 'interrupted' },
      { type: 'turn_start' },
      { type: 'text', text: 'working on: run the tests instead' },
    ]);
    await session.close();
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

    await session.close();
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

  it('processGroups reports the groups the script sets as the agent starts and ends commands', async () => {
    const driver = new FakeDriver({ processGroups: [2_000_000_001] });
    const command = gate();
    driver.script(
      eachSend(async (control) => {
        control.emit({ type: 'turn_start' });
        control.emit({ type: 'step', id: 't-1', phase: 'start', label: 'Bash: npm test' });
        control.processGroups = [2_000_000_001, 2_000_000_002];
        await command.opened;
        control.emit({ type: 'step', id: 't-1', phase: 'end', label: 'Bash: npm test', ok: true });
        control.processGroups = [2_000_000_001];
        endTurn(control);
      }),
    );
    const session = await driver.open(spec(), allowAll);
    consume(session);
    assert.deepEqual(session.processGroups(), [2_000_000_001], 'the agent process alone');
    await session.send('run the tests', 'm-1');
    await settle();
    assert.deepEqual(session.processGroups(), [2_000_000_001, 2_000_000_002], 'and its command');
    command.open();
    await settle();
    assert.deepEqual(session.processGroups(), [2_000_000_001]);
    assert.deepEqual(driver.session('s-1').processGroups, [2_000_000_001]);
    driver.assertClean();
  });

  it('processGroups hands out a list of its own each time', async () => {
    const driver = new FakeDriver({ processGroups: [2_000_000_001] });
    driver.script(plainAnswer('ok'));
    const session = await driver.open(spec(), allowAll);
    const groups = [2_000_000_001, 2_000_000_002];
    driver.session('s-1').processGroups = groups;
    groups.push(2_000_000_003);
    session.processGroups().push(2_000_000_004);
    assert.deepEqual(session.processGroups(), [2_000_000_001, 2_000_000_002]);
    assert.deepEqual(driver.processGroups, [2_000_000_001], 'sessions opened later start with the default');
  });

  it('refuses process groups that no driver reports', async () => {
    assert.throws(() => new FakeDriver({ processGroups: [1] }), RangeError);
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    const session = await driver.open(spec(), allowAll);
    const control = driver.session('s-1');
    control.processGroups = [2];
    for (const group of [0, 1, -7, 2.5, Number.NaN]) {
      assert.throws(
        () => {
          control.processGroups = [2_000_000_001, group];
        },
        RangeError,
        String(group),
      );
    }
    assert.deepEqual(session.processGroups(), [2], 'a refused list changes nothing');

    const changedLater = new FakeDriver();
    changedLater.script(plainAnswer('ok'));
    changedLater.processGroups = [1];
    await assert.rejects(changedLater.open(spec(), allowAll), RangeError);
    assert.deepEqual(changedLater.sessions, [], 'no session opens with groups no driver reports');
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
      const driver = new FakeDriver({ processGroups: [2_000_000_001], setModeResult: 'next_turn' });
      driver.script(plainAnswer('ok'));
      const session = await driver.open(spec(), allowAll);
      const seen = consume(session);
      const control = driver.session('s-1');
      await session.send('hello', 'm-1');
      await settle();
      assert.deepEqual(session.processGroups(), [2_000_000_001]);
      if (end === 'close') await session.close();
      else control.die('agent process exited with code 137');
      assert.equal(await seen.finished, 'ended');
      const callsUntilTheEnd = [...control.calls];

      await assert.rejects(session.send('late', 'm-2'), /send\(\) on a session that has ended/);
      await session.interrupt();
      assert.equal(await session.setMode('auto'), 'next_turn');
      await session.close();
      await session.close();
      assert.deepEqual(session.processGroups(), []);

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
    assert.deepEqual(session.processGroups(), []);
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
