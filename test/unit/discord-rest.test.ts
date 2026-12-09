import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import type {
  Answer,
  Built,
  Due,
  MessageBody,
  RestFailure,
  RestRequest,
} from '../../src/adapters/discord-rest-shape.ts';
import {
  chatErrorCodeOf,
  countsTowardBlock,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_REST_BASE,
  DEFAULT_USER_AGENT,
  DISCORD_ERROR_CODES,
  describeFailure,
  INVALID_REQUEST_CEILING,
  INVALID_REQUEST_WINDOW_MS,
  isRequestTimeout,
  isSendableToken,
  LONGEST_REQUEST_TIMEOUT_MS,
  MAX_ANSWER_BYTES,
  MISDIRECTED_STATUS,
  ROUTE,
  readAnswer,
  requests,
  resolveRestBase,
  resolveUserAgent,
  restBaseProblem,
  stillCounted,
  TEXT_LIMIT,
} from '../../src/adapters/discord-rest-shape.ts';
import type { ChatErrorCode } from '../../src/ports.ts';
import { BOT_TOKEN, BOT_TOKEN_PARTS, FIRST_MADE_ID, IDS, ROUTES } from '../fakes/fake-discord.ts';

// The pure part of the Discord REST client: what a call sends, what an answer comes to and what a
// failure means. Nothing here opens a connection; the shell is tested against the stand-in in
// test/contract/discord-rest.test.ts.

const CHANNEL = IDS.channel;
const MESSAGE = String(FIRST_MADE_ID);
const INTERACTION = String(FIRST_MADE_ID + 1n);
/** A token of a click as the stand-in makes one: a run of characters that mean nothing in an address. */
const CLICK_TOKEN = 'aW50ZXJhY3Rpb24-click_token';
const EYES = '\u{1F440}';
/** Planted in what a call is handed; nothing that is said about the call may repeat it. */
const MARKER = 'marker-4c1e-never-repeat';
/** The largest and the first too large number of digits an id has. */
const LONGEST_ID = `1${'0'.repeat(19)}`;
const TOO_LONG_ID = `1${'0'.repeat(20)}`;

// ----------------------------------------------------------------------------- helpers

function bytes(text: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(text);
}

function jsonBytes(value: unknown): Uint8Array<ArrayBuffer> {
  return bytes(JSON.stringify(value));
}

/** An answer as the shell hands one over. Headers are given, and asked for, by their names in small letters. */
function answer(
  status: number,
  body: Uint8Array | 'too_large' = new Uint8Array(0),
  headers: Record<string, string> = {},
): Answer {
  return { status, body, header: (name) => headers[name] ?? null };
}

/** The request a builder made; fails when it made none. */
function requestOf<D extends Due>(built: Built<D>): RestRequest<D> {
  if (!built.ok) assert.fail(`no request was built: ${JSON.stringify(built.failure)}`);
  return built.request;
}

/** Why a builder made no request; fails when it made one. */
function invalidOf(built: Built<Due>): { route: string; what: string } {
  if (built.ok) assert.fail(`a request was built: ${built.request.route} ${built.request.path}`);
  assert.equal(built.failure.kind, 'invalid');
  if (built.failure.kind !== 'invalid') assert.fail('not an invalid failure');
  return { route: built.failure.route, what: built.failure.what };
}

/** The JSON of a request's body. */
function bodyOf(request: RestRequest): unknown {
  assert.ok(request.body !== undefined, 'the request has no body');
  return JSON.parse(request.body.json);
}

/** What reading an answer came to, when it is a failure. */
function failureOf(result: { ok: true; value: unknown } | { ok: false; failure: RestFailure }): RestFailure {
  if (result.ok) assert.fail(`the answer was taken for a success: ${JSON.stringify(result.value)}`);
  return result.failure;
}

const USER = { route: 'GET /users/@me', due: 'user' } as const;
const NOTHING = { route: 'DELETE /channels/:channel/messages/:message', due: 'nothing' } as const;

function refused(status: number, code?: number): RestFailure {
  return code === undefined
    ? { route: USER.route, kind: 'refused', status }
    : { route: USER.route, kind: 'refused', status, code };
}

// ----------------------------------------------------------------------------- the numbers

describe('Discord REST shape: the numbers it stands on', () => {
  it("talks to version 10 of Discord's API unless it is told another base", () => {
    assert.equal(DEFAULT_REST_BASE, 'https://discord.com/api/v10');
    assert.equal(resolveRestBase(), 'https://discord.com/api/v10');
  });

  it('gives a call fifteen seconds unless told otherwise, and never more than ten minutes', () => {
    assert.equal(DEFAULT_REQUEST_TIMEOUT_MS, 15_000);
    assert.equal(LONGEST_REQUEST_TIMEOUT_MS, 600_000);
  });

  it('reads a mebibyte of an answer at most and passes on 200 characters of a text at most', () => {
    assert.equal(MAX_ANSWER_BYTES, 1024 * 1024);
    assert.equal(TEXT_LIMIT, 200);
  });

  it('stops at a tenth of what Discord allows an address: 1,000 refused requests in ten minutes', () => {
    assert.equal(INVALID_REQUEST_CEILING, 1000);
    assert.equal(INVALID_REQUEST_WINDOW_MS, 10 * 60 * 1000);
  });

  it('says of its sender what Discord asks for, and names nobody in it', () => {
    assert.equal(DEFAULT_USER_AGENT, 'DiscordBot (https://example.com/slack-agent-bridge, 0.0.0)');
    assert.match(DEFAULT_USER_AGENT, /^DiscordBot \(\S+, \S+\)$/);
    assert.equal(resolveUserAgent(), DEFAULT_USER_AGENT);
  });
});

// ----------------------------------------------------------------------------- addresses and options

describe('Discord REST shape: the REST base', () => {
  const ACCEPTED: readonly (readonly [given: string, base: string])[] = [
    ['https://discord.com/api/v10', 'https://discord.com/api/v10'],
    ['https://discord.com/api/v10/', 'https://discord.com/api/v10'],
    ['https://discord.com/api/v10///', 'https://discord.com/api/v10'],
    ['HTTPS://Discord.com/api/v10', 'https://discord.com/api/v10'],
    ['https://example.com', 'https://example.com'],
    ['https://example.com:8443/proxy/api/v10', 'https://example.com:8443/proxy/api/v10'],
    ['http://127.0.0.1:8080/api/v10', 'http://127.0.0.1:8080/api/v10'],
    ['http://localhost:8080/api/v10/', 'http://localhost:8080/api/v10'],
    ['http://[::1]:8080/api/v10', 'http://[::1]:8080/api/v10'],
  ];

  for (const [given, base] of ACCEPTED) {
    it(`takes ${given} and sends below ${base}`, () => {
      assert.equal(restBaseProblem(given), undefined);
      assert.equal(resolveRestBase(given), base);
    });
  }

  const HTTPS_ONLY = 'the REST base must use https; plain http is accepted for a loopback host only';
  const REFUSED: readonly (readonly [given: string, problem: string])[] = [
    ['', 'the REST base is not an address'],
    ['discord.com/api/v10', 'the REST base is not an address'],
    ['//discord.com/api/v10', 'the REST base is not an address'],
    ['http://discord.com/api/v10', HTTPS_ONLY],
    ['http://example.com/api/v10', HTTPS_ONLY],
    ['http://127.0.0.2:8080/api/v10', HTTPS_ONLY],
    ['http://0.0.0.0:8080/api/v10', HTTPS_ONLY],
    ['http://localhost.example.com/api/v10', HTTPS_ONLY],
    ['http://127.0.0.1.example.com/api/v10', HTTPS_ONLY],
    ['ws://127.0.0.1:8080/api/v10', HTTPS_ONLY],
    ['wss://gateway.discord.gg/', HTTPS_ONLY],
    ['ftp://discord.com/api/v10', HTTPS_ONLY],
    ['file:///api/v10', HTTPS_ONLY],
    [`https://user:${MARKER}@discord.com/api/v10`, 'the REST base must not hold a user name or a password'],
    [`https://${MARKER}@discord.com/api/v10`, 'the REST base must not hold a user name or a password'],
    [`http://${MARKER}@127.0.0.1:8080/api`, 'the REST base must not hold a user name or a password'],
    [`https://discord.com/api/v10?key=${MARKER}`, 'the REST base must not hold a query or a fragment'],
    [`https://discord.com/api/v10#${MARKER}`, 'the REST base must not hold a query or a fragment'],
  ];

  for (const [given, problem] of REFUSED) {
    it(`refuses ${given.replace(MARKER, '<secret>') || 'an empty text'}: ${problem}`, () => {
      assert.equal(restBaseProblem(given), problem);
      assert.throws(
        () => resolveRestBase(given),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.equal(error.message, problem);
          assert.equal(error.cause, undefined);
          return true;
        },
      );
    });
  }
});

describe('Discord REST shape: the options of a client', () => {
  it('takes a User-Agent of the form Discord asks for, with or without more behind it', () => {
    for (const userAgent of [
      'DiscordBot (https://example.com/bot, 1.2.3)',
      'DiscordBot (https://example.com/bot, 1.2.3) Node/26',
      'DiscordBot (bridge, 7)',
    ]) {
      assert.equal(resolveUserAgent(userAgent), userAgent);
    }
  });

  it('refuses a User-Agent of another form, or one that cannot stand in a header', () => {
    for (const userAgent of [
      '',
      'Mozilla/5.0',
      'DiscordBot',
      'DiscordBot (https://example.com/bot)',
      'DiscordBot (https://example.com/bot,1.2.3)',
      'DiscordBot (, 1.2.3)',
      'discordbot (https://example.com/bot, 1.2.3)',
      ' DiscordBot (https://example.com/bot, 1.2.3)',
      'DiscordBot (https://example.com/bot, 1.2.3)\r\nX-Other: 1',
      'DiscordBot (https://example.com/bot, 1.2.3) é',
      'DiscordBot (https://example.com/böt, 1.2.3)',
    ]) {
      assert.throws(() => resolveUserAgent(userAgent), /DiscordBot \(<address>, <version>\)/, userAgent);
    }
    assert.throws(() => resolveUserAgent(7 as unknown as string), /DiscordBot/);
  });

  it('takes a whole number of milliseconds from 1 to 600000 as the time of a call, and nothing else', () => {
    for (const time of [1, 2, 3000, 15_000, 599_999, 600_000])
      assert.equal(isRequestTimeout(time), true, `${time}`);
    for (const time of [
      0,
      -1,
      600_001,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '3000',
      null,
      undefined,
      {},
    ]) {
      assert.equal(isRequestTimeout(time), false, String(time));
    }
  });

  it('sends a token of visible ASCII characters, and nothing that would break a header', () => {
    assert.equal(isSendableToken(BOT_TOKEN), true);
    assert.equal(isSendableToken('a'), true);
    assert.equal(isSendableToken('!~'), true);
    for (const token of [
      '',
      ' ',
      `Bot ${BOT_TOKEN}`,
      `${BOT_TOKEN}\n`,
      `${BOT_TOKEN}\r\nX-Other: 1`,
      'tokén',
      'a\tb',
      'a\u007fb',
    ]) {
      assert.equal(isSendableToken(token), false, JSON.stringify(token));
    }
    for (const token of [undefined, null, 7, {}, [BOT_TOKEN], () => BOT_TOKEN]) {
      assert.equal(isSendableToken(token), false);
    }
  });
});

