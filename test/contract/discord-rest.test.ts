import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { TestContext } from 'node:test';
import { after, before, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

import type {
  CallOptions,
  DiscordRest,
  DiscordRestOptions,
  MessageBody,
  RestFailure,
  RestResult,
} from '../../src/adapters/discord-rest.ts';
import {
  chatErrorCodeOf,
  createDiscordRest,
  DEFAULT_USER_AGENT,
  describeFailure,
  INVALID_REQUEST_CEILING,
  INVALID_REQUEST_WINDOW_MS,
  MAX_ANSWER_BYTES,
  ROUTE,
} from '../../src/adapters/discord-rest.ts';
import { buildChildEnv } from '../../src/adapters/env.ts';
import type { ChatErrorCode, Logger } from '../../src/ports.ts';
import type { FakeDiscordOptions, FakeRequest, FakeResponse } from '../fakes/fake-discord.ts';
import {
  answers,
  BOT_TOKEN,
  BOT_TOKEN_PARTS,
  CHANNEL_TYPE,
  FakeDiscord,
  FIRST_MADE_ID,
  IDS,
  MESSAGE_FLAG,
  MESSAGE_TYPE,
  ROUTES,
} from '../fakes/fake-discord.ts';
import { blockedConnections, installLoopbackGuard } from '../fakes/loopback-guard.ts';

// The REST client of the Discord adapter against the stand-in Discord on 127.0.0.1. Nothing here
// may reach the real service: every connection that is not loopback is refused and counted, and
// the count is asserted to be zero when the file is done.
installLoopbackGuard();
after(() => {
  assert.deepEqual(blockedConnections, [], 'the client tried to leave the machine');
  // A client that left something behind would keep this process alive. Fail instead of hanging.
  // The timer itself does not keep the process alive.
  setTimeout(() => {
    console.error('the test process could not exit; still active:', process.getActiveResourcesInfo());
    process.exit(1);
  }, 5000).unref();
});

/** Hard limit of one test. Nothing here waits for more than a fraction of a second on purpose. */
const LIMIT = { timeout: 30_000 };
/** The moment the clock of the stand-in stands at, unless a test hands in a clock it moves itself. */
const NOW = 1_800_000_000_000;
const EYES = '\u{1F440}';
/** An id nothing in the stand-in has. */
const NOWHERE = String(FIRST_MADE_ID + 900_000n);
const NO_MENTIONS = { parse: [] as string[] };
/** Planted in what a call is handed; no failure may repeat it. */
const MARKER = 'marker-9b7d-never-repeat';

// ----------------------------------------------------------------------------- helpers

type LogLine = { level: 'info' | 'warn' | 'error'; message: string; fields?: Record<string, unknown> };

function logBook(): { lines: LogLine[]; logger: Logger } {
  const lines: LogLine[] = [];
  const write =
    (level: LogLine['level']) =>
    (message: string, fields?: Record<string, unknown>): void => {
      lines.push(fields === undefined ? { level, message } : { level, message, fields });
    };
  return { lines, logger: { info: write('info'), warn: write('warn'), error: write('error') } };
}

/** Fails when a text holds the bot token or one of its parts. */
function assertNoToken(text: string, where: string): void {
  assert.equal(text.includes(BOT_TOKEN), false, `the token is in ${where}`);
  for (const part of BOT_TOKEN_PARTS) {
    assert.equal(text.includes(part), false, `a part of the token is in ${where}`);
  }
}

/** Everything the stand-in received from the client, without what it answered. */
function received(fake: FakeDiscord): string {
  return JSON.stringify(
    fake.requests.map(({ response: _response, ...sent }) => ({
      ...sent,
      files: sent.files.map((file) => ({ ...file, bytes: Buffer.from(file.bytes).toString('latin1') })),
    })),
  );
}

type Harness = {
  fake: FakeDiscord;
  rest: DiscordRest;
  lines: LogLine[];
  /** Every result a call of `rest` resolved with. */
  results: unknown[];
  /** How often the client asked for the token. */
  tokenAsked(): number;
};

/**
 * A stand-in and a client pointed at it. Teardown stops the stand-in and looks for the token in
 * everything the client logged, resolved with and sent.
 */
async function setup(
  t: TestContext,
  options: Partial<DiscordRestOptions> = {},
  fakeOptions: FakeDiscordOptions = {},
): Promise<Harness> {
  const fake = await new FakeDiscord({ now: () => NOW, ...fakeOptions }).start();
  const { lines, logger } = logBook();
  const results: unknown[] = [];
  let asked = 0;
  const client = createDiscordRest({
    token: () => {
      asked += 1;
      return BOT_TOKEN;
    },
    logger,
    baseUrl: fake.apiUrl,
    ...options,
  });
  const recording = Object.fromEntries(
    Object.entries(client).map(([name, call]) => [
      name,
      async (...args: unknown[]): Promise<unknown> => {
        const result: unknown = await (call as (...given: unknown[]) => Promise<unknown>)(...args);
        results.push(result);
        return result;
      },
    ]),
  ) as unknown as DiscordRest;
  t.after(async () => {
    await fake.stop();
    assert.deepEqual(fake.failures, [], 'the stand-in itself failed');
    assertNoToken(JSON.stringify(lines), 'a log line');
    assertNoToken(JSON.stringify(results), 'what a call resolved with');
    assertNoToken(received(fake), 'what the stand-in received outside the Authorization header');
  });
  return { fake, rest: recording, lines, results, tokenAsked: () => asked };
}

/** The value a call resolved with; fails when the call failed. */
function valueFrom<T>(result: RestResult<T>): T {
  if (!result.ok) assert.fail(`the call failed: ${describeFailure(result.failure)}`);
  return result.value;
}

/** The failure a call resolved with; fails when the call succeeded. */
function failureOf(result: RestResult<unknown>): RestFailure {
  if (result.ok) assert.fail(`the call succeeded: ${JSON.stringify(result.value)}`);
  return result.failure;
}

/** The one request of a route the stand-in received. */
function only(fake: FakeDiscord, route: string): FakeRequest {
  const calls = fake.calls(route);
  assert.equal(calls.length, 1, `${calls.length} requests of ${route}`);
  return calls[0] as FakeRequest;
}

/**
 * Whether a call ended before a timer of `ms` that is started now, and what it resolved with. The
 * two are due in a fixed order, so a machine that stands still for a while changes nothing: a
 * timer that was due earlier fires earlier, however late both are.
 */
async function endsWithin<T>(ms: number, call: Promise<T>): Promise<{ inTime: boolean; result: T }> {
  const stop = new AbortController();
  const late = delay(ms, 'late' as const, { signal: stop.signal }).catch(() => 'stopped' as const);
  const first = await Promise.race([call.then(() => 'call' as const), late]);
  stop.abort();
  return { inTime: first === 'call', result: await call };
}

function button(customId: string, label = 'Approve'): Record<string, unknown> {
  return { type: 1, components: [{ type: 2, style: 1, label, custom_id: customId }] };
}

/** A message of the bot with one button, posted without the client. */
function card(fake: FakeDiscord, channel: string = IDS.channel): string {
  return fake.world
    .person(IDS.bot)
    .post(channel, 'Approve the command?', { body: { components: [button('approve:1')] } }).id;
}

// ----------------------------------------------------------------------------- each call

describe('Discord REST client: each call is one request, and resolves with what Discord sent', () => {
  it('sends nothing before the first call, and does not ask for the token', LIMIT, async (t) => {
    const { fake, tokenAsked } = await setup(t);
    await fake.barrier();

    assert.equal(fake.requests.length, 0);
    assert.equal(tokenAsked(), 0);
  });

  it('asks who the bot is', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);

    const user = valueFrom(await rest.currentUser());

    assert.deepEqual(user, JSON.parse(JSON.stringify(fake.world.botUserJson())));
    assert.equal(user.id, IDS.bot);
    const request = only(fake, ROUTES.currentUser);
    assert.equal(request.method, 'GET');
    assert.equal(request.bytes, 0);
    assert.equal(fake.requests.length, 1);
  });

  it('asks for the application and its flags', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);

    const application = valueFrom(await rest.currentApplication());

    assert.equal(application.id, IDS.application);
    assert.equal(application.flags, fake.world.applicationFlags());
    assert.notEqual(application.flags, 0);
    assert.equal(application.interactions_endpoint_url, null);
    assert.equal(only(fake, ROUTES.currentApplication).method, 'GET');
    assert.equal(fake.requests.length, 1);
  });

  it(
    'takes an application that shows no flags for an application: with null in their place, and without them',
    LIMIT,
    async (t) => {
      const { fake, rest } = await setup(t);

      fake.world.applicationFlagsShown = 'null';
      const withNull = valueFrom(await rest.currentApplication());
      fake.world.applicationFlagsShown = 'missing';
      const without = valueFrom(await rest.currentApplication());

      assert.deepEqual([withNull.id, withNull.flags, withNull.flags_new], [IDS.application, null, null]);
      assert.deepEqual(
        [without.id, 'flags' in without, 'flags_new' in without],
        [IDS.application, false, false],
      );
    },
  );

  it('asks for the address of the gateway and the session starts that are left', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);
    fake.setSessionStarts({ remaining: 437, resetAfterMs: 3_600_000 });

    const gateway = valueFrom(await rest.gatewayBot());

    assert.equal(gateway.url, fake.gatewayAddress);
    assert.deepEqual(gateway.session_start_limit, {
      total: 1000,
      remaining: 437,
      reset_after: 3_600_000,
      max_concurrency: 1,
    });
    assert.equal(only(fake, ROUTES.gatewayBot).method, 'GET');
    assert.equal(fake.requests.length, 1);
  });

  it('asks for the servers the bot is in', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);

    const guilds = valueFrom(await rest.guilds());

    assert.deepEqual(
      guilds.map((guild) => guild.id),
      [IDS.guild],
    );
    const request = only(fake, ROUTES.currentUserGuilds);
    assert.deepEqual(request.query, {});
    assert.equal(fake.requests.length, 1);
  });

  it('asks for a channel, and for a thread as the channel it is', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);
    const thread = fake.owner.startThread(fake.owner.post(IDS.channel, 'a task'), 'a task');

    const channel = valueFrom(await rest.channel(IDS.channel));
    const asThread = valueFrom(await rest.channel(thread.id));

    assert.equal(channel.id, IDS.channel);
    assert.equal(channel.type, CHANNEL_TYPE.GUILD_TEXT);
    assert.equal(asThread.type, CHANNEL_TYPE.PUBLIC_THREAD);
    assert.equal(asThread.parent_id, IDS.channel);
    assert.deepEqual(
      fake.calls(ROUTES.channel).map((request) => request.path),
      [`/channels/${IDS.channel}`, `/channels/${thread.id}`],
    );
  });

  it(
    'posts a message as it was handed over: text, buttons, flags, who may be notified, a reply, a nonce',
    LIMIT,
    async (t) => {
      const { fake, rest } = await setup(t);
      const asked = fake.owner.post(IDS.channel, 'please do this');
      const body = {
        content: `<@${IDS.owner}> on it`,
        components: [button('approve:1'), button('deny:1', 'Deny')],
        flags: MESSAGE_FLAG.SUPPRESS_EMBEDS | MESSAGE_FLAG.SUPPRESS_NOTIFICATIONS,
        allowed_mentions: { parse: [], users: [IDS.owner] },
        message_reference: { message_id: asked.id, fail_if_not_exists: false },
        nonce: 'post-17',
        enforce_nonce: true,
      };

      const message = valueFrom(await rest.createMessage(IDS.channel, body));

      const request = only(fake, ROUTES.createMessage);
      assert.equal(request.method, 'POST');
      assert.equal(request.path, `/channels/${IDS.channel}/messages`);
      assert.equal(request.contentType, 'application/json');
      assert.equal(request.rawBody, JSON.stringify(body));
      assert.equal(message.channel_id, IDS.channel);
      const posted = fake.world.message(message.id);
      assert.equal(posted?.content, body.content);
      assert.equal(posted?.type, MESSAGE_TYPE.REPLY);
      assert.equal(posted?.flags, body.flags);
      assert.equal(posted?.nonce, 'post-17');
      assert.deepEqual(posted?.allowedMentions, body.allowed_mentions);
      assert.deepEqual(posted?.mentions, [IDS.owner]);
      assert.deepEqual(posted?.components, body.components);
      assert.equal(fake.requests.length, 1);
    },
  );

  it('posts into a thread by the id of the thread', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);
    const thread = fake.owner.startThread(fake.owner.post(IDS.channel, 'a task'), 'a task');

    const message = valueFrom(
      await rest.createMessage(thread.id, { content: 'working', allowed_mentions: NO_MENTIONS }),
    );

    assert.equal(message.channel_id, thread.id);
    assert.equal(only(fake, ROUTES.createMessage).path, `/channels/${thread.id}/messages`);
  });

  it('posts a message with a file as one multipart request', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);
    const body = { content: 'the whole answer', allowed_mentions: NO_MENTIONS };
    const text = '# done\n\nline two ✅\n';

    const message = valueFrom(
      await rest.createMessage(IDS.channel, body, { file: { name: 'answer.md', data: text } }),
    );

    const request = only(fake, ROUTES.createMessage);
    assert.match(request.contentType, /^multipart\/form-data; boundary=/);
    assert.deepEqual(Object.keys(request.form), ['payload_json']);
    assert.deepEqual(request.body, { ...body, attachments: [{ id: 0, filename: 'answer.md' }] });
    assert.equal(request.files.length, 1);
    const file = request.files[0];
    assert.equal(file?.field, 'files[0]');
    assert.equal(file?.filename, 'answer.md');
    assert.equal(file?.contentType, 'text/plain; charset=utf-8');
    assert.equal(Buffer.from(file?.bytes ?? []).toString('utf8'), text);
    const posted = fake.world.message(message.id);
    assert.equal(posted?.content, 'the whole answer');
    assert.equal(posted?.attachments.length, 1);
    assert.equal(posted?.attachments[0]?.filename, 'answer.md');
    assert.equal(Buffer.from(posted?.attachments[0]?.bytes ?? []).toString('utf8'), text);
    assert.equal(fake.requests.length, 1);
  });

  it('sends the bytes of a file as they are, under a name with any characters', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);
    const data = new Uint8Array([0, 1, 2, 253, 254, 255, 13, 10]);
    const name = 'dump "one" – 결과.bin';

    valueFrom(
      await rest.createMessage(
        IDS.channel,
        { allowed_mentions: NO_MENTIONS },
        { file: { name, data, contentType: 'application/x-dump' } },
      ),
    );

    const file = only(fake, ROUTES.createMessage).files[0];
    assert.equal(file?.filename, name);
    assert.equal(file?.contentType, 'application/x-dump');
    assert.deepEqual([...(file?.bytes ?? [])], [...data]);
  });

  it('changes a message with the whole body it was handed', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);
    const id = card(fake);
    const body = { content: 'Approved.', components: [], allowed_mentions: NO_MENTIONS };

    const message = valueFrom(await rest.editMessage(IDS.channel, id, body));

    const request = only(fake, ROUTES.editMessage);
    assert.equal(request.method, 'PATCH');
    assert.equal(request.path, `/channels/${IDS.channel}/messages/${id}`);
    assert.equal(request.rawBody, JSON.stringify(body));
    assert.equal(message.id, id);
    assert.equal(fake.world.message(id)?.content, 'Approved.');
    assert.deepEqual(fake.world.message(id)?.components, []);
    assert.deepEqual(fake.world.message(id)?.allowedMentions, NO_MENTIONS);
    assert.equal(fake.requests.length, 1);
  });

  it('deletes a message', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);
    const id = card(fake);

    const result = await rest.deleteMessage(IDS.channel, id);

    assert.deepEqual(result, { ok: true, value: undefined });
    const request = only(fake, ROUTES.deleteMessage);
    assert.equal(request.method, 'DELETE');
    assert.equal(request.responded, 204);
    assert.equal(fake.world.message(id)?.deleted, true);
    assert.equal(fake.requests.length, 1);
  });

  it("adds the bot's reaction, the emoji percent-encoded in the address", LIMIT, async (t) => {
    const { fake, rest } = await setup(t);
    const asked = fake.owner.post(IDS.channel, 'please do this');

    const result = await rest.addReaction(IDS.channel, asked.id, EYES);

    assert.deepEqual(result, { ok: true, value: undefined });
    const request = only(fake, ROUTES.createReaction);
    assert.equal(request.method, 'PUT');
    assert.equal(
      request.url,
      `/api/v10/channels/${IDS.channel}/messages/${asked.id}/reactions/%F0%9F%91%80/@me`,
    );
    assert.equal(request.bytes, 0);
    assert.equal(request.responded, 204);
    assert.deepEqual([...(fake.world.message(asked.id)?.reactions.get(EYES) ?? [])], [IDS.bot]);
    assert.equal(fake.requests.length, 1);
  });

  it('starts a thread on a message, which gets the id of that message', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);
    const asked = fake.owner.post(IDS.channel, 'please do this');

    const thread = valueFrom(
      await rest.startThread(IDS.channel, asked.id, { name: 'please do this', autoArchiveMinutes: 10080 }),
    );

    const request = only(fake, ROUTES.startThreadFromMessage);
    assert.equal(request.method, 'POST');
    assert.deepEqual(request.body, { name: 'please do this', auto_archive_duration: 10080 });
    assert.equal(request.responded, 201);
    assert.equal(thread.id, asked.id);
    assert.equal(thread.type, CHANNEL_TYPE.PUBLIC_THREAD);
    const started = fake.world.channels.get(asked.id);
    assert.equal(started?.name, 'please do this');
    assert.equal(started?.autoArchiveMinutes, 10080);
    assert.equal(started?.ownerId, IDS.bot);
    assert.equal(fake.requests.length, 1);
  });

  it('closes a thread it started, and locks one where it may manage threads', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);
    fake.world.botManagesThreads = true;
    const asked = fake.owner.post(IDS.channel, 'please do this');
    valueFrom(await rest.startThread(IDS.channel, asked.id, { name: 'a task' }));

    const locked = valueFrom(await rest.modifyThread(asked.id, { locked: true }));
    const closed = valueFrom(await rest.modifyThread(asked.id, { archived: true }));

    const requests = fake.calls(ROUTES.modifyChannel);
    assert.deepEqual(
      requests.map((request) => [request.method, request.path, request.body]),
      [
        ['PATCH', `/channels/${asked.id}`, { locked: true }],
        ['PATCH', `/channels/${asked.id}`, { archived: true }],
      ],
    );
    assert.equal(locked.id, asked.id);
    assert.equal(closed.id, asked.id);
    assert.equal(fake.world.channels.get(asked.id)?.locked, true);
    assert.equal(fake.world.channels.get(asked.id)?.archived, true);
  });

  it('posts into a thread that is closed, which opens it again: the place is not gone', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);
    const thread = fake.owner.startThread(fake.owner.post(IDS.channel, 'a task'), 'a task');
    const mine = fake.world.person(IDS.bot).post(thread.id, 'working').id;
    fake.owner.archive(thread);
    const body = { content: 'done', allowed_mentions: NO_MENTIONS };

    const refused = failureOf(await rest.editMessage(thread.id, mine, body));
    const posted = valueFrom(await rest.createMessage(thread.id, body));
    const changed = valueFrom(await rest.editMessage(thread.id, mine, body));

    assert.equal(refused.kind === 'refused' ? refused.code : 0, 50083);
    assert.equal(chatErrorCodeOf(refused), 'rejected');
    assert.equal(posted.channel_id, thread.id);
    assert.equal(changed.id, mine);
    assert.equal(fake.world.channels.get(thread.id)?.archived, false);
  });

  it(
    'reopens a thread somebody else started and closed, after which a message in it can be changed',
    LIMIT,
    async (t) => {
      const { fake, rest } = await setup(t);
      const thread = fake.owner.startThread(fake.owner.post(IDS.channel, 'a task'), 'a task');
      const mine = fake.world.person(IDS.bot).post(thread.id, 'working').id;
      fake.owner.archive(thread);

      const reopened = valueFrom(await rest.modifyThread(thread.id, { archived: false }));
      const changed = valueFrom(
        await rest.editMessage(thread.id, mine, { content: 'done', allowed_mentions: NO_MENTIONS }),
      );

      assert.equal(reopened.id, thread.id);
      assert.deepEqual(only(fake, ROUTES.modifyChannel).body, { archived: false });
      assert.equal(changed.id, mine);
      assert.equal(fake.world.message(mine)?.content, 'done');
    },
  );

  it(
    'acknowledges a click, with the token of the click in the address and no token of the bot',
    LIMIT,
    async (t) => {
      const { fake, rest, tokenAsked } = await setup(t);
      const click = fake.owner.click(card(fake), 'approve:1');

      const result = await rest.answerInteraction(click.id, click.token, { kind: 'acknowledge' });

      assert.deepEqual(result, { ok: true, value: undefined });
      const request = only(fake, ROUTES.interactionCallback);
      assert.equal(request.method, 'POST');
      assert.equal(request.path, `/interactions/${click.id}/${click.token}/callback`);
      assert.deepEqual(request.query, {});
      assert.deepEqual(request.body, { type: 6 });
      assert.equal(request.tokenKind, 'none');
      assert.equal(request.authScheme, '');
      assert.equal(request.responded, 204);
      assert.equal(tokenAsked(), 0);
      assert.equal(fake.world.interactions.get(click.id)?.answered?.type, 6);
      assert.equal(fake.requests.length, 1);
    },
  );

  it('answers a click by changing the message the button is on', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);
    const id = card(fake);
    const click = fake.owner.click(id, 'approve:1');
    const message = { content: 'Approved.', components: [], allowed_mentions: NO_MENTIONS };

    const result = await rest.answerInteraction(click.id, click.token, { kind: 'update', message });

    assert.deepEqual(result, { ok: true, value: undefined });
    assert.deepEqual(only(fake, ROUTES.interactionCallback).body, { type: 7, data: message });
    assert.equal(fake.world.interactions.get(click.id)?.answered?.type, 7);
    assert.equal(fake.world.message(id)?.content, 'Approved.');
    assert.deepEqual(fake.world.message(id)?.components, []);
  });

  it('answers a click with a message that only the clicker sees', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);
    const click = fake.stranger.click(card(fake), 'approve:1');
    const message = { content: 'This is not yours to approve.', allowed_mentions: NO_MENTIONS };

    const result = await rest.answerInteraction(click.id, click.token, { kind: 'ephemeral', message });

    assert.deepEqual(result, { ok: true, value: undefined });
    assert.deepEqual(only(fake, ROUTES.interactionCallback).body, {
      type: 4,
      data: { ...message, flags: MESSAGE_FLAG.EPHEMERAL },
    });
    const answered = fake.world.botMessages().find((posted) => posted.interactionId === click.id);
    assert.equal(answered?.content, 'This is not yours to approve.');
    assert.equal((answered?.flags ?? 0) & MESSAGE_FLAG.EPHEMERAL, MESSAGE_FLAG.EPHEMERAL);
  });

  it('keeps calls that run at the same time apart', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);

    const results = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        rest.createMessage(IDS.channel, { content: `message ${index}`, allowed_mentions: NO_MENTIONS }),
      ),
    );

    const ids = results.map((result) => valueFrom(result).id);
    assert.equal(new Set(ids).size, 12);
    assert.deepEqual(
      results.map((result) => fake.world.message(valueFrom(result).id)?.content),
      Array.from({ length: 12 }, (_, index) => `message ${index}`),
    );
    assert.equal(fake.calls(ROUTES.createMessage).length, 12);
  });
});

