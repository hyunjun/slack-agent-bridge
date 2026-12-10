import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import type { Memory, MemoryLimits } from '../../src/adapters/discord-known.ts';
import {
  createMemory,
  MEMORY_LIMITS,
  OTHER_BOT_ROLES,
  THREAD_NAME_LENGTH,
  threadNameOf,
  UNNAMED_THREAD,
} from '../../src/adapters/discord-known.ts';
import { isDiscordId } from '../../src/adapters/discord-place.ts';
import type { ChannelStanding } from '../../src/adapters/discord-text.ts';
import type { MessageRef } from '../../src/core/types.ts';
import { FIRST_MADE_ID, IDS } from '../fakes/fake-discord.ts';

// Every id here is synthetic: the ids of the stand-in's server, and what it would make next.

const MACHINE = IDS.channel;

/** The id the stand-in makes as its `n`th. */
const made = (n: number): string => String(FIRST_MADE_ID + BigInt(n));

/** The name of the message `n` at the top of the machine channel. */
const top = (n: number): MessageRef => ({ channel: MACHINE, ts: made(n) });

/** What can stand where an id belongs and is none. */
const NO_ID: [what: string, value: unknown][] = [
  ['undefined', undefined],
  ['null', null],
  ['an empty string', ''],
  ['a number', 7],
  ['an object', {}],
  ['a list that holds an id', [made(1)]],
  ['sixteen digits', '1'.padEnd(16, '0')],
  ['twenty-one digits', '1'.padEnd(21, '0')],
  ['a zero in front', `0${'1'.padEnd(17, '0')}`],
  ['an id behind a space', ` ${made(1)}`],
  ['two ids with a colon between them', `${made(1)}:${made(2)}`],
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

/** What a memory says of the channels `1` to `count`, in their order. */
function standings(memory: Memory, count: number): (ChannelStanding | undefined)[] {
  return Array.from({ length: count }, (_, index) => memory.standingOf(made(index + 1)));
}

const SMALL: MemoryLimits = { threads: 3, elsewhere: 2, authors: 3, firstLines: 2 };

describe('the memory of the Discord adapter: what a channel is', () => {
  it('knows nothing of a channel until it is told', () => {
    const memory = createMemory();

    assert.equal(memory.standingOf(made(1)), undefined);
    assert.equal(memory.standingOf(MACHINE), undefined);
    assert.deepEqual(memory.held(), { threads: 0, elsewhere: 0, authors: 0, firstLines: 0 });
  });

  it('holds what it was told of a channel: a thread below the machine channel, or elsewhere', () => {
    const memory = createMemory();

    memory.learn(made(1), 'thread');
    memory.learn(made(2), 'elsewhere');

    assert.deepEqual(standings(memory, 3), ['thread', 'elsewhere', undefined]);
    assert.deepEqual(memory.held(), { threads: 1, elsewhere: 1, authors: 0, firstLines: 0 });
  });

  it('holds one standing for a channel: what it is told last', () => {
    const memory = createMemory();

    memory.learn(made(1), 'thread');
    memory.learn(made(1), 'elsewhere');
    memory.learn(made(2), 'elsewhere');
    memory.learn(made(2), 'thread');
    memory.learn(made(2), 'thread');

    assert.deepEqual(standings(memory, 2), ['elsewhere', 'thread']);
    assert.deepEqual(memory.held(), { threads: 1, elsewhere: 1, authors: 0, firstLines: 0 });
  });

  it('forgets a channel that is gone, whatever it was', () => {
    const memory = createMemory();
    memory.learn(made(1), 'thread');
    memory.learn(made(2), 'elsewhere');
    memory.learn(made(3), 'thread');

    memory.forget(made(1));
    memory.forget(made(2));
    memory.forget(made(9));

    assert.deepEqual(standings(memory, 3), [undefined, undefined, 'thread']);
  });

  it('learns nothing of what is no id of Discord, and nothing from what is no standing', () => {
    const memory = createMemory();

    for (const [, value] of NO_ID) memory.learn(value as string, 'thread');
    for (const standing of [undefined, null, '', 'Thread', 'threads', 'parent', 7, true, {}]) {
      memory.learn(made(1), standing as ChannelStanding);
    }

    assert.deepEqual(memory.held(), { threads: 0, elsewhere: 0, authors: 0, firstLines: 0 });
    assert.deepEqual(
      NO_ID.filter(([, value]) => memory.standingOf(value as string) !== undefined).map(([what]) => what),
      [],
    );
    assert.equal(memory.standingOf(made(1)), undefined);
  });

  it('holds as many threads as its limit says, and forgets the one it learned the longest ago', () => {
    const memory = createMemory(SMALL);

    for (const n of [1, 2, 3]) memory.learn(made(n), 'thread');
    const full = standings(memory, 4);
    memory.learn(made(4), 'thread');

    assert.deepEqual(full, ['thread', 'thread', 'thread', undefined]);
    assert.deepEqual(standings(memory, 4), [undefined, 'thread', 'thread', 'thread']);
    assert.equal(memory.held().threads, 3);
  });

  it('counts a thread it is told of again as learned now', () => {
    const memory = createMemory(SMALL);
    for (const n of [1, 2, 3]) memory.learn(made(n), 'thread');

    memory.learn(made(1), 'thread');
    memory.learn(made(4), 'thread');
    memory.learn(made(5), 'thread');

    // The second and the third went, in that order; the first was told again and stays.
    assert.deepEqual(standings(memory, 5), ['thread', undefined, undefined, 'thread', 'thread']);
  });

  it('counts the channels elsewhere apart: neither kind pushes out one of the other', () => {
    const memory = createMemory(SMALL);
    for (const n of [1, 2, 3]) memory.learn(made(n), 'thread');

    for (const n of [4, 5, 6, 7]) memory.learn(made(n), 'elsewhere');

    assert.deepEqual(standings(memory, 7), [
      'thread',
      'thread',
      'thread',
      undefined,
      undefined,
      'elsewhere',
      'elsewhere',
    ]);
    assert.deepEqual(memory.held(), { threads: 3, elsewhere: 2, authors: 0, firstLines: 0 });
  });

  it('gives the place of a channel free when it is told that the channel is of the other kind', () => {
    const memory = createMemory(SMALL);
    for (const n of [1, 2, 3]) memory.learn(made(n), 'thread');

    memory.learn(made(1), 'elsewhere');
    memory.learn(made(4), 'thread');

    assert.deepEqual(standings(memory, 4), ['elsewhere', 'thread', 'thread', 'thread']);
  });

  it('holds two thousand threads and two thousand channels elsewhere unless told otherwise', () => {
    const memory = createMemory();
    const { threads, elsewhere } = MEMORY_LIMITS;

    for (let n = 1; n <= threads + 1; n += 1) memory.learn(made(n), 'thread');
    for (let n = 1; n <= elsewhere + 1; n += 1) memory.learn(made(10_000 + n), 'elsewhere');

    assert.deepEqual([threads, elsewhere], [2000, 2000]);
    assert.deepEqual(memory.held(), { threads, elsewhere, authors: 0, firstLines: 0 });
    assert.deepEqual(
      [memory.standingOf(made(1)), memory.standingOf(made(2)), memory.standingOf(made(threads + 1))],
      [undefined, 'thread', 'thread'],
    );
    assert.deepEqual(
      [memory.standingOf(made(10_001)), memory.standingOf(made(10_002))],
      [undefined, 'elsewhere'],
    );
  });
});

describe('the memory of the Discord adapter: who wrote a message', () => {
  it('remembers no author until it is told one', () => {
    const memory = createMemory();

    assert.equal(memory.authorOf(top(1)), undefined);
  });

  it('remembers who wrote a message, by the whole name of the message', () => {
    const memory = createMemory();
    const inThread: MessageRef = { channel: MACHINE, ts: `${made(1)}:${made(2)}` };

    memory.rememberAuthor(top(1), IDS.owner);
    memory.rememberAuthor(inThread, IDS.stranger);

    assert.equal(memory.authorOf(top(1)), IDS.owner);
    assert.equal(memory.authorOf(inThread), IDS.stranger);
    // The same id below another channel, and the message of the thread at the top, are other messages.
    assert.equal(memory.authorOf({ channel: IDS.otherChannel, ts: made(1) }), undefined);
    assert.equal(memory.authorOf(top(2)), undefined);
    assert.equal(memory.held().authors, 2);
  });

  it('remembers the author it is told last', () => {
    const memory = createMemory();

    memory.rememberAuthor(top(1), IDS.owner);
    memory.rememberAuthor(top(1), IDS.stranger);

    assert.equal(memory.authorOf(top(1)), IDS.stranger);
    assert.equal(memory.held().authors, 1);
  });

  it('remembers nobody for a user that is no id of Discord, and nothing for what is no name', () => {
    const memory = createMemory();

    for (const [, value] of NO_ID) memory.rememberAuthor(top(1), value as string);
    for (const ref of [undefined, null, 7, 'a name', {}, { channel: MACHINE }, { ts: made(1) }]) {
      memory.rememberAuthor(ref as unknown as MessageRef, IDS.owner);
      assert.equal(memory.authorOf(ref as unknown as MessageRef), undefined);
    }
    memory.rememberAuthor({ channel: 7, ts: made(1) } as unknown as MessageRef, IDS.owner);
    memory.rememberAuthor({ channel: MACHINE, ts: 7 } as unknown as MessageRef, IDS.owner);

    assert.equal(memory.authorOf(top(1)), undefined);
    assert.equal(memory.held().authors, 0);
  });

  it('holds as many authors as its limit says, and forgets the one it learned the longest ago', () => {
    const memory = createMemory(SMALL);
    for (const n of [1, 2, 3]) memory.rememberAuthor(top(n), IDS.owner);

    // The first is told again, as when its message is edited: it counts as learned now.
    memory.rememberAuthor(top(1), IDS.owner);
    memory.rememberAuthor(top(4), IDS.owner);

    assert.deepEqual(
      [1, 2, 3, 4].map((n) => memory.authorOf(top(n))),
      [IDS.owner, undefined, IDS.owner, IDS.owner],
    );
    assert.equal(memory.held().authors, 3);
  });

  it('holds five thousand authors unless told otherwise', () => {
    const memory = createMemory();
    const { authors } = MEMORY_LIMITS;

    for (let n = 1; n <= authors + 1; n += 1) memory.rememberAuthor(top(n), IDS.owner);

    assert.equal(authors, 5000);
    assert.equal(memory.held().authors, authors);
    assert.deepEqual(
      [memory.authorOf(top(1)), memory.authorOf(top(2)), memory.authorOf(top(authors + 1))],
      [undefined, IDS.owner, IDS.owner],
    );
  });
});

describe('the memory of the Discord adapter: the first line of a message', () => {
  it('calls a thread by the word for a task while it remembers no first line for it', () => {
    const memory = createMemory();

    assert.equal(memory.threadNameFor(made(1)), '작업');
    assert.equal(UNNAMED_THREAD, '작업');
  });

  it('calls a thread by the first line of the message it hangs on', () => {
    const memory = createMemory();

    memory.rememberFirstLine(made(1), 'fix the build\nand then the tests');
    memory.rememberFirstLine(made(2), '빌드를 고쳐 주세요');

    assert.equal(memory.threadNameFor(made(1)), 'fix the build');
    assert.equal(memory.threadNameFor(made(2)), '빌드를 고쳐 주세요');
    assert.equal(memory.threadNameFor(made(3)), UNNAMED_THREAD);
    assert.equal(memory.held().firstLines, 2);
  });

  it('remembers the line the message holds now, and none when that line gives no name', () => {
    const memory = createMemory();
    memory.rememberFirstLine(made(1), 'fix the build');

    memory.rememberFirstLine(made(1), 'fix the tests');
    const changed = memory.threadNameFor(made(1));
    memory.rememberFirstLine(made(1), ' \nfix the tests');

    assert.equal(changed, 'fix the tests');
    assert.equal(memory.threadNameFor(made(1)), UNNAMED_THREAD);
    assert.equal(memory.held().firstLines, 0);
  });

  it('remembers nothing for what is no text, and nothing under what is no id of a message', () => {
    const memory = createMemory();

    for (const text of [undefined, null, 7, {}, ['fix the build']]) {
      memory.rememberFirstLine(made(1), text as unknown as string);
    }
    for (const [, id] of NO_ID) memory.rememberFirstLine(id as string, 'a line');

    assert.equal(memory.threadNameFor(made(1)), UNNAMED_THREAD);
    assert.deepEqual(
      NO_ID.filter(([, id]) => memory.threadNameFor(id as string) !== UNNAMED_THREAD).map(([what]) => what),
      [],
    );
    assert.equal(memory.held().firstLines, 0);
  });

  it('holds as many first lines as its limit says, and forgets the one it learned the longest ago', () => {
    const memory = createMemory(SMALL);
    memory.rememberFirstLine(made(1), 'one');
    memory.rememberFirstLine(made(2), 'two');

    memory.rememberFirstLine(made(1), 'one again');
    memory.rememberFirstLine(made(3), 'three');

    assert.deepEqual(
      [1, 2, 3].map((n) => memory.threadNameFor(made(n))),
      ['one again', UNNAMED_THREAD, 'three'],
    );
    assert.equal(memory.held().firstLines, 2);
  });

  it('holds five hundred first lines unless told otherwise', () => {
    const memory = createMemory();
    const { firstLines } = MEMORY_LIMITS;

    for (let n = 1; n <= firstLines + 1; n += 1) memory.rememberFirstLine(made(n), `task ${n}`);

    assert.equal(firstLines, 500);
    assert.equal(memory.held().firstLines, firstLines);
    assert.deepEqual(
      [1, 2, firstLines + 1].map((n) => memory.threadNameFor(made(n))),
      [UNNAMED_THREAD, 'task 2', `task ${firstLines + 1}`],
    );
  });
});

describe("the memory of the Discord adapter: the bot's own role", () => {
  it('knows no role of the bot until it is told one', () => {
    const memory = createMemory();

    assert.equal(memory.botRole(), undefined);
  });

  it('holds the role it was told last, and none once it is told that the bot has none', () => {
    const memory = createMemory();

    memory.setBotRole(made(1));
    const first = memory.botRole();
    memory.setBotRole(made(2));
    const second = memory.botRole();
    memory.setBotRole(undefined);

    assert.deepEqual([first, second, memory.botRole()], [made(1), made(2), undefined]);
  });

  it('takes what is no id of Discord for no role: the bot has none then', () => {
    for (const [what, value] of NO_ID) {
      const memory = createMemory();
      memory.setBotRole(made(1));

      memory.setBotRole(value as string);

      assert.equal(memory.botRole(), undefined, what);
    }
  });

  it('holds the role beside the four kinds: it takes no place of theirs, and nothing that is learned or forgotten of them pushes it out', () => {
    const memory = createMemory(SMALL);
    memory.setBotRole(made(900));

    for (let n = 1; n <= 10; n += 1) {
      memory.learn(made(n), 'thread');
      memory.learn(made(100 + n), 'elsewhere');
      memory.rememberAuthor(top(n), IDS.owner);
      memory.rememberFirstLine(made(n), `task ${n}`);
    }
    const full = memory.held();
    // A channel is not a role, also when the two are named by one number.
    memory.learn(made(900), 'thread');
    memory.forget(made(900));

    assert.deepEqual(full, SMALL);
    assert.equal(memory.botRole(), made(900));
    assert.equal(memory.standingOf(made(900)), undefined);
  });

  it('starts without one each time, and never throws for what it is handed as the role', () => {
    const before = createMemory();
    before.setBotRole(made(1));
    const after = createMemory();

    assert.equal(after.botRole(), undefined);
    for (const value of [undefined, null, 7, '', {}, [], hostile(), Symbol('id'), () => made(1)]) {
      assert.doesNotThrow(() => after.setBotRole(value as never));
      assert.equal(after.botRole(), undefined);
    }
    assert.equal(before.botRole(), made(1));
  });
});

describe('the memory of the Discord adapter: the roles of other bots', () => {
  it("takes no role for another bot's own until it is told so", () => {
    const memory = createMemory();

    assert.equal(memory.isOtherBotRole(made(1)), false);
    assert.equal(memory.isOtherBotRole(IDS.botRole), false);
  });

  it("holds a role as another bot's own from when it is told so until it is told that the role is none any more", () => {
    const memory = createMemory();

    memory.learnOtherBotRole(made(1), true);
    memory.learnOtherBotRole(made(2), true);
    const both = [
      memory.isOtherBotRole(made(1)),
      memory.isOtherBotRole(made(2)),
      memory.isOtherBotRole(made(3)),
    ];
    memory.learnOtherBotRole(made(1), false);
    // Of a role it never held it is told the same without harm.
    memory.learnOtherBotRole(made(3), false);

    assert.deepEqual(both, [true, true, false]);
    assert.deepEqual(
      [memory.isOtherBotRole(made(1)), memory.isOtherBotRole(made(2)), memory.isOtherBotRole(made(3))],
      [false, true, false],
    );
  });

  it('learns that a role is one only from the value true: anything else says that it is none', () => {
    for (const value of [undefined, null, false, 1, 'true', {}, []]) {
      const memory = createMemory();
      memory.learnOtherBotRole(made(1), value as boolean);
      assert.equal(memory.isOtherBotRole(made(1)), false, `told ${String(value)} of a role it did not hold`);

      memory.learnOtherBotRole(made(1), true);
      memory.learnOtherBotRole(made(1), value as boolean);
      assert.equal(memory.isOtherBotRole(made(1)), false, `told ${String(value)} of a role it held`);
    }
  });

  it('learns nothing of what is no id of Discord, and takes none of it for a role of another bot', () => {
    for (const [what, value] of NO_ID) {
      const memory = createMemory();
      memory.learnOtherBotRole(made(1), true);

      memory.learnOtherBotRole(value as string, true);
      memory.learnOtherBotRole(value as string, false);

      assert.equal(memory.isOtherBotRole(value as string), false, what);
      assert.equal(memory.isOtherBotRole(made(1)), true, what);
    }
  });

  it('holds as many roles as a server has, and of one more forgets the one it learned the longest ago', () => {
    // documented: topics/opcodes-and-status-codes (JSON Error Codes): 30005, "Maximum number of guild roles reached (250)".
    assert.equal(OTHER_BOT_ROLES, 250);
    const memory = createMemory();
    const held = (): number[] =>
      Array.from({ length: OTHER_BOT_ROLES + 2 }, (_, index) => index + 1).filter((n) =>
        memory.isOtherBotRole(made(n)),
      );
    const all = Array.from({ length: OTHER_BOT_ROLES }, (_, index) => index + 1);

    for (const n of all) memory.learnOtherBotRole(made(n), true);
    const full = held();
    memory.learnOtherBotRole(made(OTHER_BOT_ROLES + 1), true);
    const withOneMore = held();
    // What is learned again counts as learned now: the second role is the newest, and the third goes next.
    memory.learnOtherBotRole(made(2), true);
    memory.learnOtherBotRole(made(OTHER_BOT_ROLES + 2), true);

    assert.deepEqual(full, all);
    assert.deepEqual(withOneMore, [...all.slice(1), OTHER_BOT_ROLES + 1]);
    assert.deepEqual(held(), [2, ...all.slice(3), OTHER_BOT_ROLES + 1, OTHER_BOT_ROLES + 2]);
  });

  it("holds them beside the four kinds and beside the bot's own role: they take no place of theirs, and nothing that is learned or forgotten of those pushes one out", () => {
    const memory = createMemory(SMALL);
    memory.learnOtherBotRole(made(900), true);
    memory.learnOtherBotRole(made(901), true);

    for (let n = 1; n <= 10; n += 1) {
      memory.learn(made(n), 'thread');
      memory.learn(made(100 + n), 'elsewhere');
      memory.rememberAuthor(top(n), IDS.owner);
      memory.rememberFirstLine(made(n), `task ${n}`);
    }
    const full = memory.held();
    // A channel is not a role, and the bot's own role is not another bot's, also when one number names both.
    memory.learn(made(900), 'thread');
    memory.forget(made(900));
    memory.setBotRole(made(901));
    memory.setBotRole(undefined);

    assert.deepEqual(full, SMALL);
    assert.deepEqual([memory.isOtherBotRole(made(900)), memory.isOtherBotRole(made(901))], [true, true]);
    assert.equal(memory.standingOf(made(900)), undefined);
    assert.equal(memory.botRole(), undefined);
    // The other way round: a role of another bot says nothing of a channel or of the bot's own role.
    memory.learn(made(5), 'thread');
    memory.setBotRole(made(6));
    memory.learnOtherBotRole(made(5), true);
    memory.learnOtherBotRole(made(5), false);
    memory.learnOtherBotRole(made(6), false);
    assert.equal(memory.standingOf(made(5)), 'thread');
    assert.equal(memory.botRole(), made(6));
  });

  it('starts without any each time, and never throws for what it is handed as a role', () => {
    const before = createMemory();
    before.learnOtherBotRole(made(1), true);
    const after = createMemory();

    assert.equal(after.isOtherBotRole(made(1)), false);
    for (const value of [undefined, null, 7, '', {}, [], hostile(), Symbol('id'), () => made(1)]) {
      assert.doesNotThrow(() => {
        after.learnOtherBotRole(value as never, true);
        after.learnOtherBotRole(made(2), value as never);
        assert.equal(after.isOtherBotRole(value as never), false);
      });
      assert.equal(after.isOtherBotRole(made(2)), false);
    }
    assert.equal(before.isOtherBotRole(made(1)), true);
  });
});

describe('the memory of the Discord adapter: its limits', () => {
  it('cannot be made with a limit that is no whole number of at least one', () => {
    for (const kind of Object.keys(MEMORY_LIMITS) as (keyof MemoryLimits)[]) {
      for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '3', null]) {
        assert.throws(
          () => createMemory({ [kind]: limit as number }),
          new RegExp(`the limit of ${kind} must be a whole number of at least one`),
          `${kind}: ${String(limit)}`,
        );
      }
    }
    assert.equal(createMemory({ threads: 1, elsewhere: 1, authors: 1, firstLines: 1 }).held().threads, 0);
  });

  it('holds one entry of a kind whose limit is one: the one it learned last', () => {
    const memory = createMemory({ threads: 1, elsewhere: 1, authors: 1, firstLines: 1 });

    for (const n of [1, 2]) {
      memory.learn(made(n), 'thread');
      memory.learn(made(10 + n), 'elsewhere');
      memory.rememberAuthor(top(n), IDS.owner);
      memory.rememberFirstLine(made(n), `task ${n}`);
    }

    assert.deepEqual(memory.held(), { threads: 1, elsewhere: 1, authors: 1, firstLines: 1 });
    assert.deepEqual(standings(memory, 2), [undefined, 'thread']);
    assert.deepEqual([memory.standingOf(made(11)), memory.standingOf(made(12))], [undefined, 'elsewhere']);
    assert.deepEqual([memory.authorOf(top(1)), memory.authorOf(top(2))], [undefined, IDS.owner]);
    assert.deepEqual(
      [memory.threadNameFor(made(1)), memory.threadNameFor(made(2))],
      [UNNAMED_THREAD, 'task 2'],
    );
  });

  it('never holds more of a kind than its limit, however much it is told and in whatever order', () => {
    const limits: MemoryLimits = { threads: 7, elsewhere: 5, authors: 11, firstLines: 3 };
    const memory = createMemory(limits);
    const kinds = Object.keys(limits) as (keyof MemoryLimits)[];
    const most: MemoryLimits = { threads: 0, elsewhere: 0, authors: 0, firstLines: 0 };
    // Sixty ids, told in an order that looks like chance and is the same each time.
    const pool = Array.from({ length: 60 }, (_, index) => made(index + 1));
    let state = 20_261_209;
    const draw = (below: number): number => {
      state = (state * 48_271) % 2_147_483_647;
      return state % below;
    };
    const one = (): string => pool[draw(pool.length)] ?? '';

    for (let step = 0; step < 20_000; step += 1) {
      const id = one();
      const told = draw(6);
      if (told === 0) memory.learn(id, 'thread');
      else if (told === 1) memory.learn(id, 'elsewhere');
      else if (told === 2) memory.forget(id);
      else if (told === 3) memory.rememberAuthor({ channel: MACHINE, ts: id }, IDS.owner);
      else if (told === 4) memory.rememberAuthor({ channel: MACHINE, ts: `${id}:${one()}` }, IDS.stranger);
      else memory.rememberFirstLine(id, `task ${step}`);
      const held = memory.held();
      for (const kind of kinds) most[kind] = Math.max(most[kind], held[kind]);
    }

    // Each kind was filled to its limit, and none ever held one entry more.
    assert.deepEqual(most, limits);
    // What it holds is what it answers with: of everything else it knows nothing.
    const answered = (standing: ChannelStanding): number =>
      pool.filter((id) => memory.standingOf(id) === standing).length;
    const named = pool.filter((id) => memory.threadNameFor(id) !== UNNAMED_THREAD).length;
    const { threads, elsewhere, firstLines } = memory.held();
    assert.deepEqual([answered('thread'), answered('elsewhere'), named], [threads, elsewhere, firstLines]);
  });

  it('starts empty each time: a new memory knows nothing of what another one was told', () => {
    const before = createMemory();
    before.learn(made(1), 'thread');
    before.rememberAuthor(top(2), IDS.owner);
    before.rememberFirstLine(made(2), 'a task');

    const after = createMemory();

    assert.deepEqual(after.held(), { threads: 0, elsewhere: 0, authors: 0, firstLines: 0 });
    assert.equal(after.standingOf(made(1)), undefined);
    assert.equal(after.authorOf(top(2)), undefined);
    assert.equal(after.threadNameFor(made(2)), UNNAMED_THREAD);
  });

  it('never throws, whatever it is handed', () => {
    const memory = createMemory();
    const values: unknown[] = [undefined, null, 7, '', {}, [], hostile(), Symbol('id'), () => made(1)];

    for (const value of values) {
      const given = value as never;
      assert.doesNotThrow(() => {
        memory.learn(given, 'thread');
        memory.learn(made(1), given);
        memory.forget(given);
        memory.standingOf(given);
        memory.rememberAuthor(given, IDS.owner);
        memory.rememberAuthor(top(1), given);
        memory.authorOf(given);
        memory.rememberFirstLine(given, 'a line');
        memory.rememberFirstLine(made(1), given);
        memory.threadNameFor(given);
        threadNameOf(given);
      });
    }
    assert.deepEqual(memory.held(), { threads: 0, elsewhere: 0, authors: 0, firstLines: 0 });
  });
});

