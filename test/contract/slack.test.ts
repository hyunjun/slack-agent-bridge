import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { TestContext } from 'node:test';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

import { buildChildEnv } from '../../src/adapters/env.ts';
import type { ConnectionState, SlackAdapter, SlackAdapterOptions } from '../../src/adapters/slack.ts';
import { createSlackAdapter, SLACK_ERROR_CODES } from '../../src/adapters/slack.ts';
import { FILE_NAME_LIMIT, fileProblem, outgoingProblem } from '../../src/core/cards.ts';
import { ACTIONS, projectChoiceCard } from '../../src/core/render.ts';
import type { Button, Card, Inbound, Outgoing } from '../../src/core/types.ts';
import { CARD_LIMITS, MARKDOWN_LIMIT } from '../../src/core/types.ts';
import type { ChatErrorCode, Logger } from '../../src/ports.ts';
import { ChatError } from '../../src/ports.ts';
import type { FakeResponse } from '../fakes/fake-slack.ts';
import {
  APP_TOKEN,
  answers,
  BOT_TOKEN,
  blockActions,
  blockedConnections,
  botMessage,
  eventCallback,
  FakeSlack,
  fileShare,
  IDS,
  installLoopbackGuard,
  legacyBotMessage,
  messageChanged,
  messageDeleted,
  threadReply,
  userMessage,
} from '../fakes/fake-slack.ts';

// The real Bolt, Socket Mode client and Web API client against a fake Slack on 127.0.0.1.
// Nothing here may reach the real service: every connection that is not loopback is refused and
// counted, and the count is asserted to be zero when the file is done.
installLoopbackGuard();
after(() => {
  assert.deepEqual(blockedConnections, [], 'a client tried to leave the machine');
  // An adapter that was not stopped completely keeps trying to reconnect, and this process would
  // never end. Fail instead of hanging. The timer itself does not keep the process alive.
  setTimeout(() => {
    console.error('the test process could not exit; still active:', process.getActiveResourcesInfo());
    process.exit(1);
  }, 5000).unref();
});

/** Hard limit of one test. Nothing here waits longer than a reconnect, which takes about five seconds. */
const LIMIT = { timeout: 20_000 };
const THREAD = { channel: IDS.dm, threadTs: '1700000000.000001' };

// ----------------------------------------------------------------------------- helpers

type LogLine = { level: 'info' | 'warn' | 'error'; message: string; fields?: Record<string, unknown> };

/** A logger that keeps its lines and lets a test wait for one. */
function logBook(): { lines: LogLine[]; logger: Logger; next(pattern: RegExp): Promise<LogLine> } {
  const lines: LogLine[] = [];
  const waiters = new Set<() => void>();
  const write =
    (level: LogLine['level']) =>
    (message: string, fields?: Record<string, unknown>): void => {
      lines.push(fields === undefined ? { level, message } : { level, message, fields });
      for (const waiter of [...waiters]) waiter();
    };
  return {
    lines,
    logger: { info: write('info'), warn: write('warn'), error: write('error') },
    next(pattern) {
      return new Promise((resolve) => {
        const check = (): void => {
          const line = lines.find((candidate) => pattern.test(candidate.message));
          if (line === undefined) return;
          waiters.delete(check);
          resolve(line);
        };
        waiters.add(check);
        check();
      });
    },
  };
}

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

type Harness = {
  fake: FakeSlack;
  adapter: SlackAdapter;
  inbound: Inbound[];
  states: ConnectionState[];
  log: ReturnType<typeof logBook>;
};

/**
 * A fake Slack and an adapter pointed at it. Teardown stops both and checks that the socket really
 * closed and that no token reached the log.
 */
async function setup(t: TestContext, overrides: Partial<SlackAdapterOptions> = {}): Promise<Harness> {
  const fake = await new FakeSlack().start();
  const log = logBook();
  const inbound: Inbound[] = [];
  const states: ConnectionState[] = [];
  const adapter = createSlackAdapter({
    botToken: BOT_TOKEN,
    appToken: APP_TOKEN,
    slackApiUrl: fake.apiUrl,
    logger: log.logger,
    onInbound: async (event) => {
      inbound.push(event);
    },
    onConnection: (state) => {
      states.push(state);
    },
    ...overrides,
  });
  t.after(async () => {
    await adapter.stop();
    const closed = await fake.waitForNoConnections();
    await fake.stop();
    assert.equal(closed, true, 'a socket was still open after stop()');
    const logged = JSON.stringify(log.lines);
    assert.equal(logged.includes(BOT_TOKEN) || logged.includes(APP_TOKEN), false, 'a token was logged');
  });
  return { fake, adapter, inbound, states, log };
}

/** The ChatError a call failed with. */
async function chatFailure(call: Promise<unknown>): Promise<ChatError> {
  const error = await call.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  assert.ok(error instanceof ChatError, `expected a ChatError, got ${String(error)}`);
  return error;
}

const markdown = (text: string) => ({ kind: 'markdown', text }) as const;
const card = (value: Card) => ({ kind: 'card', card: value }) as const;

/** A section as the adapter sends the header and every line of a card. */
const section = (text: string) => ({ type: 'section', text: { type: 'mrkdwn', text, verbatim: true } });

type WireText = { type: string; text: string };
type WireButton = {
  action_id: string;
  value: string;
  text: WireText;
  confirm?: { title: WireText; text: WireText; confirm: WireText; deny: WireText };
};
/** A block as the fake received it, typed as far as these tests read it. */
type WireBlock =
  | { type: 'section'; text: WireText }
  | { type: 'rich_text'; elements: { type: string; elements: WireText[] }[] }
  | { type: 'actions'; elements: WireButton[] };

/** The blocks of the first call of `method`. */
function blocksOf(fake: FakeSlack, method: string): WireBlock[] {
  return (fake.calls(method)[0]?.decoded.blocks ?? []) as WireBlock[];
}

function sectionTexts(blocks: WireBlock[]): string[] {
  return blocks.flatMap((block) => (block.type === 'section' ? [block.text.text] : []));
}

/** The text of every preformatted run, in order. */
function codeTexts(blocks: WireBlock[]): string[] {
  return blocks.flatMap((block) =>
    block.type === 'rich_text'
      ? block.elements.flatMap((element) => element.elements.map((run) => run.text))
      : [],
  );
}

function buttonsOf(blocks: WireBlock[]): WireButton[] {
  return blocks.flatMap((block) => (block.type === 'actions' ? block.elements : []));
}

/**
 * The largest sizes Slack documents for what a card becomes: blocks in one message, characters of
 * a section's text, elements of an actions block, and characters of the parts of a button and of
 * its confirmation dialog. The numbers are the ones in the reference comments of the pinned
 * `@slack/types`, except the 50 blocks of a message, which are remembered from Slack's Block Kit
 * guide. Whether the real service counts the same way was not measured.
 */
const DOCUMENTED = {
  blocks: 50,
  sectionText: 3000,
  actionsElements: 25,
  buttonText: 75,
  actionId: 255,
  buttonValue: 2000,
  confirmTitle: 100,
  confirmText: 300,
  confirmButton: 30,
} as const;

// ----------------------------------------------------------------------------- connecting

describe('Slack adapter: connecting', () => {
  it('connects and reports the bot user, team and app ids', LIMIT, async (t) => {
    const { fake, adapter, states } = await setup(t);

    const identity = await adapter.start();

    assert.deepEqual(identity, { botUserId: IDS.botUser, teamId: IDS.team, appId: IDS.app });
    assert.equal(fake.openConnections().length, 1);
    assert.deepEqual(
      fake.calls('apps.connections.open').map((request) => request.tokenKind),
      ['app'],
    );
    assert.deepEqual(states, ['connected']);
  });

  it('rejects start() when Slack refuses the bot token', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    fake.handle('auth.test', () => answers.error('invalid_auth'));

    await assert.rejects(adapter.start(), /invalid_auth/);

    assert.equal(fake.connections.length, 0);
  });

  it('cannot leave the machine: the loopback guard of this file refuses other hosts', LIMIT, async () => {
    const adapter = createSlackAdapter({
      botToken: BOT_TOKEN,
      appToken: APP_TOKEN,
      // TEST-NET-1, reserved for documentation: even without the guard nothing real is there.
      slackApiUrl: 'https://192.0.2.1/api/',
      logger: logBook().logger,
      onInbound: async () => {},
    });

    const error = await chatFailure(adapter.chat.post(THREAD, markdown('must not leave')));

    assert.equal(error.code, 'unavailable');
    assert.deepEqual(blockedConnections.splice(0), [{ host: '192.0.2.1', port: 443 }]);
  });

  it('refuses an API URL that would carry the tokens unencrypted to another host', LIMIT, () => {
    const options = {
      botToken: BOT_TOKEN,
      appToken: APP_TOKEN,
      logger: logBook().logger,
      onInbound: async () => {},
    };
    assert.throws(
      () => createSlackAdapter({ ...options, slackApiUrl: 'http://slack.example.com/api/' }),
      /https/,
    );
    assert.throws(() => createSlackAdapter({ ...options, slackApiUrl: 'not a url' }), /not a URL/);
  });

  it('refuses a request timeout that would let a request wait for ever', LIMIT, () => {
    const options = {
      botToken: BOT_TOKEN,
      appToken: APP_TOKEN,
      slackApiUrl: 'http://127.0.0.1:9/api/',
      logger: logBook().logger,
      onInbound: async () => {},
    };
    for (const requestTimeoutMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => createSlackAdapter({ ...options, requestTimeoutMs }), /requestTimeoutMs/);
    }
  });

  it('rejects start() and closes the socket when Slack does not say who the bot is', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    fake.handle('auth.test', () => ({ json: { ok: true, team_id: IDS.team, bot_id: IDS.bot } }));

    await assert.rejects(adapter.start(), /did not report the bot user/);

    assert.equal(await fake.waitForNoConnections(), true, 'the socket stayed open');
  });
});

// ----------------------------------------------------------------------------- inbound