// ----------------------------------------------------------------------------- what a request carries

describe('Discord REST client: what every request carries', () => {
  it('names itself in the form Discord asks for, and names nobody', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);
    const click = fake.owner.click(card(fake), 'approve:1');

    valueFrom(await rest.currentUser());
    valueFrom(await rest.createMessage(IDS.channel, { content: 'x', allowed_mentions: NO_MENTIONS }));
    valueFrom(await rest.answerInteraction(click.id, click.token, { kind: 'acknowledge' }));

    assert.equal(fake.requireUserAgent, true);
    assert.deepEqual(
      fake.requests.map((request) => request.headers['user-agent']),
      [DEFAULT_USER_AGENT, DEFAULT_USER_AGENT, DEFAULT_USER_AGENT],
    );
  });

  it('names itself as the caller says', LIMIT, async (t) => {
    const userAgent = 'DiscordBot (https://example.com/bridge, 3.1.4) Node';
    const { fake, rest } = await setup(t, { userAgent });

    valueFrom(await rest.currentUser());

    assert.equal(only(fake, ROUTES.currentUser).headers['user-agent'], userAgent);
  });

  it(
    "sends the bot's token as Discord asks for it, with every request but the answer to a click",
    LIMIT,
    async (t) => {
      const { fake, rest } = await setup(t);
      const asked = fake.owner.post(IDS.channel, 'please do this');
      const id = card(fake);
      const click = fake.owner.click(id, 'approve:1');

      valueFrom(await rest.currentUser());
      valueFrom(await rest.currentApplication());
      valueFrom(await rest.gatewayBot());
      valueFrom(await rest.guilds());
      valueFrom(await rest.channel(IDS.channel));
      valueFrom(await rest.createMessage(IDS.channel, { content: 'x', allowed_mentions: NO_MENTIONS }));
      valueFrom(
        await rest.createMessage(IDS.channel, { content: 'y' }, { file: { name: 'a.txt', data: 'text' } }),
      );
      valueFrom(await rest.editMessage(IDS.channel, id, { content: 'z', allowed_mentions: NO_MENTIONS }));
      valueFrom(await rest.addReaction(IDS.channel, asked.id, EYES));
      valueFrom(await rest.startThread(IDS.channel, asked.id, { name: 'a task' }));
      valueFrom(await rest.modifyThread(asked.id, { archived: true }));
      valueFrom(await rest.answerInteraction(click.id, click.token, { kind: 'acknowledge' }));
      valueFrom(await rest.deleteMessage(IDS.channel, id));

      assert.equal(fake.requests.length, 13);
      for (const request of fake.requests) {
        const click = request.route === ROUTES.interactionCallback;
        assert.equal(request.tokenKind, click ? 'none' : 'bot', request.route);
        assert.equal(request.authScheme, click ? '' : 'Bot', request.route);
      }
    },
  );

  it('adds no header of its own but those three, and says what a body is', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);

    valueFrom(await rest.currentUser());
    valueFrom(await rest.createMessage(IDS.channel, { content: 'x', allowed_mentions: NO_MENTIONS }));

    // What `fetch` adds by itself is the same on every machine.
    const ofFetch = ['host', 'connection', 'accept', 'accept-language', 'sec-fetch-mode', 'accept-encoding'];
    const [get, post] = fake.requests;
    assert.deepEqual(Object.keys(get?.headers ?? {}).sort(), [...ofFetch, 'user-agent'].sort());
    assert.deepEqual(
      Object.keys(post?.headers ?? {}).sort(),
      [...ofFetch, 'user-agent', 'content-type', 'content-length'].sort(),
    );
    assert.equal(post?.headers['content-type'], 'application/json');
  });

  it('sends below the base it was handed, with or without a slash at its end', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);
    const other = createDiscordRest({
      token: () => BOT_TOKEN,
      logger: logBook().logger,
      baseUrl: `${fake.apiUrl}/`,
    });

    valueFrom(await rest.currentUser());
    valueFrom(await other.currentUser());

    assert.deepEqual(
      fake.requests.map((request) => request.url),
      ['/api/v10/users/@me', '/api/v10/users/@me'],
    );
  });
});

