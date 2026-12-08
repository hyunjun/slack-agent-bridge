import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { findMessage, findTarget, isDiscordId, nameMessage } from '../../src/adapters/discord-place.ts';
import type { Built, Due } from '../../src/adapters/discord-rest-shape.ts';
import { requests } from '../../src/adapters/discord-rest-shape.ts';
import { discordProfile } from '../../src/core/profile-discord.ts';
import type { MessageRef } from '../../src/core/types.ts';
import type { PostTarget } from '../../src/ports.ts';
import { FIRST_MADE_ID, IDS } from '../fakes/fake-discord.ts';

// Every id here is synthetic: the ids of the stand-in's server, and what it would make next.

/** The machine's channel. */
const MACHINE = IDS.channel;
const OTHER_CHANNEL = IDS.otherChannel;

/** The id the stand-in makes as its `n`th. */
const made = (n: number): string => String(FIRST_MADE_ID + BigInt(n));

const MESSAGE = made(1);
const THREAD = made(2);
const REPLY = made(3);

/** A value, and the words that name it when a row fails. */
type Held = readonly [what: string, value: unknown];

/** What can stand where an id belongs and is none. */
const NO_ID: Held[] = [
  ['undefined', undefined],
  ['null', null],
  ['an empty string', ''],
  ['a number', 7],
  ['the id as a number', Number(MESSAGE)],
  ['the id as a big number', BigInt(MESSAGE)],
  ['true', true],
  ['an object', {}],
  ['a list that holds the id', [MESSAGE]],
  ['a text object that holds the id', new String(MESSAGE)],
  ['sixteen digits', '1'.padEnd(16, '0')],
  ['twenty-one digits', '1'.padEnd(21, '0')],
  ['a zero in front', `0${'1'.padEnd(17, '0')}`],
  ['a sign in front', `+${MESSAGE}`],
  ['a minus in front', `-${MESSAGE}`],
  ['a space in front', ` ${MESSAGE}`],
  ['a space behind', `${MESSAGE} `],
  ['a line break behind', `${MESSAGE}\n`],
  ['a decimal point', `${MESSAGE.slice(0, 9)}.${MESSAGE.slice(9)}`],
  ['a letter', `${MESSAGE.slice(0, -1)}a`],
  ['hexadecimal digits', `0x${'1'.padEnd(17, '0')}`],
  ['an exponent', '1e17'],
  ['full-width digits', '１'.padEnd(18, '０')],
  ['a colon', `${THREAD}:`],
  ['two ids with a colon between them', `${THREAD}:${MESSAGE}`],
  ['a slash behind', `${MESSAGE}/`],
  ['two ids with a slash between them', `${THREAD}/${MESSAGE}`],
  ['a path that climbs', `../${MESSAGE}`],
  ['a dot behind', `${MESSAGE}.`],
  ['a question mark behind', `${MESSAGE}?`],
  ['a number sign behind', `${MESSAGE}#`],
  ['an encoded slash behind', `${MESSAGE}%2F`],
  ['a tab behind', `${MESSAGE}\t`],
  ['a carriage return behind', `${MESSAGE}\r`],
  ['a zero byte behind', `${MESSAGE}\u0000`],
  ['a line of its own in a longer text', `x\n${MESSAGE}\nx`],
  ['a comma between the digits', `${MESSAGE.slice(0, 9)},${MESSAGE.slice(9)}`],
  ['an underscore between the digits', `${MESSAGE.slice(0, 9)}_${MESSAGE.slice(9)}`],
  ['digits of another script', '١'.padEnd(18, '٠')],
  ['the mention of a channel', `<#${MESSAGE}>`],
];

/** An object whose every field throws when it is read. */
const hostile = (): never =>
  new Proxy(
    {},
    {
      get() {
        throw new Error('unreadable');
      },
    },
  ) as never;