describe('the name of a thread', () => {
  const rocket = '\u{1f680}';

  it('is the first line of the text, wherever a reader may see a line end', () => {
    const ends = ['\n', '\r', '\r\n', '\v', '\f', '\u0085', '\u2028', '\u2029'];

    assert.deepEqual(
      ends.map((end) => threadNameOf(`fix the build${end}and then the tests`)),
      ends.map(() => 'fix the build'),
    );
    assert.equal(threadNameOf('fix the build'), 'fix the build');
  });

  it('stands on one line, without white space at its ends and with single spaces inside', () => {
    assert.equal(threadNameOf('  fix   the\tbuild \u00a0 now  '), 'fix the build now');
    assert.equal(threadNameOf('fix\u0000the\u001bbuild\u007f'), 'fix the build');
    assert.equal(threadNameOf('\ufefffix the build'), 'fix the build');
  });

  it('keeps what the line holds besides: other scripts, signs and the token of a mention', () => {
    assert.equal(threadNameOf('빌드를 고쳐 주세요 🙏'), '빌드를 고쳐 주세요 🙏');
    assert.equal(threadNameOf(`<@${IDS.bot}> **fix** \`the\` build`), `<@${IDS.bot}> **fix** \`the\` build`);
    assert.equal(threadNameOf('[api] !mode auto fix it'), '[api] !mode auto fix it');
  });

  it('holds a hundred characters at the most: a longer line is cut and ends in an ellipsis', () => {
    const exact = 'x'.repeat(100);
    const longer = 'x'.repeat(101);

    assert.equal(THREAD_NAME_LENGTH, 100);
    assert.equal(threadNameOf(exact), exact);
    assert.equal(threadNameOf(longer), `${'x'.repeat(99)}…`);
    assert.equal(threadNameOf('가'.repeat(500)), `${'가'.repeat(99)}…`);
    assert.equal(threadNameOf(`${exact}\nsecond line`), exact);
  });

  it('is never cut inside a character, and has no space in front of its ellipsis', () => {
    // A rocket is two UTF-16 code units. Behind one letter the 99th unit ends a rocket, and the
    // name is full; without the letter it is the first half of one, which goes with its second.
    const whole = threadNameOf(`a${rocket.repeat(60)}`);
    const halved = threadNameOf(rocket.repeat(60));
    const spaced = threadNameOf(`${'x'.repeat(98)} yz and more`);

    assert.equal(whole, `a${rocket.repeat(49)}…`);
    assert.equal(halved, `${rocket.repeat(49)}…`);
    assert.equal(spaced, `${'x'.repeat(98)}…`);
    assert.deepEqual([whole?.length, halved?.length, spaced?.length], [100, 99, 99]);
    for (const name of [whole, halved, spaced]) assert.equal(name?.isWellFormed(), true);
  });

  it('writes half of a surrogate pair as U+FFFD', () => {
    assert.equal(threadNameOf('fix \ud83d the build'), 'fix \ufffd the build');
    assert.equal(threadNameOf('\ude80'), '\ufffd');
  });

  it('is none when the first line holds nothing a person can read', () => {
    const unreadable = [
      '',
      ' ',
      '\t \u00a0',
      '\nfix the build',
      '\r\nfix the build',
      ' \u2028fix the build',
      '\u0000\u0001',
      // Characters that only format: a zero-width space, a zero-width joiner, a mark of direction.
      '\u200b',
      '\u200d\u200e',
      ' \u200b \u2060 ',
    ];

    assert.deepEqual(
      unreadable.filter((text) => threadNameOf(text) !== undefined),
      [],
    );
    // One readable character among them is a name.
    assert.equal(threadNameOf('\u200b.\u200b'), '\u200b.\u200b');
  });

  it('is none for what is no text', () => {
    for (const value of [undefined, null, 7, true, {}, ['fix the build'], new String('fix the build')]) {
      assert.equal(threadNameOf(value as unknown as string), undefined);
    }
  });

  it('is a name Discord takes for every text: one to a hundred characters of well-formed Unicode', () => {
    const texts = [
      'x',
      'x'.repeat(99),
      'x'.repeat(100),
      'x'.repeat(101),
      'x'.repeat(5000),
      `${' '.repeat(300)}x`,
      `x${' '.repeat(300)}y`,
      `${'x '.repeat(200)}`,
      rocket.repeat(300),
      `a${rocket.repeat(300)}`,
      `${'\ud83d'.repeat(150)}`,
      `${'x'.repeat(98)}🚀\ud83d`,
      `${'x'.repeat(99)}\u200b\u200b`,
    ];

    for (const text of texts) {
      const name = threadNameOf(text);
      assert.ok(name !== undefined, `no name for a text of ${text.length} characters`);
      assert.ok(name.length >= 1 && name.length <= THREAD_NAME_LENGTH, `${name.length} characters`);
      assert.equal(name.isWellFormed(), true);
      assert.equal(name, name.trim());
      assert.doesNotMatch(name, /[\n\r\v\f\u0085\u2028\u2029]/);
    }
  });
});

describe('the memory of the Discord adapter: the pure part stays pure', () => {
  const source = readFileSync(join(import.meta.dirname, '../../src/adapters/discord-known.ts'), 'utf8');
  /** The code without its comments. */
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

  it('imports two types and the one function that says what an id is', () => {
    const imports = code.match(/^import .*$/gm) ?? [];
    assert.deepEqual(imports, [
      "import type { MessageRef } from '../core/types.ts';",
      "import { isDiscordId } from './discord-place.ts';",
      "import type { ChannelStanding } from './discord-text.ts';",
    ]);
    assert.doesNotMatch(code, /\brequire\s*\(|\bimport\s*\(/);
    assert.equal(isDiscordId(MACHINE), true);
  });

  it('opens no connection, reads no clock, no file and no environment, and draws no random number', () => {
    for (const name of [
      'fetch',
      'WebSocket',
      'process',
      'Date',
      'performance',
      'setTimeout',
      'setInterval',
      'setImmediate',
      'queueMicrotask',
      'console',
      'crypto',
      'Buffer',
      'globalThis',
      'Math',
    ]) {
      assert.doesNotMatch(code, new RegExp(`\\b${name}\\b`), name);
    }
  });
});
