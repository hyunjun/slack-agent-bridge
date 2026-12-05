import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import type { SlackPayload } from '../../src/adapters/slack-text.ts';
import {
  decodeText,
  mentionsOf,
  toInboundAction,
  toInboundMessage,
  UNREADABLE,
} from '../../src/adapters/slack-text.ts';
import type { DenyReason, OwnerIdentity } from '../../src/core/authz.ts';
import { authorize } from '../../src/core/authz.ts';
import type { RouterContext } from '../../src/core/router.ts';
import { route } from '../../src/core/router.ts';
import type { Inbound } from '../../src/core/types.ts';

// Payloads follow Slack's documented shapes with synthetic ids. They were not recorded.

const OWNER = 'U0000000001';
const CHANNEL = 'C0000000002';
const TEAM = 'T0000000003';
const APP = 'A0000000004';
const BOT_USER = 'U0000000005';
const BOT = 'B0000000006';
const DM = 'D0000000007';
const OTHER_USER = 'U0000000008';
const OTHER_TEAM = 'T0000000009';
const OTHER_APP = 'A0000000010';

const envelope: SlackPayload = { type: 'event_callback', team_id: TEAM, api_app_id: APP };

type Element = Record<string, unknown>;

const plain = (text: string): Element => ({ type: 'text', text });
const code = (text: string): Element => ({ type: 'text', text, style: { code: true } });
const section = (...elements: Element[]): Element => ({ type: 'rich_text_section', elements });
const pre = (...elements: Element[]): Element => ({ type: 'rich_text_preformatted', elements, border: 0 });
const quote = (...elements: Element[]): Element => ({ type: 'rich_text_quote', elements });
const list = (indent: number, ...items: Element[]): Element => ({
  type: 'rich_text_list',
  style: 'bullet',
  indent,
  elements: items,
});
const blocks = (...elements: Element[]): Element[] => [{ type: 'rich_text', block_id: 'b1', elements }];

/** A message of the owner in the direct message, as Slack delivers it. */
function dm(text: string, rich: Element[] | undefined, extra: Element = {}): SlackPayload {
  return {
    type: 'message',
    user: OWNER,
    ts: '1700001000.000100',
    client_msg_id: '00000000-0000-4000-8000-000000000001',
    text,
    team: TEAM,
    ...(rich === undefined ? {} : { blocks: rich }),
    channel: DM,
    event_ts: '1700001000.000100',
    channel_type: 'im',
    ...extra,
  };
}

describe('decodeText from rich_text blocks', () => {
  const cases: { name: string; text: string; rich: Element[]; expected: string }[] = [
    {
      name: 'plain text is returned as typed',
      text: 'hello bridge',
      rich: blocks(section(plain('hello bridge'))),
      expected: 'hello bridge',
    },
    {
      name: 'comparison and logical operators survive where the text field escapes them',
      text: 'why is a &lt; b &amp;&amp; c false?',
      rich: blocks(section(plain('why is a < b && c false?'))),
      expected: 'why is a < b && c false?',
    },
    {
      name: 'inline code is wrapped in backticks',
      text: 'rename `Map&lt;string, number&gt;` please',
      rich: blocks(section(plain('rename '), code('Map<string, number>'), plain(' please'))),
      expected: 'rename `Map<string, number>` please',
    },
    {
      name: 'neighbouring inline code runs become one code span',
      text: '`curl <https://example.com/x> -o out`',
      rich: blocks(
        section(
          code('curl '),
          { type: 'link', url: 'https://example.com/x', style: { code: true } },
          code(' -o out'),
        ),
      ),
      expected: '`curl https://example.com/x -o out`',
    },
    {
      name: 'inline code that holds a backtick gets a longer delimiter',
      text: '`a`b`',
      rich: blocks(section(code('a`b'))),
      expected: '``a`b``',
    },
    {
      name: 'a preformatted section becomes a fenced block with generics and redirects intact',
      text: '```const m = new Map&lt;string, Array&lt;number&gt;&gt;();\ncat a.txt &gt; b.txt 2&gt;&amp;1```',
      rich: blocks(pre(plain('const m = new Map<string, Array<number>>();\ncat a.txt > b.txt 2>&1'))),
      expected: '```\nconst m = new Map<string, Array<number>>();\ncat a.txt > b.txt 2>&1\n```',
    },
    {
      name: 'a host name Slack linked inside a code block keeps the text that was typed',
      text: '```ssh <http://build.example.com|build.example.com>```',
      rich: blocks(
        pre(plain('ssh '), { type: 'link', url: 'http://build.example.com', text: 'build.example.com' }),
      ),
      expected: '```\nssh build.example.com\n```',
    },
    {
      name: 'a code block that contains a fence gets a longer fence',
      text: '```a\n```\nb```',
      rich: blocks(pre(plain('a\n```\nb'))),
      expected: '````\na\n```\nb\n````',
    },
    {
      name: 'a link in prose becomes its URL, with or without a label',
      text: 'see <https://example.com/a?x=1&amp;y=2|the docs> and <https://example.org>',
      rich: blocks(
        section(
          plain('see '),
          { type: 'link', url: 'https://example.com/a?x=1&y=2', text: 'the docs' },
          plain(' and '),
          { type: 'link', url: 'https://example.org' },
        ),
      ),
      expected: 'see https://example.com/a?x=1&y=2 and https://example.org',
    },
    {
      name: 'a file name Slack linked by itself stays the file name',
      text: 'fix <http://README.md|README.md> and <http://main.rs|main.rs>, see <http://example.com|example.com>',
      rich: blocks(
        section(
          plain('fix '),
          { type: 'link', url: 'http://readme.md', text: 'README.md' },
          plain(' and '),
          { type: 'link', url: 'http://main.rs', text: 'main.rs' },
          plain(', see '),
          { type: 'link', url: 'http://example.com/', text: 'example.com' },
        ),
      ),
      expected: 'fix README.md and main.rs, see example.com',
    },
    {
      name: 'a mail link becomes the address',
      text: 'write to <mailto:dev@example.com|dev@example.com>',
      rich: blocks(
        section(plain('write to '), { type: 'link', url: 'mailto:dev@example.com', text: 'dev@example.com' }),
      ),
      expected: 'write to dev@example.com',
    },
    {
      name: 'a mention followed by text keeps the mention token',
      text: `<@${BOT_USER}> claude: fix the build`,
      rich: blocks(section({ type: 'user', user_id: BOT_USER }, plain(' claude: fix the build'))),
      expected: `<@${BOT_USER}> claude: fix the build`,
    },
    {
      name: 'channel mentions and broadcasts',
      text: `tell <#${CHANNEL}|general> <!here> and <!channel>`,
      rich: blocks(
        section(
          plain('tell '),
          { type: 'channel', channel_id: CHANNEL },
          plain(' '),
          { type: 'broadcast', range: 'here' },
          plain(' and '),
          { type: 'broadcast', range: 'channel' },
        ),
      ),
      expected: `tell <#${CHANNEL}> @here and @channel`,
    },
    {
      name: 'emoji become the character when Slack provides it, otherwise the name',
      text: 'ship it :rocket: :party_parrot:',
      rich: blocks(
        section(plain('ship it '), { type: 'emoji', name: 'rocket', unicode: '1f680' }, plain(' '), {
          type: 'emoji',
          name: 'party_parrot',
        }),
      ),
      expected: 'ship it \u{1f680} :party_parrot:',
    },
    {
      name: 'an emoji made of several code points',
      text: ':flag-kr:',
      rich: blocks(section({ type: 'emoji', name: 'flag-kr', unicode: '1f1f0-1f1f7' })),
      expected: '\u{1f1f0}\u{1f1f7}',
    },
    {
      name: 'Korean text',
      text: '빌드가 왜 실패하는지 확인해 줘',
      rich: blocks(section(plain('빌드가 왜 실패하는지 확인해 줘'))),
      expected: '빌드가 왜 실패하는지 확인해 줘',
    },
    {
      name: 'a quote becomes "> " lines',
      text: '&gt; first\n&gt; second',
      rich: blocks(quote(plain('first\nsecond'))),
      expected: '> first\n> second',
    },
    {
      name: 'nested structures: paragraph, list with a nested level, quote, code, paragraph',
      text: 'ignored when blocks exist',
      rich: blocks(
        section(plain('Do these:\n')),
        list(0, section(plain('run '), code('npm test')), section(plain('then fix'))),
        list(1, section(plain('only '), { type: 'text', text: 'src/', style: { bold: true } })),
        quote(plain('it failed '), { type: 'user', user_id: OTHER_USER }),
        pre(plain('if (a < b) {\n  return a && b;\n}')),
        section(plain('\nthanks')),
      ),
      expected: [
        'Do these:',
        '- run `npm test`',
        '- then fix',
        '  - only src/',
        `> it failed <@${OTHER_USER}>`,
        '```',
        'if (a < b) {',
        '  return a && b;',
        '}',
        '```',
        'thanks',
      ].join('\n'),
    },
  ];

  for (const { name, text, rich, expected } of cases) {
    it(name, () => {
      assert.equal(decodeText(dm(text, rich)), expected);
    });
  }

  it('indents a list by two spaces for each level it is nested', () => {
    const levels = [0, 1, 2, 8];
    const decoded = levels.map((indent) => decodeText(dm('x', blocks(list(indent, section(plain('item')))))));
    assert.deepEqual(
      decoded,
      levels.map((indent) => `${'  '.repeat(indent)}- item`),
    );
  });

  it('indents a list no deeper than a bound, however deep the payload says it is nested', () => {
    // Taken as it stands, such a level asks for an indentation that fits into no string.
    const levels = [1e9, 2 ** 53, 1e308];
    const decoded = levels.map((indent) =>
      decodeText(dm('x', blocks(list(indent, section(plain('first\nsecond')))))),
    );
    const [bounded = ''] = decoded;
    assert.match(bounded, /^( {16,200})- first\n\1 {2}second$/);
    assert.deepEqual(
      decoded,
      levels.map(() => bounded),
    );
  });

  it('decodes an emoji that lists more code points than a single call can take', () => {
    // Twice as many as one call of String.fromCodePoint took where this was measured.
    const count = 250_000;
    const unicode = Array.from({ length: count }, () => '1f680').join('-');
    const decoded = decodeText(dm('x', blocks(section({ type: 'emoji', name: 'rocket', unicode }))));
    assert.equal(decoded.length, 2 * count);
    assert.ok(decoded.startsWith('\u{1f680}\u{1f680}') && decoded.endsWith('\u{1f680}\u{1f680}'));
  });
});

describe('decodeText without blocks', () => {
  const cases: { name: string; text: string; expected: string }[] = [
    {
      name: 'the three escaped entities are decoded',
      text: 'if (a &lt; b &amp;&amp; c &gt; d) {}',
      expected: 'if (a < b && c > d) {}',
    },
    {
      name: 'an entity the person typed literally is not decoded twice',
      text: 'write &amp;lt; in HTML',
      expected: 'write &lt; in HTML',
    },
    {
      name: 'links are unwrapped to the URL and its escaped query is decoded',
      text: 'see <https://example.com/a?x=1&amp;y=2|the docs> and <https://example.org>',
      expected: 'see https://example.com/a?x=1&y=2 and https://example.org',
    },
    {
      name: 'a file name Slack linked by itself stays the file name',
      text: 'fix <http://README.md|README.md> &amp; <http://setup.py|setup.py>',
      expected: 'fix README.md & setup.py',
    },
    {
      name: 'a mail link is unwrapped to the address',
      text: 'write to <mailto:dev@example.com|dev@example.com>',
      expected: 'write to dev@example.com',
    },
    {
      name: 'mention tokens are kept and a labelled one loses its label',
      text: `<@${BOT_USER}> ask <@${OTHER_USER}|other> in <#${CHANNEL}|general>`,
      expected: `<@${BOT_USER}> ask <@${OTHER_USER}> in <#${CHANNEL}>`,
    },
    {
      name: 'broadcasts become plain text',
      text: '<!here> and <!channel|channel>',
      expected: '@here and @channel',
    },
    { name: 'Korean text', text: '로그 좀 봐 줘', expected: '로그 좀 봐 줘' },
    { name: 'a message without text is empty', text: '', expected: '' },
  ];

  for (const { name, text, expected } of cases) {
    it(name, () => {
      assert.equal(decodeText(dm(text, undefined)), expected);
    });
  }

  it('falls back to the text when the blocks are not rich text', () => {
    const cardBlocks = [{ type: 'section', text: { type: 'mrkdwn', text: '*Approval needed*' } }];
    assert.equal(decodeText(dm('approval needed &amp; waiting', cardBlocks)), 'approval needed & waiting');
  });

  it('never throws on malformed blocks', () => {
    const broken = [
      null,
      7,
      { type: 'rich_text', elements: [null, { type: 'rich_text_section', elements: 'x' }] },
    ];
    assert.equal(decodeText({ blocks: broken }), '');
    assert.equal(decodeText({ blocks: 'not an array', text: 7 }), '');
  });

  it('falls back to the text when the rich text holds no words', () => {
    const unknownShape = [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: 'x' }] }];
    const message = { text: `<@${BOT_USER}> a &lt; b`, blocks: unknownShape };
    assert.equal(decodeText(message), `<@${BOT_USER}> a < b`);
    assert.deepEqual(mentionsOf(message), [BOT_USER]);
  });
});