describe('an id of Discord', () => {
  it('is a text of 17 to 20 digits that does not begin with a zero', () => {
    const ids = [
      ...Object.values(IDS),
      MESSAGE,
      '1'.padEnd(17, '0'),
      '9'.padEnd(17, '0'),
      '1'.padEnd(18, '0'),
      '1'.padEnd(19, '0'),
      '1'.padEnd(20, '0'),
      '9'.padEnd(20, '0'),
    ];
    assert.deepEqual(
      ids.filter((id) => !isDiscordId(id)),
      [],
    );
  });

  it('is nothing else', () => {
    assert.deepEqual(
      NO_ID.filter(([, value]) => isDiscordId(value)).map(([what]) => what),
      [],
    );
  });

  it('is what the chat profile of Discord takes for the id of a user: the two say the same of every value', () => {
    // The core takes nothing from an adapter, so its chat profile has a pattern of its own.
    const { isUserId } = discordProfile.mention;
    /** Every count of digits around the two ends, with every digit in front and a zero or a nine behind it. */
    const digits = Array.from({ length: 23 }, (_, length) => length).flatMap((length) =>
      [...'0123456789'].flatMap((first) =>
        length === 0 ? [''] : [`${first}${'0'.repeat(length - 1)}`, `${first}${'9'.repeat(length - 1)}`],
      ),
    );
    const values: unknown[] = [
      ...Object.values(IDS),
      MESSAGE,
      THREAD,
      REPLY,
      ...digits,
      ...NO_ID.map(([, value]) => value),
    ];
    const apart = values.filter((value) => isUserId(value as string) !== isDiscordId(value));
    assert.deepEqual(apart, []);
    // Both happen often enough for the comparison to say something.
    const ids = digits.filter((value) => isDiscordId(value));
    assert.equal(ids.length, 4 * 9 * 2, 'four counts of digits, nine digits in front, two digits behind');
    assert.ok(digits.length - ids.length > 300);
    assert.deepEqual(
      [`0${'1'.padEnd(16, '0')}`, `0${'1'.padEnd(19, '0')}`].map((zeroLed) => [
        zeroLed.length,
        isDiscordId(zeroLed),
        isUserId(zeroLed),
      ]),
      [
        [17, false, false],
        [20, false, false],
      ],
    );
  });
});

describe('the name of a message', () => {
  it('is its id below the machine channel when it stands at the top of that channel', () => {
    assert.deepEqual(nameMessage(MACHINE, { messageId: MESSAGE }), {
      ref: { channel: MACHINE, ts: MESSAGE },
    });
  });

  it('is the id of its thread, a colon and its own id when it stands in a thread below the machine channel', () => {
    assert.deepEqual(nameMessage(MACHINE, { messageId: REPLY, threadId: THREAD }), {
      ref: { channel: MACHINE, ts: `${THREAD}:${REPLY}` },
      threadTs: THREAD,
    });
  });

  it('names no thread for a message at the top, also when the thread is named as undefined', () => {
    const named = nameMessage(MACHINE, { messageId: MESSAGE, threadId: undefined });
    assert.deepEqual(named, { ref: { channel: MACHINE, ts: MESSAGE } });
    assert.equal(Object.hasOwn(named ?? {}, 'threadTs'), false);
  });

  it('names the first message of a thread that has the id of its thread', () => {
    // documented: topics/threads: a post of a forum is a thread and a first message of the same id.
    assert.deepEqual(nameMessage(MACHINE, { messageId: THREAD, threadId: THREAD }), {
      ref: { channel: MACHINE, ts: `${THREAD}:${THREAD}` },
      threadTs: THREAD,
    });
  });

  it('is none when the machine channel, the message or the thread is no id of Discord', () => {
    const named: string[] = [];
    for (const [what, value] of NO_ID) {
      const id = value as string;
      if (nameMessage(id, { messageId: MESSAGE }) !== undefined) named.push(`machine channel: ${what}`);
      if (nameMessage(MACHINE, { messageId: id }) !== undefined) named.push(`message: ${what}`);
      if (nameMessage(MACHINE, { messageId: id, threadId: THREAD }) !== undefined) {
        named.push(`message in a thread: ${what}`);
      }
      // A thread that is named as undefined is no thread: the message stands at the top.
      if (value === undefined) continue;
      if (nameMessage(MACHINE, { messageId: MESSAGE, threadId: id }) !== undefined) {
        named.push(`thread: ${what}`);
      }
    }
    assert.deepEqual(named, []);
  });

  it('is none for a thread that has the id of the machine channel itself', () => {
    // Such a message would have a second name beside the one it has at the top.
    assert.equal(nameMessage(MACHINE, { messageId: MESSAGE, threadId: MACHINE }), undefined);
  });

  it('is none, and nothing is thrown, for what cannot be read', () => {
    assert.equal(nameMessage(MACHINE, hostile()), undefined);
    assert.equal(nameMessage(MACHINE, null as never), undefined);
    assert.equal(nameMessage(MACHINE, undefined as never), undefined);
    assert.equal(nameMessage(MACHINE, MESSAGE as never), undefined);
    assert.equal(nameMessage(hostile(), { messageId: MESSAGE }), undefined);
  });
});