// ----------------------------------------------------------------------------- failures

describe('Discord REST client: a refusal of Discord is data', () => {
  /** One refusal of the stand-in's model: how it is provoked, and what the client makes of it. */
  type Refusal = {
    name: string;
    provoke(fake: FakeDiscord, rest: DiscordRest): Promise<RestResult<unknown>>;
    route: string;
    status: number;
    code: number;
    message: string;
    detail?: string;
    means: ChatErrorCode;
  };

  const REFUSALS: Refusal[] = [
    {
      name: 'a channel that is not there',
      provoke: (_fake, rest) => rest.createMessage(NOWHERE, { content: 'x', allowed_mentions: NO_MENTIONS }),
      route: ROUTE.createMessage,
      status: 404,
      code: 10003,
      message: 'Unknown channel',
      means: 'gone',
    },
    {
      name: 'a message that is not there',
      provoke: (_fake, rest) =>
        rest.editMessage(IDS.channel, NOWHERE, { content: 'x', allowed_mentions: NO_MENTIONS }),
      route: ROUTE.editMessage,
      status: 404,
      code: 10008,
      message: 'Unknown message',
      means: 'gone',
    },
    {
      name: 'a message of 2001 characters',
      provoke: (_fake, rest) =>
        rest.createMessage(IDS.channel, { content: 'x'.repeat(2001), allowed_mentions: NO_MENTIONS }),
      route: ROUTE.createMessage,
      status: 400,
      code: 50035,
      message: 'Invalid Form Body',
      detail: 'content: BASE_TYPE_MAX_LENGTH',
      means: 'rejected',
    },
    {
      name: 'two buttons with one id',
      provoke: (_fake, rest) =>
        rest.createMessage(IDS.channel, {
          content: 'x',
          allowed_mentions: NO_MENTIONS,
          components: [button('same'), button('same')],
        }),
      route: ROUTE.createMessage,
      status: 400,
      code: 50035,
      message: 'Invalid Form Body',
      detail: 'components.1.components.0.custom_id: COMPONENT_CUSTOM_ID_DUPLICATED',
      means: 'rejected',
    },
    {
      name: 'an empty message',
      provoke: (_fake, rest) => rest.createMessage(IDS.channel, {}),
      route: ROUTE.createMessage,
      status: 400,
      code: 50006,
      message: 'Cannot send an empty message',
      means: 'rejected',
    },
    {
      name: 'a message into a forum',
      provoke: (_fake, rest) =>
        rest.createMessage(IDS.forum, { content: 'x', allowed_mentions: NO_MENTIONS }),
      route: ROUTE.createMessage,
      status: 400,
      code: 40058,
      message: 'Cannot send a message in a forum channel',
      means: 'gone',
    },
    {
      name: 'the name of an emoji in the place of the character',
      provoke: (fake, rest) =>
        rest.addReaction(IDS.channel, fake.owner.post(IDS.channel, 'hello').id, 'eyes'),
      route: ROUTE.addReaction,
      status: 400,
      code: 10014,
      message: 'Unknown emoji',
      means: 'rejected',
    },
    {
      name: 'a change of a message somebody else wrote',
      provoke: (fake, rest) =>
        rest.editMessage(IDS.channel, fake.owner.post(IDS.channel, 'mine').id, {
          content: 'x',
          allowed_mentions: NO_MENTIONS,
        }),
      route: ROUTE.editMessage,
      status: 403,
      code: 50005,
      message: 'Cannot edit a message authored by another user',
      means: 'gone',
    },
    {
      name: 'a change of a message in a thread that is closed',
      provoke: (fake, rest) => {
        const thread = fake.owner.startThread(fake.owner.post(IDS.channel, 'a task'), 'a task');
        const mine = fake.world.person(IDS.bot).post(thread.id, 'working').id;
        fake.owner.archive(thread);
        return rest.editMessage(thread.id, mine, { content: 'done', allowed_mentions: NO_MENTIONS });
      },
      route: ROUTE.editMessage,
      status: 400,
      code: 50083,
      message:
        'Tried to perform an operation on an archived thread, such as editing a message or adding a user to the thread',
      means: 'rejected',
    },
    {
      name: 'a message into a thread that is locked',
      provoke: (fake, rest) => {
        const thread = fake.owner.startThread(fake.owner.post(IDS.channel, 'a task'), 'a task');
        fake.owner.lock(thread);
        return rest.createMessage(thread.id, { content: 'x', allowed_mentions: NO_MENTIONS });
      },
      route: ROUTE.createMessage,
      status: 403,
      code: 160005,
      message: 'Thread is locked',
      means: 'gone',
    },
    {
      name: 'a second thread on one message',
      provoke: (fake, rest) => {
        const asked = fake.owner.post(IDS.channel, 'a task');
        fake.owner.startThread(asked, 'a task');
        return rest.startThread(IDS.channel, asked.id, { name: 'again' });
      },
      route: ROUTE.startThread,
      status: 400,
      code: 160004,
      message: 'A thread has already been created for this message',
      means: 'gone',
    },
    {
      name: 'a lock by a bot that may not manage threads',
      provoke: (fake, rest) => {
        const thread = fake.owner.startThread(fake.owner.post(IDS.channel, 'a task'), 'a task');
        return rest.modifyThread(thread.id, { locked: true });
      },
      route: ROUTE.modifyThread,
      status: 403,
      code: 50013,
      message: 'You lack permissions to perform that action',
      means: 'unauthorized',
    },
    {
      name: 'a second answer to one click',
      provoke: async (fake, rest) => {
        const click = fake.owner.click(card(fake), 'approve:1');
        await rest.answerInteraction(click.id, click.token, { kind: 'acknowledge' });
        return rest.answerInteraction(click.id, click.token, { kind: 'acknowledge' });
      },
      route: ROUTE.answerInteraction,
      status: 400,
      code: 40060,
      message: 'Interaction has already been acknowledged',
      means: 'rejected',
    },
    {
      name: 'an answer to a click nobody made',
      provoke: (fake, rest) => {
        const click = fake.owner.click(card(fake), 'approve:1');
        return rest.answerInteraction(NOWHERE, click.token, { kind: 'acknowledge' });
      },
      route: ROUTE.answerInteraction,
      status: 404,
      code: 10062,
      message: 'Unknown interaction',
      means: 'gone',
    },
  ];

  for (const refusal of REFUSALS) {
    it(
      `reports ${refusal.name} with status ${refusal.status} and code ${refusal.code}: ${refusal.means}`,
      LIMIT,
      async (t) => {
        const { fake, rest } = await setup(t);

        const failure = failureOf(await refusal.provoke(fake, rest));

        const expected: Record<string, unknown> = {
          route: refusal.route,
          kind: 'refused',
          status: refusal.status,
          code: refusal.code,
          message: refusal.message,
        };
        if (refusal.detail !== undefined) expected.detail = refusal.detail;
        assert.deepEqual(failure, expected);
        assert.equal(chatErrorCodeOf(failure), refusal.means);
      },
    );
  }

  it('reports an answer that came too late for its click as a click that is gone', LIMIT, async (t) => {
    let clock = NOW;
    const { fake, rest } = await setup(t, {}, { now: () => clock });
    const click = fake.owner.click(card(fake), 'approve:1');
    clock += 3001;

    const failure = failureOf(await rest.answerInteraction(click.id, click.token, { kind: 'acknowledge' }));

    assert.deepEqual(failure, {
      route: ROUTE.answerInteraction,
      kind: 'refused',
      status: 404,
      code: 10062,
      message: 'Unknown interaction',
    });
    assert.equal(chatErrorCodeOf(failure), 'gone');
    assert.equal(fake.world.interactions.get(click.id)?.answered, undefined);
  });

  it('reports a token Discord does not know as unauthorized', LIMIT, async (t) => {
    const { fake, rest } = await setup(t, { token: () => 'not-the-token-of-this-bot' });

    const failure = failureOf(await rest.currentUser());

    assert.deepEqual(failure, {
      route: ROUTE.currentUser,
      kind: 'refused',
      status: 401,
      code: 0,
      message: '401: Unauthorized',
    });
    assert.equal(chatErrorCodeOf(failure), 'unauthorized');
    assert.equal(only(fake, ROUTES.currentUser).tokenKind, 'other');
  });

  it('reports a click whose token is taken no more as a click that is gone', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);
    const click = fake.owner.click(card(fake), 'approve:1');
    fake.script(ROUTES.interactionCallback, () =>
      answers.error(401, 50027, 'Invalid webhook token provided'),
    );
    fake.script(ROUTES.interactionCallback, () => answers.error(404, 10015, 'Unknown webhook'));

    const invalid = failureOf(await rest.answerInteraction(click.id, click.token, { kind: 'acknowledge' }));
    const unknown = failureOf(await rest.answerInteraction(click.id, click.token, { kind: 'acknowledge' }));

    assert.deepEqual(invalid, {
      route: ROUTE.answerInteraction,
      kind: 'refused',
      status: 401,
      code: 50027,
      message: 'Invalid webhook token provided',
    });
    assert.equal(chatErrorCodeOf(invalid), 'gone');
    assert.equal(chatErrorCodeOf(unknown), 'gone');
    assert.equal(fake.world.interactions.get(click.id)?.answered, undefined);
  });

  it(
    'reports an address the API does not have as a refused request, not as a place that is gone',
    LIMIT,
    async (t) => {
      const { fake } = await setup(t);
      // Version 9 of the API is no address of the stand-in: every call below it is answered 404.
      const rest = createDiscordRest({
        token: () => BOT_TOKEN,
        logger: logBook().logger,
        baseUrl: `${fake.origin}/api/v9`,
      });

      const failure = failureOf(
        await rest.createMessage(IDS.channel, { content: 'x', allowed_mentions: NO_MENTIONS }),
      );

      assert.deepEqual(failure, {
        route: ROUTE.createMessage,
        kind: 'refused',
        status: 404,
        code: 0,
        message: '404: Not Found',
      });
      assert.equal(chatErrorCodeOf(failure), 'rejected');
      assert.equal(fake.requests.length, 1);
      assert.equal(fake.requests[0]?.inApi, false);
    },
  );

  it('reports a failure of the server as unavailable', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);
    fake.script(ROUTES.createMessage, () => answers.serverError(503));

    const failure = failureOf(
      await rest.createMessage(IDS.channel, { content: 'x', allowed_mentions: NO_MENTIONS }),
    );

    assert.deepEqual(failure, {
      route: ROUTE.createMessage,
      kind: 'refused',
      status: 503,
      code: 0,
      message: '503: Service Unavailable',
    });
    assert.equal(chatErrorCodeOf(failure), 'unavailable');
    assert.equal(fake.world.botMessages().length, 0);
  });

  it('writes a refusal as one line that names the call and no id', LIMIT, async (t) => {
    const { rest } = await setup(t);

    const failure = failureOf(
      await rest.createMessage(IDS.channel, { content: 'x'.repeat(2001), allowed_mentions: NO_MENTIONS }),
    );

    assert.equal(
      describeFailure(failure),
      'POST /channels/:channel/messages: refused with status 400 and code 50035: Invalid Form Body (content: BASE_TYPE_MAX_LENGTH)',
    );
  });
});