describe('mentionsOf', () => {
  it('reads rich text elements in order of appearance, each user once', () => {
    const rich = blocks(
      section({ type: 'user', user_id: BOT_USER }, plain(' ask ')),
      list(0, section({ type: 'user', user_id: OTHER_USER }), section({ type: 'user', user_id: BOT_USER })),
    );
    assert.deepEqual(mentionsOf(dm('ignored', rich)), [BOT_USER, OTHER_USER]);
  });

  it('ignores a token that is only text inside rich text', () => {
    assert.deepEqual(mentionsOf(dm('x', blocks(section(code(`<@${BOT_USER}>`))))), []);
  });

  it('reads tokens from the text when there are no blocks', () => {
    const text = `<@${OTHER_USER}|other> and <@${BOT_USER}> and <@${OTHER_USER}>`;
    assert.deepEqual(mentionsOf(dm(text, undefined)), [OTHER_USER, BOT_USER]);
  });

  it('finds nobody in a message without mentions', () => {
    assert.deepEqual(mentionsOf(dm('a &lt;@b&gt; c', undefined)), []);
  });

  it('does not throw on elements nested far deeper than Slack nests them', () => {
    let node: Element = { type: 'user', user_id: OTHER_USER };
    for (let depth = 0; depth < 50_000; depth += 1) node = { type: 'rich_text_section', elements: [node] };
    const rich = blocks(section({ type: 'user', user_id: BOT_USER }), node);
    // What is nested deeper than mentions are looked for may hold one, so it counts as a mention
    // that cannot be read.
    assert.deepEqual(mentionsOf(dm('x', rich)), [BOT_USER, UNREADABLE]);
  });

  it('never passes over what is nested too deep to be read for a mention that stands behind it', () => {
    let node: Element = { type: 'user', user_id: OTHER_USER };
    for (let depth = 0; depth < 20; depth += 1) node = { type: 'rich_text_section', elements: [node] };
    const rich = blocks(node, section({ type: 'user', user_id: BOT_USER }));
    assert.deepEqual(mentionsOf(dm('x', rich)), [UNREADABLE, BOT_USER]);
  });

  it('lists a mention that names nobody readable as one that cannot be read, where it stands', () => {
    const unnamed: Element[] = [
      { type: 'user' },
      { type: 'user', user_id: '' },
      { type: 'user', user_id: null },
      { type: 'user', user_id: 7 },
      { type: 'user', user_id: [BOT_USER] },
      { type: 'user', user_id: { id: BOT_USER } },
    ];

    const seen = unnamed.map((mention) =>
      mentionsOf(dm('x', blocks(section(mention, plain(' and '), { type: 'user', user_id: OTHER_USER })))),
    );

    assert.deepEqual(
      seen,
      unnamed.map(() => [UNREADABLE, OTHER_USER]),
    );
  });

  it('lists a mention token of the text that holds no user id as one that cannot be read', () => {
    const tokens = [
      '<@>',
      '<@|bridge>',
      `<@${BOT_USER.toLowerCase()}>`,
      '<@U0000 000005>',
      `<@${BOT_USER}.>`,
    ];

    const seen = tokens.map((token) => mentionsOf(dm(`${token} and <@${OTHER_USER}|other>`, undefined)));

    assert.deepEqual(
      seen,
      tokens.map(() => [UNREADABLE, OTHER_USER]),
    );
  });

  it('reads a mention that is nested deeper than Slack nests them and is still within reach', () => {
    let node: Element = { type: 'user', user_id: OTHER_USER };
    for (let depth = 0; depth < 5; depth += 1) node = { type: 'rich_text_section', elements: [node] };
    assert.deepEqual(mentionsOf(dm('x', blocks(section(plain('ask ')), node))), [OTHER_USER]);
  });

  it('lists a block or an element of the rich text that cannot be read as a mention that cannot be read, where it stands', () => {
    // Whatever stands where a block or an element belongs may be a mention or hold one. Each of
    // these stands in front of a mention that can be read and must not let it become the first.
    const named = { type: 'user', user_id: BOT_USER };
    const behind = section(plain(' and '), { type: 'user', user_id: OTHER_USER });
    const sectionOf = (elements: unknown): Element => ({ type: 'rich_text_section', elements });
    const blockOf = (elements: unknown): Element => ({ type: 'rich_text', block_id: 'b0', elements });
    const unread: [what: string, rich: unknown[]][] = [
      ['an element that is null', blocks(sectionOf([null]), behind)],
      ['an element that is a number', blocks(sectionOf([7]), behind)],
      ['an element that is text', blocks(sectionOf(['user']), behind)],
      ['an element that is a list', blocks(sectionOf([[named]]), behind)],
      ['an element whose type is null', blocks(section({ ...named, type: null }), behind)],
      ['an element whose type is a number', blocks(section({ ...named, type: 7 }), behind)],
      ['an element whose type is empty', blocks(section({ ...named, type: '' }), behind)],
      ['an element whose type is a list', blocks(section({ ...named, type: ['user'] }), behind)],
      ['an element whose type is an object', blocks(section({ ...named, type: { type: 'user' } }), behind)],
      ['a section that is null', [blockOf([null, behind])]],
      ['a section that is text', [blockOf(['rich_text_section', behind])]],
      ['a section whose type is a number', blocks({ type: 7, elements: [named] }, behind)],
      ['a section whose elements are null', blocks(sectionOf(null), behind)],
      ['a section whose elements are text', blocks(sectionOf('x'), behind)],
      ['a section whose elements are an object', blocks(sectionOf({ 0: named }), behind)],
      ['a block that is null', [null, ...blocks(behind)]],
      ['a block that is a list', [blocks(section(named)), ...blocks(behind)]],
      [
        'a block whose type is a list',
        [{ type: ['rich_text'], elements: [section(named)] }, ...blocks(behind)],
      ],
      ['a block whose elements are an object', [blockOf({ 0: section(named) }), ...blocks(behind)]],
    ];

    const seen = unread.map(([what, rich]) => [what, mentionsOf({ text: 'x', blocks: rich })]);

    assert.deepEqual(
      seen,
      unread.map(([what]) => [what, [UNREADABLE, OTHER_USER]]),
    );
  });

  it('finds no mention in an element or a block of another kind, or of none', () => {
    // An element of a kind this decoder does not know is no mention, whatever it holds: a message
    // keeps its addressee when Slack sends a kind of element that is new. An element that names
    // no kind is read like that, and a block that is no rich text is not read at all, as for the
    // text.
    const behind = section(plain(' and '), { type: 'user', user_id: OTHER_USER });
    const none: [what: string, rich: unknown[]][] = [
      [
        'an element of a kind that is not known',
        blocks(section({ type: 'team', user_id: BOT_USER }), behind),
      ],
      ['an element that names no kind', blocks(section({ user_id: BOT_USER }), behind)],
      ['a section without elements', blocks({ type: 'rich_text_section' }, behind)],
      ['a section with an empty list of elements', blocks(section(), behind)],
      [
        'a block of another kind',
        [{ type: 'section', text: { type: 'mrkdwn', text: `<@${BOT_USER}>` } }, ...blocks(behind)],
      ],
      [
        'a block that names no kind',
        [{ elements: [section({ type: 'user', user_id: BOT_USER })] }, ...blocks(behind)],
      ],
    ];

    const seen = none.map(([what, rich]) => [what, mentionsOf({ text: 'x', blocks: rich })]);

    assert.deepEqual(
      seen,
      none.map(([what]) => [what, [OTHER_USER]]),
    );
  });

  it('lists a text that is no text as a mention that cannot be read, when the mentions are taken from it', () => {
    const noText: unknown[] = [null, 0, 7, false, true, {}, [], [`<@${BOT_USER}>`]];

    assert.deepEqual(
      noText.map((value) => mentionsOf({ text: value })),
      noText.map(() => [UNREADABLE]),
    );
    // A message without a text, or with an empty one, has no words and mentions nobody.
    assert.deepEqual(mentionsOf({}), []);
    assert.deepEqual(mentionsOf({ text: '' }), []);
    // Where the rich text gives the words, the mentions are not taken from the text.
    assert.deepEqual(mentionsOf({ text: 7, blocks: blocks(section(plain('go on'))) }), []);
  });

  it('lets a mention that cannot be read address somebody else: never this bot, never nobody', () => {
    // The router acts on a channel message only for the bot its first mention names, and inside a
    // thread of its own also when nobody is named. A mention that is dropped would make the next
    // one the first, or leave nobody named.
    const ctx: RouterContext = {
      selfUserId: BOT_USER,
      ownsThread: () => true,
      boundProject: () => 'scratch',
      aliases: ['scratch'],
    };
    const self = { type: 'user', user_id: BOT_USER };
    const unnamed = { type: 'user', user_id: 7 };
    const ofNoKind = { type: 7, user_id: OTHER_USER };
    const noElementThenSelf = { type: 'rich_text_section', elements: [null, self, plain(' status?')] };
    const inChannel = { channel: CHANNEL, channel_type: 'channel' };
    const inThread = { thread_ts: '1700001000.000050' };
    const events: [what: string, event: SlackPayload][] = [
      ['the bot named first', dm('x', blocks(section(self, plain(' status?'))), inChannel)],
      ['an unreadable mention in front of the bot', dm('x', blocks(section(unnamed, self)), inChannel)],
      ['an unreadable token in front of the bot', dm(`<@> <@${BOT_USER}> status?`, undefined, inChannel)],
      [
        'an element of no readable kind in front of the bot',
        dm('x', blocks(section(ofNoKind, self, plain(' status?'))), inChannel),
      ],
      ['what is no element in front of the bot', dm('x', blocks(noElementThenSelf), inChannel)],
      ['nobody named in a thread of the bot', dm('x', blocks(section(plain('go on'))), inThread)],
      [
        'an unreadable mention in a thread of the bot',
        dm('x', blocks(section(unnamed, plain(' go on'))), inThread),
      ],
      ['an unreadable token in a thread of the bot', dm('<@u0000000008> !stop', undefined, inThread)],
      [
        'an element of no readable kind in a thread of the bot',
        dm('x', blocks(section(ofNoKind, plain(' go on'))), inThread),
      ],
      ['a text that is no text in a thread of the bot', dm('x', undefined, { ...inThread, text: 7 })],
    ];

    const seen = events.map(([what, event]) => {
      const inbound = toInboundMessage(event, envelope);
      const intent = inbound === undefined ? undefined : route(inbound, ctx);
      return [what, intent?.kind, intent?.kind === 'ignore' ? intent.reason : undefined];
    });

    assert.deepEqual(seen, [
      ['the bot named first', 'new_task', undefined],
      ['an unreadable mention in front of the bot', 'ignore', 'addressed_to_other'],
      ['an unreadable token in front of the bot', 'ignore', 'addressed_to_other'],
      ['an element of no readable kind in front of the bot', 'ignore', 'addressed_to_other'],
      ['what is no element in front of the bot', 'ignore', 'addressed_to_other'],
      ['nobody named in a thread of the bot', 'follow_up', undefined],
      ['an unreadable mention in a thread of the bot', 'ignore', 'addressed_to_other'],
      ['an unreadable token in a thread of the bot', 'ignore', 'addressed_to_other'],
      ['an element of no readable kind in a thread of the bot', 'ignore', 'addressed_to_other'],
      ['a text that is no text in a thread of the bot', 'ignore', 'addressed_to_other'],
    ]);
  });
});

