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
import { createSlackAdapter } from '../../src/adapters/slack.ts';
import type { Card, Inbound } from '../../src/core/types.ts';
import type { Logger } from '../../src/ports.ts';
import { ChatError } from '../../src/ports.ts';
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

    const seen = inbound.map((event) =>
      event.kind === 'message'
        ? [event.ref.ts === own.ts ? 'own' : 'other', event.userId, event.botId, event.subtype, event.text]
        : [event.kind],
    );
    assert.deepEqual(seen, [
      ['own', IDS.botUser, IDS.bot, undefined, 'working on it'],
      ['other', IDS.otherBotUser, IDS.otherBot, undefined, 'reply from a bot'],
      ['other', undefined, IDS.otherBot, 'bot_message', 'legacy bot message'],
      ['own', IDS.botUser, IDS.bot, 'message_changed', 'working on it: step 2'],
      ['other', IDS.owner, undefined, 'message_deleted', ''],
      ['other', IDS.owner, undefined, 'file_share', 'see the attachment'],
      ['other', IDS.owner, undefined, undefined, 'and one more thing'],
    ]);
    assert.equal(inbound.at(-1)?.threadTs, own.ts);
  });

  it('acknowledges and delivers a button click, also for an unknown action id', LIMIT, async (t) => {
    const { fake, adapter, inbound } = await setup(t);
    await adapter.start();
    const click = { messageTs: '1700000000.000002', threadTs: THREAD.threadTs };

    const known = fake.sendEnvelope(
      'interactive',
      blockActions({ ...click, actionId: 'approve', value: 'ap-1' }),
    );
    const unknown = fake.sendEnvelope(
      'interactive',
      blockActions({ ...click, actionId: 'retired_button', value: 'x' }),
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
      { ...base, actionId: 'approve', value: 'ap-1' },
      { ...base, actionId: 'retired_button', value: 'x' },
    ]);
  });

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
    const section = (text: string) => ({ type: 'section', text: { type: 'mrkdwn', text } });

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
    const code = Array.from({ length: 400 }, (_, index) => line(index)).join('');

    await adapter.chat.post(THREAD, card({ fallback: 'long command', lines: [], code }));

    const blocks = fake.calls('chat.postMessage')[0]?.decoded.blocks as {
      type: string;
      elements: { type: string; elements: { type: string; text: string }[] }[];
    }[];
    const texts = blocks.flatMap((block) =>
      block.elements.flatMap((element) => element.elements.map((run) => run.text)),
    );
    assert.ok(blocks.length > 1, 'expected more than one block');
    assert.ok(
      blocks.every(
        (block) => block.type === 'rich_text' && block.elements[0]?.type === 'rich_text_preformatted',
      ),
    );
    assert.ok(texts.every((text) => text.length <= 3000 && text.endsWith('\n')));
    assert.equal(texts.join(''), code);
  });

  it(
    'keeps a long line whole across sections and cuts a button label to what Slack takes',
    LIMIT,
    async (t) => {
      const { fake, adapter } = await setup(t);
      const line = `${'가나다 '.repeat(1000)}끝`;
      const label = `${'🚀'.repeat(80)}`;

      await adapter.chat.post(
        THREAD,
        card({ fallback: 'limits', lines: [line], buttons: [{ actionId: 'go', value: 'v', label }] }),
      );

      const blocks = fake.calls('chat.postMessage')[0]?.decoded.blocks as {
        type: string;
        text?: { text: string };
        elements?: { text: { text: string } }[];
      }[];
      const sections = blocks
        .filter((block) => block.type === 'section')
        .map((block) => block.text?.text ?? '');
      assert.equal(sections.length, 2);
      assert.ok(sections.every((text) => text.length <= 3000));
      assert.equal(sections.join(''), line);
      assert.equal(blocks.at(-1)?.elements?.[0]?.text.text, `${'🚀'.repeat(74)}…`);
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

  it('turns msg_too_long and other refusals of the message itself into rejected', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    const refusals = ['msg_too_long', 'msg_blocks_too_long', 'invalid_blocks', 'markdown_text_conflict'];
    const errors: ChatError[] = [];

    for (const code of refusals) {
      fake.script('chat.postMessage', () => answers.error(code));
      errors.push(await chatFailure(adapter.chat.post(THREAD, markdown('x'.repeat(100)))));
    }

    assert.deepEqual(
      errors.map((error) => [error.code, error.message]),
      refusals.map((code) => ['rejected', `chat.postMessage: ${code}`]),
    );
    assert.equal(fake.calls('chat.postMessage').length, refusals.length);
  });

  it('keeps the error short when the answer is a page instead of an error code', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    fake.script('chat.postMessage', () => ({ text: `<html>${'gateway '.repeat(2000)}</html>` }));

    const error = await chatFailure(adapter.chat.post(THREAD, markdown('hello')));

    assert.equal(error.code, 'unavailable');
    assert.ok(error.message.startsWith('chat.postMessage: <html>gateway'), error.message);
    assert.ok(error.message.length <= 320, `the message has ${error.message.length} characters`);
  });

  it('never reports a negative delay for a rate limit', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    fake.script('chat.postMessage', () => answers.rateLimited(-5));

    const error = await chatFailure(adapter.chat.post(THREAD, markdown('hello')));

    assert.equal(error.code, 'rate_limited');
    assert.equal(error.retryAfterMs, 0);
  });

  it('turns a reset, a server error and an unanswered request into unavailable', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t, { requestTimeoutMs: 200 });
    const codes: string[] = [];

    for (const failure of [
      answers.reset(),
      answers.status(503),
      answers.error('fatal_error'),
      answers.hang(),
    ]) {
      fake.script('chat.postMessage', () => failure);
      codes.push((await chatFailure(adapter.chat.post(THREAD, markdown('hello')))).code);
    }

    assert.deepEqual(codes, ['unavailable', 'unavailable', 'unavailable', 'unavailable']);
    assert.equal(fake.calls('chat.postMessage').length, 4, 'a failed call was retried inside the adapter');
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

/** Run the child with an allowlisted environment, a hard timeout and a process-group kill at the end. */
async function runChild(apiUrl: string, home: string): Promise<ChildRun> {
  const env = buildChildEnv({ path: `${dirname(process.execPath)}:/usr/bin:/bin`, home, tmpdir: home });
  const moduleUrl = (path: string): string => pathToFileURL(join(import.meta.dirname, path)).href;
  const args = [
    moduleUrl('../../src/adapters/slack.ts'),
    moduleUrl('../fakes/fake-slack.ts'),
    apiUrl,
    IDS.dm,
  ];
  const child = spawn(process.execPath, ['--input-type=module', '-e', CHILD_SCRIPT, ...args], {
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