describe('Discord REST client: a rate limit is data', () => {
  it('reports the limit of a route with its delay, its scope and its bucket', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);
    fake.setBucket(ROUTES.createMessage, { limit: 1, windowMs: 5000 });
    valueFrom(await rest.createMessage(IDS.channel, { content: 'one', allowed_mentions: NO_MENTIONS }));

    const failure = failureOf(
      await rest.createMessage(IDS.channel, { content: 'two', allowed_mentions: NO_MENTIONS }),
    );

    const sent = fake.calls(ROUTES.createMessage)[1]?.response;
    assert.equal(sent?.status, 429);
    assert.deepEqual(failure, {
      route: ROUTE.createMessage,
      kind: 'rate_limited',
      retryAfterMs: 5000,
      scope: 'user',
      bucket: sent?.headers['x-ratelimit-bucket'],
      message: 'You are being rate limited.',
    });
    assert.match(String(sent?.headers['x-ratelimit-bucket']), /^[0-9a-f]{32}$/);
    assert.equal(chatErrorCodeOf(failure), 'rate_limited');
    assert.equal(fake.world.botMessages().length, 1);
  });

  it('reports the limit on all requests as global', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);
    fake.globalLimit = { limit: 1, windowMs: 2000 };
    valueFrom(await rest.currentUser());

    const failure = failureOf(await rest.channel(IDS.channel));

    assert.deepEqual(failure, {
      route: ROUTE.channel,
      kind: 'rate_limited',
      retryAfterMs: 2000,
      scope: 'global',
      message: 'You are being rate limited.',
    });
  });

  it('reports a limit others used up as shared, and the longer of its two delays', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);
    fake.script(ROUTES.createReaction, () =>
      answers.rateLimited({
        scope: 'shared',
        retryAfter: 1336.57,
        header: 1337,
        bucket: 'abcd1234',
        now: NOW,
      }),
    );
    const asked = fake.owner.post(IDS.channel, 'hello');

    const failure = failureOf(await rest.addReaction(IDS.channel, asked.id, EYES));

    assert.deepEqual(failure, {
      route: ROUTE.addReaction,
      kind: 'rate_limited',
      retryAfterMs: 1_337_000,
      scope: 'shared',
      bucket: 'abcd1234',
      message: 'The resource is being rate limited.',
    });
  });

  it('reports a 429 that names no delay without one', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);
    fake.script(ROUTES.currentUser, () => answers.rateLimited({ header: null, inBody: null, code: 20028 }));

    const failure = failureOf(await rest.currentUser());

    assert.equal(failure.kind, 'rate_limited');
    assert.equal(failure.kind === 'rate_limited' ? failure.retryAfterMs : 0, undefined);
    assert.equal(failure.kind === 'rate_limited' ? failure.code : 0, 20028);
    assert.equal(chatErrorCodeOf(failure), 'rate_limited');
  });

  it(
    'takes a 429 of something in front of the API for a rate limit too, with the delay of its header',
    LIMIT,
    async (t) => {
      const { fake, rest } = await setup(t);
      fake.script(ROUTES.currentUser, () => ({
        status: 429,
        text: 'error code: 1015',
        headers: { 'retry-after': '3600' },
      }));

      const failure = failureOf(await rest.currentUser());

      assert.deepEqual(failure, { route: ROUTE.currentUser, kind: 'rate_limited', retryAfterMs: 3_600_000 });
    },
  );
});

describe('Discord REST client: what is no answer of Discord', () => {
  it(
    'takes the page of a proxy for no answer of the API, whatever its status but a 401',
    LIMIT,
    async (t) => {
      const { fake, rest } = await setup(t);
      const page = '<html><body><h1>not here</h1></body></html>';

      for (const status of [200, 400, 403, 404, 502]) {
        fake.script(ROUTES.currentUser, () => answers.notJson(status, page));
        const failure = failureOf(await rest.currentUser());
        assert.deepEqual(failure, { route: ROUTE.currentUser, kind: 'unreadable', status, why: 'not_json' });
        assert.equal(chatErrorCodeOf(failure), 'unavailable');
      }
    },
  );

  it(
    'takes a 401 for a refused token whatever its body is: a page, nothing at all, JSON that is no object, or more than it reads',
    LIMIT,
    async (t) => {
      const { fake, rest } = await setup(t);
      const page = '<html><body><h1>401 Authorization Required</h1></body></html>';
      const bodies = [
        answers.notJson(401, page),
        answers.status(401),
        answers.notJson(401, 'Unauthorized'),
        answers.json(401, 'Unauthorized'),
        answers.json(401, [{ message: '401: Unauthorized', code: 0 }]),
        answers.json(401, null),
        answers.notJson(401, `<html>${'x'.repeat(MAX_ANSWER_BYTES)}</html>`),
        answers.json(401, { message: 'm'.repeat(2 * MAX_ANSWER_BYTES), code: 0 }),
      ];
      const seen: unknown[] = [];

      for (const answer of bodies) {
        fake.script(ROUTES.currentUser, () => answer);
        fake.script(ROUTES.gatewayBot, () => answer);
        fake.script(ROUTES.createMessage, () => answer);
        const failures = [
          failureOf(await rest.currentUser()),
          failureOf(await rest.gatewayBot()),
          failureOf(await rest.createMessage(IDS.channel, { content: 'on it' })),
        ];
        seen.push(failures.map((failure) => [failure, chatErrorCodeOf(failure), describeFailure(failure)]));
      }

      const refused = (route: string): unknown[] => [
        { route, kind: 'refused', status: 401 },
        'unauthorized',
        `${route}: refused with status 401`,
      ];
      assert.deepEqual(
        seen,
        bodies.map(() => [
          refused(ROUTE.currentUser),
          refused(ROUTE.gatewayBot),
          refused(ROUTE.createMessage),
        ]),
      );
      assert.deepEqual(fake.pendingScripts(), []);
    },
  );

  it('takes JSON of another shape than the call is due for no answer of the API', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);
    fake.script(ROUTES.currentUser, () => answers.json(200, { username: 'no id' }));
    fake.script(ROUTES.gatewayBot, () => answers.json(200, { url: fake.gatewayAddress, shards: 1 }));
    fake.script(ROUTES.currentUserGuilds, () => answers.json(200, { id: IDS.guild }));
    fake.script(ROUTES.createMessage, () => answers.json(200, { id: NOWHERE }));

    const failures = [
      failureOf(await rest.currentUser()),
      failureOf(await rest.gatewayBot()),
      failureOf(await rest.guilds()),
      failureOf(await rest.createMessage(IDS.channel, { content: 'x', allowed_mentions: NO_MENTIONS })),
    ];

    assert.deepEqual(
      failures.map((failure) => [failure.route, failure.kind, failure.kind === 'unreadable' && failure.why]),
      [
        [ROUTE.currentUser, 'unreadable', 'wrong_shape'],
        [ROUTE.gatewayBot, 'unreadable', 'wrong_shape'],
        [ROUTE.guilds, 'unreadable', 'wrong_shape'],
        [ROUTE.createMessage, 'unreadable', 'wrong_shape'],
      ],
    );
  });

  it('takes a body where Discord sends none for no answer of the API', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);
    const id = card(fake);
    fake.script(ROUTES.deleteMessage, () => answers.notJson(200, '<html>deleted, they say</html>'));

    const failure = failureOf(await rest.deleteMessage(IDS.channel, id));

    assert.deepEqual(failure, {
      route: ROUTE.deleteMessage,
      kind: 'unreadable',
      status: 200,
      why: 'wrong_shape',
    });
    assert.equal(fake.world.message(id)?.deleted, false);
  });

  it(
    'follows no redirect: not to another host, and not to another place of the same one',
    LIMIT,
    async (t) => {
      const { fake, rest } = await setup(t);
      const places = [
        'https://192.0.2.1/api/v10/users/@me',
        `${fake.origin}/elsewhere`,
        '/api/v10/applications/@me',
      ];

      for (const status of [301, 302, 303, 307, 308]) {
        for (const place of places) {
          fake.script(ROUTES.currentUser, () => answers.redirect(place, status));
          const failure = failureOf(await rest.currentUser());
          assert.deepEqual(failure, {
            route: ROUTE.currentUser,
            kind: 'unreadable',
            status,
            why: 'unexpected_status',
          });
          assert.equal(chatErrorCodeOf(failure), 'unavailable');
        }
      }
      await fake.barrier();

      assert.equal(fake.requests.length, 15);
      assert.equal(fake.calls(ROUTES.currentUser).length, 15);
      assert.deepEqual(blockedConnections, []);
    },
  );

  it('reads an answer of a mebibyte and not one byte more', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);
    const padded = (bytes: number): FakeResponse => {
      const empty = JSON.stringify({ id: IDS.bot, pad: '' }).length;
      return answers.json(200, { id: IDS.bot, pad: 'x'.repeat(bytes - empty) });
    };
    fake.script(ROUTES.currentUser, () => padded(MAX_ANSWER_BYTES));
    fake.script(ROUTES.currentUser, () => padded(MAX_ANSWER_BYTES + 1));
    fake.script(ROUTES.currentUser, () =>
      answers.json(403, { code: 50013, message: 'm'.repeat(2 * MAX_ANSWER_BYTES) }),
    );

    const whole = valueFrom(await rest.currentUser());
    const tooLarge = failureOf(await rest.currentUser());
    const refusedAtLength = failureOf(await rest.currentUser());

    assert.equal(
      String(whole.pad).length,
      MAX_ANSWER_BYTES - JSON.stringify({ id: IDS.bot, pad: '' }).length,
    );
    assert.deepEqual(tooLarge, {
      route: ROUTE.currentUser,
      kind: 'unreadable',
      status: 200,
      why: 'too_large',
    });
    assert.deepEqual(refusedAtLength, {
      route: ROUTE.currentUser,
      kind: 'unreadable',
      status: 403,
      why: 'too_large',
    });
    assert.equal(chatErrorCodeOf(tooLarge), 'unavailable');
    // The connection that was given up does not stand in the way of the next call.
    assert.equal(valueFrom(await rest.currentUser()).id, IDS.bot);
  });

  it('measures an answer that arrives packed by what it unpacks to', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);
    const packed = (bytes: Uint8Array): FakeResponse => ({
      status: 200,
      headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
      bytes,
    });
    const small = JSON.stringify({ id: IDS.bot, username: 'bridge-bot' });
    // Sixteen mebibytes of spaces in front of a short answer: a few kilobytes on the wire.
    const large = gzipSync(`${' '.repeat(16 * MAX_ANSWER_BYTES)}${small}`);
    fake.script(ROUTES.currentUser, () => packed(gzipSync(small)));
    fake.script(ROUTES.currentUser, () => packed(large));

    const read = valueFrom(await rest.currentUser());
    const tooLarge = failureOf(await rest.currentUser());

    assert.match(String(fake.calls(ROUTES.currentUser)[0]?.headers['accept-encoding']), /\bgzip\b/);
    assert.equal(read.username, 'bridge-bot');
    assert.ok(large.byteLength < MAX_ANSWER_BYTES / 4, 'the packed answer is small on the wire');
    assert.deepEqual(tooLarge, {
      route: ROUTE.currentUser,
      kind: 'unreadable',
      status: 200,
      why: 'too_large',
    });
  });

  it(
    'gives up the connection of an answer that is too large, and does not wait for the rest of it',
    LIMIT,
    async (t) => {
      const { fake, rest } = await setup(t);
      fake.script(ROUTES.currentUser, () =>
        answers.json(200, { id: IDS.bot, pad: 'x'.repeat(48 * MAX_ANSWER_BYTES) }),
      );

      const failure = failureOf(await rest.currentUser());
      const abandoned = await fake.until(() => fake.calls(ROUTES.currentUser)[0]?.abandonedAt);

      assert.deepEqual(failure, {
        route: ROUTE.currentUser,
        kind: 'unreadable',
        status: 200,
        why: 'too_large',
      });
      assert.ok(abandoned !== undefined, 'the connection was kept, with the rest of the answer on its way');
    },
  );

  it(
    'reports a connection that is reset, or that breaks in the middle of an answer, as no answer',
    LIMIT,
    async (t) => {
      const { fake, rest } = await setup(t);
      fake.script(ROUTES.currentUser, () => answers.reset());
      fake.script(ROUTES.currentUser, (_request, next) =>
        next().then((response) => answers.cut(response, 5)),
      );

      const reset = failureOf(await rest.currentUser());
      const cut = failureOf(await rest.currentUser());

      assert.deepEqual(reset, { route: ROUTE.currentUser, kind: 'no_answer', why: 'network' });
      assert.deepEqual(cut, { route: ROUTE.currentUser, kind: 'no_answer', why: 'network' });
      assert.equal(chatErrorCodeOf(reset), 'unavailable');
      assert.equal(valueFrom(await rest.currentUser()).id, IDS.bot);
    },
  );

  it('reports a server that is not there as no answer', LIMIT, async (t) => {
    const { fake } = await setup(t);
    const closed = await new FakeDiscord().start();
    const base = closed.apiUrl;
    await closed.stop();
    const rest = createDiscordRest({ token: () => BOT_TOKEN, logger: logBook().logger, baseUrl: base });

    const failure = failureOf(await rest.currentUser());

    assert.deepEqual(failure, { route: ROUTE.currentUser, kind: 'no_answer', why: 'network' });
    assert.equal(fake.requests.length, 0);
  });
});

