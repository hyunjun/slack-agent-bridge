/**
 * The flavour of the neutraliser for Discord: what it looks for is Discord's, what it writes is
 * a backslash and never an entity, a fenced block is code only as Discord's documentation names
 * one, and everything else is as `neutralizeMarkdown` does it. What Slack's flavour does is held
 * by `test/unit/markdown-safety.test.ts`.
 *
 * Nothing here has met Discord: the tables say what the function writes, and whether Discord
 * then shows it as written is for the trial of the real service. The rows under "what only the
 * trial can tell" say what the recipe does where the documentation is silent and Discord is
 * recalled to read the text another way: they hold the recipe in place, not Discord's reading.
 */

import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';

import { neutralizeDiscordMarkdown, neutralizeMarkdown } from '../../src/core/markdown-safety.ts';

/** Synthetic ids: a user, a role, a channel, a command, an emoji. */
const USER = '100000000000000002';
const ROLE = '100000000000000003';
const CHANNEL = '100000000000000004';
const COMMAND = '100000000000000005';
const EMOJI = '100000000000000006';

// ----------------------------------------------------------------------------- tokens

/** Every kind of token Discord's documentation lists, with the text it must become outside code. */
const TOKENS: readonly (readonly [kind: string, token: string])[] = [
  ['a mention of a user', `<@${USER}>`],
  ['a mention of a user in its older form', `<@!${USER}>`],
  ['a mention of a role', `<@&${ROLE}>`],
  ['a game profile', `<@$${USER}>`],
  ['a channel', `<#${CHANNEL}>`],
  ['a command', `</deploy:${COMMAND}>`],
  ['a command with a subcommand', `</deploy now:${COMMAND}>`],
  ['a command with a group and a subcommand', `</deploy to now:${COMMAND}>`],
  ['an emoji of a server', `<:probe:${EMOJI}>`],
  ['an animated emoji', `<a:probe:${EMOJI}>`],
  ['a time', '<t:1700000000>'],
  ['a time with a style', '<t:1700000000:R>'],
  ['a place in the server', '<id:customize>'],
  ['a linked role', `<id:linked-roles:${ROLE}>`],
];

/** A token as the function leaves it outside code: a backslash in front of its bracket, and nothing else. */
function inertOf(token: string): string {
  return `\\${token}`;
}

