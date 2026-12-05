import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  ANSWER_FILE_NAME,
  chunkMarkdown,
  chunkSpans,
  DEFAULT_CHUNK_LIMIT,
  DEFAULT_MAX_CHUNKS,
  MIN_CHUNK_LIMIT,
  planAnswer,
} from '../../src/core/chunk.ts';
import { MARKDOWN_LIMIT } from '../../src/core/types.ts';

// ----------------------------------------------------------------------------- an independent reader of fences

/**
 * The tests do not trust the chunker's own idea of where a code block starts and ends. This reads
 * fences again, written differently (no shared pattern), and every claim is checked against it.
 */
type OpenFence = { open: string; close: string; char: string; size: number; width: number };
type SeenLine = {
  start: number;
  text: string;
  before: OpenFence | undefined;
  after: OpenFence | undefined;
};

/** Columns of leading whitespace, with tab stops every four columns. */
function widthOf(indent: string): number {
  return [...indent].reduce(
    (width, char) => (char === '\t' ? (Math.floor(width / 4) + 1) * 4 : width + 1),
    0,
  );
}

function readFences(text: string): SeenLine[] {
  const seen: SeenLine[] = [];
  let fence: OpenFence | undefined;
  let start = 0;
  for (const line of text.split('\n')) {
    const before = fence;
    const body = line.replace(/^[ \t]+/, '');
    const indent = line.slice(0, line.length - body.length);
    const char = body.charAt(0);
    let size = 0;
    if (char === '`' || char === '~') {
      while (body.charAt(size) === char) size += 1;
    }
    const rest = body.slice(size);
    if (size >= 3 && fence === undefined) {
      const inlineCode = char === '`' && rest.includes('`');
      if (!inlineCode) {
        fence = {
          open: line.trimEnd(),
          close: indent + char.repeat(size),
          char,
          size,
          width: widthOf(indent),
        };
      }
    } else if (size >= 3 && fence !== undefined) {
      const tooDeep = widthOf(indent) - fence.width > 3;
      if (char === fence.char && size >= fence.size && rest.trim() === '' && !tooDeep) fence = undefined;
    }
    seen.push({ start, text: line, before, after: fence });
    start += line.length + 1;
  }
  return seen;
}

function lineAt(lines: readonly SeenLine[], offset: number): SeenLine {
  const line = lines.findLast((candidate) => candidate.start <= offset);
  assert.ok(line, `no line at offset ${offset}`);
  return line;
}

function isBalanced(chunk: string): boolean {
  return readFences(chunk).at(-1)?.after === undefined;
}