describe('Slack adapter: inbound', () => {
  it('hands over a direct message normalised and acknowledges it only afterwards', LIMIT, async (t) => {
    const entered = deferred();
    const release = deferred();
    const received: Inbound[] = [];
    const { fake, adapter } = await setup(t, {
      onInbound: async (event) => {
        received.push(event);
        entered.resolve();
        await release.promise;
      },
    });
    await adapter.start();
    const event = userMessage('is a < b && c true?');

    const envelopeId = fake.sendEnvelope('events_api', eventCallback(event));
    await entered.promise;
    await fake.barrier();
    const acksWhilePending = fake.acks(envelopeId).length;
    const releasedAt = fake.now();
    release.resolve();
    const ack = await fake.waitForAck(envelopeId);

    assert.equal(acksWhilePending, 0, 'acknowledged while onInbound was still pending');
    assert.ok(ack !== undefined, 'never acknowledged');
    assert.ok(ack.t >= releasedAt);
    assert.deepEqual(received, [
      {
        kind: 'message',
        ref: { channel: IDS.dm, ts: event.ts },
        surface: 'dm',
        teamId: IDS.team,
        userId: IDS.owner,
        text: 'is a < b && c true?',
        mentions: [],
        hasFiles: false,
      },
    ]);
  });

  it('does not acknowledge a message when onInbound rejects', LIMIT, async (t) => {
    const { fake, adapter, log } = await setup(t, {
      onInbound: async () => {
        throw new Error('state file is not writable');
      },
    });
    await adapter.start();

    const envelopeId = fake.sendEnvelope('events_api', eventCallback(userMessage('remember me')));
    const line = await log.next(/event not acknowledged/);
    await fake.barrier();

    assert.equal(fake.acks(envelopeId).length, 0);
    assert.equal(line.level, 'error');
    assert.match(String(line.fields?.error), /state file is not writable/);
  });

  it('does not acknowledge a message whose socket dropped before the core took it', LIMIT, async (t) => {
    const entered = deferred();
    const release = deferred();
    const offline = deferred();
    const { fake, adapter, log } = await setup(t, {
      onInbound: async () => {
        entered.resolve();
        await release.promise;
      },
      onConnection: (state) => {
        if (state === 'disconnected') offline.resolve();
      },
    });
    await adapter.start();

    const envelopeId = fake.sendEnvelope('events_api', eventCallback(userMessage('do not lose me')));
    await entered.promise;
    fake.terminateConnection();
    await offline.promise;
    release.resolve();
    const line = await log.next(/event not acknowledged/);

    // Slack delivers an unacknowledged event again on the next connection. Had the failed
    // acknowledgement escaped as an unhandled rejection, the test runner would fail this test.
    assert.equal(fake.acks(envelopeId).length, 0);
    assert.equal(line.level, 'error');
    assert.match(String(line.fields?.error), /not ready/);
  });

  it('passes on bot posts, edits, deletions and file shares instead of dropping them', LIMIT, async (t) => {
    const { fake, adapter, inbound } = await setup(t);
    await adapter.start();
    const own = botMessage({ text: 'working on it' });
    const typed = userMessage('please start');
    const events = [
      own,
      botMessage({ botUser: IDS.otherBotUser, botId: IDS.otherBot, appId: IDS.otherApp }),
      legacyBotMessage(),
      messageChanged(own, 'working on it: step 2'),
      messageDeleted(typed),
      fileShare('see the attachment'),
      threadReply(String(own.ts), 'and one more thing'),
    ];

    for (const event of events) {
      const envelopeId = fake.sendEnvelope('events_api', eventCallback(event));
      assert.ok((await fake.waitForAck(envelopeId)) !== undefined, 'never acknowledged');
    }

    // An edit and a deletion name the message they are about, not the event that reports them.
    const named = (ts: string) => (ts === own.ts ? 'own' : ts === typed.ts ? 'typed' : 'other');
    const seen = inbound.map((event) =>
      event.kind === 'message'
        ? [named(event.ref.ts), event.userId, event.botId, event.subtype, event.text]
        : [event.kind],
    );
    assert.deepEqual(seen, [
      ['own', IDS.botUser, IDS.bot, undefined, 'working on it'],
      ['other', IDS.otherBotUser, IDS.otherBot, undefined, 'reply from a bot'],
      ['other', undefined, IDS.otherBot, 'bot_message', 'legacy bot message'],
      ['own', IDS.botUser, IDS.bot, 'message_changed', 'working on it: step 2'],
      ['typed', IDS.owner, undefined, 'message_deleted', ''],
      ['other', IDS.owner, undefined, 'file_share', 'see the attachment'],
      ['other', IDS.owner, undefined, undefined, 'and one more thing'],
    ]);
    assert.equal(inbound.at(-1)?.threadTs, own.ts);
  });

  it(
    'drops a message event that identifies no message: warned about, acknowledged, never handed over',
    LIMIT,
    async (t) => {
      const { fake, adapter, inbound, log } = await setup(t);
      await adapter.start();
      // An edit and a deletion that do not say which message they concern, and a message that
      // names no channel. The timestamp of an edit or a deletion is its own, not that of a message.
      const { message: _new, previous_message: _earlier, ...edit } = messageChanged(userMessage('first'));
      const {
        previous_message: _removed,
        deleted_ts: _deleted,
        ...deletion
      } = messageDeleted(userMessage('second'));
      const { channel: _channel, ...nowhere } = userMessage('third');
      const acknowledged: boolean[] = [];

      for (const event of [edit, deletion, nowhere, userMessage('this one names its message')]) {
        const envelopeId = fake.sendEnvelope('events_api', eventCallback(event));
        acknowledged.push((await fake.waitForAck(envelopeId)) !== undefined);
      }

      // Slack delivers an event again until it is acknowledged, so an event nobody can act on is
      // acknowledged like any other.
      assert.deepEqual(acknowledged, [true, true, true, true]);
      assert.deepEqual(
        inbound.map((event) => (event.kind === 'message' ? event.text : event.kind)),
        ['this one names its message'],
      );
      assert.deepEqual(
        log.lines.filter((line) => line.message.includes('dropped a message event')),
        Array.from({ length: 3 }, () => ({
          level: 'warn',
          message: 'slack: dropped a message event that identifies no message',
        })),
      );
    },
  );

  it('acknowledges and delivers a button click, also for an unknown action id', LIMIT, async (t) => {
    const { fake, adapter, inbound } = await setup(t);
    await adapter.start();
    const click = { messageTs: '1700000000.000002', threadTs: THREAD.threadTs };

    const known = fake.sendEnvelope(
      'interactive',
      blockActions({ ...click, actionId: 'approve', value: 'ap-1', actionTs: '1700000100.000001' }),
    );
    const unknown = fake.sendEnvelope(
      'interactive',
      blockActions({ ...click, actionId: 'retired_button', value: 'x', actionTs: '1700000100.000002' }),
    );
    const acks = [await fake.waitForAck(known), await fake.waitForAck(unknown)];
    await fake.barrier();

    assert.ok(acks[0] !== undefined && acks[1] !== undefined, 'a click was not acknowledged');
    const base = {
      kind: 'action',
      teamId: IDS.team,
      userId: IDS.owner,
      appId: IDS.app,
      on: { channel: IDS.dm, ts: '1700000000.000002' },
      threadTs: THREAD.threadTs,
    };
    assert.deepEqual(inbound, [
      { ...base, actionId: 'approve', value: 'ap-1', actionTs: '1700000100.000001' },
      { ...base, actionId: 'retired_button', value: 'x', actionTs: '1700000100.000002' },
    ]);
  });

  it(
    'hands over a click each time Slack delivers it, with the time that tells it from the next',
    LIMIT,
    async (t) => {
      const { fake, adapter, inbound } = await setup(t);
      await adapter.start();
      const first = blockActions({ actionId: 'approve', value: 'ap-1' });
      const second = blockActions({ actionId: 'approve', value: 'ap-1' });

      for (const delivery of [first, first, second]) {
        const envelopeId = fake.sendEnvelope('interactive', delivery);
        assert.ok((await fake.waitForAck(envelopeId)) !== undefined, 'a click was not acknowledged');
      }
      await fake.barrier();

      // The same button of the same message three times: only the time of the click differs.
      const times = inbound.map((event) => (event.kind === 'action' ? event.actionTs : undefined));
      const stamped = [first, second].map(
        (payload) => (payload.actions as { action_ts: string }[])[0]?.action_ts,
      );
      assert.deepEqual(times, [stamped[0], stamped[0], stamped[1]]);
      assert.ok(typeof stamped[0] === 'string' && stamped[0] !== stamped[1]);
    },
  );

  it('acknowledges a click and logs it when the core fails to take it', LIMIT, async (t) => {
    const { fake, adapter, log } = await setup(t, {
      onInbound: async () => {
        throw new Error('state file is not writable');
      },
    });
    await adapter.start();

    const envelopeId = fake.sendEnvelope('interactive', blockActions({ actionId: 'approve' }));
    const ack = await fake.waitForAck(envelopeId);
    const line = await log.next(/click was not processed/);

    assert.ok(ack !== undefined, 'the click was not acknowledged');
    assert.equal(line.level, 'error');
    assert.match(String(line.fields?.error), /state file is not writable/);
  });
});

// ----------------------------------------------------------------------------- outbound