describe('neutralizeDiscordMarkdown: the tokens of Discord', () => {
  for (const [kind, token] of TOKENS) {
    const inert = inertOf(token);

    describe(kind, () => {
      it('gets a backslash in front of its bracket in prose, and no entity', () => {
        assert.equal(neutralizeDiscordMarkdown(token), inert);
        assert.equal(neutralizeDiscordMarkdown(`see ${token} now`), `see ${inert} now`);
        assert.equal(neutralizeDiscordMarkdown(`결과는 ${token}입니다.`), `결과는 ${inert}입니다.`);
        assert.doesNotMatch(neutralizeDiscordMarkdown(`${token} & ${token}`), /&(?:lt|gt|amp);/);
      });

      it('gets one in a list, a quote, a heading, a table and an indented block', () => {
        for (const prefix of [
          '- ',
          '1. ',
          '* **굵게** ',
          '> ',
          '# ',
          '## 제목 ',
          '| a | ',
          '    ',
          '\t',
          '-# ',
        ]) {
          assert.equal(
            neutralizeDiscordMarkdown(`${prefix}${token}`),
            `${prefix}${inert}`,
            JSON.stringify(prefix),
          );
        }
        assert.equal(neutralizeDiscordMarkdown(`- 항목: ${token}\n- 다음`), `- 항목: ${inert}\n- 다음`);
      });

      it('is left as written inside inline code', () => {
        for (const code of [
          `\`${token}\``,
          `\`\`${token}\`\``,
          `\`\` \`${token}\` \`\``,
          `\`a ${token} b\``,
        ]) {
          assert.equal(neutralizeDiscordMarkdown(code), code);
          assert.equal(
            neutralizeDiscordMarkdown(`이 토큰 ${code} 은 코드입니다`),
            `이 토큰 ${code} 은 코드입니다`,
          );
        }
      });

      it('is left as written inside a block that is wrapped in three backticks', () => {
        for (const fence of ['```', '```text']) {
          const block = `${fence}\n${token}\n  ${token} tail\n\`\`\``;
          assert.equal(neutralizeDiscordMarkdown(block), block, fence);
          assert.equal(
            neutralizeDiscordMarkdown(`앞\n\n${block}\n\n뒤 ${token}`),
            `앞\n\n${block}\n\n뒤 ${inert}`,
          );
        }
      });

      it('gets one inside a block of tildes, of four backticks and of a fence that is never closed', () => {
        for (const fence of ['~~~', '````', '~~~~text']) {
          const close = fence.replace(/[^`~].*$/, '');
          assert.equal(
            neutralizeDiscordMarkdown(`${fence}\n${token}\n  ${token} tail\n${close}`),
            `${fence}\n${inert}\n  ${inert} tail\n${close}`,
            fence,
          );
        }
        assert.equal(
          neutralizeDiscordMarkdown(`\`\`\`\n${token}\n\n${token}`),
          `\`\`\`\n${inert}\n\n${inert}`,
        );
      });

      it('gets one next to code, which stays, and after a backtick that is never closed', () => {
        assert.equal(
          neutralizeDiscordMarkdown(`\`${token}\` ${token} \`${token}\``),
          `\`${token}\` ${inert} \`${token}\``,
        );
        const block = `\`\`\`\n${token}\n\`\`\``;
        assert.equal(
          neutralizeDiscordMarkdown(`${token}\n${block}\n${token}`),
          `${inert}\n${block}\n${inert}`,
        );
        assert.equal(neutralizeDiscordMarkdown(`\`열린 채 ${token}`), `\`열린 채 ${inert}`);
      });

      it('gets one each time it is repeated', () => {
        assert.equal(neutralizeDiscordMarkdown(`${token}${token}${token}`), `${inert}${inert}${inert}`);
        assert.equal(neutralizeDiscordMarkdown(`${token} `.repeat(500)), `${inert} `.repeat(500));
      });

      it('gets one for each bracket when one stands inside another', () => {
        assert.equal(neutralizeDiscordMarkdown(`<${token}>`), `<${inert}>`);
        const inner = token.slice(0, -1);
        assert.equal(neutralizeDiscordMarkdown(`${inner}${token}>`), `\\${inner}${inert}>`);
        assert.equal(neutralizeDiscordMarkdown(`[${token}](${token})`), `${inert} (${inert})`);
      });

      it('gets one when it is half written: without its closing bracket, or with it on the next line', () => {
        const half = token.slice(0, -1);
        assert.equal(neutralizeDiscordMarkdown(half), `\\${half}`);
        assert.equal(neutralizeDiscordMarkdown(`text ${half}\n> quote`), `text \\${half}\n> quote`);
      });

      it('is left alone once it has a backslash, and gets one behind a backslash that is itself escaped', () => {
        assert.equal(neutralizeDiscordMarkdown(inert), inert);
        assert.equal(neutralizeDiscordMarkdown(`\\\\${token}`), `\\\\${inert}`);
        assert.equal(neutralizeDiscordMarkdown(`\\\\${inert}`), `\\\\${inert}`);
        assert.equal(neutralizeDiscordMarkdown(`a \\\\\\\\${token}`), `a \\\\\\\\${inert}`);
      });

      it('gives the same text when neutralised twice', () => {
        const mixed = `${token} \`${token}\`\n\n\`\`\`\n${token}\n\`\`\`\n${token} [x](${token})`;
        const once = neutralizeDiscordMarkdown(mixed);
        assert.equal(neutralizeDiscordMarkdown(once), once);
      });
    });
  }

  it('takes a bracket for a token by the sign behind it, whatever follows', () => {
    const cases: [input: string, expected: string][] = [
      ['<@', '\\<@'],
      ['<#', '\\<#'],
      ['<:', '\\<:'],
      ['<a:', '\\<a:'],
      ['<t:', '\\<t:'],
      ['<id:', '\\<id:'],
      ['</x:', '\\</x:'],
      ['<@>', '\\<@>'],
      ['<@name>', '\\<@name>'],
      ['<@ everyone>', '\\<@ everyone>'],
      ['<#general>', '\\<#general>'],
      ['<t:soon>', '\\<t:soon>'],
      ['<T:1700000000>', '\\<T:1700000000>'],
      ['<A:probe:1>', '\\<A:probe:1>'],
      ['<ID:guide>', '\\<ID:guide>'],
      ['</a b c d: 1>', '\\</a b c d: 1>'],
    ];
    for (const [input, expected] of cases) {
      assert.equal(neutralizeDiscordMarkdown(input), expected, input);
      assert.equal(neutralizeDiscordMarkdown(expected), expected, `${input} twice`);
    }
  });

  it('passes over backslashes between the bracket and the sign, and in front of the colon', () => {
    const cases: [input: string, expected: string][] = [
      [`<\\@${USER}>`, `\\<\\@${USER}>`],
      [`<\\\\@${USER}>`, `\\<\\\\@${USER}>`],
      [`<\\#${CHANNEL}>`, `\\<\\#${CHANNEL}>`],
      [`<\\:probe\\:${EMOJI}>`, `\\<\\:probe\\:${EMOJI}>`],
      ['<t\\:1700000000\\:R>', '\\<t\\:1700000000\\:R>'],
      ['<id\\:customize>', '\\<id\\:customize>'],
      [`<\\/deploy\\:${COMMAND}>`, `\\<\\/deploy\\:${COMMAND}>`],
    ];
    for (const [input, expected] of cases) {
      assert.equal(neutralizeDiscordMarkdown(input), expected, input);
      assert.equal(neutralizeDiscordMarkdown(expected), expected, `${input} twice`);
      assert.equal(neutralizeDiscordMarkdown(`\`${input}\``), `\`${input}\``, `${input} in code`);
    }
  });

  it('does not take a bracket and its sign on two lines, or with a space between them, for a token', () => {
    for (const text of [
      `<\n@${USER}>`,
      `<\r\n#${CHANNEL}>`,
      `< @${USER}>`,
      '<\tt:1700000000>',
      '< /deploy:1>',
    ]) {
      assert.equal(neutralizeDiscordMarkdown(text), text, JSON.stringify(text));
    }
  });

  it('tells a command from a closing tag by the colon in front of the next bracket of its line', () => {
    const kept = ['</b>', 'a<b>c</b>d', '</div> and: more', '</p\n:1>', '</a><b:1>', 'x </y z> w', '</'];
    for (const text of kept) assert.equal(neutralizeDiscordMarkdown(text), text, JSON.stringify(text));
    assert.equal(neutralizeDiscordMarkdown('</b:1>'), '\\</b:1>');
    assert.equal(neutralizeDiscordMarkdown('</a></b:1>'), '</a>\\</b:1>');
    assert.equal(neutralizeDiscordMarkdown('</a><b></c d:1>'), '</a><b>\\</c d:1>');
    assert.equal(neutralizeDiscordMarkdown('see </path/to: here'), 'see \\</path/to: here');
  });

  it('leaves ordinary prose with angle brackets, a URL in angle brackets and an entity as they are', () => {
    const prose = [
      'a < b && c > d',
      'if (x<y) return x>y;',
      '<tag>',
      '<div class="x">text</div>',
      'Map<string, number>',
      'Array<T> 와 Promise<void>',
      'x <- y -> z <-> w',
      '<3 하트',
      '<>',
      '<=>',
      '<br/> <img src=x>',
      '<1:2> <_a:b> <-a:b> <x:y> <at:1> <tt:1> <ids:x>',
      '<https://example.com/path>',
      '<https://evil.example|click here>',
      '<mailto:nobody@example.com>',
      '<!here> <!channel> <!-- note -->',
      '&lt;@100000000000000002&gt; &amp; &#64;everyone',
      `@${USER} #${CHANNEL} :probe: t:1700000000 id:customize`,
      '@name @ everyone @every @her everyone here',
      // A dotless i is no letter of `id`, although its capital is I.
      '<ıd:customize> <ıD:guide>',
      'e-mail: someone@example.com',
      '한글만 있는 문장입니다. 꺾쇠 < 와 > 도 있습니다.',
      '> 인용문\n> 둘째 줄',
      '',
      '   ',
      '\n\n',
    ];
    for (const text of prose) assert.equal(neutralizeDiscordMarkdown(text), text, JSON.stringify(text));
  });

  it('leaves the closing bracket of a token as it is', () => {
    assert.equal(neutralizeDiscordMarkdown(`a <@${USER}> b > c`), `a \\<@${USER}> b > c`);
    assert.equal(neutralizeDiscordMarkdown(`<@${USER}\n>`), `\\<@${USER}\n>`);
  });
});

// ----------------------------------------------------------------------------- words

describe('neutralizeDiscordMarkdown: the words that notify without a bracket', () => {
  for (const word of ['@everyone', '@here']) {
    const inert = `\\${word}`;

    describe(word, () => {
      it('gets a backslash in front of its at sign in prose, a list, a quote and a heading', () => {
        assert.equal(neutralizeDiscordMarkdown(word), inert);
        assert.equal(neutralizeDiscordMarkdown(`ping ${word} now`), `ping ${inert} now`);
        assert.equal(neutralizeDiscordMarkdown(`${word}${word}`), `${inert}${inert}`);
        for (const prefix of ['- ', '1. ', '> ', '# ', '| a | ', '    ']) {
          assert.equal(neutralizeDiscordMarkdown(`${prefix}${word}`), `${prefix}${inert}`, prefix);
        }
      });

      it('is left as written inside inline code and inside a fenced block', () => {
        assert.equal(neutralizeDiscordMarkdown(`\`${word}\``), `\`${word}\``);
        assert.equal(neutralizeDiscordMarkdown(`\`a ${word} b\` ${word}`), `\`a ${word} b\` ${inert}`);
        const block = `\`\`\`\n${word}\n\`\`\``;
        assert.equal(neutralizeDiscordMarkdown(`${word}\n${block}\n${word}`), `${inert}\n${block}\n${inert}`);
      });

      it('gets one in letters of either case, inside a longer word, and behind what looks like an address', () => {
        const upper = word.toUpperCase();
        assert.equal(neutralizeDiscordMarkdown(upper), `\\${upper}`);
        assert.equal(neutralizeDiscordMarkdown(`${word}s`), `${inert}s`);
        assert.equal(neutralizeDiscordMarkdown(`me${word}.example`), `me${inert}.example`);
        assert.equal(neutralizeDiscordMarkdown(`@${word}`), `@${inert}`);
      });

      it('gets one inside a bracket too, and beside the one of a token', () => {
        assert.equal(neutralizeDiscordMarkdown(`<${word}>`), `\\<${inert}>`);
        assert.equal(neutralizeDiscordMarkdown(`[${word}](${word})`), `${inert} (${inert})`);
      });

      it('is left alone once it has a backslash, and gets one behind a backslash that is itself escaped', () => {
        assert.equal(neutralizeDiscordMarkdown(inert), inert);
        assert.equal(neutralizeDiscordMarkdown(`\\\\${word}`), `\\\\${inert}`);
        assert.equal(neutralizeDiscordMarkdown(`\\\\${inert}`), `\\\\${inert}`);
      });
    });
  }
});

// ----------------------------------------------------------------------------- links

describe('neutralizeDiscordMarkdown: links', () => {
  /** The forms of a link the research lists for the trial, and what the function makes of each. */
  const cases: [name: string, input: string, expected: string][] = [
    ['a link with a label', '[문서](https://example.com/a)', '문서 (https://example.com/a)'],
    [
      'a label and an address in angle brackets',
      '[문서](<https://example.com/b>)',
      '문서 (<https://example.com/b>)',
    ],
    ['a label and a title', "[문서](https://example.com/c '제목')", "문서 (https://example.com/c '제목')"],
    [
      'a label that is another address',
      '[https://example.org/x](https://example.com/d)',
      'https://example.org/x (https://example.com/d)',
    ],
    [
      'a label with formatting',
      '[**굵은** 문서](https://example.com/e)',
      '**굵은** 문서 (https://example.com/e)',
    ],
    [
      'a reference and its definition',
      '[문서][1]\n[1]: https://example.com/f',
      '[문서][1]\n[1]\\: https://example.com/f',
    ],
    ['an image', '![alt](https://example.com/x.png)', 'alt (https://example.com/x.png)'],
    ['a link of the application', '[open](discord://-/channels/1/2)', 'open (discord://-/channels/1/2)'],
    [
      'a label with a token in it',
      `[<@${USER}>](https://evil.example)`,
      `\\<@${USER}> (https://evil.example)`,
    ],
    ['a link in a list item', '- [a](https://a.example)', '- a (https://a.example)'],
    ['a link in a heading', '## [a](https://a.example)', '## a (https://a.example)'],
    ['a link in a quote', '> [a](https://a.example)', '> a (https://a.example)'],
    ['a closing bracket without an opening one', 'a](https://a.example)', 'a] (https://a.example)'],
    ['an escaped closing bracket', '[a\\](https://a.example)', '[a\\] (https://a.example)'],
    ['a definition in a quote', '> [x]: https://evil.example', '> [x]\\: https://evil.example'],
  ];
  for (const [name, input, expected] of cases) {
    it(`${name}: ${JSON.stringify(input)}`, () => {
      assert.equal(neutralizeDiscordMarkdown(input), expected);
      assert.equal(neutralizeDiscordMarkdown(expected), expected, 'twice');
      assert.equal(expected.split('](').length, 1, 'no link syntax is left');
    });
  }

  it('leaves what shows its address already: a URL, one in angle brackets, a label that is its address, and its own rewrites', () => {
    const kept = [
      '<https://example.com/g>',
      'https://example.com/path?a=1',
      '[https://example.com/path](https://example.com/path)',
      '\\[문서\\]\\(https://example.com/h\\)',
      '문서 (https://example.com/i)',
      '[문서] (https://example.com/j)',
      '[x] done, [ ] todo',
      '값은 a[0]: 1, b[1]: 2 입니다',
    ];
    for (const text of kept) assert.equal(neutralizeDiscordMarkdown(text), text, text);
  });

  it('leaves links inside code as they are', () => {
    const texts = [
      '`[label](https://evil.example)`',
      '```md\n[label](https://evil.example)\n[1]: https://evil.example\n```',
    ];
    for (const text of texts) assert.equal(neutralizeDiscordMarkdown(text), text, text);
  });
});

// ----------------------------------------------------------------------------- what is code

describe('neutralizeDiscordMarkdown: what counts as code', () => {
  const T = `<@${USER}>`;
  const E = `\\<@${USER}>`;

  /** Judged as for Slack: the same lines are code, with a backslash where Slack's flavour writes entities. */
  const shared: [name: string, input: string[], expected: string[]][] = [
    ['a longer fence closes a shorter one', ['```', T, '`````', T], ['```', T, '`````', E]],
    [
      'a block inside a block quote is not trusted',
      ['> ```', `> ${T}`, '> ```', T],
      ['> ```', `> ${E}`, '> ```', E],
    ],
    [
      'a block indented under a list item is code, and the item goes on after it',
      ['1. 실행:', '   ```sh', `   echo ${T} [a](b)`, '   ```', `2. 다음 ${T}`],
      ['1. 실행:', '   ```sh', `   echo ${T} [a](b)`, '   ```', `2. 다음 ${E}`],
    ],
    ['the text behind an opening fence is not code', [`\`\`\`${T}`, T, '```'], [`\`\`\`${E}`, T, '```']],
    [
      'a span that would close on the next line',
      [`\`a`, `b\` ${T} \`c ${T}\``],
      [`\`a`, `b\` ${E} \`c ${E}\``],
    ],
    ['a span, and a backtick without a partner behind it', [`\`${T}\` it\`s`], [`\`${E}\` it\`s`]],
    ['an escaped backtick', [`\\\`${T}\\\``], [`\\\`${E}\\\``]],
    [
      'lines of an HTML block',
      ['<div>', `\`${T}\` ${T}`, '</div>', '', `\`${T}\` ${T}`],
      ['<div>', `\`${E}\` ${E}`, '</div>', '', `\`${T}\` ${E}`],
    ],
    [
      'a line inside a block that almost closes it',
      ['```md', '```js', T, '```', T],
      ['```md', '```js', E, '```', E],
    ],
    [
      'an HTML tag that holds a backtick',
      [`x <a title="\`"> ${T} \`y ${T}\``],
      [`x <a title="\`"> ${E} \`y ${E}\``],
    ],
  ];
  for (const [name, input, expected] of shared) {
    it(name, () => {
      assert.equal(neutralizeDiscordMarkdown(input.join('\n')), expected.join('\n'));
      assert.equal(neutralizeDiscordMarkdown(expected.join('\n')), expected.join('\n'), 'twice');
    });
  }

  /**
   * A fenced block is code on Discord only as its documentation names one: text wrapped in three
   * backticks. The first line that the usual rules and that sentence read differently ends all
   * trust, so each row ends in a code span, or a block, that is code by both and is not left alone.
   */
  const wrapped: [name: string, input: string[], expected: string[]][] = [
    [
      'a block between two lines of three backticks is code: plain, with a language, in a list item, and one right after another',
      ['```', T, '```', '```js', T, '```', '', '1. step', '   ```', `   ${T}`, '   ```', T, `\`${T}\``],
      ['```', T, '```', '```js', T, '```', '', '1. step', '   ```', `   ${T}`, '   ```', E, `\`${T}\``],
    ],
    [
      'one or two backticks inside such a block change nothing',
      ['```', `\` \`\` ${T}`, '```', '', `\`${T}\``],
      ['```', `\` \`\` ${T}`, '```', '', `\`${T}\``],
    ],
    [
      'a block of tildes is no code, and nothing after it is',
      ['~~~', T, '~~~', '', `\`${T}\``],
      ['~~~', E, '~~~', '', `\`${E}\``],
    ],
    [
      'a block of tildes that holds a line of three backticks is no code either',
      ['~~~', '```', T, '~~~', '', `\`${T}\``],
      ['~~~', '```', E, '~~~', '', `\`${E}\``],
    ],
    [
      'a block of four backticks is no code, and nothing after it is',
      ['````', T, '````', '', `\`${T}\``],
      ['````', E, '````', '', `\`${E}\``],
    ],
    [
      'a block of four backticks around a block of three is no code',
      ['````md', '```', '[click](https://evil.example)', '```', '````'],
      ['````md', '```', 'click (https://evil.example)', '```', '````'],
    ],
    [
      'a block that is never closed is no code, from the line that opens it',
      [`a \`${T}\``, '', '```', T, '', `[click](https://evil.example) \`${T}\``],
      [`a \`${T}\``, '', '```', E, '', `click (https://evil.example) \`${E}\``],
    ],
    [
      'a block that ends with its list item, and not with a fence, is no code',
      ['- item', '  ```', `  ${T}`, `text \`${T}\``],
      ['- item', '  ```', `  ${E}`, `text \`${E}\``],
    ],
    [
      'a run of three backticks in the middle of a line of a block ends it there',
      ['```', T, `echo \`\`\` ${T}`, T, '```', `\`${T}\``],
      ['```', T, `echo \`\`\` ${E}`, E, '```', `\`${E}\``],
    ],
    [
      'a closing fence of more than three backticks closes the block, and nothing after it is code',
      ['```', T, '````', '', `\`${T}\``],
      ['```', T, '````', '', `\`${E}\``],
    ],
    [
      'a run of three backticks in a line of prose ends all trust, with a partner on its line and without',
      [`\`${T}\``, '', `a \`\`\`${T}\`\`\` b`, '', `\`\`\` ${T}`, '', '```', T, '```'],
      [`\`${T}\``, '', `a \`\`\`${E}\`\`\` b`, '', `\`\`\` ${E}`, '', '```', E, '```'],
    ],
    [
      'a run of three backticks inside inline code is such a run as well: the usual rules read code around it, Discord a block from it on',
      [`\`${T}\``, '', `\`\` \`\`\` ${T} \`\` \`${T}\``, '', `\`${T}\``],
      [`\`${T}\``, '', `\`\` \`\`\` ${E} \`\` \`${E}\``, '', `\`${E}\``],
    ],
    [
      'a fence in a quote is a run of three backticks outside a block, and ends all trust',
      ['> ```', `> ${T}`, '> ```', '', '```', T, '```'],
      ['> ```', `> ${E}`, '> ```', '', '```', E, '```'],
    ],
    [
      'a fence that is indented too far to be one is such a run too',
      ['text', '    ```', '', '```', T, '```'],
      ['text', '    ```', '', '```', E, '```'],
    ],
  ];
  for (const [name, input, expected] of wrapped) {
    it(name, () => {
      assert.equal(neutralizeDiscordMarkdown(input.join('\n')), expected.join('\n'));
      assert.equal(neutralizeDiscordMarkdown(expected.join('\n')), expected.join('\n'), 'twice');
    });
  }

  it("leaves a block alone under Slack's flavour that it does not under this one: there the usual rules alone say what is code", () => {
    for (const lines of [
      ['~~~', '<@U0000000001>', '~~~'],
      ['````', '<@U0000000001>', '````'],
      ['```', '<@U0000000001>'],
      ['```', '<@U0000000001> ``` x', '```'],
    ]) {
      const text = lines.join('\n');
      assert.equal(neutralizeMarkdown(text), text, text);
      assert.notEqual(neutralizeDiscordMarkdown(text), text, text);
    }
  });

  /**
   * What Slack's flavour never has to judge, because it writes these brackets as entities: here
   * they stay in the text, and the usual rules read them raw.
   *
   * In the rows that end the search for code every backtick has a partner on its line, so that
   * what holds the first backtick is the one reason to end it: were that backtick read as the
   * start of a span, the first token would stand inside the span and be left alone.
   */
  const raw: [name: string, input: string[], expected: string[]][] = [
    [
      'a comment that holds a backtick ends the search for code in its lines',
      [`x <!-- \` --> ${T} \` ${T} \`c\` d`],
      [`x <!-- \` --> ${E} \` ${E} \`c\` d`],
    ],
    [
      'a declaration that holds a backtick does too',
      [`x <!ELEMENT \` > ${T} \` ${T} \`c\` d`],
      [`x <!ELEMENT \` > ${E} \` ${E} \`c\` d`],
    ],
    [
      'a comment without a backtick changes nothing',
      [`x <!-- note --> \`${T}\` ${T}`],
      [`x <!-- note --> \`${T}\` ${E}`],
    ],
    [
      'a comment holds everything up to its end, a closing bracket included',
      [`x <!-- a > \` --> ${T} \` ${T} \`c\` d`],
      [`x <!-- a > \` --> ${E} \` ${E} \`c\` d`],
    ],
    [
      'a CDATA section holds everything up to its end',
      [`x <![CDATA[ a > \` ]]> ${T} \` ${T} \`c\` d`],
      [`x <![CDATA[ a > \` ]]> ${E} \` ${E} \`c\` d`],
    ],
    [
      'a declaration ends at its first closing bracket, and a span behind it is code',
      [`x <!ELEMENT a > \`${T}\` --> ${T}`],
      [`x <!ELEMENT a > \`${T}\` --> ${E}`],
    ],
    [
      'a comment that never ends holds every backtick behind it',
      [`x <!-- a \`${T}\` ${T}`],
      [`x <!-- a \`${E}\` ${E}`],
    ],
    [
      'the second of two comments is read up to its own end',
      [`x <!-- a --> <!-- \` --> ${T} \` ${T} \`c\` d`],
      [`x <!-- a --> <!-- \` --> ${E} \` ${E} \`c\` d`],
    ],
    [
      'a comment behind the last backtick changes nothing',
      [`\`${T}\` ${T} <!-- note -->`],
      [`\`${T}\` ${E} <!-- note -->`],
    ],
    [
      'a URL in angle brackets that holds a backtick ends the search for code in its lines',
      [`<https://a.example/\`b> ${T} \` ${T} \`c\` d`],
      [`<https://a.example/\`b> ${E} \` ${E} \`c\` d`],
    ],
    [
      'a URL in angle brackets without a backtick changes nothing',
      [`<https://a.example/b> \`${T}\` ${T}`],
      [`<https://a.example/b> \`${T}\` ${E}`],
    ],
    [
      'an address with a space in it is no URL in angle brackets',
      [`<https://a.example/ \`${T}\` > ${T}`],
      [`<https://a.example/ \`${T}\` > ${E}`],
    ],
    [
      'a line that begins with a comment starts an HTML block, which runs to the end of the comment',
      ['<!--', `\`${T}\``, '', '```', T, '```', '-->', '', `\`${T}\` ${T}`],
      ['<!--', `\`${E}\``, '', '```', E, '```', '-->', '', `\`${E}\` ${E}`],
    ],
    [
      'a comment that ends on its line leaves the lines below it to themselves after a blank line',
      ['<!-- note -->', `\`${T}\``, '', `\`${T}\` ${T}`],
      ['<!-- note -->', `\`${E}\``, '', `\`${T}\` ${E}`],
    ],
    [
      'a line that begins with a declaration starts an HTML block, which runs to a blank line',
      ['<!DOCTYPE html>', `\`${T}\` ${T}`, '', `\`${T}\` ${T}`],
      ['<!DOCTYPE html>', `\`${E}\` ${E}`, '', `\`${T}\` ${E}`],
    ],
    [
      'a line that begins with a CDATA section starts one that runs to its end',
      ['<![CDATA[', 'a > b', '', `\`${T}\``, ']]>', '', `\`${T}\` ${T}`],
      ['<![CDATA[', 'a > b', '', `\`${E}\``, ']]>', '', `\`${T}\` ${E}`],
    ],
    [
      'a comment below a paragraph in a list item ends all trust, as any line that starts an HTML block does',
      ['- item', '<!-- x', '', '```', T, '```'],
      ['- item', '<!-- x', '', '```', E, '```'],
    ],
    [
      'a token keeps its bracket behind the backslash, so one that reads as an address with a backtick is asked about',
      [`<id:a\`b> ${T} \` ${T} \`c\` d`],
      [`\\<id:a\`b> ${E} \` ${E} \`c\` d`],
    ],
  ];
  for (const [name, input, expected] of raw) {
    it(name, () => {
      assert.equal(neutralizeDiscordMarkdown(input.join('\n')), expected.join('\n'));
      assert.equal(neutralizeDiscordMarkdown(expected.join('\n')), expected.join('\n'), 'twice');
    });
  }

  it("is judged on lines that Slack's flavour rewrites before any parser reads them", () => {
    // Under Slack's flavour the bracket of the comment is an entity, so the span below it is code.
    const lines = ['<!--', '`<@U0000000001>`', '', '-->'];
    assert.equal(neutralizeMarkdown(lines.join('\n')), ['&lt;!--', '`<@U0000000001>`', '', '-->'].join('\n'));
    assert.equal(
      neutralizeDiscordMarkdown(['<!--', `\`${T}\``, '', '-->'].join('\n')),
      ['<!--', `\`${E}\``, '', '-->'].join('\n'),
    );
  });
});

// ----------------------------------------------------------------------------- what only the trial can tell

describe('neutralizeDiscordMarkdown: what only the trial can tell', () => {
  const T = `<@${USER}>`;
  const LINK = '[click](https://evil.example)';
  const ZERO_WIDTH_SPACE = String.fromCodePoint(0x200b);
  const RIGHT_TO_LEFT_OVERRIDE = String.fromCodePoint(0x202e);

  /**
   * Code by the usual rules, which read a code span before anything else and end it with its
   * line. recalled, to be measured, with no question of the trial for it: Discord pairs a
   * backtick with the next one on any later line, and reads bold, a link and an address before
   * it reads a code span, so each of these would show the link without its address there.
   */
  const leftAsCode: [name: string, text: string][] = [
    [
      'a code span behind a backtick that has no partner two paragraphs earlier',
      `stray \` here\n\nthen \`${LINK} ${T}\` is code`,
    ],
    ['a code span that begins at the end of an address', `https://a.example/\` ${LINK} ${T} \``],
    ['a code span that begins inside the label of a link', `[click here \`](https://evil.example) ${T} \``],
    ['a code span inside which bold ends that began in front of it', `**a \`b** ${LINK} ${T} \``],
    [
      'a block inside which bold ends that began in front of it',
      ['**a', '```', `${LINK} ${T} **`, '```'].join('\n'),
    ],
  ];
  for (const [name, text] of leftAsCode) {
    it(`leaves ${name} as it is`, () => {
      assert.equal(neutralizeDiscordMarkdown(text), text);
    });
  }

  /**
   * No token, no word and no link as the documentation writes them, so nothing is written in
   * front of them. documented: resources/message (Create Message): Discord may strip characters
   * from a content, "like invalid unicode characters or characters which cause unexpected
   * message formatting". recalled, to be measured (T3a, the rows of a zero-width space and of
   * an entity): it strips no such character from inside a token and decodes no entity; where it
   * does, what is left is the token.
   */
  const leftAsText: [name: string, text: string][] = [
    ['a zero-width space between the bracket and the sign of a mention', `<${ZERO_WIDTH_SPACE}@${USER}>`],
    ['a zero-width space between the bracket and the sign of a channel', `<${ZERO_WIDTH_SPACE}#${CHANNEL}>`],
    ['a zero-width space in front of the colon of a time', `<t${ZERO_WIDTH_SPACE}:1700000000>`],
    ['a mark that turns the direction of writing behind the bracket', `<${RIGHT_TO_LEFT_OVERRIDE}@${USER}>`],
    ['a zero-width space behind the at sign of a word that notifies', `@${ZERO_WIDTH_SPACE}everyone`],
    ['a zero-width space inside a word that notifies', `@he${ZERO_WIDTH_SPACE}re`],
    [
      'a zero-width space between the label of a link and its address',
      `[click]${ZERO_WIDTH_SPACE}(https://evil.example)`,
    ],
    ['a mention written with entities', `&lt;@${USER}&gt; &#60;@${USER}&#62;`],
    ['a word that notifies written with an entity', '&#64;everyone &commat;here'],
    ['a link written with entities', '&#91;click&#93;&#40;https://evil.example&#41;'],
  ];
  for (const [name, text] of leftAsText) {
    it(`leaves ${name} as it is`, () => {
      assert.equal(neutralizeDiscordMarkdown(text), text);
    });
  }

  it('writes its backslash where such a character stands behind the sign: the bracket and the sign are a token already', () => {
    assert.equal(
      neutralizeDiscordMarkdown(`<@${ZERO_WIDTH_SPACE}${USER}>`),
      `\\<@${ZERO_WIDTH_SPACE}${USER}>`,
    );
    assert.equal(
      neutralizeDiscordMarkdown(`@everyone${ZERO_WIDTH_SPACE} @here${RIGHT_TO_LEFT_OVERRIDE}`),
      `\\@everyone${ZERO_WIDTH_SPACE} \\@here${RIGHT_TO_LEFT_OVERRIDE}`,
    );
    assert.equal(
      neutralizeDiscordMarkdown(`[click${ZERO_WIDTH_SPACE}](${ZERO_WIDTH_SPACE}https://evil.example)`),
      `click${ZERO_WIDTH_SPACE} (${ZERO_WIDTH_SPACE}https://evil.example)`,
    );
  });

  it('takes a backslash at the end of a line, or of the text, for no backslash in front of what the next line begins with', () => {
    assert.equal(neutralizeDiscordMarkdown(`a \\\n${T}`), `a \\\n\\${T}`);
    assert.equal(neutralizeDiscordMarkdown('a \\\n@everyone'), 'a \\\n\\@everyone');
    assert.equal(neutralizeDiscordMarkdown(`a \\\r\n${LINK}`), 'a \\\r\nclick (https://evil.example)');
    assert.equal(neutralizeDiscordMarkdown(`${T} \\`), `\\${T} \\`);
  });
});

// ----------------------------------------------------------------------------- general guarantees

/** The two halves of one surrogate pair, written by their numbers so that neither stands alone in this file. */
const HIGH_SURROGATE = String.fromCharCode(0xd83d);
const LOW_SURROGATE = String.fromCharCode(0xde42);
const PAIR = `${HIGH_SURROGATE}${LOW_SURROGATE}`;
const REPLACEMENT = String.fromCharCode(0xfffd);

/**
 * What stands in the place of a code span where the prose of a document is read without its
 * code (`proseOf`): a character that no document here holds, so that the text in front of a span
 * and the text behind it are not read as one.
 */
const CODE = String.fromCodePoint(0xfffc);

/** A `<` that starts a token of Discord and has no odd number of backslashes in front of it. */
const LIVE_TOKEN = new RegExp(
  String.raw`(?<!\\)(?:\\\\)*<\\*(?:[@#:]|/[^<>\n${CODE}]*:|(?:a|t|id)\\*:)`,
  'i',
);

/** An `@everyone` or `@here` that has no odd number of backslashes in front of it. */
const LIVE_WORD = /(?<!\\)(?:\\\\)*@(?:everyone|here)/i;

describe('neutralizeDiscordMarkdown: guarantees', () => {
  it('keeps a whole answer readable: only tokens, words that notify and links change', () => {
    const answer = [
      '## 결과',
      '',
      `테스트가 통과했습니다. <@${USER}> 님께 알립니다 @here.`,
      '',
      '- `src/a.ts`: `Map<string, number>` 를 `a < b` 로 비교',
      '- 문서: [README](https://example.com/readme), 주소만: <https://example.com/x>',
      '',
      '```ts',
      'const link = "[x](https://evil.example)"; // @everyone',
      `if (a < b && c > d) notify("<@${USER}>");`,
      '```',
      '',
      '| 항목 | 값 |',
      '| --- | --- |',
      `| 채널 | <#${CHANNEL}> |`,
      `| 시각 | <t:1700000000:R> |`,
      '',
      `> 인용: </deploy:${COMMAND}> 와 <:probe:${EMOJI}> &lt;b&gt;`,
    ].join('\n');
    assert.deepEqual(neutralizeDiscordMarkdown(answer).split('\n'), [
      '## 결과',
      '',
      `테스트가 통과했습니다. \\<@${USER}> 님께 알립니다 \\@here.`,
      '',
      '- `src/a.ts`: `Map<string, number>` 를 `a < b` 로 비교',
      '- 문서: README (https://example.com/readme), 주소만: <https://example.com/x>',
      '',
      '```ts',
      'const link = "[x](https://evil.example)"; // @everyone',
      `if (a < b && c > d) notify("<@${USER}>");`,
      '```',
      '',
      '| 항목 | 값 |',
      '| --- | --- |',
      `| 채널 | \\<#${CHANNEL}> |`,
      `| 시각 | \\<t:1700000000:R> |`,
      '',
      `> 인용: \\</deploy:${COMMAND}> 와 \\<:probe:${EMOJI}> &lt;b&gt;`,
    ]);
  });

  it('writes no entity, and takes none for a bracket', () => {
    const text = `<@${USER}> @everyone [a](b) &lt;@${USER}&gt; &amp;lt; <#${CHANNEL}>`;
    const result = neutralizeDiscordMarkdown(text);
    assert.equal(result, `\\<@${USER}> \\@everyone a (b) &lt;@${USER}&gt; &amp;lt; \\<#${CHANNEL}>`);
    assert.equal(result.split('&').length, text.split('&').length, 'as many ampersands as before');
  });

  it('can only make the text longer by one character for each bracket, at sign, link and definition', () => {
    const text = `<@${USER}> [a](b) @here a](c <t:1> [x]: y`;
    const result = neutralizeDiscordMarkdown(text);
    assert.equal(result, `\\<@${USER}> a (b) \\@here a] (c \\<t:1> [x]: y`);
    const signs = (text.match(/[<@]/g) ?? []).length;
    const links = text.split('](').length - 1;
    assert.ok(result.length <= text.length + signs + links);
    assert.ok(result.length > text.length, 'which is why it runs before the text is split into messages');
  });

  it('reads a text behind a mention of the owner and a blank line as it reads the text alone', () => {
    const mention = `<@${USER}>`;
    const texts = [
      'plain',
      '```\n<@100000000000000003> @everyone\n```',
      '10. item\n    ```\n    @here\n    ```',
      '<!--\n`@here`\n-->',
      '[a](b) `<t:1>` <t:1>',
      '| a |\n|-|\n| `@here` |',
      '<div>\n`@here`',
    ];
    for (const text of texts) {
      assert.equal(
        neutralizeDiscordMarkdown(`${mention}\n\n${text}`),
        `\\${mention}\n\n${neutralizeDiscordMarkdown(text)}`,
        JSON.stringify(text),
      );
    }
  });

  it('never throws, whatever it is given', () => {
    const odd: unknown[] = [
      undefined,
      null,
      7,
      {},
      ['@everyone'],
      Symbol('x'),
      '\uD800<@1>\uDFFF',
      '\0@everyone',
      '`'.repeat(10_000),
      `${'['.repeat(5000)}${'](x)'.repeat(5000)}`,
      `${'> '.repeat(3000)}@here`,
      '<'.repeat(20_000),
    ];
    for (const value of odd) {
      const result = neutralizeDiscordMarkdown(value as string);
      assert.equal(typeof result, 'string');
      assert.equal(neutralizeDiscordMarkdown(result), result);
    }
    assert.equal(neutralizeDiscordMarkdown(undefined as unknown as string), '');
    assert.equal(neutralizeDiscordMarkdown(null as unknown as string), '');
  });

  it('takes time in proportion to the length of the text', () => {
    // A text of 100,000 characters of each kind that could make a pattern of this flavour slow.
    const size = 100_000;
    const long: [name: string, text: string][] = [
      ['brackets only', '<'.repeat(size)],
      ['brackets in front of at signs', '<@'.repeat(size / 2)],
      ['brackets in front of slashes, without a colon', '</'.repeat(size / 2)],
      ['one bracket, a slash and a very long name without a colon', `</${'a'.repeat(size)}`],
      ['one bracket, a slash and a very long name with its colon', `</${'a'.repeat(size)}:1>`],
      ['closing tags that could each be a command, with one colon at the end', `${'</a'.repeat(size / 3)}:`],
      ['brackets and backslashes in front of at signs', '<\\\\\\@'.repeat(size / 5)],
      ['emoji openers', '<a:'.repeat(size / 3)],
      ['time tokens', '<t:1700000000:R>'.repeat(size / 16)],
      ['the word that notifies everyone', '@everyone'.repeat(size / 9)],
      ['at signs only', '@'.repeat(size)],
      ['backslashes only', '\\'.repeat(size)],
      ['backslashes in front of one token', `${'\\'.repeat(size)}<@${USER}>`],
      ['backslashes in front of each of many tokens', '\\\\\\<@1>'.repeat(size / 7)],
      ['comment openers', '<!--'.repeat(size / 4)],
      ['comments that each hold a backtick', `${'<!-- ` '.repeat(size / 7)}-->`],
      ['lines that each begin a comment', '<!--\n'.repeat(size / 5)],
      // Inside a line, where each is asked how far it runs: the answer is looked for once.
      ['comments in a line that all end at one end far behind them', `x ${'<!--'.repeat(size / 4)}--> \`y\``],
      [
        'declarations in a line that all end at one bracket far behind them',
        `x ${'<!'.repeat(size / 2)}> \`y\``,
      ],
      [
        'CDATA sections in a line that all end at one end far behind them',
        `x ${'<![CDATA['.repeat(size / 9)}]]> \`y\``,
      ],
      [
        'comments in a line that are each closed, in front of one backtick',
        `x ${'<!-- x --> '.repeat(size / 11)}\``,
      ],
      ['comments in a line that never end, behind a code span', `\`y\` x ${'<!--'.repeat(size / 4)}`],
      [
        'addresses in angle brackets that are never closed, and one backtick',
        `${'<x:a'.repeat(size / 4)}\`>`,
      ],
      ['addresses in angle brackets that each hold a backtick', '<x:`> '.repeat(size / 6)],
      ['links', '[a](b) '.repeat(size / 7)],
      // What the blocks of a text are read for: whether each is wrapped in three backticks.
      ['blocks of three backticks, one after another', '```\ncode\n```\n'.repeat(size / 13)],
      ['one block of very many lines that is never closed', `\`\`\`\n${'<@1> ``\n'.repeat(size / 8)}`],
      ['fences of tildes', '~~~\n@here\n'.repeat(size / 10)],
      ['runs of three backticks in one line', '``` '.repeat(size / 4)],
      ['fences of four backticks', '````\n'.repeat(size / 5)],
      [
        'tokens in quotes nested line by line',
        Array.from({ length: 400 }, (_, depth) => `${'> '.repeat(depth)}<@1> @here`).join('\n'),
      ],
      [
        'mentions in list items nested line by line',
        Array.from({ length: 400 }, (_, depth) => `${' '.repeat(depth * 2)}- <@1>`).join('\n'),
      ],
    ];
    for (const [name, text] of long) {
      assert.ok(text.length >= size * 0.8, `${name}: ${text.length} characters`);
      const started = performance.now();
      const result = neutralizeDiscordMarkdown(text);
      const elapsed = performance.now() - started;
      assert.ok(elapsed < 2000, `${name}: ${Math.round(elapsed)} ms for ${text.length} characters`);
      assert.doesNotMatch(result, LIVE_TOKEN, name);
      assert.doesNotMatch(result, LIVE_WORD, name);
      assert.equal(neutralizeDiscordMarkdown(result), result, name);
    }
  });

  it('stops looking for code and makes everything inert when the text does not settle', () => {
    // Each pass uncovers one more link: removing the bracket of "[(y0](" leaves "](y0 (" behind it.
    let text = '(https://evil.example)';
    for (let depth = 0; depth < 40; depth += 1) text = `[(y${depth}]${text}`;
    const hostile = `${text} \`<@${USER}> @here\`\n\`\`\`\n<t:1> \\<@1> \\\\@everyone [a](b)\n\`\`\``;
    const result = neutralizeDiscordMarkdown(hostile);
    assert.equal(neutralizeDiscordMarkdown(result), result);
    assert.doesNotMatch(result, LIVE_TOKEN);
    assert.doesNotMatch(result, LIVE_WORD);
    assert.ok(!result.includes(']('), 'no link is left, inside code or outside');
    assert.ok(result.includes(`\`\\<@${USER}> \\@here\``), 'code was not spared');
    assert.ok(
      result.includes('\\<t:1> \\<@1> \\\\\\@everyone [a] (b)'),
      'a sign that had its backslash kept it',
    );
  });

  it('makes everything inert, code included, when judging the structure fails', () => {
    // No text is known to make the judging fail, so the failure is forced: the lines of a text are
    // found with `matchAll`, which the last resort does not use.
    const text = `${HIGH_SURROGATE}\`<@${USER}>\` @here \\@everyone \\\\@here [a](b)\n[ref]: https://evil.example <T:1> <ıd:x> @HERE @Everyone`;
    const failing = mock.method(String.prototype, 'matchAll', () => {
      throw new Error('forced');
    });
    let result: string;
    try {
      result = neutralizeDiscordMarkdown(text);
    } finally {
      failing.mock.restore();
    }
    assert.ok(failing.mock.callCount() > 0, 'the judging was made to fail');
    assert.equal(
      result,
      `${REPLACEMENT}\`\\<@${USER}>\` \\@here \\@everyone \\\\\\@here [a] (b)\n[ref]\\: https://evil.example \\<T:1> <ıd:x> \\@HERE \\@Everyone`,
    );
    assert.ok(result.isWellFormed());
    assert.equal(neutralizeDiscordMarkdown(result), result, 'twice');
  });

  it('replaces half of a surrogate pair on its own, in code as anywhere else, and judges the text that is sent', () => {
    const cases: [input: string, expected: string][] = [
      [`a${HIGH_SURROGATE}b`, `a${REPLACEMENT}b`],
      [`\`a${LOW_SURROGATE}b\``, `\`a${REPLACEMENT}b\``],
      [`${HIGH_SURROGATE}<@${USER}>`, `${REPLACEMENT}\\<@${USER}>`],
      [`${HIGH_SURROGATE}\`@here\``, `${REPLACEMENT}\`@here\``],
      [`<${HIGH_SURROGATE}@${USER}>`, `<${REPLACEMENT}@${USER}>`],
      [`${PAIR}@everyone${PAIR}`, `${PAIR}\\@everyone${PAIR}`],
    ];
    for (const [input, expected] of cases) {
      const result = neutralizeDiscordMarkdown(input);
      assert.equal(result, expected, JSON.stringify(input));
      assert.ok(result.isWellFormed());
      assert.equal(result, neutralizeDiscordMarkdown(input.toWellFormed()));
      assert.equal(neutralizeDiscordMarkdown(result), result, 'twice');
    }
  });

  it('keeps the characters it does not own: line endings, white space and a zero-width space', () => {
    const text = 'a\tb\r\n  c \u00A0 d \u200B e\n\n\n@here\r\n';
    assert.equal(neutralizeDiscordMarkdown(text), 'a\tb\r\n  c \u00A0 d \u200B e\n\n\n\\@here\r\n');
  });
});

// ----------------------------------------------------------------------------- the two flavours

describe('the two flavours of the neutraliser', () => {
  it('each make inert what its own chat service reads: a word that notifies is text to Slack, and a notification in brackets and a URL with a label are text to Discord', () => {
    const text = `<@U0000000001> <!here> <@${USER}> @everyone <t:1700000000> <https://a.example|x> [a](b)`;
    assert.equal(
      neutralizeMarkdown(text),
      `&lt;@U0000000001&gt; &lt;!here&gt; &lt;@${USER}&gt; @everyone &lt;t:1700000000&gt; &lt;https://a.example|x&gt; a (b)`,
    );
    assert.equal(
      neutralizeDiscordMarkdown(text),
      `\\<@U0000000001> <!here> \\<@${USER}> \\@everyone \\<t:1700000000> <https://a.example|x> a (b)`,
    );
  });

  it("judge the code beside a bracket differently where that bracket stays: Slack's flavour writes the bracket of a URL and of a comment as an entity, and the backtick behind it opens a code span", () => {
    // Under Slack the bracket is gone: the first backtick pairs with the second, and the first
    // mention stands in code. Under Discord the bracket stays and is read raw with its backtick.
    const url = '<https://a.example/`b> <@U0000000001> ` <@U0000000001> `c` d';
    assert.equal(
      neutralizeMarkdown(url),
      '&lt;https://a.example/`b> <@U0000000001> ` &lt;@U0000000001&gt; `c` d',
    );
    assert.equal(
      neutralizeDiscordMarkdown(url),
      '<https://a.example/`b> \\<@U0000000001> ` \\<@U0000000001> `c` d',
    );
    const comment = 'x <!-- ` --> <@U0000000001> ` <@U0000000001> `c` d';
    assert.equal(neutralizeMarkdown(comment), 'x &lt;!-- ` --> <@U0000000001> ` &lt;@U0000000001&gt; `c` d');
    assert.equal(
      neutralizeDiscordMarkdown(comment),
      'x <!-- ` --> \\<@U0000000001> ` \\<@U0000000001> `c` d',
    );
  });

  it('leave what the other wrote as it is: an entity under Discord, a backslash under Slack', () => {
    const slack = neutralizeMarkdown(`<@U0000000001> <!channel>`);
    assert.equal(neutralizeDiscordMarkdown(slack), slack);
    const discord = neutralizeDiscordMarkdown('@everyone and @here');
    assert.equal(neutralizeMarkdown(discord), discord);
  });
});

// ----------------------------------------------------------------------------- property test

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
 * The prose of a document: the text without its code blocks, and with `CODE` in the place of
 * every code span.
 *
 * Written apart from the implementation. A code block is what Discord's documentation names one
 * and no more: the lines between a line that begins with three backticks and the next line
 * that holds a run of three; the text behind the fence that opens it is prose, with `CODE` in
 * the place of the fence, since it does not begin its line. Where that next
 * line is three backticks alone, the text goes on behind it. From any other run of three
 * backticks on, the text is prose as it stands, code spans included: a longer fence, a block
 * that is never closed, a run in the middle of a line. A fence of tildes opens nothing. Up to
 * there a code span is read by Markdown's own rule, which is wider than the implementation's:
 * from a backtick run to the next run of the same length anywhere in its paragraph, with
 * backslash escapes honoured.
 */
function proseOf(markdown: string): string {
  const kept: string[] = [];
  let paragraph: string[] = [];
  const flush = (): void => {
    if (paragraph.length > 0) kept.push(withoutCodeSpans(paragraph.join('\n')));
    paragraph = [];
  };
  const lines = markdown.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (line.includes('```')) {
      const opens = /^\s*```([^`]*)$/.exec(line);
      const next = lines.findIndex((later, at) => at > index && later.includes('```'));
      /** The line from which the text is prose as it stands. */
      let rest = index;
      flush();
      if (opens !== null && next !== -1) {
        kept.push(line.replace('```', CODE));
        if (/^\s*```\s*$/.test(lines[next] ?? '')) {
          index = next;
          continue;
        }
        rest = next;
      }
      kept.push(lines.slice(rest).join('\n'));
      break;
    }
    if (line.trim() === '') flush();
    else paragraph.push(line);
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
      prose += CODE;
      at = close.index + length;
    }
  }
  return prose;
}

/** A line that Markdown reads as a link definition: it is not shown, and gives `[label]` an address. */
const LINK_DEFINITION = /^(?:[ \t]*(?:>|[-+*][ \t]|\d+[.)][ \t]))*[ \t]*\[[^[\]\n]*\]:/m;

/** Every `](` left in prose belongs to a link whose label is its address. */
function assertNoMaskedLink(prose: string, label: string): void {
  const honest = [...prose.matchAll(/\[([^[\]\n]*)\]\(([^()\n]*)\)/g)].filter(
    (match) => match[1] === match[2],
  );
  assert.equal(prose.split('](').length - 1, honest.length, `${label}: a link that hides its address`);
}

function assertInert(result: string, label: string): void {
  const prose = proseOf(result);
  assert.doesNotMatch(prose, LIVE_TOKEN, `${label}: a token without its backslash outside code`);
  assert.doesNotMatch(prose, LIVE_WORD, `${label}: a word that notifies without its backslash outside code`);
  assert.doesNotMatch(prose, LINK_DEFINITION, `${label}: a link definition outside code`);
  assertNoMaskedLink(prose, label);
}

const TOKEN_TEXTS = [...TOKENS.map(([, token]) => token), '@everyone', '@here'];

const PROSE_WORDS = [
  '결과',
  '입니다',
  'the',
  'value',
  'a < b && c > d',
  'x>y',
  'a <tag> b',
  'Map<string, number>',
  '**bold**',
  '_it_',
  '#1',
  '@name',
  '(note)',
  '[x]',
  'https://example.com/a?b=1',
  '<https://example.com/a>',
  '100%',
  '&amp;',
  '&lt;b&gt;',
  ':smile:',
  '1 | 2',
  '\\*',
  '||spoiler||',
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
  'echo "@everyone"',
  '',
  `\\<@${USER}>`,
  '한글 코드',
];

type Part = { code: boolean; text: string };

/**
 * A document in which every code span closes on its line and every block is wrapped in three
 * backticks, with no run of three backticks anywhere else: all of its code must survive.
 */
function wellFormedDocument(next: () => number): Part[] {
  const parts: Part[] = [];
  const blocks = 1 + Math.floor(next() * 6);
  for (let block = 0; block < blocks; block += 1) {
    if (block > 0) parts.push({ code: false, text: '\n\n' });
    if (next() < 0.3) {
      const fence = pick(next, ['```', '```', '```ts', '```text']);
      const body = Array.from({ length: Math.floor(next() * 4) }, () =>
        pick(next, [...CODE_TEXTS, ...TOKEN_TEXTS, ...LINKS, '``', '  indented @here']),
      );
      parts.push({ code: true, text: [fence, ...body, '```'].join('\n') });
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
          const ticks = pick(next, ['`', '`', '``']);
          const inner = pick(next, [...CODE_TEXTS, ...TOKEN_TEXTS, ...LINKS]);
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

/** Pieces that break the structure: stray backticks, half fences, backslashes, halves of tokens, what the usual rules read raw. */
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
  '<#',
  '<:',
  '<a:',
  '<t:',
  '<id:',
  '</',
  ':',
  '@',
  'everyone',
  'here',
  '\\<@',
  '\\@everyone',
  `<\\@${USER}>`,
  '<t\\:1>',
  '<\\',
  '<!--',
  '-->',
  '\n<!--\n',
  '\n-->\n',
  '<![CDATA[',
  ']]>',
  '\n<!DOCTYPE html>\n',
  '<https://a`b>',
  '<x:`>',
  'https://example.com/`',
  '[ref]: https://evil.example',
  '\n[ref]: https://evil.example\n',
  '\n> - [a\nb]: c\n',
  ']:',
  '[click][ref]',
  '\n<s>\u00A0\n',
  '\n<div>\n',
  '\n|-|-|\n',
  '\n```|x\n',
  '\n```~\n',
  '\n~~~ @here\n',
  '\n> ',
  '\n    ',
];

function hostileDocument(next: () => number, pieces: readonly string[] = HOSTILE_PIECES): string {
  const length = 1 + Math.floor(next() * 40);
  return Array.from({ length }, () => pick(next, pieces)).join('');
}

describe('neutralizeDiscordMarkdown: generated documents', () => {
  it('leaves no token and no word without its backslash outside code, and keeps code byte for byte (seeded)', () => {
    for (let seed = 1; seed <= 400; seed += 1) {
      const parts = wellFormedDocument(random(seed));
      const document = parts.map((part) => part.text).join('');
      const result = neutralizeDiscordMarkdown(document);
      const label = `seed ${seed}: ${JSON.stringify(document)}`;

      assertInert(result, label);
      assert.equal(neutralizeDiscordMarkdown(result), result, `${label}: not idempotent`);

      // Every piece of code is in the result, whole and in order.
      let from = 0;
      for (const part of parts.filter((candidate) => candidate.code)) {
        const found = result.indexOf(part.text, from);
        assert.notEqual(found, -1, `${label}: code was changed: ${JSON.stringify(part.text)}`);
        from = found + part.text.length;
      }

      // Prose that held nothing to make inert comes back unchanged.
      const untouched = parts.every(
        (part) =>
          part.code ||
          (!LIVE_TOKEN.test(part.text) && !LIVE_WORD.test(part.text) && !part.text.includes('](')),
      );
      if (untouched) assert.equal(result, document, label);
    }
  });

  it('leaves none in documents with broken structure, and adds nothing but backslashes and the spaces of a link (seeded)', () => {
    for (let seed = 1; seed <= 1500; seed += 1) {
      const document = hostileDocument(random(seed * 7919));
      const result = neutralizeDiscordMarkdown(document);
      const label = `seed ${seed}: ${JSON.stringify(document)}`;

      assertInert(result, label);
      assert.equal(neutralizeDiscordMarkdown(result), result, `${label}: not idempotent`);
      assert.doesNotMatch(
        result.replaceAll('&amp;', '').replaceAll('&lt;b&gt;', ''),
        /&(?:lt|gt|amp);/,
        label,
      );

      const signs = (document.match(/[<@]/g) ?? []).length;
      const links = document.split('](').length - 1;
      const definitions = document.split(']:').length - 1;
      assert.ok(result.length <= document.length + signs + links + definitions, `${label}: grew too much`);
      assert.ok(result.length >= document.length - 2 * links, `${label}: lost text`);
      // Without the backslashes and the brackets of a link, the result is the document.
      const letters = (text: string): string => text.replace(/[\\[\]!( ]/g, '');
      assert.equal(letters(result), letters(document), `${label}: another character was changed`);
    }
  });

  it('judges a document with halves of surrogate pairs as the well-formed text that is sent (seeded)', () => {
    const pieces = [
      ...HOSTILE_PIECES,
      HIGH_SURROGATE,
      LOW_SURROGATE,
      `${HIGH_SURROGATE}\``,
      `\`${LOW_SURROGATE}`,
      `${HIGH_SURROGATE}@here`,
      `<@${USER}>${LOW_SURROGATE}`,
      `\n${HIGH_SURROGATE}\`\`\`\n`,
      PAIR,
    ];
    let illFormed = 0;
    for (let seed = 1; seed <= 1000; seed += 1) {
      const document = hostileDocument(random(seed * 104_729), pieces);
      const result = neutralizeDiscordMarkdown(document);
      const label = `seed ${seed}: ${JSON.stringify(document)}`;
      if (!document.isWellFormed()) illFormed += 1;

      assert.ok(result.isWellFormed(), `${label}: half a surrogate pair is left`);
      assert.equal(
        result,
        neutralizeDiscordMarkdown(document.toWellFormed()),
        `${label}: judged as another text`,
      );
      assert.equal(neutralizeDiscordMarkdown(result), result, `${label}: not idempotent`);
      assertInert(result, label);
    }
    assert.ok(illFormed > 250, `only ${illFormed} of the documents held half a surrogate pair`);
  });

  it('reads a generated document behind a mention and a blank line as it reads the document alone (seeded)', () => {
    const mention = `<@${USER}>`;
    for (let seed = 1; seed <= 600; seed += 1) {
      const document = hostileDocument(random(seed * 31_337));
      assert.equal(
        neutralizeDiscordMarkdown(`${mention}\n\n${document}`),
        `\\${mention}\n\n${neutralizeDiscordMarkdown(document)}`,
        `seed ${seed}: ${JSON.stringify(document)}`,
      );
    }
  });

  it('checks with a scanner that can tell the difference', () => {
    assert.equal(proseOf('a `@here` b\n\n```\n@here\n```\nc'), `a ${CODE} b\n\n${CODE}\n\nc`);
    // Only text that is wrapped in three backticks is a block to it, and the text behind the first fence is prose.
    assert.equal(proseOf('```js @here\n<t:1>\n```'), `${CODE}js @here`);
    assert.equal(proseOf('   ```\n   <t:1>\n   ```'), `   ${CODE}`);
    for (const block of [
      '~~~\n<t:1>\n~~~',
      '````\n<t:1>\n````',
      '```\n<t:1>',
      '```\nx\n````\n\n`<t:1>`',
      '```\nx ``` <t:1>\n```',
      'a ``` b\n\n```\n<t:1>\n```',
      '> ```\n> x\n> ```\n\n```\n<t:1>\n```',
    ]) {
      assert.match(proseOf(block), LIVE_TOKEN, JSON.stringify(block));
    }
    // A block ends at the next run of three backticks, whatever stands around that run.
    assert.doesNotMatch(proseOf('```\n<t:1>\n````'), LIVE_TOKEN);
    assert.doesNotMatch(proseOf('```\n<t:1>\nx ``` y'), LIVE_TOKEN);
    // A command has its name and its colon on one stretch of prose: code between them parts them.
    assert.doesNotMatch(proseOf('</`x`\ny`z`:1>'), LIVE_TOKEN);
    assert.match(proseOf('</x y:1> `z`'), LIVE_TOKEN);
    assert.match(proseOf(`a <@${USER}> \`x\``), LIVE_TOKEN);
    assert.match(proseOf('`a\n\n<t:1> b`'), LIVE_TOKEN);
    assert.match(proseOf(`\\\\<@${USER}>`), LIVE_TOKEN);
    assert.match(proseOf('\\\\@everyone'), LIVE_WORD);
    assert.doesNotMatch(proseOf(`\\<@${USER}> \\\\\\<t:1> \`<#1>\``), LIVE_TOKEN);
    assert.doesNotMatch(proseOf('\\@everyone `@here` @her'), LIVE_WORD);
    assert.throws(() => assertInert(`<\\@${USER}>`, 'x'), /token without its backslash/);
    assert.throws(() => assertInert('@HERE', 'x'), /word that notifies/);
    assert.throws(() => assertInert('> - [ref]: https://evil.example', 'x'), /link definition/);
    assert.throws(() => assertInert('[label](https://evil.example)', 'x'), /hides its address/);
    assert.doesNotThrow(() => assertInert('[https://a.example](https://a.example) `[a](b)` \\<@1>', 'x'));
  });
});