/** The text without fence lines and without whitespace: what must survive chunking, in order. */
function essence(text: string): string {
  return text
    .split('\n')
    .filter((line) => !/^[ \t]*(?:`{3,}|~{3,})/.test(line))
    .join('')
    .replace(/\s+/g, '');
}

type Stats = { chunks: number; reopened: number; cutLines: number };

/**
 * Check every general guarantee of `chunkMarkdown` for one text and limit. Returns the chunks.
 * The text must stay inside the documented limits: no fence line longer than a quarter of the
 * limit, no over-long line that begins with a run of three backticks or tildes, and no such run
 * longer than a chunk.
 */
function assertInvariants(text: string, limit: number, label: string, stats?: Stats): string[] {
  const chunks = chunkMarkdown(text, limit);
  const spans = chunkSpans(text, limit);
  const lines = readFences(text);
  assert.equal(spans.length, chunks.length, `${label}: spans and chunks differ in number`);
  let previousEnd = 0;
  for (const [index, span] of spans.entries()) {
    const where = `${label}, chunk ${index + 1}/${chunks.length}`;
    const chunk = chunks[index] ?? '';
    const body = text.slice(span.start, span.end);
    const gap = text.slice(previousEnd, span.start);

    assert.ok(chunk.length <= limit, `${where}: ${chunk.length} code units exceed ${limit}`);
    assert.notEqual(body.trim(), '', `${where}: holds no text of the original`);
    assert.ok(span.start >= previousEnd, `${where}: out of order`);
    assert.equal(gap.trim(), '', `${where}: text was dropped before the chunk`);
    assert.equal(chunk, [span.reopen, body, span.close].filter((part) => part !== '').join('\n'), where);
    assert.ok(chunk.isWellFormed(), `${where}: a surrogate pair was split`);

    const first = lineAt(lines, span.start);
    const last = lineAt(lines, span.end - 1);
    assert.equal(span.reopen, first.before?.open ?? '', `${where}: wrong fence re-opened`);
    assert.equal(span.close, last.after?.close ?? '', `${where}: wrong closing fence`);
    assert.ok(isBalanced(chunk), `${where}: unbalanced code fence`);

    const cutInsideLine = index > 0 && !gap.includes('\n');
    if (cutInsideLine) {
      const overhead =
        (first.before ? first.before.open.length + 1 : 0) + (first.after ? first.after.close.length + 1 : 0);
      assert.ok(first.text.length > limit - overhead, `${where}: cut a line that fits in a chunk`);
    }
    assert.deepEqual(chunkMarkdown(chunk, limit), [chunk], `${where}: chunking a chunk changes it`);

    if (stats !== undefined) {
      stats.chunks += 1;
      if (span.reopen !== '') stats.reopened += 1;
      if (cutInsideLine) stats.cutLines += 1;
    }
    previousEnd = span.end;
  }
  assert.equal(text.slice(previousEnd).trim(), '', `${label}: text was dropped at the end`);
  assert.equal(essence(chunks.join('\n')), essence(text), `${label}: joined chunks differ from the original`);
  return chunks;
}

// ----------------------------------------------------------------------------- corpus

const numbered = (count: number, make: (index: number) => string): string[] =>
  Array.from({ length: count }, (_, index) => make(index + 1));

const KOREAN_PROSE = numbered(150, (n) =>
  [
    `${n}번째 문단입니다. 브리지는 슬랙 스레드 하나를 작업 하나로 다루고, 답글을 받으면 같은 세션에 이어서 전달합니다.`,
    '설정 파일에는 비밀값을 넣지 않고, 토큰은 권한을 제한한 별도 파일에 둡니다. 긴 답변은 문단 경계에서 나눕니다.',
  ].join('\n'),
).join('\n\n');

const MIXED_EMOJI = numbered(120, (n) =>
  [
    `단계 ${n} 완료 🎉 배포 준비 🚀 담당 👩‍💻 가족 👨‍👩‍👧‍👦 국기 🇰🇷 손 👍🏽 하트 ❤️`,
    `- 확인 ✅ 경고 ⚠️ 실패 ❌ naïve café 𝒳 ${'🙂'.repeat(n % 7)}`,
  ].join('\n'),
).join('\n\n');

const NESTED_FENCES = numbered(40, (n) =>
  [
    `## 예제 ${n}`,
    '',
    '````markdown',
    '바깥 블록 안의 설명입니다.',
    '',
    '```js',
    `const inner${n} = ${n};`,
    '```',
    '',
    '~~~',
    'tilde inside backticks',
    '~~~',
    '````',
    '',
    '~~~~python',
    `def f${n}():`,
    '    """```"""',
    "    return '```'",
    '',
    '```',
    'not a closing fence for tildes',
    '~~~~',
    '',
    '1. 목록 안의 코드:',
    '',
    '    ```bash',
    '    npm install',
    '',
    `    npm test -- --case ${n}`,
    '    ```',
    '',
    '2. 다음 단계로 넘어갑니다.',
  ].join('\n'),
).join('\n\n');

const SINGLE_LINE = '가나다라마바사아자차'.repeat(3000);

const TABLE_ROWS = numbered(
  400,
  (n) => `| 항목 ${n} | ${'값'.repeat((n % 9) + 1)} | ${n * 37} | 비고 ${n} |`,
);
const TABLES = [
  '결과 표입니다.',
  '',
  '| 이름 | 값 | 수치 | 비고 |',
  '|---|---|---|---|',
  ...TABLE_ROWS,
  '',
  '표 끝.',
].join('\n');

const GIANT_CODE_BLOCK = [
  '```ts',
  ...numbered(1500, (n) =>
    n % 25 === 0 ? '' : `  export const value${n} = compute(${n}, '${'x'.repeat(n % 13)}');`,
  ),
  '```',
].join('\n');

const CORPUS: readonly { name: string; text: string }[] = [
  { name: 'Korean prose', text: KOREAN_PROSE },
  { name: 'mixed emoji', text: MIXED_EMOJI },
  { name: 'nested fences', text: NESTED_FENCES },
  { name: 'a 30,000-character single line', text: SINGLE_LINE },
  { name: 'tables', text: TABLES },
  { name: 'one giant code block', text: GIANT_CODE_BLOCK },
];

const LIMITS = [DEFAULT_CHUNK_LIMIT, 4000, 701, 120] as const;

function eachCase(run: (name: string, text: string, limit: number) => void): void {
  for (const { name, text } of CORPUS) {
    for (const limit of LIMITS) run(`${name} at ${limit}`, text, limit);
  }
}

// ----------------------------------------------------------------------------- basics

describe('chunkMarkdown: basics', () => {
  it('returns no chunks for blank text', () => {
    for (const text of ['', ' ', '\n\n', ' \t\n  \n\r\n']) {
      assert.deepEqual(chunkMarkdown(text), [], JSON.stringify(text));
      assert.deepEqual(chunkSpans(text), [], JSON.stringify(text));
    }
  });

  it('returns a short text as one chunk without the blank lines around it', () => {
    assert.deepEqual(chunkMarkdown('\n\n안녕하세요.\n\n두 번째 문단.\n\n'), ['안녕하세요.\n\n두 번째 문단.']);
  });

  it('keeps the indentation of the line a chunk starts with', () => {
    assert.deepEqual(chunkMarkdown('\n    indented code\n    more'), ['    indented code\n    more']);
    const chunks = chunkMarkdown('first line here\n  - nested item one\n  - nested item two', 36);
    assert.deepEqual(chunks, ['first line here\n  - nested item one', '  - nested item two']);
  });

  it('defaults to a limit below what one chat message accepts', () => {
    assert.equal(DEFAULT_CHUNK_LIMIT, 11_500);
    assert.ok(DEFAULT_CHUNK_LIMIT < MARKDOWN_LIMIT);
    const chunks = chunkMarkdown('가'.repeat(DEFAULT_CHUNK_LIMIT + 1));
    assert.deepEqual(
      chunks.map((chunk) => chunk.length),
      [DEFAULT_CHUNK_LIMIT, 1],
    );
  });

  it('rejects a limit that leaves no room for content', () => {
    for (const limit of [0, -1, MIN_CHUNK_LIMIT - 1, 20.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => chunkMarkdown('text', limit), RangeError, String(limit));
      assert.throws(() => planAnswer('text', { limit }), RangeError, String(limit));
    }
    assert.deepEqual(chunkMarkdown('text', MIN_CHUNK_LIMIT), ['text']);
  });
});

// ----------------------------------------------------------------------------- size, order, round trip

describe('chunkMarkdown: size, order and round trip', () => {
  it('keeps every chunk within the limit, counted in UTF-16 code units', () => {
    eachCase((name, text, limit) => {
      const chunks = chunkMarkdown(text, limit);
      assert.ok(chunks.length > 1, `${name}: expected the text to be split`);
      for (const chunk of chunks) assert.ok(chunk.length <= limit, `${name}: ${chunk.length}`);
    });
  });

  it('never returns an empty or blank chunk', () => {
    eachCase((name, text, limit) => {
      for (const chunk of chunkMarkdown(text, limit)) assert.notEqual(chunk.trim(), '', name);
    });
  });

  it('preserves the order of the text', () => {
    const text = numbered(300, (n) => `문장 번호 ${n}.`).join('\n');
    const seen = chunkMarkdown(text, 200)
      .join('\n')
      .match(/번호 \d+/g);
    assert.deepEqual(
      seen,
      numbered(300, (n) => `번호 ${n}`),
    );
  });

  it('loses nothing but the whitespace between two chunks', () => {
    eachCase((name, text, limit) => {
      const spans = chunkSpans(text, limit);
      let previousEnd = 0;
      for (const span of spans) {
        assert.equal(text.slice(previousEnd, span.start).trim(), '', name);
        previousEnd = span.end;
      }
      assert.equal(text.slice(previousEnd).trim(), '', name);
      assert.equal(essence(chunkMarkdown(text, limit).join('\n')), essence(text), name);
    });
  });

  it('holds every guarantee over the corpus', () => {
    eachCase((name, text, limit) => {
      assertInvariants(text, limit, name);
    });
  });

  it('drops whitespace-only lines of any length at a boundary instead of sending them', () => {
    const text = `first paragraph\n${' '.repeat(500)}\nsecond paragraph`;
    assert.deepEqual(chunkMarkdown(text, 40), ['first paragraph', 'second paragraph']);
  });

  it('keeps Windows line endings inside a chunk and drops them at its edges', () => {
    const chunks = chunkMarkdown('line one\r\nline two\r\n\r\nline three\r\nline four\r\n', 24);
    assert.deepEqual(chunks, ['line one\r\nline two', 'line three\r\nline four']);
  });
});

// ----------------------------------------------------------------------------- characters

describe('chunkMarkdown: characters', () => {
  it('never splits a surrogate pair', () => {
    const text = '🙂'.repeat(5000);
    for (const limit of [16, 17, 31, 100, 101]) {
      const chunks = chunkMarkdown(text, limit);
      assert.equal(chunks.join(''), text, String(limit));
      for (const chunk of chunks) assert.ok(chunk.isWellFormed(), `limit ${limit}`);
      // A limit that would end between the two halves of a pair gives one code unit back.
      for (const chunk of chunks.slice(0, -1))
        assert.equal(chunk.length, limit - (limit % 2), `limit ${limit}`);
    }
  });

  it('keeps surrogate pairs whole even inside a character too long to keep whole', () => {
    // One letter followed by 2,000 variation selectors (each a surrogate pair) is a single character.
    const text = `a${'\u{E0100}'.repeat(2000)}`;
    for (const limit of [16, 17, 64, 65]) {
      const chunks = chunkMarkdown(text, limit);
      assert.equal(chunks.join(''), text, String(limit));
      for (const chunk of chunks) assert.ok(chunk.isWellFormed() && chunk.length <= limit, `limit ${limit}`);
    }
  });

  it('keeps an emoji joined from several code points whole', () => {
    const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}';
    assert.equal(family.length, 11);
    for (const limit of [40, 57, 100]) {
      const chunks = chunkMarkdown(family.repeat(200), limit);
      assert.equal(chunks.join(''), family.repeat(200));
      for (const chunk of chunks) assert.equal(chunk.length % family.length, 0, `limit ${limit}`);
    }
  });

  it('counts the limit in code units, not characters', () => {
    const chunks = chunkMarkdown('🙂'.repeat(40), 20);
    assert.deepEqual(
      chunks.map((chunk) => chunk.length),
      [20, 20, 20, 20],
    );
  });
});