describe('Slack adapter: outbound', () => {
  it('posts Markdown as markdown_text in the thread, without unfurls or blocks', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    const text = '**done** in `src/a.ts`\n```ts\nconst ok = 1 < 2 && true;\n```\n한글 & <@U0000000001>';

    const ref = await adapter.chat.post(THREAD, markdown(text));

    assert.deepEqual(ref, { channel: IDS.dm, ts: '1700000000.000001' });
    assert.deepEqual(
      fake.calls('chat.postMessage').map((request) => request.params),
      [
        {
          channel: IDS.dm,
          thread_ts: THREAD.threadTs,
          markdown_text: text,
          unfurl_links: 'false',
          unfurl_media: 'false',
        },
      ],
    );
  });

  it('posts a card as blocks: preformatted code, confirm dialog, fallback text', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    const approval: Card = {
      fallback: 'machine-a: approval needed - npm test',
      header: 'Approval needed <1 of 2>',
      lines: ['Run in `~/work`', '', '_Sandboxed:_ yes'],
      code: 'npm test -- --grep "a < b && *c*"\n',
      buttons: [
        { actionId: 'approve', value: 'ap-1', label: 'Approve', style: 'primary' },
        { actionId: 'deny', value: 'ap-1', label: 'Deny', style: 'danger' },
        {
          actionId: 'approve_auto',
          value: 'ap-1',
          label: 'Approve + auto',
          confirm: {
            title: 'Switch to auto?',
            text: 'Edits run without asking.',
            confirm: 'Switch',
            deny: 'Cancel',
          },
        },
      ],
    };
    const plain = (text: string) => ({ type: 'plain_text', text, emoji: true });

    await adapter.chat.post(THREAD, card(approval));

    const [request] = fake.calls('chat.postMessage');
    assert.deepEqual(Object.keys(request?.params ?? {}).sort(), [
      'blocks',
      'channel',
      'text',
      'thread_ts',
      'unfurl_links',
      'unfurl_media',
    ]);
    assert.equal(request?.params.text, approval.fallback);
    assert.equal(request?.params.thread_ts, THREAD.threadTs);
    assert.deepEqual(request?.decoded.blocks, [
      section('*Approval needed &lt;1 of 2&gt;*'),
      section('Run in `~/work`'),
      section('_Sandboxed:_ yes'),
      {
        type: 'rich_text',
        elements: [
          {
            type: 'rich_text_preformatted',
            elements: [{ type: 'text', text: 'npm test -- --grep "a < b && *c*"\n' }],
          },
        ],
      },
      {
        type: 'actions',
        elements: [
          { type: 'button', action_id: 'approve', value: 'ap-1', text: plain('Approve'), style: 'primary' },
          { type: 'button', action_id: 'deny', value: 'ap-1', text: plain('Deny'), style: 'danger' },
          {
            type: 'button',
            action_id: 'approve_auto',
            value: 'ap-1',
            text: plain('Approve + auto'),
            confirm: {
              title: plain('Switch to auto?'),
              text: plain('Edits run without asking.'),
              confirm: plain('Switch'),
              deny: plain('Cancel'),
            },
          },
        ],
      },
    ]);
  });

  it('splits long code across blocks without losing a character', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    const line = (index: number) => `echo "${String(index).padStart(4, '0')} \u{1f680} < > & *not bold*"\n`;
    const lines = Math.floor(CARD_LIMITS.codeLength / line(0).length);
    const code = Array.from({ length: lines }, (_, index) => line(index)).join('');

    await adapter.chat.post(THREAD, card({ fallback: 'long command', lines: [], code }));

    const blocks = blocksOf(fake, 'chat.postMessage');
    const texts = codeTexts(blocks);
    assert.ok(blocks.length > 1, 'expected more than one block');
    assert.ok(
      blocks.every(
        (block) => block.type === 'rich_text' && block.elements[0]?.type === 'rich_text_preformatted',
      ),
    );
    assert.ok(texts.every((text) => text.length <= 3000 && text.endsWith('\n')));
    assert.equal(texts.join(''), code);
  });

  it('cuts code without line breaks at the size of a block, never inside a character', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    const rockets = (count: number) => '🚀'.repeat(count);
    // A rocket is two UTF-16 code units. Behind the leading letter the 3,000th unit is the first
    // half of a rocket, so the first block ends one unit early; the others are full.
    const code = `a${rockets(5999)}b`;

    await adapter.chat.post(THREAD, card({ fallback: 'one long line', lines: [], code }));

    assert.equal(code.length, CARD_LIMITS.codeLength);
    assert.deepEqual(codeTexts(blocksOf(fake, 'chat.postMessage')), [
      `a${rockets(1499)}`,
      rockets(1500),
      rockets(1500),
      rockets(1500),
      'b',
    ]);
  });

  it(
    'cuts code after a line break only when the break lies in the second half of a block',
    LIMIT,
    async (t) => {
      const { fake, adapter } = await setup(t);
      // One line break just before the middle of the first block and one just behind its end.
      // Neither is a place to cut, so the block is filled: 3,000 characters.
      const filled = `${'x'.repeat(1499)}\n${'y'.repeat(1500)}`;
      const rest = `\n${'z'.repeat(100)}`;

      await adapter.chat.post(THREAD, card({ fallback: 'two lines', lines: [], code: filled + rest }));

      assert.deepEqual(codeTexts(blocksOf(fake, 'chat.postMessage')), [filled, rest]);
    },
  );

  it('sends the longest line a card may have as one section', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    const line = '가나다 '.repeat(CARD_LIMITS.lineLength).slice(0, CARD_LIMITS.lineLength);

    await adapter.chat.post(THREAD, card({ fallback: 'a long line', lines: [line] }));

    assert.deepEqual(blocksOf(fake, 'chat.postMessage'), [section(line)]);
  });

  it('cuts a button label to the 75 characters Slack takes, never inside a character', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    const rockets = (count: number) => '🚀'.repeat(count);
    const labels = ['x'.repeat(75), 'x'.repeat(76), rockets(80), `a${rockets(80)}`];

    await adapter.chat.post(
      THREAD,
      card({
        fallback: 'labels',
        lines: [],
        buttons: labels.map((label, index) => ({ actionId: `go.${index}`, value: 'v', label })),
      }),
    );

    const sent = buttonsOf(blocksOf(fake, 'chat.postMessage')).map((button) => button.text.text);
    // A rocket is two UTF-16 code units, the unit every size of a card is counted in, so 37 of
    // them and the ellipsis make 75.
    assert.deepEqual(sent, ['x'.repeat(75), `${'x'.repeat(74)}…`, `${rockets(37)}…`, `a${rockets(36)}…`]);
    assert.ok(sent.every((label) => label.length <= 75));
  });

  it('asks Slack to leave the text of a card alone: every section is verbatim', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    const ref = { channel: IDS.dm, ts: '1700000000.000009' };
    const words = 'the agent wrote @here, @channel, @everyone and #general';
    const token = `for <@${IDS.owner}>: see https://example.com/report`;
    const notice: Card = { fallback: 'an answer', header: 'Answer for @channel', lines: [words, token] };

    await adapter.chat.post(THREAD, card(notice));
    await adapter.chat.update(ref, card(notice));

    const expected = [
      { type: 'section', text: { type: 'mrkdwn', text: '*Answer for @channel*', verbatim: true } },
      { type: 'section', text: { type: 'mrkdwn', text: words, verbatim: true } },
      { type: 'section', text: { type: 'mrkdwn', text: token, verbatim: true } },
    ];
    const [posted] = fake.calls('chat.postMessage');
    const [updated] = fake.calls('chat.update');
    assert.deepEqual(posted?.decoded.blocks, expected);
    assert.deepEqual(updated?.decoded.blocks, expected);
    // Nothing else in the request asks Slack to look for names either.
    assert.deepEqual(
      [posted?.params.parse, posted?.params.link_names, updated?.params.parse, updated?.params.link_names],
      [undefined, undefined, undefined, undefined],
    );
  });

  it('sends a lone surrogate as U+FFFD and keeps the character behind it', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    const ref = { channel: IDS.dm, ts: '1700000000.000009' };
    // The first half of a rocket without the second. Left to the Web API client, the first one
    // in the text and the backtick behind it leave as one wrong character, which puts the token
    // outside the code span, and the one at the end makes the client throw instead of sending.
    const half = '\ud83d';
    const text = `as typed: ${half}\`<!channel>\` and ${half}`;
    const broken: Card = {
      fallback: `status ${half}`,
      header: `Run ${half}`,
      lines: [`step ${half}\`a\``],
      code: `printf '${half}'`,
      buttons: [{ actionId: 'go', value: 'v', label: `Go ${half}` }],
    };

    await adapter.chat.post(THREAD, markdown(text));
    await adapter.chat.update(ref, markdown(text));
    await adapter.chat.post(THREAD, card(broken));
    await adapter.chat.update(ref, card(broken));

    const [postedText, postedCard] = fake.calls('chat.postMessage');
    const [updatedText, updatedCard] = fake.calls('chat.update');
    const sentText = 'as typed: \ufffd`<!channel>` and \ufffd';
    const sentBlocks = [
      section('*Run \ufffd*'),
      section('step \ufffd`a`'),
      {
        type: 'rich_text',
        elements: [{ type: 'rich_text_preformatted', elements: [{ type: 'text', text: "printf '\ufffd'" }] }],
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            action_id: 'go',
            value: 'v',
            text: { type: 'plain_text', text: 'Go \ufffd', emoji: true },
          },
        ],
      },
    ];
    assert.deepEqual(
      [postedText?.params.markdown_text, updatedText?.params.markdown_text],
      [sentText, sentText],
    );
    assert.deepEqual([postedCard?.params.text, updatedCard?.params.text], ['status \ufffd', 'status \ufffd']);
    assert.deepEqual(postedCard?.decoded.blocks, sentBlocks);
    assert.deepEqual(updatedCard?.decoded.blocks, sentBlocks);
  });

  it('fits a card at every limit at once into one message as Slack documents it', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    const filled = (start: string, length: number, fill: string) => start.padEnd(length, fill);
    // A line break just past the middle of what one block holds makes the adapter cut there, which
    // is as early as it ever cuts: this code becomes as many blocks as code can.
    const codeLine = `${'x'.repeat(1500)}\n`;
    // Header, lines and code together may not pass `totalLength`. Beside a header and a code of
    // full length, one line is as long as a line may be and the others share what is left.
    const forLines = CARD_LIMITS.totalLength - CARD_LIMITS.headerLength - CARD_LIMITS.codeLength;
    const others = CARD_LIMITS.lines - 1;
    const short = Math.floor((forLines - CARD_LIMITS.lineLength) / others);
    const last = forLines - CARD_LIMITS.lineLength - short * (others - 1);
    const lineLengths = [CARD_LIMITS.lineLength, ...Array.from({ length: others - 1 }, () => short), last];
    // Escaping makes five characters of each of these.
    const header = '&'.repeat(CARD_LIMITS.headerLength);
    const lines = lineLengths.map((length, index) => filled(`line ${index + 1} `, length, '가'));
    const command = codeLine
      .repeat(Math.ceil(CARD_LIMITS.codeLength / codeLine.length))
      .slice(0, CARD_LIMITS.codeLength);
    const largest: Card = {
      fallback: filled('the largest card ', CARD_LIMITS.fallbackLength, '가'),
      header,
      lines,
      code: command,
      buttons: Array.from(
        { length: CARD_LIMITS.buttons },
        (_, index): Button => ({
          actionId: filled(`action.${index + 1}.`, CARD_LIMITS.actionIdLength, 'a'),
          value: filled(`value-${index + 1}-`, CARD_LIMITS.buttonValueLength, 'v'),
          label: filled(`button ${index + 1} `, 200, '가'),
          style: 'danger',
          confirm: {
            title: filled('title ', CARD_LIMITS.confirmTitleLength, '가'),
            text: filled('text ', CARD_LIMITS.confirmTextLength, '가'),
            confirm: filled('yes ', CARD_LIMITS.confirmButtonLength, '가'),
            deny: filled('no ', CARD_LIMITS.confirmButtonLength, '가'),
          },
        }),
      ),
    };

    const ref = await adapter.chat.post(THREAD, card(largest));
    await adapter.chat.update(ref, card(largest));

    assert.equal(header.length + lines.join('').length + command.length, CARD_LIMITS.totalLength);
    assert.equal(lines.length, CARD_LIMITS.lines);
    assert.equal(fake.calls('chat.postMessage')[0]?.params.text, largest.fallback);
    const blocks = blocksOf(fake, 'chat.postMessage');
    const sections = sectionTexts(blocks);
    const code = codeTexts(blocks);
    const buttons = buttonsOf(blocks);
    const longest = (texts: (string | undefined)[]) =>
      Math.max(...texts.map((text) => text?.length ?? Number.POSITIVE_INFINITY));
    assert.deepEqual(blocksOf(fake, 'chat.update'), blocks);
    // One block for the header, one for each line, seven for the code and one for the buttons.
    assert.deepEqual(
      blocks.map((block) => block.type),
      [
        ...Array.from({ length: 1 + CARD_LIMITS.lines }, () => 'section'),
        ...Array.from({ length: 7 }, () => 'rich_text'),
        'actions',
      ],
    );
    assert.equal(blocks.length, 49);
    // Nothing of the card was lost or cut, except the labels.
    assert.deepEqual(sections, [`*${'&amp;'.repeat(CARD_LIMITS.headerLength)}*`, ...lines]);
    assert.equal(code.join(''), command);
    assert.equal(buttons.length, CARD_LIMITS.buttons);
    const measured: Record<keyof typeof DOCUMENTED, number> = {
      blocks: blocks.length,
      sectionText: longest(sections),
      actionsElements: buttons.length,
      buttonText: longest(buttons.map((button) => button.text.text)),
      actionId: longest(buttons.map((button) => button.action_id)),
      buttonValue: longest(buttons.map((button) => button.value)),
      confirmTitle: longest(buttons.map((button) => button.confirm?.title.text)),
      confirmText: longest(buttons.map((button) => button.confirm?.text.text)),
      confirmButton: longest(
        buttons.flatMap((button) => [button.confirm?.confirm.text, button.confirm?.deny.text]),
      ),
    };
    const sizes = Object.keys(DOCUMENTED) as (keyof typeof DOCUMENTED)[];
    assert.deepEqual(
      sizes.filter((size) => measured[size] > DOCUMENTED[size]),
      [],
      `larger than Slack documents: ${JSON.stringify(measured)}`,
    );
    // Slack documents no size for preformatted text; the adapter keeps a block to that of a section.
    assert.ok(longest(code) <= DOCUMENTED.sectionText);
  });

  it(
    'sends a card with 25 buttons as one actions block with 25 elements, and a click on the last one comes back with its action id and value',
    LIMIT,
    async (t) => {
      const { fake, adapter, inbound } = await setup(t);
      await adapter.start();
      // The card with the most buttons the bridge has: the one that asks for the project of a
      // task, on a machine with more projects than a card has buttons for.
      const choiceId = 'choice-0123456789abcdef';
      const asked = projectChoiceCard({
        choiceId,
        home: '/Users/you',
        defaultAlias: 'p01',
        projects: Array.from({ length: 30 }, (_, index) => {
          const alias = `p${String(index + 1).padStart(2, '0')}`;
          return { alias, cwd: `/Users/you/work/${alias}` };
        }),
      });

      const ref = await adapter.chat.post(THREAD, card(asked.card));

      const blocks = blocksOf(fake, 'chat.postMessage');
      const buttons = buttonsOf(blocks);
      assert.equal(blocks.filter((block) => block.type === 'actions').length, 1);
      assert.equal(buttons.length, 25);
      assert.equal(buttons.length, CARD_LIMITS.buttons);
      assert.equal(buttons.length, DOCUMENTED.actionsElements);
      assert.deepEqual(
        buttons.map((button) => [button.action_id, button.value, button.text.text]),
        [
          ...asked.offered.map((alias, index) => [`${ACTIONS.chooseProject}.${index}`, choiceId, alias]),
          [ACTIONS.cancelChoice, choiceId, '취소'],
        ],
      );
      assert.equal(asked.offered.length, 24);
      // Every element of a message needs an action id of its own.
      assert.equal(new Set(buttons.map((button) => button.action_id)).size, buttons.length);

      // The click carries what the fake received for the button, not what the card was made with.
      const last = buttons.at(-1);
      assert.ok(last !== undefined);
      const clicked = fake.sendEnvelope(
        'interactive',
        blockActions({
          messageTs: ref.ts,
          threadTs: THREAD.threadTs,
          actionId: last.action_id,
          value: last.value,
          actionTs: '1700000100.000001',
        }),
      );
      assert.ok((await fake.waitForAck(clicked)) !== undefined, 'the click was not acknowledged');
      await fake.barrier();

      assert.deepEqual(inbound, [
        {
          kind: 'action',
          teamId: IDS.team,
          userId: IDS.owner,
          appId: IDS.app,
          on: { channel: IDS.dm, ts: ref.ts },
          threadTs: THREAD.threadTs,
          actionId: ACTIONS.cancelChoice,
          value: choiceId,
          actionTs: '1700000100.000001',
        },
      ]);
    },
  );

  it('updates a message in place: a card replaces the blocks, Markdown goes alone', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    const ref = { channel: IDS.dm, ts: '1700000000.000009' };

    await adapter.chat.update(ref, card({ fallback: 'Approved by the owner', lines: [] }));
    await adapter.chat.update(ref, markdown('_working:_ step 2'));

    assert.deepEqual(
      fake.calls('chat.update').map((request) => request.params),
      [
        { channel: IDS.dm, ts: ref.ts, text: 'Approved by the owner', blocks: '[]' },
        { channel: IDS.dm, ts: ref.ts, markdown_text: '_working:_ step 2' },
      ],
    );
  });

  it(
    'leaves out a header, lines and code that are empty or blank, and an empty list of buttons',
    LIMIT,
    async (t) => {
      const { fake, adapter } = await setup(t);
      const ref = { channel: IDS.dm, ts: '1700000000.000009' };
      const empty: Card = { fallback: 'nothing to show', header: '', lines: ['', ''], code: '', buttons: [] };
      // Whitespace of several kinds and nothing else: Slack may refuse a block that looks empty.
      const blank: Card = {
        fallback: 'nothing to show',
        header: ' \t',
        lines: [' \t', '\n'],
        code: ' \n\t\n\u00a0',
        buttons: [],
      };

      for (const hollow of [empty, blank]) {
        // The check before sending lets such a card through because none of these parts is sent.
        assert.equal(outgoingProblem(card(hollow)), undefined);
        await adapter.chat.post(THREAD, card(hollow));
        await adapter.chat.update(ref, card(hollow));
      }
      await adapter.chat.post(THREAD, card({ ...blank, lines: ['', 'one line', ' '] }));
      await adapter.chat.post(THREAD, card({ ...blank, code: '\n  indented\n' }));

      const bare = {
        channel: IDS.dm,
        thread_ts: THREAD.threadTs,
        text: 'nothing to show',
        unfurl_links: 'false',
        unfurl_media: 'false',
      };
      const replaced = { channel: IDS.dm, ts: ref.ts, text: 'nothing to show', blocks: '[]' };
      const [first, second, oneLine, indented] = fake.calls('chat.postMessage');
      assert.deepEqual([first?.params, second?.params], [bare, bare]);
      assert.deepEqual(
        fake.calls('chat.update').map((request) => request.params),
        [replaced, replaced],
      );
      assert.deepEqual(oneLine?.decoded.blocks, [section('one line')]);
      // Code that holds more than whitespace is sent whole, with the whitespace around it.
      assert.deepEqual(indented?.decoded.blocks, [
        {
          type: 'rich_text',
          elements: [
            { type: 'rich_text_preformatted', elements: [{ type: 'text', text: '\n  indented\n' }] },
          ],
        },
      ]);
    },
  );

  it(
    'rejects a message that does not fit into one chat message before anything is sent',
    LIMIT,
    async (t) => {
      const { fake, adapter } = await setup(t);
      const ref = { channel: IDS.dm, ts: '1700000000.000009' };
      const lines = Array.from({ length: CARD_LIMITS.lines }, (_, index) => `step ${index + 1}`);
      const unfit: Outgoing[] = [
        markdown('x'.repeat(MARKDOWN_LIMIT + 1)),
        markdown(' \n'),
        card({ fallback: 'status', lines: [...lines, 'one line too many'] }),
        card({ fallback: 'status', lines: ['x'.repeat(CARD_LIMITS.lineLength + 1)] }),
        card({ fallback: 'status', lines, code: 'x'.repeat(CARD_LIMITS.codeLength + 1) }),
        card({ fallback: ' ', lines }),
      ];
      const seen: [ChatErrorCode, string][] = [];
      const expected: [ChatErrorCode, string][] = [];

      for (const message of unfit) {
        const problem = outgoingProblem(message);
        assert.ok(problem !== undefined, 'this message was meant not to fit');
        const posted = await chatFailure(adapter.chat.post(THREAD, message));
        const updated = await chatFailure(adapter.chat.update(ref, message));
        seen.push([posted.code, posted.message], [updated.code, updated.message]);
        expected.push(['rejected', problem], ['rejected', problem]);
      }
      await fake.barrier();
      const sentWhileUnfit = fake.requests.length;
      // A message that is exactly as large as it may be is sent.
      await adapter.chat.post(THREAD, markdown('x'.repeat(MARKDOWN_LIMIT)));
      await adapter.chat.update(ref, card({ fallback: 'status', lines }));

      assert.deepEqual(seen, expected);
      assert.equal(sentWhileUnfit, 0);
      assert.deepEqual(
        fake.requests.map((request) => request.method),
        ['chat.postMessage', 'chat.update'],
      );
    },
  );

  it('reports a 429 as rate_limited with its delay and keeps other calls going', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    const ref = { channel: IDS.dm, ts: '1700000000.000009' };
    fake.script('chat.update', () => answers.rateLimited(30));
    const startedAt = performance.now();

    const limited = chatFailure(adapter.chat.update(ref, markdown('step 3')));
    const meanwhile = adapter.chat.post(THREAD, markdown('the answer'));
    const error = await limited;
    await meanwhile;
    await adapter.chat.post(THREAD, markdown('and another'));
    const elapsedMs = performance.now() - startedAt;

    assert.equal(error.code, 'rate_limited');
    assert.equal(error.retryAfterMs, 30_000);
    assert.equal(fake.calls('chat.update').length, 1, 'the limited call was retried inside the adapter');
    assert.equal(fake.calls('chat.postMessage').length, 2);
    assert.ok(elapsedMs < 5000, `other calls waited ${Math.round(elapsedMs)} ms`);
  });

  it('keeps the error short when the answer is a page instead of an error code', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    fake.script('chat.postMessage', () => ({ text: `<html>${'gateway '.repeat(2000)}</html>` }));

    const error = await chatFailure(adapter.chat.post(THREAD, markdown('hello')));

    assert.equal(error.code, 'unavailable');
    assert.ok(error.message.startsWith('chat.postMessage: <html>gateway'), error.message);
    assert.ok(error.message.length <= 320, `the message has ${error.message.length} characters`);
  });

  it('reports a 429 as rate_limited whatever it says about the delay', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    // What the Retry-After header holds, and the delay passed on: the whole seconds the header
    // starts with, never negative, and none when it starts with no number or is not there.
    const rows: [retryAfter: string | undefined, retryAfterMs: number | undefined][] = [
      ['30', 30_000],
      ['0', 0],
      ['-5', 0],
      ['1.5', 1000],
      [undefined, undefined],
      ['', undefined],
      ['soon', undefined],
      ['Sat, 05 Dec 2026 07:28:00 GMT', undefined],
    ];
    const seen: [string | undefined, ChatErrorCode, string, number | undefined][] = [];

    for (const [retryAfter] of rows) {
      fake.script('chat.postMessage', () => answers.rateLimited(retryAfter));
      const error = await chatFailure(adapter.chat.post(THREAD, markdown('hello')));
      seen.push([retryAfter, error.code, error.message, error.retryAfterMs]);
    }

    assert.deepEqual(
      seen,
      rows.map(([retryAfter, retryAfterMs]) => [
        retryAfter,
        'rate_limited',
        'chat.postMessage: rate limited',
        retryAfterMs,
      ]),
    );
    assert.equal(fake.calls('chat.postMessage').length, rows.length, 'a call was retried inside the adapter');
  });

  it('keeps the tokens out of log lines and error messages', LIMIT, async (t) => {
    const { fake, adapter, log } = await setup(t);
    fake.script('chat.postMessage', (request) => ({
      json: {
        ok: true,
        channel: request.params.channel,
        ts: '1700000000.000001',
        response_metadata: { warnings: [`token ${BOT_TOKEN} expires soon`] },
      },
    }));
    fake.script('chat.postMessage', () => answers.error(`refused ${APP_TOKEN}`));

    await adapter.chat.post(THREAD, markdown('hello'));
    const error = await chatFailure(adapter.chat.post(THREAD, markdown('hello')));

    const warnings = log.lines.filter((line) => line.level === 'warn').map((line) => line.message);
    assert.ok(
      warnings.some((message) => message.includes('token [redacted] expires soon')),
      `the warning was not logged: ${JSON.stringify(warnings)}`,
    );
    assert.equal(error.message, 'chat.postMessage: refused [redacted]');
  });

  it('adds a reaction and treats one that is already there as success', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    const ref = { channel: IDS.dm, ts: '1700000000.000003' };
    fake.script('reactions.add', () => answers.error('already_reacted'));

    await adapter.chat.react(ref, 'eyes');
    await adapter.chat.react(ref, 'eyes');

    assert.deepEqual(
      fake.calls('reactions.add').map((request) => request.params),
      [
        { channel: IDS.dm, timestamp: ref.ts, name: 'eyes' },
        { channel: IDS.dm, timestamp: ref.ts, name: 'eyes' },
      ],
    );
  });

  it('uploads a file in three steps and shares it in the thread', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    const content = '# Answer\n\n한글 본문과 `code < 1`\n';

    await adapter.chat.upload(THREAD, { name: 'answer.md', content });

    const [reserve, upload, complete] = fake.requests;
    assert.deepEqual(
      fake.requests.map((request) => request.method),
      ['files.getUploadURLExternal', '/upload/F0000000001', 'files.completeUploadExternal'],
    );
    assert.deepEqual(reserve?.params, { filename: 'answer.md', length: String(Buffer.byteLength(content)) });
    assert.ok(upload?.rawBody.includes(content), 'the upload does not carry the content');
    assert.deepEqual(complete?.decoded.files, [{ id: 'F0000000001', title: 'answer.md' }]);
    assert.equal(complete?.params.channel_id, IDS.dm);
    assert.equal(complete?.params.thread_ts, THREAD.threadTs);
  });

  it('takes the name of a reaction with or without colons', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    const ref = { channel: IDS.dm, ts: '1700000000.000003' };

    for (const emoji of ['eyes', ':eyes:', ':+1::skin-tone-2:']) await adapter.chat.react(ref, emoji);

    assert.deepEqual(
      fake.calls('reactions.add').map((request) => request.params.name),
      ['eyes', 'eyes', '+1::skin-tone-2'],
    );
  });

  it('sends a lone surrogate in a reaction or a file as U+FFFD as well', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    const ref = { channel: IDS.dm, ts: '1700000000.000003' };
    const half = '\ud83d';
    const file = { name: `answer${half}.md`, title: `Answer ${half}`, content: `the answer ${half}` };

    await adapter.chat.react(ref, `eyes${half}`);
    await adapter.chat.upload(THREAD, file);

    const [reaction, reserve, upload, complete] = fake.requests;
    assert.deepEqual(
      fake.requests.map((request) => request.method),
      ['reactions.add', 'files.getUploadURLExternal', '/upload/F0000000001', 'files.completeUploadExternal'],
    );
    assert.equal(reaction?.params.name, 'eyes\ufffd');
    assert.deepEqual(reserve?.params, {
      filename: 'answer\ufffd.md',
      length: String(Buffer.byteLength('the answer \ufffd')),
    });
    assert.ok(upload?.rawBody.includes('the answer \ufffd'), 'the upload does not carry the content');
    assert.deepEqual(complete?.decoded.files, [{ id: 'F0000000001', title: 'Answer \ufffd' }]);
  });
});