// ----------------------------------------------------------------------------- the request of each call

describe('Discord REST shape: the request of each call', () => {
  const MESSAGE_BODY = { content: 'on it', allowed_mentions: { parse: [] }, flags: 4 };

  type Row = {
    call: string;
    built: Built<Due>;
    route: string;
    method: string;
    path: string;
    due: Due;
    body?: unknown;
  };

  const ROWS: Row[] = [
    {
      call: 'currentUser',
      built: requests.currentUser(),
      route: ROUTES.currentUser,
      method: 'GET',
      path: '/users/@me',
      due: 'user',
    },
    {
      call: 'currentApplication',
      built: requests.currentApplication(),
      route: ROUTES.currentApplication,
      method: 'GET',
      path: '/applications/@me',
      due: 'application',
    },
    {
      call: 'gatewayBot',
      built: requests.gatewayBot(),
      route: ROUTES.gatewayBot,
      method: 'GET',
      path: '/gateway/bot',
      due: 'gateway',
    },
    {
      call: 'guilds',
      built: requests.guilds(),
      route: ROUTES.currentUserGuilds,
      method: 'GET',
      path: '/users/@me/guilds',
      due: 'guilds',
    },
    {
      call: 'channel',
      built: requests.channel(CHANNEL),
      route: ROUTES.channel,
      method: 'GET',
      path: `/channels/${CHANNEL}`,
      due: 'channel',
    },
    {
      call: 'createMessage',
      built: requests.createMessage(CHANNEL, MESSAGE_BODY),
      route: ROUTES.createMessage,
      method: 'POST',
      path: `/channels/${CHANNEL}/messages`,
      due: 'message',
      body: MESSAGE_BODY,
    },
    {
      call: 'editMessage',
      built: requests.editMessage(CHANNEL, MESSAGE, MESSAGE_BODY),
      route: ROUTES.editMessage,
      method: 'PATCH',
      path: `/channels/${CHANNEL}/messages/${MESSAGE}`,
      due: 'message',
      body: MESSAGE_BODY,
    },
    {
      call: 'deleteMessage',
      built: requests.deleteMessage(CHANNEL, MESSAGE),
      route: ROUTES.deleteMessage,
      method: 'DELETE',
      path: `/channels/${CHANNEL}/messages/${MESSAGE}`,
      due: 'nothing',
    },
    {
      call: 'addReaction',
      built: requests.addReaction(CHANNEL, MESSAGE, EYES),
      route: ROUTES.createReaction,
      method: 'PUT',
      path: `/channels/${CHANNEL}/messages/${MESSAGE}/reactions/%F0%9F%91%80/@me`,
      due: 'nothing',
    },
    {
      call: 'startThread',
      built: requests.startThread(CHANNEL, MESSAGE, { name: 'a task', autoArchiveMinutes: 10080 }),
      route: ROUTES.startThreadFromMessage,
      method: 'POST',
      path: `/channels/${CHANNEL}/messages/${MESSAGE}/threads`,
      due: 'channel',
      body: { name: 'a task', auto_archive_duration: 10080 },
    },
    {
      call: 'modifyThread',
      built: requests.modifyThread(MESSAGE, { archived: true, locked: false }),
      route: ROUTES.modifyChannel,
      method: 'PATCH',
      path: `/channels/${MESSAGE}`,
      due: 'channel',
      body: { archived: true, locked: false },
    },
    {
      call: 'answerInteraction',
      built: requests.answerInteraction(INTERACTION, CLICK_TOKEN, { kind: 'acknowledge' }),
      route: ROUTES.interactionCallback,
      method: 'POST',
      path: `/interactions/${INTERACTION}/${CLICK_TOKEN}/callback`,
      due: 'nothing',
      body: { type: 6 },
    },
  ];

  for (const row of ROWS) {
    it(`${row.call} is ${row.route}`, () => {
      const request = requestOf(row.built);
      assert.equal(request.route, row.route);
      assert.equal(request.method, row.method);
      assert.equal(request.path, row.path);
      assert.equal(request.due, row.due);
      if (row.body === undefined) assert.equal(request.body, undefined);
      else assert.deepEqual(bodyOf(request), row.body);
      assert.equal(request.body?.file, undefined);
    });
  }

  it('has a builder for every route it names, and names each call as the stand-in does', () => {
    assert.deepEqual(Object.keys(requests).sort(), Object.keys(ROUTE).sort());
    assert.deepEqual(ROWS.map((row) => row.call).sort(), Object.keys(ROUTE).sort());
    for (const row of ROWS) {
      assert.equal(ROUTE[row.call as keyof typeof ROUTE], row.route, row.call);
    }
  });

  it("sends the bot's token with every request but the answer to a click", () => {
    for (const row of ROWS) {
      assert.equal(requestOf(row.built).authorized, row.call !== 'answerInteraction', row.call);
    }
  });

  it('marks the token of a click as the secret of its request, and no other request has one', () => {
    for (const row of ROWS) {
      const expected = row.call === 'answerInteraction' ? CLICK_TOKEN : undefined;
      assert.equal(requestOf(row.built).secret, expected, row.call);
    }
  });

  it('never puts an id, a token or a name of the caller into the name of a call', () => {
    for (const row of ROWS) {
      const { route } = requestOf(row.built);
      assert.doesNotMatch(route, /\d/, route);
      assert.equal(route.includes(CLICK_TOKEN), false);
    }
  });
});

// ----------------------------------------------------------------------------- what stands in an address

describe('Discord REST shape: what stands in an address', () => {
  const NOT_AN_ID: readonly unknown[] = [
    '',
    ' ',
    'abc',
    '12a',
    'a12',
    '-1',
    '+1',
    '1.5',
    '1e3',
    ' 1',
    '1 ',
    '1\n',
    '\uff11\uff12\uff13', // digits of full width
    '\u0661\u0662\u0663', // Arabic-Indic digits
    TOO_LONG_ID,
    '..',
    '.',
    `../${MARKER}`,
    `1/${MARKER}`,
    `1?${MARKER}`,
    `1#${MARKER}`,
    `1%2f${MARKER}`,
    '@me',
    123,
    123n,
    null,
    undefined,
    {},
    ['1'],
    true,
  ];

  /** Every place of a call that holds an id, as a function that builds the call with a value in that place. */
  const ID_PLACES: readonly (readonly [
    place: string,
    route: string,
    name: string,
    build: (id: string) => Built<Due>,
  ])[] = [
    ['the channel of channel', ROUTE.channel, 'channel', (id) => requests.channel(id)],
    ['the channel of createMessage', ROUTE.createMessage, 'channel', (id) => requests.createMessage(id, {})],
    [
      'the channel of editMessage',
      ROUTE.editMessage,
      'channel',
      (id) => requests.editMessage(id, MESSAGE, {}),
    ],
    [
      'the message of editMessage',
      ROUTE.editMessage,
      'message',
      (id) => requests.editMessage(CHANNEL, id, {}),
    ],
    [
      'the channel of deleteMessage',
      ROUTE.deleteMessage,
      'channel',
      (id) => requests.deleteMessage(id, MESSAGE),
    ],
    [
      'the message of deleteMessage',
      ROUTE.deleteMessage,
      'message',
      (id) => requests.deleteMessage(CHANNEL, id),
    ],
    [
      'the channel of addReaction',
      ROUTE.addReaction,
      'channel',
      (id) => requests.addReaction(id, MESSAGE, EYES),
    ],
    [
      'the message of addReaction',
      ROUTE.addReaction,
      'message',
      (id) => requests.addReaction(CHANNEL, id, EYES),
    ],
    [
      'the channel of startThread',
      ROUTE.startThread,
      'channel',
      (id) => requests.startThread(id, MESSAGE, { name: 'a task' }),
    ],
    [
      'the message of startThread',
      ROUTE.startThread,
      'message',
      (id) => requests.startThread(CHANNEL, id, { name: 'a task' }),
    ],
    [
      'the thread of modifyThread',
      ROUTE.modifyThread,
      'channel',
      (id) => requests.modifyThread(id, { archived: true }),
    ],
    [
      'the interaction of answerInteraction',
      ROUTE.answerInteraction,
      'interaction',
      (id) => requests.answerInteraction(id, CLICK_TOKEN, { kind: 'acknowledge' }),
    ],
  ];

  for (const [place, route, name, build] of ID_PLACES) {
    it(`takes 1 to 20 digits as ${place}`, () => {
      for (const id of ['0', '1', CHANNEL, LONGEST_ID]) {
        const { path } = requestOf(build(id));
        assert.ok(path.split('/').includes(id), `${id} is not a segment of ${path}`);
      }
    });

    it(`builds no request when ${place} is no id, and repeats nothing of it`, () => {
      for (const value of NOT_AN_ID) {
        const built = build(value as string);
        assert.deepEqual(invalidOf(built), { route, what: `the ${name} id is not an id` }, String(value));
        assert.equal(JSON.stringify(built).includes(MARKER), false);
      }
    });
  }

  it('writes the emoji of a reaction percent-encoded, a custom one as name and id', () => {
    const pathWith = (emoji: string): string => requestOf(requests.addReaction(CHANNEL, MESSAGE, emoji)).path;
    const prefix = `/channels/${CHANNEL}/messages/${MESSAGE}/reactions/`;
    assert.equal(pathWith(EYES), `${prefix}%F0%9F%91%80/@me`);
    assert.equal(pathWith('✅'), `${prefix}%E2%9C%85/@me`);
    assert.equal(pathWith('bridge:1'), `${prefix}bridge%3A1/@me`);
    assert.equal(pathWith('eyes'), `${prefix}eyes/@me`);
  });

  it('lets nothing in an emoji or in the token of a click change where the request goes', () => {
    const hostile = ['a/b', 'a?b=c', 'a#b', 'a%2Fb', '%2e%2e', 'a b', 'a\\b', 'a\nb', '..a', 'a..'];
    for (const text of hostile) {
      const reaction = requestOf(requests.addReaction(CHANNEL, MESSAGE, text)).path;
      const callback = requestOf(requests.answerInteraction(INTERACTION, text, { kind: 'acknowledge' })).path;
      for (const path of [reaction, callback]) {
        const url = new URL(`https://discord.com/api/v10${path}`);
        assert.equal(url.origin, 'https://discord.com');
        assert.equal(
          url.pathname,
          `/api/v10${path}`,
          `the address was rewritten for ${JSON.stringify(text)}`,
        );
        assert.equal(url.search, '');
        assert.equal(url.hash, '');
      }
      assert.equal(reaction.split('/').length, 8, reaction);
      assert.equal(callback.split('/').length, 5, callback);
      assert.equal(decodeURIComponent(reaction.split('/')[6] ?? ''), text);
      assert.equal(decodeURIComponent(callback.split('/')[3] ?? ''), text);
    }
  });

  const NOT_A_SEGMENT: readonly unknown[] = [
    '',
    '.',
    '..',
    `\ud800${MARKER}`,
    `${MARKER}\udc00`,
    7,
    null,
    undefined,
    {},
    [EYES],
  ];

  it('builds no reaction for an emoji that cannot stand in an address', () => {
    for (const emoji of NOT_A_SEGMENT) {
      const built = requests.addReaction(CHANNEL, MESSAGE, emoji as string);
      assert.deepEqual(invalidOf(built), {
        route: ROUTE.addReaction,
        what: 'the emoji cannot stand in an address',
      });
      assert.equal(JSON.stringify(built).includes(MARKER), false);
    }
  });

  it('builds no answer to a click whose token cannot stand in an address', () => {
    for (const token of NOT_A_SEGMENT) {
      const built = requests.answerInteraction(INTERACTION, token as string, { kind: 'acknowledge' });
      assert.deepEqual(invalidOf(built), {
        route: ROUTE.answerInteraction,
        what: 'the token of the click cannot stand in an address',
      });
      assert.equal(JSON.stringify(built).includes(MARKER), false);
    }
  });
});

