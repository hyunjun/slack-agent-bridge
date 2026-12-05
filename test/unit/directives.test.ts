import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { Command, CommandName, Task, UnknownCommand } from '../../src/core/directives.ts';
import { parseCommand, parseTask, resolveAlias, skipDirectiveWords } from '../../src/core/directives.ts';

const aliases = ['scratch', 'bookmarks', 'my-app', 'Docs', '블로그'];

type TaskCase = { text: string; expect: Task; aliases?: readonly string[]; why?: string };

const directiveCases: TaskCase[] = [
  // ------------------------------------------------------------------ no directive
  { text: 'fix the failing test', expect: { prompt: 'fix the failing test' } },
  { text: '', expect: { prompt: '' } },
  { text: '   \n  ', expect: { prompt: '' } },
  { text: '  fix it  ', expect: { prompt: 'fix it' }, why: 'the prompt is trimmed' },

  // ------------------------------------------------------------------ keywords
  { text: 'claude: fix it', expect: { agent: 'claude', prompt: 'fix it' } },
  { text: 'codex: fix it', expect: { agent: 'codex', prompt: 'fix it' } },
  { text: 'ask: fix it', expect: { mode: 'ask', prompt: 'fix it' } },
  { text: 'auto: fix it', expect: { mode: 'auto', prompt: 'fix it' } },
  { text: 'CLAUDE: fix it', expect: { agent: 'claude', prompt: 'fix it' }, why: 'case-insensitive' },
  { text: 'Auto: fix it', expect: { mode: 'auto', prompt: 'fix it' }, why: 'case-insensitive' },
  {
    text: 'Codex： 테스트 고쳐줘',
    expect: { agent: 'codex', prompt: '테스트 고쳐줘' },
    why: 'full-width colon',
  },
  {
    text: 'auto：codex： run',
    expect: { agent: 'codex', mode: 'auto', prompt: 'run' },
    why: 'full-width colons',
  },
  {
    text: 'auto：　codex：　실행',
    expect: { agent: 'codex', mode: 'auto', prompt: '실행' },
    why: 'full-width colons and ideographic spaces',
  },
  {
    text: 'claude:',
    expect: { agent: 'claude', prompt: '' },
    why: 'a directive alone leaves an empty prompt',
  },
  { text: 'claude:\tfix it', expect: { agent: 'claude', prompt: 'fix it' }, why: 'a tab after the colon' },
  {
    text: 'auto:\u00A0fix it',
    expect: { mode: 'auto', prompt: 'fix it' },
    why: 'a no-break space after the colon',
  },
  { text: '  claude:   fix it  ', expect: { agent: 'claude', prompt: 'fix it' } },
  {
    text: 'claude:\nfix it\n\nthen run the tests',
    expect: { agent: 'claude', prompt: 'fix it\n\nthen run the tests' },
  },

  // ------------------------------------------------------------------ projects
  { text: 'bookmarks: run the tests', expect: { project: 'bookmarks', prompt: 'run the tests' } },
  { text: '[bookmarks] run the tests', expect: { project: 'bookmarks', prompt: 'run the tests' } },
  {
    text: '[bookmarks]fix it',
    expect: { project: 'bookmarks', prompt: 'fix it' },
    why: 'no space after the bracket',
  },
  { text: 'my-app: build', expect: { project: 'my-app', prompt: 'build' } },
  {
    text: 'BOOKMARKS: run',
    expect: { project: 'bookmarks', prompt: 'run' },
    why: 'configured spelling is returned',
  },
  {
    text: '[Bookmarks] run',
    expect: { project: 'bookmarks', prompt: 'run' },
    why: 'configured spelling is returned',
  },
  { text: '[docs] run', expect: { project: 'Docs', prompt: 'run' }, why: 'configured spelling is returned' },
  {
    text: '[DOCS] run',
    expect: { project: 'Docs', prompt: 'run' },
    why: 'a known alias beats the upper-case rule',
  },
  {
    text: '[ bookmarks ] run',
    expect: { project: 'bookmarks', prompt: 'run' },
    why: 'padding inside brackets',
  },
  { text: '블로그: 글 다듬어줘', expect: { project: '블로그', prompt: '글 다듬어줘' } },
  { text: '[블로그] 글 다듬어줘', expect: { project: '블로그', prompt: '글 다듬어줘' } },
  { text: '[bookmarks]', expect: { project: 'bookmarks', prompt: '' } },

  // ------------------------------------------------------------------ any order, optional whitespace
  {
    text: 'auto: codex: [bookmarks] run',
    expect: { agent: 'codex', mode: 'auto', project: 'bookmarks', prompt: 'run' },
  },
  {
    text: '[bookmarks] codex: auto: run',
    expect: { agent: 'codex', mode: 'auto', project: 'bookmarks', prompt: 'run' },
  },
  {
    text: 'auto:codex:[bookmarks]run',
    expect: { agent: 'codex', mode: 'auto', project: 'bookmarks', prompt: 'run' },
    why: 'colon directives directly followed by a directive, ending in a bracket',
  },
  {
    text: 'codex:bookmarks:ask: run',
    expect: { agent: 'codex', mode: 'ask', project: 'bookmarks', prompt: 'run' },
    why: 'colon directives directly followed by a directive, the last one by a space',
  },
  {
    text: 'codex:bookmarks:ask:',
    expect: { agent: 'codex', mode: 'ask', project: 'bookmarks', prompt: '' },
    why: 'colon directives directly followed by a directive, the last one by the end',
  },
  {
    text: 'auto:codex:\nrun',
    expect: { agent: 'codex', mode: 'auto', prompt: 'run' },
    why: 'the last colon is followed by a line break',
  },
  {
    text: '[bookmarks]auto: run',
    expect: { mode: 'auto', project: 'bookmarks', prompt: 'run' },
    why: 'a bracket directly followed by a colon directive',
  },
  {
    text: 'auto:[bookmark] run',
    expect: { mode: 'auto', unknownProject: 'bookmark', prompt: 'run' },
    why: 'an alias attempt is a directive too',
  },
  {
    text: 'auto:[scratch]codex: [bookmarks]ask:\nrun',
    expect: { agent: 'codex', mode: 'ask', project: 'bookmarks', prompt: 'run' },
    why: 'runs of directives separated by whitespace',
  },
  {
    text: 'claude:\n[scratch]\nauto:\nwrite a script',
    expect: { agent: 'claude', mode: 'auto', project: 'scratch', prompt: 'write a script' },
    why: 'directives on their own lines',
  },

  // ------------------------------------------------------------------ the later one of a family wins
  { text: 'claude: codex: go', expect: { agent: 'codex', prompt: 'go' } },
  { text: 'codex: claude: go', expect: { agent: 'claude', prompt: 'go' } },
  { text: 'auto: ask: go', expect: { mode: 'ask', prompt: 'go' } },
  { text: 'ask: auto: go', expect: { mode: 'auto', prompt: 'go' } },
  { text: '[scratch] bookmarks: go', expect: { project: 'bookmarks', prompt: 'go' } },
  { text: 'bookmarks: [scratch] go', expect: { project: 'scratch', prompt: 'go' } },
  {
    text: '[nope] [scratch] go',
    expect: { project: 'scratch', prompt: 'go' },
    why: 'a known project replaces an unknown one',
  },
  {
    text: '[scratch] [nope] go',
    expect: { unknownProject: 'nope', prompt: 'go' },
    why: 'an unknown project replaces a known one',
  },
  { text: '[one] [two] go', expect: { unknownProject: 'two', prompt: 'go' } },

  // ------------------------------------------------------------------ unknown project: alias attempts
  {
    text: '[bookmark] fix it',
    expect: { unknownProject: 'bookmark', prompt: 'fix it' },
    why: 'a typo of an alias',
  },
  {
    text: '[Bookmark] fix it',
    expect: { unknownProject: 'Bookmark', prompt: 'fix it' },
    why: 'kept as typed',
  },
  { text: '[my_app] build', expect: { unknownProject: 'my_app', prompt: 'build' } },
  { text: '[v2] migrate', expect: { unknownProject: 'v2', prompt: 'migrate' } },
  {
    text: '[~/code/app] run',
    expect: { unknownProject: '~/code/app', prompt: 'run' },
    why: 'a path is an attempt',
  },
  { text: '[../other.repo] run', expect: { unknownProject: '../other.repo', prompt: 'run' } },
  {
    text: '[ bookmark ] run',
    expect: { unknownProject: 'bookmark', prompt: 'run' },
    why: 'padding inside brackets',
  },
  {
    text: 'claude: [bookmark] auto: fix it',
    expect: { agent: 'claude', mode: 'auto', unknownProject: 'bookmark', prompt: 'fix it' },
    why: 'the other directives are still read',
  },
  {
    text: '[bookmarks] go',
    aliases: [],
    expect: { unknownProject: 'bookmarks', prompt: 'go' },
    why: 'no aliases',
  },
  {
    text: '[claude] go',
    expect: { unknownProject: 'claude', prompt: 'go' },
    why: 'keywords take a colon, not brackets',
  },

  // ------------------------------------------------------------------ prose that looks like a directive
  { text: 'todo: fix this', expect: { prompt: 'todo: fix this' } },
  { text: 'TODO: fix this', expect: { prompt: 'TODO: fix this' } },
  { text: '참고: 내일까지', expect: { prompt: '참고: 내일까지' } },
  { text: '[긴급] 서버가 죽었어', expect: { prompt: '[긴급] 서버가 죽었어' }, why: 'not ASCII' },
  { text: '[WIP] refactor', expect: { prompt: '[WIP] refactor' }, why: 'no lower-case letter' },
  {
    text: '[2026-12-04 12:00:01] ERROR something failed',
    expect: { prompt: '[2026-12-04 12:00:01] ERROR something failed' },
    why: 'spaces and colons',
  },
  { text: '[2026-12-04] report', expect: { prompt: '[2026-12-04] report' }, why: 'no letter' },
  { text: '[P0] login is down', expect: { prompt: '[P0] login is down' } },
  { text: '[1/2] first half', expect: { prompt: '[1/2] first half' } },
  { text: '[1] see the footnote', expect: { prompt: '[1] see the footnote' } },
  { text: '[ ] unchecked item', expect: { prompt: '[ ] unchecked item' } },
  { text: '[] empty', expect: { prompt: '[] empty' } },
  { text: '[fix this] now', expect: { prompt: '[fix this] now' }, why: 'a space inside' },
  { text: '[a:b] thing', expect: { prompt: '[a:b] thing' }, why: 'a colon inside' },
  {
    text: '[블로거] 글 써줘',
    expect: { prompt: '[블로거] 글 써줘' },
    why: 'not ASCII and not a known alias',
  },
  { text: '[blog글] 써줘', expect: { prompt: '[blog글] 써줘' }, why: 'only partly ASCII' },
  { text: '[café] menu', expect: { prompt: '[café] menu' }, why: 'only partly ASCII' },
  { text: '[a[b] thing', expect: { prompt: '[a[b] thing' }, why: 'a bracket inside' },
  { text: 'x[0]: explain', expect: { prompt: 'x[0]: explain' } },
  { text: '[긴급]codex: 봐줘', expect: { prompt: '[긴급]codex: 봐줘' }, why: 'prose ends directive parsing' },
  { text: '[bookmarks run the tests', expect: { prompt: '[bookmarks run the tests' }, why: 'never closed' },
  { text: '[book\nmarks] run', expect: { prompt: '[book\nmarks] run' }, why: 'closed on another line' },
  { text: '[bookmarks\n] run', expect: { prompt: '[bookmarks\n] run' }, why: 'closed on another line' },
  { text: '[\n  bookmark\n] sort', expect: { prompt: '[\n  bookmark\n] sort' }, why: 'a pasted list' },
  { text: '[[bookmarks]] run', expect: { prompt: '[[bookmarks]] run' }, why: 'nested brackets' },
  { text: 'http://example.com 요약해줘', expect: { prompt: 'http://example.com 요약해줘' } },
  { text: 'std::vector 설명해줘', expect: { prompt: 'std::vector 설명해줘' } },
  { text: '12:30 에 알려줘', expect: { prompt: '12:30 에 알려줘' } },
  { text: ':claude: 안녕', expect: { prompt: ':claude: 안녕' }, why: 'an emoji shortcode' },
  { text: 'claude : fix it', expect: { prompt: 'claude : fix it' }, why: 'the colon must follow the word' },
  { text: 'claude fix it', expect: { prompt: 'claude fix it' }, why: 'no colon' },
  { text: 'claudes: fix it', expect: { prompt: 'claudes: fix it' } },
  {
    text: 'bookmark: fix it',
    expect: { prompt: 'bookmark: fix it' },
    why: 'only brackets report an unknown project',
  },
  { text: 'constructor: explain', expect: { prompt: 'constructor: explain' } },
  { text: '__proto__: explain', expect: { prompt: '__proto__: explain' } },
  {
    text: '[constructor] explain',
    aliases: [],
    expect: { unknownProject: 'constructor', prompt: 'explain' },
  },

  // ------------------------------------------------------------------ a colon needs something after it
  // A word with a colon is a directive only when whitespace, the end of the text or another
  // directive follows the colon. Everything else is prose, so that `auto:` is never switched on by it.
  {
    text: 'auto:complete 기능 설명해줘',
    expect: { prompt: 'auto:complete 기능 설명해줘' },
    why: 'prose directly after the colon',
  },
  { text: 'codex:fix', expect: { prompt: 'codex:fix' }, why: 'prose directly after the colon' },
  { text: 'claude:fix it', expect: { prompt: 'claude:fix it' }, why: 'prose directly after the colon' },
  { text: 'ask:me anything', expect: { prompt: 'ask:me anything' } },
  { text: 'AUTO:run', expect: { prompt: 'AUTO:run' } },
  { text: 'auto：실행해줘', expect: { prompt: 'auto：실행해줘' }, why: 'full-width colon, prose after it' },
  { text: 'auto:1', expect: { prompt: 'auto:1' } },
  { text: 'auto:-', expect: { prompt: 'auto:-' } },
  { text: 'auto:"quoted"', expect: { prompt: 'auto:"quoted"' } },
  { text: 'auto:`code`', expect: { prompt: 'auto:`code`' } },
  { text: 'auto:!stop', expect: { prompt: 'auto:!stop' }, why: 'a command mark is not whitespace' },
  { text: 'auto::rocket: go', expect: { prompt: 'auto::rocket: go' }, why: 'an emoji shortcode after it' },
  { text: 'auto:: go', expect: { prompt: 'auto:: go' }, why: 'a second colon' },
  { text: 'auto:\u200Bgo', expect: { prompt: 'auto:\u200Bgo' }, why: 'a zero-width space is not whitespace' },
  { text: 'auto://example.com', expect: { prompt: 'auto://example.com' } },
  { text: 'bookmarks:run the tests', expect: { prompt: 'bookmarks:run the tests' }, why: 'an alias too' },
  { text: 'scratch:8080 에 띄워줘', expect: { prompt: 'scratch:8080 에 띄워줘' }, why: 'an alias too' },
  { text: '블로그:글 다듬어줘', expect: { prompt: '블로그:글 다듬어줘' }, why: 'an alias too' },
  {
    text: 'auto:codex:run',
    expect: { prompt: 'auto:codex:run' },
    why: 'the last colon is followed by prose, so none of the chain counts',
  },
  {
    text: 'codex:bookmarks:ask:run',
    expect: { prompt: 'codex:bookmarks:ask:run' },
    why: 'the last colon is followed by prose, so none of the chain counts',
  },
  { text: 'auto：codex：run', expect: { prompt: 'auto：codex：run' }, why: 'full-width, the same rule' },
  {
    text: 'auto:todo: fix',
    expect: { prompt: 'auto:todo: fix' },
    why: 'what follows is a word with a colon, but not a directive',
  },
  { text: 'auto:[WIP] refactor', expect: { prompt: 'auto:[WIP] refactor' }, why: 'a prose bracket follows' },
  { text: 'auto:[긴급] 봐줘', expect: { prompt: 'auto:[긴급] 봐줘' }, why: 'a prose bracket follows' },
  { text: 'auto:[bookmarks run', expect: { prompt: 'auto:[bookmarks run' }, why: 'an unclosed bracket' },
  {
    text: 'claude: auto:complete 설명해줘',
    expect: { agent: 'claude', prompt: 'auto:complete 설명해줘' },
    why: 'a directive before it still counts',
  },
  {
    text: '[bookmarks]auto:complete 설명해줘',
    expect: { project: 'bookmarks', prompt: 'auto:complete 설명해줘' },
    why: 'a bracket before it still counts',
  },
  {
    text: '[bookmarks]codex:auto:fix',
    expect: { project: 'bookmarks', prompt: 'codex:auto:fix' },
    why: 'the bracket counts, the chain of colons behind it does not',
  },
  {
    text: 'codex:[bookmarks]auto:fix',
    expect: { agent: 'codex', project: 'bookmarks', prompt: 'auto:fix' },
    why: 'a colon directly before a bracket counts, the one after the bracket does not',
  },
  {
    text: 'codex: auto:fix it',
    expect: { agent: 'codex', prompt: 'auto:fix it' },
    why: 'each colon is judged on its own',
  },

  // ------------------------------------------------------------------ only leading tokens are directives
  { text: 'fix it claude: please', expect: { prompt: 'fix it claude: please' } },
  { text: 'please [bookmarks] run', expect: { prompt: 'please [bookmarks] run' } },
  { text: 'claude: todo: fix this', expect: { agent: 'claude', prompt: 'todo: fix this' } },
  {
    text: 'todo: claude: fix this',
    expect: { prompt: 'todo: claude: fix this' },
    why: 'prose ends directive parsing',
  },
  { text: 'claude: [WIP] refactor', expect: { agent: 'claude', prompt: '[WIP] refactor' } },
  { text: '[긴급] codex: 서버 봐줘', expect: { prompt: '[긴급] codex: 서버 봐줘' } },
  { text: 'codex: 회의는 12:30 이야', expect: { agent: 'codex', prompt: '회의는 12:30 이야' } },
  {
    text: 'auto: :rocket: go',
    expect: { mode: 'auto', prompt: ':rocket: go' },
    why: 'an emoji after a directive',
  },
  {
    text: '[scratch]:smile: hi',
    expect: { project: 'scratch', prompt: ':smile: hi' },
    why: 'a bracket needs nothing after it',
  },
  {
    text: 'claude: auto',
    expect: { agent: 'claude', prompt: 'auto' },
    why: 'a keyword without its colon is prompt',
  },

  // ------------------------------------------------------------------ keywords and aliases
  {
    text: 'auto: go',
    aliases: ['auto'],
    expect: { mode: 'auto', prompt: 'go' },
    why: 'a keyword beats an alias',
  },
  { text: '[auto] go', aliases: ['auto'], expect: { project: 'auto', prompt: 'go' } },
  { text: '[] go', aliases: [''], expect: { prompt: '[] go' }, why: 'an empty alias matches nothing' },
  { text: ': go', aliases: [''], expect: { prompt: ': go' }, why: 'an empty alias matches nothing' },
];