// ----------------------------------------------------------------------------- error codes

type Operation = 'post' | 'update' | 'react' | 'upload';

const EVERY: Operation[] = ['post', 'update', 'react', 'upload'];
/** The operations that carry a message. */
const MESSAGE: Operation[] = ['post', 'update'];

/**
 * Every error code of Slack the adapter knows: what it is reported as, and the operations it is
 * tried in. Like the lists of the adapter, the codes and where they can occur are written from
 * memory of the error lists Slack publishes; none of them was observed on the real service.
 */
const ERROR_TABLE: Record<ChatErrorCode, [slackCode: string, operations: Operation[]][]> = {
  rate_limited: [
    ['ratelimited', EVERY],
    ['rate_limited', ['post']],
    ['message_limit_exceeded', ['post']],
  ],
  rejected: [
    ['msg_too_long', MESSAGE],
    ['msg_blocks_too_long', MESSAGE],
    ['no_text', MESSAGE],
    ['invalid_blocks', MESSAGE],
    ['invalid_blocks_format', MESSAGE],
    ['block_mismatch', ['update']],
    ['markdown_text_conflict', MESSAGE],
    ['invalid_arguments', EVERY],
    ['invalid_arg_name', EVERY],
    ['invalid_array_arg', EVERY],
    ['invalid_charset', EVERY],
    ['invalid_form_data', EVERY],
    ['invalid_post_type', EVERY],
    ['missing_post_type', EVERY],
    ['invalid_attachments', MESSAGE],
    ['too_many_attachments', MESSAGE],
    ['invalid_metadata_format', MESSAGE],
    ['invalid_metadata_schema', MESSAGE],
    ['metadata_too_large', MESSAGE],
    ['invalid_name', ['react']],
    ['too_many_emoji', ['react']],
    ['too_many_reactions', ['react']],
    ['file_not_found', ['upload']],
  ],
  gone: [
    ['channel_not_found', EVERY],
    ['invalid_channel', ['upload']],
    ['not_in_channel', EVERY],
    ['is_archived', EVERY],
    ['is_inactive', ['update']],
    ['restricted_action_read_only_channel', ['post']],
    ['restricted_action_thread_only_channel', ['post']],
    ['restricted_action_non_threadable_channel', ['post']],
    ['thread_not_found', ['post', 'upload']],
    ['invalid_thread_ts', ['post', 'upload']],
    ['cannot_reply_to_message', ['post']],
    ['restricted_action_thread_locked', ['post']],
    ['message_not_found', ['update', 'react']],
    ['bad_timestamp', ['react']],
    ['cant_update_message', ['update']],
    ['edit_window_closed', ['update']],
  ],
  unauthorized: [
    ['not_authed', EVERY],
    ['invalid_auth', EVERY],
    ['account_inactive', EVERY],
    ['token_revoked', EVERY],
    ['token_expired', EVERY],
    ['not_allowed_token_type', EVERY],
    ['missing_scope', EVERY],
    ['no_permission', EVERY],
    ['access_denied', EVERY],
    ['team_access_not_granted', EVERY],
    ['enterprise_is_restricted', EVERY],
    ['two_factor_setup_required', EVERY],
    ['ekm_access_denied', EVERY],
    ['restricted_action', ['post', 'upload']],
    ['messages_tab_disabled', ['post']],
    ['accesslimited', EVERY],
  ],
  unavailable: [
    ['internal_error', EVERY],
    ['fatal_error', EVERY],
    ['service_unavailable', EVERY],
    ['request_timeout', EVERY],
    ['update_failed', ['update']],
    ['team_added_to_org', EVERY],
    ['org_login_required', EVERY],
    ['external_channel_migrating', ['update', 'react']],
  ],
};