// ----------------------------------------------------------------------------- bodies

describe('Discord REST shape: the body of a message', () => {
  const CARD = {
    content: 'Approve the command?',
    components: [
      {
        type: 1,
        components: [
          { type: 2, style: 3, label: 'Approve', custom_id: 'approve:1' },
          { type: 2, style: 4, label: 'Deny', custom_id: 'deny:1' },
        ],
      },
    ],
    flags: 4 | 4096,
    allowed_mentions: { parse: [], users: [IDS.owner] },
    message_reference: { message_id: MESSAGE, fail_if_not_exists: false },
    nonce: 'post-17',
    enforce_nonce: true,
    something_new: { nested: [1, 'two', null, true] },
  };

  it('is sent as it was handed over, field by field and in the same order', () => {
    for (const request of [
      requestOf(requests.createMessage(CHANNEL, CARD)),
      requestOf(requests.editMessage(CHANNEL, MESSAGE, CARD)),
    ]) {
      assert.equal(request.body?.json, JSON.stringify(CARD));
    }
    const update = requestOf(
      requests.answerInteraction(INTERACTION, CLICK_TOKEN, { kind: 'update', message: CARD }),
    );
    assert.equal(update.body?.json, JSON.stringify({ type: 7, data: CARD }));
  });

  it('may hold nothing at all: what an empty message is worth is for Discord to say', () => {
    assert.equal(requestOf(requests.createMessage(CHANNEL, {})).body?.json, '{}');
    assert.equal(requestOf(requests.editMessage(CHANNEL, MESSAGE, {})).body?.json, '{}');
  });

  it('leaves with every lone surrogate replaced by U+FFFD, wherever a string stands, and is otherwise unchanged', () => {
    const body = {
      content: 'a\ud800b',
      components: [{ type: 10, content: '\udc00 lines \ud83d' }, 'x\udfffy'],
      nested: { deeper: { text: '\ud800\ud800', fine: `pair ${EYES} stays` } },
      'key\ud800': 'keys are not touched',
      count: 3,
    };
    const sent = bodyOf(requestOf(requests.createMessage(CHANNEL, body))) as typeof body;
    assert.equal(sent.content, 'a\ufffdb');
    assert.deepEqual(sent.components, [{ type: 10, content: '\ufffd lines \ufffd' }, 'x\ufffdy']);
    assert.deepEqual(sent.nested, { deeper: { text: '\ufffd\ufffd', fine: `pair ${EYES} stays` } });
    assert.equal(sent.count, 3);
    assert.equal(sent.content.length, body.content.length);
    const json = requestOf(requests.createMessage(CHANNEL, body)).body?.json ?? '';
    assert.equal(json.includes('\\ud800'), true, 'a key is written as JSON writes it');
    assert.equal(/\\ud800(?!":)/.test(json), false, 'a lone surrogate was left in a value');
    // The caller's own object is as it was.
    assert.equal(body.content, 'a\ud800b');
  });

  it('is well-formed in every call that carries one', () => {
    const lone = { content: 'x\ud800' };
    const sent = [
      requestOf(requests.editMessage(CHANNEL, MESSAGE, lone)),
      requestOf(requests.createMessage(CHANNEL, lone, { name: 'a.txt', data: 'text' })),
      requestOf(requests.answerInteraction(INTERACTION, CLICK_TOKEN, { kind: 'update', message: lone })),
      requestOf(requests.answerInteraction(INTERACTION, CLICK_TOKEN, { kind: 'ephemeral', message: lone })),
      requestOf(requests.startThread(CHANNEL, MESSAGE, { name: 'x\ud800' })),
    ];
    for (const request of sent) {
      assert.equal(request.body?.json.includes('x\ufffd'), true, request.route);
      assert.equal(request.body?.json.isWellFormed(), true, request.route);
    }
  });

  const NOT_A_MESSAGE: readonly unknown[] = [
    undefined,
    null,
    'text',
    7,
    true,
    [],
    [{ content: MARKER }],
    () => ({}),
  ];

  it('is refused before anything is sent when it is no JSON object', () => {
    for (const body of NOT_A_MESSAGE) {
      const attempts: Built<Due>[] = [
        requests.createMessage(CHANNEL, body as MessageBody),
        requests.createMessage(CHANNEL, body as MessageBody, { name: 'a.txt', data: 'text' }),
        requests.editMessage(CHANNEL, MESSAGE, body as MessageBody),
        requests.answerInteraction(INTERACTION, CLICK_TOKEN, {
          kind: 'update',
          message: body as MessageBody,
        }),
        requests.answerInteraction(INTERACTION, CLICK_TOKEN, {
          kind: 'ephemeral',
          message: body as MessageBody,
        }),
      ];
      for (const built of attempts) {
        assert.equal(invalidOf(built).what, 'the message is not a JSON object', String(body));
        assert.equal(JSON.stringify(built).includes(MARKER), false);
      }
    }
  });

  it('is refused before anything is sent when it cannot be written as JSON', () => {
    const circular: Record<string, unknown> = { content: MARKER };
    circular.self = circular;
    for (const body of [circular, { content: MARKER, big: 1n }]) {
      const attempts: Built<Due>[] = [
        requests.createMessage(CHANNEL, body),
        requests.editMessage(CHANNEL, MESSAGE, body),
        requests.answerInteraction(INTERACTION, CLICK_TOKEN, { kind: 'update', message: body }),
      ];
      for (const built of attempts) {
        assert.equal(invalidOf(built).what, 'the body cannot be written as JSON');
        assert.equal(JSON.stringify(built.ok ? '' : built.failure).includes(MARKER), false);
      }
    }
  });
});

describe('Discord REST shape: a file beside a message', () => {
  const BODY = { content: 'the whole answer', allowed_mentions: { parse: [] } };

  it('travels as the one file of the request, and the message names it', () => {
    const request = requestOf(requests.createMessage(CHANNEL, BODY, { name: 'answer.md', data: '# done\n' }));
    assert.equal(request.method, 'POST');
    assert.equal(request.path, `/channels/${CHANNEL}/messages`);
    assert.deepEqual(request.body?.file, {
      name: 'answer.md',
      data: '# done\n',
      contentType: 'text/plain; charset=utf-8',
    });
    assert.deepEqual(bodyOf(request), { ...BODY, attachments: [{ id: 0, filename: 'answer.md' }] });
    assert.deepEqual(BODY, { content: 'the whole answer', allowed_mentions: { parse: [] } });
  });

  it('is named by the message itself when the caller named its files', () => {
    for (const attachments of [[{ id: 0, filename: 'other.md', description: 'the answer' }], [], null]) {
      const body = { ...BODY, attachments };
      const request = requestOf(requests.createMessage(CHANNEL, body, { name: 'answer.md', data: 'x' }));
      assert.deepEqual(bodyOf(request), body);
    }
  });

  it('is text in UTF-8 unless it is bytes, and of the content type the caller names', () => {
    const data = bytes('\u0000\u0001');
    const binary = requestOf(requests.createMessage(CHANNEL, BODY, { name: 'dump.bin', data }));
    assert.equal(binary.body?.file?.contentType, 'application/octet-stream');
    assert.equal(binary.body?.file?.data, data);
    const named = requestOf(
      requests.createMessage(CHANNEL, BODY, {
        name: 'log.json',
        data: '{}',
        contentType: 'application/json',
      }),
    );
    assert.equal(named.body?.file?.contentType, 'application/json');
    const empty = requestOf(requests.createMessage(CHANNEL, BODY, { name: 'empty.txt', data: '' }));
    assert.deepEqual(empty.body?.file, {
      name: 'empty.txt',
      data: '',
      contentType: 'text/plain; charset=utf-8',
    });
  });

  it('is refused before anything is sent when it has no name, no content or a content type that is no text', () => {
    const refusals: readonly (readonly [file: unknown, what: string])[] = [
      [{ data: MARKER }, 'the file has no name'],
      [{ name: '', data: MARKER }, 'the file has no name'],
      [{ name: 7, data: MARKER }, 'the file has no name'],
      [null, 'the file has no name'],
      [MARKER, 'the file has no name'],
      [[], 'the file has no name'],
      [{ name: MARKER }, 'the file holds neither text nor bytes'],
      [{ name: MARKER, data: null }, 'the file holds neither text nor bytes'],
      [{ name: MARKER, data: 7 }, 'the file holds neither text nor bytes'],
      [{ name: MARKER, data: [1, 2] }, 'the file holds neither text nor bytes'],
      [{ name: MARKER, data: new ArrayBuffer(2) }, 'the file holds neither text nor bytes'],
      [{ name: MARKER, data: 'x', contentType: 7 }, 'the content type of the file is not a text'],
      [{ name: MARKER, data: 'x', contentType: null }, 'the content type of the file is not a text'],
    ];
    for (const [file, what] of refusals) {
      const built = requests.createMessage(CHANNEL, BODY, file as { name: string; data: string });
      assert.deepEqual(invalidOf(built), { route: ROUTE.createMessage, what }, JSON.stringify(file));
      assert.equal(JSON.stringify(built).includes(MARKER), false);
    }
  });
});

describe('Discord REST shape: threads', () => {
  it('starts a thread by its name alone, or with the minutes after which it is hidden', () => {
    assert.deepEqual(bodyOf(requestOf(requests.startThread(CHANNEL, MESSAGE, { name: 'a task' }))), {
      name: 'a task',
    });
    for (const minutes of [60, 1440, 4320, 10080, 0, 5]) {
      const request = requestOf(
        requests.startThread(CHANNEL, MESSAGE, { name: 'a task', autoArchiveMinutes: minutes }),
      );
      assert.deepEqual(bodyOf(request), { name: 'a task', auto_archive_duration: minutes });
    }
  });

  it('sends nothing of a thread but its name and those minutes', () => {
    const thread = { name: 'a task', autoArchiveMinutes: 60, rate_limit_per_user: 5, type: 12 };
    assert.deepEqual(bodyOf(requestOf(requests.startThread(CHANNEL, MESSAGE, thread))), {
      name: 'a task',
      auto_archive_duration: 60,
    });
  });

  it('starts no thread without a name that is a text', () => {
    for (const thread of [
      {},
      { name: '' },
      { name: 7 },
      { name: null },
      { name: [MARKER] },
      null,
      undefined,
      MARKER,
    ]) {
      const built = requests.startThread(CHANNEL, MESSAGE, thread as { name: string });
      assert.deepEqual(invalidOf(built), {
        route: ROUTE.startThread,
        what: 'the name of the thread is not a text, or is empty',
      });
      assert.equal(JSON.stringify(built).includes(MARKER), false);
    }
  });

  it('starts no thread whose minutes are no whole number', () => {
    for (const minutes of [1.5, Number.NaN, Number.POSITIVE_INFINITY, '60', null, {}, 2 ** 60]) {
      const built = requests.startThread(CHANNEL, MESSAGE, {
        name: MARKER,
        autoArchiveMinutes: minutes as number,
      });
      assert.deepEqual(invalidOf(built), {
        route: ROUTE.startThread,
        what: 'the time after which the thread is hidden is not a whole number of minutes',
      });
      assert.equal(JSON.stringify(built).includes(MARKER), false);
    }
  });

  it('changes of a thread what the caller names, and nothing else', () => {
    const changed = (change: object): unknown => bodyOf(requestOf(requests.modifyThread(MESSAGE, change)));
    assert.deepEqual(changed({ archived: true }), { archived: true });
    assert.deepEqual(changed({ archived: false }), { archived: false });
    assert.deepEqual(changed({ locked: true }), { locked: true });
    assert.deepEqual(changed({ locked: false, archived: true }), { archived: true, locked: false });
    assert.deepEqual(changed({ archived: true, locked: undefined }), { archived: true });
    assert.deepEqual(changed({ archived: true, name: MARKER, auto_archive_duration: 60 }), {
      archived: true,
    });
  });

  it('changes no thread without a change, or with one that is neither true nor false', () => {
    for (const change of [
      {},
      { name: MARKER },
      { archived: 'true' },
      { locked: 1 },
      { archived: true, locked: null },
      null,
      undefined,
      MARKER,
      [],
    ]) {
      const built = requests.modifyThread(MESSAGE, change as { archived?: boolean });
      assert.deepEqual(invalidOf(built), {
        route: ROUTE.modifyThread,
        what: 'a thread is changed by archived or locked, each true or false',
      });
      assert.equal(JSON.stringify(built).includes(MARKER), false);
    }
  });
});

describe('Discord REST shape: the answer to a click', () => {
  const MESSAGE_BODY = { content: 'only you see this', allowed_mentions: { parse: [] } };
  const answerBody = (answerTo: object): unknown =>
    bodyOf(
      requestOf(requests.answerInteraction(INTERACTION, CLICK_TOKEN, answerTo as { kind: 'acknowledge' })),
    );

  it('acknowledges with callback type 6 and no message', () => {
    assert.deepEqual(answerBody({ kind: 'acknowledge' }), { type: 6 });
    assert.deepEqual(answerBody({ kind: 'acknowledge', message: MESSAGE_BODY }), { type: 6 });
  });

  it('changes the clicked message with callback type 7 and the message as it was handed over', () => {
    const message = { ...MESSAGE_BODY, components: [], flags: 4 };
    assert.deepEqual(answerBody({ kind: 'update', message }), { type: 7, data: message });
  });

  it('posts a message only the clicker sees with callback type 4 and the flag EPHEMERAL', () => {
    assert.deepEqual(answerBody({ kind: 'ephemeral', message: MESSAGE_BODY }), {
      type: 4,
      data: { ...MESSAGE_BODY, flags: 64 },
    });
  });

  it('adds the flag EPHEMERAL to the flags a message has, and takes none away', () => {
    const flagsSent = (flags: number): unknown => {
      const sent = answerBody({ kind: 'ephemeral', message: { ...MESSAGE_BODY, flags } }) as {
        data: { flags: number };
      };
      return sent.data.flags;
    };
    assert.equal(flagsSent(0), 64);
    assert.equal(flagsSent(4), 68);
    assert.equal(flagsSent(64), 64);
    assert.equal(flagsSent(4 | 4096), 4 | 4096 | 64);
    assert.equal(flagsSent(1 << 15), (1 << 15) | 64);
    assert.equal(flagsSent(0x7fffffff), 0x7fffffff);
    // Flags that are null are none.
    assert.equal(flagsSent(null as unknown as number), 64);
  });

  it('leaves the message of the caller as it was', () => {
    const message = { ...MESSAGE_BODY, flags: 4 };
    answerBody({ kind: 'ephemeral', message });
    assert.deepEqual(message, { ...MESSAGE_BODY, flags: 4 });
  });

  it('posts nothing that only the clicker should see when the flags of the message are no whole number', () => {
    for (const flags of ['4', -1, 1.5, Number.NaN, 2 ** 31, 2 ** 40, {}, [4], true]) {
      const built = requests.answerInteraction(INTERACTION, CLICK_TOKEN, {
        kind: 'ephemeral',
        message: { content: MARKER, flags: flags as number },
      });
      assert.deepEqual(invalidOf(built), {
        route: ROUTE.answerInteraction,
        what: 'the flags of the message are not a whole number',
      });
      assert.equal(JSON.stringify(built).includes(MARKER), false);
    }
  });

  it('builds no answer of a kind it does not know', () => {
    for (const given of [
      {},
      { kind: 'modal' },
      { kind: 'whisper', message: {} },
      { kind: 6 },
      { type: 6 },
      null,
      undefined,
      MARKER,
      [],
    ]) {
      const built = requests.answerInteraction(INTERACTION, CLICK_TOKEN, given as { kind: 'acknowledge' });
      assert.deepEqual(invalidOf(built), {
        route: ROUTE.answerInteraction,
        what: 'the answer to the click is none of acknowledge, update and ephemeral',
      });
      assert.equal(JSON.stringify(built).includes(MARKER), false);
    }
  });
});

// ----------------------------------------------------------------------------- reading an answer

describe('Discord REST shape: an answer that succeeds', () => {
  const USER_JSON = { id: IDS.bot, username: 'bridge-bot', bot: true, extra: { kept: [1, 2] } };
  const LIMIT = { total: 1000, remaining: 998, reset_after: 14_400_000, max_concurrency: 1 };

  /** For each thing a call is due: an answer that is it, and what makes an answer something else. */
  const DUE: {
    [D in Exclude<Due, 'nothing'>]: { good: unknown[]; bad: unknown[] };
  } = {
    user: {
      good: [USER_JSON, { id: '1' }, { id: LONGEST_ID }],
      bad: [
        {},
        { id: 7 },
        { id: '' },
        { id: 'abc' },
        { id: TOO_LONG_ID },
        { id: null },
        { user_id: IDS.bot },
        [USER_JSON],
        'x',
        7,
        null,
        true,
      ],
    },
    application: {
      good: [
        { id: IDS.application, flags: 1 << 19, name: 'bridge' },
        { id: IDS.application },
        { id: IDS.application, flags: 0 },
        // An application that shows no flags: the field is missing, or holds null.
        { id: IDS.application, flags: null },
        { id: IDS.application, flags: null, flags_new: null },
        // What stands in the place of its flags is not judged here: whoever asks for them reads them.
        { id: IDS.application, flags: '524288' },
        { id: IDS.application, flags: -1 },
        { id: IDS.application, flags: 1.5 },
        { id: IDS.application, flags: false },
        { id: IDS.application, flags: [] },
        { id: IDS.application, flags: { bits: 524_288 }, flags_new: 524_288 },
      ],
      bad: [
        { flags: 0 },
        { flags: null },
        { id: 'app', flags: 0 },
        { id: 7, flags: 0 },
        { id: null, flags: 0 },
        [],
        null,
      ],
    },
    gateway: {
      good: [
        { url: 'wss://gateway.discord.gg/', shards: 1, session_start_limit: LIMIT },
        {
          url: 'ws://127.0.0.1:1/gateway/',
          session_start_limit: { ...LIMIT, remaining: 0, reset_after: 0, more: 'kept' },
        },
      ],
      bad: [
        { session_start_limit: LIMIT },
        { url: '', session_start_limit: LIMIT },
        { url: 7, session_start_limit: LIMIT },
        { url: 'wss://gateway.discord.gg/' },
        { url: 'wss://gateway.discord.gg/', session_start_limit: null },
        { url: 'wss://gateway.discord.gg/', session_start_limit: [LIMIT] },
        ...(['total', 'remaining', 'reset_after', 'max_concurrency'] as const).flatMap((field) =>
          [undefined, '5', -1, 1.5, null].map((value) => ({
            url: 'wss://gateway.discord.gg/',
            session_start_limit: { ...LIMIT, [field]: value },
          })),
        ),
        [],
        null,
      ],
    },
    guilds: {
      good: [[], [{ id: IDS.guild, name: 'machines' }], [{ id: IDS.guild }, { id: '2' }]],
      bad: [
        {},
        { id: IDS.guild },
        [{ name: 'machines' }],
        [{ id: IDS.guild }, { id: 7 }],
        [IDS.guild],
        [null],
        null,
        'x',
      ],
    },
    channel: {
      good: [
        { id: CHANNEL, type: 0, name: 'machine-one' },
        { id: MESSAGE, type: 11, parent_id: CHANNEL },
      ],
      bad: [
        { type: 0 },
        { id: CHANNEL },
        { id: CHANNEL, type: '0' },
        { id: CHANNEL, type: -1 },
        { id: CHANNEL, type: 0.5 },
        { id: 7, type: 0 },
        [],
        null,
      ],
    },
    message: {
      good: [
        { id: MESSAGE, channel_id: CHANNEL, content: 'on it' },
        { id: '1', channel_id: '2' },
      ],
      bad: [
        { id: MESSAGE },
        { channel_id: CHANNEL },
        { id: MESSAGE, channel_id: 7 },
        { id: 'm', channel_id: CHANNEL },
        { id: MESSAGE, channel_id: null },
        [],
        null,
      ],
    },
  };

  for (const due of Object.keys(DUE) as Exclude<Due, 'nothing'>[]) {
    it(`resolves with the JSON Discord sent, untouched, when a ${due} is due and that is what came`, () => {
      for (const status of [200, 201, 299]) {
        for (const good of DUE[due].good) {
          const result = readAnswer({ route: 'R', due }, answer(status, jsonBytes(good)));
          assert.deepEqual(result, { ok: true, value: good });
        }
      }
    });

    it(`takes nothing else for a ${due}`, () => {
      for (const bad of DUE[due].bad) {
        const result = readAnswer({ route: 'R', due }, answer(200, jsonBytes(bad)));
        assert.deepEqual(
          result,
          { ok: false, failure: { route: 'R', kind: 'unreadable', status: 200, why: 'wrong_shape' } },
          JSON.stringify(bad),
        );
      }
    });
  }

  it('resolves with nothing when nothing is due and no body came, whatever the status of success', () => {
    for (const status of [204, 200, 201, 299]) {
      assert.deepEqual(readAnswer(NOTHING, answer(status)), { ok: true, value: undefined });
    }
  });

  it('takes a body where none is due for something that is not the API, JSON or not', () => {
    for (const body of [
      jsonBytes({}),
      jsonBytes({ id: MESSAGE }),
      bytes('<html>ok</html>'),
      bytes(' '),
      bytes('\n'),
      new Uint8Array([0xff]),
    ]) {
      assert.deepEqual(readAnswer(NOTHING, answer(200, body)), {
        ok: false,
        failure: { route: NOTHING.route, kind: 'unreadable', status: 200, why: 'wrong_shape' },
      });
    }
  });

  it('takes a body that is no JSON in UTF-8 for something that is not the API', () => {
    const notJson = [
      new Uint8Array(0),
      bytes('<html><body>welcome</body></html>'),
      bytes('{"id": "1"'),
      bytes("{'id': '1'}"),
      bytes('id=1'),
      new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]),
      new Uint8Array([0xff, 0xfe, 0x7b, 0x00, 0x7d, 0x00]),
    ];
    for (const body of notJson) {
      assert.deepEqual(readAnswer(USER, answer(200, body)), {
        ok: false,
        failure: { route: USER.route, kind: 'unreadable', status: 200, why: 'not_json' },
      });
    }
  });

  it('reads JSON behind a byte order mark', () => {
    const body = new Uint8Array([0xef, 0xbb, 0xbf, ...jsonBytes({ id: IDS.bot })]);
    assert.deepEqual(readAnswer(USER, answer(200, body)), { ok: true, value: { id: IDS.bot } });
  });

  it('survives JSON nested deeper than a parser goes', () => {
    const deep = bytes(`${'['.repeat(200_000)}${']'.repeat(200_000)}`);
    const result = readAnswer(USER, answer(200, deep));
    assert.equal(result.ok, false);
  });
});