// ----------------------------------------------------------------------------- one request

describe('Discord REST client: a call is never repeated', () => {
  const NEVER = 'an answer that never comes';
  const TOO_MUCH = 'an answer of fifty megabytes';
  const ELSEWHERE = 'https://192.0.2.1/api/v10/users/@me';
  /** Fifty mebibytes of JSON, made once: the stand-in sends them and the client must not take them. */
  let fiftyMegabytes: Uint8Array | undefined;
  const large = (): Uint8Array => {
    fiftyMegabytes ??= Buffer.concat([
      Buffer.from('{"id":"1","pad":"'),
      Buffer.alloc(50 * 1024 * 1024, 'x'),
      Buffer.from('"}'),
    ]);
    return fiftyMegabytes;
  };

  /** One scripted answer: what the stand-in sends to every request, and what a call then comes to. */
  type Scripted = {
    name: string;
    answer(): FakeResponse;
    /** The failure of each call, without its route. `why` is left out where it differs from call to call. */
    comes: Record<string, unknown>;
  };

  const ANSWERS: readonly Scripted[] = [
    {
      name: 'a rate limit that asks for no wait at all',
      answer: () => answers.rateLimited({ retryAfter: 0, bucket: 'abcd1234', now: NOW }),
      comes: {
        kind: 'rate_limited',
        retryAfterMs: 0,
        scope: 'user',
        bucket: 'abcd1234',
        message: 'You are being rate limited.',
      },
    },
    {
      name: 'a failure of the server',
      answer: () => answers.serverError(500),
      comes: { kind: 'refused', status: 500, code: 0, message: '500: Internal Server Error' },
    },
    {
      name: 'a gateway that is not available',
      answer: () => answers.notJson(502),
      comes: { kind: 'unreadable', status: 502, why: 'not_json' },
    },
    {
      name: 'a page that is no JSON under a status of success',
      answer: () => answers.notJson(200, '<html>welcome to the network of this hotel</html>'),
      comes: { kind: 'unreadable', status: 200 },
    },
    {
      name: 'a connection that is reset',
      answer: () => answers.reset(),
      comes: { kind: 'no_answer', why: 'network' },
    },
    { name: NEVER, answer: () => answers.hang(), comes: { kind: 'no_answer', why: 'timeout' } },
    {
      name: 'a refused token',
      answer: () => answers.json(401, { message: '401: Unauthorized', code: 0 }),
      comes: { kind: 'refused', status: 401, code: 0, message: '401: Unauthorized' },
    },
    {
      name: 'a redirect to another place of the same host',
      answer: () => answers.redirect('/api/v10/users/@me', 307),
      comes: { kind: 'unreadable', status: 307, why: 'unexpected_status' },
    },
    {
      name: 'a redirect to another host',
      answer: () => answers.redirect(ELSEWHERE, 308),
      comes: { kind: 'unreadable', status: 308, why: 'unexpected_status' },
    },
    {
      name: 'an answer that is cut',
      answer: () => answers.cut(answers.json(200, { id: IDS.bot }), 3),
      comes: { kind: 'no_answer', why: 'network' },
    },
    {
      name: TOO_MUCH,
      answer: () => ({ status: 200, headers: { 'content-type': 'application/json' }, bytes: large() }),
      comes: { kind: 'unreadable', status: 200, why: 'too_large' },
    },
    {
      // What `fetch` would ask for a second time by itself.
      name: 'a server that says the request was not meant for it',
      answer: () => answers.json(421, { message: '421: Misdirected Request', code: 0 }),
      comes: { kind: 'unreadable', status: 421, why: 'unexpected_status' },
    },
  ];

  type Made = (rest: DiscordRest, options: CallOptions) => Promise<RestResult<unknown>>;

  /** Every call of the client, with the route of the stand-in its one request belongs to. */
  function everyCall(click: { id: string; token: string }): readonly (readonly [string, Made])[] {
    const message = { content: 'x', allowed_mentions: NO_MENTIONS };
    const file = { name: 'a.txt', data: 'text' };
    return [
      [ROUTES.currentUser, (rest, options) => rest.currentUser(options)],
      [ROUTES.currentApplication, (rest, options) => rest.currentApplication(options)],
      [ROUTES.gatewayBot, (rest, options) => rest.gatewayBot(options)],
      [ROUTES.currentUserGuilds, (rest, options) => rest.guilds(options)],
      [ROUTES.channel, (rest, options) => rest.channel(IDS.channel, options)],
      [ROUTES.createMessage, (rest, options) => rest.createMessage(IDS.channel, message, options)],
      [
        ROUTES.createMessage,
        (rest, options) => rest.createMessage(IDS.channel, message, { ...options, file }),
      ],
      [ROUTES.editMessage, (rest, options) => rest.editMessage(IDS.channel, NOWHERE, message, options)],
      [ROUTES.deleteMessage, (rest, options) => rest.deleteMessage(IDS.channel, NOWHERE, options)],
      [ROUTES.createReaction, (rest, options) => rest.addReaction(IDS.channel, NOWHERE, EYES, options)],
      [
        ROUTES.startThreadFromMessage,
        (rest, options) => rest.startThread(IDS.channel, NOWHERE, { name: 'a task' }, options),
      ],
      [ROUTES.modifyChannel, (rest, options) => rest.modifyThread(NOWHERE, { archived: false }, options)],
      [
        ROUTES.interactionCallback,
        (rest, options) => rest.answerInteraction(click.id, click.token, { kind: 'acknowledge' }, options),
      ],
    ];
  }

  it(
    'makes no second request after a 421 when another connection stands ready to take it',
    LIMIT,
    async (t) => {
      const { fake, rest } = await setup(t);
      // Calls at the same time leave several connections open, and a request that is made again
      // would leave on one of them at once.
      const first = await Promise.all(Array.from({ length: 4 }, () => rest.currentUser()));
      fake.handle(ROUTES.currentUser, () =>
        answers.json(421, { message: '421: Misdirected Request', code: 0 }),
      );

      const failures = [
        failureOf(await rest.currentUser()),
        failureOf(await rest.currentUser()),
        failureOf(await rest.currentUser()),
      ];
      await delay(60);
      await fake.barrier();

      assert.equal(
        first.every((result) => result.ok),
        true,
      );
      for (const failure of failures) {
        assert.deepEqual(failure, {
          route: ROUTE.currentUser,
          kind: 'unreadable',
          status: 421,
          why: 'unexpected_status',
        });
        assert.equal(chatErrorCodeOf(failure), 'unavailable');
      }
      assert.equal(fake.calls(ROUTES.currentUser).length, 4 + 3);
    },
  );

  it('is tried here with every call the client has', () => {
    const calls = everyCall({ id: NOWHERE, token: 'token' });
    const rest = createDiscordRest({
      token: () => BOT_TOKEN,
      logger: logBook().logger,
      baseUrl: 'http://127.0.0.1/api/v10',
    });
    // Every method of the client is in the list, and a message goes once alone and once with a file.
    assert.deepEqual([...new Set(calls.map(([route]) => route))].sort(), Object.values(ROUTE).sort());
    assert.equal(calls.length, Object.keys(rest).length + 1);
  });

  for (const scripted of ANSWERS) {
    it(`sends one request for each call, and no second one, after ${scripted.name}`, LIMIT, async (t) => {
      const { fake, rest } = await setup(t);
      const click = fake.owner.click(card(fake), 'approve:1');
      const calls = everyCall(click);
      fake.handle('*', () => scripted.answer());
      // Only a call that is never answered has to be given a time that is soon over.
      const options = scripted.name === NEVER ? { timeoutMs: 60 } : {};

      const failures: RestFailure[] = [];
      for (const [route, make] of calls) {
        // The time of a call is kept: none goes on for longer than it was given.
        const { inTime, result } = await endsWithin(
          scripted.name === NEVER ? 5000 : 20_000,
          make(rest, options),
        );
        assert.equal(inTime, true, `the call of ${route} went on beyond its time`);
        failures.push(failureOf(result));
      }
      // Longer than any wait a client that tried again would allow itself here.
      await delay(60);
      await fake.barrier();

      for (const [index, failure] of failures.entries()) {
        const { route: _route, ...came } = failure as RestFailure & Record<string, unknown>;
        if (!('why' in scripted.comes)) delete came.why;
        assert.deepEqual(came, scripted.comes, calls[index]?.[0]);
        const said = `${JSON.stringify(failure)} ${describeFailure(failure)}`;
        assertNoToken(said, 'a failure');
        assert.equal(said.includes(click.token), false, 'the token of the click is in a failure');
      }
      const wanted = new Map<string, number>();
      for (const [route] of calls) wanted.set(route, (wanted.get(route) ?? 0) + 1);
      for (const [route, count] of wanted) {
        const sent = fake.calls(route).length;
        // On a machine that stood still the time of a call can be over before its request has left.
        if (scripted.name === NEVER) assert.equal(sent <= count, true, `${sent} requests of ${route}`);
        else assert.equal(sent, count, `${sent} requests of ${route}`);
      }
      assert.equal(
        fake.requests.length,
        [...wanted.keys()].reduce((sum, route) => sum + fake.calls(route).length, 0),
        'a request went to a place no call names',
      );
      assert.deepEqual(blockedConnections, [], 'a request went to another host');
      if (scripted.name === NEVER || scripted.name === TOO_MUCH) {
        // The connection is given up: the client does not wait for what will not or must not come.
        for (const request of fake.requests) {
          const abandoned = await fake.until(() => request.abandonedAt);
          assert.ok(abandoned !== undefined, `the connection of ${request.route} was kept`);
        }
      }
    });
  }
});

// ----------------------------------------------------------------------------- the time of a call