/**
 * The Web API methods each operation calls and the name its errors carry. An upload calls two,
 * with the upload itself between them, and reports a failure of either.
 */
const WEB_API: Record<Operation, { name: string; methods: string[] }> = {
  post: { name: 'chat.postMessage', methods: ['chat.postMessage'] },
  update: { name: 'chat.update', methods: ['chat.update'] },
  react: { name: 'reactions.add', methods: ['reactions.add'] },
  upload: { name: 'files.upload', methods: ['files.getUploadURLExternal', 'files.completeUploadExternal'] },
};

/** One call of `operation` that Slack would accept, in the direct message. */
function attempt(adapter: SlackAdapter, operation: Operation): Promise<unknown> {
  return attemptIn(adapter, operation, IDS.dm);
}

/** One call of `operation` that names `channel` as its conversation and is in order otherwise. */
function attemptIn(adapter: SlackAdapter, operation: Operation, channel: string): Promise<unknown> {
  const to = { channel, threadTs: THREAD.threadTs };
  const ref = { channel, ts: THREAD.threadTs };
  switch (operation) {
    case 'post':
      return adapter.chat.post(to, markdown('the answer'));
    case 'update':
      return adapter.chat.update(ref, markdown('the answer'));
    case 'react':
      return adapter.chat.react(ref, 'eyes');
    case 'upload':
      return adapter.chat.upload(to, { name: 'answer.md', content: 'the answer' });
  }
}

/**
 * What a failure means that comes without an error code: no answer at all, or an HTTP status other
 * than 200. None of the statuses was observed on the real service; each is read as HTTP defines it.
 */
const WITHOUT_ERROR_CODE: [what: string, answer: FakeResponse, code: ChatErrorCode][] = [
  ['the connection is reset', answers.reset(), 'unavailable'],
  ['the request is never answered', answers.hang(), 'unavailable'],
  // The server failed.
  ['HTTP 500', answers.status(500), 'unavailable'],
  ['HTTP 502', answers.status(502), 'unavailable'],
  ['HTTP 503', answers.status(503), 'unavailable'],
  ['HTTP 504', answers.status(504), 'unavailable'],
  ['HTTP 599', answers.status(599), 'unavailable'],
  // The request is refused as it is, and would be refused again.
  ['HTTP 400', answers.status(400), 'rejected'],
  ['HTTP 401', answers.status(401), 'rejected'],
  ['HTTP 403', answers.status(403), 'rejected'],
  ['HTTP 404', answers.status(404), 'rejected'],
  ['HTTP 413', answers.status(413), 'rejected'],
  ['HTTP 414', answers.status(414), 'rejected'],
  ['HTTP 499', answers.status(499), 'rejected'],
  // The server gave up waiting for the request: a timeout, not a refusal.
  ['HTTP 408', answers.status(408), 'unavailable'],
  // A rate limit that names no delay.
  ['HTTP 429', answers.rateLimited(), 'rate_limited'],
  // No error, and no answer of the Web API either.
  ['HTTP 204', answers.status(204), 'unavailable'],
  ['HTTP 302', answers.status(302), 'unavailable'],
];

describe('Slack adapter: error codes', () => {
  const listed = Object.keys(ERROR_TABLE) as ChatErrorCode[];

  it('has a row in the table for every error code the adapter lists, and lists none twice', LIMIT, () => {
    assert.deepEqual(Object.keys(SLACK_ERROR_CODES).sort(), [...listed].sort());
    for (const code of listed) {
      assert.deepEqual(
        ERROR_TABLE[code].map(([slackCode]) => slackCode).sort(),
        [...SLACK_ERROR_CODES[code]].sort(),
        `the table and the adapter disagree about ${code}`,
      );
    }
    const all = listed.flatMap((code) => SLACK_ERROR_CODES[code]);
    assert.deepEqual(
      all.filter((slackCode, index) => all.indexOf(slackCode) !== index),
      [],
    );
  });

  for (const code of listed) {
    it(`reports every error code listed under ${code} as ${code}, in each operation`, LIMIT, async (t) => {
      const { fake, adapter } = await setup(t);
      const seen: [string, string, ChatErrorCode, string, number | undefined][] = [];
      const expected: typeof seen = [];
      let requests = 0;

      for (const [slackCode, operations] of ERROR_TABLE[code]) {
        for (const operation of operations) {
          const { name, methods } = WEB_API[operation];
          for (const method of methods) {
            fake.script(method, () => answers.error(slackCode));
            const error = await chatFailure(attempt(adapter, operation));
            seen.push([slackCode, method, error.code, error.message, error.retryAfterMs]);
            expected.push([slackCode, method, code, `${name}: ${slackCode}`, undefined]);
            // The last step of an upload comes after the two that went well.
            requests += method === 'files.completeUploadExternal' ? 3 : 1;
          }
        }
      }

      assert.deepEqual(seen, expected);
      assert.equal(fake.requests.length, requests, 'a failed call was retried inside the adapter');
    });
  }

  it('passes on the delay of a rate limit that came as an error code', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    fake.script('chat.update', () => ({
      headers: { 'retry-after': '7' },
      json: { ok: false, error: 'ratelimited' },
    }));

    const error = await chatFailure(attempt(adapter, 'update'));

    assert.deepEqual(
      [error.code, error.message, error.retryAfterMs],
      ['rate_limited', 'chat.update: ratelimited', 7000],
    );
  });

  it(
    'names no delay for a rate limit whose answer holds no number where the delay belongs',
    LIMIT,
    async (t) => {
      const { fake, adapter } = await setup(t);
      // Without a Retry-After header the client hands over what the body of the answer holds where
      // it keeps the delay: `retryAfter` in `response_metadata`, in seconds.
      const rows: [what: string, held: string, retryAfterMs: number | undefined][] = [
        ['a number of seconds', '7', 7000],
        ['a negative number', '-3', 0],
        ['a number too large to be one', '1e999', undefined],
        ['a word', '"soon"', undefined],
        ['a number written as text', '"7"', undefined],
        ['nothing', 'null', undefined],
        ['an object', '{}', undefined],
        ['a truth value', 'true', undefined],
      ];
      const seen: [string, ChatErrorCode, number | undefined][] = [];

      for (const [what, held] of rows) {
        const body = `{"ok":false,"error":"ratelimited","response_metadata":{"retryAfter":${held}}}`;
        fake.script('chat.update', () => ({ text: body }));
        const error = await chatFailure(attempt(adapter, 'update'));
        seen.push([what, error.code, error.retryAfterMs]);
      }

      assert.deepEqual(
        seen,
        rows.map(([what, , retryAfterMs]) => [what, 'rate_limited', retryAfterMs]),
      );
    },
  );

  it('reports an error code it does not know as rejected', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    // One nobody has heard of, two that say a method is being retired, and two names that every
    // JavaScript object answers to.
    const unknown = [
      'a_code_slack_adds_later',
      'deprecated_endpoint',
      'method_deprecated',
      'constructor',
      '__proto__',
    ];
    const seen: [ChatErrorCode, string, number | undefined][] = [];

    for (const slackCode of unknown) {
      for (const operation of EVERY) {
        fake.script(WEB_API[operation].methods[0] ?? '', () => answers.error(slackCode));
        const error = await chatFailure(attempt(adapter, operation));
        seen.push([error.code, error.message, error.retryAfterMs]);
      }
    }

    assert.deepEqual(
      seen,
      unknown.flatMap((slackCode) =>
        EVERY.map((operation) => ['rejected', `${WEB_API[operation].name}: ${slackCode}`, undefined]),
      ),
    );
    assert.equal(fake.requests.length, seen.length, 'a failed call was retried inside the adapter');
  });

  it('reports an answer that names no error code as unavailable', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    // An answer with status 200 that is not what the Web API answers: what stands where the error
    // code belongs, and what the error says of it.
    const rows: [what: string, answer: FakeResponse, said: string][] = [
      ['an empty answer', { text: '' }, 'the answer names no error'],
      ['an empty object', { json: {} }, 'the answer names no error'],
      ['no error', { json: { ok: false } }, 'the answer names no error'],
      ['an empty error', { json: { ok: false, error: '' } }, 'the answer names no error'],
      ['a number', { json: { ok: false, error: 502 } }, '502'],
      ['an object', { json: { ok: false, error: { code: 'invalid_auth' } } }, '{"code":"invalid_auth"}'],
      ['words', { json: { ok: false, error: 'Bad Gateway' } }, 'Bad Gateway'],
      ['a word that is not shaped like a code', { text: 'toString' }, 'toString'],
    ];
    const seen: [string, ChatErrorCode, string][] = [];

    for (const [what, answer] of rows) {
      for (const operation of EVERY) {
        fake.script(WEB_API[operation].methods[0] ?? '', () => answer);
        const error = await chatFailure(attempt(adapter, operation));
        seen.push([what, error.code, error.message]);
      }
    }

    assert.deepEqual(
      seen,
      rows.flatMap(([what, , said]) =>
        EVERY.map((operation) => [what, 'unavailable', `${WEB_API[operation].name}: ${said}`]),
      ),
    );
  });

  it(
    'reports a failure that comes without an error code by what it is, in each operation',
    LIMIT,
    async (t) => {
      const { fake, adapter } = await setup(t, { requestTimeoutMs: 200 });
      const seen: [string, Operation, ChatErrorCode, number | undefined][] = [];

      for (const [what, answer] of WITHOUT_ERROR_CODE) {
        for (const operation of EVERY) {
          fake.script(WEB_API[operation].methods[0] ?? '', () => answer);
          const error = await chatFailure(attempt(adapter, operation));
          seen.push([what, operation, error.code, error.retryAfterMs]);
        }
      }

      assert.deepEqual(
        seen,
        WITHOUT_ERROR_CODE.flatMap(([what, , code]) =>
          EVERY.map((operation) => [what, operation, code, undefined]),
        ),
      );
      assert.equal(fake.requests.length, seen.length, 'a failed call was retried inside the adapter');
    },
  );

  it('reports a failure of the upload itself, between the two calls of an upload', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    const rows: [what: string, answer: FakeResponse, code: ChatErrorCode][] = [
      ['the connection is reset', answers.reset(), 'unavailable'],
      ['HTTP 500', answers.status(500), 'unavailable'],
      ['HTTP 413', answers.status(413), 'rejected'],
      ['HTTP 429', answers.rateLimited(), 'rate_limited'],
    ];
    // The fake numbers the files it hands out an upload URL for.
    const uploadPath = (index: number) => `/upload/F${String(index + 1).padStart(10, '0')}`;
    const seen: [string, ChatErrorCode, boolean][] = [];

    for (const [index, [what, answer]] of rows.entries()) {
      fake.script(uploadPath(index), () => answer);
      const error = await chatFailure(attempt(adapter, 'upload'));
      seen.push([what, error.code, error.message.startsWith('files.upload: ')]);
    }

    assert.deepEqual(
      seen,
      rows.map(([what, , code]) => [what, code, true]),
    );
    // Every attempt asked for a place to upload to and sent the content; none went on to share it.
    assert.deepEqual(
      fake.requests.map((request) => request.method),
      rows.flatMap((_row, index) => ['files.getUploadURLExternal', uploadPath(index)]),
    );
  });
});