describe('Discord REST shape: an answer that is not one of the API', () => {
  it('follows no redirect and takes no status below 200, from 300 to 399 or above 599 for an answer', () => {
    for (const status of [100, 101, 199, 300, 301, 302, 303, 304, 307, 308, 399, 600, 999, 0]) {
      for (const due of ['user', 'nothing'] as const) {
        for (const body of [new Uint8Array(0), jsonBytes({ id: IDS.bot }), 'too_large' as const]) {
          assert.deepEqual(
            readAnswer(
              { route: 'R', due },
              answer(status, body, { location: 'https://example.com/elsewhere' }),
            ),
            { ok: false, failure: { route: 'R', kind: 'unreadable', status, why: 'unexpected_status' } },
          );
        }
      }
    }
  });

  it('takes the first and the last status of each kind for what it is', () => {
    const kindOf = (status: number): string => {
      const result = readAnswer(USER, answer(status, jsonBytes({ id: IDS.bot })));
      return result.ok ? 'success' : result.failure.kind;
    };
    assert.deepEqual([199, 200, 299, 300].map(kindOf), ['unreadable', 'success', 'success', 'unreadable']);
    assert.deepEqual([399, 400, 599, 600].map(kindOf), ['unreadable', 'refused', 'refused', 'unreadable']);
  });

  it('takes a 421 for the answer of a server that is not the API, whatever its body says', () => {
    assert.equal(MISDIRECTED_STATUS, 421);
    const bodies = [
      new Uint8Array(0),
      jsonBytes({ message: 'Unknown channel', code: 10003 }),
      jsonBytes({ id: IDS.bot }),
      bytes('<html>misdirected</html>'),
      'too_large' as const,
    ];
    for (const due of ['user', 'nothing'] as const) {
      for (const body of bodies) {
        const failure = failureOf(readAnswer({ route: 'R', due }, answer(421, body)));
        assert.deepEqual(failure, { route: 'R', kind: 'unreadable', status: 421, why: 'unexpected_status' });
        assert.equal(chatErrorCodeOf(failure), 'unavailable');
      }
    }
    // Its neighbours are refusals like any other 4xx.
    for (const status of [420, 422]) {
      const read = readAnswer(USER, answer(status, jsonBytes({ message: 'no', code: 50035 })));
      assert.equal(failureOf(read).kind, 'refused', `${status}`);
    }
  });

  it('does not judge an answer it could not read to its end', () => {
    // A 401 needs no body to say what it says: it is a refusal all the same, see below.
    for (const status of [200, 204, 400, 403, 404, 500, 502]) {
      for (const due of ['user', 'nothing'] as const) {
        assert.deepEqual(readAnswer({ route: 'R', due }, answer(status, 'too_large')), {
          ok: false,
          failure: { route: 'R', kind: 'unreadable', status, why: 'too_large' },
        });
      }
    }
  });

  it('takes a refusal without a JSON object for the page of something in front of the API', () => {
    // A 401 needs no body to say what it says: it is a refusal all the same, see below.
    for (const status of [400, 403, 404, 413, 500, 502, 503]) {
      for (const body of [
        new Uint8Array(0),
        bytes('<html><h1>error</h1></html>'),
        bytes('error code: 1015'),
      ]) {
        assert.deepEqual(readAnswer(USER, answer(status, body)), {
          ok: false,
          failure: { route: USER.route, kind: 'unreadable', status, why: 'not_json' },
        });
      }
      for (const json of [[], [{ code: 50013 }], 'forbidden', 403, null, true]) {
        assert.deepEqual(readAnswer(USER, answer(status, jsonBytes(json))), {
          ok: false,
          failure: { route: USER.route, kind: 'unreadable', status, why: 'wrong_shape' },
        });
      }
    }
  });

  it('takes a 401 for a refusal whatever its body is: the token was not taken, whoever says so and in whatever words', () => {
    // documented: topics/opcodes-and-status-codes (HTTP Response Codes): 401, "The `Authorization`
    // header was missing or invalid."
    const notJson = [
      new Uint8Array(0),
      bytes('<html><h1>401 Authorization Required</h1></html>'),
      bytes('Unauthorized'),
      bytes('{"message": "401: Unauthorized", "code": 0'),
      new Uint8Array([0xff, 0xfe, 0x7b, 0x00, 0x7d, 0x00]),
    ];
    const noObject = [[], [{ message: '401: Unauthorized', code: 0 }], 'Unauthorized', 401, null, false].map(
      (json) => jsonBytes(json),
    );
    const wordless: [body: Uint8Array | 'too_large', why: string][] = [
      ...notJson.map((body): [Uint8Array, string] => [body, 'not_json']),
      ...noObject.map((body): [Uint8Array, string] => [body, 'wrong_shape']),
      ['too_large', 'too_large'],
    ];
    for (const due of [
      'user',
      'application',
      'gateway',
      'guilds',
      'channel',
      'message',
      'nothing',
    ] as const) {
      for (const [body] of wordless) {
        const read = readAnswer({ route: 'R', due }, answer(401, body));
        // The status alone is passed on: no code, no message, and nothing of the body.
        assert.deepEqual(read, { ok: false, failure: { route: 'R', kind: 'refused', status: 401 } });
        assert.equal(chatErrorCodeOf(failureOf(read)), 'unauthorized');
      }
    }
    for (const body of [bytes(`<html>${MARKER}</html>`), jsonBytes(MARKER), jsonBytes([MARKER])]) {
      assert.equal(
        describeFailure(failureOf(readAnswer(USER, answer(401, body)))),
        'GET /users/@me: refused with status 401',
      );
    }
    // A 401 that is a JSON object says what the object says, as any refusal does.
    assert.deepEqual(readAnswer(USER, answer(401, jsonBytes({ message: '401: Unauthorized', code: 0 }))), {
      ok: false,
      failure: { route: USER.route, kind: 'refused', status: 401, code: 0, message: '401: Unauthorized' },
    });
    assert.deepEqual(readAnswer(USER, answer(401, jsonBytes({}))), {
      ok: false,
      failure: { route: USER.route, kind: 'refused', status: 401 },
    });
    // No other status says as much without the words of the API.
    for (const status of [400, 402, 403, 404, 407, 500, 502]) {
      for (const [body, why] of wordless) {
        assert.deepEqual(readAnswer(USER, answer(status, body)), {
          ok: false,
          failure: { route: USER.route, kind: 'unreadable', status, why },
        });
      }
    }
  });
});