describe('Discord REST client: the time of a call', () => {
  /** A server that begins an answer and never ends it. */
  async function stalling(t: TestContext): Promise<string> {
    const server = http.createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' });
      response.write('{"id": "1');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v10`;
  }

  it('gives up as no answer when the time of the call is over', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);
    fake.script(ROUTES.currentUser, () => answers.hang());

    const started = performance.now();
    const { inTime, result } = await endsWithin(1000, rest.currentUser({ timeoutMs: 80 }));
    const took = performance.now() - started;

    const failure = failureOf(result);
    assert.deepEqual(failure, { route: ROUTE.currentUser, kind: 'no_answer', why: 'timeout' });
    assert.equal(chatErrorCodeOf(failure), 'unavailable');
    assert.ok(took >= 70, `gave up after ${took} ms`);
    assert.equal(inTime, true, 'a call of 80 milliseconds went on for more than a second');
    await fake.barrier();
    // On a machine that stood still the time can be over before the request has left.
    const [request] = fake.calls(ROUTES.currentUser);
    if (request !== undefined) {
      const abandoned = await fake.until(() => request.abandonedAt);
      assert.ok(abandoned !== undefined, 'the connection of the call was left open');
    }
  });

  it('gives a call the time of the client when the call names none', LIMIT, async (t) => {
    const { fake, rest } = await setup(t, { requestTimeoutMs: 80 });
    fake.script(ROUTES.channel, () => answers.hang());

    const started = performance.now();
    const { inTime, result } = await endsWithin(1000, rest.channel(IDS.channel));
    const took = performance.now() - started;

    assert.deepEqual(failureOf(result), { route: ROUTE.channel, kind: 'no_answer', why: 'timeout' });
    assert.ok(took >= 70, `gave up after ${took} ms`);
    assert.equal(inTime, true, 'a call of 80 milliseconds went on for more than a second');
  });

  it('lets the time of a call decide over the time of the client', LIMIT, async (t) => {
    const { fake, rest } = await setup(t, { requestTimeoutMs: 50 });
    const answer = fake.hold(ROUTES.currentUser);

    const pending = rest.currentUser({ timeoutMs: 10_000 });
    await fake.waitForCalls(ROUTES.currentUser);
    await delay(150);
    answer();

    assert.equal(valueFrom(await pending).id, IDS.bot);
  });

  it('counts the reading of the answer into the time of the call', LIMIT, async (t) => {
    const rest = createDiscordRest({
      token: () => BOT_TOKEN,
      logger: logBook().logger,
      baseUrl: await stalling(t),
    });

    const started = performance.now();
    const { inTime, result } = await endsWithin(1000, rest.currentUser({ timeoutMs: 80 }));
    const took = performance.now() - started;

    assert.deepEqual(failureOf(result), { route: ROUTE.currentUser, kind: 'no_answer', why: 'timeout' });
    assert.ok(took >= 70, `gave up after ${took} ms`);
    assert.equal(inTime, true, 'a call of 80 milliseconds went on for more than a second');
  });

  it(
    'ends a call its caller gives up while the answer is awaited, and closes its connection',
    LIMIT,
    async (t) => {
      const { fake, rest } = await setup(t);
      fake.script(ROUTES.currentUser, () => answers.hang());
      const caller = new AbortController();

      const pending = rest.currentUser({ signal: caller.signal, timeoutMs: 20_000 });
      await fake.waitForCalls(ROUTES.currentUser);
      caller.abort();
      const { inTime, result } = await endsWithin(5000, pending);

      const failure = failureOf(result);
      assert.deepEqual(failure, { route: ROUTE.currentUser, kind: 'no_answer', why: 'aborted' });
      assert.equal(chatErrorCodeOf(failure), 'unavailable');
      assert.equal(describeFailure(failure), 'GET /users/@me: no answer: the caller gave the call up');
      assert.equal(inTime, true, 'the call went on although its caller had given it up');
      const abandoned = await fake.until(() => fake.calls(ROUTES.currentUser)[0]?.abandonedAt);
      assert.ok(abandoned !== undefined, 'the connection of the call was left open');
    },
  );

  it('ends a call its caller gives up in the middle of the answer', LIMIT, async (t) => {
    const rest = createDiscordRest({
      token: () => BOT_TOKEN,
      logger: logBook().logger,
      baseUrl: await stalling(t),
    });
    const caller = new AbortController();

    const pending = rest.currentUser({ signal: caller.signal, timeoutMs: 20_000 });
    await delay(60);
    caller.abort();
    const { inTime, result } = await endsWithin(5000, pending);

    assert.deepEqual(failureOf(result), { route: ROUTE.currentUser, kind: 'no_answer', why: 'aborted' });
    assert.equal(inTime, true, 'the call went on although its caller had given it up');
  });

  it(
    'sends nothing for a call that was given up before it began, and does not ask for the token',
    LIMIT,
    async (t) => {
      const { fake, rest, tokenAsked } = await setup(t);
      const caller = new AbortController();
      caller.abort();

      const failure = failureOf(
        await rest.createMessage(IDS.channel, { content: 'x' }, { signal: caller.signal }),
      );
      await fake.barrier();

      assert.deepEqual(failure, { route: ROUTE.createMessage, kind: 'no_answer', why: 'aborted' });
      assert.equal(fake.requests.length, 0);
      assert.equal(tokenAsked(), 0);
    },
  );

  it('keeps the time of a call that can be given up, and answers one that is not', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);
    const caller = new AbortController();
    fake.script(ROUTES.channel, () => answers.hang());

    const user = valueFrom(await rest.currentUser({ signal: caller.signal }));
    const failure = failureOf(await rest.channel(IDS.channel, { signal: caller.signal, timeoutMs: 80 }));
    const none = valueFrom(await rest.currentUser({ signal: null as unknown as AbortSignal }));

    assert.equal(user.id, IDS.bot);
    assert.equal(none.id, IDS.bot);
    assert.deepEqual(failure, { route: ROUTE.channel, kind: 'no_answer', why: 'timeout' });
  });

  it('takes nothing but an AbortSignal for the signal of a call', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);

    for (const signal of [{}, { aborted: true }, 'now', 7, new AbortController()]) {
      const failure = failureOf(await rest.currentUser({ signal: signal as AbortSignal }));
      assert.deepEqual(failure, {
        route: ROUTE.currentUser,
        kind: 'invalid',
        what: 'the signal of the call is not an AbortSignal',
      });
    }
    await fake.barrier();

    assert.equal(fake.requests.length, 0);
  });

  it(
    'sends nothing for a call whose time is no whole number of milliseconds from 1 to 600000',
    LIMIT,
    async (t) => {
      const { fake, rest, tokenAsked } = await setup(t);

      for (const timeoutMs of [0, -1, 1.5, 600_001, Number.NaN, Number.POSITIVE_INFINITY, '50', {}]) {
        const failure = failureOf(await rest.currentUser({ timeoutMs: timeoutMs as number }));
        assert.deepEqual(failure, {
          route: ROUTE.currentUser,
          kind: 'invalid',
          what: 'the time of the call is not a whole number of milliseconds from 1 to 600000',
        });
        assert.equal(chatErrorCodeOf(failure), 'rejected');
      }
      await fake.barrier();

      assert.equal(fake.requests.length, 0);
      assert.equal(tokenAsked(), 0);
    },
  );

  it('gives every call a time of its own, by the name of that call', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);
    const none = { timeoutMs: 0 };

    const results = [
      await rest.currentUser(none),
      await rest.currentApplication(none),
      await rest.gatewayBot(none),
      await rest.guilds(none),
      await rest.channel(IDS.channel, none),
      await rest.createMessage(IDS.channel, { content: 'x' }, none),
      await rest.editMessage(IDS.channel, NOWHERE, { content: 'x' }, none),
      await rest.deleteMessage(IDS.channel, NOWHERE, none),
      await rest.addReaction(IDS.channel, NOWHERE, EYES, none),
      await rest.startThread(IDS.channel, NOWHERE, { name: 'a task' }, none),
      await rest.modifyThread(NOWHERE, { archived: true }, none),
      await rest.answerInteraction(NOWHERE, 'token', { kind: 'acknowledge' }, none),
    ];
    await fake.barrier();

    const what = 'the time of the call is not a whole number of milliseconds from 1 to 600000';
    assert.deepEqual(
      results,
      Object.values(ROUTE).map((route) => ({ ok: false, failure: { route, kind: 'invalid', what } })),
    );
    assert.equal(fake.requests.length, 0);
  });

  it('cannot be made with a time for its calls that is none', () => {
    for (const requestTimeoutMs of [
      0,
      -1,
      1.5,
      600_001,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '50' as unknown as number,
    ]) {
      assert.throws(
        () => createDiscordRest({ token: () => BOT_TOKEN, logger: logBook().logger, requestTimeoutMs }),
        /requestTimeoutMs must be a whole number of milliseconds from 1 to 600000/,
      );
    }
  });
});

// ----------------------------------------------------------------------------- the token

describe('Discord REST client: the token', () => {
  it('is asked for once for each request that carries it, and not before', LIMIT, async (t) => {
    const { fake, rest, tokenAsked } = await setup(t);
    const click = fake.owner.click(card(fake), 'approve:1');
    const held = fake.hold(ROUTES.currentUser);

    assert.equal(tokenAsked(), 0);
    const pending = rest.currentUser();
    await fake.waitForCalls(ROUTES.currentUser);
    assert.equal(tokenAsked(), 1);
    held();
    valueFrom(await pending);
    valueFrom(await rest.channel(IDS.channel));
    assert.equal(tokenAsked(), 2);
    valueFrom(await rest.answerInteraction(click.id, click.token, { kind: 'acknowledge' }));
    assert.equal(tokenAsked(), 2);
    failureOf(await rest.channel('not an id'));
    assert.equal(tokenAsked(), 2);
  });

  it('is the one the function returns at that moment, not one of an earlier call', LIMIT, async (t) => {
    let token = 'the-token-before-it-was-reset';
    const { fake, rest } = await setup(t, { token: () => token });

    const before = failureOf(await rest.currentUser());
    token = BOT_TOKEN;
    const user = valueFrom(await rest.currentUser());

    assert.equal(before.kind === 'refused' ? before.status : 0, 401);
    assert.equal(user.id, IDS.bot);
    assert.deepEqual(
      fake.calls(ROUTES.currentUser).map((request) => request.tokenKind),
      ['other', 'bot'],
    );
  });

  it(
    'ends a call before anything is sent when the function throws, and passes on nothing of what it threw',
    LIMIT,
    async (t) => {
      const { fake, rest } = await setup(t, {
        token: () => {
          throw new Error(`cannot read the token ${BOT_TOKEN} ${MARKER}`);
        },
      });

      const failure = failureOf(await rest.currentUser());
      await fake.barrier();

      assert.deepEqual(failure, { route: ROUTE.currentUser, kind: 'no_token' });
      assert.equal(chatErrorCodeOf(failure), 'unauthorized');
      assert.equal(
        describeFailure(failure),
        'GET /users/@me: not sent: there is no bot token that can be sent',
      );
      assert.equal(fake.requests.length, 0);
    },
  );

  it(
    'ends a call before anything is sent when what the function returns cannot stand in a header',
    LIMIT,
    async (t) => {
      const unusable: unknown[] = [
        '',
        ' ',
        `Bot ${BOT_TOKEN}`,
        `${BOT_TOKEN}\n`,
        `${BOT_TOKEN}\r\nX-Injected: 1`,
        'tokén',
        undefined,
        null,
        7,
        { token: BOT_TOKEN },
      ];
      let next: unknown;
      const { fake, rest } = await setup(t, { token: () => next as string });

      for (const token of unusable) {
        next = token;
        const failure = failureOf(await rest.gatewayBot());
        assert.deepEqual(failure, { route: ROUTE.gatewayBot, kind: 'no_token' }, JSON.stringify(token));
      }
      await fake.barrier();

      assert.equal(fake.requests.length, 0);
    },
  );

  it('still answers a click without a token of the bot', LIMIT, async (t) => {
    const { fake, rest } = await setup(t, {
      token: () => {
        throw new Error('no token');
      },
    });
    const click = fake.owner.click(card(fake), 'approve:1');

    const result = await rest.answerInteraction(click.id, click.token, { kind: 'acknowledge' });

    assert.deepEqual(result, { ok: true, value: undefined });
  });

  it('must be handed in as a function, and a client made with anything else repeats nothing of it', () => {
    for (const token of [BOT_TOKEN, undefined, null, { token: BOT_TOKEN }]) {
      assert.throws(
        () => createDiscordRest({ token: token as unknown as () => string, logger: logBook().logger }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.equal(error.message, 'the bot token is handed in as a function that returns it');
          assertNoToken(`${error.message} ${String(error.stack)} ${JSON.stringify(error)}`, 'the error');
          assert.equal(error.cause, undefined);
          return true;
        },
      );
    }
  });

  it('is in no failure, also when an answer repeats it or a part of it', LIMIT, async (t) => {
    const { fake, rest, results } = await setup(t);
    const echo = `the header said Bot ${BOT_TOKEN}; its parts are ${BOT_TOKEN_PARTS.join(' and ')}`;
    fake.script(ROUTES.currentUser, () => answers.json(403, { code: 50001, message: echo }));
    fake.script(ROUTES.currentUser, () =>
      answers.json(400, {
        code: 50035,
        message: 'Invalid Form Body',
        errors: { [BOT_TOKEN]: { _errors: [{ code: BOT_TOKEN_PARTS[2] }] } },
      }),
    );
    fake.script(ROUTES.currentUser, () => ({
      status: 429,
      json: { message: echo, retry_after: 1 },
      headers: { 'x-ratelimit-bucket': BOT_TOKEN, 'x-ratelimit-scope': 'user' },
    }));
    fake.script(ROUTES.currentUser, () => answers.notJson(502, echo));
    fake.script(ROUTES.currentUser, () => answers.redirect(`/elsewhere?token=${BOT_TOKEN}`));

    const failures = [
      failureOf(await rest.currentUser()),
      failureOf(await rest.currentUser()),
      failureOf(await rest.currentUser()),
      failureOf(await rest.currentUser()),
      failureOf(await rest.currentUser()),
    ];

    assert.deepEqual(failures[0], {
      route: ROUTE.currentUser,
      kind: 'refused',
      status: 403,
      code: 50001,
      message: 'the header said Bot [redacted]; its parts are [redacted] and [redacted] and [redacted]',
    });
    assert.deepEqual(failures[1], {
      route: ROUTE.currentUser,
      kind: 'refused',
      status: 400,
      code: 50035,
      message: 'Invalid Form Body',
      detail: '[redacted]: [redacted]',
    });
    assert.deepEqual(failures[2], {
      route: ROUTE.currentUser,
      kind: 'rate_limited',
      retryAfterMs: 1000,
      scope: 'user',
      bucket: '[redacted]',
      message: 'the header said Bot [redacted]; its parts are [redacted] and [redacted] and [redacted]',
    });
    assertNoToken(failures.map((failure) => describeFailure(failure)).join('\n'), 'the line of a failure');
    assert.equal(results.length, 5);
  });

  it('keeps the token of a click out of a failure as well', LIMIT, async (t) => {
    const { fake, rest } = await setup(t);
    const click = fake.owner.click(card(fake), 'approve:1');
    fake.script(ROUTES.interactionCallback, () =>
      answers.json(404, { code: 10062, message: `Unknown interaction ${click.token}` }),
    );

    const failure = failureOf(await rest.answerInteraction(click.id, click.token, { kind: 'acknowledge' }));

    assert.deepEqual(failure, {
      route: ROUTE.answerInteraction,
      kind: 'refused',
      status: 404,
      code: 10062,
      message: 'Unknown interaction [redacted]',
    });
    assert.equal(`${JSON.stringify(failure)} ${describeFailure(failure)}`.includes(click.token), false);
  });

  it(
    'is in nothing the client logs, resolves with or sends outside its header, through every call and every failure',
    LIMIT,
    async (t) => {
      const { fake, rest, lines, results } = await setup(t);
      const asked = fake.owner.post(IDS.channel, 'please do this');
      const id = card(fake);
      const click = fake.owner.click(id, 'approve:1');

      await rest.currentUser();
      await rest.currentApplication();
      await rest.gatewayBot();
      await rest.guilds();
      await rest.channel(IDS.channel);
      await rest.createMessage(IDS.channel, { content: 'x', allowed_mentions: NO_MENTIONS });
      await rest.createMessage(IDS.channel, { content: 'y' }, { file: { name: 'a.txt', data: 'text' } });
      await rest.editMessage(IDS.channel, id, { content: 'z', allowed_mentions: NO_MENTIONS });
      await rest.addReaction(IDS.channel, asked.id, EYES);
      await rest.startThread(IDS.channel, asked.id, { name: 'a task' });
      await rest.modifyThread(asked.id, { archived: true });
      await rest.answerInteraction(click.id, click.token, { kind: 'acknowledge' });
      await rest.deleteMessage(IDS.channel, id);
      const succeeded = results.length;
      for (const answer of [
        () => answers.error(403, 50013),
        () => answers.error(404, 10003),
        () => answers.json(401, { message: '401: Unauthorized', code: 0 }),
        () => answers.rateLimited({ retryAfter: 0.01 }),
        () => answers.serverError(500),
        () => answers.notJson(502),
        () => answers.redirect('/api/v10/users/@me'),
        () => answers.reset(),
        () => answers.cut(answers.json(200, { id: IDS.bot }), 2),
        () => answers.json(200, { id: IDS.bot, pad: 'x'.repeat(MAX_ANSWER_BYTES) }),
      ]) {
        fake.script(ROUTES.currentUser, answer);
        await rest.currentUser();
      }
      fake.script(ROUTES.currentUser, () => answers.hang());
      await rest.currentUser({ timeoutMs: 100 });
      await rest.channel(`${MARKER}`);

      assert.equal(succeeded, 13);
      assert.equal(results.length, 25);
      assert.equal(
        results.slice(0, 13).every((result) => (result as RestResult<unknown>).ok),
        true,
      );
      assert.equal(
        results.slice(13).some((result) => (result as RestResult<unknown>).ok),
        false,
      );
      assert.deepEqual(lines, []);
      // The teardown of this test looks for the token in all of it.
    },
  );
});

// ----------------------------------------------------------------------------- addresses

describe('Discord REST client: addresses', () => {
  it('cannot be made for a base that would carry the token unencrypted to another host, or that is no base', () => {
    let asked = 0;
    const options = {
      token: (): string => {
        asked += 1;
        return BOT_TOKEN;
      },
      logger: logBook().logger,
    };
    const refused: readonly (readonly [baseUrl: string, problem: RegExp])[] = [
      ['http://discord.com/api/v10', /must use https/],
      ['http://192.0.2.1/api/v10', /must use https/],
      ['http://127.0.0.2:8080/api/v10', /must use https/],
      ['http://[2001:db8::1]/api/v10', /must use https/],
      ['ws://127.0.0.1:8080/api/v10', /must use https/],
      ['wss://gateway.discord.gg/', /must use https/],
      ['file:///api/v10', /must use https/],
      ['discord.com/api/v10', /is not an address/],
      [`https://bot:${MARKER}@discord.com/api/v10`, /must not hold a user name or a password/],
      [`https://${MARKER}@discord.com/api/v10`, /must not hold a user name or a password/],
      [`http://${MARKER}@127.0.0.1:8080/api/v10`, /must not hold a user name or a password/],
      [`https://discord.com/api/v10?token=${MARKER}`, /must not hold a query or a fragment/],
    ];
    for (const [baseUrl, problem] of refused) {
      assert.throws(
        () => createDiscordRest({ ...options, baseUrl }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, problem);
          assert.equal(error.message.includes(MARKER), false);
          return true;
        },
        baseUrl,
      );
    }
    assert.equal(asked, 0);
    assert.deepEqual(blockedConnections, []);
  });

  it('cannot be made with a User-Agent that is not of the form Discord asks for', () => {
    for (const userAgent of ['bridge/1.0', '', 'DiscordBot (https://example.com/bot, 1)\r\nX-Injected: 1']) {
      assert.throws(
        () => createDiscordRest({ token: () => BOT_TOKEN, logger: logBook().logger, userAgent }),
        /the User-Agent must have the form "DiscordBot \(<address>, <version>\)"/,
      );
    }
  });

  it(
    'cannot leave the machine: the loopback guard of this file sees its requests and refuses other hosts',
    LIMIT,
    async () => {
      const rest = createDiscordRest({
        token: () => BOT_TOKEN,
        logger: logBook().logger,
        // TEST-NET-1, reserved for documentation: even without the guard nothing real is there.
        baseUrl: 'https://192.0.2.1/api/v10',
      });

      const failure = failureOf(await rest.createMessage(IDS.channel, { content: 'must not leave' }));

      assert.deepEqual(failure, { route: ROUTE.createMessage, kind: 'no_answer', why: 'network' });
      assert.deepEqual(blockedConnections.splice(0), [{ host: '192.0.2.1', port: 443 }]);
      assertNoToken(`${JSON.stringify(failure)} ${describeFailure(failure)}`, 'the failure');
    },
  );
});