// ----------------------------------------------------------------------------- refused before any request

/**
 * What may stand as the channel of a call: the id of a conversation and nothing else. Slack is
 * documented to take the id of a user or the name of a channel as well, and would then post into
 * a conversation the caller did not name.
 */
const CHANNELS: [what: string, channel: unknown, accepted: boolean][] = [
  ['a direct message', IDS.dm, true],
  ['a channel', IDS.channel, true],
  ['a group', 'G0000000011', true],
  ['the owner, who is a user', IDS.owner, false],
  ['a user of an organisation', 'W0000000012', false],
  ['a bot', IDS.bot, false],
  ['a team', IDS.team, false],
  ['an app', IDS.app, false],
  ['a file', 'F0000000013', false],
  ['the name of a channel', '#general', false],
  ['a name without its sign', 'general', false],
  ['a mention of the owner', `<@${IDS.owner}>`, false],
  ['a mention of a channel', `<#${IDS.channel}>`, false],
  ['an id in small letters', IDS.dm.toLowerCase(), false],
  ['an id behind a space', ` ${IDS.dm}`, false],
  ['an id in front of a line break', `${IDS.dm}\n`, false],
  ['two ids', `${IDS.dm},${IDS.channel}`, false],
  ['the first letter of an id', 'D', false],
  ['an empty string', '', false],
  ['nothing', undefined, false],
  ['a number', 7, false],
  // Neither of these is text, and both read as the id of a conversation when taken for text.
  ['a list that holds an id', [IDS.dm], false],
  ['an object that prints as an id', { toString: () => IDS.dm }, false],
];

describe('Slack adapter: refused before any request', () => {
  const REFUSAL = 'channel is not the id of a conversation';

  it('refuses a call whose channel is not the id of a conversation, in each operation', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    const refused = CHANNELS.filter(([, , accepted]) => !accepted);
    const seen: [string, Operation, ChatErrorCode, string][] = [];

    for (const [what, channel] of refused) {
      for (const operation of EVERY) {
        const error = await chatFailure(attemptIn(adapter, operation, channel as string));
        seen.push([what, operation, error.code, error.message]);
      }
    }
    await fake.barrier();

    assert.deepEqual(
      seen,
      refused.flatMap(([what]) => EVERY.map((operation) => [what, operation, 'rejected', REFUSAL])),
    );
    assert.equal(fake.requests.length, 0, 'a request was made for a call that was refused');
  });

  it('sends a call to the conversation whose id it names, in each operation', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    const accepted = CHANNELS.filter(([, , ok]) => ok).map(([, channel]) => channel as string);

    for (const channel of accepted) {
      for (const operation of EVERY) await attemptIn(adapter, operation, channel);
    }

    // The requests that say where they go. The first two of an upload do not.
    const sent = fake.requests.flatMap((request) => {
      const channel = request.params.channel ?? request.params.channel_id;
      return channel === undefined ? [] : [[request.method, channel]];
    });
    assert.deepEqual(
      sent,
      accepted.flatMap((channel) => [
        ['chat.postMessage', channel],
        ['chat.update', channel],
        ['reactions.add', channel],
        ['files.completeUploadExternal', channel],
      ]),
    );
  });

  it(
    'refuses a call that names no place at all, and names the place first when more is wrong',
    LIMIT,
    async (t) => {
      const { fake, adapter } = await setup(t);
      const nowhere = undefined as unknown as { channel: string; ts: string };
      const user = { channel: IDS.owner, ts: THREAD.threadTs };
      const unfit = markdown(' ');
      const noFile = { name: '', content: '' };

      const errors = [
        await chatFailure(adapter.chat.post(nowhere, markdown('the answer'))),
        await chatFailure(adapter.chat.update(nowhere, markdown('the answer'))),
        await chatFailure(adapter.chat.react(nowhere, 'eyes')),
        await chatFailure(adapter.chat.upload(nowhere, { name: 'answer.md', content: 'the answer' })),
        await chatFailure(adapter.chat.post(user, unfit)),
        await chatFailure(adapter.chat.update(user, unfit)),
        await chatFailure(adapter.chat.upload(user, noFile)),
      ];
      await fake.barrier();

      assert.ok(outgoingProblem(unfit) !== undefined && fileProblem(noFile) !== undefined);
      assert.deepEqual(
        errors.map((error) => [error.code, error.message]),
        errors.map(() => ['rejected', REFUSAL]),
      );
      assert.equal(fake.requests.length, 0, 'a request was made for a call that was refused');
    },
  );

  it('refuses a file that cannot be shared, for the reason fileProblem gives', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    type File = { name: string; content: string; title?: string };
    const good: File = { name: 'answer.md', content: 'the answer' };
    const unfit: [what: string, file: unknown][] = [
      ['no name', { ...good, name: '' }],
      ['a blank name', { ...good, name: ' \t' }],
      ['a name that is one character too long', { ...good, name: `${'a'.repeat(FILE_NAME_LIMIT - 2)}.md` }],
      ['a path', { ...good, name: 'notes/answer.md' }],
      ['a path as another system writes it', { ...good, name: 'notes\\answer.md' }],
      ['a name with a line break', { ...good, name: 'answer\n.md' }],
      ['no content', { ...good, content: '' }],
      ['content that is not text', { ...good, content: 7 }],
      ['a title that is not text', { ...good, title: 7 }],
      ['no file at all', undefined],
    ];
    const seen: [string, ChatErrorCode, string][] = [];
    const expected: typeof seen = [];

    for (const [what, file] of unfit) {
      const problem = fileProblem(file as File);
      assert.ok(problem !== undefined, `${what} was meant to be refused`);
      const error = await chatFailure(adapter.chat.upload(THREAD, file as File));
      seen.push([what, error.code, error.message]);
      expected.push([what, 'rejected', problem]);
    }
    await fake.barrier();
    const sentWhileUnfit = fake.requests.length;
    // A file whose name is exactly as long as it may be is sent.
    const longest: File = { ...good, name: `${'a'.repeat(FILE_NAME_LIMIT - 3)}.md`, title: 'The answer' };
    await adapter.chat.upload(THREAD, longest);

    assert.deepEqual(seen, expected);
    assert.equal(sentWhileUnfit, 0, 'a request was made for a file that was refused');
    assert.equal(fileProblem(longest), undefined);
    assert.deepEqual(
      fake.requests.map((request) => request.method),
      ['files.getUploadURLExternal', '/upload/F0000000001', 'files.completeUploadExternal'],
    );
    assert.equal(fake.requests[0]?.params.filename, longest.name);
  });
});

// ----------------------------------------------------------------------------- lifecycle

describe('Slack adapter: lifecycle', () => {
  it('reconnects after the socket drops and reports disconnected, then connected', LIMIT, async (t) => {
    const reconnected = deferred();
    const states: ConnectionState[] = [];
    const { fake, adapter } = await setup(t, {
      onConnection: (state) => {
        states.push(state);
        if (states.length === 3) reconnected.resolve();
      },
    });
    await adapter.start();

    fake.terminateConnection();
    await reconnected.promise;

    assert.deepEqual(states, ['connected', 'disconnected', 'connected']);
    assert.equal(fake.connections.length, 2);
    assert.equal(fake.openConnections().length, 1);
  });

  it('swaps sockets on a planned refresh without reporting a disconnect', LIMIT, async (t) => {
    const { fake, adapter, states } = await setup(t);
    await adapter.start();

    fake.sendDisconnect('refresh_requested');
    const replaced = await fake.waitForConnections(2);
    fake.closeConnection(1);
    const retired = await fake.waitForClose(1);
    const envelopeId = fake.sendEnvelope('events_api', eventCallback(userMessage('after the refresh')));
    const ack = await fake.waitForAck(envelopeId);

    assert.equal(replaced, true, 'no replacement connection was opened');
    assert.equal(retired, true, 'the old connection did not close');
    assert.equal(ack?.connId, 2);
    assert.deepEqual(states, ['connected']);
  });

  it('does not report its own stop() as a disconnect', LIMIT, async (t) => {
    const { fake, adapter, states } = await setup(t);
    await adapter.start();

    await adapter.stop();
    const closed = await fake.waitForNoConnections();

    assert.equal(closed, true);
    assert.deepEqual(states, ['connected']);
  });

  it('opens no socket when it is stopped while start() still checks the token', LIMIT, async (t) => {
    const { fake, adapter, states } = await setup(t);
    const answer = fake.hold('auth.test');

    const starting = assert.rejects(adapter.start(), /the Slack adapter was stopped/);
    const asked = await fake.waitForCalls('auth.test');
    await adapter.stop();
    answer();
    await starting;
    await fake.barrier();

    assert.ok(asked !== undefined, 'start() never checked the token');
    assert.equal(fake.calls('apps.connections.open').length, 0);
    assert.equal(fake.connections.length, 0);
    assert.deepEqual(states, []);
  });

  it('closes the socket when it is stopped before Slack has said hello', LIMIT, async (t) => {
    const { fake, adapter, states } = await setup(t);
    fake.helloOnConnect = false;

    const starting = assert.rejects(adapter.start(), /the Slack adapter was stopped/);
    const opened = await fake.waitForConnections(1);
    await adapter.stop();
    await starting;

    assert.equal(opened, true, 'start() never opened a socket');
    assert.equal(await fake.waitForNoConnections(), true, 'the socket stayed open');
    assert.deepEqual(states, []);
  });

  it('stops trying to reconnect when it is stopped while Slack is unreachable', LIMIT, async (t) => {
    const { fake, adapter, log } = await setup(t);
    await adapter.start();
    fake.handle('apps.connections.open', () => answers.reset());

    fake.terminateConnection();
    const attempts = await fake.waitForCalls('apps.connections.open', 2, 15_000);
    await adapter.stop();
    const gaveUp = await log.next(/Failed to retrieve a new WSS URL/);

    assert.ok(attempts !== undefined, 'the adapter never tried to reconnect');
    assert.match(gaveUp.message, /the Slack adapter was stopped/);
    assert.equal(fake.calls('apps.connections.open').length, 2);
  });
});