// ----------------------------------------------------------------------------- where a chunk ends

describe('chunkMarkdown: where a chunk ends', () => {
  const line = (name: string): string => `${name} ${'.'.repeat(29 - name.length)}`;

  it('prefers a blank line to a line break', () => {
    const paragraphs = ['a', 'b', 'c'].map((p) => `${line(`${p}1`)}\n${line(`${p}2`)}`);
    // Three lines fit in 100, but the paragraph break after two lines is the better place.
    assert.deepEqual(chunkMarkdown(paragraphs.join('\n\n'), 100), paragraphs);
  });

  it('ends at a line break when there is no blank line', () => {
    const lines = numbered(6, (n) => line(`line${n}`));
    assert.deepEqual(chunkMarkdown(lines.join('\n'), 100), [
      lines.slice(0, 3).join('\n'),
      lines.slice(3).join('\n'),
    ]);
  });

  it('cuts a line only when it cannot fit in a chunk of its own', () => {
    const fits = 'x'.repeat(100);
    assert.deepEqual(chunkMarkdown(`short line\n${fits}\nshort again`, 100), [
      'short line',
      fits,
      'short again',
    ]);

    const tooLong = 'y'.repeat(250);
    assert.deepEqual(
      chunkMarkdown(tooLong, 100).map((chunk) => chunk.length),
      [100, 100, 50],
    );
  });

  it('tops a chunk up with the head of a line that has to be cut anyway', () => {
    const chunks = chunkMarkdown(`short line\n${'y'.repeat(250)}`, 100);
    assert.deepEqual(chunks, [`short line\n${'y'.repeat(89)}`, 'y'.repeat(100), 'y'.repeat(61)]);
  });

  it('starts an over-long line in a new chunk when the current one is already half full', () => {
    const chunks = chunkMarkdown(`${'a'.repeat(60)}\n${'y'.repeat(250)}`, 100);
    assert.deepEqual(chunks, ['a'.repeat(60), 'y'.repeat(100), 'y'.repeat(100), 'y'.repeat(50)]);
  });

  it('cuts an over-long line at a space when there is one', () => {
    const chunks = chunkMarkdown(numbered(200, (n) => `단어${n}`).join(' '), 60);
    assert.ok(chunks.length > 10);
    for (const chunk of chunks) assert.match(chunk, /^단어\d+( 단어\d+)*$/);
    assert.equal(chunks.join(' '), numbered(200, (n) => `단어${n}`).join(' '));
  });

  it('drops every space around the place where a line is cut', () => {
    const text = `${'a'.repeat(30)}${' '.repeat(10)}${'b'.repeat(30)}`;
    assert.deepEqual(chunkMarkdown(text, 36), ['a'.repeat(30), 'b'.repeat(30)]);
  });

  it('drops the indentation of a line that has to be cut, so that no piece of it is blank', () => {
    const text = `${' '.repeat(100)}${'x'.repeat(100)}`;
    assert.deepEqual(chunkMarkdown(text, 50), ['x'.repeat(50), 'x'.repeat(50)]);
    assert.deepEqual(chunkMarkdown(`~~~\nfirst\n${text}\n~~~`, 50), [
      '~~~\nfirst\n~~~',
      `~~~\n${'x'.repeat(42)}\n~~~`,
      `~~~\n${'x'.repeat(42)}\n~~~`,
      `~~~\n${'x'.repeat(16)}\n~~~`,
    ]);
  });

  it('prefers a blank line inside a code block to another line of the block', () => {
    const code = (n: string): string => `line ${n} of the code`;
    const text = ['```', code('1'), code('2'), '', code('3'), code('4'), code('5'), '```'].join('\n');
    assert.deepEqual(chunkMarkdown(text, 80), [
      ['```', code('1'), code('2'), '```'].join('\n'),
      ['```', code('3'), code('4'), code('5'), '```'].join('\n'),
    ]);
  });

  it('does not leave a chunk nearly empty for the sake of a paragraph break', () => {
    const body = numbered(8, (n) => line(`body${n}`)).join('\n');
    const chunks = chunkMarkdown(`intro\n\n${body}`, 100);
    assert.deepEqual(chunks, [
      `intro\n\n${line('body1')}\n${line('body2')}\n${line('body3')}`,
      `${line('body4')}\n${line('body5')}\n${line('body6')}`,
      `${line('body7')}\n${line('body8')}`,
    ]);
  });

  it('moves a code block that fits to the next chunk instead of splitting it', () => {
    const prose = 'prose '.repeat(11).trim();
    const code = '```\ncode line one\n\ncode line two\n```';
    assert.deepEqual(chunkMarkdown(`${prose}\n\n${code}`, 100), [prose, code]);
    // Without a blank line before the fence, the line break outside the code is still preferred.
    assert.deepEqual(chunkMarkdown(`${prose}\n${code}`, 100), [prose, code]);
  });

  it('does not strand a heading at the bottom of a chunk', () => {
    const first = 'first paragraph line one\nfirst paragraph line two';
    const second = '## Heading\n\nsecond paragraph line one\nsecond paragraph line two';
    assert.deepEqual(chunkMarkdown(`${first}\n\n${second}`, 72), [first, second]);
  });
});