describe('the message a name stands for', () => {
  it('stands in the machine channel when the name is one id', () => {
    assert.deepEqual(findMessage(MACHINE, { channel: MACHINE, ts: MESSAGE }), {
      channelId: MACHINE,
      messageId: MESSAGE,
    });
  });

  it('stands in the thread when the name is two ids with a colon between them', () => {
    assert.deepEqual(findMessage(MACHINE, { channel: MACHINE, ts: `${THREAD}:${REPLY}` }), {
      channelId: THREAD,
      messageId: REPLY,
      threadId: THREAD,
    });
  });

  it('is none for a name below another channel than the machine channel', () => {
    assert.equal(findMessage(MACHINE, { channel: OTHER_CHANNEL, ts: MESSAGE }), undefined);
    assert.equal(findMessage(MACHINE, { channel: OTHER_CHANNEL, ts: `${THREAD}:${REPLY}` }), undefined);
    assert.equal(findMessage(MACHINE, { channel: THREAD, ts: REPLY }), undefined);
  });

  it('is none for a name with more than one colon, an empty half, or a half that is no id', () => {
    const names: Held[] = [
      ['two colons', `${THREAD}:${REPLY}:${MESSAGE}`],
      ['a colon at the end', `${THREAD}:${REPLY}:`],
      ['a colon in front', `:${THREAD}:${REPLY}`],
      ['two colons in a row', `${THREAD}::${REPLY}`],
      ['no thread before the colon', `:${REPLY}`],
      ['no message behind the colon', `${THREAD}:`],
      ['a colon alone', ':'],
      ['a space behind the colon', `${THREAD}: ${REPLY}`],
      ['a space before the colon', `${THREAD} :${REPLY}`],
      ['another sign between the ids', `${THREAD}/${REPLY}`],
      ['a full-width colon', `${THREAD}：${REPLY}`],
      ['a thread that is no id', `thread:${REPLY}`],
      ['a message that is no id', `${THREAD}:reply`],
      ['a thread with a zero in front', `0${THREAD}:${REPLY}`],
      ['a message of sixteen digits', `${THREAD}:${'1'.padEnd(16, '0')}`],
      ['a timestamp of Slack', '1700001000.000100'],
      ...NO_ID.filter(([, value]) => typeof value !== 'string' || !value.includes(':')),
    ];
    assert.deepEqual(
      names
        .filter(([, ts]) => findMessage(MACHINE, { channel: MACHINE, ts: ts as string }) !== undefined)
        .map(([what]) => what),
      [],
    );
  });

  it('is none for a channel that is no id, whatever the machine channel is', () => {
    const found: string[] = [];
    for (const [what, value] of NO_ID) {
      const id = value as string;
      if (findMessage(MACHINE, { channel: id, ts: MESSAGE }) !== undefined) found.push(`channel: ${what}`);
      if (findMessage(id, { channel: id, ts: MESSAGE }) !== undefined) found.push(`both: ${what}`);
      if (findMessage(id, { channel: MACHINE, ts: MESSAGE }) !== undefined) found.push(`machine: ${what}`);
    }
    assert.deepEqual(found, []);
  });

  it('is none for a thread that has the id of the machine channel itself', () => {
    assert.equal(findMessage(MACHINE, { channel: MACHINE, ts: `${MACHINE}:${REPLY}` }), undefined);
  });

  it('is none, and nothing is thrown, for what cannot be read', () => {
    const refs: unknown[] = [hostile(), null, undefined, MESSAGE, 7, [], [MACHINE, MESSAGE]];
    assert.deepEqual(
      refs.map((ref) => findMessage(MACHINE, ref as MessageRef)),
      refs.map(() => undefined),
    );
    assert.equal(findMessage(hostile(), { channel: MACHINE, ts: MESSAGE }), undefined);
  });
});