describe('Discord REST shape: an answer that refuses', () => {
  it('passes on the status, the code and the message of Discord', () => {
    const body = { message: 'You lack permissions to perform that action', code: 50013 };
    assert.deepEqual(readAnswer(USER, answer(403, jsonBytes(body))), {
      ok: false,
      failure: {
        route: USER.route,
        kind: 'refused',
        status: 403,
        code: 50013,
        message: 'You lack permissions to perform that action',
      },
    });
  });

  it('judges a refusal the same whatever the call is due', () => {
    const body = jsonBytes({ message: 'Unknown message', code: 10008 });
    const failure = { kind: 'refused', status: 404, code: 10008, message: 'Unknown message' };
    assert.deepEqual(readAnswer(NOTHING, answer(404, body)), {
      ok: false,
      failure: { route: NOTHING.route, ...failure },
    });
    assert.deepEqual(readAnswer(USER, answer(404, body)), {
      ok: false,
      failure: { route: USER.route, ...failure },
    });
  });

  it('passes on a code of 0 as it came', () => {
    const failure = failureOf(
      readAnswer(USER, answer(401, jsonBytes({ message: '401: Unauthorized', code: 0 }))),
    );
    assert.deepEqual(failure, {
      route: USER.route,
      kind: 'refused',
      status: 401,
      code: 0,
      message: '401: Unauthorized',
    });
  });

  it('takes only a whole number for a code and only a text for a message', () => {
    const plain = { route: USER.route, kind: 'refused', status: 400 };
    for (const body of [
      {},
      { code: '50035' },
      { code: 50035.5 },
      { code: null },
      { code: [50035] },
      { code: Number.MAX_SAFE_INTEGER + 2 },
      { message: 7 },
      { message: null },
      { message: { text: MARKER } },
      { message: [MARKER] },
    ]) {
      assert.deepEqual(
        failureOf(readAnswer(USER, answer(400, jsonBytes(body)))),
        plain,
        JSON.stringify(body),
      );
    }
  });

  it('cuts a long message to 200 characters and an ellipsis, between two characters', () => {
    const cut = (message: string): string => {
      const failure = failureOf(readAnswer(USER, answer(400, jsonBytes({ message }))));
      assert.equal(failure.kind, 'refused');
      return failure.kind === 'refused' ? (failure.message ?? '') : '';
    };
    assert.equal(cut('x'.repeat(200)), 'x'.repeat(200));
    assert.equal(cut('x'.repeat(201)), `${'x'.repeat(200)}…`);
    assert.equal(cut('x'.repeat(5000)), `${'x'.repeat(200)}…`);
    // The 200th and 201st code units are the two halves of one character.
    assert.equal(cut(`${'x'.repeat(199)}${EYES}tail`), `${'x'.repeat(199)}…`);
    assert.equal(cut(`${'x'.repeat(198)}${EYES}tail`), `${'x'.repeat(198)}${EYES}…`);
  });

  it('writes a message on one line, without the characters that break one', () => {
    const body = { message: '  first\nsecond\r\n\tthird\u0000fourth\u2028fifth\u2029sixth\u0085seventh  ' };
    const failure = failureOf(readAnswer(USER, answer(400, jsonBytes(body))));
    assert.deepEqual(failure, {
      route: USER.route,
      kind: 'refused',
      status: 400,
      message: 'first second third fourth fifth sixth seventh',
    });
  });

  it('writes a message as well-formed Unicode', () => {
    const failure = failureOf(readAnswer(USER, answer(400, bytes('{"message": "a\\ud800b \\udc00"}'))));
    assert.equal(failure.kind === 'refused' ? failure.message : '', 'a\ufffdb \ufffd');
  });

  it('names the place and the code of the first error of a body that was refused field by field', () => {
    const detailOf = (errors: unknown): string | undefined => {
      const body = { code: 50035, message: 'Invalid Form Body', errors };
      const failure = failureOf(readAnswer(USER, answer(400, jsonBytes(body))));
      return failure.kind === 'refused' ? failure.detail : 'not refused';
    };
    // The three examples of the documentation: an error in a list, in an object, of the whole request.
    const choices = { code: 'BASE_TYPE_CHOICES', message: `Value must be one of (${MARKER}).` };
    assert.equal(
      detailOf({ activities: { '0': { platform: { _errors: [choices] }, type: { _errors: [choices] } } } }),
      'activities.0.platform: BASE_TYPE_CHOICES',
    );
    assert.equal(
      detailOf({
        access_token: { _errors: [{ code: 'BASE_TYPE_REQUIRED', message: 'This field is required' }] },
      }),
      'access_token: BASE_TYPE_REQUIRED',
    );
    assert.equal(
      detailOf({
        _errors: [{ code: 'APPLICATION_COMMAND_TOO_LARGE', message: 'Command exceeds maximum size (8000)' }],
      }),
      'APPLICATION_COMMAND_TOO_LARGE',
    );
    // Of several errors the first, by the order of the answer.
    assert.equal(
      detailOf({
        content: { _errors: [{ code: 'BASE_TYPE_MAX_LENGTH' }, { code: 'OTHER' }] },
        components: { _errors: [{ code: 'BASE_TYPE_BAD_LENGTH' }] },
      }),
      'content: BASE_TYPE_MAX_LENGTH',
    );
  });

  it('names no place when the answer leads to none', () => {
    const detailOf = (body: object): unknown => {
      const failure = failureOf(readAnswer(USER, answer(400, jsonBytes({ code: 50035, ...body }))));
      return failure.kind === 'refused' ? failure.detail : 'not refused';
    };
    const tooDeep = (levels: number): unknown => {
      let errors: unknown = { _errors: [{ code: 'DEEP' }] };
      for (let level = 0; level < levels; level += 1) errors = { [`k${level}`]: errors };
      return errors;
    };
    for (const body of [
      {},
      { errors: null },
      { errors: 'content' },
      { errors: [] },
      { errors: {} },
      { errors: { content: {} } },
      { errors: { content: 'too long' } },
      { errors: { content: { _errors: [] } } },
      { errors: { content: { _errors: [{ message: 'no code' }] } } },
      { errors: { content: { _errors: [{ code: 7 }] } } },
      { errors: { content: { _errors: ['BASE_TYPE_MAX_LENGTH'] } } },
      { errors: tooDeep(13) },
    ]) {
      assert.equal(detailOf(body), undefined, JSON.stringify(body).slice(0, 120));
    }
    assert.equal(
      detailOf({ errors: tooDeep(12) }),
      `${Array.from({ length: 12 }, (_, level) => `k${11 - level}`).join('.')}: DEEP`,
    );
  });

  it('cuts the place of an error like any other text', () => {
    const errors = { ['f'.repeat(300)]: { _errors: [{ code: 'BASE_TYPE_REQUIRED' }] } };
    const failure = failureOf(readAnswer(USER, answer(400, jsonBytes({ code: 50035, errors }))));
    assert.equal(failure.kind === 'refused' ? failure.detail : '', `${'f'.repeat(200)}…`);
  });
});