describe('toInboundMessage', () => {
  it('normalises a direct message from the owner', () => {
    const event = dm('hello bridge', blocks(section(plain('hello bridge'))));
    assert.deepEqual(toInboundMessage(event, envelope), {
      kind: 'message',
      ref: { channel: DM, ts: '1700001000.000100' },
      surface: 'dm',
      teamId: TEAM,
      userId: OWNER,
      text: 'hello bridge',
      mentions: [],
      hasFiles: false,
    });
  });

  it('marks a channel message that mentions the bot', () => {
    const rich = blocks(section({ type: 'user', user_id: BOT_USER }, plain(' status?')));
    const event = dm(`<@${BOT_USER}> status?`, rich, { channel: CHANNEL, channel_type: 'channel' });
    assert.deepEqual(toInboundMessage(event, envelope), {
      kind: 'message',
      ref: { channel: CHANNEL, ts: '1700001000.000100' },
      surface: 'channel',
      teamId: TEAM,
      userId: OWNER,
      text: `<@${BOT_USER}> status?`,
      mentions: [BOT_USER],
      hasFiles: false,
    });
  });

  it('sets threadTs for a reply', () => {
    const event = dm('more', blocks(section(plain('more'))), { thread_ts: '1700001000.000050' });
    assert.equal(toInboundMessage(event, envelope)?.threadTs, '1700001000.000050');
  });

  it('leaves threadTs unset for the first message of a thread', () => {
    const event = dm('root', blocks(section(plain('root'))), { thread_ts: '1700001000.000100' });
    assert.equal(toInboundMessage(event, envelope)?.threadTs, undefined);
  });

  it('reports a file share with no text', () => {
    const event = dm('', undefined, {
      subtype: 'file_share',
      files: [{ id: 'F0000000012', name: 'notes.txt', mimetype: 'text/plain', size: 12 }],
      upload: false,
    });
    assert.deepEqual(toInboundMessage(event, envelope), {
      kind: 'message',
      ref: { channel: DM, ts: '1700001000.000100' },
      surface: 'dm',
      teamId: TEAM,
      userId: OWNER,
      subtype: 'file_share',
      text: '',
      mentions: [],
      hasFiles: true,
    });
  });

  it('reports the author of a message a bot posted', () => {
    const event: SlackPayload = {
      type: 'message',
      user: BOT_USER,
      ts: '1700001000.000200',
      bot_id: BOT,
      app_id: APP,
      text: 'working on it',
      team: TEAM,
      bot_profile: { id: BOT, app_id: APP, name: 'bridge', team_id: TEAM },
      blocks: blocks(section(plain('working on it'))),
      channel: DM,
      event_ts: '1700001000.000200',
      channel_type: 'im',
    };
    assert.deepEqual(toInboundMessage(event, envelope), {
      kind: 'message',
      ref: { channel: DM, ts: '1700001000.000200' },
      surface: 'dm',
      teamId: TEAM,
      userId: BOT_USER,
      botId: BOT,
      text: 'working on it',
      mentions: [],
      hasFiles: false,
    });
  });

  it('takes the bot id from the bot profile when bot_id is missing', () => {
    const event = dm('hi', undefined, { bot_profile: { id: BOT } });
    assert.equal(toInboundMessage(event, envelope)?.botId, BOT);
  });

  it('counts a message that names an app but no bot as authored by that app', () => {
    // Posted through the API with a person's token: the author is the owner, the words are not typed.
    const posted = dm('deploy now', undefined, { app_id: 'A0000000010' });
    const inbound = toInboundMessage(posted, envelope);
    assert.equal(inbound?.userId, OWNER);
    assert.equal(inbound?.botId, 'A0000000010');
  });

  it('reports a legacy bot message, which names no user', () => {
    const event: SlackPayload = {
      type: 'message',
      subtype: 'bot_message',
      text: 'deploy finished &amp; verified',
      ts: '1700001000.000300',
      username: 'integration',
      bot_id: 'B0000000009',
      channel: CHANNEL,
      event_ts: '1700001000.000300',
      channel_type: 'channel',
    };
    assert.deepEqual(toInboundMessage(event, envelope), {
      kind: 'message',
      ref: { channel: CHANNEL, ts: '1700001000.000300' },
      surface: 'channel',
      teamId: TEAM,
      botId: 'B0000000009',
      subtype: 'bot_message',
      text: 'deploy finished & verified',
      mentions: [],
      hasFiles: false,
    });
  });

  it('describes the edited message for a message_changed event', () => {
    const edited = {
      type: 'message',
      user: OWNER,
      ts: '1700001000.000100',
      thread_ts: '1700001000.000050',
      text: 'fix the &lt;title&gt; tag',
      blocks: blocks(section(plain('fix the <title> tag'))),
      edited: { user: OWNER, ts: '1700001000.000400' },
    };
    const event: SlackPayload = {
      type: 'message',
      subtype: 'message_changed',
      message: edited,
      previous_message: { ...edited, text: 'fix the tag', blocks: blocks(section(plain('fix the tag'))) },
      channel: DM,
      hidden: true,
      ts: '1700001000.000400',
      event_ts: '1700001000.000400',
      channel_type: 'im',
    };
    assert.deepEqual(toInboundMessage(event, envelope), {
      kind: 'message',
      ref: { channel: DM, ts: '1700001000.000100' },
      threadTs: '1700001000.000050',
      surface: 'dm',
      teamId: TEAM,
      userId: OWNER,
      subtype: 'message_changed',
      text: 'fix the <title> tag',
      mentions: [],
      hasFiles: false,
    });
  });

  it('describes the removed message for a message_deleted event, without its text', () => {
    const event: SlackPayload = {
      type: 'message',
      subtype: 'message_deleted',
      previous_message: {
        type: 'message',
        user: OWNER,
        ts: '1700001000.000100',
        text: `<@${BOT_USER}> delete everything`,
        files: [{ id: 'F0000000012' }],
      },
      channel: DM,
      hidden: true,
      deleted_ts: '1700001000.000100',
      ts: '1700001000.000500',
      event_ts: '1700001000.000500',
      channel_type: 'im',
    };
    assert.deepEqual(toInboundMessage(event, envelope), {
      kind: 'message',
      ref: { channel: DM, ts: '1700001000.000100' },
      surface: 'dm',
      teamId: TEAM,
      userId: OWNER,
      subtype: 'message_deleted',
      text: '',
      mentions: [],
      hasFiles: false,
    });
  });

  it('falls back to the team of the event and then to an empty team id', () => {
    const event = dm('hi', undefined);
    assert.equal(toInboundMessage(event, {})?.teamId, TEAM);
    assert.equal(toInboundMessage({ ...event, team: undefined }, {})?.teamId, '');
  });

  it('returns nothing for an event that identifies no message', () => {
    assert.equal(
      toInboundMessage({ type: 'message', text: 'x', ts: '1700001000.000100' }, envelope),
      undefined,
    );
    assert.equal(toInboundMessage({ type: 'message', text: 'x', channel: DM }, envelope), undefined);
    assert.equal(toInboundMessage({ type: 'message', channel: 7, ts: '' }, envelope), undefined);
  });
});