describe('parseTask', () => {
  for (const { text, expect, aliases: known = aliases, why } of directiveCases) {
    it(`${JSON.stringify(text)}${why === undefined ? '' : ` (${why})`}`, () => {
      assert.deepEqual(parseTask(text, { aliases: known }), expect);
    });
  }

  it('never reports a known and an unknown project together', () => {
    for (const { text, aliases: known = aliases } of directiveCases) {
      const task = parseTask(text, { aliases: known });
      assert.ok(task.project === undefined || task.unknownProject === undefined, text);
    }
  });

  it('leaves out the keys of directives that were not given', () => {
    assert.deepEqual(Object.keys(parseTask('fix it', { aliases })), ['prompt']);
    assert.deepEqual(Object.keys(parseTask('codex: fix it', { aliases })).sort(), ['agent', 'prompt']);
  });

  it('returns the prompt untouched apart from trimming', () => {
    const body = 'explain this:\n\n```ts\nconst a: number = 1;  \n```\n\n  [x] done: yes';
    assert.equal(parseTask(`auto: [scratch]\n${body}\n`, { aliases }).prompt, body);
    assert.equal(parseTask(body, { aliases }).prompt, body);
  });

  it('gives the same answer every time', () => {
    const text = 'auto: codex: [bookmarks] run';
    assert.deepEqual(parseTask(text, { aliases }), parseTask(text, { aliases }));
    const glued = 'auto:codex:[bookmarks]run';
    assert.deepEqual(parseTask(glued, { aliases }), parseTask(glued, { aliases }));
  });

  it('starts in mode auto only when the colon of auto is followed by whitespace, the end or a directive', () => {
    const after: { tail: string; counts: boolean }[] = [
      { tail: '', counts: true },
      { tail: ' ', counts: true },
      { tail: ' go', counts: true },
      { tail: '\n\ngo', counts: true },
      { tail: '\r\ngo', counts: true },
      { tail: '\u2028go', counts: true },
      { tail: 'claude:', counts: true },
      { tail: 'claude: go', counts: true },
      { tail: '[scratch]go', counts: true },
      { tail: '[nope]go', counts: true },
      { tail: 'ask:', counts: true },
      { tail: 'go', counts: false },
      { tail: 'claude:go', counts: false },
      { tail: 'claude', counts: false },
      { tail: '.', counts: false },
      { tail: ',', counts: false },
      { tail: '/', counts: false },
      { tail: '\\', counts: false },
      { tail: '(go)', counts: false },
      { tail: '[x y]', counts: false },
      { tail: '<@U0000000001> go', counts: false },
      { tail: '\uFEFFgo', counts: false },
      { tail: '한글', counts: false },
    ];
    for (const colon of [':', '：']) {
      for (const { tail, counts } of after) {
        const text = `auto${colon}${tail}`;
        const task = parseTask(text, { aliases });
        if (tail === 'ask:') {
          assert.equal(task.mode, 'ask', text);
          continue;
        }
        assert.equal(task.mode, counts ? 'auto' : undefined, JSON.stringify(text));
        if (!counts) assert.deepEqual(task, { prompt: text.trim() }, JSON.stringify(text));
      }
    }
  });

  it('reads a long chain of glued directives without recursing', () => {
    const chain = 'auto:claude:'.repeat(20_000);
    assert.deepEqual(parseTask(`${chain} go`, { aliases }), { agent: 'claude', mode: 'auto', prompt: 'go' });
    assert.deepEqual(parseTask(`${chain}go`, { aliases }), { prompt: `${chain}go` });
    const brackets = '[scratch]'.repeat(20_000);
    assert.deepEqual(parseTask(`${brackets}go`, { aliases }), { project: 'scratch', prompt: 'go' });
  });

  it('matches an alias typed with decomposed Hangul', () => {
    const composed = '블로그'.normalize('NFC');
    const decomposed = composed.normalize('NFD');
    assert.notEqual(decomposed, composed);
    const known = { aliases: [composed] };
    assert.deepEqual(parseTask(`[${decomposed}] go`, known), { project: composed, prompt: 'go' });
    assert.deepEqual(parseTask(`${decomposed}: go`, known), { project: composed, prompt: 'go' });
    assert.deepEqual(parseTask(`[${composed}] go`, { aliases: [decomposed] }), {
      project: decomposed,
      prompt: 'go',
    });
  });
});