// ----------------------------------------------------------------------------- fences

describe('chunkMarkdown: code fences', () => {
  const cases: readonly { name: string; text: string; limit: number; chunks: string[] }[] = [
    {
      name: 'a backtick fence is closed and re-opened with its info string',
      text: '설명입니다.\n\n```ts title\nconst a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\n```\n\n끝.',
      limit: 50,
      chunks: [
        '설명입니다.\n\n```ts title\nconst a = 1;\nconst b = 2;\n```',
        '```ts title\nconst c = 3;\nconst d = 4;\n```\n\n끝.',
      ],
    },
    {
      name: 'a tilde fence',
      text: '~~~sh\necho one\necho two\necho three\necho four\n~~~',
      limit: 32,
      chunks: ['~~~sh\necho one\necho two\n~~~', '~~~sh\necho three\necho four\n~~~'],
    },
    {
      name: 'a fence of four backticks holding a shorter fence as content',
      text: '````md\n```js\nlet x = 1;\n```\ntext inside the outer block\n````\nafter',
      limit: 40,
      chunks: ['````md\n```js\nlet x = 1;\n```\n````', '````md\ntext inside the outer block\n````', 'after'],
    },
    {
      name: 'a tilde fence holding a backtick fence as content',
      text: '~~~\n```\ninner\n```\nstill tilde\nmore tilde\n~~~',
      limit: 30,
      chunks: ['~~~\n```\ninner\n```\n~~~', '~~~\nstill tilde\nmore tilde\n~~~'],
    },
    {
      name: 'an indented fence inside a list keeps its indentation on both added lines',
      text: '1. 설치:\n\n    ```bash\n    npm install\n    npm test\n    npm run lint\n    ```\n\n2. 끝',
      limit: 44,
      chunks: [
        '1. 설치:\n\n    ```bash\n    npm install\n    ```',
        '    ```bash\n    npm test\n    ```',
        '    ```bash\n    npm run lint\n    ```\n\n2. 끝',
      ],
    },
    {
      name: 'a fence left open at the end of the answer is closed',
      text: '```py\nprint(1)\nprint(2)\nprint(3)',
      limit: 28,
      chunks: ['```py\nprint(1)\nprint(2)\n```', '```py\nprint(3)\n```'],
    },
    {
      name: 'only a fence of the same character, at least as long and without text closes a block',
      text: '````\ncode a\n```\ncode b\n~~~~\ncode c\n````x\ncode d\n`````\nafter the block',
      limit: 40,
      chunks: [
        '````\ncode a\n```\ncode b\n~~~~\ncode c\n````',
        '````\n````x\ncode d\n`````\nafter the block',
      ],
    },
    {
      name: 'three backticks followed by more backticks on the line are inline code, not a fence',
      text: '```a``` b\nline two is here\nline three is here\nline four is here',
      limit: 40,
      chunks: ['```a``` b\nline two is here', 'line three is here\nline four is here'],
    },
    {
      name: 'a chunk that is far from full still does not end with an empty code block',
      text: `short\n\`\`\`js\n${'c'.repeat(45)}\n\`\`\``,
      limit: 60,
      chunks: ['short', `\`\`\`js\n${'c'.repeat(45)}\n\`\`\``],
    },
    {
      name: 'no empty code block is left at the bottom of a chunk',
      text: 'prose line number one.\nprose line number two.\n```js\nconst value = 1;\nconst other = 2;\n```',
      limit: 60,
      chunks: [
        'prose line number one.\nprose line number two.',
        '```js\nconst value = 1;\nconst other = 2;\n```',
      ],
    },
    {
      name: 'no empty code block is left at the top of a chunk',
      text: '```js\nconst first = 1;\nconst second = 2;\n\n```\nafter',
      limit: 44,
      chunks: ['```js\nconst first = 1;\n```', '```js\nconst second = 2;\n\n```\nafter'],
    },
    {
      name: 'a fence indented four columns deeper than the opening line is content, as in a docstring',
      text: [
        '```python',
        'def f():',
        '    """',
        '    Example:',
        '        ```',
        '        code line number one',
        '        code line number two',
        '        ```',
        '    """',
        '    return 1',
        '```',
        'after the block',
      ].join('\n'),
      limit: 90,
      chunks: [
        '```python\ndef f():\n    """\n    Example:\n        ```\n        code line number one\n```',
        '```python\n        code line number two\n        ```\n    """\n    return 1\n```',
        'after the block',
      ],
    },
    {
      name: 'a closing fence may be indented up to three columns deeper than the opening line',
      text: '```\ncode one\ncode two\n   ```\nafter one\nafter two',
      limit: 30,
      chunks: ['```\ncode one\ncode two\n   ```', 'after one\nafter two'],
    },
    {
      name: 'indentation is counted in columns, a tab reaching the next multiple of four',
      text: '\t```\n\tone one one\n\t\t```\n\ttwo two two\n\tthree three\n\t```\nend',
      limit: 30,
      chunks: [
        '\t```\n\tone one one\n\t\t```\n\t```',
        '\t```\n\ttwo two two\n\t```',
        '\t```\n\tthree three\n\t```\nend',
      ],
    },
    {
      name: 'indentation inside a code block survives a split',
      text: '```py\ndef f():\n    if x:\n        return 1\n    return 2\n```',
      limit: 40,
      chunks: ['```py\ndef f():\n    if x:\n```', '```py\n        return 1\n    return 2\n```'],
    },
  ];

  for (const { name, text, limit, chunks } of cases) {
    it(name, () => {
      assert.deepEqual(chunkMarkdown(text, limit), chunks);
      for (const chunk of chunks) assert.ok(isBalanced(chunk), chunk);
      assertInvariants(text, limit, name);
    });
  }

  it('balances every chunk of a document that is one giant code block', () => {
    const chunks = chunkMarkdown(GIANT_CODE_BLOCK);
    assert.ok(chunks.length >= 4);
    for (const chunk of chunks) {
      assert.ok(chunk.startsWith('```ts\n'), chunk.slice(0, 20));
      assert.ok(chunk.endsWith('\n```'), chunk.slice(-20));
      assert.ok(isBalanced(chunk));
    }
  });

  it('closes and re-opens a block when a line inside it has to be cut', () => {
    const chunks = chunkMarkdown(`~~~~json\n${'x'.repeat(100)}\n~~~~`, 50);
    assert.deepEqual(chunks, [
      `~~~~json\n${'x'.repeat(36)}\n~~~~`,
      `~~~~json\n${'x'.repeat(36)}\n~~~~`,
      `~~~~json\n${'x'.repeat(28)}\n~~~~`,
    ]);
  });

  it('never cuts a line right before a run that would close the code block it is in', () => {
    const text = `\`\`\`\n${'x'.repeat(30)} \`\`\`\nmore code here\nand more code\n\`\`\`\nprose after`;
    const chunks = chunkMarkdown(text, 40);
    assert.deepEqual(chunks, [
      `\`\`\`\n${'x'.repeat(29)}\n\`\`\``,
      '```\nx ```\nmore code here\n```',
      '```\nand more code\n```\nprose after',
    ]);
    assertInvariants(text, 40, 'closing run inside a cut code line');
  });

  it('never starts a piece of a cut line with a run that would open a code block', () => {
    const cases: readonly { name: string; text: string; limit: number }[] = [
      {
        name: 'backticks after a space',
        text: `${'a'.repeat(30)} \`\`\`js opens a block ${'b'.repeat(40)}`,
        limit: 36,
      },
      { name: 'tildes after a space', text: `${'가'.repeat(30)} ~~~~ ${'나'.repeat(70)}`, limit: 36 },
      {
        name: 'a run in an unbroken line',
        text: `${'a'.repeat(34)}\`\`\`\`\`\`${'b'.repeat(60)}`,
        limit: 36,
      },
      { name: 'a run after an emoji', text: `${'a'.repeat(33)}🙂\`\`\`${'b'.repeat(60)}`, limit: 36 },
      { name: 'runs separated by spaces', text: `${'a'.repeat(20)} ${'``` '.repeat(30)}end`, limit: 36 },
      { name: 'inside a tilde block', text: `~~~\n${'x'.repeat(28)} ~~~ ${'y'.repeat(40)}\n~~~`, limit: 40 },
    ];
    for (const { name, text, limit } of cases) {
      assertInvariants(text, limit, name);
      const pieces = chunkSpans(text, limit).map((span) => text.slice(span.start, span.end));
      assert.ok(pieces.length >= 2, name);
      for (const piece of pieces.slice(1)) {
        assert.doesNotMatch(piece, /^\s*(?:`{3}|~{3})/, `${name}: ${piece}`);
      }
    }
  });

  it('keeps a run of backticks longer than a chunk within the limit, since no cut can avoid it', () => {
    const text = `a${'`'.repeat(100)}`;
    const chunks = chunkMarkdown(text, 40);
    assert.equal(chunks.join(''), text);
    for (const chunk of chunks) assert.ok(chunk.length <= 40, chunk);
  });

  it('treats a fence line longer than a quarter of the limit as text', () => {
    const text = `\`\`\`${'i'.repeat(30)}\nbody one\nbody two\nbody three\nbody four`;
    for (const chunk of chunkMarkdown(text, 40)) assert.ok(!chunk.endsWith('```'), chunk);
    assert.ok(chunkMarkdown(text, 400)[0]?.endsWith('\n```'));
  });
});

// ----------------------------------------------------------------------------- tables

describe('chunkMarkdown: tables', () => {
  it('never cuts a table row', () => {
    for (const limit of [120, 333, 2000, DEFAULT_CHUNK_LIMIT]) {
      const lines = new Set(chunkMarkdown(TABLES, limit).flatMap((chunk) => chunk.split('\n')));
      for (const row of TABLE_ROWS) assert.ok(lines.has(row), `limit ${limit}: ${row}`);
    }
  });

  it('keeps a table whole in the next chunk rather than splitting it after a line of prose', () => {
    const prose = `a line of prose that is fifty-five characters long ${'.'.repeat(4)}`;
    const table = '| a | b | c |\n|---|---|---|\n| 1 | 2 | 3 |\n| 4 | 5 | 6 |';
    assert.deepEqual(chunkMarkdown(`${prose}\n${table}`, 100), [prose, table]);
  });

  it('cuts a row only when the row alone is longer than a chunk', () => {
    const row = `| ${'가'.repeat(150)} |`;
    const chunks = chunkMarkdown(`| h |\n|---|\n${row}\n| last |`, 100);
    assert.ok(chunks.length >= 2);
    assert.equal(essence(chunks.join('\n')), essence(`| h |\n|---|\n${row}\n| last |`));
    assert.ok(chunks.some((chunk) => chunk.split('\n').includes('| last |')));
  });
});

// ----------------------------------------------------------------------------- generated documents

/** mulberry32: small, fast and the same on every machine, so a failing seed can be replayed. */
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
  pick<T>(items: readonly T[]): T;
  chance(probability: number): boolean;
};

function dice(seed: number): Dice {
  const next = seeded(seed);
  const int = (min: number, max: number): number => min + Math.floor(next() * (max - min + 1));
  return {
    int,
    pick: <T>(items: readonly T[]): T => items[int(0, items.length - 1)] as T,
    chance: (probability) => next() < probability,
  };
}

const WORDS = [
  '브리지',
  '세션을',
  '승인합니다',
  '작업',
  '디렉터리에서',
  'the',
  'quick',
  'fox',
  'jumps',
  'naïve',
  '🙂',
  '🚀',
  '👩‍💻',
  '🇰🇷',
  'a_b',
  '`x`',
  '**굵게**',
  'https://example.com/a?b=1&c=2',
  '~~',
  '<tag>',
] as const;

/** Pieces for a run without spaces. */
const SOLID = ['가', '나', '다', 'a', 'b', 'Z', '7', '🙂', '👩‍💻', '-', '_', '.', '/'] as const;

/** Runs that read as a fence at the start of a line. They appear inside long lines, where a cut must not expose them. */
const FENCE_RUNS = ['```', '~~~', '````', '~~~~~'] as const;

function words(roll: Dice, min: number, max: number): string {
  return Array.from({ length: roll.int(min, max) }, () => roll.pick(WORDS)).join(' ');
}

/**
 * A single line longer than `limit`: words with spaces, or one unbroken run, with fence runs
 * scattered inside. It never begins with a fence run and never holds two in a row, which keeps it
 * inside the documented limits.
 */
function longLine(roll: Dice, limit: number): string {
  const target = Math.floor(limit * (1.1 + roll.int(0, 25) / 10));
  const spaced = roll.chance(0.5);
  let line: string = roll.pick(SOLID);
  let afterRun = false;
  while (line.length <= target) {
    const run: boolean = !afterRun && roll.chance(0.15);
    const piece = run ? roll.pick(FENCE_RUNS) : spaced ? roll.pick(WORDS) : roll.pick(SOLID);
    line += spaced ? ` ${piece}` : piece;
    afterRun = run;
  }
  return line;
}

function paragraph(roll: Dice): string[] {
  return Array.from({ length: roll.int(1, 5) }, () => words(roll, 1, 12));
}

function list(roll: Dice): string[] {
  return Array.from(
    { length: roll.int(2, 6) },
    () => `${roll.chance(0.3) ? '  ' : ''}- ${words(roll, 1, 8)}`,
  );
}

function table(roll: Dice): string[] {
  const rows = Array.from(
    { length: roll.int(1, 8) },
    () => `| ${words(roll, 1, 3)} | ${words(roll, 1, 3)} |`,
  );
  return ['| 이름 | 값 |', '|---|---|', ...rows];
}

/**
 * A fenced block whose content includes lines that look like fences but are not: the other
 * character, too short, followed by text, or indented four or more columns deeper than the opening.
 */
function codeBlock(roll: Dice, limit: number, closed: boolean): string[] {
  const char = roll.pick(['`', '~']);
  const other = char === '`' ? '~' : '`';
  const size = roll.int(3, 5);
  const indent = ' '.repeat(roll.pick([0, 0, 0, 2, 3, 4, 6]));
  const lines = [indent + char.repeat(size) + roll.pick(['', '', 'ts', 'python', 'sh title'])];
  for (let remaining = roll.int(0, 14); remaining > 0; remaining -= 1) {
    const kind = roll.int(0, 11);
    if (kind === 0) lines.push('');
    else if (kind === 1) lines.push(indent + other.repeat(roll.int(3, 5)) + roll.pick(['', 'js']));
    else if (kind === 2 && size > 3) lines.push(indent + char.repeat(size - 1));
    else if (kind === 3) lines.push(`${indent}${char.repeat(size + 1)}x`);
    else if (kind === 4) lines.push(indent + longLine(roll, limit));
    else if (kind === 5) lines.push(indent + ' '.repeat(roll.int(4, 7)) + char.repeat(size + roll.int(0, 1)));
    else lines.push(indent + '  '.repeat(roll.int(0, 3)) + words(roll, 1, 8));
  }
  if (closed) {
    const closing = ' '.repeat(roll.int(0, indent.length)) + char.repeat(size + roll.int(0, 2));
    lines.push(closing + roll.pick(['', '', '  ']));
  }
  return lines;
}

function block(roll: Dice, limit: number, last: boolean): string[] {
  const kind = roll.int(0, 11);
  if (kind <= 3) return paragraph(roll);
  if (kind === 4) return [`${'#'.repeat(roll.int(1, 3))} ${words(roll, 1, 5)}`];
  if (kind === 5) return list(roll);
  if (kind === 6) return table(roll);
  if (kind === 7) return [longLine(roll, limit)];
  return codeBlock(roll, limit, !(last && roll.chance(0.5)));
}

/** A Markdown document built from a seed: the same seed always gives the same document. */
function generateDocument(seed: number, limit: number): string {
  const roll = dice(seed);
  const count = roll.int(3, 18);
  let text = roll.pick(['', '', '\n', '\n\n  \n']);
  for (let index = 0; index < count; index += 1) {
    text += block(roll, limit, index === count - 1).join('\n');
    text += roll.pick(['\n', '\n\n', '\n\n', '\n\n', '\n\n\n', '\n   \n', '\n\n \t\n']);
  }
  return roll.chance(0.5) ? text.trimEnd() : text;
}

const PROPERTY_LIMITS = [80, 96, 150, 240, 400] as const;

describe('chunkMarkdown: generated documents', () => {
  it('generates the same document from the same seed', () => {
    assert.equal(generateDocument(7, 150), generateDocument(7, 150));
    assert.notEqual(generateDocument(7, 150), generateDocument(8, 150));
    assert.deepEqual(Array.from({ length: 3 }, seeded(42)), Array.from({ length: 3 }, seeded(42)));
  });

  it('holds every guarantee for 600 seeded documents', () => {
    const stats: Stats = { chunks: 0, reopened: 0, cutLines: 0 };
    for (let seed = 1; seed <= 600; seed += 1) {
      const limit = PROPERTY_LIMITS[seed % PROPERTY_LIMITS.length] ?? 150;
      const text = generateDocument(seed, limit);
      assertInvariants(text, limit, `seed ${seed}, limit ${limit}`, stats);
    }
    // The property means little unless the documents exercise the hard cases.
    assert.ok(stats.chunks > 3000, `only ${stats.chunks} chunks`);
    assert.ok(stats.reopened > 300, `only ${stats.reopened} chunks started inside a code block`);
    assert.ok(stats.cutLines > 300, `only ${stats.cutLines} lines were cut`);
  });

  it('gives the same chunks for the same input every time', () => {
    const text = generateDocument(99, 150);
    assert.deepEqual(chunkMarkdown(text, 150), chunkMarkdown(text, 150));
  });
});

// ----------------------------------------------------------------------------- planAnswer

describe('planAnswer', () => {
  it('sends a short answer as chunks', () => {
    assert.deepEqual(planAnswer('짧은 답변입니다.'), { kind: 'chunks', chunks: ['짧은 답변입니다.'] });
    assert.deepEqual(planAnswer('  \n'), { kind: 'chunks', chunks: [] });
  });

  it('sends up to three chunks as messages and more as a file', () => {
    const cases: readonly { length: number; kind: 'chunks' | 'file' }[] = [
      { length: DEFAULT_CHUNK_LIMIT, kind: 'chunks' },
      { length: DEFAULT_CHUNK_LIMIT * DEFAULT_MAX_CHUNKS, kind: 'chunks' },
      { length: DEFAULT_CHUNK_LIMIT * DEFAULT_MAX_CHUNKS + 1, kind: 'file' },
    ];
    for (const { length, kind } of cases) {
      const text = '가'.repeat(length);
      const plan = planAnswer(text);
      assert.equal(plan.kind, kind, String(length));
      if (plan.kind === 'chunks') assert.deepEqual(plan.chunks, chunkMarkdown(text));
    }
  });

  it('attaches the whole answer, unchanged, as answer.md', () => {
    const text = `\n${KOREAN_PROSE}\n\n`;
    const plan = planAnswer(text, { limit: 2000 });
    assert.equal(plan.kind, 'file');
    assert.ok(plan.kind === 'file');
    assert.equal(plan.file.name, ANSWER_FILE_NAME);
    assert.equal(plan.file.name, 'answer.md');
    assert.equal(plan.file.content, text);
  });

  it('says in Korean that the answer is attached and quotes the first paragraph', () => {
    const plan = planAnswer(KOREAN_PROSE, { limit: 2000 });
    assert.ok(plan.kind === 'file');
    const [note, ...excerpt] = plan.summary.split('\n\n');
    assert.match(note ?? '', /답변이 길어 전체 내용을 `answer\.md` 파일로 첨부합니다\./);
    assert.equal(excerpt.join('\n\n'), KOREAN_PROSE.split('\n\n')[0]);
  });

  it('brings the paragraph under a title, because a title alone says nothing', () => {
    const text = `# 보고서\n\n요약 문단입니다.\n둘째 줄.\n\n${KOREAN_PROSE}`;
    const plan = planAnswer(text, { limit: 2000 });
    assert.ok(plan.kind === 'file');
    assert.ok(plan.summary.endsWith('\n\n# 보고서\n\n요약 문단입니다.\n둘째 줄.'), plan.summary);
  });

  it('bounds the quoted paragraph and says that it was cut', () => {
    assert.equal(planAnswer(SINGLE_LINE).kind, 'chunks', '30,000 characters still fit in three messages');
    const plan = planAnswer(SINGLE_LINE.repeat(2));
    assert.ok(plan.kind === 'file');
    assert.ok(plan.summary.length <= 1100, String(plan.summary.length));
    assert.ok(plan.summary.includes(SINGLE_LINE.slice(0, 900)));
    assert.match(plan.summary, /… \(이어지는 내용은 첨부하는 파일에 있습니다\)$/);
  });

  it('keeps code fences balanced in the summary of a giant code block', () => {
    const plan = planAnswer(GIANT_CODE_BLOCK, { limit: 4000 });
    assert.ok(plan.kind === 'file');
    const [, excerpt = ''] = plan.summary.split('\n\n');
    assert.ok(excerpt.startsWith('```ts\n'), excerpt.slice(0, 20));
    assert.ok(isBalanced(excerpt), excerpt);
    assert.ok(plan.summary.length <= 1100);
    assert.match(plan.summary, /첨부하는 파일에 있습니다\)$/);
  });

  it('honours maxChunks and limit', () => {
    const text = numbered(10, (n) => `문단 ${n} ${'가'.repeat(90)}`).join('\n\n');
    assert.equal(chunkMarkdown(text, 200).length, 5);
    assert.equal(planAnswer(text, { limit: 200 }).kind, 'file');
    assert.equal(planAnswer(text, { limit: 200, maxChunks: 5 }).kind, 'chunks');
    assert.equal(planAnswer(text, { limit: 200, maxChunks: 4 }).kind, 'file');
    assert.equal(planAnswer(text, { maxChunks: 1 }).kind, 'chunks');
    assert.equal(planAnswer(text, { limit: 400, maxChunks: 1 }).kind, 'file');
  });

  it('keeps the summary within the limit when the limit is small', () => {
    for (const limit of [200, 120, 90]) {
      const plan = planAnswer(KOREAN_PROSE, { limit });
      assert.ok(plan.kind === 'file');
      assert.ok(plan.summary.length <= limit, `limit ${limit}: ${plan.summary.length}`);
      assert.match(plan.summary, /^답변이 길어/);
    }
  });
});