// ----------------------------------------------------------------------------- an end for good

/** What the adapter says of a connection that has ended for good. */
type SlackEnd = Parameters<NonNullable<SlackAdapterOptions['onEnded']>>[0];

/**
 * The error codes with which Slack refuses the app-level token for good where a connection is
 * asked for, as the pinned Socket Mode client lists them: over each of them that client gives
 * the connection up.
 */
const APP_TOKEN_REFUSALS = [
  'not_authed',
  'invalid_auth',
  'account_inactive',
  'user_removed_from_team',
  'team_disabled',
] as const;

/** The one sentence of the adapter about such an end: what happened, and what a person does about it. */
const endedOver = (code: string): SlackEnd => ({
  reason: 'app_token_refused',
  sentence: `Slack refused the app-level token when the connection was made again (${code}): give the bridge a valid app-level token of an app that is installed and enabled in its workspace, and start it again`,
});

/** How long after a socket is gone the Socket Mode client asks for a new one, and a little more. */
const RECONNECT_MS = 15_000;

/**
 * The rejections nobody handled while a test runs. The Socket Mode client rejects inside its own
 * listeners, where nobody waits for it: a process hears of such a rejection here, and nowhere else.
 */
function unhandledIn(t: TestContext): unknown[] {
  const heard: unknown[] = [];
  const hear = (reason: unknown): void => {
    heard.push(reason);
  };
  process.on('unhandledRejection', hear);
  t.after(() => {
    process.off('unhandledRejection', hear);
  });
  return heard;
}

/** Let what is under way in this process come to rest: a rejection nobody handles is heard by then. */
async function turnOfTheLoop(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

/** What an adapter said of its connection, in the order it said it, and the ends among it. */
type Told = { said: string[]; ends: SlackEnd[]; ended: Promise<void> };

/** The two hooks of an adapter that write down what it says of its connection. */
function telling(): Told & Pick<SlackAdapterOptions, 'onConnection' | 'onEnded'> {
  const said: string[] = [];
  const ends: SlackEnd[] = [];
  const over = deferred();
  return {
    said,
    ends,
    ended: over.promise,
    onConnection: (state) => {
      said.push(state);
    },
    onEnded: (end) => {
      said.push('ended');
      ends.push(end);
      over.resolve();
    },
  };
}

describe('Slack adapter: an end for good', () => {
  it(
    'takes for a refusal of the app-level token the answers over which the pinned Socket Mode client gives a connection up, and no other: any other answer that client asks again by itself',
    LIMIT,
    async () => {
      // The Socket Mode client that the pinned Bolt loads, and the list by which it gives up.
      const { UnrecoverableSocketModeStartError } = await import('@slack/socket-mode');
      const { APP_TOKEN_REFUSALS: listed } = await import('../../src/adapters/slack.ts');
      const givenUpOver: string[] = Object.values(UnrecoverableSocketModeStartError);
      assert.deepEqual([...listed].sort(), [...givenUpOver].sort());
      assert.deepEqual([...listed].sort(), [...APP_TOKEN_REFUSALS].sort());
      assert.ok(Object.isFrozen(listed));
    },
  );

  it(
    'says once that the connection has ended for good, after it said that it is disconnected, when Slack refuses the app-level token as the connection is made again: with the reason and one sentence that names the answer of Slack and says what to do, for each answer the Socket Mode client gives up over; no socket is opened after it, and nothing is rejected that nobody handles',
    LIMIT,
    async (t) => {
      const unhandled = unhandledIn(t);
      const runs = await Promise.all(
        APP_TOKEN_REFUSALS.map(async (code) => {
          const told = telling();
          const { fake, adapter, log } = await setup(t, told);
          await adapter.start();
          fake.handle('apps.connections.open', () => answers.error(code));
          fake.terminateConnection();
          return { code, told, fake, adapter, log };
        }),
      );

      for (const { code, told, fake, adapter, log } of runs) {
        await told.ended;
        await fake.barrier();
        await turnOfTheLoop();

        assert.deepEqual(told.said, ['connected', 'disconnected', 'ended'], code);
        assert.deepEqual(told.ends, [endedOver(code)], code);
        assert.match(told.ends[0]?.sentence ?? '', /^[^\n]+: [^\n]+$/, 'what happened, and what to do');
        assert.equal(fake.connections.length, 1, `${code}: a socket was opened after the end`);
        assert.deepEqual(
          fake.calls('apps.connections.open').map((request) => request.tokenKind),
          ['app', 'app'],
          `${code}: the question was asked once more, and no more`,
        );
        const line = log.lines.find((candidate) => /has ended for good/.test(candidate.message));
        assert.deepEqual(
          line,
          {
            level: 'error',
            message: 'slack: the connection has ended for good and is not made again',
            fields: { reason: 'app_token_refused', code },
          },
          code,
        );
        // Stopped then, it is stopped as any adapter: nothing more is said, and nothing is left open.
        await adapter.stop();
        assert.deepEqual(told.said, ['connected', 'disconnected', 'ended'], code);
      }
      assert.deepEqual(unhandled, [], 'a rejection of the Socket Mode client reached the process');
    },
  );

  it(
    'says so although the hook for it throws, in one line of its log, and without the hook: the end is in the log, and nothing is rejected that nobody handles',
    LIMIT,
    async (t) => {
      const unhandled = unhandledIn(t);
      const throwing = telling();
      const thrower = await setup(t, {
        ...throwing,
        onEnded: (end) => {
          throwing.onEnded?.(end);
          throw new Error(`a hook that fails and quotes ${APP_TOKEN}`);
        },
      });
      const deaf = await setup(t);
      for (const { fake, adapter } of [thrower, deaf]) {
        await adapter.start();
        fake.handle('apps.connections.open', () => answers.error('invalid_auth'));
        fake.terminateConnection();
      }

      for (const { log } of [thrower, deaf]) await log.next(/has ended for good/);
      await turnOfTheLoop();

      assert.deepEqual(throwing.ends, [endedOver('invalid_auth')]);
      const failed = thrower.log.lines.filter((line) => line.message === 'slack: connection callback failed');
      assert.equal(failed.length, 1, 'the log says that the hook failed');
      assert.equal(JSON.stringify(failed).includes(APP_TOKEN), false);
      assert.deepEqual(deaf.states, ['connected', 'disconnected']);
      assert.deepEqual(unhandled, [], 'a rejection of the Socket Mode client reached the process');
    },
  );

  it(
    'says no end when Slack answers the question for a new connection with anything but a refusal of the token: a failure of its own, a rate limit that comes as an error code, a code nobody knows; it goes on asking',
    LIMIT,
    async (t) => {
      const unhandled = unhandledIn(t);
      const runs = await Promise.all(
        ['internal_error', 'ratelimited', 'a_code_of_a_later_slack'].map(async (code) => {
          const told = telling();
          const { fake, adapter, log } = await setup(t, told);
          await adapter.start();
          fake.script('apps.connections.open', () => answers.error(code));
          fake.terminateConnection();
          return { code, told, fake, adapter, log };
        }),
      );

      for (const { code, told, fake, log } of runs) {
        const asked = await fake.waitForCalls('apps.connections.open', 2, RECONNECT_MS);
        assert.ok(asked !== undefined, `${code}: the adapter never asked for a new connection`);
        await log.next(/Failed to retrieve a new WSS URL/);
        await fake.barrier();
        await turnOfTheLoop();
        assert.deepEqual(told.said, ['connected', 'disconnected'], code);
        assert.deepEqual(told.ends, [], code);
        assert.equal(
          log.lines.some((line) => /has ended for good/.test(line.message)),
          false,
          code,
        );
      }
      assert.deepEqual(unhandled, []);
    },
  );

  it(
    'keeps trying while Slack cannot be reached, and is connected again once it can: a question that is cut off and one that a server in front of Slack fails are asked again, and nothing ends',
    LIMIT,
    async (t) => {
      const unhandled = unhandledIn(t);
      const reconnected = deferred();
      const told = telling();
      const { fake, adapter } = await setup(t, {
        ...told,
        onConnection: (state) => {
          told.onConnection?.(state);
          if (told.said.length === 3) reconnected.resolve();
        },
      });
      await adapter.start();
      fake.script('apps.connections.open', () => answers.reset());
      fake.script('apps.connections.open', () => answers.status(503));

      fake.terminateConnection();
      await reconnected.promise;
      await turnOfTheLoop();

      assert.deepEqual(told.said, ['connected', 'disconnected', 'connected']);
      assert.deepEqual(told.ends, []);
      assert.deepEqual(
        fake.calls('apps.connections.open').map((request) => request.responded),
        [200, 'reset', 503, 200],
      );
      assert.equal(fake.openConnections().length, 1);
      assert.deepEqual(unhandled, []);
    },
  );

  it(
    'keeps the connection that is open when Slack refuses the token for the one a planned refresh asks for: nothing is said, events are still taken, and the end is said once that connection is gone and none can be made',
    LIMIT,
    async (t) => {
      const unhandled = unhandledIn(t);
      const told = telling();
      const { fake, adapter, log } = await setup(t, told);
      await adapter.start();
      fake.handle('apps.connections.open', () => answers.error('invalid_auth'));

      fake.sendDisconnect('refresh_requested');
      const refused = await log.next(/refused the app-level token for a new connection/);
      await fake.barrier();
      await turnOfTheLoop();

      assert.deepEqual(refused, {
        level: 'warn',
        message: 'slack: Slack refused the app-level token for a new connection; the one that is open stays',
        fields: { code: 'invalid_auth' },
      });
      assert.deepEqual(told.said, ['connected']);
      assert.equal(fake.openConnections().length, 1);
      const envelopeId = fake.sendEnvelope('events_api', eventCallback(userMessage('still taken')));
      assert.ok((await fake.waitForAck(envelopeId)) !== undefined, 'an event of the open connection');
      assert.deepEqual(unhandled, []);

      fake.closeConnection(1);
      await told.ended;
      await turnOfTheLoop();

      assert.deepEqual(told.said, ['connected', 'disconnected', 'ended']);
      assert.deepEqual(told.ends, [endedOver('invalid_auth')]);
      // Slack was asked once more when that connection was gone, and the end is its answer to that.
      assert.equal(fake.calls('apps.connections.open').length, 3);
      assert.deepEqual(unhandled, []);
    },
  );

  it(
    'says the end as well where the connection that is still open is one a planned refresh had replaced: the newer one is lost, Slack refuses the token for the next, events of the older one are still taken, and the end is said when that one is gone, although the Socket Mode client asks for no connection then',
    LIMIT,
    async (t) => {
      const unhandled = unhandledIn(t);
      const gone = deferred();
      const told = telling();
      const { fake, adapter, log } = await setup(t, {
        ...told,
        onConnection: (state) => {
          told.onConnection?.(state);
          if (state === 'disconnected') gone.resolve();
        },
      });
      await adapter.start();
      // A planned refresh that works: the second connection is the one in use, and Slack has not
      // closed the first yet.
      fake.sendDisconnect('refresh_requested', 1);
      assert.equal(await fake.waitForConnections(2), true, 'the refresh opened no second connection');
      const onTheNewer = fake.sendEnvelope('events_api', eventCallback(userMessage('on the newer one')), {
        connId: 2,
      });
      assert.ok((await fake.waitForAck(onTheNewer)) !== undefined, 'an event of the newer connection');
      fake.handle('apps.connections.open', () => answers.error('invalid_auth'));

      fake.terminateConnection(2);
      await log.next(/refused the app-level token for a new connection/);
      await fake.barrier();
      await turnOfTheLoop();

      assert.deepEqual(told.said, ['connected']);
      assert.deepEqual(
        fake.openConnections().map((connection) => connection.id),
        [1],
      );
      const onTheOlder = fake.sendEnvelope('events_api', eventCallback(userMessage('still taken')));
      assert.ok((await fake.waitForAck(onTheOlder)) !== undefined, 'an event of the older connection');

      fake.closeConnection(1);
      await gone.promise;
      await turnOfTheLoop();

      assert.deepEqual(told.said, ['connected', 'disconnected', 'ended']);
      assert.deepEqual(told.ends, [endedOver('invalid_auth')]);
      // Slack was asked for the first connection, for the refresh, and for the one after the loss.
      assert.equal(fake.calls('apps.connections.open').length, 3);
      assert.equal(fake.connections.length, 2, 'a socket was opened after the end');
      assert.deepEqual(unhandled, []);
    },
  );

  it(
    'says nothing once it was stopped, also when Slack then refuses the token for a connection that was being made again',
    LIMIT,
    async (t) => {
      const unhandled = unhandledIn(t);
      const told = telling();
      const { fake, adapter, log } = await setup(t, told);
      await adapter.start();
      const answer = fake.hold('apps.connections.open');
      fake.handle('apps.connections.open', () => answers.error('invalid_auth'));

      fake.terminateConnection();
      const asked = await fake.waitForCalls('apps.connections.open', 2, RECONNECT_MS);
      await adapter.stop();
      answer();
      await log.next(/Failed to retrieve a new WSS URL/);
      await fake.barrier();
      await turnOfTheLoop();

      assert.ok(asked !== undefined, 'the adapter never asked for a new connection');
      assert.deepEqual(told.said, ['connected', 'disconnected']);
      assert.deepEqual(told.ends, []);
      assert.equal(
        log.lines.some((line) => /has ended for good/.test(line.message)),
        false,
      );
      assert.deepEqual(unhandled, [], 'a rejection of the Socket Mode client reached the process');
    },
  );

  it(
    'rejects a start() that is under way with the sentence of the end, when the first socket is lost before Slack said hello and the token is refused for the next: the end is said once, and a stop afterwards rejects nothing',
    LIMIT,
    async (t) => {
      const unhandled = unhandledIn(t);
      const told = telling();
      const { fake, adapter } = await setup(t, told);
      fake.helloOnConnect = false;

      const starting = adapter.start().then(
        () => undefined,
        (error: unknown) => error,
      );
      const opened = await fake.waitForConnections(1);
      fake.handle('apps.connections.open', () => answers.error('account_inactive'));
      fake.terminateConnection();
      const error = await starting;

      assert.equal(opened, true, 'start() never opened a socket');
      assert.ok(error instanceof Error);
      assert.equal(error.message, endedOver('account_inactive').sentence);
      assert.deepEqual(told.said, ['ended'], 'a connection that was never up is not said to be lost');
      assert.deepEqual(told.ends, [endedOver('account_inactive')]);
      await adapter.stop();
      await turnOfTheLoop();
      assert.deepEqual(unhandled, [], 'a rejection reached the process');
    },
  );

  it(
    'rejects start() as before when Slack refuses the app-level token for the first connection: with the answer of Slack, and without a word about an end',
    LIMIT,
    async (t) => {
      const unhandled = unhandledIn(t);
      for (const code of APP_TOKEN_REFUSALS) {
        const told = telling();
        const { fake, adapter } = await setup(t, told);
        fake.handle('apps.connections.open', () => answers.error(code));

        await assert.rejects(adapter.start(), (error: unknown) => {
          assert.ok(error instanceof Error, code);
          assert.equal(error.name, 'WebAPIPlatformError', code);
          assert.equal(error.message, `An API error occurred: ${code}`, code);
          return true;
        });

        assert.deepEqual(told.said, [], code);
        assert.equal(fake.connections.length, 0, code);
      }
      await turnOfTheLoop();
      assert.deepEqual(unhandled, []);
    },
  );
});

// A real process that starts the adapter, posts once, stops it and then does nothing more. Whether
// stop() left a handle behind shows in the only way that matters: the process ends, or it does not.
const CHILD_SCRIPT = `
import { writeSync } from 'node:fs';
const [adapterUrl, fakeUrl, apiUrl, channel] = process.argv.slice(1);
const WATCHED = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT', 'uncaughtException', 'unhandledRejection', 'exit', 'beforeExit'];
const listeners = () => Object.fromEntries(WATCHED.map((name) => [name, process.listenerCount(name)]));
const before = listeners();
// If the test process dies, nobody is left to kill this one: end it before it can retry for ever.
// The timer does not keep the process alive, so it does not hide a handle that stop() left behind.
setTimeout(() => process.exit(3), 30_000).unref();
const { createSlackAdapter } = await import(adapterUrl);
const { APP_TOKEN, BOT_TOKEN, blockedConnections, installLoopbackGuard } = await import(fakeUrl);
installLoopbackGuard();
const afterImport = listeners();
const quiet = () => {};
const adapter = createSlackAdapter({
  botToken: BOT_TOKEN,
  appToken: APP_TOKEN,
  slackApiUrl: apiUrl,
  logger: { info: quiet, warn: quiet, error: quiet },
  onInbound: async () => {},
});
const identity = await adapter.start();
const whileRunning = listeners();
await adapter.chat.post({ channel }, { kind: 'markdown', text: 'shutting down' });
await adapter.stop();
writeSync(1, 'REPORT ' + JSON.stringify({ identity, before, afterImport, whileRunning, blocked: blockedConnections.length }) + '\\n');
`;

type ChildRun = {
  exit: { code: number | null; signal: NodeJS.Signals | null };
  timedOut: boolean;
  stdout: string;
  stderr: string;
  groupGone: boolean;
};

/**
 * Run the child with an allowlisted environment, a hard timeout and a process-group kill at the end.
 * @param script What the child runs: the process that stops its adapter, unless given.
 */
async function runChild(apiUrl: string, home: string, script: string = CHILD_SCRIPT): Promise<ChildRun> {
  const env = buildChildEnv({ path: `${dirname(process.execPath)}:/usr/bin:/bin`, home, tmpdir: home });
  const moduleUrl = (path: string): string => pathToFileURL(join(import.meta.dirname, path)).href;
  const args = [
    moduleUrl('../../src/adapters/slack.ts'),
    moduleUrl('../fakes/fake-slack.ts'),
    apiUrl,
    IDS.dm,
  ];
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, ...args], {
    env,
    cwd: home,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  const pid = child.pid;
  assert.ok(pid !== undefined, 'the child did not start');
  const killGroup = (): void => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // The group is already gone.
    }
  };
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  const hardTimeout = setTimeout(() => {
    timedOut = true;
    killGroup();
  }, 15_000);
  const exit = await new Promise<ChildRun['exit']>((resolve) => {
    child.on('close', (code, signal) => resolve({ code, signal }));
  });
  clearTimeout(hardTimeout);
  killGroup();
  let groupGone = false;
  try {
    process.kill(-pid, 0);
  } catch {
    groupGone = true;
  }
  return { exit, timedOut, stdout, stderr, groupGone };
}