describe('resolveAlias', () => {
  const cases: { name: string; expect: string | undefined }[] = [
    { name: 'bookmarks', expect: 'bookmarks' },
    { name: 'BookMarks', expect: 'bookmarks' },
    { name: '  bookmarks ', expect: 'bookmarks' },
    { name: 'docs', expect: 'Docs' },
    { name: '블로그', expect: '블로그' },
    { name: 'bookmark', expect: undefined },
    { name: 'bookmarks2', expect: undefined },
    { name: '', expect: undefined },
    { name: '   ', expect: undefined },
    { name: 'toString', expect: undefined },
  ];
  for (const { name, expect } of cases) {
    it(`${JSON.stringify(name)} -> ${String(expect)}`, () => {
      assert.equal(resolveAlias(name, aliases), expect);
    });
  }

  it('finds nothing among no aliases', () => {
    assert.equal(resolveAlias('bookmarks', []), undefined);
  });
});

type CommandCase = { text: string; expect: Command | UnknownCommand | undefined; why?: string };

const command = (name: CommandName, ...args: string[]): Command => ({ name, args });

const commandCases: CommandCase[] = [
  // ------------------------------------------------------------------ every command
  { text: '!help', expect: command('help') },
  { text: '!status', expect: command('status') },
  { text: '!projects', expect: command('projects') },
  { text: '!sessions', expect: command('sessions') },
  { text: '!stop', expect: command('stop') },
  { text: '!mode', expect: command('mode') },
  { text: '!new', expect: command('new') },
  { text: '!diff', expect: command('diff') },
  { text: '!version', expect: command('version') },
  { text: '!bind bookmarks', expect: command('bind', 'bookmarks') },
  { text: '!unbind', expect: command('unbind') },

  // ------------------------------------------------------------------ arguments
  { text: '!stop all', expect: command('stop', 'all') },
  { text: '!stop   all  ', expect: command('stop', 'all'), why: 'extra whitespace' },
  { text: '!stop ALL', expect: command('stop', 'all'), why: 'keyword arguments are lower-cased' },
  { text: '!mode auto', expect: command('mode', 'auto') },
  { text: '!mode ask', expect: command('mode', 'ask') },
  { text: '!mode Auto', expect: command('mode', 'auto'), why: 'keyword arguments are lower-cased' },
  { text: '!mode turbo', expect: command('mode', 'turbo'), why: 'arguments are not validated here' },
  { text: '!bind My-App', expect: command('bind', 'My-App'), why: 'names are kept as typed' },
  { text: '!bind', expect: command('bind') },
  { text: '!help me please', expect: command('help', 'me', 'please') },
  {
    text: '!new\nclaude: fix it',
    expect: command('new', 'claude:', 'fix', 'it'),
    why: 'a newline separates words',
  },

  // ------------------------------------------------------------------ short forms and Korean synonyms
  { text: '!auto', expect: command('mode', 'auto') },
  { text: '!ask', expect: command('mode', 'ask') },
  { text: '!중지', expect: command('stop') },
  { text: '!중지 all', expect: command('stop', 'all') },
  { text: '!상태', expect: command('status') },
  { text: '!자동', expect: command('mode', 'auto') },
  { text: '!승인', expect: command('mode', 'ask') },
  { text: '!도움말', expect: command('help') },
  { text: '!자동 now', expect: command('mode', 'auto', 'now'), why: 'the implied argument comes first' },

  // ------------------------------------------------------------------ leniency
  { text: '!STOP', expect: command('stop'), why: 'case-insensitive' },
  { text: '!Status', expect: command('status'), why: 'case-insensitive' },
  { text: '  !status  ', expect: command('status'), why: 'surrounding whitespace' },
  { text: '！중지', expect: command('stop'), why: 'full-width exclamation mark' },
  { text: '！stop all', expect: command('stop', 'all'), why: 'full-width exclamation mark' },
  { text: '\u200B!stop', expect: command('stop'), why: 'a pasted zero-width space in front' },
  { text: '\u200E \u2060！중지', expect: command('stop'), why: 'invisible format characters in front' },
  { text: '\uFEFF!frobnicate', expect: { unknown: 'frobnicate' }, why: 'a byte order mark in front' },

  // ------------------------------------------------------------------ unknown commands
  { text: '!frobnicate', expect: { unknown: 'frobnicate' } },
  { text: '!frobnicate now', expect: { unknown: 'frobnicate' } },
  { text: '!Deploy', expect: { unknown: 'Deploy' }, why: 'reported as typed' },
  { text: '!stopall', expect: { unknown: 'stopall' } },
  { text: '!stop!', expect: { unknown: 'stop!' } },
  { text: '!정지', expect: { unknown: '정지' } },
  { text: '!', expect: { unknown: '' } },
  { text: '!!', expect: { unknown: '!' } },
  { text: '! stop', expect: { unknown: '' }, why: 'the word must follow the mark directly' },
  { text: '!important: 이거 먼저 봐줘', expect: { unknown: 'important:' } },
  { text: '!= 는 무슨 뜻이야?', expect: { unknown: '=' } },
  { text: '!constructor', expect: { unknown: 'constructor' } },
  { text: '!__proto__', expect: { unknown: '__proto__' } },
  { text: '!toString', expect: { unknown: 'toString' } },
  { text: '!claude: fix it', expect: { unknown: 'claude:' }, why: 'never read as a directive' },

  // ------------------------------------------------------------------ not a command
  { text: 'help', expect: undefined },
  { text: 'stop!', expect: undefined },
  { text: 'please !stop', expect: undefined },
  { text: '', expect: undefined },
  { text: '   ', expect: undefined },
  { text: '¡stop', expect: undefined },
  { text: '\u200Bstop!', expect: undefined },
  { text: '.!stop', expect: undefined, why: 'only invisible characters are skipped' },
  { text: 'claude: !stop', expect: undefined },
];