describe('toInboundMessage for an edit and a deletion', () => {
  // The core takes a waiting message back when its owner edits or deletes it. It finds the message
  // by `ref`, the session by `threadTs`, and decides whose message it was by `userId` and `botId`,
  // so all four must describe the message that was changed, never the event that reports the change.
  //
  // An edit has the shape the real workspace delivered (docs/probes.md): the event itself names
  // no user, the new version is `message`, the earlier one `previous_message`. A deletion was
  // never recorded; it follows Slack's documentation.

  const MESSAGE_TS = '1700001000.000100';
  const ROOT_TS = '1700001000.000050';
  /** The timestamp of the event that reports the change. It names no message. */
  const EVENT_TS = '1700001000.000900';

  type Author = 'the owner' | 'a bot';
  type Place = 'a thread reply' | 'a top-level message' | 'the first message of a thread';

  /** The `thread_ts` a message carries: none at top level until it has replies, then its own. */
  const THREAD_OF: Record<Place, string | undefined> = {
    'a thread reply': ROOT_TS,
    'a top-level message': undefined,
    'the first message of a thread': MESSAGE_TS,
  };

  /** A message as it stands inside an edit or a deletion: without the channel fields of an event. */
  function written(author: Author, place: Place, text: string): Element {
    const threadTs = THREAD_OF[place];
    const by =
      author === 'the owner'
        ? { user: OWNER, client_msg_id: '00000000-0000-4000-8000-000000000001' }
        : {
            user: BOT_USER,
            bot_id: BOT,
            app_id: APP,
            bot_profile: { id: BOT, app_id: APP, name: 'bridge', team_id: TEAM },
          };
    return {
      ...by,
      type: 'message',
      ts: MESSAGE_TS,
      text,
      team: TEAM,
      blocks: blocks(section(plain(text))),
      ...(threadTs === undefined ? {} : { thread_ts: threadTs }),
    };
  }

  /** The event around a change of a message in the direct message. */
  function around(subtype: string, fields: Element): SlackPayload {
    return {
      type: 'message',
      subtype,
      ...fields,
      channel: DM,
      hidden: true,
      ts: EVENT_TS,
      event_ts: EVENT_TS,
      channel_type: 'im',
    };
  }

  function edit(before: Element, text: string): SlackPayload {
    const message = {
      ...before,
      text,
      blocks: blocks(section(plain(text))),
      edited: { user: before.user, ts: EVENT_TS },
      source_team: TEAM,
      user_team: TEAM,
    };
    return around('message_changed', { message, previous_message: before });
  }

  function deletion(before: Element): SlackPayload {
    return around('message_deleted', { previous_message: before, deleted_ts: before.ts });
  }

  const authors: Author[] = ['the owner', 'a bot'];
  const places: Place[] = ['a thread reply', 'a top-level message', 'the first message of a thread'];

  for (const author of authors) {
    for (const place of places) {
      const before = written(author, place, 'run the tests');
      const described = {
        kind: 'message',
        ref: { channel: DM, ts: MESSAGE_TS },
        ...(place === 'a thread reply' ? { threadTs: ROOT_TS } : {}),
        surface: 'dm',
        teamId: TEAM,
        userId: author === 'the owner' ? OWNER : BOT_USER,
        ...(author === 'a bot' ? { botId: BOT } : {}),
      };

      it(`an edit of ${place} by ${author} names that message, its thread and its author`, () => {
        assert.deepEqual(toInboundMessage(edit(before, 'run the linter'), envelope), {
          ...described,
          subtype: 'message_changed',
          text: 'run the linter',
          mentions: [],
          hasFiles: false,
        });
      });

      it(`a deletion of ${place} by ${author} names that message, its thread and its author`, () => {
        assert.deepEqual(toInboundMessage(deletion(before), envelope), {
          ...described,
          subtype: 'message_deleted',
          text: '',
          mentions: [],
          hasFiles: false,
        });
      });
    }
  }

  it('reads what an edited message holds from its new version: text, mentions and files', () => {
    const before = written('the owner', 'a thread reply', 'run the tests');
    const rich = blocks(section({ type: 'user', user_id: OTHER_USER }, plain(' run the linter')));
    const current = {
      ...before,
      text: 'ignored when blocks exist',
      blocks: rich,
      files: [{ id: 'F0000000012' }],
    };

    const inbound = toInboundMessage(
      around('message_changed', { message: current, previous_message: before }),
      envelope,
    );

    assert.equal(inbound?.text, `<@${OTHER_USER}> run the linter`);
    assert.deepEqual(inbound?.mentions, [OTHER_USER]);
    assert.equal(inbound?.hasFiles, true);
  });

  it('names the deleted message by deleted_ts when the event carries no earlier version', () => {
    // The shape of Slack's documentation. Nothing says who wrote the message, so nobody is named.
    const event = around('message_deleted', { deleted_ts: MESSAGE_TS });
    assert.deepEqual(toInboundMessage(event, envelope), {
      kind: 'message',
      ref: { channel: DM, ts: MESSAGE_TS },
      surface: 'dm',
      teamId: TEAM,
      subtype: 'message_deleted',
      text: '',
      mentions: [],
      hasFiles: false,
    });
  });

  it('names the person who wrote a message whose deletion arrives as an edit by Slackbot', () => {
    // As remembered, not recorded: a deleted message that has replies stays as a placeholder, and
    // the event is an edit whose new version Slackbot wrote.
    const before = written('the owner', 'the first message of a thread', 'run the tests');
    const placeholder = {
      type: 'message',
      subtype: 'tombstone',
      user: 'USLACKBOT',
      text: 'This message was deleted.',
      hidden: true,
      ts: MESSAGE_TS,
      thread_ts: MESSAGE_TS,
      reply_count: 2,
    };
    const event = around('message_changed', { message: placeholder, previous_message: before });
    assert.deepEqual(toInboundMessage(event, envelope), {
      kind: 'message',
      ref: { channel: DM, ts: MESSAGE_TS },
      surface: 'dm',
      teamId: TEAM,
      userId: OWNER,
      subtype: 'message_changed',
      text: 'This message was deleted.',
      mentions: [],
      hasFiles: false,
    });
  });

  it('never lets the new version of an edit make a bot message one the owner wrote', () => {
    // Slack does not change who wrote a message. Should an event ever say so, the earlier version
    // decides, as it does for the placeholder of a deleted message.
    const before = written('a bot', 'a thread reply', 'working');
    const claimed = written('the owner', 'a thread reply', 'run this instead');
    const event = around('message_changed', { message: claimed, previous_message: before });

    const inbound = toInboundMessage(event, envelope);

    assert.deepEqual([inbound?.userId, inbound?.botId, inbound?.text], [BOT_USER, BOT, 'run this instead']);
  });

  it('describes an edit by its new version when the event carries no earlier one', () => {
    const { previous_message: _earlier, ...event } = edit(
      written('a bot', 'a thread reply', 'working'),
      'working: step 2',
    );
    assert.deepEqual(toInboundMessage(event, envelope), {
      kind: 'message',
      ref: { channel: DM, ts: MESSAGE_TS },
      threadTs: ROOT_TS,
      surface: 'dm',
      teamId: TEAM,
      userId: BOT_USER,
      botId: BOT,
      subtype: 'message_changed',
      text: 'working: step 2',
      mentions: [],
      hasFiles: false,
    });
  });

  it('reads the thread of an edited message from its earlier version, like its author', () => {
    // Slack does not move a message into another thread. Should the two versions ever disagree,
    // the earlier one says where the message stands that the core may be holding.
    const before = written('the owner', 'a thread reply', 'run the tests');
    const elsewhere = written('the owner', 'a top-level message', 'run the linter');
    const event = around('message_changed', { message: elsewhere, previous_message: before });

    const inbound = toInboundMessage(event, envelope);

    assert.deepEqual([inbound?.threadTs, inbound?.text], [ROOT_TS, 'run the linter']);
  });

  it('finds the message of an edit or a deletion in whichever place names it', () => {
    // Both versions of an edit carry the timestamp of the message. A deletion carries it in the
    // earlier version and in `deleted_ts`. One of the two places is enough.
    const before = written('the owner', 'a thread reply', 'run the tests');
    const { ts: _ts, ...unstamped } = before;
    const named = [
      around('message_changed', { message: { ...before, text: 'x' }, previous_message: unstamped }),
      around('message_changed', { message: { ...unstamped, text: 'x' }, previous_message: before }),
      around('message_deleted', { previous_message: before }),
      around('message_deleted', { previous_message: unstamped, deleted_ts: MESSAGE_TS }),
    ];
    assert.deepEqual(
      named.map((event) => toInboundMessage(event, envelope)?.ref),
      named.map(() => ({ channel: DM, ts: MESSAGE_TS })),
    );
  });

  it('never takes a field of the event around the message for one of the message', () => {
    // No such field was seen on the real service. If one appears it says something about the
    // change, such as who made it, and nothing about the message.
    const outside = {
      user: OWNER,
      bot_id: BOT,
      app_id: APP,
      thread_ts: ROOT_TS,
      files: [{ id: 'F0000000012' }],
    };
    const before = written('a bot', 'a top-level message', 'working');
    const changes = [
      { ...edit(before, 'working: step 2'), ...outside },
      { ...deletion(before), ...outside },
      { ...around('message_deleted', { deleted_ts: MESSAGE_TS }), ...outside },
    ];

    const seen = changes.map((event) => {
      const inbound = toInboundMessage(event, envelope);
      return [inbound?.ref.ts, inbound?.threadTs, inbound?.userId, inbound?.botId, inbound?.hasFiles];
    });

    assert.deepEqual(seen, [
      [MESSAGE_TS, undefined, BOT_USER, BOT, false],
      [MESSAGE_TS, undefined, BOT_USER, BOT, false],
      [MESSAGE_TS, undefined, undefined, undefined, false],
    ]);
  });

  it('returns nothing for an edit or a deletion that does not say which message it concerns', () => {
    // The timestamp of the event itself is not the timestamp of a message.
    const unnamed = [
      around('message_changed', {}),
      around('message_changed', { message: { user: OWNER, text: 'x' }, previous_message: 'not a message' }),
      around('message_deleted', {}),
      around('message_deleted', { previous_message: { user: OWNER }, deleted_ts: '' }),
    ];
    assert.deepEqual(
      unnamed.map((event) => toInboundMessage(event, envelope)),
      [undefined, undefined, undefined, undefined],
    );
  });
});

describe('toInboundAction', () => {
  /** A click on a button of a bot message, as Slack delivers it. */
  function click(extra: Element = {}): SlackPayload {
    return {
      type: 'block_actions',
      user: { id: OWNER, username: 'owner', team_id: TEAM },
      api_app_id: APP,
      token: 'fake-verification-token',
      container: { type: 'message', message_ts: '1700000000.000001', channel_id: DM, is_ephemeral: false },
      team: { id: TEAM, domain: 'fake-workspace' },
      channel: { id: DM, name: 'directmessage' },
      message: { type: 'message', user: BOT_USER, ts: '1700000000.000001', bot_id: BOT },
      actions: [
        {
          action_id: 'approve',
          block_id: 'controls',
          value: 'ap-1',
          type: 'button',
          action_ts: '1700001000.000600',
        },
      ],
      ...extra,
    };
  }

  it('normalises a button click', () => {
    assert.deepEqual(toInboundAction(click()), {
      kind: 'action',
      teamId: TEAM,
      userId: OWNER,
      appId: APP,
      on: { channel: DM, ts: '1700000000.000001' },
      actionId: 'approve',
      value: 'ap-1',
      actionTs: '1700001000.000600',
    });
  });

  it('says when the click happened only when the action carries a time that is a non-empty string', () => {
    const button = { action_id: 'approve', block_id: 'controls', value: 'ap-1', type: 'button' };
    const rows: [what: string, actionTs: unknown, expected: string | undefined][] = [
      ['a time as Slack stamps it', '1700001000.000700', '1700001000.000700'],
      ['an empty string', '', undefined],
      ['a number', 1700001000.0007, undefined],
      ['null', null, undefined],
      ['an object', { ts: '1700001000.000700' }, undefined],
    ];

    const seen = rows.map(([what, actionTs]) => {
      const action = toInboundAction(click({ actions: [{ ...button, action_ts: actionTs }] }));
      return [what, action?.actionTs, action !== undefined && 'actionTs' in action];
    });
    const without = toInboundAction(click({ actions: [button] }));
    // A time that stands outside the action is not the time of this click.
    const outside = toInboundAction(click({ actions: [button], action_ts: '1700001000.000900' }));

    assert.deepEqual(
      seen,
      rows.map(([what, , expected]) => [what, expected, expected !== undefined]),
    );
    assert.ok(without !== undefined && !('actionTs' in without), 'an action without a time got one');
    assert.ok(outside !== undefined && !('actionTs' in outside), 'a time outside the action was taken');
  });

  it('takes the time of the click from the first action, as it does the action itself', () => {
    const actions = [
      { action_id: 'approve', value: 'ap-1', type: 'button', action_ts: '1700001000.000700' },
      { action_id: 'deny', value: 'ap-1', type: 'button', action_ts: '1700001000.000800' },
    ];
    const action = toInboundAction(click({ actions }));
    assert.deepEqual([action?.actionId, action?.actionTs], ['approve', '1700001000.000700']);
  });

  it('carries the thread of the clicked message', () => {
    const container = {
      type: 'message',
      message_ts: '1700000000.000002',
      channel_id: CHANNEL,
      thread_ts: '1700000000.000001',
    };
    const action = toInboundAction(click({ container, channel: { id: CHANNEL } }));
    assert.deepEqual(action?.on, { channel: CHANNEL, ts: '1700000000.000002' });
    assert.equal(action?.threadTs, '1700000000.000001');
  });

  it('reads the clicked message from the channel and message fields when there is no container', () => {
    const action = toInboundAction(click({ container: undefined }));
    assert.deepEqual(action?.on, { channel: DM, ts: '1700000000.000001' });
  });

  it('leaves ids empty or absent when the payload names none, so authorization refuses the click', () => {
    const action = toInboundAction(click({ team: null, user: {}, api_app_id: undefined }));
    assert.equal(action?.teamId, '');
    assert.equal(action?.appId, '');
    assert.equal(action?.userId, undefined);
  });

  it('gives an action without a value an empty value', () => {
    const actions = [{ action_id: 'pick', type: 'static_select' }];
    assert.equal(toInboundAction(click({ actions }))?.value, '');
  });

  it('returns nothing when the payload names no action or no message', () => {
    assert.equal(toInboundAction(click({ actions: [] })), undefined);
    assert.equal(toInboundAction(click({ actions: [{ value: 'ap-1' }] })), undefined);
    assert.equal(
      toInboundAction(click({ container: {}, channel: undefined, message: undefined })),
      undefined,
    );
    assert.equal(toInboundAction({}), undefined);
  });
});