// ----------------------------------------------------------------------------- 429

describe('Discord REST shape: an answer that asks to slow down', () => {
  const limited = (body: Uint8Array | 'too_large', headers: Record<string, string> = {}): RestFailure =>
    failureOf(readAnswer(USER, answer(429, body, headers)));
  const delayOf = (inBody: unknown, inHeader?: string): unknown => {
    const body = inBody === undefined ? {} : { retry_after: inBody };
    const failure = limited(jsonBytes(body), inHeader === undefined ? {} : { 'retry-after': inHeader });
    return failure.kind === 'rate_limited' ? failure.retryAfterMs : 'not rate limited';
  };

  it('is rate_limited with what Discord says of the limit: the delay, the scope, the bucket and the message', () => {
    const failure = limited(
      jsonBytes({ message: 'You are being rate limited.', retry_after: 64.57, global: false }),
      {
        'retry-after': '65',
        'x-ratelimit-limit': '10',
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': '1470173023.123',
        'x-ratelimit-reset-after': '64.57',
        'x-ratelimit-bucket': 'abcd1234',
        'x-ratelimit-scope': 'user',
      },
    );
    assert.deepEqual(failure, {
      route: USER.route,
      kind: 'rate_limited',
      retryAfterMs: 65_000,
      scope: 'user',
      bucket: 'abcd1234',
      message: 'You are being rate limited.',
    });
  });

  it('is rate_limited whatever is due and whatever its body is: JSON, a page, nothing, or too much', () => {
    for (const body of [
      jsonBytes({}),
      jsonBytes([1]),
      bytes('<html>slow down</html>'),
      new Uint8Array(0),
      'too_large' as const,
    ]) {
      for (const due of ['user', 'nothing'] as const) {
        assert.deepEqual(readAnswer({ route: 'R', due }, answer(429, body, { 'retry-after': '3' })), {
          ok: false,
          failure: { route: 'R', kind: 'rate_limited', retryAfterMs: 3000 },
        });
      }
    }
  });

  it('reads the delay in seconds from the body, in milliseconds and never rounded down', () => {
    assert.equal(delayOf(1), 1000);
    assert.equal(delayOf(0), 0);
    assert.equal(delayOf(1.5), 1500);
    assert.equal(delayOf(64.57), 64_570);
    assert.equal(delayOf(0.0004), 1);
    assert.equal(delayOf(1336.57), 1_336_570);
    assert.equal(delayOf('2.5'), 2500);
  });

  it('reads the delay in seconds from the Retry-After header', () => {
    assert.equal(delayOf(undefined, '65'), 65_000);
    assert.equal(delayOf(undefined, '0'), 0);
    assert.equal(delayOf(undefined, ' 2 '), 2000);
    assert.equal(delayOf(undefined, '1.25'), 1250);
  });

  it('takes the longer of the two delays, so that the next request is never early', () => {
    assert.equal(delayOf(64.57, '65'), 65_000);
    assert.equal(delayOf(2.5, '1'), 2500);
    assert.equal(delayOf(1, '1'), 1000);
    assert.equal(delayOf(0, '7'), 7000);
    assert.equal(delayOf(-1, '7'), 7000);
    assert.equal(delayOf(3, 'soon'), 3000);
  });

  it('names no delay when the answer names none that is a time', () => {
    assert.equal(delayOf(undefined), undefined);
    for (const inBody of [-1, null, 'soon', '', '1s', [1], { seconds: 1 }, true, 1e308]) {
      assert.equal(delayOf(inBody), undefined, String(inBody));
    }
    for (const inHeader of [
      '',
      'soon',
      '-1',
      '1s',
      '1,5',
      'Wed, 21 Oct 2026 07:28:00 GMT',
      '1e3',
      '0x10',
      '1e400',
    ]) {
      assert.equal(delayOf(undefined, inHeader), undefined, inHeader);
    }
  });

  it('reads the scope from its header, in whatever case it is written', () => {
    const scopeOf = (headers: Record<string, string>, body: object = {}): unknown => {
      const failure = limited(jsonBytes(body), headers);
      return failure.kind === 'rate_limited' ? failure.scope : 'not rate limited';
    };
    assert.equal(scopeOf({ 'x-ratelimit-scope': 'user' }), 'user');
    assert.equal(scopeOf({ 'x-ratelimit-scope': 'global' }), 'global');
    assert.equal(scopeOf({ 'x-ratelimit-scope': 'shared' }), 'shared');
    assert.equal(scopeOf({ 'x-ratelimit-scope': ' Shared ' }), 'shared');
    assert.equal(scopeOf({ 'x-ratelimit-scope': 'USER' }), 'user');
    assert.equal(scopeOf({}), undefined);
    assert.equal(scopeOf({ 'x-ratelimit-scope': 'team' }), undefined);
    assert.equal(scopeOf({ 'x-ratelimit-scope': '' }), undefined);
    // A limit on all requests that says so only by its other header, or only in its body.
    assert.equal(scopeOf({ 'x-ratelimit-global': 'true' }), 'global');
    assert.equal(scopeOf({ 'x-ratelimit-global': ' True ' }), 'global');
    assert.equal(scopeOf({}, { global: true }), 'global');
    assert.equal(scopeOf({ 'x-ratelimit-global': 'false' }), undefined);
    assert.equal(scopeOf({}, { global: false }), undefined);
    assert.equal(scopeOf({}, { global: 'true' }), undefined);
    // The header that names the scope decides.
    assert.equal(
      scopeOf({ 'x-ratelimit-scope': 'shared', 'x-ratelimit-global': 'true' }, { global: true }),
      'shared',
    );
  });

  it('passes on the bucket, cut like any other text, and none when the header is empty', () => {
    const bucketOf = (bucket: string): unknown => {
      const failure = limited(jsonBytes({}), { 'x-ratelimit-bucket': bucket });
      return failure.kind === 'rate_limited' ? failure.bucket : 'not rate limited';
    };
    assert.equal(bucketOf('abcd1234'), 'abcd1234');
    assert.equal(bucketOf('  abcd1234  '), 'abcd1234');
    assert.equal(bucketOf('b'.repeat(300)), `${'b'.repeat(200)}…`);
    assert.equal(bucketOf(''), undefined);
    assert.equal(bucketOf('   '), undefined);
  });

  it('passes on the code a limit comes with, and its message on one line', () => {
    const body = {
      message: 'The write action\nhas hit the write rate limit',
      retry_after: 2,
      global: false,
      code: 20028,
    };
    assert.deepEqual(limited(jsonBytes(body)), {
      route: USER.route,
      kind: 'rate_limited',
      retryAfterMs: 2000,
      code: 20028,
      message: 'The write action has hit the write rate limit',
    });
    assert.deepEqual(limited(jsonBytes({ code: '20028', message: 7 })), {
      route: USER.route,
      kind: 'rate_limited',
    });
  });
});

// ----------------------------------------------------------------------------- secrets