// ----------------------------------------------------------------------------- never rejects

describe('Discord REST client: a call never rejects', () => {
  it(
    'resolves with a failure for what cannot be a request, sends nothing, and repeats nothing of it',
    LIMIT,
    async (t) => {
      const { fake, rest, tokenAsked } = await setup(t);
      const throwing = {
        get content(): string {
          throw new Error(MARKER);
        },
      };
      const circular: Record<string, unknown> = { content: MARKER };
      circular.self = circular;
      const nothing = undefined as unknown as string;

      const attempts: readonly (readonly [call: Promise<RestResult<unknown>>, what: string])[] = [
        [rest.channel(`../${MARKER}`), 'the channel id is not an id'],
        [rest.channel(nothing), 'the channel id is not an id'],
        [
          rest.createMessage(IDS.channel, nothing as unknown as MessageBody),
          'the message is not a JSON object',
        ],
        [rest.createMessage(IDS.channel, circular), 'the body cannot be written as JSON'],
        [rest.createMessage(IDS.channel, throwing), 'the body cannot be written as JSON'],
        [
          rest.createMessage(IDS.channel, throwing, { file: { name: 'a.txt', data: 'text' } }),
          'the request cannot be built from what the call was handed',
        ],
        [
          rest.createMessage(IDS.channel, { content: 'x' }, { file: { name: '', data: MARKER } }),
          'the file has no name',
        ],
        [rest.editMessage(IDS.channel, `1/${MARKER}`, {}), 'the message id is not an id'],
        [rest.deleteMessage(`${MARKER}`, NOWHERE), 'the channel id is not an id'],
        [rest.addReaction(IDS.channel, NOWHERE, '..'), 'the emoji cannot stand in an address'],
        [
          rest.startThread(IDS.channel, NOWHERE, nothing as unknown as { name: string }),
          'the name of the thread is not a text, or is empty',
        ],
        [rest.modifyThread(NOWHERE, {}), 'a thread is changed by archived or locked, each true or false'],
        [
          rest.answerInteraction(NOWHERE, `\ud800${MARKER}`, { kind: 'acknowledge' }),
          'the token of the click cannot stand in an address',
        ],
        [
          rest.answerInteraction(NOWHERE, 'token', nothing as unknown as { kind: 'acknowledge' }),
          'the answer to the click is none of acknowledge, update and ephemeral',
        ],
        [
          rest.answerInteraction(NOWHERE, 'token', { kind: 'ephemeral', message: throwing }),
          'the request cannot be built from what the call was handed',
        ],
      ];
      for (const [call, what] of attempts) {
        const failure = failureOf(await call);
        assert.equal(failure.kind === 'invalid' ? failure.what : failure.kind, what);
        assert.equal(chatErrorCodeOf(failure), 'rejected');
        assert.equal(`${JSON.stringify(failure)} ${describeFailure(failure)}`.includes(MARKER), false);
      }
      await fake.barrier();

      assert.equal(fake.requests.length, 0);
      assert.equal(tokenAsked(), 0);
    },
  );

  it('takes options that are none for no options', LIMIT, async (t) => {
    const { rest } = await setup(t);
    const none = null as unknown as undefined;

    assert.equal(valueFrom(await rest.currentUser(none)).id, IDS.bot);
    assert.equal(valueFrom(await rest.channel(IDS.channel, none)).id, IDS.channel);
    assert.equal(
      valueFrom(await rest.createMessage(IDS.channel, { content: 'x' }, none)).channel_id,
      IDS.channel,
    );
  });
});

// ----------------------------------------------------------------------------- the ceiling