describe('where a post goes', () => {
  it('goes to the machine channel when it names no thread', () => {
    assert.deepEqual(findTarget(MACHINE, { channel: MACHINE }), { channelId: MACHINE });
    assert.deepEqual(findTarget(MACHINE, { channel: MACHINE, threadTs: undefined }), { channelId: MACHINE });
  });

  it('goes to the thread that has the id the post names: the thread the message with that id starts', () => {
    assert.deepEqual(findTarget(MACHINE, { channel: MACHINE, threadTs: MESSAGE }), {
      channelId: MESSAGE,
      threadId: MESSAGE,
    });
  });

  it('goes nowhere below another channel than the machine channel', () => {
    assert.equal(findTarget(MACHINE, { channel: OTHER_CHANNEL }), undefined);
    assert.equal(findTarget(MACHINE, { channel: OTHER_CHANNEL, threadTs: THREAD }), undefined);
    assert.equal(findTarget(MACHINE, { channel: THREAD }), undefined);
  });

  it('goes nowhere when the thread is no id of Discord, the name of a message in a thread included', () => {
    const went: string[] = [];
    for (const [what, value] of NO_ID) {
      // A post that names its thread as undefined names none.
      if (value === undefined) continue;
      if (findTarget(MACHINE, { channel: MACHINE, threadTs: value as string }) !== undefined) went.push(what);
    }
    assert.deepEqual(went, []);
  });

  it('goes nowhere when the channel or the machine channel is no id of Discord', () => {
    const went: string[] = [];
    for (const [what, value] of NO_ID) {
      const id = value as string;
      if (findTarget(MACHINE, { channel: id }) !== undefined) went.push(`channel: ${what}`);
      if (findTarget(id, { channel: id }) !== undefined) went.push(`both: ${what}`);
      if (findTarget(id, { channel: MACHINE, threadTs: THREAD }) !== undefined) went.push(`machine: ${what}`);
    }
    assert.deepEqual(went, []);
  });

  it('goes nowhere for a thread that has the id of the machine channel itself', () => {
    assert.equal(findTarget(MACHINE, { channel: MACHINE, threadTs: MACHINE }), undefined);
  });

  it('goes nowhere, and nothing is thrown, for what cannot be read', () => {
    const targets: unknown[] = [hostile(), null, undefined, MACHINE, 7, [], [MACHINE]];
    assert.deepEqual(
      targets.map((to) => findTarget(MACHINE, to as PostTarget)),
      targets.map(() => undefined),
    );
    assert.equal(findTarget(hostile(), { channel: MACHINE }), undefined);
  });
});

