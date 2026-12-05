import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildChildEnv } from '../../src/adapters/env.ts';
import {
  type AgentEvent,
  type Button,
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
import { CHAT_LIMITS, type ChatMessage, FakeChat } from '../fakes/fake-chat.ts';
import {
  answerTurn,
  FakeDriver,
  oneApproval,
  permissionRequest,
  plainAnswer,
  replay,
  runsUntilInterrupted,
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

function textOf(message: ChatMessage): string {
  return message.content.kind === 'markdown' ? message.content.text : message.content.card.fallback;
}

/** Assert that a chat call rejects with a `ChatError` of `code` whose message matches. */
async function assertChatError(
  call: Promise<unknown>,
  code: ChatErrorCode,
  pattern: RegExp,
): Promise<ChatError> {
  let caught: unknown;
  await assert.rejects(call, (error) => {
    caught = error;
    return true;
  });
  assert.ok(caught instanceof ChatError, `expected a ChatError, got ${String(caught)}`);
  assert.equal(caught.code, code);
  assert.match(caught.message, pattern);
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

  it('rejects a reply to a message that does not exist', async () => {
    const { chat } = newChat();
    await assertChatError(
      chat.post({ channel: CHANNEL, threadTs: '1700000000.000900' }, md('lost')),
      'unavailable',
      /thread_not_found/,
    );
    assert.deepEqual(chat.topLevel(CHANNEL), []);
  });

  it('rejects a reply whose root is in another channel', async () => {
    const { chat } = newChat();
    const root = chat.userMessage({ channel: OTHER_CHANNEL });
    await assertChatError(
      chat.post({ channel: CHANNEL, threadTs: root.ts }, md('wrong channel')),
      'unavailable',
      /thread_not_found/,
    );
  });

  it('rejects a reply to a reply', async () => {
    const { chat } = newChat();
    const root = chat.userMessage({ channel: CHANNEL });
    const reply = await chat.post({ channel: CHANNEL, threadTs: root.ts }, md('first reply'));
    await assertChatError(
      chat.post({ channel: CHANNEL, threadTs: reply.ts }, md('nested')),
      'unavailable',
      /not a thread root/,
    );
  });

  it('rejects a channel that is not a conversation id, a user id included', async () => {
    const { chat } = newChat();
    for (const channel of ['', 'general', '1700000000.000100', 'U0000000001']) {
      await assertChatError(chat.post({ channel }, md('hello')), 'unavailable', /channel_not_found/);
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
  it('accepts Markdown of exactly the limit', async () => {
    const { chat } = newChat();
    const ref = await chat.post({ channel: CHANNEL }, md('x'.repeat(MARKDOWN_LIMIT)));
    assert.equal(textOf(chat.message(ref)).length, MARKDOWN_LIMIT);
  });

  it('rejects Markdown one character over the limit', async () => {
    const { chat } = newChat();
    await assertChatError(
      chat.post({ channel: CHANNEL }, md('x'.repeat(MARKDOWN_LIMIT + 1))),
      'rejected',
      /msg_too_long.*12001/,
    );
    assert.deepEqual(chat.topLevel(CHANNEL), []);
  });

  it('rejects empty Markdown', async () => {
    const { chat } = newChat();
    for (const text of ['', '  \n ']) {
      await assertChatError(chat.post({ channel: CHANNEL }, md(text)), 'rejected', /no_text/);
    }
  });

  const long = (length: number): string => 'x'.repeat(length);
  const confirm = {
    title: 'Switch to auto?',
    text: 'Edits will not ask.',
    confirm: 'Switch',
    deny: 'Cancel',
  };
  const badCards: [name: string, content: Outgoing, pattern: RegExp][] = [
    ['without a fallback', card({ fallback: '' }), /fallback is empty/],
    ['with a blank fallback', card({ fallback: '   ' }), /fallback is empty/],
    ['with 41 lines', card({ lines: Array.from({ length: 41 }, (_, i) => `line ${i}`) }), /41 lines/],
    ['with a line over 3000 characters', card({ lines: ['ok', long(3001)] }), /line 2 has 3001/],
    ['with code over 12000 characters', card({ code: long(12_001) }), /code has 12001/],
    ['with a header over 3000 characters', card({ header: long(3001) }), /header has 3001/],
    [
      'with six buttons',
      card({ buttons: Array.from({ length: 6 }, (_, i) => button({ actionId: `a${i}` })) }),
      /6 buttons/,
    ],
    [
      'with a button value over 2000 characters',
      card({ buttons: [button({ value: long(2001) })] }),
      /value has 2001/,
    ],
    ['with a button without a label', card({ buttons: [button({ label: '' })] }), /label is empty/],
    ['with a button without an actionId', card({ buttons: [button({ actionId: '' })] }), /actionId is empty/],
    [
      'with two buttons sharing an actionId',
      card({ buttons: [button({ value: 'ask' }), button({ value: 'auto' })] }),
      /repeats actionId approve/,
    ],
    [
      'with a confirm title over 100 characters',
      card({ buttons: [button({ confirm: { ...confirm, title: long(101) } })] }),
      /confirm title has 101/,
    ],
    [
      'with a confirm text over 300 characters',
      card({ buttons: [button({ confirm: { ...confirm, text: long(301) } })] }),
      /confirm text has 301/,
    ],
    [
      'with a confirm button over 30 characters',
      card({ buttons: [button({ confirm: { ...confirm, deny: long(31) } })] }),
      /deny button has 31/,
    ],
  ];
  for (const [name, content, pattern] of badCards) {
    it(`rejects a card ${name}`, async () => {
      const { chat } = newChat();
      await assertChatError(chat.post({ channel: CHANNEL }, content), 'rejected', pattern);
      assert.deepEqual(chat.topLevel(CHANNEL), [], 'a rejected message is not stored');
    });
  }

  it('accepts a card that sits exactly on every limit', async () => {
    const { chat } = newChat();
    const full = card({
      header: long(CHAT_LIMITS.lineChars),
      lines: Array.from({ length: CHAT_LIMITS.cardLines }, () => long(CHAT_LIMITS.lineChars)),
      code: long(CHAT_LIMITS.codeChars),
      buttons: Array.from({ length: CHAT_LIMITS.buttons }, (_, i) =>
        button({
          actionId: long(CHAT_LIMITS.actionIdChars - 1) + i,
          value: long(CHAT_LIMITS.buttonValueChars),
          confirm: {
            title: long(CHAT_LIMITS.confirmTitleChars),
            text: long(CHAT_LIMITS.confirmTextChars),
            confirm: long(CHAT_LIMITS.confirmButtonChars),
            deny: long(CHAT_LIMITS.confirmButtonChars),
          },
        }),
      ),
    });
    const ref = await chat.post({ channel: CHANNEL }, full);
    assert.deepEqual(chat.content(ref), full);
  });

  it('accepts an empty header, line or code, which the adapter leaves out', async () => {
    const { chat } = newChat();
    const sparse = card({ header: '', lines: ['first', '', 'third'], code: '' });
    const ref = await chat.post({ channel: CHANNEL }, sparse);
    assert.deepEqual(chat.content(ref), sparse);
  });

  it('accepts a button label of any length, which the adapter shortens', async () => {
    const { chat } = newChat();
    const ref = await chat.post({ channel: CHANNEL }, card({ buttons: [button({ label: long(200) })] }));
    assert.equal(only(chat.buttons(ref)).label.length, 200);
  });

  it('accepts a card with a fallback and nothing else', async () => {
    const { chat } = newChat();
    const ref = await chat.post({ channel: CHANNEL }, card({ lines: [] }));
    assert.deepEqual(chat.buttons(ref), []);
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

  it('rejects an update of a message that does not exist', async () => {
    const { chat } = newChat();
    await assertChatError(
      chat.update({ channel: CHANNEL, ts: '1700000000.000900' }, md('lost')),
      'unavailable',
      /message_not_found/,
    );
  });

  it('rejects an update of a message a person wrote', async () => {
    const { chat } = newChat();
    const root = chat.userMessage({ channel: CHANNEL }, 'mine');
    await assertChatError(chat.update(root, md('rewritten')), 'unavailable', /cant_update_message/);
    assert.deepEqual(chat.content(root), md('mine'));
  });

  it('rejects an update that breaks a limit and keeps the old content', async () => {
    const { chat } = newChat();
    const ref = await chat.post({ channel: CHANNEL }, md('short'));
    await assertChatError(chat.update(ref, md('x'.repeat(MARKDOWN_LIMIT + 1))), 'rejected', /msg_too_long/);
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

  it('rejects a reaction to a message that does not exist', async () => {
    const { chat } = newChat();
    await assertChatError(
      chat.react({ channel: CHANNEL, ts: '1700000000.000900' }, 'eyes'),
      'unavailable',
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

  it('rejects an upload into a thread that does not exist', async () => {
    const { chat } = newChat();
    await assertChatError(
      chat.upload({ channel: CHANNEL, threadTs: '1700000000.000900' }, { name: 'a.md', content: 'x' }),
      'unavailable',
      /thread_not_found/,
    );
    assert.deepEqual(chat.uploads(), []);
  });

  it('rejects a file without a name or without content', async () => {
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
        [3, 'update', 1500, 'unavailable'],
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
    chat.failNext('post', new ChatError('unavailable', 'second'));
    await assertChatError(chat.post({ channel: CHANNEL }, md('a')), 'rate_limited', /first/);
    await assertChatError(chat.post({ channel: CHANNEL }, md('a')), 'unavailable', /second/);
    await chat.post({ channel: CHANNEL }, md('a'));
  });

  it('failNext wins over a message the service would refuse anyway', async () => {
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

  it('refuses failure setup that makes no sense', () => {
    const { chat } = newChat();
    assert.throws(() => chat.failNext('post', new Error('plain') as ChatError), TypeError);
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

const USAGE: AgentEvent = { type: 'usage', inputTokens: 100, outputTokens: 20 };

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
    assert.deepEqual(seen.events[0], {
      type: 'session',
      agentSessionId: 'claude-session-1',
      model: 'test-model',
    });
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

describe('FakeDriver scripts', SUITE, () => {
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
      { type: 'session', agentSessionId: 'claude-session-1', model: 'test-model' },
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

  it('records each send with its text and id', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    const session = await driver.open(spec(), allowAll);
    await session.send('first', 'm-1');
    await session.send('second', 'm-2');
    assert.deepEqual(driver.session('s-1').calls, [
      { method: 'send', text: 'first', id: 'm-1' },
      { method: 'send', text: 'second', id: 'm-2' },
    ]);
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

  it('rejects a message without text', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    const session = await driver.open(spec(), allowAll);
    await assert.rejects(session.send('  ', 'm-1'), /empty text/);
    assert.deepEqual(driver.session('s-1').calls, []);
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

  it('interrupt reaches a request that still waits for the bridge to read its events', async () => {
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
    driver.assertClean();
  });

  it('interrupt aborts the signal of a pending decision and the turn ends as interrupted', async () => {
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

    await session.interrupt();
    assert.equal(ask.signal.aborted, true, 'the signal fires as part of the interrupt call');
    await settle();
    assert.deepEqual(seen.events.slice(3), [
      { type: 'step', id: 'req-1', phase: 'end', label: 'Write notes.txt', ok: false },
      { type: 'turn_end', outcome: 'interrupted' },
    ]);
    assert.deepEqual(written, []);
    const record = only(driver.session('s-1').decisions);
    assert.equal(record.outcome, 'interrupted');
    assert.equal(record.signal.aborted, true);
    driver.assertClean();
  });

  it('interrupt aborts every pending decision of the turn', async () => {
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

  it('accepts a rejection from the bridge once the decision was interrupted', async () => {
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
    driver.assertClean();
  });

  it('fails the script loudly when the bridge rejects a decision that was not interrupted', async () => {
    const driver = new FakeDriver();
    driver.script(oneApproval());
    const host: DriverHost = {
      decide: async () => {
        throw new Error('approval store is gone');
      },
    };
    const session = await driver.open(spec(), host);
    const seen = consume(session);
    await session.send('write the notes', 'm-1');
    const finished = await seen.finished;
    assert.ok(finished instanceof Error, 'reading the events rejects');
    assert.match(finished.message, /host\.decide rejected for request req-1: approval store is gone/);
    assert.equal(only(driver.session('s-1').decisions).outcome, 'failed');
    assert.throws(() => driver.assertClean(), /script failed: host\.decide rejected/);
  });

  it('fails the script loudly when the bridge answers with something that is not a decision', async () => {
    const driver = new FakeDriver();
    driver.script(oneApproval());
    const host = { decide: async () => ({ allow: 'yes' }) } as unknown as DriverHost;
    const session = await driver.open(spec(), host);
    const seen = consume(session);
    await session.send('write the notes', 'm-1');
    const finished = await seen.finished;
    assert.ok(finished instanceof Error);
    assert.match(finished.message, /not a decision/);
  });

  it('does not ask the bridge when the turn was interrupted before the request', async () => {
    const driver = new FakeDriver();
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
    const seen = consume(session);
    await session.send('write the notes', 'm-1');
    await session.interrupt();
    await settle();

    assert.equal(asked.length, 0);
    assert.deepEqual(seen.events[1], { type: 'text', text: 'decision: "interrupted"' });
    const record = only(driver.session('s-1').decisions);
    assert.equal(record.asked, false);
    assert.equal(record.outcome, 'interrupted');
    assert.equal(record.signal.aborted, true);
    assert.equal(driver.session('s-1').turnInterrupted, false, 'turn_end clears the interrupt');
    driver.assertClean();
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
    assert.deepEqual(types(seen.events).slice(3), ['step end', 'turn_end']);
    assert.deepEqual(seen.events.at(-1), { type: 'turn_end', outcome: 'interrupted' });

    await session.send('run it again', 'm-2');
    await settle();
    assert.deepEqual(types(seen.events).slice(5), ['turn_start', 'step start']);
    assert.equal(driver.session('s-1').closed, false);
    driver.assertClean();
  });

  it('interrupt drops messages that were queued behind the running turn', async () => {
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

  it('an interrupt while nothing runs does not stop the turn that starts later', async () => {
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

  it('processGroups reports the configured list, also after close', async () => {
    const driver = new FakeDriver({ processGroups: [2_000_000_001] });
    driver.script(plainAnswer('ok'));
    const session = await driver.open(spec(), allowAll);
    assert.deepEqual(session.processGroups(), [2_000_000_001]);
    driver.session('s-1').processGroups = [2_000_000_001, 2_000_000_002];
    assert.deepEqual(session.processGroups(), [2_000_000_001, 2_000_000_002]);
    await session.close();
    assert.deepEqual(session.processGroups(), [2_000_000_001, 2_000_000_002]);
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

describe('FakeDriver session end', SUITE, () => {
  it('ends the event stream after close', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    await session.close();
    assert.equal(await seen.finished, 'ended');
    assert.deepEqual(seen.events, []);
    assert.equal(driver.session('s-1').closed, true);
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

  it('rejects every call but close on a closed session and records the misuse', async () => {
    const driver = new FakeDriver();
    driver.script(plainAnswer('ok'));
    const session = await driver.open(spec(), allowAll);
    await session.close();
    await assert.rejects(session.send('late', 'm-1'), /send\(\) after close\(\)/);
    await assert.rejects(session.interrupt(), /interrupt\(\) after close\(\)/);
    await assert.rejects(session.setMode('auto'), /setMode\(\) after close\(\)/);
    assert.equal(driver.problems.length, 3);
    await session.close();
    assert.deepEqual(driver.session('s-1').calls, [{ method: 'close' }, { method: 'close' }]);
    assert.equal(driver.problems.length, 3, 'closing twice is harmless');
  });

  it('close unwinds a script that waits for a decision, without aborting the signal', async () => {
    const driver = new FakeDriver();
    driver.script(oneApproval());
    const { host, asked } = manualHost();
    const session = await driver.open(spec(), host);
    const seen = consume(session);
    await session.send('write the notes', 'm-1');
    await settle();
    await session.close();
    await driver.session('s-1').done;

    assert.equal(await seen.finished, 'ended');
    assert.equal(only(driver.session('s-1').decisions).outcome, 'abandoned');
    assert.equal(only(asked).signal.aborted, false, 'only an interrupt fires the signal');
    assert.equal(driver.session('s-1').scriptError, undefined);
    driver.assertClean();
  });

  it('a late approval after close or death does not run the tool', async () => {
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

      only(asked).answer({ allow: true });
      await settle();
      assert.deepEqual(written, [], end);
      assert.equal(await seen.finished, 'ended', end);
      const record = only(driver.session('s-1').decisions);
      assert.equal(record.outcome, 'abandoned', end);
      assert.equal(record.signal.aborted, false, `${end} does not fire the signal`);
      assert.deepEqual(record.decision, { allow: true }, 'the late answer is kept for inspection');
      driver.assertClean();
    }
  });

  it('quietly unwinds a script that keeps going after close', async () => {
    const driver = new FakeDriver();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reachedEnd = false;
    driver.script(async (control) => {
      await control.nextSend();
      await gate;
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
    driver.assertClean();
  });

  it('rejects a send to a dead process without calling it misuse, and still allows close', async () => {
    const driver = new FakeDriver();
    driver.script(runsUntilInterrupted());
    const session = await driver.open(spec(), allowAll);
    const seen = consume(session);
    await session.send('run the build', 'm-1');
    await settle();
    driver.session('s-1').die('killed', false);

    assert.equal(await seen.finished, 'ended');
    assert.deepEqual(seen.events.at(-1), { type: 'fatal', message: 'killed', resumable: false });
    await assert.rejects(session.send('are you there', 'm-2'), /after the agent process died/);
    await session.close();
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
