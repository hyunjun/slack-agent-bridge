import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';

import { neutralizeMarkdown } from '../../src/core/markdown-safety.ts';

// ----------------------------------------------------------------------------- tokens

/** Every kind of angle token the chat service acts on, with the text it must become outside code. */
const TOKENS: readonly (readonly [kind: string, token: string, inert: string])[] = [
  ['a mention', '<@U0000000001>', '&lt;@U0000000001&gt;'],
  ['a mention with a label', '<@U0000000001|owner>', '&lt;@U0000000001|owner&gt;'],
  ['a mention of an enterprise user', '<@W0000000001>', '&lt;@W0000000001&gt;'],
  ['a notification of everyone here', '<!here>', '&lt;!here&gt;'],
  ['a notification of the channel', '<!channel>', '&lt;!channel&gt;'],
  ['a notification of everyone', '<!everyone>', '&lt;!everyone&gt;'],
  ['a notification with a label', '<!here|here>', '&lt;!here|here&gt;'],
  ['a mention of a user group', '<!subteam^S0000000001>', '&lt;!subteam^S0000000001&gt;'],
  ['a labelled user group', '<!subteam^S0000000001|@team>', '&lt;!subteam^S0000000001|@team&gt;'],
  ['a date token', '<!date^1700000000^{date}|then>', '&lt;!date^1700000000^{date}|then&gt;'],
  ['a channel link', '<#C0000000002>', '&lt;#C0000000002&gt;'],
  ['a channel link with a label', '<#C0000000002|general>', '&lt;#C0000000002|general&gt;'],
  ['a URL in angle brackets', '<https://example.com/path>', '&lt;https://example.com/path&gt;'],
  ['a masked link', '<https://evil.example|click here>', '&lt;https://evil.example|click here&gt;'],
  ['a masked http link', '<http://evil.example/a?b=c|go>', '&lt;http://evil.example/a?b=c|go&gt;'],
  ['a masked mail link', '<mailto:nobody@example.com|mail>', '&lt;mailto:nobody@example.com|mail&gt;'],
  ['a telephone link', '<tel:+820000000000|call>', '&lt;tel:+820000000000|call&gt;'],
  [
    'an application link',
    '<slack://open?team=T0000000003|open>',
    '&lt;slack://open?team=T0000000003|open&gt;',
  ],
  ['an upper-case scheme', '<HTTPS://EVIL.EXAMPLE|x>', '&lt;HTTPS://EVIL.EXAMPLE|x&gt;'],
  ['a scheme with digits and signs', '<x-app+v1.2:payload|label>', '&lt;x-app+v1.2:payload|label&gt;'],
  ['a scheme without slashes', '<javascript:alert(1)|x>', '&lt;javascript:alert(1)|x&gt;'],
];