describe('Discord REST shape: secrets stay out of what is passed on', () => {
  const REDACTED = '[redacted]';

  function searched(failure: RestFailure): string {
    return `${JSON.stringify(failure)}\n${describeFailure(failure)}`;
  }

  function assertNoSecret(failure: RestFailure): void {
    const text = searched(failure);
    assert.equal(text.includes(BOT_TOKEN), false, 'the token was passed on');
    for (const part of BOT_TOKEN_PARTS)
      assert.equal(text.includes(part), false, `a part of the token was passed on: ${part}`);
    assert.equal(text.includes(CLICK_TOKEN), false, 'the token of a click was passed on');
  }

  it('replaces the bot token, whole and part by part, in the message of a refusal', () => {
    const body = {
      code: 50001,
      message: `no access for Bot ${BOT_TOKEN}, nor for ${BOT_TOKEN_PARTS[2]} or ${BOT_TOKEN_PARTS[0]}.${BOT_TOKEN_PARTS[1]}`,
    };
    const failure = failureOf(readAnswer(USER, answer(403, jsonBytes(body)), [BOT_TOKEN]));
    assertNoSecret(failure);
    assert.equal(
      failure.kind === 'refused' ? failure.message : '',
      `no access for Bot ${REDACTED}, nor for ${REDACTED} or ${REDACTED}.${REDACTED}`,
    );
  });

  it('replaces a secret in the place of an error and in the bucket of a 429 as well', () => {
    const errors = { [BOT_TOKEN]: { _errors: [{ code: `CODE_${CLICK_TOKEN}` }] } };
    const refusal = failureOf(
      readAnswer(USER, answer(400, jsonBytes({ code: 50035, errors })), [BOT_TOKEN, CLICK_TOKEN]),
    );
    assertNoSecret(refusal);
    assert.equal(refusal.kind === 'refused' ? refusal.detail : '', `${REDACTED}: CODE_${REDACTED}`);

    const limited = failureOf(
      readAnswer(
        USER,
        answer(429, jsonBytes({ message: `slow down, ${CLICK_TOKEN}` }), {
          'x-ratelimit-bucket': `bucket-${BOT_TOKEN}`,
        }),
        [BOT_TOKEN, CLICK_TOKEN],
      ),
    );
    assertNoSecret(limited);
    assert.deepEqual(limited, {
      route: USER.route,
      kind: 'rate_limited',
      bucket: `bucket-${REDACTED}`,
      message: `slow down, ${REDACTED}`,
    });
  });

  it('replaces a secret before it cuts, so that no piece of one is left at the cut', () => {
    for (let lead = 150; lead <= 200; lead += 1) {
      const body = { message: `${'x'.repeat(lead)}${BOT_TOKEN} and more` };
      const failure = failureOf(readAnswer(USER, answer(403, jsonBytes(body)), [BOT_TOKEN]));
      const message = failure.kind === 'refused' ? (failure.message ?? '') : '';
      assert.equal(message.startsWith('x'.repeat(lead)), true);
      assert.equal(
        message.replaceAll('x', ''),
        `${REDACTED} and more`.slice(0, 200 - lead) + (lead + 19 > 200 ? '…' : ''),
      );
      assertNoSecret(failure);
    }
  });

  it('replaces a part of a secret only when it is long enough to be one', () => {
    const body = { message: 'abc and abcd and abcde.xyz and wxyz' };
    const failure = failureOf(readAnswer(USER, answer(400, jsonBytes(body)), ['abc.abcd.wxyz', '']));
    assert.equal(
      failure.kind === 'refused' ? failure.message : '',
      `abc and ${REDACTED} and ${REDACTED}e.xyz and ${REDACTED}`,
    );
  });

  it('replaces the longest secret first, so that one secret inside another leaves nothing of the longer one', () => {
    const body = { message: 'abcdefgh and abcd and wxyz.abcdefgh' };
    for (const secrets of [
      ['abcd', 'wxyz.abcdefgh'],
      ['wxyz.abcdefgh', 'abcd'],
    ]) {
      const failure = failureOf(readAnswer(USER, answer(400, jsonBytes(body)), secrets));
      assert.equal(
        failure.kind === 'refused' ? failure.message : '',
        `${REDACTED} and ${REDACTED} and ${REDACTED}`,
      );
    }
  });

  it('leaves an answer as it is when it was handed no secret', () => {
    const body = { message: `as sent: ${BOT_TOKEN}` };
    const failure = failureOf(readAnswer(USER, answer(400, jsonBytes(body))));
    assert.equal(failure.kind === 'refused' ? failure.message : '', `as sent: ${BOT_TOKEN}`);
  });
});

// ----------------------------------------------------------------------------- what a failure means

describe('Discord REST shape: what a failure means to the bridge', () => {
  /** The table as the tests read the documentation: every code the client knows, and what it means. */
  const MEANS: readonly (readonly [code: number, means: ChatErrorCode, text: string])[] = [
    [10003, 'gone', 'Unknown channel'],
    [10008, 'gone', 'Unknown message'],
    [10014, 'rejected', 'Unknown emoji'],
    [10015, 'gone', 'Unknown webhook'],
    [10062, 'gone', 'Unknown interaction'],
    [20009, 'rejected', 'Explicit content cannot be sent to the desired recipient(s)'],
    [20016, 'rate_limited', 'This action cannot be performed due to slowmode rate limit'],
    [
      20028,
      'rate_limited',
      'The write action you are performing on the channel has hit the write rate limit',
    ],
    [20029, 'rate_limited', 'The write action you are performing on the server has hit the write rate limit'],
    [30010, 'rejected', 'Maximum number of reactions reached (20)'],
    [30015, 'rejected', 'Maximum number of attachments in a message reached (10)'],
    [30046, 'rejected', 'Maximum number of edits to messages older than 1 hour reached. Try again later'],
    [40001, 'unauthorized', 'Unauthorized. Provide a valid token and try again'],
    [40004, 'unavailable', 'Send messages has been temporarily disabled'],
    [40005, 'rejected', 'Request entity too large. Try sending something smaller in size'],
    [40006, 'unavailable', 'This feature has been temporarily disabled server-side'],
    [40058, 'gone', 'Cannot send a message in a forum channel'],
    [40060, 'rejected', 'Interaction has already been acknowledged'],
    [40062, 'rate_limited', 'Service resource is being rate limited'],
    [40333, 'unavailable', 'Cloudflare is blocking your request'],
    [50001, 'unauthorized', 'Missing access'],
    [50005, 'gone', 'Cannot edit a message authored by another user'],
    [50006, 'rejected', 'Cannot send an empty message'],
    [50007, 'gone', 'Cannot send messages to this user'],
    [50008, 'gone', 'Cannot send messages in a non-text channel'],
    [50013, 'unauthorized', 'You lack permissions to perform that action'],
    [50014, 'unauthorized', 'Invalid authentication token provided'],
    [50021, 'rejected', 'Cannot execute action on a system message'],
    [50024, 'gone', 'Cannot execute action on this channel type'],
    [50027, 'gone', 'Invalid webhook token provided'],
    [50035, 'rejected', 'Invalid form body'],
    [50045, 'rejected', 'File uploaded exceeds the maximum size'],
    [50046, 'rejected', 'Invalid file uploaded'],
    [50083, 'rejected', 'Tried to perform an operation on an archived thread'],
    [50109, 'rejected', 'The request body contains invalid JSON.'],
    [50278, 'gone', 'Cannot send messages to this user due to having no mutual guilds'],
    [90001, 'rejected', 'Reaction was blocked'],
    [130000, 'unavailable', 'API resource is currently overloaded. Try again a little later'],
    [160002, 'unauthorized', 'Cannot reply without permission to read message history'],
    [160004, 'gone', 'A thread has already been created for this message'],
    [160005, 'gone', 'Thread is locked'],
    [160006, 'rejected', 'Maximum number of active threads reached'],
    [160009, 'unauthorized', 'Cannot reference a message without permission to read message history'],
    [200000, 'rejected', 'Message was blocked by automatic moderation'],
    [200001, 'rejected', 'Title was blocked by automatic moderation'],
    [240000, 'rejected', 'Message blocked by harmful links filter'],
    [400001, 'rejected', 'Access to file uploads has been limited for this guild'],
  ];

  for (const [code, means, text] of MEANS) {
    it(`takes code ${code} (${text}) for ${means}`, () => {
      assert.equal(
        DISCORD_ERROR_CODES[means].includes(code),
        true,
        'the code is not in the list of its meaning',
      );
      // The code decides, also where the status alone would say something else.
      for (const status of [400, 403, 404, 401, 500, 503]) {
        assert.equal(chatErrorCodeOf(refused(status, code)), means, `with status ${status}`);
      }
    });
  }

  it('knows exactly the codes of that table, each once', () => {
    const listed = Object.values(DISCORD_ERROR_CODES).flat();
    assert.equal(new Set(listed).size, listed.length, 'a code stands in two lists, or twice in one');
    assert.deepEqual(
      [...listed].sort((one, other) => one - other),
      MEANS.map(([code]) => code),
    );
    assert.deepEqual(Object.keys(DISCORD_ERROR_CODES).sort(), [
      'gone',
      'rate_limited',
      'rejected',
      'unauthorized',
      'unavailable',
    ]);
  });

  it('has a row for every code the plan of the adapter names', () => {
    const named = [
      10003, 10008, 10014, 10062, 50007, 50001, 50013, 50035, 50083, 160004, 160005, 30046, 40060,
    ];
    const listed = new Set(Object.values(DISCORD_ERROR_CODES).flat());
    for (const code of named) assert.equal(listed.has(code), true, `${code}`);
  });

  it('takes a 429 for rate_limited whatever code comes with it', () => {
    for (const code of [undefined, 0, 20028, 50035, 10003, 50013, 99999]) {
      assert.equal(chatErrorCodeOf(refused(429, code)), 'rate_limited', String(code));
    }
  });

  it('takes a 401 for unauthorized with no code, with 0 and with a code it does not know', () => {
    for (const code of [undefined, 0, 99999, 10007]) {
      assert.equal(chatErrorCodeOf(refused(401, code)), 'unauthorized', String(code));
    }
  });

  it('takes a failure of the server for unavailable with no code, with 0 and with a code it does not know', () => {
    for (const status of [500, 501, 502, 503, 504, 599]) {
      for (const code of [undefined, 0, 99999, 10007]) {
        assert.equal(chatErrorCodeOf(refused(status, code)), 'unavailable', `${status} ${code}`);
      }
    }
  });

  it('takes a code it does not know for rejected, whatever the status of the refusal says', () => {
    for (const status of [400, 403, 404, 405, 408, 409, 413, 422, 499]) {
      for (const code of [99999, 10007, 10004, 50033, 1, -1]) {
        assert.equal(chatErrorCodeOf(refused(status, code)), 'rejected', `${status} ${code}`);
      }
    }
  });

  it('reads the status alone when no code came, or the code 0 that names nothing', () => {
    const byStatus: readonly (readonly [status: number, means: ChatErrorCode])[] = [
      [400, 'rejected'],
      [402, 'rejected'],
      [403, 'unauthorized'],
      [404, 'rejected'],
      [405, 'rejected'],
      [408, 'unavailable'],
      [409, 'rejected'],
      [413, 'rejected'],
      [415, 'rejected'],
      [422, 'rejected'],
      [499, 'rejected'],
    ];
    for (const [status, means] of byStatus) {
      assert.equal(chatErrorCodeOf(refused(status)), means, `${status} without a code`);
      assert.equal(chatErrorCodeOf(refused(status, 0)), means, `${status} with code 0`);
    }
  });

  it('ends no task for a status alone: only a code that names what is not there means gone', () => {
    const named = new Set(DISCORD_ERROR_CODES.gone);
    for (let status = 100; status <= 599; status += 1) {
      for (const code of [undefined, 0, 1, 10004, 10007, 10013, 50033, 99999]) {
        assert.notEqual(chatErrorCodeOf(refused(status, code)), 'gone', `${status} ${code}`);
      }
    }
    for (const code of named) assert.equal(chatErrorCodeOf(refused(404, code)), 'gone', `${code}`);
    // A thread that is closed opens again with the next message: its task goes on.
    assert.equal(named.has(50083), false);
    assert.equal(chatErrorCodeOf(refused(400, 50083)), 'rejected');
  });

  it('asks for a person only where one has to repair something', () => {
    // The gateway client ends for good on `unauthorized`, so nothing that passes by itself is it.
    const repairs = (failure: RestFailure): boolean => chatErrorCodeOf(failure) === 'unauthorized';
    assert.equal(repairs({ route: 'R', kind: 'no_token' }), true);
    assert.equal(repairs(refused(401)), true);
    assert.equal(repairs(refused(403)), true);
    for (const code of [40001, 50014, 50001, 50013, 160002, 160009]) {
      assert.equal(repairs(refused(403, code)), true, `${code}`);
    }
    // A block of the address, a limit, a failure of the server and a page in front of the API pass.
    assert.equal(repairs(refused(403, 40333)), false);
    assert.equal(repairs(refused(403, 20028)), false);
    assert.equal(repairs(refused(503)), false);
    assert.equal(repairs({ route: 'R', kind: 'unreadable', status: 403, why: 'not_json' }), false);
    assert.equal(repairs({ route: 'R', kind: 'unreadable', status: 401, why: 'not_json' }), false);
    assert.equal(repairs({ route: 'R', kind: 'rate_limited' }), false);
    for (const why of ['network', 'timeout', 'aborted', 'held_back'] as const) {
      assert.equal(repairs({ route: 'R', kind: 'no_answer', why }), false, why);
    }
  });

  it('takes what was never sent for the fault of the request, or of the token', () => {
    assert.equal(
      chatErrorCodeOf({ route: 'R', kind: 'invalid', what: 'the channel id is not an id' }),
      'rejected',
    );
    assert.equal(chatErrorCodeOf({ route: 'R', kind: 'no_token' }), 'unauthorized');
  });

  it('takes no answer, and an answer that is not the API, for unavailable', () => {
    for (const why of ['network', 'timeout', 'aborted', 'held_back'] as const) {
      assert.equal(chatErrorCodeOf({ route: 'R', kind: 'no_answer', why }), 'unavailable', why);
    }
    for (const why of ['unexpected_status', 'too_large', 'not_json', 'wrong_shape'] as const) {
      for (const status of [200, 302, 401, 403, 404, 502]) {
        assert.equal(
          chatErrorCodeOf({ route: 'R', kind: 'unreadable', status, why }),
          'unavailable',
          `${why} ${status}`,
        );
      }
    }
  });

  it('takes a rate limit for rate_limited, with or without a delay and whatever its code', () => {
    assert.equal(chatErrorCodeOf({ route: 'R', kind: 'rate_limited' }), 'rate_limited');
    assert.equal(
      chatErrorCodeOf({ route: 'R', kind: 'rate_limited', retryAfterMs: 5, code: 50035 }),
      'rate_limited',
    );
  });

  it('means the same for an answer as it was read and as it is judged', () => {
    const meaningOf = (status: number, body: unknown, headers: Record<string, string> = {}): ChatErrorCode =>
      chatErrorCodeOf(failureOf(readAnswer(USER, answer(status, jsonBytes(body), headers))));
    assert.equal(meaningOf(404, { message: 'Unknown channel', code: 10003 }), 'gone');
    assert.equal(meaningOf(403, { message: 'Missing access', code: 50001 }), 'unauthorized');
    assert.equal(meaningOf(401, { message: '401: Unauthorized', code: 0 }), 'unauthorized');
    assert.equal(meaningOf(400, { message: 'Invalid Form Body', code: 50035 }), 'rejected');
    assert.equal(meaningOf(500, { message: '500: Internal Server Error', code: 0 }), 'unavailable');
    assert.equal(meaningOf(429, { message: 'You are being rate limited.', retry_after: 1 }), 'rate_limited');
    assert.equal(meaningOf(404, 'a page that is not found'), 'unavailable');
    assert.equal(meaningOf(302, {}), 'unavailable');
    assert.equal(meaningOf(404, { message: '404: Not Found', code: 0 }), 'rejected');
    assert.equal(meaningOf(401, { message: 'Invalid webhook token provided', code: 50027 }), 'gone');
    assert.equal(meaningOf(404, { message: 'Unknown webhook', code: 10015 }), 'gone');
    assert.equal(meaningOf(421, { message: 'Unknown channel', code: 10003 }), 'unavailable');
  });
});

