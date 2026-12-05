import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { SlackPayload } from '../../src/adapters/slack-text.ts';
import { decodeText, mentionsOf, toInboundAction, toInboundMessage } from '../../src/adapters/slack-text.ts';

// Payloads follow Slack's documented shapes with synthetic ids. They were not recorded.

const OWNER = 'U0000000001';
const CHANNEL = 'C0000000002';
const TEAM = 'T0000000003';
const APP = 'A0000000004';
const BOT_USER = 'U0000000005';
const BOT = 'B0000000006';
const DM = 'D0000000007';
const OTHER_USER = 'U0000000008';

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
    assert.deepEqual(mentionsOf(dm('x', rich)), [BOT_USER]);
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
    });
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