describe('Discord REST client: the ceiling on refused requests', () => {
  /** Answers of the kinds Discord counts toward a block of the address, in turn. */
  const COUNTED: readonly (() => FakeResponse)[] = [
    () => answers.json(401, { message: '401: Unauthorized', code: 0 }),
    () => answers.error(403, 50013),
    () => answers.rateLimited({ scope: 'user', retryAfter: 0 }),
    () => answers.rateLimited({ scope: 'global', retryAfter: 0 }),
    () => answers.notJson(403, 'error code: 1020'),
  ];
  /** Answers Discord does not count. */
  const NOT_COUNTED: readonly (() => FakeResponse)[] = [
    () => answers.error(404, 10003),
    () => answers.error(400, 50035),
    () => answers.serverError(500),
    () => answers.rateLimited({ scope: 'shared', retryAfter: 0 }),
    () => answers.notJson(502),
    () => answers.redirect('/api/v10/users/@me'),
  ];
  const HELD_BACK = { kind: 'no_answer', why: 'held_back' } as const;

  let fake: FakeDiscord;
  let rest: DiscordRest;
  let clock = NOW;
  let tokenAsked = 0;
  const lines: LogLine[] = [];
  /** What was seen at each step of the one run all tests of this suite look at. */
  const seen: {
    belowTheCeiling?: { sent: number; logged: number; nextCall: RestResult<unknown> };
    thousandth?: RestResult<unknown>;
    held?: {
      results: RestResult<unknown>[];
      sent: number;
      sentBefore: number;
      asked: number;
      askedBefore: number;
    };
    anotherClient?: RestResult<unknown>;
    stillHeld?: { result: RestResult<unknown>; logged: number };
    afterTenMinutes?: { first: RestResult<unknown>; last: RestResult<unknown>; logged: number };
    heldAgain?: { results: RestResult<unknown>[]; logged: number };
  } = {};

  /** Make `count` calls that are answered by `kinds` in turn, a few at a time. */
  async function refuse(count: number, kinds: readonly (() => FakeResponse)[]): Promise<void> {
    let answered = 0;
    const off = fake.handle(ROUTES.currentUser, () => {
      answered += 1;
      return (kinds[answered % kinds.length] as () => FakeResponse)();
    });
    for (let made = 0; made < count; made += 25) {
      const batch = Math.min(25, count - made);
      const results = await Promise.all(Array.from({ length: batch }, () => rest.currentUser()));
      assert.equal(
        results.some((result) => result.ok),
        false,
        'a call that was to be refused succeeded',
      );
    }
    off();
  }

  before(async () => {
    fake = await new FakeDiscord({ now: () => NOW }).start();
    const click = fake.owner.click(card(fake), 'approve:1');
    rest = createDiscordRest({
      token: () => {
        tokenAsked += 1;
        return BOT_TOKEN;
      },
      // A logger that fails after it has taken a line: the client has to live with it.
      logger: {
        info: (message) => void lines.push({ level: 'info', message }),
        warn: (message) => void lines.push({ level: 'warn', message }),
        error: (message, fields) => {
          lines.push(
            fields === undefined ? { level: 'error', message } : { level: 'error', message, fields },
          );
          throw new Error('the log is full');
        },
      },
      baseUrl: fake.apiUrl,
      now: () => clock,
    });

    // 999 answers that count, half of them five minutes after the others, and many that do not.
    await refuse(500, COUNTED);
    clock += 300_000;
    await refuse(499, COUNTED);
    await refuse(60, NOT_COUNTED);
    const nextCall = await rest.currentUser();
    seen.belowTheCeiling = { sent: fake.requests.length, logged: lines.length, nextCall };

    // The thousandth, whose body never arrives whole.
    fake.script(ROUTES.currentUser, () => answers.cut(answers.error(403, 50013), 3));
    seen.thousandth = await rest.currentUser();

    const sentBefore = fake.requests.length;
    const askedBefore = tokenAsked;
    const results = [
      await rest.currentUser(),
      await rest.createMessage(IDS.channel, { content: 'x', allowed_mentions: NO_MENTIONS }),
      await rest.answerInteraction(click.id, click.token, { kind: 'acknowledge' }),
    ];
    await fake.barrier();
    seen.held = { results, sent: fake.requests.length, sentBefore, asked: tokenAsked, askedBefore };
    const another = createDiscordRest({
      token: () => BOT_TOKEN,
      logger: logBook().logger,
      baseUrl: fake.apiUrl,
    });
    seen.anotherClient = await another.currentUser();

    // One millisecond before the first 500 are ten minutes old.
    clock += 299_999;
    seen.stillHeld = { result: await rest.channel(IDS.channel), logged: lines.length };

    // Ten minutes after the first 500: the other 500 still count.
    clock += 1;
    const first = await rest.currentUser();
    await refuse(499, COUNTED);
    const last = await rest.channel(IDS.channel);
    seen.afterTenMinutes = { first, last, logged: lines.length };

    // The next one that counts is the thousandth again.
    await refuse(1, COUNTED);
    seen.heldAgain = { results: [await rest.currentUser(), await rest.currentUser()], logged: lines.length };
  });

  after(async () => {
    await fake.stop();
    assert.deepEqual(fake.failures, [], 'the stand-in itself failed');
    assertNoToken(JSON.stringify(lines), 'a log line');
  });

  it('sends as long as fewer than 1,000 of its requests were refused within ten minutes', LIMIT, () => {
    assert.equal(seen.belowTheCeiling?.sent, 500 + 499 + 60 + 1);
    assert.equal(seen.belowTheCeiling?.logged, 0);
    assert.equal(seen.belowTheCeiling?.nextCall.ok, true);
  });

  it('counts a refusal whose body never arrived whole: Discord counted it too', LIMIT, () => {
    assert.deepEqual(seen.thousandth, {
      ok: false,
      failure: { route: ROUTE.currentUser, kind: 'no_answer', why: 'network' },
    });
    assert.equal(seen.held?.results[0]?.ok, false);
  });

  it('sends nothing more at 1,000: every call ends as held back, whatever it is', LIMIT, () => {
    assert.deepEqual(seen.held?.results, [
      { ok: false, failure: { route: ROUTE.currentUser, ...HELD_BACK } },
      { ok: false, failure: { route: ROUTE.createMessage, ...HELD_BACK } },
      { ok: false, failure: { route: ROUTE.answerInteraction, ...HELD_BACK } },
    ]);
    assert.equal(seen.held?.sent, seen.held?.sentBefore);
    assert.equal(seen.held?.asked, seen.held?.askedBefore);
    const failure = failureOf(seen.held?.results[0] as RestResult<unknown>);
    assert.equal(chatErrorCodeOf(failure), 'unavailable');
    assert.equal(
      describeFailure(failure),
      'GET /users/@me: not sent: too many requests were refused within ten minutes',
    );
  });

  it('counts for itself: another client of the same process is not held back with it', LIMIT, () => {
    assert.equal(seen.anotherClient?.ok, true);
  });

  it('says so once when it begins to hold back, and a logger that fails changes nothing', LIMIT, () => {
    assert.deepEqual(lines[0], {
      level: 'error',
      message: 'discord: no request is sent for now: too many were answered 401, 403 or 429',
      fields: { refused: INVALID_REQUEST_CEILING, withinMs: INVALID_REQUEST_WINDOW_MS },
    });
    assert.equal(seen.stillHeld?.logged, 1);
  });

  it('holds back until the oldest of the thousand is ten minutes old, to the millisecond', LIMIT, () => {
    assert.deepEqual(seen.stillHeld?.result, { ok: false, failure: { route: ROUTE.channel, ...HELD_BACK } });
    assert.equal(seen.afterTenMinutes?.first.ok, true);
  });

  it('counts on from what is still younger than ten minutes', LIMIT, () => {
    // 500 of the first thousand and 499 new ones: one below the ceiling, and nothing more was said.
    assert.equal(seen.afterTenMinutes?.last.ok, true);
    assert.equal(seen.afterTenMinutes?.logged, 1);
  });

  it('holds back again at the next thousand, and says so once more', LIMIT, () => {
    assert.deepEqual(seen.heldAgain?.results, [
      { ok: false, failure: { route: ROUTE.currentUser, ...HELD_BACK } },
      { ok: false, failure: { route: ROUTE.currentUser, ...HELD_BACK } },
    ]);
    assert.equal(seen.heldAgain?.logged, 2);
    assert.deepEqual(lines[1], lines[0]);
    assert.equal(lines.length, 2);
  });
});

// ----------------------------------------------------------------------------- a process

// A real process that makes calls of every outcome and then does nothing more. Whether the client
// left a handle behind shows in the only way that matters: the process ends, or it does not.
const CHILD_SCRIPT = `
import { writeSync } from 'node:fs';
const [restUrl, protocolUrl, guardUrl, apiUrl, channel, message] = process.argv.slice(1);
const WATCHED = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT', 'uncaughtException', 'unhandledRejection', 'exit', 'beforeExit'];
const listeners = () => Object.fromEntries(WATCHED.map((name) => [name, process.listenerCount(name)]));
const before = listeners();
// If the test process dies, nobody is left to kill this one. The timer does not keep the process
// alive, so it does not hide a handle the client left behind.
setTimeout(() => process.exit(3), 30_000).unref();
const { createDiscordRest } = await import(restUrl);
const { BOT_TOKEN } = await import(protocolUrl);
const { blockedConnections, installLoopbackGuard } = await import(guardUrl);
installLoopbackGuard();
const afterImport = listeners();
const lines = [];
const note = (level) => (text, fields) => { lines.push({ level, text, fields }); };
const rest = createDiscordRest({
  token: () => BOT_TOKEN,
  logger: { info: note('info'), warn: note('warn'), error: note('error') },
  baseUrl: apiUrl,
});
const outcomes = [];
const made = async (call) => {
  const result = await call;
  outcomes.push(result.ok ? 'ok' : [result.failure.kind, result.failure.why ?? result.failure.status ?? ''].join(' ').trim());
};
await made(rest.currentUser());
await made(rest.createMessage(channel, { content: 'from a process', allowed_mentions: { parse: [] } }));
await made(rest.createMessage(channel, { content: 'with a file' }, { file: { name: 'a.txt', data: 'text' } }));
await made(rest.addReaction(channel, message, '\\u{1F440}'));
await made(rest.currentApplication());
await made(rest.gatewayBot({ timeoutMs: 100 }));
await made(rest.guilds());
await made(rest.channel(channel));
await made(rest.channel('not an id'));
await made(rest.startThread(channel, message, { name: 'a task' }));
await made(rest.deleteMessage(channel, message));
await made(rest.editMessage(channel, message, { content: 'gone by now' }));
writeSync(1, 'REPORT ' + JSON.stringify({ outcomes, lines, before, afterImport, afterCalls: listeners(), blocked: blockedConnections.length, at: Date.now() }) + '\\n');
`;

type ChildRun = {
  exit: { code: number | null; signal: NodeJS.Signals | null };
  timedOut: boolean;
  stdout: string;
  stderr: string;
  endedAt: number;
  groupGone: boolean;
};

/** Run the child with an allowlisted environment, a hard timeout and a process-group kill at the end. */
async function runChild(apiUrl: string, home: string, message: string): Promise<ChildRun> {
  const env = buildChildEnv({ path: `${dirname(process.execPath)}:/usr/bin:/bin`, home, tmpdir: home });
  const moduleUrl = (path: string): string => pathToFileURL(join(import.meta.dirname, path)).href;
  const args = [
    moduleUrl('../../src/adapters/discord-rest.ts'),
    moduleUrl('../fakes/fake-discord-protocol.ts'),
    moduleUrl('../fakes/loopback-guard.ts'),
    apiUrl,
    IDS.channel,
    message,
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
  }, 20_000);
  const exit = await new Promise<ChildRun['exit']>((resolve) => {
    child.on('close', (code, signal) => resolve({ code, signal }));
  });
  const endedAt = Date.now();
  clearTimeout(hardTimeout);
  killGroup();
  let groupGone = false;
  try {
    process.kill(-pid, 0);
  } catch {
    groupGone = true;
  }
  return { exit, timedOut, stdout, stderr, endedAt, groupGone };
}

describe('Discord REST client: a process that used it', () => {
  let fake: FakeDiscord;
  let home: string;
  let run: ChildRun;
  let report: {
    outcomes: string[];
    lines: unknown[];
    before: Record<string, number>;
    afterImport: Record<string, number>;
    afterCalls: Record<string, number>;
    blocked: number;
    at: number;
  };

  before(async () => {
    fake = await new FakeDiscord().start();
    const asked = fake.owner.post(IDS.channel, 'please do this');
    const mine = fake.world.person(IDS.bot).post(IDS.channel, 'on it');
    fake.script(ROUTES.currentApplication, () => answers.rateLimited({ retryAfter: 0 }));
    fake.script(ROUTES.gatewayBot, () => answers.hang());
    fake.script(ROUTES.currentUserGuilds, () => answers.reset());
    fake.script(ROUTES.channel, () =>
      answers.json(200, { id: IDS.channel, type: 0, pad: 'x'.repeat(MAX_ANSWER_BYTES) }),
    );
    // The answer `fetch` would ask for a second time.
    fake.script(ROUTES.startThreadFromMessage, () =>
      answers.json(421, { message: '421: Misdirected Request', code: 0 }),
    );
    // The reaction goes to the owner's message; the bot's own is deleted and then edited.
    fake.handle(ROUTES.createReaction, (request, next) =>
      request.params.message === mine.id ? next().then(() => answers.redirect(`/api/v10/elsewhere`)) : next(),
    );
    home = mkdtempSync(join(tmpdir(), 'bridge-discord-rest-'));
    run = await runChild(fake.apiUrl, home, mine.id);
    report = JSON.parse(run.stdout.replace(/^REPORT /, '') || '{}');
    assert.ok(asked.id !== mine.id);
  });

  after(async () => {
    await fake.stop();
    rmSync(home, { recursive: true, force: true });
    assert.deepEqual(fake.failures, []);
    assert.equal(run.groupGone, true, 'a process of the child was left running');
  });

  it('made its calls, each with the outcome the stand-in was set up for', LIMIT, () => {
    assert.deepEqual(run.exit, { code: 0, signal: null }, run.stderr);
    assert.deepEqual(report.outcomes, [
      'ok',
      'ok',
      'ok',
      'unreadable unexpected_status',
      'rate_limited',
      'no_answer timeout',
      'no_answer network',
      'unreadable too_large',
      'invalid',
      'unreadable unexpected_status',
      'ok',
      'refused 404',
    ]);
    // On a machine that stood still the time of the one call that is never answered can be over
    // before its request has left.
    assert.equal(fake.requests.filter((request) => request.route !== ROUTES.gatewayBot).length, 10);
    assert.equal(fake.calls(ROUTES.gatewayBot).length <= 1, true);
    assert.equal(report.blocked, 0);
  });

  it('ends on its own, at once, while the server it talked to is still there', LIMIT, () => {
    assert.equal(run.timedOut, false, `the process had to be killed\n${run.stderr}`);
    assert.deepEqual(run.exit, { code: 0, signal: null }, run.stderr);
    // A connection kept for the next call would hold a process for seconds if the client held on to it.
    assert.ok(run.endedAt - report.at < 3000, `the process went on for ${run.endedAt - report.at} ms`);
  });

  it('printed nothing, logged nothing and installed no signal or process handlers', LIMIT, () => {
    const printed = run.stdout.split('\n').filter((line) => line !== '');
    assert.equal(printed.length, 1, run.stdout);
    assert.equal(run.stderr, '');
    assert.deepEqual(report.lines, []);
    assert.deepEqual(report.afterImport, report.before);
    assert.deepEqual(report.afterCalls, report.before);
    assertNoToken(run.stdout, 'what the process printed');
  });
});