describe('names and places', () => {
  /** A handful of threads and messages, the machine channel's own neighbours among them. */
  const ids = [made(1), made(2), made(3), '1'.padEnd(17, '0'), '9'.padEnd(20, '0'), OTHER_CHANNEL];

  /** Every place the bridge acts on with these ids: at the top, and in each thread. */
  const places: { messageId: string; threadId?: string }[] = [
    ...ids.map((messageId) => ({ messageId })),
    ...ids.flatMap((threadId) => ids.map((messageId) => ({ messageId, threadId }))),
  ];

  it('give every place one name and every name one place', () => {
    const names = places.map((place) => nameMessage(MACHINE, place));
    assert.equal(names.includes(undefined), false);
    const written = names.map((named) => JSON.stringify(named?.ref));
    assert.equal(new Set(written).size, places.length, 'two places have one name');
  });

  it('lead from a place to its name and back to the place', () => {
    for (const place of places) {
      const named = nameMessage(MACHINE, place);
      assert.ok(named !== undefined);
      const found = findMessage(MACHINE, named.ref);
      assert.deepEqual(found, {
        channelId: place.threadId ?? MACHINE,
        messageId: place.messageId,
        ...(place.threadId === undefined ? {} : { threadId: place.threadId }),
      });
      // The thread a name is in is the thread the place is in.
      assert.equal(named.threadTs, place.threadId);
    }
  });

  it('lead from a name to its place and back to the name', () => {
    const refs: MessageRef[] = [
      { channel: MACHINE, ts: MESSAGE },
      { channel: MACHINE, ts: `${THREAD}:${REPLY}` },
      { channel: MACHINE, ts: `${THREAD}:${THREAD}` },
    ];
    for (const ref of refs) {
      const found = findMessage(MACHINE, ref);
      assert.ok(found !== undefined);
      assert.deepEqual(nameMessage(MACHINE, found)?.ref, ref);
    }
  });

  it('send a post into the thread of a message to the channel that message is found in', () => {
    // A reply the bot posts into the thread of a message stands where the next message of
    // that thread is found.
    const inThread = nameMessage(MACHINE, { messageId: REPLY, threadId: THREAD });
    assert.ok(inThread?.threadTs !== undefined);
    const target = findTarget(MACHINE, { channel: inThread.ref.channel, threadTs: inThread.threadTs });
    assert.equal(target?.channelId, findMessage(MACHINE, inThread.ref)?.channelId);
  });

  /** The method and the path of a request the REST client builds, or a word for one it does not build. */
  const addressOf = (built: Built<Due>): string =>
    built.ok ? `${built.request.method} ${built.request.path}` : 'no request';

  it('lead every place the core hands back to the address Discord documents for it', () => {
    // documented: resources/message (Create Message, Edit Message, Create Reaction): each is
    // addressed below /channels/{channel.id}; topics/threads: a thread is such a channel;
    // resources/channel (Start Thread from Message): /channels/{channel.id}/messages/{message.id}/threads.
    const eyes = String.fromCodePoint(0x1f440);
    const edit = (ref: MessageRef): string => {
      const found = findMessage(MACHINE, ref);
      assert.ok(found !== undefined);
      return addressOf(requests.editMessage(found.channelId, found.messageId, { content: 'x' }));
    };
    const react = (ref: MessageRef): string => {
      const found = findMessage(MACHINE, ref);
      assert.ok(found !== undefined);
      return addressOf(requests.addReaction(found.channelId, found.messageId, eyes));
    };
    const post = (to: PostTarget): string => {
      const target = findTarget(MACHINE, to);
      assert.ok(target !== undefined);
      return addressOf(requests.createMessage(target.channelId, { content: 'x' }));
    };

    // The message of the owner the core was given: at the top, and in a thread.
    const atTop = nameMessage(MACHINE, { messageId: MESSAGE });
    const inThread = nameMessage(MACHINE, { messageId: REPLY, threadId: THREAD });
    assert.ok(atTop !== undefined && inThread !== undefined);
    assert.equal(react(atTop.ref), `PUT /channels/${MACHINE}/messages/${MESSAGE}/reactions/%F0%9F%91%80/@me`);
    assert.equal(react(inThread.ref), `PUT /channels/${THREAD}/messages/${REPLY}/reactions/%F0%9F%91%80/@me`);
    assert.equal(edit(atTop.ref), `PATCH /channels/${MACHINE}/messages/${MESSAGE}`);
    assert.equal(edit(inThread.ref), `PATCH /channels/${THREAD}/messages/${REPLY}`);

    // The top of the machine channel, the thread a message at the top starts, and the thread a message stands in.
    assert.equal(post({ channel: MACHINE }), `POST /channels/${MACHINE}/messages`);
    assert.equal(
      post({ channel: atTop.ref.channel, threadTs: atTop.ref.ts }),
      `POST /channels/${MESSAGE}/messages`,
    );
    assert.equal(
      post({ channel: inThread.ref.channel, threadTs: inThread.threadTs ?? '' }),
      `POST /channels/${THREAD}/messages`,
    );
    // The thread of a message at the top is started from that message of the machine channel.
    const starts = findTarget(MACHINE, { channel: atTop.ref.channel, threadTs: atTop.ref.ts });
    assert.equal(
      addressOf(requests.startThread(MACHINE, starts?.threadId ?? '', { name: 'task' })),
      `POST /channels/${MACHINE}/messages/${MESSAGE}/threads`,
    );

    // The message the adapter posted, as it names it for the core: at the top, and in each of the two threads.
    const posted = made(4);
    for (const threadId of [undefined, MESSAGE, THREAD]) {
      const named = nameMessage(MACHINE, { messageId: posted, threadId });
      assert.ok(named !== undefined);
      assert.equal(edit(named.ref), `PATCH /channels/${threadId ?? MACHINE}/messages/${posted}`);
    }
  });

  it('lead nowhere but to the machine channel or to the thread a name itself holds, whatever the name', () => {
    // A small deterministic generator (mulberry32), so a failure can be reproduced from its seed.
    let state = 20_261_212;
    const next = (): number => {
      state = (state + 0x6d2b79f5) >>> 0;
      let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
      mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
      return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
    };
    const pieces = [
      ...[
        MACHINE,
        MACHINE,
        OTHER_CHANNEL,
        MESSAGE,
        THREAD,
        REPLY,
        made(5),
        '1'.padEnd(17, '0'),
        '9'.padEnd(20, '0'),
      ],
      ...[
        ':',
        ':',
        ':',
        '/',
        '.',
        '..',
        ' ',
        '-',
        '+',
        '0',
        '1',
        '',
        '',
        '%3A',
        '\n',
        '#',
        '?',
        '@',
        '<#',
        '>',
      ],
    ];
    const text = (most: number): string => {
      let made = '';
      for (let left = Math.floor(next() * (most + 1)); left > 0; left -= 1) {
        made += pieces[Math.floor(next() * pieces.length)] ?? '';
      }
      return made;
    };
    const ID = /^[1-9][0-9]{16,19}$/;
    let found = 0;
    let went = 0;
    for (let round = 0; round < 30_000; round += 1) {
      const channel = next() < 0.8 ? MACHINE : text(2);
      const name = text(4);
      const where = JSON.stringify([channel, name]);

      const message = findMessage(MACHINE, { channel, ts: name });
      if (message !== undefined) {
        found += 1;
        assert.equal(channel, MACHINE, where);
        const { channelId, messageId, threadId } = message;
        // The name is made of the ids that were found, and of nothing else.
        assert.equal(name, threadId === undefined ? messageId : `${threadId}:${messageId}`, where);
        assert.equal(channelId, threadId ?? MACHINE, where);
        assert.match(messageId, ID, where);
        assert.match(channelId, ID, where);
        assert.notEqual(threadId, MACHINE, where);
      }

      const target = findTarget(MACHINE, name === '' ? { channel } : { channel, threadTs: name });
      if (target !== undefined) {
        went += 1;
        assert.equal(channel, MACHINE, where);
        assert.deepEqual(
          target,
          name === '' ? { channelId: MACHINE } : { channelId: name, threadId: name },
          where,
        );
        assert.match(target.channelId, ID, where);
        assert.equal(target.threadId === MACHINE, false, where);
      }
    }
    // Both happen often enough for the run to say something.
    assert.ok(found > 1_000, `only ${found} names were found`);
    assert.ok(went > 1_000, `only ${went} posts went somewhere`);
  });

  it('send a post into the thread a message at the top starts to the channel with the id of that message', () => {
    // documented: resources/channel (Start Thread from Message): the thread has the id of the message.
    const atTop = nameMessage(MACHINE, { messageId: MESSAGE });
    assert.ok(atTop !== undefined);
    assert.deepEqual(findTarget(MACHINE, { channel: atTop.ref.channel, threadTs: atTop.ref.ts }), {
      channelId: MESSAGE,
      threadId: MESSAGE,
    });
  });
});