// ----------------------------------------------------------------------------- what a failure says

describe('Discord REST shape: a failure as one line', () => {
  const R = 'POST /channels/:channel/messages';
  const LINES: readonly (readonly [failure: RestFailure, line: string])[] = [
    [
      { route: R, kind: 'invalid', what: 'the channel id is not an id' },
      `${R}: not sent: the channel id is not an id`,
    ],
    [{ route: R, kind: 'no_token' }, `${R}: not sent: there is no bot token that can be sent`],
    [
      { route: R, kind: 'no_answer', why: 'network' },
      `${R}: no answer: the connection could not be made, or broke`,
    ],
    [{ route: R, kind: 'no_answer', why: 'timeout' }, `${R}: no answer within the time of the call`],
    [{ route: R, kind: 'no_answer', why: 'aborted' }, `${R}: no answer: the caller gave the call up`],
    [
      { route: R, kind: 'no_answer', why: 'held_back' },
      `${R}: not sent: too many requests were refused within ten minutes`,
    ],
    [
      { route: R, kind: 'unreadable', status: 302, why: 'unexpected_status' },
      `${R}: status 302 with no answer of the API: a status that is neither a success nor a refusal`,
    ],
    [
      { route: R, kind: 'unreadable', status: 200, why: 'too_large' },
      `${R}: status 200 with no answer of the API: more than the client reads of an answer`,
    ],
    [
      { route: R, kind: 'unreadable', status: 502, why: 'not_json' },
      `${R}: status 502 with no answer of the API: no JSON`,
    ],
    [
      { route: R, kind: 'unreadable', status: 200, why: 'wrong_shape' },
      `${R}: status 200 with no answer of the API: not the JSON this call is due`,
    ],
    [{ route: R, kind: 'refused', status: 500 }, `${R}: refused with status 500`],
    [{ route: R, kind: 'refused', status: 404, code: 0 }, `${R}: refused with status 404 and code 0`],
    [
      {
        route: R,
        kind: 'refused',
        status: 403,
        code: 50013,
        message: 'You lack permissions to perform that action',
      },
      `${R}: refused with status 403 and code 50013: You lack permissions to perform that action`,
    ],
    [
      {
        route: R,
        kind: 'refused',
        status: 400,
        code: 50035,
        message: 'Invalid Form Body',
        detail: 'content: BASE_TYPE_MAX_LENGTH',
      },
      `${R}: refused with status 400 and code 50035: Invalid Form Body (content: BASE_TYPE_MAX_LENGTH)`,
    ],
    [
      { route: R, kind: 'refused', status: 400, detail: 'content: X' },
      `${R}: refused with status 400 (content: X)`,
    ],
    [{ route: R, kind: 'rate_limited' }, `${R}: rate limited`],
    [{ route: R, kind: 'rate_limited', retryAfterMs: 1500 }, `${R}: rate limited for 1500 ms`],
    [
      { route: R, kind: 'rate_limited', retryAfterMs: 0, scope: 'global' },
      `${R}: rate limited (global) for 0 ms`,
    ],
    [
      {
        route: R,
        kind: 'rate_limited',
        scope: 'shared',
        bucket: 'abcd1234',
        code: 20028,
        message: 'slow down',
      },
      `${R}: rate limited (shared)`,
    ],
  ];

  for (const [failure, line] of LINES) {
    it(`says "${line.slice(R.length + 2)}"`, () => {
      assert.equal(describeFailure(failure), line);
    });
  }

  it('says every failure it is handed on one line of a length that has a bound', () => {
    const long = 'm'.repeat(5000);
    const read = failureOf(
      readAnswer(
        { route: R, due: 'message' },
        answer(
          400,
          jsonBytes({
            code: 50035,
            message: `${long}\n${long}`,
            errors: { [long]: { _errors: [{ code: long }] } },
          }),
        ),
      ),
    );
    for (const failure of [read, ...LINES.map(([failure]) => failure)]) {
      const line = describeFailure(failure);
      assert.doesNotMatch(line, /[\p{Cc}\p{Zl}\p{Zp}]/u);
      assert.ok(line.length <= R.length + 2 * TEXT_LIMIT + 60, `${line.length} characters`);
    }
  });
});

// ----------------------------------------------------------------------------- refused requests

describe('Discord REST shape: the answers Discord counts toward a block of the address', () => {
  const counts = (status: number, headers: Record<string, string> = {}): boolean =>
    countsTowardBlock(answer(status, new Uint8Array(0), headers));

  it('counts every 401 and every 403', () => {
    assert.equal(counts(401), true);
    assert.equal(counts(403), true);
    assert.equal(counts(401, { 'x-ratelimit-scope': 'shared' }), true);
    assert.equal(counts(403, { 'x-ratelimit-scope': 'shared' }), true);
  });

  it('counts a 429 unless it is the limit of a resource others used up', () => {
    assert.equal(counts(429), true);
    assert.equal(counts(429, { 'x-ratelimit-scope': 'user' }), true);
    assert.equal(counts(429, { 'x-ratelimit-scope': 'global' }), true);
    assert.equal(counts(429, { 'x-ratelimit-scope': 'something else' }), true);
    assert.equal(counts(429, { 'x-ratelimit-scope': 'shared' }), false);
    assert.equal(counts(429, { 'x-ratelimit-scope': ' Shared ' }), false);
  });

  it('counts no other answer', () => {
    for (const status of [200, 204, 302, 400, 402, 404, 405, 408, 413, 428, 430, 500, 502, 503]) {
      assert.equal(counts(status), false, `${status}`);
    }
  });

  it('forgets a counted answer ten minutes after it came, and keeps the others in their order', () => {
    const now = 1_800_000_000_000;
    const times = [now - 600_001, now - 600_000, now - 599_999, now - 300_000, now - 1, now];
    assert.deepEqual(stillCounted(times, now), [now - 599_999, now - 300_000, now - 1, now]);
    assert.deepEqual(stillCounted(times, now + 599_998), [now - 1, now]);
    assert.deepEqual(stillCounted(times, now + 599_999), [now]);
    assert.deepEqual(stillCounted(times, now + 600_000), []);
    assert.deepEqual(stillCounted([], now), []);
    assert.deepEqual(times.length, 6, 'the list it was handed is as it was');
  });

  it('counts an answer of a clock that was set back since as one of now, so that it is forgotten in ten minutes', () => {
    const now = 1_800_000_000_000;
    const ahead = [now + 86_400_000, now + 5, now - 5];
    assert.deepEqual(stillCounted(ahead, now), [now, now, now - 5]);
    const kept = stillCounted(ahead, now);
    assert.deepEqual(stillCounted(kept, now + 599_999), [now, now]);
    assert.deepEqual(stillCounted(kept, now + 600_000), []);
  });
});

// ----------------------------------------------------------------------------- purity

describe('Discord REST shape: the pure part stays pure', () => {
  const source = readFileSync(join(import.meta.dirname, '../../src/adapters/discord-rest-shape.ts'), 'utf8');
  /** The code without its comments. An address in a string loses its end, which changes nothing here. */
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

  it('imports one type and nothing that could reach outside the process', () => {
    const imports = code.match(/^import .*$/gm) ?? [];
    assert.deepEqual(imports, ["import type { ChatErrorCode } from '../ports.ts';"]);
    assert.doesNotMatch(code, /\brequire\s*\(|\bimport\s*\(/);
  });

  it('opens no connection, reads no clock, no file and no environment, and draws no random number', () => {
    for (const name of [
      'fetch',
      'WebSocket',
      'XMLHttpRequest',
      'process',
      'Date',
      'performance',
      'setTimeout',
      'setInterval',
      'setImmediate',
      'queueMicrotask',
      'console',
      'crypto',
      'Buffer',
      'globalThis',
    ]) {
      assert.doesNotMatch(code, new RegExp(`\\b${name}\\b`), `${name} stands in the pure part`);
    }
    assert.doesNotMatch(code, /Math\.random/);
  });

  it('keeps no state: nothing at its top can be assigned again', () => {
    assert.doesNotMatch(code, /^(?:export\s+)?(?:let|var)\s/m);
  });
});