describe('parseCommand', () => {
  for (const { text, expect, why } of commandCases) {
    it(`${JSON.stringify(text)}${why === undefined ? '' : ` (${why})`}`, () => {
      assert.deepEqual(parseCommand(text), expect);
    });
  }

  it('recognises every command name', () => {
    const names: Record<CommandName, true> = {
      help: true,
      status: true,
      projects: true,
      sessions: true,
      stop: true,
      mode: true,
      new: true,
      diff: true,
      version: true,
      bind: true,
      unbind: true,
    };
    for (const name of Object.keys(names)) {
      assert.deepEqual(parseCommand(`!${name}`), { name, args: [] });
    }
  });

  it('gives every text that starts with the mark an answer, so none reaches an agent', () => {
    for (const { text, expect } of commandCases) {
      const startsWithMark = /^[\s\p{Cf}]*[!！]/u.test(text);
      assert.equal(expect !== undefined, startsWithMark, text);
      assert.equal(parseCommand(text) !== undefined, startsWithMark, text);
    }
  });

  it('matches a Korean synonym typed with decomposed Hangul', () => {
    const composed = '!중지'.normalize('NFC');
    const decomposed = composed.normalize('NFD');
    assert.notEqual(decomposed, composed);
    assert.deepEqual(parseCommand(decomposed), command('stop'));
  });

  it('returns a fresh argument list each time', () => {
    const first = parseCommand('!auto');
    assert.ok(first !== undefined && 'args' in first);
    first.args.push('changed');
    assert.deepEqual(parseCommand('!auto'), command('mode', 'auto'));
  });
});