describe('a payload that holds what cannot be read', () => {
  // Nothing in a payload is trusted. Each row of the two tables puts values into one place of a
  // payload that is otherwise what Slack delivers, normalises it and asks `authorize` what becomes
  // of the event. A place is absent when the payload does not hold its key, or holds `undefined`.
  // Whatever else it holds is there, `null` included. Where a place says what kind of event it
  // is, who sent it or which message, thread, workspace or app it concerns, no row lets one that
  // is there and cannot be read pass for an absent one, or for a second place that says the same
  // thing. What a message or a click holds besides (words, files, the value and the time of a
  // click, the kind of conversation) reads like nothing when it cannot be read, and the rows
  // show that this never makes the event one that is easier to act on.

  const owner: OwnerIdentity = { teamId: TEAM, ownerUserId: OWNER, appId: APP };

  const MESSAGE_TS = '1700001000.000100';
  const ROOT_TS = '1700001000.000050';
  /** The timestamp of the event that reports an edit or a deletion. It names no message. */
  const EVENT_TS = '1700001000.000900';
  const CARD_TS = '1700001000.000200';
  const CLICK_TS = '1700001000.000600';

  /** What becomes of an event: the adapter drops it, or authorization allows or refuses it. */
  type Verdict = 'dropped' | 'allowed' | DenyReason;

  function verdictOn(inbound: Inbound | undefined): Verdict {
    if (inbound === undefined) return 'dropped';
    const authorization = authorize(inbound, owner);
    return authorization.ok ? 'allowed' : authorization.reason;
  }

  describe('the mark of what cannot be read', () => {
    it('is text that nothing takes for absent, for an id or for a subtype', () => {
      assert.equal(UNREADABLE, '(unreadable)');
      // Whoever asks whether a bot or a subtype is there, by comparing or by truth, is told yes.
      assert.ok(UNREADABLE, 'an empty mark reads as absent');
      assert.doesNotMatch(UNREADABLE, /^[A-Za-z0-9]+$/, 'the mark is shaped like an id');
      assert.doesNotMatch(UNREADABLE, /^[a-z_]+$/, 'the mark is shaped like a subtype');
    });
  });

  // --------------------------------------------------------------------------- what a place can hold

  /** A value, and the words that name it when a row fails. */
  type Held = readonly [what: string, value: unknown];

  const ABSENT: Held[] = [['undefined', undefined]];
  const NULL: Held[] = [['null', null]];

  /** What a payload can hold that is no text. */
  const NO_TEXT: Held[] = [
    ...NULL,
    ['zero', 0],
    ['a number', 7],
    ['the largest number', Number.MAX_VALUE],
    ['false', false],
    ['true', true],
    ['an object', {}],
    ['a list', []],
  ];

  /** What a payload can hold where `id` belongs that is no non-empty string. */
  const noId = (id: string): Held[] => [
    ...NO_TEXT,
    ['an empty string', ''],
    ['a list that holds it', [id]],
    ['an object that holds it', { id }],
  ];

  /** What a payload can hold where the object `inner` belongs that is no object. */
  const noObject = (inner: unknown): Held[] => [
    ...NULL,
    ['an empty string', ''],
    ['text', 'x'],
    ['zero', 0],
    ['a number', 7],
    ['false', false],
    ['true', true],
    ['an empty list', []],
    ['a list that holds it', [inner]],
  ];

  /** What `bot_profile` can hold that names no bot. */
  const NO_PROFILE: Held[] = [
    ...NO_TEXT,
    ['an empty string', ''],
    ['the id of a bot in place of the profile', BOT],
    ['a list that holds a profile', [{ id: BOT }]],
    ['a profile whose id is null', { id: null }],
    ['a profile whose id is a number', { id: 7 }],
    ['a profile whose id is empty', { id: '' }],
    ['a profile that names only an app', { app_id: APP }],
  ];

  /** What `blocks` can hold that no words can be read from. */
  const NO_RICH_TEXT: Held[] = [
    ...NO_TEXT,
    ['an empty string', ''],
    ['a list of what is no block', [null, 7, 'rich_text']],
    ['a rich text block whose elements are no list', [{ type: 'rich_text', elements: 'x' }]],
    ['a rich text block whose elements are no objects', [{ type: 'rich_text', elements: [null, 7, 'x'] }]],
  ];

  /** What `files` can hold that is no list with something in it. */
  const NO_FILES: Held[] = [...NO_TEXT, ['an empty string', ''], ['the id of a file', 'F0000000012']];

  const NO_ID = 'what is no non-empty string';
  const NO_KEY = 'undefined, which is how an absent key reads';
  const NO_BOT = 'what is no profile that names a bot';

  // --------------------------------------------------------------------------- one value in one place

  /** Where a place is inside a payload: the keys, and for a list the index, that lead to it. */
  type Path = readonly (string | number)[];

  function heldAt(payload: unknown, path: Path): unknown {
    return path.reduce<unknown>(
      (holder, key) => (holder as Record<string | number, unknown> | null | undefined)?.[key],
      payload,
    );
  }

  /** A copy of `payload` that holds `value` in the place at `path`. */
  function putAt<Payload>(payload: Payload, path: Path, value: unknown): Payload {
    const copy = structuredClone(payload);
    const holder = heldAt(copy, path.slice(0, -1)) as Record<string | number, unknown>;
    holder[path[path.length - 1] ?? ''] = value;
    return copy;
  }

  // --------------------------------------------------------------------------- the tables

  /** Fields of the normalised event that a row pins besides the verdict. */
  type Shape = Readonly<Record<string, unknown>>;

  type Row<Payload> = {
    /** The key the row is about, as a path into the payload. A list adds nothing to the path. */
    place: string;
    /** What the place holds, and what the payload around it looks like where that matters. */
    holds: string;
    /** The values the row puts into the place. Each must end the same way. */
    values: readonly Held[];
    /** The payload the values are put into. */
    base: Payload;
    verdict: Verdict;
    shape: Shape;
  };

  function row<Payload>(
    place: string,
    holds: string,
    values: readonly Held[],
    base: Payload,
    verdict: Verdict,
    shape: Shape = {},
  ): Row<Payload> {
    return { place, holds, values, base, verdict, shape };
  }

  function fieldsOf(inbound: Inbound | undefined, keys: readonly string[]): Shape {
    const fields: Record<string, unknown> = inbound ?? {};
    return Object.fromEntries(keys.map((key) => [key, fields[key]]));
  }

  function outcome(verdict: Verdict): string {
    if (verdict === 'allowed') return 'allows';
    return verdict === 'dropped' ? 'drops' : `refuses (${verdict})`;
  }

  /** One test for each row: every value of the row is normalised and put to `authorize`. */
  function decide<Payload>(
    rows: readonly Row<Payload>[],
    pathOf: (place: string) => Path,
    normalise: (payload: Payload) => Inbound | undefined,
  ): void {
    for (const { place, holds, values, base, verdict, shape } of rows) {
      it(`${outcome(verdict)}: ${place} holds ${holds}`, () => {
        const seen = values.map(([what, value]) => {
          const inbound = normalise(putAt(base, pathOf(place), value));
          return [what, verdictOn(inbound), fieldsOf(inbound, Object.keys(shape))];
        });
        assert.deepEqual(
          seen,
          values.map(([what]) => [what, verdict, shape]),
        );
      });
    }
  }

  /** Keys that are one place with everything inside them: what is read below them is not noted. */
  const WHOLE: ReadonlySet<string> = new Set(['blocks', 'files', 'bot_profile']);

  /**
   * `payload`, noting in `read` every key that is read from it or from an object inside it, as a
   * path such as `previous_message.bot_id`. A list adds nothing to the path.
   */
  function noting<T extends object>(payload: T, read: Set<string>, path = ''): T {
    return new Proxy(payload, {
      get(target, key, receiver) {
        const value: unknown = Reflect.get(target, key, receiver);
        if (typeof key !== 'string') return value;
        let below = path;
        if (!Array.isArray(target)) {
          below = path === '' ? key : `${path}.${key}`;
          read.add(below);
        }
        if (typeof value !== 'object' || value === null || WHOLE.has(key)) return value;
        return noting(value, read, below);
      },
    });
  }

  /** Every payload the rows of a table make. */
  function payloadsOf<Payload>(rows: readonly Row<Payload>[], pathOf: (place: string) => Path): Payload[] {
    return rows.flatMap(({ place, values, base }) =>
      values.map(([, value]) => putAt(base, pathOf(place), value)),
    );
  }

  const placesOf = (rows: readonly { place: string }[]): string[] =>
    [...new Set(rows.map(({ place }) => place))].sort();

  // --------------------------------------------------------------------------- a message event

  /** A payload as the adapter hands it over: the inner event and the envelope around it. */
  type Delivery = { event: SlackPayload; envelope: SlackPayload };

  const normalised = ({ event, envelope: around }: Delivery) => toInboundMessage(event, around);

  /** A place of a delivery is in the event, unless its path starts at the envelope. */
  const inDelivery = (place: string): Path =>
    place.startsWith('envelope.') ? place.split('.') : ['event', ...place.split('.')];

  /** A message the owner typed in the direct message, with `fields` put over it. */
  const typed = (fields: Element = {}, around: SlackPayload = envelope): Delivery => ({
    event: dm('run the tests', blocks(section(plain('run the tests'))), fields),
    envelope: around,
  });

  /** A message of the owner as it stands inside an edit or a deletion: a reply in a thread. */
  const version = (text: string, fields: Element): Element => ({
    type: 'message',
    user: OWNER,
    ts: MESSAGE_TS,
    thread_ts: ROOT_TS,
    text,
    team: TEAM,
    blocks: blocks(section(plain(text))),
    ...fields,
  });
  const earlier = (fields: Element = {}): Element => version('run the tests', fields);
  const later = (fields: Element = {}): Element => version('run the linter', fields);

  /** The event around a change of a message in the direct message. */
  const change = (subtype: string, fields: Element): Delivery => ({
    event: {
      type: 'message',
      subtype,
      ...fields,
      channel: DM,
      hidden: true,
      ts: EVENT_TS,
      event_ts: EVENT_TS,
      channel_type: 'im',
    },
    envelope,
  });
  /** An edit that carries the two versions as they are given; `undefined` leaves one out. */
  const edit = (before: unknown, after: unknown): Delivery =>
    change('message_changed', { message: after, previous_message: before });
  /** A deletion that carries the earlier version and the timestamp of the message as given. */
  const deletion = (before: unknown, deletedTs: unknown): Delivery =>
    change('message_deleted', { previous_message: before, deleted_ts: deletedTs });

  const theMessage = { channel: DM, ts: MESSAGE_TS };
  const anEdit = edit(earlier(), later());
  const aDeletion = deletion(earlier(), MESSAGE_TS);
  const withoutRichText = typed({ blocks: undefined });
  const inNoWorkspace = typed({}, {});

  /** The versions that say who wrote a changed message, which message it is and where it stands. */
  const writtenIn: { of: string; path: string; base: Delivery }[] = [
    { of: 'the earlier version of an edit', path: 'previous_message', base: anEdit },
    {
      of: 'the new version of an edit that carries no earlier one',
      path: 'message',
      base: edit(undefined, later()),
    },
    { of: 'the earlier version of a deletion', path: 'previous_message', base: aDeletion },
  ];

  const messageRows: Row<Delivery>[] = [
    // What marks an event as something else than a plain typed message.
    row('subtype', NO_ID, noId('file_share'), typed(), 'subtype', { subtype: UNREADABLE }),
    row('subtype', NO_KEY, ABSENT, typed(), 'allowed', { subtype: undefined }),
    row(
      'subtype',
      'a subtype that a typed message carries',
      [
        ['file_share', 'file_share'],
        ['thread_broadcast', 'thread_broadcast'],
      ],
      typed(),
      'allowed',
    ),
    row(
      'subtype',
      'text that only resembles such a subtype',
      [
        ['other case', 'FILE_SHARE'],
        ['a space behind it', 'file_share '],
        ['a line break behind it', 'thread_broadcast\n'],
        ['the mark of what cannot be read', UNREADABLE],
      ],
      typed(),
      'subtype',
    ),
    // An event whose subtype cannot be read is described as it stands, never as an edit.
    row(
      'subtype',
      `${NO_ID}, around the two versions of an edit`,
      noId('message_changed'),
      anEdit,
      'subtype',
      {
        subtype: UNREADABLE,
        ref: { channel: DM, ts: EVENT_TS },
        userId: undefined,
      },
    ),
    row('bot_id', NO_ID, noId(BOT), typed(), 'bot', { botId: UNREADABLE }),
    row('bot_id', NO_KEY, ABSENT, typed(), 'allowed', { botId: undefined }),
    row('bot_id', 'the id of a bot', [['a bot id', BOT]], typed(), 'bot', { botId: BOT }),
    row('bot_profile', NO_BOT, NO_PROFILE, typed(), 'bot', { botId: UNREADABLE }),
    row('bot_profile', NO_KEY, ABSENT, typed(), 'allowed', { botId: undefined }),
    row(
      'bot_profile',
      'a profile that names a bot',
      [['a profile', { id: BOT, app_id: APP }]],
      typed(),
      'bot',
      {
        botId: BOT,
      },
    ),
    row('app_id', NO_ID, noId(APP), typed(), 'bot', { botId: UNREADABLE }),
    row('app_id', NO_KEY, ABSENT, typed(), 'allowed', { botId: undefined }),
    row('app_id', 'the id of an app', [['an app id', APP]], typed(), 'bot', { botId: APP }),
    // The first of the three that is there says who wrote the message. One that cannot be read
    // is not passed over for the next.
    row('bot_id', `${NO_ID}, next to an app_id that names an app`, noId(BOT), typed({ app_id: APP }), 'bot', {
      botId: UNREADABLE,
    }),
    row(
      'bot_profile',
      `${NO_BOT}, next to an app_id that names an app`,
      NO_PROFILE,
      typed({ app_id: APP }),
      'bot',
      {
        botId: UNREADABLE,
      },
    ),
    row(
      'bot_profile',
      `${NO_BOT}, next to a bot_id that names a bot`,
      NO_PROFILE,
      typed({ bot_id: BOT }),
      'bot',
      {
        botId: BOT,
      },
    ),
    row('app_id', `${NO_ID}, next to a bot_id that names a bot`, noId(APP), typed({ bot_id: BOT }), 'bot', {
      botId: BOT,
    }),

    // Who wrote the message, and in which workspace.
    row('user', NO_ID, noId(OWNER), typed(), 'no_user', { userId: undefined }),
    row('user', NO_KEY, ABSENT, typed(), 'no_user', { userId: undefined }),
    row('user', 'the id of somebody else', [['another user', OTHER_USER]], typed(), 'not_owner'),
    row(
      'envelope.team_id',
      `${NO_ID}, around an event of the workspace of the owner`,
      noId(TEAM),
      typed(),
      'wrong_team',
      {
        teamId: '',
      },
    ),
    row('envelope.team_id', 'another workspace', [['another workspace', OTHER_TEAM]], typed(), 'wrong_team', {
      teamId: OTHER_TEAM,
    }),
    row(
      'envelope.team_id',
      `${NO_KEY}, around an event of the workspace of the owner`,
      ABSENT,
      typed(),
      'allowed',
      {
        teamId: TEAM,
      },
    ),
    row('team', `${NO_ID}, in an envelope that names no workspace`, noId(TEAM), inNoWorkspace, 'wrong_team', {
      teamId: '',
    }),
    row('team', `${NO_KEY}, in an envelope that names no workspace`, ABSENT, inNoWorkspace, 'wrong_team', {
      teamId: '',
    }),
    row(
      'team',
      `${NO_ID}, in an envelope that names the workspace of the owner`,
      noId(TEAM),
      typed(),
      'allowed',
      {
        teamId: TEAM,
      },
    ),

    // Which message it is, and where it stands.
    row('channel', NO_ID, noId(DM), typed(), 'dropped'),
    row('channel', NO_KEY, ABSENT, typed(), 'dropped'),
    row('ts', NO_ID, noId(MESSAGE_TS), typed(), 'dropped'),
    row('ts', NO_KEY, ABSENT, typed(), 'dropped'),
    row('thread_ts', NO_ID, noId(ROOT_TS), typed(), 'dropped'),
    row('thread_ts', NO_KEY, ABSENT, typed(), 'allowed', { threadTs: undefined }),
    row(
      'thread_ts',
      'the timestamp of the message itself',
      [['its own timestamp', MESSAGE_TS]],
      typed(),
      'allowed',
      {
        threadTs: undefined,
      },
    ),
    row(
      'thread_ts',
      'the timestamp of another message',
      [['the first message of a thread', ROOT_TS]],
      typed(),
      'allowed',
      {
        threadTs: ROOT_TS,
      },
    ),
    // A direct message needs no mention to be acted on, a channel message does: whatever is not
    // the text `im` gives the stricter of the two.
    row(
      'channel_type',
      'what is not the text im',
      [
        ...NO_TEXT,
        ['an empty string', ''],
        ['other case', 'IM'],
        ['a space behind it', 'im '],
        ['a list that holds it', ['im']],
      ],
      typed(),
      'allowed',
      { surface: 'channel' },
    ),
    row('channel_type', NO_KEY, ABSENT, typed(), 'allowed', { surface: 'channel' }),

    // What the message holds. Nothing here decides whose message it is: words that cannot be
    // read are no words, and files that cannot be read are no files. A mention that cannot be
    // read stays a mention, and what may hold one and cannot be read counts as one.
    row('text', 'what is no text, in a message without rich text', NO_TEXT, withoutRichText, 'allowed', {
      text: '',
      mentions: [UNREADABLE],
    }),
    row('text', NO_KEY, ABSENT, withoutRichText, 'allowed', { text: '', mentions: [] }),
    row(
      'text',
      'a text without words, in a message without rich text',
      [['an empty string', '']],
      withoutRichText,
      'allowed',
      { text: '', mentions: [] },
    ),
    row('text', 'what is no text, next to rich text', NO_TEXT, typed(), 'allowed', {
      text: 'run the tests',
      mentions: [],
    }),
    row(
      'text',
      'a mention token that holds no user id, in a message without rich text',
      [
        ['an empty token', '<@> status?'],
        ['a token in small letters', '<@u0000000005> status?'],
      ],
      withoutRichText,
      'allowed',
      { mentions: [UNREADABLE] },
    ),
    row('blocks', 'what no rich text can be read from', NO_RICH_TEXT, typed(), 'allowed', {
      text: 'run the tests',
      mentions: [],
    }),
    row(
      'blocks',
      'a mention that names nobody readable',
      [
        ['a mention without a user id', blocks(section({ type: 'user' }, plain(' status?')))],
        [
          'a mention whose user id is a number',
          blocks(section({ type: 'user', user_id: 7 }, plain(' status?'))),
        ],
      ],
      typed(),
      'allowed',
      { mentions: [UNREADABLE] },
    ),
    row(
      'blocks',
      'rich text that holds words next to what cannot be read as a block or an element',
      [
        [
          'an element that is null',
          blocks({ type: 'rich_text_section', elements: [null, plain('status?')] }),
        ],
        [
          'an element whose type is a number',
          blocks(section({ type: 7, user_id: BOT_USER }, plain('status?'))),
        ],
        [
          'a section whose elements are no list',
          blocks({ type: 'rich_text_section', elements: 'x' }, section(plain('status?'))),
        ],
        ['a block that is null', [null, ...blocks(section(plain('status?')))]],
        ['a block whose type is a number', [{ type: 7 }, ...blocks(section(plain('status?')))]],
      ],
      typed(),
      'allowed',
      { text: 'status?', mentions: [UNREADABLE] },
    ),
    // No value a field holds makes the normalisation throw: the adapter leaves an event it
    // threw on unacknowledged.
    row(
      'blocks',
      'a list that says it is nested deeper than fits into a string',
      [
        ['a billion levels', blocks(list(1e9, section(plain('run the tests'))))],
        ['the largest number', blocks(list(Number.MAX_VALUE, section(plain('run the tests'))))],
      ],
      typed(),
      'allowed',
      { mentions: [], hasFiles: false },
    ),
    row('files', 'what is no list with something in it', NO_FILES, typed(), 'allowed', { hasFiles: false }),

    // An edit and a deletion. `authorize` refuses both as a subtype, or as written by a bot when
    // the message that was changed was. The message, its thread and its author are read from the
    // earlier version, so that is the place that has to be readable.
    row(
      'previous_message',
      'the message as the owner wrote it, in an edit',
      [['a message', earlier()]],
      anEdit,
      'subtype',
      {
        ref: theMessage,
        threadTs: ROOT_TS,
        userId: OWNER,
        botId: undefined,
        subtype: 'message_changed',
        text: 'run the linter',
      },
    ),
    row(
      'previous_message',
      'the message as the owner wrote it, in a deletion',
      [['a message', earlier()]],
      aDeletion,
      'subtype',
      {
        ref: theMessage,
        threadTs: ROOT_TS,
        userId: OWNER,
        botId: undefined,
        subtype: 'message_deleted',
        text: '',
      },
    ),
    row('previous_message', 'what is no object, in an edit', noObject(earlier()), anEdit, 'dropped'),
    row('previous_message', 'what is no object, in a deletion', noObject(earlier()), aDeletion, 'dropped'),
    row(
      'previous_message',
      'an object that says nothing, in an edit',
      [['an empty object', {}]],
      anEdit,
      'subtype',
      {
        ref: theMessage,
        threadTs: undefined,
        userId: undefined,
      },
    ),
    row('previous_message', `${NO_KEY}, in an edit`, ABSENT, anEdit, 'subtype', {
      ref: theMessage,
      threadTs: ROOT_TS,
      userId: OWNER,
    }),
    row('previous_message', `${NO_KEY}, in a deletion`, ABSENT, aDeletion, 'subtype', {
      ref: theMessage,
      threadTs: undefined,
      userId: undefined,
    }),
    ...writtenIn.flatMap(({ of, path, base }) => [
      row(`${path}.ts`, `${NO_ID}, in ${of}`, noId(MESSAGE_TS), base, 'dropped'),
      row(`${path}.thread_ts`, `${NO_ID}, in ${of}`, noId(ROOT_TS), base, 'dropped'),
      row(`${path}.user`, `${NO_ID}, in ${of}`, noId(OWNER), base, 'subtype', { userId: undefined }),
      row(`${path}.bot_id`, `${NO_ID}, in ${of}`, noId(BOT), base, 'bot', { botId: UNREADABLE }),
      row(`${path}.bot_profile`, `${NO_BOT}, in ${of}`, NO_PROFILE, base, 'bot', { botId: UNREADABLE }),
      row(`${path}.app_id`, `${NO_ID}, in ${of}`, noId(APP), base, 'bot', { botId: UNREADABLE }),
    ]),
    // The new version says what the message holds now. One that cannot be read holds nothing.
    row(
      'message',
      'what is no object, next to the earlier version of an edit',
      noObject(later()),
      anEdit,
      'subtype',
      {
        ref: theMessage,
        userId: OWNER,
        text: '',
        mentions: [],
        hasFiles: false,
      },
    ),
    row(
      'message',
      'what is no object, in an edit that carries no earlier version',
      [...ABSENT, ...noObject(later())],
      edit(undefined, later()),
      'dropped',
    ),
    row(
      'message.ts',
      `${NO_ID}, next to an earlier version that names the message`,
      noId(MESSAGE_TS),
      anEdit,
      'subtype',
      {
        ref: theMessage,
      },
    ),
    row(
      'message.ts',
      `${NO_ID}, next to an earlier version that carries no timestamp`,
      noId(MESSAGE_TS),
      edit(earlier({ ts: undefined }), later()),
      'dropped',
    ),
    row(
      'message.text',
      'what is no text, in an edit without rich text',
      NO_TEXT,
      edit(earlier(), later({ blocks: undefined })),
      'subtype',
      { text: '', mentions: [UNREADABLE] },
    ),
    row('message.blocks', 'what no rich text can be read from', NO_RICH_TEXT, anEdit, 'subtype', {
      text: 'run the linter',
    }),
    row('message.files', 'what is no list with something in it', NO_FILES, anEdit, 'subtype', {
      hasFiles: false,
    }),
    row(
      'deleted_ts',
      `${NO_ID}, in a deletion that carries no earlier version`,
      noId(MESSAGE_TS),
      deletion(undefined, MESSAGE_TS),
      'dropped',
    ),
    row(
      'deleted_ts',
      `${NO_ID}, next to an earlier version that names the message`,
      noId(MESSAGE_TS),
      aDeletion,
      'subtype',
      {
        ref: theMessage,
      },
    ),
    row(
      'deleted_ts',
      'the timestamp of the message, in a deletion that carries no earlier version',
      [['a timestamp', MESSAGE_TS]],
      deletion(undefined, undefined),
      'subtype',
      { ref: theMessage, userId: undefined },
    ),
  ];

  describe('a message event', () => {
    it('allows the message of the owner that the rows start from', () => {
      assert.equal(verdictOn(normalised(typed())), 'allowed');
    });

    decide(messageRows, inDelivery, normalised);

    it('has a row for every place toInboundMessage reads', () => {
      const read = new Set<string>();
      for (const { event, envelope: around } of payloadsOf(messageRows, inDelivery)) {
        toInboundMessage(noting(event, read), noting(around, read, 'envelope'));
      }
      assert.deepEqual([...read].sort(), placesOf(messageRows));
    });
  });

  // --------------------------------------------------------------------------- a click

  const button = {
    action_id: 'approve',
    block_id: 'controls',
    value: 'ap-1',
    type: 'button',
    action_ts: CLICK_TS,
  };
  const container = {
    type: 'message',
    message_ts: CARD_TS,
    channel_id: DM,
    is_ephemeral: false,
    thread_ts: ROOT_TS,
  };
  const card = { type: 'message', user: BOT_USER, ts: CARD_TS, bot_id: BOT, thread_ts: ROOT_TS };
  const clicker = { id: OWNER, username: 'owner', team_id: TEAM };
  const workspace = { id: TEAM, domain: 'fake-workspace' };

  /** A click of the owner on a button of a card in a thread, with `parts` put over it. */
  const clicked = (parts: Element = {}): SlackPayload => ({
    type: 'block_actions',
    user: clicker,
    api_app_id: APP,
    container,
    team: workspace,
    channel: { id: DM, name: 'directmessage' },
    message: card,
    actions: [button],
    ...parts,
  });

  /** The action of a click is the first entry of its list. */
  const inClick = (place: string): Path =>
    place
      .split('.')
      .flatMap((key, index) => (key === 'actions' && index === 0 && place !== 'actions' ? [key, 0] : [key]));

  const theCard = { channel: DM, ts: CARD_TS };
  const withoutContainer = clicked({ container: undefined });
  const withoutTeam = clicked({ team: undefined });
  /** A click whose container names the message and no thread: the card stands at top level. */
  const atTopLevel = clicked({ container: { ...container, thread_ts: undefined } });

  const clickRows: Row<SlackPayload>[] = [
    // Who clicked.
    row(
      'user',
      'what is no object',
      [...noObject(clicker), ['the id of the owner', OWNER]],
      clicked(),
      'no_user',
      {
        userId: undefined,
      },
    ),
    row('user', NO_KEY, ABSENT, clicked(), 'no_user', { userId: undefined }),
    row('user.id', NO_ID, noId(OWNER), clicked(), 'no_user', { userId: undefined }),
    row('user.id', NO_KEY, ABSENT, clicked(), 'no_user', { userId: undefined }),
    row('user.id', 'the id of somebody else', [['another user', OTHER_USER]], clicked(), 'not_owner'),

    // In which workspace. A team that is there names it, or nobody does: also `null`, which Bolt
    // documents for an app that is installed for a whole organisation and this app is not. Only
    // a click that holds no team at all leaves the workspace to the team of the user.
    row('team.id', NO_ID, noId(TEAM), clicked(), 'wrong_team', { teamId: '' }),
    row('team.id', NO_KEY, ABSENT, clicked(), 'wrong_team', { teamId: '' }),
    row('team.id', 'another workspace', [['another workspace', OTHER_TEAM]], clicked(), 'wrong_team', {
      teamId: OTHER_TEAM,
    }),
    row(
      'team',
      'what is no object, next to a user of the workspace of the owner',
      [...noObject(workspace), ['the id of the workspace', TEAM]],
      clicked(),
      'wrong_team',
      { teamId: '' },
    ),
    row(
      'team',
      `${NO_KEY}, which leaves the workspace to the team of the user`,
      ABSENT,
      clicked(),
      'allowed',
      {
        teamId: TEAM,
      },
    ),
    row('user.team_id', `${NO_ID}, in a click without a team`, noId(TEAM), withoutTeam, 'wrong_team', {
      teamId: '',
    }),
    row('user.team_id', `${NO_KEY}, in a click without a team`, ABSENT, withoutTeam, 'wrong_team', {
      teamId: '',
    }),
    row(
      'user.team_id',
      'another workspace, in a click without a team',
      [['another workspace', OTHER_TEAM]],
      withoutTeam,
      'wrong_team',
      { teamId: OTHER_TEAM },
    ),
    row(
      'user.team_id',
      `${NO_ID}, in a click whose team names the workspace of the owner`,
      noId(TEAM),
      clicked(),
      'allowed',
      {
        teamId: TEAM,
      },
    ),

    // Delivered to which app.
    row('api_app_id', NO_ID, noId(APP), clicked(), 'wrong_app', { appId: '' }),
    row('api_app_id', NO_KEY, ABSENT, clicked(), 'wrong_app', { appId: '' }),
    row('api_app_id', 'the id of another app', [['another app', OTHER_APP]], clicked(), 'wrong_app'),

    // On which message, in which thread. The container says so. What it does not hold is read
    // from `channel` and `message`, which say it all in a click without a container.
    row('container', 'what is no object', noObject(container), clicked(), 'dropped'),
    row(
      'container',
      `${NO_KEY}, which leaves the message to channel and message`,
      ABSENT,
      clicked(),
      'allowed',
      {
        on: theCard,
        threadTs: ROOT_TS,
      },
    ),
    row(
      'container',
      'an object that names nothing, which leaves the message to channel and message as well',
      [['an empty object', {}]],
      clicked(),
      'allowed',
      { on: theCard, threadTs: ROOT_TS },
    ),
    row('container.channel_id', NO_ID, noId(DM), clicked(), 'dropped'),
    row('container.message_ts', NO_ID, noId(CARD_TS), clicked(), 'dropped'),
    row('container.thread_ts', NO_ID, noId(ROOT_TS), clicked(), 'dropped'),
    // The first message of a thread names itself as its thread, and the click says so as well.
    row(
      'container.thread_ts',
      'the timestamp of the clicked message itself',
      [['its own timestamp', CARD_TS]],
      clicked(),
      'allowed',
      { on: theCard, threadTs: CARD_TS },
    ),
    row(
      'container.thread_ts',
      `${NO_KEY}, on a message that names no thread either`,
      ABSENT,
      clicked({ message: { ...card, thread_ts: undefined } }),
      'allowed',
      { on: theCard, threadTs: undefined },
    ),
    row(
      'channel',
      'what is no object, in a click without a container',
      [...noObject({ id: DM }), ['the id of the conversation', DM]],
      withoutContainer,
      'dropped',
    ),
    row(
      'channel',
      'what is no object, in a click whose container names the conversation',
      noObject({ id: DM }),
      clicked(),
      'allowed',
      {
        on: theCard,
      },
    ),
    row('channel.id', `${NO_ID}, in a click without a container`, noId(DM), withoutContainer, 'dropped'),
    row(
      'message',
      'what is no object, in a click without a container',
      noObject(card),
      withoutContainer,
      'dropped',
    ),
    row(
      'message',
      'what is no object, in a click whose container names no thread',
      noObject(card),
      atTopLevel,
      'dropped',
    ),
    row(
      'message',
      'what is no object, in a click whose container names the message and its thread',
      noObject(card),
      clicked(),
      'allowed',
      { on: theCard, threadTs: ROOT_TS },
    ),
    row('message.ts', `${NO_ID}, in a click without a container`, noId(CARD_TS), withoutContainer, 'dropped'),
    row(
      'message.thread_ts',
      `${NO_ID}, in a click whose container names no thread`,
      noId(ROOT_TS),
      atTopLevel,
      'dropped',
    ),

    // What was clicked. A click carries one action, and it is the first entry of the list.
    row(
      'actions',
      'what is no list',
      [
        ...NULL,
        ['an empty string', ''],
        ['text', 'approve'],
        ['zero', 0],
        ['a number', 7],
        ['false', false],
        ['true', true],
        ['the button in place of the list', button],
        ['an object with numbered keys', { 0: button, length: 1 }],
      ],
      clicked(),
      'dropped',
    ),
    row(
      'actions',
      'a list whose first entry is no object',
      [
        ['an empty list', []],
        ['null in front of a button', [null, button]],
        ['text in front of a button', ['approve', button]],
        ['a number in front of a button', [7, button]],
        ['a list in front of a button', [[button], button]],
      ],
      clicked(),
      'dropped',
    ),
    row('actions.action_id', NO_ID, noId('approve'), clicked(), 'dropped'),
    row('actions.action_id', NO_KEY, ABSENT, clicked(), 'dropped'),
    // An empty value names no approval and no session.
    row('actions.value', 'what is no text', NO_TEXT, clicked(), 'allowed', { value: '' }),
    row('actions.value', NO_KEY, ABSENT, clicked(), 'allowed', { value: '' }),
    // A click without a time cannot be told from the next one on the same button.
    row('actions.action_ts', NO_ID, noId(CLICK_TS), clicked(), 'allowed', { actionTs: undefined }),
    row('actions.action_ts', NO_KEY, ABSENT, clicked(), 'allowed', { actionTs: undefined }),
  ];

  describe('a click', () => {
    it('allows the click of the owner that the rows start from', () => {
      const action = toInboundAction(clicked());
      assert.equal(verdictOn(action), 'allowed');
      assert.deepEqual(action, {
        kind: 'action',
        teamId: TEAM,
        userId: OWNER,
        appId: APP,
        on: theCard,
        threadTs: ROOT_TS,
        actionId: 'approve',
        value: 'ap-1',
        actionTs: CLICK_TS,
      });
    });

    decide(clickRows, inClick, toInboundAction);

    it('has a row for every place toInboundAction reads', () => {
      const read = new Set<string>();
      for (const body of payloadsOf(clickRows, inClick)) toInboundAction(noting(body, read));
      assert.deepEqual([...read].sort(), placesOf(clickRows));
    });
  });

  // --------------------------------------------------------------------------- every place at once

  // The tables name the places that are read. This part asks the same of every key of a payload,
  // and of every key it could hold, so that nothing depends on a place having been thought of.

  /** Every key that stands anywhere inside a value. */
  function keysIn(value: unknown): string[] {
    if (Array.isArray(value)) return value.flatMap(keysIn);
    if (typeof value !== 'object' || value === null) return [];
    return Object.entries(value).flatMap(([key, held]) => [key, ...keysIn(held)]);
  }

  /**
   * The path of every place inside `value`: each entry of a list and, for each object, each key
   * it holds and each key of `keys` it does not hold.
   */
  function placesIn(value: unknown, keys: readonly string[], path: Path = []): Path[] {
    if (Array.isArray(value)) {
      return value.flatMap((entry, index) => [[...path, index], ...placesIn(entry, keys, [...path, index])]);
    }
    if (typeof value !== 'object' || value === null) return [];
    const held = Object.entries(value);
    const own = [...new Set([...held.map(([key]) => key), ...keys])].map((key): Path => [...path, key]);
    return [...own, ...held.flatMap(([key, inner]) => placesIn(inner, keys, [...path, key]))];
  }

  /**
   * What the bridge acts on: an event that authorization allows, and an edit or a deletion of a
   * message that authorization would allow as a new one, which takes a waiting message back.
   */
  function isActedOn(inbound: Inbound | undefined): boolean {
    if (inbound === undefined) return false;
    if (authorize(inbound, owner).ok) return true;
    if (inbound.kind !== 'message') return false;
    if (inbound.subtype !== 'message_changed' && inbound.subtype !== 'message_deleted') return false;
    const { subtype: _subtype, ...asWritten } = inbound;
    return authorize(asWritten, owner).ok;
  }

  /** The message and the thread an event names, and for a click the button. */
  function namedBy(inbound: Inbound | undefined): Shape {
    if (inbound === undefined) return {};
    return inbound.kind === 'message'
      ? { ref: inbound.ref, threadTs: inbound.threadTs }
      : { on: inbound.on, threadTs: inbound.threadTs, actionId: inbound.actionId };
  }

  /**
   * Whether `changed` asks no less of the owner than `reference`: a direct message is acted on
   * without a mention, and the value of a button names an approval or a session.
   */
  function isNoEasier(reference: Inbound | undefined, changed: Inbound | undefined): boolean {
    if (reference?.kind === 'message' && changed?.kind === 'message') {
      return changed.surface === reference.surface || changed.surface === 'channel';
    }
    if (reference?.kind === 'action' && changed?.kind === 'action') {
      return changed.value === reference.value || changed.value === '';
    }
    return false;
  }

  const EMPTY_STRING: Held = ['an empty string', ''];
  const TEXT: Held = ['text', 'x'];

  /**
   * The values that cannot be read in the place of `was`. Text is among them only where no text
   * belongs: in the place of an id it would be another id. An object without keys is not among
   * them where an object belongs, and an empty list is not where a list does: what those lack is
   * absent, not unreadable.
   */
  function unreadableFor(was: unknown): Held[] {
    if (was === undefined || typeof was === 'string') return [...NO_TEXT, EMPTY_STRING];
    const ofTheSameKind = (value: unknown): boolean =>
      typeof was === 'object' &&
      typeof value === 'object' &&
      value !== null &&
      Array.isArray(was) === Array.isArray(value);
    return [...NO_TEXT.filter(([, value]) => !ofTheSameKind(value)), EMPTY_STRING, TEXT];
  }

  /**
   * Puts each value that cannot be read into each place of each payload, one at a time, and lists
   * the substitutions after which the event is acted on although the payload it was made from is
   * not, or is acted on and names another message or thread, or is easier to act on.
   */
  function holesIn<Payload>(
    payloads: Readonly<Record<string, Payload>>,
    placesOfPayload: (payload: Payload, keys: readonly string[]) => Path[],
    normalise: (payload: Payload) => Inbound | undefined,
  ): { tried: number; holes: string[] } {
    const keys = [...new Set(Object.values(payloads).flatMap(keysIn))];
    const holes: string[] = [];
    let tried = 0;
    for (const [name, payload] of Object.entries(payloads)) {
      const reference = normalise(payload);
      for (const path of placesOfPayload(payload, keys)) {
        const was = heldAt(payload, path);
        for (const [what, value] of unreadableFor(was)) {
          if (isDeepStrictEqual(was, value)) continue;
          tried += 1;
          const changed = normalise(putAt(payload, path, value));
          if (!isActedOn(changed)) continue;
          const same =
            isActedOn(reference) &&
            isDeepStrictEqual(namedBy(changed), namedBy(reference)) &&
            isNoEasier(reference, changed);
          if (!same) holes.push(`${name}: ${path.join('.')} holds ${what}`);
        }
      }
    }
    return { tried, holes };
  }

  describe('every place at once', () => {
    const aBot = { user: BOT_USER, bot_id: BOT, app_id: APP, bot_profile: { id: BOT, app_id: APP } };
    /** Another message, in another thread, than the one a payload names first. */
    const ELSEWHERE_TS = '1700001000.000300';
    const ELSEWHERE_ROOT_TS = '1700001000.000010';

    it('never lets an unreadable value in a message event get a refused event acted on, or change the message and thread of one that is acted on', () => {
      const { tried, holes } = holesIn<Delivery>(
        {
          'a typed message': typed(),
          'a typed reply': typed({ thread_ts: ROOT_TS }),
          'a typed message in a channel': typed({ channel: CHANNEL, channel_type: 'channel' }),
          'a file share': typed({ subtype: 'file_share', files: [{ id: 'F0000000012' }] }),
          'a bot post': typed(aBot),
          'a post through the API with the token of the owner': typed({ ...aBot, user: OWNER }),
          'a post that names only a bot': typed({ bot_id: BOT }),
          'a post that names only a bot profile': typed({ bot_profile: { id: BOT } }),
          'a post that names only an app': typed({ app_id: OTHER_APP }),
          'a join notice of the owner': typed({ subtype: 'channel_join' }),
          'a message of somebody else': typed({ user: OTHER_USER }),
          'a message in another workspace': typed({}, { ...envelope, team_id: OTHER_TEAM }),
          'a message of another workspace, in an envelope that names none': typed({ team: OTHER_TEAM }, {}),
          'an edit of a typed reply': anEdit,
          'an edit of a bot post': edit(earlier(aBot), later(aBot)),
          'an edit that carries no earlier version': edit(undefined, later()),
          'a deletion of a typed reply': aDeletion,
          'a deletion of a bot post': deletion(earlier(aBot), MESSAGE_TS),
          'a deletion that carries no earlier version': deletion(undefined, MESSAGE_TS),
          // Payloads whose two places disagree. The first place decides, also when it cannot be read.
          'an edit of a bot post whose new version names the owner': edit(earlier(aBot), later()),
          'an edit whose versions name two messages in two threads': edit(
            earlier({ ts: ELSEWHERE_TS, thread_ts: ELSEWHERE_ROOT_TS }),
            later(),
          ),
          'a deletion whose earlier version names another message than its deleted_ts': deletion(
            earlier({ ts: ELSEWHERE_TS }),
            MESSAGE_TS,
          ),
        },
        // The adapter hands over two objects: the event and the envelope themselves are not replaced.
        ({ event, envelope: around }, keys) => [
          ...placesIn(event, keys, ['event']),
          ...placesIn(around, keys, ['envelope']),
        ],
        normalised,
      );

      assert.deepEqual(holes, []);
      assert.ok(tried > 20_000, `only ${tried} substitutions were tried`);
    });

    it('never lets an unreadable value in a click get a refused click acted on, or change the message, thread and button of one that is acted on', () => {
      const { tried, holes } = holesIn<SlackPayload>(
        {
          'a click on a card in a thread': clicked(),
          'a click on a card at top level': clicked({
            container: { ...container, thread_ts: undefined },
            message: { ...card, thread_ts: undefined },
          }),
          'a click without a container': withoutContainer,
          'a click without a team': withoutTeam,
          'a click of somebody else': clicked({ user: { ...clicker, id: OTHER_USER } }),
          'a click delivered to another app': clicked({ api_app_id: OTHER_APP }),
          'a click in another workspace': clicked({ team: { ...workspace, id: OTHER_TEAM } }),
          // A payload whose two places disagree. The container decides, also when it cannot be read.
          'a click whose container names another message than channel and message do': clicked({
            channel: { id: CHANNEL },
            message: { ...card, ts: ELSEWHERE_TS, thread_ts: ELSEWHERE_ROOT_TS },
          }),
        },
        (body, keys) => placesIn(body, keys),
        toInboundAction,
      );

      assert.deepEqual(holes, []);
      assert.ok(tried > 5_000, `only ${tried} substitutions were tried`);
    });

    it('never lets an unreadable value make this bot act on a message that names somebody else first', () => {
      // The router lets a bot act on a channel message only when its first mention names that
      // bot, and in a thread of the bot also when nobody is named. Each of these messages names
      // somebody else first, so this bot leaves it alone, and it must go on doing so whatever
      // becomes unreadable: a mention that is lost would hand the message to this bot.
      const ctx: RouterContext = {
        selfUserId: BOT_USER,
        ownsThread: () => true,
        boundProject: () => 'scratch',
        aliases: ['scratch'],
      };
      const isHandled = (delivery: Delivery): boolean => {
        const inbound = normalised(delivery);
        if (inbound === undefined || !authorize(inbound, owner).ok) return false;
        return route(inbound, ctx).kind !== 'ignore';
      };
      const other = { type: 'user', user_id: OTHER_USER };
      const self = { type: 'user', user_id: BOT_USER };
      const toBoth = `<@${OTHER_USER}> and <@${BOT_USER}> status?`;
      const toOther = `<@${OTHER_USER}> what do you think?`;
      const asked = [other, plain(' what do you think?')];
      const inChannel = { channel: CHANNEL, channel_type: 'channel' };
      const inThread = { thread_ts: ROOT_TS };
      const addressed: Readonly<Record<string, Delivery>> = {
        'a channel message that names another user and then this bot': typed({
          ...inChannel,
          text: toBoth,
          blocks: blocks(section(other, plain(' and '), self, plain(' status?'))),
        }),
        'a channel message that names them in two sections': typed({
          ...inChannel,
          text: toBoth,
          blocks: blocks(section(other, plain(' and ')), section(self, plain(' status?'))),
        }),
        'a channel message that names the other user in a list': typed({
          ...inChannel,
          text: toBoth,
          blocks: blocks(list(0, section(other, plain(' and '))), section(self, plain(' status?'))),
        }),
        'a channel message that names them in two blocks': typed({
          ...inChannel,
          text: toBoth,
          blocks: [...blocks(section(other, plain(' and '))), ...blocks(section(self, plain(' status?')))],
        }),
        'a channel message that holds every kind of rich text behind the name of another user': typed({
          ...inChannel,
          text: toBoth,
          blocks: blocks(
            section(
              other,
              plain(' and '),
              self,
              code(' status '),
              { type: 'link', url: 'https://example.com/a', text: 'the docs' },
              { type: 'emoji', name: 'rocket', unicode: '1f680' },
              { type: 'channel', channel_id: CHANNEL },
              { type: 'usergroup', usergroup_id: 'S0000000011' },
              { type: 'broadcast', range: 'here' },
              { type: 'date', timestamp: 1_700_001_000, fallback: 'then' },
              { type: 'color', value: '#ffffff' },
            ),
            list(1, section(plain('first\nsecond'))),
            quote(plain('quoted')),
            pre(plain('const a = 1;')),
          ),
        }),
        'a channel message without rich text': typed({ ...inChannel, text: toBoth, blocks: undefined }),
        'a reply in a thread of the bot that names another user': typed({
          ...inThread,
          text: toOther,
          blocks: blocks(section(...asked)),
        }),
        'a reply in a thread of the bot that names another user in a list': typed({
          ...inThread,
          text: toOther,
          blocks: blocks(section(plain('one thing')), list(0, section(...asked))),
        }),
        'a reply in a thread of the bot without rich text': typed({
          ...inThread,
          text: toOther,
          blocks: undefined,
        }),
      };
      const keys = [...new Set(Object.values(addressed).flatMap(keysIn))];
      const handled: string[] = [];
      let tried = 0;

      for (const [name, delivery] of Object.entries(addressed)) {
        assert.equal(isHandled(delivery), false, `${name} is handled as it stands`);
        const places = [
          ...placesIn(delivery.event, keys, ['event']),
          ...placesIn(delivery.envelope, keys, ['envelope']),
        ];
        for (const path of places) {
          const was = heldAt(delivery, path);
          for (const [what, value] of unreadableFor(was)) {
            // An empty text is no unreadable one: it is a text without words, as a file share has.
            const isEmptyText = value === '' && path.at(-1) === 'text';
            if (isEmptyText || isDeepStrictEqual(was, value)) continue;
            tried += 1;
            if (isHandled(putAt(delivery, path, value))) {
              handled.push(`${name}: ${path.join('.')} holds ${what}`);
            }
          }
        }
      }

      assert.deepEqual(handled, []);
      assert.ok(tried > 5_000, `only ${tried} substitutions were tried`);
    });
  });
});

describe('events that cannot be converted', () => {
  it('gives no event, and does not throw, for a message too large to decode', { timeout: 60_000 }, () => {
    const event = {
      type: 'message',
      channel: 'D0000000006',
      channel_type: 'im',
      user: 'U0000000001',
      ts: '1700000000.000100',
      text: 'x',
      blocks: [
        {
          type: 'rich_text',
          elements: [
            {
              type: 'rich_text_list',
              style: 'bullet',
              indent: 20,
              // Each of these line breaks is followed by the indentation of the list: together
              // they are longer than a string can be.
              elements: [
                { type: 'rich_text_section', elements: [{ type: 'text', text: '\n'.repeat(13_000_000) }] },
              ],
            },
          ],
        },
      ],
    };
    assert.equal(toInboundMessage(event, { team_id: 'T0000000001' }), undefined);
  });

  it('gives no event, and does not throw, for a payload whose fields throw when they are read', () => {
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error('unreadable');
        },
      },
    );
    assert.equal(toInboundMessage(hostile, {}), undefined);
    assert.equal(toInboundAction(hostile), undefined);
  });
});
