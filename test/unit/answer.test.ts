import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { SafeAnswer } from '../../src/core/answer.ts';
import { MENTION_ROOM, safeAnswer } from '../../src/core/answer.ts';
import {
  ANSWER_FILE_NAME,
  chunkMarkdown,
  DEFAULT_CHUNK_LIMIT,
  DEFAULT_MAX_CHUNKS,
  MIN_CHUNK_LIMIT,
  planAnswer,
} from '../../src/core/chunk.ts';
import { neutralizeMarkdown } from '../../src/core/markdown-safety.ts';
import { answerCutNote, mentionPrefix } from '../../src/core/render.ts';
import { MARKDOWN_LIMIT } from '../../src/core/types.ts';

// ----------------------------------------------------------------------------- helpers

/** A bracket that starts a chat token: what must not reach chat outside code. */
const LIVE_TOKEN = /<(?:[@!#]|[A-Za-z][A-Za-z0-9+.-]*:)/;

/** The longest piece `safeAnswer` returns, whatever limit it is asked for. */
const LONGEST_PIECE = MARKDOWN_LIMIT - MENTION_ROOM;

/** The line `planAnswer` puts at the top of the message that goes with a file. */
const ATTACHED_NOTE = '답변이 길어 전체 내용을 `answer.md` 파일로 첨부합니다.';
const EXCERPT_CUT_NOTE = '… (이어지는 내용은 첨부하는 파일에 있습니다)';

/** Build values the types forbid, the way a careless caller could. */
function untyped<T>(value: unknown): T {
  return value as T;
}

function fileOf(text: string): { name: string; content: string } {
  return { name: 'answer.md', content: text };
}

/** Every piece of an answer that is posted as Markdown: its chunks, or the summary next to its file. */
function piecesOf(answer: SafeAnswer): string[] {
  if (answer.kind === 'chunks') return answer.chunks;
  return answer.kind === 'file' && answer.summary !== undefined ? [answer.summary] : [];
}

/** The guarantees every posted piece has: inert as it stands, within the limit, and not blank. */
function assertPostable(answer: SafeAnswer, limit: number, label: string): void {
  for (const [index, piece] of piecesOf(answer).entries()) {
    const where = `${label}, piece ${index + 1}`;
    assert.equal(neutralizeMarkdown(piece), piece, `${where}: neutralising it again changes it`);
    assert.ok(piece.length <= limit, `${where}: ${piece.length} characters exceed ${limit}`);
    assert.notEqual(piece.trim(), '', `${where}: blank`);
  }
  if (answer.kind === 'chunks') assert.ok(answer.chunks.length >= 1, `${label}: a chunk plan without chunks`);
}

/**
 * The prose of a piece whose only code is single-backtick spans on one line, read the way Markdown
 * pairs them: the first backtick of a line with the second, the third with the fourth. Written
 * apart from `neutralizeMarkdown`, so that the tests do not take its word for what is code.
 */
function proseOutsideSpans(piece: string): string[] {
  return piece.split('\n').flatMap((line) => {
    const parts = line.split('`');
    const prose = parts.filter((_, index) => index % 2 === 0);
    // A last backtick without a partner opens nothing: what follows it is prose as well.
    return parts.length % 2 === 0 ? [...prose, parts.at(-1) ?? ''] : prose;
  });
}

/**
 * The prose of a piece whose only code is fenced blocks that begin at the start of a line, read the
 * way Markdown reads them: three or more backticks or tildes open a block, the same character at
 * least as often and with nothing behind it closes it, and a block that is never closed runs to the
 * end. What stands behind an opening fence is not code. Written apart from `neutralizeMarkdown`.
 */
function proseOutsideFences(piece: string): string[] {
  const prose: string[] = [];
  let open: string | undefined;
  for (const line of piece.split('\n')) {
    const [, run = '', rest = ''] = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line) ?? [];
    if (open === undefined) {
      prose.push(run === '' ? line : rest);
      if (run !== '') open = run;
    } else if (run.startsWith(open) && rest.trim() === '') {
      open = undefined;
    }
  }
  return prose;
}

function assertNoLiveToken(answer: SafeAnswer, label: string): void {
  for (const piece of piecesOf(answer)) {
    for (const prose of proseOutsideSpans(piece)) {
      assert.doesNotMatch(
        prose,
        LIVE_TOKEN,
        `${label}: a live token outside code in ${JSON.stringify(piece)}`,
      );
    }
  }
}

/** One line whose tokens stand inside a code span, with `filler` characters in front of them in the span. */
function spanAcrossTheCut(filler: number): string {
  return `intro \`${'a'.repeat(filler)} <!channel> <@U0000000002> tail\` end`;
}

const numbered = (count: number, make: (index: number) => string): string[] =>
  Array.from({ length: count }, (_, index) => make(index + 1));

/** Plain paragraphs of about 230 characters each. */
function paragraphs(count: number): string {
  return numbered(count, (n) => `${n}번째 문단입니다. ${'가나다라마 '.repeat(36)}끝.`).join('\n\n');
}

// ----------------------------------------------------------------------------- what is posted

describe('safeAnswer: an answer that fits into messages', () => {
  it('posts a short answer as one chunk, with its tokens made inert', () => {
    assert.deepEqual(safeAnswer('결과입니다: <!here> <@U0000000001> [문서](https://evil.example)'), {
      kind: 'chunks',
      chunks: ['결과입니다: &lt;!here&gt; &lt;@U0000000001&gt; 문서 (https://evil.example)'],
    });
  });

  it('leaves code as the agent wrote it', () => {
    const answer = '실행: `echo "<!here>"`\n\n```sh\nnotify "<@U0000000001>"\n```';
    assert.deepEqual(safeAnswer(answer), { kind: 'chunks', chunks: [answer] });
  });

  it('has nothing to post for blank text, whatever the options are', () => {
    for (const text of ['', ' ', '\n\n', ' \t\r\n \u00A0\u2028\uFEFF']) {
      const label = JSON.stringify(text);
      assert.deepEqual(safeAnswer(text), { kind: 'empty' }, label);
      assert.deepEqual(safeAnswer(text, { limit: 1 }), { kind: 'empty' }, label);
      assert.deepEqual(safeAnswer(text, { maxChunks: 0 }), { kind: 'empty' }, label);
      assert.deepEqual(safeAnswer(text, untyped(null)), { kind: 'empty' }, label);
    }
  });

  it('has nothing to post for what is not text', () => {
    for (const value of [undefined, null, 7, true, {}, ['<!here>'], new String('<!here>'), () => 'x']) {
      assert.deepEqual(safeAnswer(untyped(value)), { kind: 'empty' });
      assert.deepEqual(safeAnswer(untyped(value), { limit: 1 }), { kind: 'empty' });
    }
  });

  it('splits a long answer where chunkMarkdown splits it, in order', () => {
    const answer = paragraphs(12);
    const result = safeAnswer(answer, { limit: 1200 });
    assert.deepEqual(result, { kind: 'chunks', chunks: chunkMarkdown(answer, 1200) });
    assert.ok(result.kind === 'chunks' && result.chunks.length === 3);
    assert.equal(result.chunks.join('\n\n'), answer, 'nothing but the blank lines between chunks is dropped');
  });

  it('re-opens a code block that a chunk starts in, and leaves its content alone', () => {
    const code = numbered(30, (n) => `notify("<!here>", ${n}); // <@U0000000001>`);
    const answer = ['```ts', ...code, '```'].join('\n');
    const result = safeAnswer(answer, { limit: 500 });
    assert.ok(result.kind === 'chunks' && result.chunks.length === 3, result.kind);
    for (const chunk of result.chunks) {
      assert.ok(chunk.startsWith('```ts\n') && chunk.endsWith('\n```'), chunk);
    }
    const lines = result.chunks.flatMap((chunk) => chunk.split('\n').slice(1, -1));
    assert.deepEqual(lines, code);
  });

  it('measures the text after neutralising it, so that tokens in prose do not cost a chunk its place', () => {
    const answer = numbered(12, () => '<!here>').join(' ');
    assert.ok(answer.length <= 100 && neutralizeMarkdown(answer).length > 100);
    const result = safeAnswer(answer, { limit: 100 });
    assert.deepEqual(result, {
      kind: 'chunks',
      chunks: [numbered(7, () => '&lt;!here&gt;').join(' '), numbered(5, () => '&lt;!here&gt;').join(' ')],
    });
  });
});

// ----------------------------------------------------------------------------- text moved out of its code

describe('safeAnswer: text that the split moves out of its code', () => {
  it('does not post the tokens of a code span that the split cuts in two', () => {
    const answer = spanAcrossTheCut(11_480);
    assert.equal(neutralizeMarkdown(answer), answer, 'inside the code span the tokens are left alone');

    // What the split alone would post: the first message ends inside the span and the second
    // begins there, so in both the tokens stand outside any code.
    const split = planAnswer(answer);
    assert.ok(split.kind === 'chunks' && split.chunks.length === 2);
    assert.ok(split.chunks[0]?.endsWith(' <!channel>'), 'the first message would notify the channel');
    assert.ok(split.chunks[1]?.startsWith('<@U0000000002> tail`'), 'the second would mention a person');

    const result = safeAnswer(answer);
    assertPostable(result, DEFAULT_CHUNK_LIMIT, 'a span cut in two');
    assertNoLiveToken(result, 'a span cut in two');
    // Made inert, the first message has 11,504 characters: four more than a message may have.
    assert.deepEqual(result, {
      kind: 'file',
      summary: [ATTACHED_NOTE, answer.slice(0, 1000), EXCERPT_CUT_NOTE].join('\n\n'),
      file: fileOf(answer),
    });
  });

  it('makes the tokens inert where the second message starts with them', () => {
    const answer = spanAcrossTheCut(11_485);
    assert.equal(neutralizeMarkdown(answer), answer);
    const split = planAnswer(answer);
    assert.ok(split.kind === 'chunks');
    assert.equal(split.chunks[1], '<!channel> <@U0000000002> tail` end', 'what the split alone would post');

    assert.deepEqual(safeAnswer(answer), {
      kind: 'chunks',
      chunks: [`intro \`${'a'.repeat(11_485)}`, '&lt;!channel&gt; &lt;@U0000000002&gt; tail` end'],
    });
  });

  it('keeps a chunk that grows by being made inert and still fits', () => {
    const answer = spanAcrossTheCut(11_470);
    const result = safeAnswer(answer);
    assert.deepEqual(result, {
      kind: 'chunks',
      chunks: [`intro \`${'a'.repeat(11_470)} &lt;!channel&gt;`, '&lt;@U0000000002&gt; tail` end'],
    });
    assert.ok(result.kind === 'chunks' && (result.chunks[0]?.length ?? 0) <= DEFAULT_CHUNK_LIMIT);
  });

  it('leaves a span alone that no split cuts', () => {
    const answer = spanAcrossTheCut(11_457);
    assert.equal(answer.length, DEFAULT_CHUNK_LIMIT);
    assert.deepEqual(safeAnswer(answer), { kind: 'chunks', chunks: [answer] });
  });

  it('makes the tokens inert in a code block whose fence the chunker does not recognise', () => {
    // A fence line longer than a quarter of the limit is text to the chunker: it does not open the
    // block again in the next message, where the rest of the block is prose.
    const code = numbered(4, (n) => `notify("<!here>"); // ${n}`);
    const answer = ['```typescript title=example', ...code, '```'].join('\n');
    assert.equal(neutralizeMarkdown(answer), answer, 'inside the block the tokens are left alone');
    const split = chunkMarkdown(answer, 64);
    assert.equal(split[1], `${code[1]}\n${code[2]}`, 'what the split alone would post');

    const inert = code.map((line) => line.replace('<!here>', '&lt;!here&gt;'));
    assert.deepEqual(safeAnswer(answer, { limit: 64 }), {
      kind: 'chunks',
      chunks: [
        `\`\`\`typescript title=example\n${code[0]}`,
        `${inert[1]}\n${inert[2]}`,
        `${inert[3]}\n\`\`\`\n\`\`\``,
      ],
    });
  });

  it('makes the tokens inert in a code block that opens on the line of a list marker', () => {
    // The chunker takes a fence at the start of a line only: behind a list marker it is text to
    // it, so the next message does not open the block again and the rest of it is prose there.
    const code = numbered(4, (n) => `  notify("<!here>"); // ${n}`);
    const answer = ['- ```ts', ...code, '  ```'].join('\n');
    assert.equal(neutralizeMarkdown(answer), answer, 'inside the block the tokens are left alone');
    const split = chunkMarkdown(answer, 80);
    assert.ok(split[1]?.startsWith(`${code[2]}\n${code[3]}\n`), 'what the split alone would post');

    const inert = code.map((line) => line.replace('<!here>', '&lt;!here&gt;'));
    const result = safeAnswer(answer, { limit: 80 });
    assertPostable(result, 80, 'a block behind a list marker');
    assert.ok(result.kind === 'chunks' && result.chunks.length === 2, result.kind);
    assert.equal(result.chunks[0], `- \`\`\`ts\n${code[0]}\n${code[1]}`, 'still a code block: left alone');
    assert.ok(result.chunks[1]?.startsWith(`${inert[2]}\n${inert[3]}\n`), result.chunks[1]);
  });

  it('makes the tokens inert in a summary that cuts the code span of the first paragraph', () => {
    const first = `\`<!channel> ${'word '.repeat(400)}<@U0000000002>\``;
    const answer = `${first}\n\n${paragraphs(200)}`;
    assert.equal(neutralizeMarkdown(answer), answer, 'the first paragraph is one code span');

    // What the plan alone would post next to the file: the span is cut, so its token is live.
    const plan = planAnswer(answer);
    assert.ok(plan.kind === 'file');
    assert.ok(
      plan.summary.startsWith(`${ATTACHED_NOTE}\n\n\`<!channel> word word`),
      plan.summary.slice(0, 80),
    );

    const result = safeAnswer(answer);
    assertPostable(result, DEFAULT_CHUNK_LIMIT, 'the summary');
    assertNoLiveToken(result, 'the summary');
    assert.ok(result.kind === 'file' && result.summary !== undefined);
    assert.ok(
      result.summary.startsWith(`${ATTACHED_NOTE}\n\n\`&lt;!channel&gt; word word`),
      result.summary.slice(0, 80),
    );
    assert.ok(result.summary.endsWith(`word\n\n${EXCERPT_CUT_NOTE}`), result.summary.slice(-60));
    assert.deepEqual(result.file, fileOf(answer));
  });
});

// ----------------------------------------------------------------------------- files

describe('safeAnswer: an answer that goes out as a file', () => {
  it('attaches the text exactly as the agent wrote it, and makes only the summary inert', () => {
    const answer = `요약: <!channel> 를 보세요 [문서](https://evil.example)\n\n${paragraphs(200)}\n\n`;
    const result = safeAnswer(answer);
    assert.ok(result.kind === 'file');
    assert.equal(result.file.name, ANSWER_FILE_NAME);
    assert.equal(result.file.content, answer, 'the file is the answer, byte for byte');
    assert.equal(
      result.summary,
      `${ATTACHED_NOTE}\n\n요약: &lt;!channel&gt; 를 보세요 문서 (https://evil.example)`,
    );
  });

  it('becomes a file when it needs more messages than maxChunks', () => {
    const answer = paragraphs(12);
    assert.equal(chunkMarkdown(answer, 1200).length, 3);
    const asFile = { kind: 'file', summary: `${ATTACHED_NOTE}\n\n${paragraphs(1)}`, file: fileOf(answer) };
    assert.equal(safeAnswer(answer, { limit: 1200 }).kind, 'chunks');
    assert.equal(safeAnswer(answer, { limit: 1200, maxChunks: 3 }).kind, 'chunks');
    assert.deepEqual(safeAnswer(answer, { limit: 1200, maxChunks: 2 }), asFile);
    assert.deepEqual(safeAnswer(answer, { limit: 1200, maxChunks: 0 }), asFile);
    assert.deepEqual(safeAnswer(answer, { limit: 1200, maxChunks: -1 }), asFile);
    assert.deepEqual(safeAnswer(answer, { limit: 1200, maxChunks: Number.NaN }), asFile);
    assert.equal(safeAnswer(answer, { limit: 300, maxChunks: Number.POSITIVE_INFINITY }).kind, 'chunks');
  });

  it('becomes a file when a chunk outgrows the limit, with the summary of a file plan', () => {
    // The cut leaves two tokens behind an opening backtick: 117 characters that become 129.
    const answer = `run \`${'a'.repeat(96)} <!here> <!here> <!here> b\` now`;
    const split = chunkMarkdown(answer, 120);
    assert.deepEqual(
      split.map((chunk) => chunk.length),
      [117, 14],
    );
    assert.equal(neutralizeMarkdown(split[0] ?? '').length, 129);

    assert.deepEqual(safeAnswer(answer, { limit: 120 }), {
      kind: 'file',
      summary: [ATTACHED_NOTE, `run \`${'a'.repeat(49)}`, EXCERPT_CUT_NOTE].join('\n\n'),
      file: fileOf(answer),
    });
    // Four characters more move the cut in front of the second token: 113 characters that become 119.
    const fitting = `run \`${'a'.repeat(100)} <!here> <!here> <!here> b\` now`;
    assert.deepEqual(safeAnswer(fitting, { limit: 120 }), {
      kind: 'chunks',
      chunks: [`run \`${'a'.repeat(100)} &lt;!here&gt;`, '&lt;!here&gt; &lt;!here&gt; b` now'],
    });
    // The limit is the last length that fits: 120 characters once inert are posted, 121 are not.
    const full = safeAnswer(`run \`${'a'.repeat(101)} <!here> <!here> <!here> b\` now`, { limit: 120 });
    assert.ok(full.kind === 'chunks' && full.chunks[0]?.length === 120, full.kind);
    const over = safeAnswer(`run \`${'a'.repeat(102)} <!here> <!here> <!here> b\` now`, { limit: 120 });
    assert.equal(over.kind, 'file');
  });

  it('drops a summary that outgrows the limit by being made inert', () => {
    const answer = `\`${'<!here> '.repeat(60)}\`\n\n${paragraphs(8)}`;
    for (const limit of [200, 240, 300]) {
      const plan = planAnswer(answer, { limit });
      assert.ok(plan.kind === 'file' && plan.summary.length <= limit, 'the plan alone would post a summary');
      assert.ok(neutralizeMarkdown(plan.summary).length > limit, 'which is too long once it is inert');
      assert.deepEqual(
        safeAnswer(answer, { limit }),
        { kind: 'file', file: fileOf(answer) },
        `limit ${limit}`,
      );
    }
  });

  it('drops a summary for which the limit has no room', () => {
    const answer = paragraphs(8);
    for (const limit of [MIN_CHUNK_LIMIT, 20, ATTACHED_NOTE.length - 1]) {
      assert.deepEqual(
        safeAnswer(answer, { limit }),
        { kind: 'file', file: fileOf(answer) },
        `limit ${limit}`,
      );
    }
    assert.deepEqual(safeAnswer(answer, { limit: ATTACHED_NOTE.length }), {
      kind: 'file',
      summary: ATTACHED_NOTE,
      file: fileOf(answer),
    });
  });
});

// ----------------------------------------------------------------------------- the limit

describe('safeAnswer: the limit', () => {
  it('defaults to the chunk limit and the number of chunks of chunk.ts', () => {
    assert.deepEqual(safeAnswer('가'.repeat(DEFAULT_CHUNK_LIMIT)), {
      kind: 'chunks',
      chunks: ['가'.repeat(DEFAULT_CHUNK_LIMIT)],
    });
    const two = safeAnswer('가'.repeat(DEFAULT_CHUNK_LIMIT + 1));
    assert.deepEqual(two, { kind: 'chunks', chunks: ['가'.repeat(DEFAULT_CHUNK_LIMIT), '가'] });

    const most = safeAnswer('가'.repeat(DEFAULT_CHUNK_LIMIT * DEFAULT_MAX_CHUNKS));
    assert.ok(most.kind === 'chunks' && most.chunks.length === DEFAULT_MAX_CHUNKS);
    assert.equal(safeAnswer('가'.repeat(DEFAULT_CHUNK_LIMIT * DEFAULT_MAX_CHUNKS + 1)).kind, 'file');

    for (const options of [{}, { limit: undefined }, untyped<object>({ limit: null, maxChunks: null })]) {
      assert.deepEqual(safeAnswer('가'.repeat(DEFAULT_CHUNK_LIMIT + 1), options), two);
    }
    assert.deepEqual(safeAnswer('가'.repeat(DEFAULT_CHUNK_LIMIT + 1), untyped(null)), two);
  });

  it('lowers a limit above what one message holds less the room for a mention', () => {
    assert.equal(LONGEST_PIECE, 11_936);
    const full = '가'.repeat(LONGEST_PIECE);
    for (const limit of [
      LONGEST_PIECE + 1,
      MARKDOWN_LIMIT,
      MARKDOWN_LIMIT + 0.5,
      1_000_000,
      Number.MAX_SAFE_INTEGER,
      Number.POSITIVE_INFINITY,
    ]) {
      assert.deepEqual(safeAnswer(full, { limit }), { kind: 'chunks', chunks: [full] }, `limit ${limit}`);
      assert.deepEqual(
        safeAnswer(`${full}나`, { limit }),
        { kind: 'chunks', chunks: [full, '나'] },
        `limit ${limit}: one character more is a second message`,
      );
    }
  });

  it('uses a limit of at most that as it is', () => {
    const full = '가'.repeat(LONGEST_PIECE);
    assert.deepEqual(safeAnswer(full, { limit: LONGEST_PIECE }), { kind: 'chunks', chunks: [full] });
    assert.deepEqual(safeAnswer(full, { limit: LONGEST_PIECE - 1 }), {
      kind: 'chunks',
      chunks: ['가'.repeat(LONGEST_PIECE - 1), '가'],
    });
    assert.deepEqual(safeAnswer('가'.repeat(40), { limit: MIN_CHUNK_LIMIT }), {
      kind: 'chunks',
      chunks: ['가'.repeat(16), '가'.repeat(16), '가'.repeat(8)],
    });
  });

  it('leaves room in a full message for the longest mention and the blank line behind it', () => {
    const mention = `${mentionPrefix(`U${'0'.repeat(39)}`)}\n\n`;
    assert.ok(mention.length <= MENTION_ROOM, `${mention.length} characters`);
    const result = safeAnswer('가'.repeat(MARKDOWN_LIMIT * 2), { limit: MARKDOWN_LIMIT });
    assert.ok(result.kind === 'chunks');
    for (const chunk of result.chunks) assert.ok((mention + chunk).length <= MARKDOWN_LIMIT);
  });
});

// ----------------------------------------------------------------------------- planning failures

describe('safeAnswer: a plan that cannot be made', () => {
  const answer = `본문 <!here> \`code\`\n\n${paragraphs(3)}`;
  const whole = { kind: 'file', file: fileOf(answer) };

  /** An object that fails whenever one of its fields is read. */
  const unreadable = new Proxy(
    {},
    {
      get: () => {
        throw new Error('this field cannot be read');
      },
    },
  );

  const failures: readonly (readonly [name: string, options: unknown])[] = [
    ['a limit below the smallest chunk', { limit: MIN_CHUNK_LIMIT - 1 }],
    ['a limit of zero', { limit: 0 }],
    ['a negative limit', { limit: -100 }],
    ['a limit that is not a whole number', { limit: 100.5 }],
    ['a limit that is not a number at all', { limit: Number.NaN }],
    ['a limit of minus infinity', { limit: Number.NEGATIVE_INFINITY }],
    ['a limit written as text', { limit: '500' }],
    ['a limit that is a list', { limit: [500] }],
    ['a limit that is true', { limit: true }],
    ['a limit of another kind of number', { limit: 500n }],
    ['a number of chunks written as text', { maxChunks: '3' }],
    ['a number of chunks that is true', { maxChunks: true }],
    ['a number of chunks that is a list', { maxChunks: [3] }],
    ['a number of chunks that is an object', { limit: 500, maxChunks: {} }],
    ['options that cannot be read', unreadable],
    ['a limit that cannot be read', { limit: unreadable }],
  ];

  for (const [name, options] of failures) {
    it(`attaches the whole answer, without a summary, for ${name}`, () => {
      assert.deepEqual(safeAnswer(answer, untyped(options)), whole);
    });
  }

  it('plans as usual when the options are no object at all', () => {
    const usual = safeAnswer(answer);
    assert.equal(usual.kind, 'chunks');
    for (const options of [null, undefined, 7, 'limit', true]) {
      assert.deepEqual(safeAnswer(answer, untyped(options)), usual, String(options));
    }
  });

  it('never throws, whatever it is given', () => {
    const texts: unknown[] = [
      undefined,
      null,
      7,
      {},
      Symbol('x'),
      unreadable,
      '\uD800<!here>\uDFFF',
      '\0<!here>',
      '`'.repeat(30_000),
      '~'.repeat(30_000),
      '<!here>'.repeat(5000),
      `${'> '.repeat(3000)}<!here>`,
      `${'['.repeat(3000)}${'](x)'.repeat(3000)}`,
      `${'a'.repeat(100_000)}\`<!here>`,
      '\n'.repeat(50_000),
    ];
    const optionSets: unknown[] = [undefined, null, {}, { limit: MIN_CHUNK_LIMIT }, { limit: 3 }, unreadable];
    for (const text of texts) {
      for (const options of optionSets) {
        let result: SafeAnswer | undefined;
        assert.doesNotThrow(() => {
          result = safeAnswer(untyped(text), untyped(options));
        });
        assert.ok(result !== undefined);
        assertPostable(result, LONGEST_PIECE, 'odd input');
        if (result.kind === 'file') assert.equal(result.file.content, text);
      }
    }
  });
});

// ----------------------------------------------------------------------------- generated answers

/** mulberry32: small and the same on every machine, so a failing seed can be replayed. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

type Dice = {
  int(min: number, max: number): number;
  pick<Item>(items: readonly Item[]): Item;
  chance(probability: number): boolean;
};

function dice(seed: number): Dice {
  const next = seeded(seed);
  const int = (min: number, max: number): number => min + Math.floor(next() * (max - min + 1));
  return {
    int,
    pick: <Item>(items: readonly Item[]): Item => items[int(0, items.length - 1)] as Item,
    chance: (probability) => next() < probability,
  };
}

/** Every kind of token the chat service acts on. */
const TOKENS = [
  '<@U0000000001>',
  '<@U0000000002|someone>',
  '<!here>',
  '<!channel>',
  '<!everyone>',
  '<!subteam^S0000000001>',
  '<!subteam^S0000000001|@team>',
  '<#C0000000002>',
  '<#C0000000002|general>',
  '<https://evil.example|click here>',
  '<mailto:nobody@example.com|mail>',
  '<\\!here>',
] as const;

/** Links that hide where they lead, in Markdown's own syntax, and one that does not. */
const LINKS = [
  '[label](https://evil.example)',
  '![alt](https://example.com/x.png)',
  '[click][ref]',
  '[ref]: https://evil.example',
  '[https://example.com/p](https://example.com/p)',
] as const;

/** Ordinary words. None holds a backtick. */
const WORDS = [
  '결과',
  '입니다',
  'the',
  'value',
  'a < b && c > d',
  'Map<string, number>',
  '**bold**',
  '🙂',
  '👩‍💻',
  'https://example.com/a?b=1',
  '&lt;',
  '&amp;',
  '100%',
  '(note)',
  'x[0]',
] as const;

/** Halves of surrogate pairs, each on its own. */
const HALVES = ['\uD83D', '\uDE42', '\uD800', '\uDFFF'] as const;

/** Pieces that break the structure, and halves of surrogate pairs. */
const STRAY = [
  '`',
  '`',
  '``',
  '```',
  '~~~',
  '\\`',
  '\\',
  '<',
  '>',
  '[',
  ']',
  '](',
  ']:',
  '|',
  '<@',
  '<!',
  '<https:',
  '|label>',
  '\t',
  '\u00A0',
  '\r\n',
  '\n',
  '\n\n',
  '\n```\n',
  '\n~~~\n',
  '\n> ',
  '\n    ',
  '\n<div>\n',
  '\n|-|-|\n',
  ...HALVES,
] as const;

const INSIDE_CODE = [...TOKENS, ...LINKS, ...WORDS, ...HALVES] as const;

function codeSpan(roll: Dice): string {
  const ticks = roll.pick(['`', '`', '`', '``']);
  const inner = Array.from({ length: roll.int(1, 4) }, () => roll.pick(INSIDE_CODE)).join(' ');
  return `${ticks}${inner}${ticks}`;
}

function piece(roll: Dice): string {
  const kind = roll.int(0, 9);
  if (kind <= 2) return roll.pick(TOKENS);
  if (kind === 3) return roll.pick(LINKS);
  if (kind <= 5) return codeSpan(roll);
  if (kind === 6) return roll.pick(HALVES);
  return roll.pick(WORDS);
}

function words(roll: Dice, min: number, max: number): string {
  return Array.from({ length: roll.int(min, max) }, () => piece(roll)).join(' ');
}

/**
 * One line longer than `limit`: words, tokens and code spans that hold tokens, with spaces or as
 * one unbroken run, so that the split falls inside a span as often as outside.
 */
function longLine(roll: Dice, limit: number): string {
  const target = Math.floor(limit * (1.1 + roll.int(0, 25) / 10));
  const glue = roll.chance(0.7) ? ' ' : '';
  let line: string = roll.pick(WORDS);
  while (line.length <= target) line += glue + (roll.chance(0.5) ? codeSpan(roll) : piece(roll));
  return line;
}

/** A paragraph that ends a few characters before or after `limit`, in a code span that holds a token. */
function nearTheLimit(roll: Dice, limit: number): string {
  const tail = ` \`${roll.pick(TOKENS)} ${roll.pick(TOKENS)}\` 끝`;
  const length = Math.max(1, limit + roll.int(-4, 4) - tail.length);
  return `${roll.pick(['가', 'a', '🙂']).repeat(length).slice(0, length)}${tail}`;
}

/** A fenced block of either kind, closed or not, at any indentation, with tokens and long lines in it. */
function fence(roll: Dice, limit: number): string[] {
  const run = roll.pick(['```', '```', '~~~', '````', '~~~~']);
  const indent = ' '.repeat(roll.pick([0, 0, 0, 2, 4]));
  const info = roll.pick(['', '', 'ts', 'sh title', ' <!here>', `text ${'x'.repeat(Math.floor(limit / 4))}`]);
  // A backtick fence cannot carry a backtick in its info string; none of these has one.
  const lines = [indent + run + info];
  for (let remaining = roll.int(0, 8); remaining > 0; remaining -= 1) {
    const kind = roll.int(0, 7);
    if (kind === 0) lines.push('');
    else if (kind === 1) lines.push(indent + longLine(roll, limit));
    else if (kind === 2) lines.push(indent + roll.pick(['```', '~~~']) + roll.pick(['', 'js']));
    else lines.push(indent + words(roll, 1, 6));
  }
  if (roll.chance(0.7)) lines.push(indent + run);
  return lines;
}

function table(roll: Dice): string[] {
  const rows = Array.from(
    { length: roll.int(1, 5) },
    () => `| ${words(roll, 1, 3)} | ${words(roll, 1, 3)} |`,
  );
  return ['| 이름 | 값 |', '|---|---|', ...rows];
}

function quote(roll: Dice, limit: number): string[] {
  const inner = roll.chance(0.4) ? fence(roll, limit) : [words(roll, 1, 8), words(roll, 1, 8)];
  return inner.map((line) => `> ${line}`);
}

function list(roll: Dice, limit: number): string[] {
  const marker = roll.pick(['- ', '* ', '1. ']);
  const lines = Array.from({ length: roll.int(1, 4) }, () => marker + words(roll, 1, 6));
  if (roll.chance(0.4)) lines.push('', ...fence(roll, limit).map((line) => `   ${line}`));
  return lines;
}

function soup(roll: Dice): string[] {
  const material = [...TOKENS, ...LINKS, ...WORDS, ...STRAY, ' ', ' ', ' '];
  return [Array.from({ length: roll.int(1, 40) }, () => roll.pick(material)).join('')];
}

function block(roll: Dice, limit: number): string[] {
  const kind = roll.int(0, 13);
  if (kind <= 2) return Array.from({ length: roll.int(1, 4) }, () => words(roll, 1, 10));
  if (kind <= 5) return [longLine(roll, limit)];
  if (kind <= 7) return fence(roll, limit);
  if (kind === 8) return table(roll);
  if (kind === 9) return quote(roll, limit);
  if (kind === 10) return list(roll, limit);
  if (kind === 11) return [nearTheLimit(roll, limit)];
  return soup(roll);
}

/** An answer built from a seed out of everything hostile: the same seed always gives the same answer. */
function generateAnswer(seed: number, limit: number): string {
  const roll = dice(seed);
  let text: string = roll.pick(['', '', '\n', '  \n\n']);
  for (let remaining = roll.int(1, 7); remaining > 0; remaining -= 1) {
    text += block(roll, limit).join('\n');
    text += roll.pick(['\n', '\n\n', '\n\n', '\n\n', '\n \t\n', '\r\n\r\n']);
  }
  return roll.chance(0.5) ? text.trimEnd() : text;
}

/**
 * What must survive of a text, in order: the text without whitespace and without the characters
 * that neutralising adds or takes away. Those are the brackets of a link, the backslash, and an
 * angle bracket or the entity it is written as; the letters of the entities go with them, because
 * a line that has to be cut can be cut inside one, which leaves `&lt` in one chunk and `;` in the
 * next. Half of a surrogate pair on its own is read as the U+FFFD it is posted as.
 */
function essence(text: string): string {
  return text.toWellFormed().replace(/[\s[\]!\\<>&;ltg]/g, '');
}

/** Whether `needle` can be read off `haystack` from left to right, skipping characters of `haystack`. */
function isSubsequence(needle: string, haystack: string): boolean {
  let at = 0;
  for (let index = 0; index < haystack.length && at < needle.length; index += 1) {
    if (haystack.charCodeAt(index) === needle.charCodeAt(at)) at += 1;
  }
  return at === needle.length;
}

/** The procedure of the doc comment, step by step, to compare with what `safeAnswer` returns. */
function byTheBook(text: string, limit: number, maxChunks: number): SafeAnswer {
  const neutral = neutralizeMarkdown(text);
  const pieces = chunkMarkdown(neutral, limit).map((chunk) => neutralizeMarkdown(chunk));
  if (pieces.length <= maxChunks && pieces.every((chunk) => chunk.length <= limit)) {
    return { kind: 'chunks', chunks: pieces };
  }
  const plan = planAnswer(neutral, { limit, maxChunks: 0 });
  assert.ok(plan.kind === 'file');
  const summary = neutralizeMarkdown(plan.summary);
  return summary.length <= limit
    ? { kind: 'file', summary, file: fileOf(text) }
    : { kind: 'file', file: fileOf(text) };
}

type Stats = {
  chunkPlans: number;
  /** Answers with a piece that the second pass changed: the split had moved a token out of its code. */
  repaired: number;
  /** Chunk plans among them: the piece was changed and still fitted. */
  repairedAndPosted: number;
  /** Files of answers that would have fitted into the allowed number of messages. */
  outgrown: number;
  tooMany: number;
  summaries: number;
  summariesDropped: number;
};

function newStats(): Stats {
  return {
    chunkPlans: 0,
    repaired: 0,
    repairedAndPosted: 0,
    outgrown: 0,
    tooMany: 0,
    summaries: 0,
    summariesDropped: 0,
  };
}

/** Check every guarantee of `safeAnswer` for one answer. */
function assertGuarantees(text: string, limit: number, maxChunks: number, label: string, stats: Stats): void {
  let result: SafeAnswer | undefined;
  assert.doesNotThrow(() => {
    result = safeAnswer(text, { limit, maxChunks });
  }, label);
  assert.ok(result !== undefined, label);
  const effective = Math.min(limit, LONGEST_PIECE);

  if (text.trim() === '') {
    assert.deepEqual(result, { kind: 'empty' }, label);
    return;
  }
  assert.notEqual(result.kind, 'empty', `${label}: an answer with text in it is posted or attached`);
  assertPostable(result, effective, label);

  const split = chunkMarkdown(neutralizeMarkdown(text), effective);
  const repaired = split.some((chunk) => neutralizeMarkdown(chunk) !== chunk);
  if (repaired) stats.repaired += 1;

  if (result.kind === 'chunks') {
    stats.chunkPlans += 1;
    if (repaired) stats.repairedAndPosted += 1;
    assert.ok(result.chunks.length <= maxChunks, `${label}: ${result.chunks.length} chunks`);
    assert.ok(
      isSubsequence(essence(text), essence(result.chunks.join('\n'))),
      `${label}: text was dropped or moved`,
    );
  }
  if (result.kind === 'file') {
    assert.deepEqual(result.file, fileOf(text), `${label}: the file is not the answer as written`);
    if (split.length > maxChunks) stats.tooMany += 1;
    else stats.outgrown += 1;
    if (result.summary === undefined) stats.summariesDropped += 1;
    else stats.summaries += 1;
  }
  assert.deepEqual(result, byTheBook(text, effective, maxChunks), `${label}: not the documented procedure`);
}

const PROPERTY_LIMITS = [MIN_CHUNK_LIMIT, 40, 64, 64, 100, 100, 200, 200, 500] as const;
const PROPERTY_MAX_CHUNKS = [2, 3, 6, 12, 40, 40] as const;

describe('safeAnswer: generated answers', () => {
  it('generates the same answer from the same seed', () => {
    assert.equal(generateAnswer(7, 100), generateAnswer(7, 100));
    assert.notEqual(generateAnswer(7, 100), generateAnswer(8, 100));
  });

  it('holds every guarantee for 1,500 seeded answers built from hostile material', () => {
    const stats = newStats();
    for (let seed = 1; seed <= 1500; seed += 1) {
      const limit = PROPERTY_LIMITS[seed % PROPERTY_LIMITS.length] ?? 100;
      const maxChunks = PROPERTY_MAX_CHUNKS[seed % PROPERTY_MAX_CHUNKS.length] ?? 3;
      const text = generateAnswer(seed, limit);
      assertGuarantees(text, limit, maxChunks, `seed ${seed}, limit ${limit}, ${maxChunks} chunks`, stats);
    }
    // The property means little unless the answers reach the hard cases.
    assert.ok(stats.chunkPlans > 300, `only ${stats.chunkPlans} chunk plans`);
    assert.ok(stats.repaired > 600, `only ${stats.repaired} answers had a piece the second pass changed`);
    assert.ok(stats.repairedAndPosted > 60, `only ${stats.repairedAndPosted} of them were posted as chunks`);
    assert.ok(stats.outgrown > 150, `only ${stats.outgrown} answers became a file because a chunk grew`);
    assert.ok(stats.tooMany > 500, `only ${stats.tooMany} answers needed too many messages`);
    assert.ok(stats.summaries > 500, `only ${stats.summaries} summaries`);
    assert.ok(stats.summariesDropped > 100, `only ${stats.summariesDropped} summaries were dropped`);
  });

  it('holds every guarantee for long answers at the default limit', () => {
    const stats = newStats();
    for (let seed = 1; seed <= 40; seed += 1) {
      const roll = dice(seed * 104_729);
      const lines = Array.from({ length: roll.int(1, 4) }, () => longLine(roll, DEFAULT_CHUNK_LIMIT * 0.6));
      const text = lines.join(roll.pick(['\n', '\n\n', ' ']));
      assertGuarantees(text, DEFAULT_CHUNK_LIMIT, DEFAULT_MAX_CHUNKS, `seed ${seed}`, stats);
      assertGuarantees(
        text,
        MARKDOWN_LIMIT,
        DEFAULT_MAX_CHUNKS,
        `seed ${seed}, a limit to be lowered`,
        stats,
      );
    }
    assert.ok(stats.chunkPlans > 20, `only ${stats.chunkPlans} chunk plans`);
    assert.ok(stats.repaired > 20, `only ${stats.repaired} answers had a piece the second pass changed`);
  });

  it('posts no live token outside code when the split falls inside code spans', () => {
    // One line of words and single-backtick spans that hold tokens: where a cut falls inside a
    // span, a reader that knows nothing of `neutralizeMarkdown` finds the tokens in the prose.
    const spanWords = [...TOKENS, ...WORDS.filter((word) => !word.includes('<'))];
    let cutSpans = 0;
    for (let seed = 1; seed <= 600; seed += 1) {
      const roll = dice(seed * 7919);
      const limit = roll.pick([64, 100, 160]);
      const target = limit * roll.int(2, 5);
      let text: string = roll.pick(['결과', 'the value']);
      while (text.length < target) {
        const inner = Array.from({ length: roll.int(1, 5) }, () => roll.pick(spanWords)).join(' ');
        text += ` ${roll.chance(0.6) ? `\`${inner}\`` : roll.pick(['결과', 'the value', '입니다', '100%'])}`;
      }
      const label = `seed ${seed}, limit ${limit}: ${JSON.stringify(text)}`;
      assert.equal(neutralizeMarkdown(text), text, `${label}: every token is inside a span`);

      const split = chunkMarkdown(text, limit);
      const exposed = split.some((chunk) => proseOutsideSpans(chunk).some((prose) => LIVE_TOKEN.test(prose)));
      if (exposed) cutSpans += 1;

      const result = safeAnswer(text, { limit, maxChunks: roll.pick([2, 6, 6, 12]) });
      assertPostable(result, limit, label);
      assertNoLiveToken(result, label);
    }
    assert.ok(cutSpans > 400, `the split exposed a token in only ${cutSpans} answers`);
  });

  it('posts no live token outside code when the split falls inside fenced blocks', () => {
    // One fenced block of either kind whose lines hold tokens. A fence line longer than a quarter
    // of the limit is text to the chunker, which then opens no block in the next message: there a
    // reader that knows nothing of `neutralizeMarkdown` finds the rest of the block as prose.
    const blockWords = [...TOKENS, ...WORDS.filter((word) => !word.includes('<'))];
    let cutBlocks = 0;
    for (let seed = 1; seed <= 400; seed += 1) {
      const roll = dice(seed * 6151);
      const limit = roll.pick([64, 100, 160]);
      const run = roll.pick(['```', '~~~', '````', '~~~~']);
      const long = `text ${'x'.repeat(Math.floor(limit / 4))}`;
      const info = roll.pick(['', 'ts', long, long]);
      const code = Array.from({ length: roll.int(3, 12) }, () =>
        Array.from({ length: roll.int(1, 3) }, () => roll.pick(blockWords)).join(' '),
      );
      const text = [run + info, ...code, ...(roll.chance(0.7) ? [run] : [])].join('\n');
      const label = `seed ${seed}, limit ${limit}: ${JSON.stringify(text)}`;
      assert.equal(neutralizeMarkdown(text), text, `${label}: every token is inside the block`);

      const split = chunkMarkdown(text, limit);
      const exposed = split.some((chunk) =>
        proseOutsideFences(chunk).some((prose) => LIVE_TOKEN.test(prose)),
      );
      if (exposed) cutBlocks += 1;

      const result = safeAnswer(text, { limit, maxChunks: roll.pick([2, 6, 12, 40]) });
      assertPostable(result, limit, label);
      for (const piece of piecesOf(result)) {
        for (const prose of proseOutsideFences(piece)) {
          assert.doesNotMatch(
            prose,
            LIVE_TOKEN,
            `${label}: a live token outside code in ${JSON.stringify(piece)}`,
          );
        }
      }
    }
    assert.ok(cutBlocks > 150, `the split exposed a token in only ${cutBlocks} answers`);
  });

  it('checks with a reader that can tell the difference', () => {
    assert.deepEqual(proseOutsideFences('a\n```ts\n<!here>\n```\nb'), ['a', 'ts', 'b']);
    assert.deepEqual(proseOutsideFences('<!here>\n~~~\n```\n<!here>'), ['<!here>', '']);
    assert.deepEqual(proseOutsideFences('````\n```\n<!here>\n````` \n<!here>'), ['', '<!here>']);
    assert.deepEqual(proseOutsideFences('```\n~~~\n``` x\n<!here>\n```\n<!here>'), ['', '<!here>']);
    assert.deepEqual(proseOutsideSpans('a `<!here>` b'), ['a ', ' b']);
    assert.deepEqual(proseOutsideSpans('a `x` b `<!here> c'), ['a ', ' b ', '<!here> c']);
    assert.deepEqual(proseOutsideSpans('<!here> x` b'), ['<!here> x', ' b']);
    assert.throws(
      () => assertNoLiveToken({ kind: 'chunks', chunks: ['fine `<!here>`', 'tail <!here>` end'] }, 'x'),
      /a live token outside code/,
    );
    assert.doesNotThrow(() =>
      assertNoLiveToken({ kind: 'chunks', chunks: ['`<!here>` &lt;!here&gt;'] }, 'x'),
    );
    assert.throws(() => assertPostable({ kind: 'chunks', chunks: ['<!here>'] }, 100, 'x'), /changes it/);
    assert.throws(() => assertPostable({ kind: 'chunks', chunks: ['가'.repeat(101)] }, 100, 'x'), /exceed/);
    assert.throws(() => assertPostable({ kind: 'chunks', chunks: [' \n'] }, 100, 'x'), /blank/);
    assert.throws(() => assertPostable({ kind: 'chunks', chunks: [] }, 100, 'x'), /without chunks/);
    assert.ok(isSubsequence(essence('a <!here> [b](c)'), essence('a &lt;!here&gt;\n```\nb (c)')));
    assert.ok(!isSubsequence(essence('a <!here> b'), essence('a &lt;!here&gt;')));
    assert.ok(!isSubsequence(essence('ab'), essence('ba')));
  });
});

// ----------------------------------------------------------------------------- text in front of a piece

/** The mention of an owner, as it is put in front of the first message of an answer. */
const MENTION = mentionPrefix('U0000000001');

/** What the bridge puts in front of an answer: a mention, a note that the start is missing, or both. */
const FRONTS: readonly string[] = [
  MENTION,
  answerCutNote(1234),
  `${answerCutNote(1234)}\n\n${MENTION}`,
  `${MENTION}\n\n${answerCutNote(1234)}`,
];

/**
 * Whether `piece` reads behind `front` and `gap` as it does alone: neutralising the whole message
 * leaves the piece as it is. The mention is made inert by that, like any token; in a real message
 * it is added after the text was made safe.
 */
function readsAsAlone(front: string, gap: string, piece: string): boolean {
  return neutralizeMarkdown(`${front}${gap}${piece}`) === `${neutralizeMarkdown(front)}${gap}${piece}`;
}

describe('safeAnswer: text of the bridge in front of a piece', () => {
  it('needs a blank line behind a mention when the piece begins with a numbered code block', () => {
    const result = safeAnswer('2. ```\n   notify <!channel>\n   ```');
    assert.ok(result.kind === 'chunks' && result.chunks.length === 1, result.kind);
    const [piece = ''] = result.chunks;
    assertPostable(result, DEFAULT_CHUNK_LIMIT, 'a numbered code block');
    assert.ok(piece.includes('notify <!channel>'), 'alone, the token is in the code block of a list item');

    // Right under a line of text `2.` starts no list item, so no block opens and the token is prose.
    assert.ok(!readsAsAlone(MENTION, '\n', piece));
    assert.ok(neutralizeMarkdown(`${MENTION}\n${piece}`).includes('notify &lt;!channel&gt;'));
    // Behind a blank line the piece is the list item it is alone.
    assert.ok(readsAsAlone(MENTION, '\n\n', piece));
  });

  it('needs a line of its own for a mention when the piece begins with a fence', () => {
    const answer = '```\nnotify <!channel>\n```';
    assert.deepEqual(safeAnswer(answer), { kind: 'chunks', chunks: [answer] });

    // With text in front of it on its line the fence opens no block, and the token is prose.
    assert.ok(!readsAsAlone(MENTION, ' ', answer));
    assert.ok(neutralizeMarkdown(`${MENTION} ${answer}`).includes('notify &lt;!channel&gt;'));
    assert.ok(readsAsAlone(MENTION, '\n\n', answer));
  });

  it('keeps every piece of the generated answers as it is behind a blank line', () => {
    for (const front of FRONTS) {
      const words = front.replace(MENTION, '멘션');
      assert.equal(neutralizeMarkdown(words), words, 'the text in front holds no token but the mention');
    }
    let pieces = 0;
    let withCode = 0;
    for (let seed = 1; seed <= 1500; seed += 1) {
      const limit = PROPERTY_LIMITS[seed % PROPERTY_LIMITS.length] ?? 100;
      const maxChunks = PROPERTY_MAX_CHUNKS[seed % PROPERTY_MAX_CHUNKS.length] ?? 3;
      const result = safeAnswer(generateAnswer(seed, limit), { limit, maxChunks });
      for (const piece of piecesOf(result)) {
        pieces += 1;
        // A token that is still written with its bracket stands in code: the piece is a fixed point.
        if (LIVE_TOKEN.test(piece)) withCode += 1;
        for (const front of FRONTS) {
          assert.ok(
            readsAsAlone(front, '\n\n', piece),
            `seed ${seed}: ${JSON.stringify(piece)} behind ${JSON.stringify(front)}`,
          );
        }
      }
    }
    // The property means little unless the pieces hold code with tokens in it.
    assert.ok(pieces > 2000, `only ${pieces} pieces`);
    assert.ok(withCode > 300, `only ${withCode} pieces held a token in code`);
  });

  it('keeps pieces that begin with a numbered code block as they are behind a blank line (seeded)', () => {
    let exposedUnderALine = 0;
    for (let seed = 1; seed <= 300; seed += 1) {
      const roll = dice(seed * 31);
      const run = roll.pick(['```', '~~~', '````']);
      const marker = `${roll.pick(['2', '3', '7', '10'])}${roll.pick(['.', ')'])} `;
      const indent = ' '.repeat(marker.length);
      const code = Array.from(
        { length: roll.int(1, 4) },
        () => indent + Array.from({ length: roll.int(1, 4) }, () => roll.pick(TOKENS)).join(' '),
      );
      const answer = [`${marker}${run}${roll.pick(['', 'ts'])}`, ...code, indent + run].join('\n');
      const label = `seed ${seed}: ${JSON.stringify(answer)}`;

      const result = safeAnswer(answer);
      assertPostable(result, DEFAULT_CHUNK_LIMIT, label);
      assert.ok(result.kind === 'chunks' && result.chunks.length === 1, label);
      const [piece = ''] = result.chunks;
      assert.ok(piece.startsWith(answer), `${label}: alone, the block is code and left as it is`);
      for (const front of FRONTS) assert.ok(readsAsAlone(front, '\n\n', piece), label);
      if (!readsAsAlone(MENTION, '\n', piece)) exposedUnderALine += 1;
    }
    // The blank line is what the property is about: one line break exposes every one of these.
    assert.equal(exposedUnderALine, 300);
  });
});