describe('skipDirectiveWords', () => {
  const cases: [text: string, rest: string][] = [
    ['auto:!stop', '!stop'],
    ['auto:codex:!stop', '!stop'],
    ['AUTO：！중지', '！중지'],
    ['scratch:!status', '!status'],
    ['[scratch]auto:!stop', '!stop'],
    ['  auto:!stop', '!stop'],
    ['auto:complete this', 'complete this'],
    ['auto: fix', ' fix'],
    ['auto:\u200B!stop', '\u200B!stop'],
    // Nothing to skip: the text comes back as it was.
    ['!stop', '!stop'],
    ['note:!stop', 'note:!stop'],
    ['fix auto:!stop', 'fix auto:!stop'],
    ['[WIP]!stop', '[WIP]!stop'],
    ['', ''],
    ['   ', '   '],
  ];
  for (const [text, rest] of cases) {
    it(JSON.stringify(text), () => {
      assert.equal(skipDirectiveWords(text, { aliases }), rest);
    });
  }

  it('skips words without making them directives', () => {
    assert.equal(skipDirectiveWords('auto:!stop', { aliases }), '!stop');
    assert.deepEqual(parseTask('auto:!stop', { aliases }), { prompt: 'auto:!stop' });
  });

  it('reads a long run of glued words in a loop', () => {
    const text = `${'auto:'.repeat(20_000)}!stop`;
    assert.equal(skipDirectiveWords(text, { aliases }), '!stop');
  });
});