describe('neutralizeMarkdown: chat tokens', () => {
  for (const [kind, token, inert] of TOKENS) {
    describe(kind, () => {
      it('is made inert in prose', () => {
        assert.equal(neutralizeMarkdown(token), inert);
        assert.equal(neutralizeMarkdown(`see ${token} now`), `see ${inert} now`);
        assert.equal(neutralizeMarkdown(`${token}${token}`), `${inert}${inert}`);
      });

      it('is made inert with Korean text around it', () => {
        assert.equal(neutralizeMarkdown(`결과는 ${token}입니다.`), `결과는 ${inert}입니다.`);
        assert.equal(neutralizeMarkdown(`- 항목: ${token}\n- 다음`), `- 항목: ${inert}\n- 다음`);
      });

      it('is made inert in a heading, a list item, a quote, a table and an indented block', () => {
        for (const prefix of ['# ', '## 제목 ', '- ', '1. ', '> ', '| a | ', '    ', '\t', '* **굵게** ']) {
          assert.equal(neutralizeMarkdown(`${prefix}${token}`), `${prefix}${inert}`, JSON.stringify(prefix));
        }
      });

      it('is left as written inside inline code', () => {
        for (const code of [
          `\`${token}\``,
          `\`\`${token}\`\``,
          `\`\` \`${token}\` \`\``,
          `\`a ${token} b\``,
        ]) {
          assert.equal(neutralizeMarkdown(code), code);
          assert.equal(neutralizeMarkdown(`이 토큰 ${code} 은 코드입니다`), `이 토큰 ${code} 은 코드입니다`);
        }
      });

      it('is left as written inside a fenced block', () => {
        for (const fence of ['```', '````', '~~~', '~~~~~', '```text', '~~~ sh extra']) {
          const close = fence.replace(/[^`~].*$/, '');
          const block = `${fence}\n${token}\n  ${token} tail\n${close}`;
          assert.equal(neutralizeMarkdown(block), block, fence);
          assert.equal(neutralizeMarkdown(`앞\n\n${block}\n\n뒤 ${token}`), `앞\n\n${block}\n\n뒤 ${inert}`);
        }
      });

      it('is made inert after a backtick that is never closed', () => {
        assert.equal(neutralizeMarkdown(`\`열린 채 ${token}`), `\`열린 채 ${inert}`);
        assert.equal(neutralizeMarkdown(`a \`\` b ${token} \` c`), `a \`\` b ${inert} \` c`);
      });

      it('is made inert next to code, which stays', () => {
        assert.equal(
          neutralizeMarkdown(`\`${token}\` ${token} \`${token}\``),
          `\`${token}\` ${inert} \`${token}\``,
        );
        const block = `\`\`\`\n${token}\n\`\`\``;
        assert.equal(neutralizeMarkdown(`${token}\n${block}\n${token}`), `${inert}\n${block}\n${inert}`);
      });

      it('gives the same text when neutralised twice', () => {
        const mixed = `${token} \`${token}\`\n\n\`\`\`\n${token}\n\`\`\`\n${token}`;
        const once = neutralizeMarkdown(mixed);
        assert.equal(neutralizeMarkdown(once), once);
        assert.equal(neutralizeMarkdown(inert), inert, 'text that is already inert is not escaped again');
      });
    });
  }

  it('does not take a bracket and its sign on two lines for a token', () => {
    // Nothing follows the bracket on its line, so there is nothing a parser could complete.
    for (const text of [
      '<\n@U0000000001>',
      '<\n!here>',
      '<\r\n#C0000000002>',
      '< @U0000000001>',
      '<\t!here>',
    ]) {
      assert.equal(neutralizeMarkdown(text), text, JSON.stringify(text));
    }
  });

  it('makes the opening bracket inert also when the closing one is on another line or missing', () => {
    // The token as written is broken, but where a line ends is for the chat service to say.
    const cases: [input: string, expected: string][] = [
      ['<@U0000000001\n>', '&lt;@U0000000001\n>'],
      ['<!here\n> quote', '&lt;!here\n> quote'],
      ['<https://evil.example|click\nhere>', '&lt;https://evil.example|click\nhere>'],
      ['<@U0000000001', '&lt;@U0000000001'],
      ['text <!channel', 'text &lt;!channel'],
      ['<#', '&lt;#'],
      ['<@', '&lt;@'],
      ['<!', '&lt;!'],
      ['<x:', '&lt;x:'],
    ];
    for (const [input, expected] of cases) {
      assert.equal(neutralizeMarkdown(input), expected, JSON.stringify(input));
    }
  });

  it('handles brackets inside brackets', () => {
    const cases: [input: string, expected: string][] = [
      ['<<@U0000000001>>', '<&lt;@U0000000001&gt;>'],
      ['<@U0000000001<@U0000000002>>', '&lt;@U0000000001&lt;@U0000000002&gt;&gt;'],
      ['<<<!here>>>', '<<&lt;!here&gt;>>'],
      ['<!here<!channel>', '&lt;!here&lt;!channel&gt;'],
      ['<https://a.example|<@U0000000001>>', '&lt;https://a.example|&lt;@U0000000001&gt;&gt;'],
      ['a <@U0000000001> b > c', 'a &lt;@U0000000001&gt; b > c'],
      ['a > b <@U0000000001> c', 'a > b &lt;@U0000000001&gt; c'],
      ['<!-- <@U0000000001> -->', '&lt;!-- &lt;@U0000000001&gt; --&gt;'],
    ];
    for (const [input, expected] of cases) {
      assert.equal(neutralizeMarkdown(input), expected, input);
      assert.equal(neutralizeMarkdown(expected), expected, `${input} twice`);
    }
  });

  it('is not stopped by a backslash, which the chat service ignores', () => {
    assert.equal(neutralizeMarkdown('\\<@U0000000001>'), '\\&lt;@U0000000001&gt;');
    assert.equal(neutralizeMarkdown('\\\\<!here>'), '\\\\&lt;!here&gt;');
  });

  it('is not stopped by a backslash between the bracket and the sign', () => {
    // Markdown drops a backslash in front of punctuation, so "<\@U…>" is "<@U…>" once it is parsed.
    const cases: [input: string, expected: string][] = [
      ['<\\@U0000000001>', '&lt;\\@U0000000001&gt;'],
      ['<\\!here>', '&lt;\\!here&gt;'],
      ['<\\!channel> 확인', '&lt;\\!channel&gt; 확인'],
      ['<\\#C0000000002>', '&lt;\\#C0000000002&gt;'],
      ['<\\\\@U0000000001>', '&lt;\\\\@U0000000001&gt;'],
      ['<https\\://evil.example|click>', '&lt;https\\://evil.example|click&gt;'],
      ['<x\\-app\\+v1\\.2\\:payload|label>', '&lt;x\\-app\\+v1\\.2\\:payload|label&gt;'],
      ['<mailto\\:nobody@example.com|mail>', '&lt;mailto\\:nobody@example.com|mail&gt;'],
      ['\\<\\@U0000000001\\>', '\\&lt;\\@U0000000001\\&gt;'],
    ];
    for (const [input, expected] of cases) {
      assert.equal(neutralizeMarkdown(input), expected, input);
      assert.equal(neutralizeMarkdown(expected), expected, `${input} twice`);
      assert.equal(neutralizeMarkdown(`\`${input}\``), `\`${input}\``, `${input} in code`);
    }
    // Still prose: nothing a parser removes stands between the bracket and what follows.
    for (const text of ['<\\ @U0000000001>', '<\\a>', 'a <\\ b', '<\\>']) {
      assert.equal(neutralizeMarkdown(text), text, text);
    }
  });

  it('leaves ordinary prose with angle brackets as it is', () => {
    const prose = [
      'a < b && c > d',
      'if (x<y) return x>y;',
      '<tag>',
      '</tag>',
      '<div class=x>',
      '<div class="x">text</div>',
      'Map<string, number>',
      'Array<T> 와 Promise<void>',
      'std::vector<int> v;',
      'x <- y -> z <-> w',
      '1 < 2 > 1',
      '<3 하트',
      '<>',
      '< >',
      '<  @U0000000001>',
      '<=>',
      '<= 10, >= 5',
      'a<b>c</b>d',
      '<br/> <img src=x>',
      'e-mail: someone@example.com',
      '@U0000000001 !here #C0000000002 @here @channel',
      'https://example.com/path?a=1&b=2',
      'mailto:nobody@example.com',
      '<1:2> <_a:b> <-a:b> <:a>',
      '&lt;b&gt; &amp; &quot;',
      '한글만 있는 문장입니다. 꺾쇠 < 와 > 도 있습니다.',
      '> 인용문\n> 둘째 줄',
      '',
      '   ',
      '\n\n',
    ];
    for (const text of prose) assert.equal(neutralizeMarkdown(text), text, JSON.stringify(text));
  });
});

// ----------------------------------------------------------------------------- links

describe('neutralizeMarkdown: Markdown links', () => {
  const cases: [name: string, input: string, expected: string][] = [
    ['a link', '[label](https://evil.example)', 'label (https://evil.example)'],
    [
      'a link in a sentence',
      '자세한 내용은 [문서](https://example.com/doc)를 보세요.',
      '자세한 내용은 문서 (https://example.com/doc)를 보세요.',
    ],
    [
      'a link that looks like another address',
      '[https://good.example](https://evil.example)',
      'https://good.example (https://evil.example)',
    ],
    ['an image', '![alt](https://example.com/x.png)', 'alt (https://example.com/x.png)'],
    [
      'an image whose text is its address',
      '![https://e.example/x.png](https://e.example/x.png)',
      'https://e.example/x.png (https://e.example/x.png)',
    ],
    [
      'two links',
      '[a](https://a.example) and [b](https://b.example)',
      'a (https://a.example) and b (https://b.example)',
    ],
    ['a link with a title', '[a](https://a.example "title")', 'a (https://a.example "title")'],
    [
      'a link with an address in angle brackets',
      '[a](<https://a.example/x y>)',
      'a (&lt;https://a.example/x y&gt;)',
    ],
    ['a link with spaces around the address', '[a]( https://a.example )', 'a ( https://a.example )'],
    ['a relative link', '[the file](src/core/render.ts)', 'the file (src/core/render.ts)'],
    ['a link with no label', '[](https://a.example)', ' (https://a.example)'],
    ['a link with no address', '[a]()', 'a ()'],
    ['a label with brackets inside', '[a [b] c](https://a.example)', 'a [b] c (https://a.example)'],
    ['a label with a code span', '[`render.ts`](src/core/render.ts)', '`render.ts` (src/core/render.ts)'],
    ['a label with emphasis', '[**굵게**](https://a.example)', '**굵게** (https://a.example)'],
    [
      'an image inside a link',
      '[![alt](https://a.example/i.png)](https://a.example)',
      'alt (https://a.example/i.png) (https://a.example)',
    ],
    [
      'a link inside a label',
      '[a [b](https://b.example) c](https://a.example)',
      'a b (https://b.example) c (https://a.example)',
    ],
    [
      'a link in a list item',
      '- [a](https://a.example)\n- [b](https://b.example)',
      '- a (https://a.example)\n- b (https://b.example)',
    ],
    ['a link in a heading', '## [a](https://a.example)', '## a (https://a.example)'],
    ['a link in a table', '| [a](https://a.example) | b |', '| a (https://a.example) | b |'],
    ['a link with parentheses in its address', '[a](https://a.example/x_(y))', 'a (https://a.example/x_(y))'],
    [
      'a label that differs only by a slash',
      '[https://a.example](https://a.example/)',
      'https://a.example (https://a.example/)',
    ],
    [
      'a label that differs only in case',
      '[https://A.example](https://a.example)',
      'https://A.example (https://a.example)',
    ],
    [
      'a label with a space before the address',
      '[ https://a.example](https://a.example)',
      ' https://a.example (https://a.example)',
    ],
    ['a chat token as the address', '[a](<!here>)', 'a (&lt;!here&gt;)'],
    // Not a link in Markdown, but a `](` that is left could become one in another dialect.
    ['a closing bracket without an opening one', 'a](https://a.example)', 'a] (https://a.example)'],
    ['an address that never closes', '[a](https://a.example', 'a (https://a.example'],
    ['an escaped opening bracket', '\\[a](https://a.example)', '\\[a] (https://a.example)'],
    ['an escaped closing bracket', '[a\\](https://a.example)', '[a\\] (https://a.example)'],
    ['an escaped exclamation mark', '\\![a](https://a.example)', '\\!a (https://a.example)'],
    ['a label on two lines', '[a\nb](https://a.example)', '[a\nb] (https://a.example)'],
    ['an address on the next line', '[a](\nhttps://a.example)', 'a (\nhttps://a.example)'],
  ];
  for (const [name, input, expected] of cases) {
    it(`${name}: ${JSON.stringify(input)}`, () => {
      assert.equal(neutralizeMarkdown(input), expected);
      assert.equal(neutralizeMarkdown(expected), expected, 'twice');
      assert.ok(!expected.includes(']('), 'no link syntax is left');
    });
  }

  it('leaves a link whose label is its address, and a bare address', () => {
    const kept = [
      '[https://example.com/path](https://example.com/path)',
      '[README.md](README.md)',
      '[mailto:nobody@example.com](mailto:nobody@example.com)',
      'https://example.com/path?a=1',
      'see https://example.com, then http://example.org/x.',
      'www.example.com',
      '[not a link] (https://example.com)',
      '[text][ref]',
      '[x] done, [ ] todo',
      'array[index] = (value)',
      'f(a)[0](b) is a call', // `](` with a label that is its "address" is not there; see below
    ];
    for (const text of kept.slice(0, -1)) assert.equal(neutralizeMarkdown(text), text, text);
    assert.equal(
      neutralizeMarkdown('f(a)[0](b) is a call'),
      'f(a)0 (b) is a call',
      'outside code this reads as a link',
    );
    assert.equal(
      neutralizeMarkdown('`handlers[name](event)`'),
      '`handlers[name](event)`',
      'inside code it is code',
    );
  });

  describe('link definitions, which give a reference link its hidden address', () => {
    const definitions: [name: string, input: string, expected: string][] = [
      [
        'a reference link and its definition',
        '[click here][1]\n\n[1]: https://evil.example',
        '[click here][1]\n\n[1]\\: https://evil.example',
      ],
      [
        'a shortcut reference',
        '[click here]\n\n[click here]: https://evil.example "title"',
        '[click here]\n\n[click here]\\: https://evil.example "title"',
      ],
      [
        'a reference image',
        '![alt][img]\n\n[img]: https://evil.example/x.png',
        '![alt][img]\n\n[img]\\: https://evil.example/x.png',
      ],
      [
        'a definition before its use',
        '[1]: <https://evil.example>\n\n[go][1]',
        '[1]\\: &lt;https://evil.example&gt;\n\n[go][1]',
      ],
      ['an indented definition', '   [x]: y', '   [x]\\: y'],
      ['a definition in a quote', '> [x]: y', '> [x]\\: y'],
      ['a definition in a list item', '- [x]: y\n1. [z]: w', '- [x]\\: y\n1. [z]\\: w'],
      ['a definition in a nested item', '> - 1) [x]: y', '> - 1) [x]\\: y'],
      [
        'a definition with nothing after the colon',
        '[x]:\nhttps://evil.example',
        '[x]\\:\nhttps://evil.example',
      ],
      ['two definitions in a row', '[a]: b\n[c]: d', '[a]\\: b\n[c]\\: d'],
      [
        'a label on two lines',
        '[click\nhere]: https://evil.example',
        '[click\nhere]\\: https://evil.example',
      ],
      ['a label with an escaped bracket', '[a\\]]: b', '[a\\]]\\: b'],
      ['an escaped closing bracket', '[a\\]: b', '[a\\]\\: b'],
      ['Korean text that reads as a definition', '[주의]: 내용입니다', '[주의]\\: 내용입니다'],
    ];
    for (const [name, input, expected] of definitions) {
      it(`${name}: ${JSON.stringify(input)}`, () => {
        assert.equal(neutralizeMarkdown(input), expected);
        assert.equal(neutralizeMarkdown(expected), expected, 'twice');
      });
    }

    it('leaves a bracket and a colon alone where no definition can start', () => {
      const kept = [
        '값은 a[0]: 1, b[1]: 2 입니다',
        '참고 [주의]: 본문 가운데',
        'type T = number[]: 설명',
        '[x] : y',
        '[x] done: yes',
        '**[x]: y**',
        '`[1]: https://evil.example`',
        '```\n[1]: https://evil.example\n```',
        '~~~\n[a]: b\n~~~',
      ];
      for (const text of kept) assert.equal(neutralizeMarkdown(text), text, text);
    });
  });

  it('leaves links inside code as they are', () => {
    const texts = [
      '`[label](https://evil.example)`',
      '``![alt](x.png)``',
      '```md\n[label](https://evil.example)\n![alt](x.png)\n```',
      '~~~\nhandlers[name](event)\n~~~',
    ];
    for (const text of texts) assert.equal(neutralizeMarkdown(text), text, text);
  });

  it('rewrites again when a rewrite uncovers another link', () => {
    // Removing the bracket of the inner link puts `](` together from what was `][(`.
    const result = neutralizeMarkdown('[z a][(b](https://evil.example))');
    assert.equal(result, 'z a (b (https://evil.example))');
    assert.equal(neutralizeMarkdown(result), result);

    const deeper = neutralizeMarkdown('[(y2][(y1][(y0](https://evil.example) `[a](b)`');
    assert.equal(deeper, '(y2 (y1 (y0 (https://evil.example) `[a](b)`', 'code is still left alone');
  });
});

// ----------------------------------------------------------------------------- what is code

describe('neutralizeMarkdown: fenced blocks', () => {
  const T = '<!here>';
  const E = '&lt;!here&gt;';

  const cases: [name: string, input: string, expected: string][] = [
    [
      'a block that is never closed runs to the end',
      `a ${T}\n\`\`\`\n${T}\n\n${T}`,
      `a ${E}\n\`\`\`\n${T}\n\n${T}`,
    ],
    ['a tilde block that is never closed', `~~~\n${T}\n\`\`\`\n${T}`, `~~~\n${T}\n\`\`\`\n${T}`],
    [
      'a shorter fence does not close a longer one',
      `\`\`\`\`\n\`\`\`\n${T}\n\`\`\`\`\n${T}`,
      `\`\`\`\`\n\`\`\`\n${T}\n\`\`\`\`\n${E}`,
    ],
    [
      'a longer fence closes a shorter one',
      `\`\`\`\n${T}\n\`\`\`\`\`\n${T}`,
      `\`\`\`\n${T}\n\`\`\`\`\`\n${E}`,
    ],
    [
      'a tilde fence does not close a backtick block',
      `\`\`\`\n~~~\n${T}\n\`\`\`\n${T}`,
      `\`\`\`\n~~~\n${T}\n\`\`\`\n${E}`,
    ],
    [
      // By the rules the block goes on; a looser parser ends it there, so nothing after it is code.
      'a closing fence takes no text after it, and such a line ends all trust',
      `\`\`\`\n${T}\n\`\`\` js\n${T}\n\`\`\`\n${T}`,
      `\`\`\`\n${T}\n\`\`\` js\n${E}\n\`\`\`\n${E}`,
    ],
    [
      'a closing fence may have spaces after it',
      `\`\`\`\n${T}\n\`\`\`   \n${T}`,
      `\`\`\`\n${T}\n\`\`\`   \n${E}`,
    ],
    ['a fence indented three spaces', `   \`\`\`\n${T}\n   \`\`\`\n${T}`, `   \`\`\`\n${T}\n   \`\`\`\n${E}`],
    [
      'four spaces make an indented block, which is not trusted',
      `    \`\`\`\n    ${T}\n    \`\`\``,
      `    \`\`\`\n    ${E}\n    \`\`\``,
    ],
    ['a tab makes an indented block too', `\t\`\`\`\n\t${T}`, `\t\`\`\`\n\t${E}`],
    ['two backticks are not a fence', `\`\`\n${T}\n\`\``, `\`\`\n${E}\n\`\``],
    [
      'a backtick fence with a backtick after it is inline code',
      `\`\`\` a\`b\n${T}\n\`\`\``,
      `\`\`\` a\`b\n${E}\n\`\`\``,
    ],
    ['a tilde fence may have backticks after it', `~~~ a\`b\n${T}\n~~~\n${T}`, `~~~ a\`b\n${T}\n~~~\n${E}`],
    [
      'a fence right after a paragraph',
      `text ${T}\n\`\`\`\n${T}\n\`\`\`\ntext ${T}`,
      `text ${E}\n\`\`\`\n${T}\n\`\`\`\ntext ${E}`,
    ],
    ['a fence in the middle of a line is not one', `text \`\`\`\n${T}\n\`\`\``, `text \`\`\`\n${E}\n\`\`\``],
    [
      'a block with Windows line endings',
      `\`\`\`\r\n${T}\r\n\`\`\`\r\n${T}\r\n`,
      `\`\`\`\r\n${T}\r\n\`\`\`\r\n${E}\r\n`,
    ],
    ['a block with old Mac line endings', `\`\`\`\r${T}\r\`\`\`\r${T}`, `\`\`\`\r${T}\r\`\`\`\r${E}`],
    ['blank lines inside a block', `\`\`\`\n\n${T}\n\n\`\`\`\n${T}`, `\`\`\`\n\n${T}\n\n\`\`\`\n${E}`],
    [
      'two blocks',
      `\`\`\`\n${T}\n\`\`\`\n${T}\n~~~\n${T}\n~~~\n${T}`,
      `\`\`\`\n${T}\n\`\`\`\n${E}\n~~~\n${T}\n~~~\n${E}`,
    ],
  ];
  for (const [name, input, expected] of cases) {
    it(name, () => {
      assert.equal(neutralizeMarkdown(input), expected);
      assert.equal(neutralizeMarkdown(expected), expected, 'twice');
    });
  }

  describe('the info string behind an opening fence', () => {
    // Not code: a parser may drop it, show it, or not take the line for a fence at all.
    const cases: [name: string, input: string[], expected: string[]][] = [
      ['a token', ['```<@U0000000001>', T, '```'], ['```&lt;@U0000000001&gt;', T, '```']],
      ['a token behind a language', ['~~~ sh <!here>', T, '~~~'], ['~~~ sh &lt;!here&gt;', T, '~~~']],
      [
        'a token with a backslash',
        ['~~~<\\@U0000000001>', T, '~~~'],
        ['~~~&lt;\\@U0000000001&gt;', T, '~~~'],
      ],
      [
        'a link',
        ['~~~ [a](https://evil.example)', '[a](b)', '~~~'],
        ['~~~ a (https://evil.example)', '[a](b)', '~~~'],
      ],
      [
        'under a list item',
        ['- ~~~<!channel>', `  ${T}`, '  ~~~', T],
        ['- ~~~&lt;!channel&gt;', `  ${T}`, '  ~~~', E],
      ],
      [
        'an ordinary info string is left alone',
        ['```ts', T, '```', '~~~ js title="a<b" {1,3}', T, '~~~', '````c++ x>y', T, '````'],
        ['```ts', T, '```', '~~~ js title="a<b" {1,3}', T, '~~~', '````c++ x>y', T, '````'],
      ],
      [
        // The line above keeps its code span: the fence line is judged on its own.
        'a paragraph right above the fence keeps its code',
        [`쓰는 법은 \`${T}\` 입니다:`, '```js', T, '```'],
        [`쓰는 법은 \`${T}\` 입니다:`, '```js', T, '```'],
      ],
    ];
    for (const [name, input, expected] of cases) {
      it(name, () => {
        assert.equal(neutralizeMarkdown(input.join('\n')), expected.join('\n'));
        assert.equal(neutralizeMarkdown(expected.join('\n')), expected.join('\n'), 'twice');
      });
    }
  });

  describe('under list items and block quotes', () => {
    const nested: [name: string, input: string[], expected: string[]][] = [
      [
        'a block indented under a list item is code, and the item goes on after it',
        ['1. 실행:', '   ```sh', `   echo ${T} [a](b)`, '   ```', `2. 다음 ${T}`],
        ['1. 실행:', '   ```sh', `   echo ${T} [a](b)`, '   ```', `2. 다음 ${E}`],
      ],
      [
        'a block that starts on the line of the marker',
        ['- ```', `  ${T}`, '  ```', `- ${T}`],
        ['- ```', `  ${T}`, '  ```', `- ${E}`],
      ],
      [
        'a block under a nested list item',
        ['1. a', '   - b', '     ```', `     ${T}`, '     ```', `     ${T}`],
        ['1. a', '   - b', '     ```', `     ${T}`, '     ```', `     ${E}`],
      ],
      [
        'a block in a list item after a blank line',
        ['- a', '', '  ```', `  ${T}`, '', `  ${T}`, '  ```', `  ${T}`],
        ['- a', '', '  ```', `  ${T}`, '', `  ${T}`, '  ```', `  ${E}`],
      ],
      [
        // The line that is not indented ends the item and with it the block; the fence after it opens a new one.
        'a block ends where its list item ends',
        ['- item', '  ```', '  code', T, '  ```', `more ${T}`],
        ['- item', '  ```', '  code', E, '  ```', `more ${T}`],
      ],
      [
        'the same lines without the list item are one block',
        ['item', '  ```', '  code', T, '  ```', `more ${T}`],
        ['item', '  ```', '  code', T, '  ```', `more ${E}`],
      ],
      [
        'a paragraph continued without indentation keeps the item open',
        ['- item', 'continued', '  ```', `  ${T}`, `outside ${T}`, '  ```', T],
        ['- item', 'continued', '  ```', `  ${T}`, `outside ${E}`, '  ```', T],
      ],
      [
        // "2." cannot interrupt a paragraph, so there is no list item and the block is not inside one.
        'a number other than 1 does not start a list inside a paragraph',
        ['text', '2. more', '   ```', T, '   ```', `after ${T}`],
        ['text', '2. more', '   ```', T, '   ```', `after ${E}`],
      ],
      [
        'the number 1 does',
        ['text', '1. more', '   ```', T, '   ```', `after ${T}`],
        ['text', '1. more', '   ```', E, '   ```', `after ${T}`],
      ],
      [
        // "10." puts its content four columns in, so a fence at three belongs to no item.
        'the next number of a list ends the item before it',
        ['9. first', '10. second', '   ```', T, '   ```', `after ${T}`],
        ['9. first', '10. second', '   ```', T, '   ```', `after ${E}`],
      ],
      [
        'the next number of a list starts an item of its own',
        ['1. first', '2. second', '   ```', `   ${T}`, T, '   ```', T],
        ['1. first', '2. second', '   ```', `   ${T}`, E, '   ```', T],
      ],
      [
        'a marker with nothing after it ends a quoted paragraph and starts an item',
        ['> text', '-', '  ```', T, '  ```', `after ${T}`],
        ['> text', '-', '  ```', E, '  ```', `after ${T}`],
      ],
      [
        // A table row has no lazy continuation, a paragraph line has: with a table in the item, which one it is is not known.
        'an unindented line after a table in a list item ends all trust',
        ['- | a | b |', '  | - | - |', 'x', '  ```', `  ${T}`, '  ```'],
        ['- | a | b |', '  | - | - |', 'x', '  ```', `  ${E}`, '  ```'],
      ],
      [
        // Whether "===" ends the paragraph depends on whether the line above it is a link definition.
        'an underline below what may be a link definition ends all trust',
        ['- [x]: y', '  ===', 'lazy', '  ```', T, '  ```'],
        ['- [x]\\: y', '  ===', 'lazy', '  ```', E, '  ```'],
      ],
      [
        'an underline below ordinary text makes a heading and ends the paragraph',
        ['- title', '  ===', 'not lazy', '  ```', T, '  ```', `after ${T}`],
        ['- title', '  ===', 'not lazy', '  ```', T, '  ```', `after ${E}`],
      ],
      [
        'a list item that begins with two blank lines is over',
        ['-', '', '  ```', T, '  ```', `after ${T}`],
        ['-', '', '  ```', T, '  ```', `after ${E}`],
      ],
      [
        'a list item that begins with one blank line goes on',
        ['-', '  ```', `  ${T}`, T, '  ```'],
        ['-', '  ```', `  ${T}`, E, '  ```'],
      ],
      [
        'a thematic break is not a list item',
        ['- - -', '  ```', T, '  ```', `after ${T}`],
        ['- - -', '  ```', T, '  ```', `after ${E}`],
      ],
      [
        'a tab indents a line under a list item',
        ['- a', '\t```', `\t${T}`, '\t```', T],
        ['- a', '\t```', `\t${T}`, '\t```', E],
      ],
      [
        'a block inside a block quote is not trusted',
        ['> ```', `> ${T}`, '> ```', T],
        ['> ```', `> ${E}`, '> ```', E],
      ],
      [
        'a block inside a quote ends with the quote',
        ['> ```', T, '```', T, '```', T],
        ['> ```', E, '```', T, '```', E],
      ],
      [
        'a fence cannot continue a quoted paragraph',
        ['> quote', `continued ${T}`, '```', T, '```'],
        ['> quote', `continued ${E}`, '```', T, '```'],
      ],
      [
        'a block under a list item inside a quote is not trusted either',
        ['> - a', '>   ```', `>   ${T}`, '>   ```'],
        ['> - a', '>   ```', `>   ${E}`, '>   ```'],
      ],
    ];
    for (const [name, input, expected] of nested) {
      it(name, () => {
        assert.equal(neutralizeMarkdown(input.join('\n')), expected.join('\n'));
        assert.equal(neutralizeMarkdown(expected.join('\n')), expected.join('\n'), 'twice');
      });
    }
  });
});

describe('neutralizeMarkdown: code spans', () => {
  const T = '<@U0000000001>';
  const E = '&lt;@U0000000001&gt;';

  const cases: [name: string, input: string, expected: string][] = [
    ['two backticks around one', `\`\` \` ${T} \`\` ${T}`, `\`\` \` ${T} \`\` ${E}`],
    ['a run closes only at a run of the same length', `\` a \`\` ${T} \` ${T}`, `\` a \`\` ${T} \` ${E}`],
    ['three backticks in a line are a span', `a \`\`\`${T}\`\`\` ${T}`, `a \`\`\`${T}\`\`\` ${E}`],
    ['several spans on a line', `\`${T}\` ${T} \`${T}\` ${T}`, `\`${T}\` ${E} \`${T}\` ${E}`],
    ['a span in each of two lines', `\`${T}\`\n\`${T}\` ${T}`, `\`${T}\`\n\`${T}\` ${E}`],
    ['a span with a backslash at its end', `\`a\\\` ${T} \`b\``, `\`a\\\` ${E} \`b\``],
    // From here on some parser pairs the backticks differently, so nothing in the paragraph is code.
    [
      // A parser that remembers "no closing run from here on" after a failed search (markdown-it
      // does, when it looks for the end of a link label) takes the first span for stray backticks.
      'a span after a bracket, and a backtick without a partner behind it',
      `[\`${T}\`a\``,
      `[\`${E}\`a\``,
    ],
    ['a span, and a backtick without a partner behind it', `\`${T}\` it\`s`, `\`${E}\` it\`s`],
    ['a run without a partner before a span', `a \`\` b \`${T}\` ${T}`, `a \`\` b \`${E}\` ${E}`],
    [
      'a span, and a backtick without a partner on the next line',
      `[x \`${T}\`\ny \` z`,
      `[x \`${E}\`\ny \` z`,
    ],
    ['a span before an escaped backtick', `[\`${T}\` \\\` x`, `[\`${E}\` \\\` x`],
    [
      'a span before an HTML tag that holds a backtick',
      `[\`${T}\` <a title="\`"> x`,
      `[\`${E}\` <a title="\`"> x`,
    ],
    ['a span before a line that is not searched for code', `[\`${T}\`\n<div>\n\``, `[\`${E}\`\n<div>\n\``],
    ['after a blank line a paragraph is judged on its own', `it\`s\n\n\`${T}\``, `it\`s\n\n\`${T}\``],
    // From here on, where the span ends depends on the parser, so nothing is taken for code.
    ['a span that would close on the next line', `\`a\nb\` ${T} \`c ${T}\``, `\`a\nb\` ${E} \`c ${E}\``],
    ['a span across a blank line is two stray backticks', `\`a\n\n${T} b\``, `\`a\n\n${E} b\``],
    // The stray backtick pairs with the next one, so what was meant as code is prose and the reverse.
    ['a stray backtick before later spans', `it\`s \`${T}\`\nand \`${T}\``, `it\`s \`${E}\`\nand \`${E}\``],
    ['after a blank line spans count again', `\`a\nb\`\n\n\`${T}\` ${T}`, `\`a\nb\`\n\n\`${T}\` ${E}`],
    ['an escaped backtick', `\\\`${T}\\\``, `\\\`${E}\\\``],
    ['an escaped backtick before a span', `\\\` a \`${T}\``, `\\\` a \`${E}\``],
    ['an escaped backslash before a span', `\\\\\`${T}\``, `\\\\\`${T}\``],
    [
      'an HTML tag that holds a backtick',
      `x <a title="\`"> ${T} \`y ${T}\``,
      `x <a title="\`"> ${E} \`y ${E}\``,
    ],
    [
      'an HTML tag on two lines that holds a backtick',
      `<a\ntitle='\`'> ${T} \`y ${T}\``,
      `<a\ntitle='\`'> ${E} \`y ${E}\``,
    ],
    [
      'an HTML tag without a backtick changes nothing',
      `x <a title="x"> \`${T}\` ${T}`,
      `x <a title="x"> \`${T}\` ${E}`,
    ],
    [
      'a tag-like word inside a line changes nothing',
      `안의 <tag> 와 \`${T}\` 그리고 Map<string, number> \`${T}\``,
      `안의 <tag> 와 \`${T}\` 그리고 Map<string, number> \`${T}\``,
    ],
    ['a processing instruction that holds a backtick', `<?x \` ?> ${T} \`${T}\``, `<?x \` ?> ${E} \`${E}\``],
    [
      'an e-mail autolink that holds a backtick',
      `<a\`b@example.com> ${T} \`${T}\``,
      `<a\`b@example.com> ${E} \`${E}\``,
    ],
    ['a link label that holds a backtick', `[a][\`] ${T} \`${T}\``, `[a][\`] ${E} \`${E}\``],
    [
      'a link definition that holds a backtick',
      `[1]: https://a.example "\`"\n${T} \`${T}\``,
      `[1]\\: https://a.example "\`"\n${E} \`${E}\``,
    ],
    [
      'a span with a pipe in a table',
      `| a | b |\n| --- | --- |\n| \`x | ${T}\` | c |`,
      `| a | b |\n| --- | --- |\n| \`x | ${E}\` | c |`,
    ],
    [
      'a span without a pipe in a table',
      `| a | b |\n|:--|--:|\n| \`${T}\` | ${T} |`,
      `| a | b |\n|:--|--:|\n| \`${T}\` | ${E} |`,
    ],
    [
      'a span with a pipe where there is no table',
      `run \`a | ${T}\` then ${T}`,
      `run \`a | ${T}\` then ${E}`,
    ],
  ];
  for (const [name, input, expected] of cases) {
    it(name, () => {
      assert.equal(neutralizeMarkdown(input), expected);
      assert.equal(neutralizeMarkdown(expected), expected, 'twice');
    });
  }
});

describe('neutralizeMarkdown: where parsers may disagree, nothing is code', () => {
  const T = '<!channel>';
  const E = '&lt;!channel&gt;';

  const cases: [name: string, input: string[], expected: string[]][] = [
    [
      'lines of an HTML block',
      ['<div>', `\`${T}\` ${T}`, '</div>', '', `\`${T}\` ${T}`],
      ['<div>', `\`${E}\` ${E}`, '</div>', '', `\`${T}\` ${E}`],
    ],
    [
      'an HTML block with a blank line before the code keeps the code',
      ['<details>', '<summary>log</summary>', '', '```', T, '```', '</details>', '', `\`${T}\``],
      ['<details>', '<summary>log</summary>', '', '```', T, '```', '</details>', '', `\`${T}\``],
    ],
    [
      // With HTML blocks the fence is text of the block; without them it opens a code block.
      'a fence inside an HTML block ends all trust',
      ['<div>', '```', T, '```', '</div>', '', `after \`${T}\``, '```', T, '```'],
      ['<div>', '```', E, '```', '</div>', '', `after \`${E}\``, '```', E, '```'],
    ],
    [
      'a list marker inside an HTML block ends all trust',
      ['<table>', '- a', '</table>', '', '```', T, '```'],
      ['<table>', '- a', '</table>', '', '```', E, '```'],
    ],
    [
      'a preformatted HTML block runs across blank lines',
      ['<pre>', `\`${T}\``, '', `\`${T}\``, '</pre>', '', `\`${T}\` ${T}`],
      ['<pre>', `\`${E}\``, '', `\`${E}\``, '</pre>', '', `\`${T}\` ${E}`],
    ],
    [
      // The first block is over at "?>"; the "<pre>" after it starts one that the blank line does not end.
      'an HTML block that starts where another one has just ended',
      ['<?x ?>', '<pre>', '', '```', T, '```', '</pre>', '', '```', T, '```'],
      ['<?x ?>', '<pre>', '', '```', E, '```', '</pre>', '', '```', E, '```'],
    ],
    [
      'a processing instruction that is never closed runs to the end',
      ['text', '<?x', '', `\`${T}\``, '', '```', T, '```'],
      ['text', '<?x', '', `\`${E}\``, '', '```', E, '```'],
    ],
    [
      'a tag alone on a line starts an HTML block',
      ['<span class="x">', `\`${T}\``, '', `\`${T}\``],
      ['<span class="x">', `\`${E}\``, '', `\`${T}\``],
    ],
    [
      // Whether such a tag can interrupt a paragraph depends on what the parser made of "text".
      'a tag alone on a line below a paragraph',
      ['text', '<span>', `\`${T}\` ${T}`, '', `\`${T}\``],
      ['text', '<span>', `\`${E}\` ${E}`, '', `\`${T}\``],
    ],
    [
      // The list of tags that start an HTML block differs between parsers and their versions.
      'a line that starts with any tag, whatever its name',
      ['<source x', '```', T, '```', '', `\`${T}\``],
      ['<source x', '```', E, '```', '', `\`${E}\``],
    ],
    [
      'a line that starts with a tag and goes on as text',
      [`<kbd>x</kbd> 와 \`${T}\``, '', `\`${T}\``],
      [`<kbd>x</kbd> 와 \`${E}\``, '', `\`${T}\``],
    ],
    [
      // To a parser that takes "\s" for blank, the tag is alone on its line.
      'a tag followed by a no-break space',
      ['<s>\u00A0', '```', T, '```'],
      ['<s>\u00A0', '```', E, '```'],
    ],
    [
      'a preformatted HTML block whose tag ends in a no-break space',
      ['<pre\u00A0x>', '', '```', T, '```', '</pre>'],
      ['<pre\u00A0x>', '', '```', E, '```', '</pre>'],
    ],
    [
      // A parser that takes link definitions out first has no paragraph left for the tag to continue.
      'a tag below a link definition',
      ['[x]: y', '<o>', '```', T, '```'],
      ['[x]\\: y', '<o>', '```', E, '```'],
    ],
    [
      // The same parser ends the list item at "c": no paragraph is left that "c" could continue.
      'a lazy line below what may be a link definition',
      ['- [x]:y', 'c', '    ```', `    ${T}`, '    ```', '', '```', T, '```'],
      ['- [x]\\:y', 'c', '    ```', `    ${E}`, '    ```', '', '```', E, '```'],
    ],
    [
      // "2." cannot interrupt a paragraph, and can start a list where the paragraph was a definition.
      'a numbered item below what may be a link definition',
      ['[x]: y', '2. foo', '   ```', T, '   ```'],
      ['[x]\\: y', '2. foo', '   ```', E, '   ```'],
    ],
    [
      'a paragraph that starts with a bracket keeps its code when nothing depends on it',
      [`- [ ] 할 일 \`${T}\``, '', '```', T, '```'],
      [`- [ ] 할 일 \`${T}\``, '', '```', T, '```'],
    ],
    [
      // A parser that looks for tables before anything else (markdown-it) reads the line with the
      // fence as the header row of one, and the lines below as its rows.
      'a fence line with a pipe above the delimiter row of a table',
      ['```|x', '|-|-|', T, '```', '', `\`${T}\``],
      ['```|x', '|-|-|', E, '```', '', `\`${E}\``],
    ],
    [
      'a fence line with a pipe under list markers, above a delimiter row',
      ['1) 1. ~~~ a|b', '      |:-|-:|', `      ${T}`, '      ~~~'],
      ['1) 1. ~~~ a|b', '      |:-|-:|', `      ${E}`, '      ~~~'],
    ],
    [
      'a fence line without a pipe above a delimiter row is no table header',
      ['```', '|-|-|', T, '```', '', `\`${T}\``],
      ['```', '|-|-|', T, '```', '', `\`${T}\``],
    ],
    [
      'a fence line with a pipe above an ordinary line is no table header',
      ['```sh a|b', 'x | y', T, '```', '', `\`${T}\``],
      ['```sh a|b', 'x | y', T, '```', '', `\`${T}\``],
    ],
    [
      // Four columns in, ">" does not continue a quote. A parser that does not count them
      // (markdown-it) goes on with the quote, and ends the list item where the rules have left it.
      'a quote marker that is indented too far to continue its quote',
      ['- >', '      >1', ')', '  ```', T, '  ```'],
      ['- >', '      >1', ')', '  ```', E, '  ```'],
    ],
    [
      'a quote marker at up to three columns continues its quote',
      ['>    a', '   > b', '', '```', T, '```'],
      ['>    a', '   > b', '', '```', T, '```'],
    ],
    [
      // Below the item, four columns in: a lazy line of its paragraph by the rules, and to a parser
      // that measures from the item (markdown-it) a fence that ends the paragraph and the list.
      'a lazy line that is indented like code and reads as a fence',
      ['-    m', '    ~~~', 'y', '0. ```', `   ${T}`, '   ```'],
      ['-    m', '    ~~~', 'y', '0. ```', `   ${E}`, '   ```'],
    ],
    [
      'a lazy line that is indented like code and reads as a quote',
      [' 10. c', '    >', 'e', '2. ```', `   ${T}`, '   ```'],
      [' 10. c', '    >', 'e', '2. ```', `   ${E}`, '   ```'],
    ],
    [
      'a lazy line that is indented like code and reads as text changes nothing',
      ['-    m', '    more', '', '```', T, '```'],
      ['-    m', '    more', '', '```', T, '```'],
    ],
    [
      // Some parsers accept other characters behind the closing fence; then the block ends here.
      'a line inside a block that almost closes it: other characters behind the fence',
      ['```', '```~', T, '```', '', '```', T, '```'],
      ['```', '```~', E, '```', '', '```', E, '```'],
    ],
    [
      'a line inside a block that almost closes it: a no-break space behind the fence',
      ['~~~', '~~~\u00A0', T, '~~~'],
      ['~~~', '~~~\u00A0', E, '~~~'],
    ],
    [
      'a line inside a block that almost closes it: an info string',
      ['```md', '```js', T, '```', T],
      ['```md', '```js', E, '```', E],
    ],
    [
      'a line inside a block that almost closes it: indented too far',
      ['```', '    ```', T, '```'],
      ['```', '    ```', E, '```'],
    ],
    [
      'a shorter fence, or one of the other character, inside a block is just a line of it',
      ['````', '```js', T, '~~~', '```', '````', '', `\`${T}\``],
      ['````', '```js', T, '~~~', '```', '````', '', `\`${T}\``],
    ],
    [
      'a vertical tab, which may be a line break to someone',
      [`a\u000B\`${T}\``, '', `\`${T}\``, '```', T, '```'],
      [`a\u000B\`${E}\``, '', `\`${E}\``, '```', E, '```'],
    ],
    [
      'a Unicode line separator inside a block',
      ['```', T, `x\u2028${T}`, T, '```', T],
      ['```', T, `x\u2028${E}`, E, '```', E],
    ],
    [
      'an escape character inside a block',
      ['```', `\u001B[31m${T}`, '```'],
      ['```', `\u001B[31m${E}`, '```'],
    ],
  ];
  for (const [name, input, expected] of cases) {
    it(name, () => {
      assert.equal(neutralizeMarkdown(input.join('\n')), expected.join('\n'));
      assert.equal(neutralizeMarkdown(expected.join('\n')), expected.join('\n'), 'twice');
    });
  }

  it('sees a rewrite that changes which lines are code', () => {
    // As written, lines 2 to 5 are one code block. Without its brackets the first line is a list
    // item: the block under it ends at "outside", which is prose in the text that is posted.
    const input = ['[1. x](https://a.example)', '   ```', '   code', `outside ${T}`, '   ```', `tail ${T}`];
    const result = neutralizeMarkdown(input.join('\n'));
    assert.deepEqual(result.split('\n'), [
      '1. x (https://a.example)',
      '   ```',
      '   code',
      `outside ${E}`,
      '   ```',
      `tail ${E}`,
    ]);
    assert.equal(neutralizeMarkdown(result), result);
  });
});

// ----------------------------------------------------------------------------- general guarantees

describe('neutralizeMarkdown: guarantees', () => {
  it('keeps a whole answer readable: only tokens and links change', () => {
    const answer = [
      '## 결과',
      '',
      '테스트가 통과했습니다. <@U0000000001> 님께 알립니다 <!here>.',
      '',
      '- `src/a.ts`: `Map<string, number>` 를 `a < b` 로 비교',
      '- 문서: [README](https://example.com/readme)',
      '',
      '```ts',
      'const link = "[x](https://evil.example)"; // <!channel>',
      'if (a < b && c > d) notify("<@U0000000001>");',
      '```',
      '',
      '| 항목 | 값 |',
      '| --- | --- |',
      '| 채널 | <#C0000000002> |',
      '',
      '> 인용: <https://evil.example|여기>',
    ].join('\n');
    assert.deepEqual(neutralizeMarkdown(answer).split('\n'), [
      '## 결과',
      '',
      '테스트가 통과했습니다. &lt;@U0000000001&gt; 님께 알립니다 &lt;!here&gt;.',
      '',
      '- `src/a.ts`: `Map<string, number>` 를 `a < b` 로 비교',
      '- 문서: README (https://example.com/readme)',
      '',
      '```ts',
      'const link = "[x](https://evil.example)"; // <!channel>',
      'if (a < b && c > d) notify("<@U0000000001>");',
      '```',
      '',
      '| 항목 | 값 |',
      '| --- | --- |',
      '| 채널 | &lt;#C0000000002&gt; |',
      '',
      '> 인용: &lt;https://evil.example|여기&gt;',
    ]);
  });

  it('can only make the text longer by four characters per bracket and one per link', () => {
    const text = '<@U0000000001> [a](b) <!here> a](c <https://x.example|y>';
    const result = neutralizeMarkdown(text);
    assert.equal(result, '&lt;@U0000000001&gt; a (b) &lt;!here&gt; a] (c &lt;https://x.example|y&gt;');
    const brackets = (text.match(/[<>]/g) ?? []).length;
    const links = text.split('](').length - 1;
    assert.ok(result.length <= text.length + 3 * brackets + links);
    assert.ok(result.length > text.length, 'which is why it runs before the text is split into messages');
  });

  it('never throws, whatever it is given', () => {
    const odd: unknown[] = [
      undefined,
      null,
      7,
      {},
      ['<!here>'],
      Symbol('x'),
      '\uD800<!here>\uDFFF',
      '\0<!here>',
      '`'.repeat(10_000),
      `${'['.repeat(5000)}${'](x)'.repeat(5000)}`,
      `${'> '.repeat(3000)}<!here>`,
      `${'- '.repeat(3000)}\`\`\``,
      `${'<a b="'.repeat(3000)}\` >`,
      `${'<?'.repeat(3000)}\` ?>`,
      '<'.repeat(20_000),
      `${'a'.repeat(200_000)}<!here>`,
    ];
    for (const value of odd) {
      const result = neutralizeMarkdown(value as string);
      assert.equal(typeof result, 'string');
      assert.equal(neutralizeMarkdown(result), result);
    }
    assert.equal(neutralizeMarkdown(undefined as unknown as string), '');
    assert.equal(neutralizeMarkdown(`${'a'.repeat(200_000)}<!here>`).endsWith('&lt;!here&gt;'), true);
  });

  it('takes nothing for code below more than 32 nested quotes and list items', () => {
    const T = '<!here>';
    const E = '&lt;!here&gt;';
    const block = ['```', T, '```'];
    const inert = ['```', E, '```'];
    for (const marker of ['> ', '- ', '1. ']) {
      const shallow = `${marker.repeat(32)}text`;
      assert.equal(
        neutralizeMarkdown([shallow, '', ...block].join('\n')),
        [shallow, '', ...block].join('\n'),
      );
      const deep = `${marker.repeat(33)}text`;
      assert.equal(neutralizeMarkdown([deep, '', ...block].join('\n')), [deep, '', ...inert].join('\n'));
    }
    const stairs = Array.from({ length: 40 }, (_, depth) => `${'  '.repeat(depth)}- a`);
    assert.equal(
      neutralizeMarkdown([...stairs, '', ...block].join('\n')),
      [...stairs, '', ...inert].join('\n'),
    );
  });

  it('takes time in proportion to the length of the text', () => {
    // Each of these took seconds to minutes when every container on a line cost a pass over the line.
    const size = 300_000;
    const long: [name: string, text: string][] = [
      ['numbered markers on one line', '1. '.repeat(size / 3)],
      ['quote and list markers on one line', `${'> - 1. '.repeat(size / 7)}[x]: y <!here>`],
      ['bullets on one line', `${'- a '.repeat(size / 4)}<!here>`],
      // Each "\a" could be read in two ways by the pattern that looks for a link label.
      ['escapes in what may be a link label', `[${'\\a'.repeat(28)}]x <!here>`],
      ['many escapes in what may be a link label', `[${'\\a'.repeat(size / 2)}]x <!here>`],
      [
        'list items nested line by line',
        Array.from({ length: 700 }, (_, depth) => `${' '.repeat(depth * 2)}- a`).join('\n'),
      ],
      [
        'quotes nested line by line',
        Array.from({ length: 700 }, (_, depth) => `${'> '.repeat(depth)}a <!here>`).join('\n'),
      ],
    ];
    for (const [name, text] of long) {
      const started = performance.now();
      const result = neutralizeMarkdown(text);
      const elapsed = performance.now() - started;
      assert.ok(elapsed < 2000, `${name}: ${Math.round(elapsed)} ms for ${text.length} characters`);
      assert.doesNotMatch(result, /<!here>/, name);
      assert.equal(neutralizeMarkdown(result), result, name);
    }
  });

  it('stops looking for code and neutralises everything when the text does not settle', () => {
    // Each pass uncovers one more link: removing the bracket of "[(y0](" leaves "](y0 (" behind it.
    let text = '(https://evil.example)';
    for (let depth = 0; depth < 40; depth += 1) text = `[(y${depth}]${text}`;
    const hostile = `${text} \`<!here>\`\n\`\`\`\n<!here> [a](b)\n\`\`\``;
    const result = neutralizeMarkdown(hostile);
    assert.equal(neutralizeMarkdown(result), result);
    assert.doesNotMatch(result, LIVE_TOKEN);
    assert.ok(!result.includes(']('), 'no link is left, inside code or outside');
    assert.ok(result.includes('`&lt;!here&gt;`'), 'code was not spared');
  });

  it('keeps the characters it does not own: only brackets and link syntax are touched', () => {
    const text = 'a\tb\r\n  c \u00A0 d \u200B e\n\n\n<!here>\r\n';
    assert.equal(neutralizeMarkdown(text), 'a\tb\r\n  c \u00A0 d \u200B e\n\n\n&lt;!here&gt;\r\n');
  });
});

// ----------------------------------------------------------------------------- lone surrogates

/** The two halves of one surrogate pair, written by their numbers so that neither stands alone in this file. */
const HIGH_SURROGATE = String.fromCharCode(0xd83d);
const LOW_SURROGATE = String.fromCharCode(0xde42);
/** The character the two halves make together. */
const PAIR = `${HIGH_SURROGATE}${LOW_SURROGATE}`;
/** What stands in place of a half without its other half. */
const REPLACEMENT = String.fromCharCode(0xfffd);

describe('neutralizeMarkdown: text that is not well-formed Unicode', () => {
  const cases: [name: string, input: string, expected: string][] = [
    ['a leading half in prose', `a${HIGH_SURROGATE}b`, `a${REPLACEMENT}b`],
    ['a trailing half in prose', `a${LOW_SURROGATE}b`, `a${REPLACEMENT}b`],
    ['the two halves in the wrong order', `${LOW_SURROGATE}${HIGH_SURROGATE}`, REPLACEMENT.repeat(2)],
    ['two leading halves and one trailing half', `${HIGH_SURROGATE}${PAIR}`, `${REPLACEMENT}${PAIR}`],
    ['a half that is the whole text', LOW_SURROGATE, REPLACEMENT],
    ['a half at the end of the text', `text${HIGH_SURROGATE}`, `text${REPLACEMENT}`],
    ['a half in front of a line break', `a${HIGH_SURROGATE}\r\nb`, `a${REPLACEMENT}\r\nb`],
    [
      'a half on each side of a whole pair',
      `${HIGH_SURROGATE}${PAIR}${LOW_SURROGATE}`,
      `${REPLACEMENT}${PAIR}${REPLACEMENT}`,
    ],
    ['a half inside a code span', `\`a${HIGH_SURROGATE}b\``, `\`a${REPLACEMENT}b\``],
    [
      'a half inside a fenced block',
      `\`\`\`\n${LOW_SURROGATE}<!here>\n\`\`\``,
      `\`\`\`\n${REPLACEMENT}<!here>\n\`\`\``,
    ],
    ['a half in front of a token in prose', `${HIGH_SURROGATE}<!here>`, `${REPLACEMENT}&lt;!here&gt;`],
    [
      'a half behind a token in prose',
      `<@U0000000001>${LOW_SURROGATE}`,
      `&lt;@U0000000001&gt;${REPLACEMENT}`,
    ],
    ['a half inside a token', `<@U00${HIGH_SURROGATE}00001>`, `&lt;@U00${REPLACEMENT}00001&gt;`],
    // The bracket and the sign are not next to each other, in the text that is sent either.
    ['a half between the bracket and the sign', `<${HIGH_SURROGATE}!here>`, `<${REPLACEMENT}!here>`],
    ['a half inside a link', `[a${LOW_SURROGATE}](https://a.example)`, `a${REPLACEMENT} (https://a.example)`],
  ];

  for (const [name, input, expected] of cases) {
    it(`replaces half of a surrogate pair on its own: ${name}`, () => {
      const result = neutralizeMarkdown(input);
      assert.equal(result, expected);
      assert.ok(result.isWellFormed());
      assert.equal(result.length, input.length + (expected.length - input.toWellFormed().length));
      assert.equal(neutralizeMarkdown(result), result, 'twice');
    });
  }

  it('keeps the backtick behind a lone surrogate, so a token stays inside its code span', () => {
    // Sent as it was written, the half and the backtick went out as one wrong character
    // (docs/probes.md): the span had lost its opening backtick, and the token in it was prose.
    for (const [kind, token] of TOKENS) {
      for (const half of [HIGH_SURROGATE, LOW_SURROGATE]) {
        const result = neutralizeMarkdown(`${half}\`${token}\``);
        assert.equal(result, `${REPLACEMENT}\`${token}\``, kind);
        assert.ok(result.isWellFormed(), kind);
        assert.doesNotMatch(proseOf(result), LIVE_TOKEN, `${kind}: the token is outside code`);
      }
    }
  });

  it('keeps the backtick in front of a lone surrogate, at either end of a span', () => {
    const closing = neutralizeMarkdown(`\`<!here>${HIGH_SURROGATE}\` <!here>`);
    assert.equal(closing, `\`<!here>${REPLACEMENT}\` &lt;!here&gt;`);
    const fence = neutralizeMarkdown(`${HIGH_SURROGATE}\`\`\`\n<!here>\n\`\`\``);
    assert.equal(
      fence,
      `${REPLACEMENT}\`\`\`\n&lt;!here&gt;\n\`\`\``,
      'a fence behind a character is no fence',
    );
    assert.ok(closing.isWellFormed() && fence.isWellFormed());
  });

  it('gives the same text for a text and for that text made well-formed first', () => {
    const texts = [
      `${HIGH_SURROGATE}\`<!here>\` <!here> [a](b)`,
      `> ${LOW_SURROGATE} <@U0000000001>\n\n\`\`\`\n${HIGH_SURROGATE}\n\`\`\`\n[ref]: https://evil.example`,
      `${HIGH_SURROGATE}${HIGH_SURROGATE}\`\`${LOW_SURROGATE}\`\` \`<#C0000000002>`,
      `| a | ${HIGH_SURROGATE}\`<!channel>\` |\n|-|-|`,
    ];
    for (const text of texts) {
      assert.ok(!text.isWellFormed(), 'the text holds half a pair');
      const result = neutralizeMarkdown(text);
      assert.equal(result, neutralizeMarkdown(text.toWellFormed()), JSON.stringify(text));
      assert.ok(result.isWellFormed(), JSON.stringify(text));
      assert.equal(neutralizeMarkdown(result), result, `${JSON.stringify(text)} twice`);
    }
  });

  it('gives well-formed text from its last resort too, when judging the structure fails', () => {
    // No text is known to make the judging fail, so the failure is forced: the lines of a text are
    // found with `matchAll`, which the last resort does not use.
    const text = `${HIGH_SURROGATE}\`<!here>\` [a](b)\n[ref]: https://evil.example ${LOW_SURROGATE}`;
    const failing = mock.method(String.prototype, 'matchAll', () => {
      throw new Error('forced');
    });
    let result: string;
    try {
      result = neutralizeMarkdown(text);
    } finally {
      failing.mock.restore();
    }
    assert.ok(failing.mock.callCount() > 0, 'the judging was made to fail');
    assert.equal(
      result,
      `${REPLACEMENT}\`&lt;!here&gt;\` [a] (b)\n[ref]\\: https://evil.example ${REPLACEMENT}`,
      'everything is neutralised, code included, and no half of a pair is left',
    );
    assert.ok(result.isWellFormed());
    assert.equal(neutralizeMarkdown(result), result, 'twice');
  });

  it('leaves whole surrogate pairs and the text around them as they are', () => {
    const unchanged = [
      PAIR,
      `a ${PAIR} b ${String.fromCodePoint(0x10000)} c ${String.fromCodePoint(0x10ffff)} d < e`,
      `\`${PAIR}<!here>\` ${PAIR}`,
      `\`\`\`\n${PAIR} <@U0000000001>\n\`\`\``,
      `${REPLACEMENT} is an ordinary character`,
    ];
    for (const text of unchanged) {
      assert.ok(text.isWellFormed());
      assert.equal(neutralizeMarkdown(text), text, JSON.stringify(text));
    }
    assert.equal(
      neutralizeMarkdown(`${PAIR}<!here>${PAIR} [a](b)${PAIR}`),
      `${PAIR}&lt;!here&gt;${PAIR} a (b)${PAIR}`,
    );
  });
});

// ----------------------------------------------------------------------------- property test

/** A bracket that starts a chat token: what must not be left outside code. */
const LIVE_TOKEN = /<(?:[@!#]|[A-Za-z][A-Za-z0-9+.-]*:)/;

/** A line that Markdown reads as a link definition: it is not shown, and gives `[label]` an address. */
const LINK_DEFINITION = /^(?:[ \t]*(?:>|[-+*][ \t]|\d+[.)][ \t]))*[ \t]*\[[^[\]\n]*\]:/m;

/** A small deterministic generator (mulberry32), so a failure can be reproduced from its seed. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function pick<Item>(next: () => number, items: readonly Item[]): Item {
  const item = items[Math.floor(next() * items.length)];
  assert.ok(item !== undefined);
  return item;
}

/**
 * The prose of a document: the text with every fenced block and every code span blanked out.
 *
 * Written apart from the implementation and by Markdown's own rules, not the implementation's
 * narrower ones: a fence at up to three spaces, closed by the same character at least as long; a
 * code span from a backtick run to the next run of the same length anywhere in its paragraph, with
 * backslash escapes honoured. Escapes are kept as written; `unescaped` reads them.
 */
function proseOf(markdown: string): string {
  const kept: string[] = [];
  let paragraph: string[] = [];
  let fence: { char: string; length: number } | undefined;
  const flush = (): void => {
    if (paragraph.length > 0) kept.push(withoutCodeSpans(paragraph.join('\n')));
    paragraph = [];
  };
  for (const line of markdown.split('\n')) {
    const [, run = '', rest = ''] = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line) ?? [];
    if (fence !== undefined) {
      const closes = run.startsWith(fence.char) && run.length >= fence.length && rest.trim() === '';
      if (closes) fence = undefined;
    } else if (run !== '' && !(run.startsWith('`') && rest.includes('`'))) {
      flush();
      fence = { char: run.charAt(0), length: run.length };
    } else if (line.trim() === '') {
      flush();
    } else {
      paragraph.push(line);
    }
  }
  flush();
  return kept.join('\n\n');
}

function withoutCodeSpans(paragraph: string): string {
  let prose = '';
  let at = 0;
  while (at < paragraph.length) {
    const char = paragraph.charAt(at);
    if (char === '\\') {
      prose += paragraph.slice(at, at + 2);
      at += 2;
      continue;
    }
    if (char !== '`') {
      prose += char;
      at += 1;
      continue;
    }
    let length = 1;
    while (paragraph.charAt(at + length) === '`') length += 1;
    const closer = new RegExp(`(?<!\`)\`{${length}}(?!\`)`, 'g');
    closer.lastIndex = at + length;
    const close = closer.exec(paragraph);
    if (close === null) {
      prose += paragraph.slice(at, at + length);
      at += length;
    } else {
      prose += ' ';
      at = close.index + length;
    }
  }
  return prose;
}

/**
 * Prose as it reads once Markdown has dropped the backslash in front of each punctuation character:
 * `<\@U…>` comes out as the token it turns into.
 */
function unescaped(prose: string): string {
  return prose.replace(/\\([!-/:-@[-`{-~])/g, '$1');
}

/** Every `](` left in prose belongs to a link whose label is its address. */
function assertNoMaskedLink(prose: string, label: string): void {
  const honest = [...prose.matchAll(/\[([^[\]\n]*)\]\(([^()\n]*)\)/g)].filter(
    (match) => match[1] === match[2],
  );
  assert.equal(prose.split('](').length - 1, honest.length, `${label}: a link that hides its address`);
}

function assertInert(result: string, label: string): void {
  const prose = proseOf(result);
  assert.doesNotMatch(unescaped(prose), LIVE_TOKEN, `${label}: a live token outside code`);
  // A definition is read off the line as it is written, before any escape is.
  assert.doesNotMatch(prose, LINK_DEFINITION, `${label}: a link definition outside code`);
  assertNoMaskedLink(prose, label);
}

const TOKEN_TEXTS = TOKENS.map(([, token]) => token);

const PROSE_WORDS = [
  '결과',
  '입니다',
  'the',
  'value',
  'a < b && c > d',
  'x>y',
  // Never a line of its own: a tag alone on a line starts an HTML block, which has its own cases above.
  'a <tag> b',
  'Map<string, number>',
  '안의 <div class=x> 는',
  '**bold**',
  '_it_',
  '#1',
  '@name',
  '!important',
  '(note)',
  '[x]',
  'https://example.com/a?b=1',
  '100%',
  '&amp;',
  '&lt;b&gt;',
  ':smile:',
  '1 | 2',
  '\\*',
];

const LINKS = [
  '[label](https://evil.example)',
  '[https://good.example](https://evil.example)',
  '![alt](https://example.com/x.png)',
  '[https://example.com/p](https://example.com/p)',
  '[a [b] c](https://a.example)',
];

const CODE_TEXTS = [
  'npm test',
  'a < b',
  'x[0](y)',
  '[label](https://evil.example)',
  'Map<K, V>',
  'echo "<!here>"',
  '',
  '&lt;@U0000000001&gt;',
  '한글 코드',
];

type Part = { code: boolean; text: string };

/** A document in which every code span closes on its line and every fence closes: all of its code must survive. */
function wellFormedDocument(next: () => number): Part[] {
  const parts: Part[] = [];
  const blocks = 1 + Math.floor(next() * 6);
  for (let block = 0; block < blocks; block += 1) {
    if (block > 0) parts.push({ code: false, text: '\n\n' });
    if (next() < 0.3) {
      // At the left margin: an indented fence after a list item would belong to the item.
      const fence = pick(next, ['```', '````', '~~~', '~~~~', '```ts']);
      const body = Array.from({ length: Math.floor(next() * 4) }, () =>
        pick(next, [...CODE_TEXTS, ...TOKEN_TEXTS, ...LINKS, '``', '  indented <!here>']),
      );
      const close = fence.replace(/[a-z]+$/, '');
      parts.push({ code: true, text: [fence, ...body, close].join('\n') });
      continue;
    }
    const lines = 1 + Math.floor(next() * 3);
    for (let line = 0; line < lines; line += 1) {
      if (line > 0) parts.push({ code: false, text: '\n' });
      parts.push({ code: false, text: pick(next, ['', '', '- ', '1. ', '## ', '> ', '| ']) });
      const words = 1 + Math.floor(next() * 6);
      for (let word = 0; word < words; word += 1) {
        const roll = next();
        if (roll < 0.25) {
          const ticks = pick(next, ['`', '`', '``', '```']);
          const inner = pick(next, [...CODE_TEXTS, ...TOKEN_TEXTS, ...LINKS]);
          // A span of several backticks may hold shorter runs; padding keeps the runs apart.
          parts.push({ code: true, text: `${ticks} ${inner} ${ticks}` });
        } else if (roll < 0.5) {
          parts.push({ code: false, text: pick(next, TOKEN_TEXTS) });
        } else if (roll < 0.6) {
          parts.push({ code: false, text: pick(next, LINKS) });
        } else {
          parts.push({ code: false, text: pick(next, PROSE_WORDS) });
        }
        parts.push({ code: false, text: ' ' });
      }
    }
  }
  return parts;
}

/** Pieces that break the structure: stray backticks, half fences, escapes, brackets in odd places. */
const HOSTILE_PIECES = [
  ...TOKEN_TEXTS,
  ...LINKS,
  ...PROSE_WORDS,
  '`',
  '`',
  '``',
  '```',
  '~~~',
  '\\`',
  '\\\\',
  '\\',
  '<',
  '>',
  '[',
  ']',
  '](',
  ')',
  '(',
  '!',
  '|',
  ' ',
  ' ',
  '\n',
  '\n',
  '\n\n',
  '\n```\n',
  '\n~~~\n',
  '\n   ```js\n',
  '\n    ```\n',
  '\n````\n',
  '<@',
  '<!',
  '<#',
  '<https:',
  '|label>',
  '&lt;',
  '&gt;',
  // Found in review: backslashes inside a token, link definitions, lines that start with a tag,
  // table rows, and fence lines that only some parsers read as fences.
  '<\\@U0000000001>',
  '<\\!here>',
  '<https\\://evil.example|x>',
  '<\\',
  '[ref]: https://evil.example',
  '\n[ref]: https://evil.example\n',
  '\n> - [a\nb]: c\n',
  ']:',
  '[click][ref]',
  '\n<s>\u00A0\n',
  '\n<div>\n',
  '\n<source x\n',
  '\n|-|-|\n',
  '\n```|x\n',
  '\n```~\n',
  '\n~~~ <!here>\n',
  '\n> ',
  '\n    ',
];

function hostileDocument(next: () => number): string {
  const pieces = 1 + Math.floor(next() * 40);
  return Array.from({ length: pieces }, () => pick(next, HOSTILE_PIECES)).join('');
}

describe('neutralizeMarkdown: generated documents', () => {
  it('leaves no live token outside code and keeps code byte for byte (seeded)', () => {
    for (let seed = 1; seed <= 400; seed += 1) {
      const parts = wellFormedDocument(random(seed));
      const document = parts.map((part) => part.text).join('');
      const result = neutralizeMarkdown(document);
      const label = `seed ${seed}: ${JSON.stringify(document)}`;

      assertInert(result, label);
      assert.equal(neutralizeMarkdown(result), result, `${label}: not idempotent`);

      // Every piece of code is in the result, whole and in order.
      let from = 0;
      for (const part of parts.filter((candidate) => candidate.code)) {
        const found = result.indexOf(part.text, from);
        assert.notEqual(found, -1, `${label}: code was changed: ${JSON.stringify(part.text)}`);
        from = found + part.text.length;
      }

      // Prose that held nothing to neutralise comes back unchanged.
      const untouched = parts.every(
        (part) => part.code || (!LIVE_TOKEN.test(part.text) && !part.text.includes('](')),
      );
      if (untouched) assert.equal(result, document, label);
    }
  });

  it('leaves no live token outside code in documents with broken structure (seeded)', () => {
    for (let seed = 1; seed <= 1500; seed += 1) {
      const document = hostileDocument(random(seed * 7919));
      const result = neutralizeMarkdown(document);
      const label = `seed ${seed}: ${JSON.stringify(document)}`;

      assertInert(result, label);
      assert.equal(neutralizeMarkdown(result), result, `${label}: not idempotent`);

      const brackets = (document.match(/[<>]/g) ?? []).length;
      const links = document.split('](').length - 1;
      const definitions = document.split(']:').length - 1;
      assert.ok(
        result.length <= document.length + 3 * brackets + links + definitions,
        `${label}: grew too much`,
      );
      assert.ok(result.length >= document.length - 2 * links, `${label}: lost text`);
    }
  });

  it('judges a document with halves of surrogate pairs as the well-formed text that is sent (seeded)', () => {
    const pieces = [
      ...HOSTILE_PIECES,
      HIGH_SURROGATE,
      LOW_SURROGATE,
      `${HIGH_SURROGATE}\``,
      `\`${LOW_SURROGATE}`,
      `${HIGH_SURROGATE}<!here>`,
      `<@U0000000001>${LOW_SURROGATE}`,
      `\n${HIGH_SURROGATE}\`\`\`\n`,
      PAIR,
    ];
    let illFormed = 0;
    for (let seed = 1; seed <= 1000; seed += 1) {
      const next = random(seed * 104_729);
      const length = 1 + Math.floor(next() * 40);
      const document = Array.from({ length }, () => pick(next, pieces)).join('');
      const result = neutralizeMarkdown(document);
      const label = `seed ${seed}: ${JSON.stringify(document)}`;
      if (!document.isWellFormed()) illFormed += 1;

      assert.ok(result.isWellFormed(), `${label}: half a surrogate pair is left`);
      assert.equal(result, neutralizeMarkdown(document.toWellFormed()), `${label}: judged as another text`);
      assert.equal(neutralizeMarkdown(result), result, `${label}: not idempotent`);
      assertInert(result, label);

      const brackets = (document.match(/[<>]/g) ?? []).length;
      const links = document.split('](').length - 1;
      const definitions = document.split(']:').length - 1;
      assert.ok(
        result.length <= document.length + 3 * brackets + links + definitions,
        `${label}: grew too much`,
      );
    }
    assert.ok(illFormed > 300, `only ${illFormed} of the documents held half a surrogate pair`);
  });

  it('checks with a scanner that can tell the difference', () => {
    assert.equal(proseOf('a `<!here>` b\n\n```\n<!here>\n```\nc'), 'a   b\n\nc');
    assert.match(proseOf('a <!here> `x`'), LIVE_TOKEN);
    assert.match(proseOf('`a\n\n<!here> b`'), LIVE_TOKEN);
    assert.match(proseOf('\\`<!here>\\`'), LIVE_TOKEN);
    assert.match(unescaped(proseOf('<\\!here> <\\@U0000000001>')), LIVE_TOKEN);
    assert.match(unescaped(proseOf('<https\\://evil.example|x>')), LIVE_TOKEN);
    assert.doesNotMatch(unescaped(proseOf('<\\a:b> `<\\!here>`')), LIVE_TOKEN);
    assert.throws(() => assertInert('<\\!here>', 'x'), /live token/);
    assert.throws(() => assertInert('> - [ref]: https://evil.example', 'x'), /link definition/);
    assert.doesNotThrow(() => assertInert('[ref]\\: x, a[0]: y, `[ref]: z`\n\n```\n[ref]: w\n```', 'x'));
    assert.throws(() => assertInert('[label](https://evil.example)', 'x'), /hides its address/);
    assert.doesNotThrow(() => assertInert('[https://a.example](https://a.example) `[a](b)`', 'x'));
  });
});