describe('Slack adapter: a process that stopped it', () => {
  let fake: FakeSlack;
  let home: string;
  let run: ChildRun;

  before(async () => {
    fake = await new FakeSlack().start();
    home = mkdtempSync(join(tmpdir(), 'bridge-slack-'));
    run = await runChild(fake.apiUrl, home);
    await fake.waitForNoConnections();
  });

  after(async () => {
    await fake.stop();
    rmSync(home, { recursive: true, force: true });
    assert.equal(run.groupGone, true, 'a process of the child was left running');
  });

  it('exits on its own: stop() leaves no open handle', LIMIT, () => {
    assert.equal(run.timedOut, false, `the process had to be killed\n${run.stderr}`);
    assert.deepEqual(run.exit, { code: 0, signal: null }, run.stderr);
    assert.equal(fake.calls('chat.postMessage').length, 1);
    assert.deepEqual(
      fake.connections.map((connection) => connection.closeCode),
      [1000],
    );
  });

  it('printed nothing and installed no signal or process handlers', LIMIT, () => {
    const lines = run.stdout.split('\n').filter((line) => line !== '');
    assert.equal(lines.length, 1, run.stdout);
    assert.equal(run.stderr, '');
    const report = JSON.parse((lines[0] ?? '').replace(/^REPORT /, ''));
    assert.deepEqual(report.identity, { botUserId: IDS.botUser, teamId: IDS.team, appId: IDS.app });
    assert.deepEqual(report.whileRunning, report.before);
    assert.deepEqual(report.afterImport, report.before);
    assert.equal(report.blocked, 0);
  });
});

// A real process whose adapter loses its socket while Slack names an address that is none for the
// next one. The Socket Mode client then rejects inside its own listener over something that is no
// refusal of the app-level token, and a process hears of that as a rejection nobody handled: it
// has to be a process of its own, because the test process would fail over it.
const LISTENER_SCRIPT = `
import { writeSync } from 'node:fs';
const [adapterUrl, fakeUrl, apiUrl] = process.argv.slice(1);
// If the test process dies, nobody is left to kill this one.
setTimeout(() => process.exit(3), 30_000).unref();
const { createSlackAdapter } = await import(adapterUrl);
const { APP_TOKEN, BOT_TOKEN, installLoopbackGuard } = await import(fakeUrl);
installLoopbackGuard();
const said = [];
const logged = [];
process.on('unhandledRejection', (reason) => {
  const ended = logged.some((line) => /ended for good/.test(line));
  writeSync(1, 'REJECTED ' + JSON.stringify({ name: reason?.name, said, ended }) + '\\n');
  process.exit(7);
});
const log = (message) => {
  logged.push(String(message));
};
const adapter = createSlackAdapter({
  botToken: BOT_TOKEN,
  appToken: APP_TOKEN,
  slackApiUrl: apiUrl,
  logger: { info: log, warn: log, error: log },
  onInbound: async () => {},
  onConnection: (state) => {
    said.push(state);
  },
  onEnded: () => {
    said.push('ended');
  },
});
await adapter.start();
`;

describe('Slack adapter: what its Socket Mode client rejects with inside its own listeners', () => {
  it(
    'leaves a rejection that is no refusal of the app-level token where it was: when a socket is lost and Slack names an address that is none for the next one, the rejection of the client reaches the process, and the adapter says no end',
    LIMIT,
    async (t) => {
      const fake = await new FakeSlack().start();
      const home = mkdtempSync(join(tmpdir(), 'bridge-slack-'));
      t.after(async () => {
        await fake.stop();
        rmSync(home, { recursive: true, force: true });
      });
      const running = runChild(fake.apiUrl, home, LISTENER_SCRIPT);
      assert.equal(await fake.waitForConnections(1), true, 'the process never connected');
      // An event that is acknowledged: the client has heard hello, and the connection is up.
      const envelopeId = fake.sendEnvelope('events_api', eventCallback(userMessage('before the loss')));
      assert.ok((await fake.waitForAck(envelopeId)) !== undefined, 'an event of the connection');
      fake.handle('apps.connections.open', () => ({ json: { ok: true, url: 'no address at all' } }));

      fake.terminateConnection();
      const run = await running;

      assert.equal(run.timedOut, false, `the process went on after its client had rejected\n${run.stderr}`);
      assert.deepEqual(run.exit, { code: 7, signal: null }, run.stderr);
      assert.deepEqual(
        run.stdout.split('\n').filter((line) => line !== ''),
        [
          `REJECTED ${JSON.stringify({ name: 'SyntaxError', said: ['connected', 'disconnected'], ended: false })}`,
        ],
      );
      assert.equal(run.groupGone, true, 'a process of the child was left running');
      assert.equal(fake.calls('apps.connections.open').length, 2);
    },
  );
});
