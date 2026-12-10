import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';

import {
  type ApplicationAnswer,
  askApplication,
  askBot,
  askChannel,
  askGuilds,
  askSessionStarts,
  type ChannelAnswer,
  type CheckRest,
  clockSkewOf,
  type DiscordCheckOptions,
  type DiscordRefusal,
  type GuildsAnswer,
  type Heard,
  readApplication,
  readBot,
  readChannel,
  readGuilds,
  readSessionStarts,
  refusalOf,
} from '../../src/adapters/discord-check.ts';
import type { DiscordRestOptions } from '../../src/adapters/discord-rest.ts';
import type { RestFailure, RestResult } from '../../src/adapters/discord-rest-shape.ts';
import { chatErrorCodeOf, DISCORD_ERROR_CODES } from '../../src/adapters/discord-rest-shape.ts';
import { blockedConnections, installLoopbackGuard } from '../fakes/loopback-guard.ts';

// The questions to Discord that need no connection: what each answer of the REST client comes to,
// as tables, and each question against an HTTP server on 127.0.0.1 that answers what the test
// says. Nothing here may reach the real service: every connection that is not loopback is refused
// and counted, and the count is asserted to be zero when the file is done. The questions against
// the stand-in Discord are in test/contract/discord-check.test.ts.
installLoopbackGuard();
after(() => {
  assert.deepEqual(blockedConnections, [], 'a request tried to leave the machine');
});

/** Assembled at run time: no token-shaped literal sits in this file. */
const TOKEN = ['planted', 'token', 'of', 'the', 'check', 'marker'].join('.');

/** Synthetic ids: each holds eight zeros in a row, which no real id does. */
const BOT = '100000000000000801';
const APPLICATION = '100000000000000802';
const OWNER = '100000000000000803';
const SERVER = '100000000000000804';
const CHANNEL = '100000000000000805';
const TEAM = '100000000000000806';
const OTHER = '100000000000000807';

/** No test here may hang: a request that is never answered ends by its own time limit. */
const QUICK = { timeout: 20_000 } as const;

const UNREACHABLE: DiscordRefusal = { ok: false, problem: 'unreachable' };

/** The switch for the content of messages, as a bot in few servers shows it. */
const MESSAGE_CONTENT_LIMITED = 1 << 19;

const USER = { id: BOT, username: 'bridge-bot', discriminator: '0', bot: true };
const APPLICATION_JSON = {
  id: APPLICATION,
  name: 'bridge',
  bot_public: false,
  owner: { id: OWNER, username: 'owner' },
  team: null,
  flags: MESSAGE_CONTENT_LIMITED,
  flags_new: String(MESSAGE_CONTENT_LIMITED),
  interactions_endpoint_url: null,
};
const CHANNEL_JSON = { id: CHANNEL, type: 0, guild_id: SERVER, name: 'machine-one' };
const GATEWAY_JSON = {
  url: 'wss://gateway.example.invalid/',
  shards: 1,
  session_start_limit: { total: 1000, remaining: 998, reset_after: 3_600_000, max_concurrency: 1 },
};
const GUILDS_JSON = [{ id: SERVER, name: 'machines', owner: false, permissions: '0' }];

/** What was heard of an answer that named no time. */
const SILENT: Heard = {};

const yes = <T>(value: T): RestResult<T> => ({ ok: true, value });
const no = (failure: RestFailure): RestResult<never> => ({ ok: false, failure });

const ROUTE_ASKED = 'GET /users/@me';

/** A refusal of Discord as the REST client hands it on. */
function refusedWith(status: number, code?: number, message?: string): RestFailure {
  return {
    route: ROUTE_ASKED,
    kind: 'refused',
    status,
    ...(code === undefined ? {} : { code }),
    ...(message === undefined ? {} : { message }),
  };
}

// ----------------------------------------------------------------------------- what a failure comes to

describe('refusalOf', () => {
  type Row = readonly [what: string, failure: RestFailure, comes: DiscordRefusal];

  const NOT_REACHED: readonly Row[] = [
    ['no connection', { route: ROUTE_ASKED, kind: 'no_answer', why: 'network' }, UNREACHABLE],
    ['no answer in time', { route: ROUTE_ASKED, kind: 'no_answer', why: 'timeout' }, UNREACHABLE],
    ['a call that was given up', { route: ROUTE_ASKED, kind: 'no_answer', why: 'aborted' }, UNREACHABLE],
    ['a client that holds back', { route: ROUTE_ASKED, kind: 'no_answer', why: 'held_back' }, UNREACHABLE],
    [
      'a redirect',
      { route: ROUTE_ASKED, kind: 'unreadable', status: 302, why: 'unexpected_status' },
      { ...UNREACHABLE, status: 302 },
    ],
    [
      'a server that does not answer for the address',
      { route: ROUTE_ASKED, kind: 'unreadable', status: 421, why: 'unexpected_status' },
      { ...UNREACHABLE, status: 421 },
    ],
    [
      'the page of something in front of the API',
      { route: ROUTE_ASKED, kind: 'unreadable', status: 502, why: 'not_json' },
      { ...UNREACHABLE, status: 502 },
    ],
    [
      'a yes that is not what the question is due',
      { route: ROUTE_ASKED, kind: 'unreadable', status: 200, why: 'wrong_shape' },
      { ...UNREACHABLE, status: 200 },
    ],
    [
      'more than is read of an answer',
      { route: ROUTE_ASKED, kind: 'unreadable', status: 200, why: 'too_large' },
      { ...UNREACHABLE, status: 200 },
    ],
    [
      'too many requests',
      { route: ROUTE_ASKED, kind: 'rate_limited', retryAfterMs: 1500, scope: 'user' },
      { ...UNREACHABLE, status: 429 },
    ],
    [
      'too many requests, with a code and words',
      { route: ROUTE_ASKED, kind: 'rate_limited', code: 20016, message: 'slow down' },
      { ...UNREACHABLE, status: 429, code: 20016 },
    ],
    [
      'a failure on the side of Discord',
      refusedWith(500, 0, '500: Internal Server Error'),
      { ...UNREACHABLE, status: 500 },
    ],
    ['a gateway that is down', refusedWith(503), { ...UNREACHABLE, status: 503 }],
    ['a server that gave up waiting for the request', refusedWith(408), { ...UNREACHABLE, status: 408 }],
    [
      'what stands in front of the API and blocks the request',
      refusedWith(403, 40333),
      { ...UNREACHABLE, status: 403, code: 40333 },
    ],
    ['an API that is overloaded', refusedWith(400, 130000), { ...UNREACHABLE, status: 400, code: 130000 }],
    ['a limit that came as a code', refusedWith(400, 40062), { ...UNREACHABLE, status: 400, code: 40062 }],
    // The code decides before the status does, as it does for the daemon: nothing judged the token.
    [
      'a block in front of the API under the status of a refused token',
      refusedWith(401, 40333),
      { ...UNREACHABLE, status: 401, code: 40333 },
    ],
  ];

  const JUDGED: readonly Row[] = [
    [
      'no token that can be sent',
      { route: ROUTE_ASKED, kind: 'no_token' },
      { ok: false, problem: 'no_token' },
    ],
    ['a refused token', refusedWith(401), { ok: false, problem: 'token_refused', status: 401 }],
    [
      'a refused token, in the words of the API',
      refusedWith(401, 0, '401: Unauthorized'),
      { ok: false, problem: 'token_refused', status: 401 },
    ],
    [
      'a refused token with a code nobody knows',
      refusedWith(401, 99_999),
      { ok: false, problem: 'token_refused', status: 401, code: 99_999 },
    ],
    [
      'the code for a token that is not valid, under another status',
      refusedWith(403, 40001),
      { ok: false, problem: 'token_refused', status: 403, code: 40001 },
    ],
    [
      'the code for an invalid authentication token',
      refusedWith(400, 50014),
      { ok: false, problem: 'token_refused', status: 400, code: 50014 },
    ],
    [
      'a missing permission',
      refusedWith(403, 50001),
      { ok: false, problem: 'refused', status: 403, code: 50001 },
    ],
    ['a 403 that names nothing', refusedWith(403), { ok: false, problem: 'refused', status: 403 }],
    [
      'an unknown channel',
      refusedWith(404, 10003),
      { ok: false, problem: 'refused', status: 404, code: 10003 },
    ],
    ['a 404 that names nothing', refusedWith(404, 0), { ok: false, problem: 'refused', status: 404 }],
    [
      'a form that was refused field by field',
      { ...refusedWith(400, 50035, 'Invalid Form Body'), detail: 'name: BASE_TYPE_REQUIRED' } as RestFailure,
      { ok: false, problem: 'refused', status: 400, code: 50035 },
    ],
    [
      'a question that cannot be asked',
      { route: ROUTE_ASKED, kind: 'invalid', what: 'the channel id is not an id' },
      { ok: false, problem: 'refused' },
    ],
  ];

  for (const [what, failure, comes] of [...NOT_REACHED, ...JUDGED]) {
    it(`takes ${what} for ${comes.problem}`, () => {
      assert.deepEqual(refusalOf(failure), comes);
    });
  }

  it('hands on the status and the code as numbers, and nothing Discord wrote', () => {
    const wordy: RestFailure = {
      ...refusedWith(403, 50013, `You lack permissions, ${TOKEN}`),
      detail: `somewhere: ${TOKEN}`,
    } as RestFailure;
    assert.deepEqual(refusalOf(wordy), { ok: false, problem: 'refused', status: 403, code: 50013 });
    const limited: RestFailure = {
      route: ROUTE_ASKED,
      kind: 'rate_limited',
      bucket: TOKEN,
      message: TOKEN,
      scope: 'global',
    };
    assert.deepEqual(refusalOf(limited), { ...UNREACHABLE, status: 429 });
  });

  it('leaves out a status that is none and a code that names nothing', () => {
    for (const status of [0, 99, 1000, 200.5, Number.NaN, -401]) {
      const read = refusalOf({ route: ROUTE_ASKED, kind: 'unreadable', status, why: 'unexpected_status' });
      assert.deepEqual(read, UNREACHABLE, String(status));
    }
    for (const code of [0, -1, 1.5, Number.NaN, 2 ** 53, Number.POSITIVE_INFINITY]) {
      assert.deepEqual(
        refusalOf(refusedWith(403, code)),
        { ok: false, problem: 'refused', status: 403 },
        String(code),
      );
    }
  });

  /** Every status an answer that refuses can carry, with every code the bridge knows and some it does not. */
  function everyRefusal(): RestFailure[] {
    const statuses = [400, 401, 403, 404, 405, 408, 409, 413, 422, 500, 502, 503, 504, 599];
    const codes = [undefined, 0, 12_345, ...Object.values(DISCORD_ERROR_CODES).flat()];
    return statuses.flatMap((status) => codes.map((code) => refusedWith(status, code)));
  }

  it('takes for unreachable exactly what the start of the daemon asks again', () => {
    const failures = [...NOT_REACHED, ...JUDGED].map(([, failure]) => failure).concat(everyRefusal());
    assert.ok(failures.length > 500, `${failures.length} failures`);
    for (const failure of failures) {
      const means = chatErrorCodeOf(failure);
      const askedAgain = means === 'unavailable' || means === 'rate_limited';
      assert.equal(refusalOf(failure).problem === 'unreachable', askedAgain, JSON.stringify(failure));
    }
  });

  it('takes for a refused token exactly a 401 and the two codes that speak of the token, where Discord was reached', () => {
    for (const failure of everyRefusal()) {
      if (failure.kind !== 'refused') continue;
      const { problem } = refusalOf(failure);
      if (problem === 'unreachable') continue;
      const ofToken = failure.status === 401 || failure.code === 40001 || failure.code === 50014;
      assert.equal(problem, ofToken ? 'token_refused' : 'refused', JSON.stringify(failure));
    }
  });
});

// ----------------------------------------------------------------------------- what a yes comes to

describe('readBot', () => {
  it('names the user of the bot by its id', () => {
    assert.deepEqual(readBot(yes(USER), SILENT, TOKEN), { ok: true, botUserId: BOT });
  });

  it('takes an answer that names no id of Discord for a refusal without a number', () => {
    for (const id of ['', '7', '1234567890123456', '0'.repeat(18), `0${BOT.slice(1)}`, `${BOT}000`, 'bot']) {
      assert.deepEqual(
        readBot(yes({ ...USER, id }), SILENT, TOKEN),
        { ok: false, problem: 'refused' },
        JSON.stringify(id),
      );
    }
  });

  it('says of a failure what refusalOf says of it', () => {
    for (const failure of [
      refusedWith(401),
      refusedWith(503),
      refusedWith(403, 50001),
      { route: ROUTE_ASKED, kind: 'no_token' } as RestFailure,
    ]) {
      assert.deepEqual(readBot(no(failure), SILENT, TOKEN), refusalOf(failure));
    }
  });
});

describe('readApplication', () => {
  const read = (fields: Record<string, unknown>): ApplicationAnswer =>
    readApplication(yes({ id: APPLICATION, ...fields }), SILENT, TOKEN);

  /** The answer about an application that says nothing but its id. */
  const BARE = {
    ok: true,
    applicationId: APPLICATION,
    messageContent: false,
    interactionsEndpoint: false,
    ownedByTeam: false,
  };

  it('reads the application as the documentation shows one', () => {
    assert.deepEqual(readApplication(yes(APPLICATION_JSON), SILENT, TOKEN), {
      ok: true,
      applicationId: APPLICATION,
      messageContent: true,
      interactionsEndpoint: false,
      publicBot: false,
      ownedByTeam: false,
      ownerUserId: OWNER,
    });
    assert.deepEqual(read({}), BARE);
  });

  it('takes an answer that names no id of Discord for a refusal without a number', () => {
    for (const id of ['', '7', '1234567890123456', `${APPLICATION}000`]) {
      assert.deepEqual(
        readApplication(yes({ ...APPLICATION_JSON, id }), SILENT, TOKEN),
        { ok: false, problem: 'refused' },
        JSON.stringify(id),
      );
    }
  });

  it('finds the switch for the content of messages in either place of the flags, in either of its two forms, and nowhere else', () => {
    const WHOLE = 1 << 18;
    const LIMITED = 1 << 19;
    const rows: readonly (readonly [fields: Record<string, unknown>, shows: boolean])[] = [
      [{}, false],
      [{ flags: null, flags_new: null }, false],
      [{ flags: 0, flags_new: '0' }, false],
      [{ flags: LIMITED }, true],
      [{ flags: WHOLE }, true],
      [{ flags: WHOLE | LIMITED | (1 << 12) | (1 << 23) }, true],
      [{ flags_new: String(LIMITED) }, true],
      [{ flags_new: String(WHOLE) }, true],
      [{ flags: 0, flags_new: String(LIMITED) }, true],
      [{ flags: LIMITED, flags_new: '0' }, true],
      [{ flags: null, flags_new: String(LIMITED) }, true],
      // A flag beyond the 31 bits of the number stands in the text alone, beside the switch.
      [{ flags_new: String((1n << 40n) | BigInt(LIMITED)) }, true],
      [{ flags: 2 ** 40 + LIMITED }, true],
      // The neighbours of the two bits are other flags.
      [{ flags: 1 << 17 }, false],
      [{ flags: 1 << 20 }, false],
      [{ flags: (1 << 13) | (1 << 15) }, false],
      [{ flags_new: String(1n << 40n) }, false],
      // Each place is read in the form the documentation gives it, and in no other.
      [{ flags: String(LIMITED) }, false],
      [{ flags_new: LIMITED }, false],
      [{ flags: -1 }, false],
      [{ flags: LIMITED + 0.5 }, false],
      [{ flags: 2 ** 53 }, false],
      [{ flags: Number.POSITIVE_INFINITY }, false],
      [{ flags: true }, false],
      [{ flags: [LIMITED] }, false],
      [{ flags: { value: LIMITED } }, false],
      [{ flags_new: `0x${LIMITED.toString(16)}` }, false],
      [{ flags_new: ` ${LIMITED}` }, false],
      [{ flags_new: `-${LIMITED}` }, false],
      [{ flags_new: `${LIMITED}.0` }, false],
      [{ flags_new: '' }, false],
      // The longest text that is read has 39 digits: ten to the power of 38, and the switch.
      [{ flags_new: `1${'0'.repeat(32)}${LIMITED}` }, true],
      // What is longer than a set of 128 flags is written is not read as flags, whatever it holds.
      [{ flags_new: `1${'0'.repeat(34)}${LIMITED}` }, false],
    ];
    for (const [fields, shows] of rows) {
      const answer = read(fields);
      assert.equal(answer.ok && answer.messageContent, shows, JSON.stringify(fields));
    }
    // The longest text that is read: 39 digits.
    const longest = '9'.repeat(39);
    const shows = (BigInt(longest) & BigInt(WHOLE | LIMITED)) !== 0n;
    const answer = read({ flags_new: longest });
    assert.equal(answer.ok && answer.messageContent, shows);
  });

  it('says that the application has an interactions endpoint for an address in its place, and for nothing else', () => {
    const rows: readonly (readonly [value: unknown, has: boolean])[] = [
      ['https://example.com/interactions', true],
      ['x', true],
      [null, false],
      ['', false],
      [0, false],
      [false, false],
      [true, false],
      [{}, false],
      [['https://example.com/interactions'], false],
    ];
    for (const [value, has] of rows) {
      const answer = read({ interactions_endpoint_url: value });
      assert.equal(answer.ok && answer.interactionsEndpoint, has, JSON.stringify(value));
    }
  });

  it('says whether anybody may add the bot only where the answer says so plainly', () => {
    assert.deepEqual(read({ bot_public: true }), { ...BARE, publicBot: true });
    assert.deepEqual(read({ bot_public: false }), { ...BARE, publicBot: false });
    for (const value of [undefined, null, 'true', 'false', 1, 0, {}, []]) {
      const answer = read(value === undefined ? {} : { bot_public: value });
      assert.deepEqual(answer, BARE, JSON.stringify(value));
      assert.equal('publicBot' in answer, false);
    }
  });

  it('says whether the bot joins a server only through the full OAuth2 code grant only where the answer says so plainly', () => {
    assert.deepEqual(read({ bot_require_code_grant: true }), { ...BARE, requiresCodeGrant: true });
    assert.deepEqual(read({ bot_require_code_grant: false }), { ...BARE, requiresCodeGrant: false });
    for (const value of [undefined, null, 'true', 'false', 1, 0, {}, []]) {
      const answer = read(value === undefined ? {} : { bot_require_code_grant: value });
      assert.deepEqual(answer, BARE, JSON.stringify(value));
      assert.equal('requiresCodeGrant' in answer, false);
    }
    // It is a switch of its own: whether anybody may add the bot says nothing of it.
    assert.deepEqual(read({ bot_public: true, bot_require_code_grant: false }), {
      ...BARE,
      publicBot: true,
      requiresCodeGrant: false,
    });
    assert.deepEqual(
      readApplication(yes({ ...APPLICATION_JSON, bot_require_code_grant: true }), SILENT, TOKEN),
      {
        ok: true,
        applicationId: APPLICATION,
        messageContent: true,
        interactionsEndpoint: false,
        publicBot: false,
        requiresCodeGrant: true,
        ownedByTeam: false,
        ownerUserId: OWNER,
      },
    );
  });

  it('names who owns the application: its owner, or the user who owns the team it belongs to', () => {
    const teamUser = { id: TEAM, username: `team${TEAM}`, flags: 1 << 10 };
    const team = { id: TEAM, name: 'a team', owner_user_id: OTHER, members: [{ user: { id: OTHER } }] };
    type Owned = { ownedByTeam: boolean; ownerUserId?: string };
    const rows: readonly (readonly [what: string, fields: Record<string, unknown>, owned: Owned])[] = [
      ['a person', { owner: { id: OWNER }, team: null }, { ownedByTeam: false, ownerUserId: OWNER }],
      [
        'a person, and no word of a team',
        { owner: { id: OWNER } },
        { ownedByTeam: false, ownerUserId: OWNER },
      ],
      ['nobody the answer names', { team: null }, { ownedByTeam: false }],
      ['an owner without an id', { owner: { username: 'owner' }, team: null }, { ownedByTeam: false }],
      ['an owner whose id is none', { owner: { id: 'owner' }, team: null }, { ownedByTeam: false }],
      ['an owner whose id is a number', { owner: { id: 7 }, team: null }, { ownedByTeam: false }],
      ['an owner that is no object', { owner: OWNER, team: null }, { ownedByTeam: false }],
      ['a team', { owner: teamUser, team }, { ownedByTeam: true, ownerUserId: OTHER }],
      // The owner of an application of a team is the team itself, written as a user: no person.
      [
        'a team that names no user as its owner',
        { owner: teamUser, team: { ...team, owner_user_id: null } },
        { ownedByTeam: true },
      ],
      [
        'a team whose owner is no id',
        { owner: { id: OWNER }, team: { ...team, owner_user_id: 'x' } },
        { ownedByTeam: true },
      ],
      [
        'a user that is a team, and no team beside it',
        { owner: teamUser, team: null },
        { ownedByTeam: true },
      ],
      // What stands in the place of the team and is no object names no team.
      [
        'a list in the place of the team',
        { owner: { id: OWNER }, team: [team] },
        { ownedByTeam: false, ownerUserId: OWNER },
      ],
      [
        'a text in the place of the team',
        { owner: { id: OWNER }, team: 'a team' },
        { ownedByTeam: false, ownerUserId: OWNER },
      ],
    ];
    for (const [what, fields, owned] of rows) {
      const answer = read(fields);
      assert.deepEqual(answer, { ...BARE, ...owned }, what);
      assert.equal('ownerUserId' in answer, owned.ownerUserId !== undefined, what);
    }
  });

  it('says of a failure what refusalOf says of it', () => {
    for (const failure of [refusedWith(401), refusedWith(502), refusedWith(403, 50001)]) {
      assert.deepEqual(readApplication(no(failure), SILENT, TOKEN), refusalOf(failure));
    }
  });
});

describe('readChannel', () => {
  const read = (fields: Record<string, unknown>): ChannelAnswer =>
    readChannel(yes({ ...CHANNEL_JSON, ...fields }), CHANNEL, SILENT, TOKEN);

  it('says that the channel is a text channel, and which server it belongs to', () => {
    assert.deepEqual(read({}), { ok: true, channelId: CHANNEL, text: true, guildId: SERVER });
  });

  it('takes only the type of a text channel of a server for one', () => {
    // documented: resources/channel (Channel Types): 0 is GUILD_TEXT; the others are a direct
    // message, a voice channel, a category, an announcement channel, threads, a forum and so on.
    for (const type of [1, 2, 3, 4, 5, 10, 11, 12, 13, 14, 15, 16, 99]) {
      const answer = read({ type });
      assert.equal(answer.ok && answer.text, false, String(type));
    }
  });

  it('names the server only where the answer names one by an id of Discord', () => {
    for (const guild of [undefined, null, '', 'machines', 7, '123', [SERVER], { id: SERVER }]) {
      const { guild_id: _, ...without } = CHANNEL_JSON;
      const fields = guild === undefined ? without : { ...without, guild_id: guild };
      const answer = readChannel(yes(fields as never), CHANNEL, SILENT, TOKEN);
      assert.deepEqual(answer, { ok: true, channelId: CHANNEL, text: true }, JSON.stringify(guild));
    }
  });

  it('takes an answer about another channel than the one it asked for for a refusal without a number', () => {
    for (const id of [OTHER, SERVER, '7', '']) {
      assert.deepEqual(read({ id }), { ok: false, problem: 'refused' }, id);
    }
    // And a channel that was asked for under what is no id was never asked for at all.
    assert.deepEqual(readChannel(yes({ ...CHANNEL_JSON, id: '7' }), '7', SILENT, TOKEN), {
      ok: false,
      problem: 'refused',
    });
  });

  it('tells a channel the bot may not see and a channel that is not there from every other refusal', () => {
    const rows: readonly (readonly [what: string, RestFailure, comes: ChannelAnswer])[] = [
      [
        'missing access',
        refusedWith(403, 50001),
        { ok: false, problem: 'not_visible', status: 403, code: 50001 },
      ],
      [
        'a missing permission',
        refusedWith(403, 50013),
        { ok: false, problem: 'not_visible', status: 403, code: 50013 },
      ],
      ['a 403 that names nothing', refusedWith(403), { ok: false, problem: 'not_visible', status: 403 }],
      ['a 403 with a code of 0', refusedWith(403, 0), { ok: false, problem: 'not_visible', status: 403 }],
      [
        'an unknown channel',
        refusedWith(404, 10003),
        { ok: false, problem: 'not_found', status: 404, code: 10003 },
      ],
      [
        'an unknown channel under another status',
        refusedWith(400, 10003),
        { ok: false, problem: 'not_found', status: 400, code: 10003 },
      ],
      // A 404 that names nothing is what a wrong address below the REST base is answered with as well.
      ['a 404 that names nothing', refusedWith(404), { ok: false, problem: 'refused', status: 404 }],
      [
        'an unknown message',
        refusedWith(404, 10008),
        { ok: false, problem: 'refused', status: 404, code: 10008 },
      ],
      [
        'a refused form',
        refusedWith(400, 50035),
        { ok: false, problem: 'refused', status: 400, code: 50035 },
      ],
      [
        'a 403 with a code nobody knows',
        refusedWith(403, 12_345),
        { ok: false, problem: 'refused', status: 403, code: 12_345 },
      ],
      // What is no word about the channel stays what it is for every question.
      ['a refused token', refusedWith(401), { ok: false, problem: 'token_refused', status: 401 }],
      [
        'the code of a refused token under 403',
        refusedWith(403, 40001),
        { ok: false, problem: 'token_refused', status: 403, code: 40001 },
      ],
      [
        'no token that can be sent',
        { route: ROUTE_ASKED, kind: 'no_token' },
        { ok: false, problem: 'no_token' },
      ],
      ['a failure of Discord', refusedWith(500), { ...UNREACHABLE, status: 500 }],
      ['a block in front of the API', refusedWith(403, 40333), { ...UNREACHABLE, status: 403, code: 40333 }],
      ['too many requests', { route: ROUTE_ASKED, kind: 'rate_limited' }, { ...UNREACHABLE, status: 429 }],
      [
        'an id that is none',
        { route: ROUTE_ASKED, kind: 'invalid', what: 'the channel id is not an id' },
        { ok: false, problem: 'refused' },
      ],
    ];
    for (const [what, failure, comes] of rows) {
      assert.deepEqual(readChannel(no(failure), CHANNEL, SILENT, TOKEN), comes, what);
    }
  });
});

describe('readSessionStarts', () => {
  const limit = (fields: Record<string, number>) => ({
    ...GATEWAY_JSON,
    session_start_limit: { ...GATEWAY_JSON.session_start_limit, ...fields },
  });

  it('says how many session starts are left, of how many, and when the limit resets on the clock of this machine', () => {
    const arrivedAt = Date.UTC(2026, 11, 5, 12, 0, 0);
    assert.deepEqual(readSessionStarts(yes(GATEWAY_JSON), { arrivedAt }, TOKEN), {
      ok: true,
      remaining: 998,
      total: 1000,
      resetAfterMs: 3_600_000,
      resetsAt: arrivedAt + 3_600_000,
    });
    assert.deepEqual(readSessionStarts(yes(limit({ remaining: 0, reset_after: 0 })), { arrivedAt }, TOKEN), {
      ok: true,
      remaining: 0,
      total: 1000,
      resetAfterMs: 0,
      resetsAt: arrivedAt,
    });
  });

  it('names no time of the reset where nobody read the clock, or the time is none', () => {
    const answer = readSessionStarts(yes(GATEWAY_JSON), SILENT, TOKEN);
    assert.deepEqual(answer, { ok: true, remaining: 998, total: 1000, resetAfterMs: 3_600_000 });
    assert.equal('resetsAt' in answer, false);
    for (const arrivedAt of [Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_VALUE]) {
      const unread = readSessionStarts(
        yes(limit({ reset_after: Number.MAX_SAFE_INTEGER })),
        { arrivedAt },
        TOKEN,
      );
      assert.equal(unread.ok && 'resetsAt' in unread, false, String(arrivedAt));
    }
  });

  it('hands on nothing of the address of the gateway', () => {
    const answer = readSessionStarts(yes(GATEWAY_JSON), SILENT, TOKEN);
    assert.equal(JSON.stringify(answer).includes('gateway'), false);
  });

  it('says of a failure what refusalOf says of it', () => {
    for (const failure of [
      refusedWith(401),
      refusedWith(503),
      { route: ROUTE_ASKED, kind: 'rate_limited' } as RestFailure,
    ]) {
      assert.deepEqual(readSessionStarts(no(failure), SILENT, TOKEN), refusalOf(failure));
    }
  });
});

describe('readGuilds', () => {
  const read = (guilds: readonly Record<string, unknown>[]): GuildsAnswer =>
    readGuilds(yes(guilds as never), SILENT, TOKEN);

  it('lists the servers the bot is in, each once, in the order of the answer, by id and name', () => {
    assert.deepEqual(read(GUILDS_JSON), { ok: true, guilds: [{ id: SERVER, name: 'machines' }] });
    assert.deepEqual(read([]), { ok: true, guilds: [] });
    assert.deepEqual(
      read([
        { id: OTHER, name: 'the other one' },
        { id: SERVER, name: 'machines' },
        { id: OTHER, name: 'the other one again' },
      ]),
      {
        ok: true,
        guilds: [
          { id: OTHER, name: 'the other one' },
          { id: SERVER, name: 'machines' },
        ],
      },
    );
  });

  it('leaves out what is listed under no id of Discord', () => {
    assert.deepEqual(
      read([{ id: '7', name: 'short' }, { id: `0${SERVER.slice(1)}`, name: 'zero' }, ...GUILDS_JSON]),
      {
        ok: true,
        guilds: [{ id: SERVER, name: 'machines' }],
      },
    );
  });

  it('hands on a name on one line, without what a terminal would act on, cut to a hundred characters, and empty where there is none', () => {
    const rows: readonly (readonly [name: unknown, shown: string])[] = [
      ['machines', 'machines'],
      ["  the   owner's\tserver \n", "the owner's server"],
      ['두 번째\n서버', '두 번째 서버'],
      [`a${String.fromCodePoint(0x1b)}[31mred${String.fromCodePoint(0x07)}`, 'a [31mred'],
      [`zero${String.fromCodePoint(0x200b)}width${String.fromCodePoint(0x202e)}`, 'zero width'],
      [`line${String.fromCodePoint(0x2028)}separator`, 'line separator'],
      ['x'.repeat(100), 'x'.repeat(100)],
      ['x'.repeat(101), `${'x'.repeat(99)}…`],
      // A cut never falls between the two halves of one character.
      [`${'x'.repeat(98)}${String.fromCodePoint(0x1f600)}yz`, `${'x'.repeat(98)}…`],
      [`half${String.fromCharCode(0xd83d)}`, `half${String.fromCodePoint(0xfffd)}`],
      ['', ''],
      [undefined, ''],
      [null, ''],
      [7, ''],
      [{ name: 'x' }, ''],
    ];
    for (const [name, shown] of rows) {
      const fields = name === undefined ? { id: SERVER } : { id: SERVER, name };
      assert.deepEqual(
        read([fields]),
        { ok: true, guilds: [{ id: SERVER, name: shown }] },
        JSON.stringify(name),
      );
    }
  });

  it('says of a failure what refusalOf says of it', () => {
    for (const failure of [refusedWith(401), refusedWith(500)]) {
      assert.deepEqual(readGuilds(no(failure), SILENT, TOKEN), refusalOf(failure));
    }
  });
});

// ----------------------------------------------------------------------------- the clock

describe('clockSkewOf', () => {
  /** Noon of a day in whole seconds, as an HTTP date can say it. */
  const DISCORD_TIME = Date.UTC(2026, 11, 5, 12, 0, 0);
  const HEADER = 'Sat, 05 Dec 2026 12:00:00 GMT';

  it('is the clock of this machine minus the time of the Date header: above zero ahead, below zero behind', () => {
    assert.equal(new Date(DISCORD_TIME).toUTCString(), HEADER);
    const rows: readonly (readonly [machine: number, skew: number])[] = [
      [DISCORD_TIME, 0],
      [DISCORD_TIME + 7000, 7000],
      [DISCORD_TIME - 7000, -7000],
      [DISCORD_TIME + 450, 450],
      [DISCORD_TIME + 3_600_000, 3_600_000],
      [DISCORD_TIME - 86_400_000, -86_400_000],
    ];
    for (const [arrivedAt, skew] of rows) assert.equal(clockSkewOf({ date: HEADER, arrivedAt }), skew);
    assert.equal(clockSkewOf({ date: `  ${HEADER} `, arrivedAt: DISCORD_TIME + 1000 }), 1000);
  });

  it('is unknown where the header is missing or is no date', () => {
    const noDates: readonly (string | undefined)[] = [
      undefined,
      '',
      'yesterday',
      '5',
      '2026',
      '1796472000',
      '2026-12-05T12:00:00Z',
      'Sat, 05 Dec 2026 12:00:00',
      'Sat, 05 Dec 2026 12:00:00 UTC',
      'Sat, 5 Dec 2026 12:00:00 GMT',
      'Sat, 31 Feb 2026 12:00:00 GMT',
      'Sat, 05 Dec 2026 25:00:00 GMT',
      'Sat, 05 Dec 2026 12:61:00 GMT',
      'Sat, 05 Dec 0099 12:00:00 GMT',
      'Saturday, 05-Dec-26 12:00:00 GMT',
      'Sat Dec  5 12:00:00 2026',
      'Invalid Date',
    ];
    for (const date of noDates) {
      const heard: Heard =
        date === undefined ? { arrivedAt: DISCORD_TIME } : { date, arrivedAt: DISCORD_TIME };
      assert.equal(clockSkewOf(heard), undefined, date);
    }
  });

  it('is unknown where nobody read the clock, or the clock gave no time', () => {
    assert.equal(clockSkewOf({ date: HEADER }), undefined);
    for (const arrivedAt of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      assert.equal(clockSkewOf({ date: HEADER, arrivedAt }), undefined, String(arrivedAt));
    }
    assert.equal(clockSkewOf({}), undefined);
  });

  it('stands in every answer in which Discord said yes, and is left out where it is unknown', () => {
    const heard: Heard = { date: HEADER, arrivedAt: DISCORD_TIME + 7000 };
    const answers: readonly (readonly [with_: { ok: boolean }, without: { ok: boolean }])[] = [
      [readBot(yes(USER), heard, TOKEN), readBot(yes(USER), SILENT, TOKEN)],
      [
        readApplication(yes(APPLICATION_JSON), heard, TOKEN),
        readApplication(yes(APPLICATION_JSON), SILENT, TOKEN),
      ],
      [
        readChannel(yes(CHANNEL_JSON), CHANNEL, heard, TOKEN),
        readChannel(yes(CHANNEL_JSON), CHANNEL, SILENT, TOKEN),
      ],
      [
        readSessionStarts(yes(GATEWAY_JSON), heard, TOKEN),
        readSessionStarts(yes(GATEWAY_JSON), SILENT, TOKEN),
      ],
      [readGuilds(yes(GUILDS_JSON), heard, TOKEN), readGuilds(yes(GUILDS_JSON), SILENT, TOKEN)],
    ];
    for (const [told, untold] of answers) {
      assert.equal(told.ok, true);
      assert.equal((told as { clockSkewMs?: number }).clockSkewMs, 7000);
      assert.equal('clockSkewMs' in untold, false);
    }
    // An answer in which Discord did not say yes names no skew: it may be nobody's clock.
    assert.equal('clockSkewMs' in readBot(no(refusedWith(401)), heard, TOKEN), false);
  });
});

// ----------------------------------------------------------------------------- the token in an answer

describe('an answer that would repeat the token', () => {
  /** A token of digits alone, which a number of an answer could repeat. */
  const DIGITS = ['1234', '5678', '90'].join('');

  it('hands on no text that holds the token: an id is none, and a name is empty', () => {
    const idToken = `1${'0'.repeat(9)}${'7'.repeat(8)}`;
    assert.deepEqual(readBot(yes({ ...USER, id: idToken }), SILENT, idToken), {
      ok: false,
      problem: 'refused',
    });
    assert.deepEqual(readApplication(yes({ ...APPLICATION_JSON, id: idToken }), SILENT, idToken), {
      ok: false,
      problem: 'refused',
    });
    const owned = readApplication(yes({ ...APPLICATION_JSON, owner: { id: idToken } }), SILENT, idToken);
    assert.equal(owned.ok && 'ownerUserId' in owned, false);
    const inTeam = readApplication(
      yes({ ...APPLICATION_JSON, team: { id: TEAM, owner_user_id: idToken } }),
      SILENT,
      idToken,
    );
    assert.deepEqual(inTeam.ok && [inTeam.ownedByTeam, 'ownerUserId' in inTeam], [true, false]);
    assert.deepEqual(readChannel(yes({ ...CHANNEL_JSON, guild_id: idToken }), CHANNEL, SILENT, idToken), {
      ok: true,
      channelId: CHANNEL,
      text: true,
    });
    assert.deepEqual(readChannel(yes({ ...CHANNEL_JSON, id: idToken }), idToken, SILENT, idToken), {
      ok: false,
      problem: 'refused',
    });
    assert.deepEqual(
      readGuilds(
        yes([
          { id: idToken, name: 'x' },
          { id: SERVER, name: `the ${TOKEN} server` },
        ]),
        SILENT,
        idToken,
      ),
      { ok: true, guilds: [{ id: SERVER, name: `the ${TOKEN} server` }] },
    );
    assert.deepEqual(readGuilds(yes([{ id: SERVER, name: `the ${TOKEN} server` }]), SILENT, TOKEN), {
      ok: true,
      guilds: [{ id: SERVER, name: '' }],
    });
  });

  it('hands on no number that spells the token either: such an answer is a refusal without a number', () => {
    const counted = { ...GATEWAY_JSON.session_start_limit, remaining: Number(DIGITS) };
    assert.deepEqual(
      readSessionStarts(yes({ ...GATEWAY_JSON, session_start_limit: counted }), SILENT, DIGITS),
      { ok: false, problem: 'refused' },
    );
    assert.deepEqual(readBot(no(refusedWith(403, Number(DIGITS))), SILENT, DIGITS), {
      ok: false,
      problem: 'refused',
    });
    assert.deepEqual(readChannel(no(refusedWith(403, Number(DIGITS))), CHANNEL, SILENT, DIGITS), {
      ok: false,
      problem: 'refused',
    });
    const arrivedAt = Number(DIGITS) - 3_600_000;
    assert.deepEqual(readSessionStarts(yes(GATEWAY_JSON), { arrivedAt }, DIGITS), {
      ok: false,
      problem: 'refused',
    });
    // The same numbers beside another token are what Discord said.
    assert.deepEqual(readBot(no(refusedWith(403, Number(DIGITS))), SILENT, TOKEN), {
      ok: false,
      problem: 'refused',
      status: 403,
      code: Number(DIGITS),
    });
  });

  it('does not look for a token of fewer than eight characters: it would turn up inside ordinary numbers and names', () => {
    assert.deepEqual(readGuilds(yes([{ id: SERVER, name: 'machines' }]), SILENT, 'machine'), {
      ok: true,
      guilds: [{ id: SERVER, name: 'machines' }],
    });
    assert.deepEqual(readBot(yes(USER), SILENT, BOT.slice(0, 7)), { ok: true, botUserId: BOT });
  });
});

// ----------------------------------------------------------------------------- the questions, over HTTP

type Question = {
  name: string;
  /** The path of the request below the REST base. */
  path: string;
  /** What Discord answers with when it says yes. */
  yes: unknown;
  ask(token: string, options?: DiscordCheckOptions): Promise<{ ok: boolean }>;
};

const QUESTIONS: readonly Question[] = [
  { name: 'askBot', path: '/users/@me', yes: USER, ask: askBot },
  { name: 'askApplication', path: '/applications/@me', yes: APPLICATION_JSON, ask: askApplication },
  {
    name: 'askChannel',
    path: `/channels/${CHANNEL}`,
    yes: CHANNEL_JSON,
    ask: (token, options) => askChannel(token, CHANNEL, options),
  },
  { name: 'askSessionStarts', path: '/gateway/bot', yes: GATEWAY_JSON, ask: askSessionStarts },
  { name: 'askGuilds', path: '/users/@me/guilds', yes: GUILDS_JSON, ask: askGuilds },
];

describe('against an HTTP server on this machine', () => {
  type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string };
  type Answering = (seen: Seen, response: http.ServerResponse, request: http.IncomingMessage) => void;
  type Saying = (seen: Seen, response: http.ServerResponse) => void;

  const seen: Seen[] = [];
  /** The REST base the questions are pointed at. */
  let base = '';
  /** What the server does with the next requests; a test sets it. */
  let answering: Answering = (_seen, response) => json(response, 200, {});

  function json(
    response: http.ServerResponse,
    status: number,
    body: unknown,
    headers: Record<string, string> = {},
  ): void {
    response.writeHead(status, { 'content-type': 'application/json', ...headers });
    response.end(typeof body === 'string' ? body : JSON.stringify(body));
  }

  /** Answer every question with its yes. */
  const sayingYes: Saying = (request, response) => {
    const question = QUESTIONS.find(({ path }) => request.url === `/api/v10${path}`);
    if (question === undefined) json(response, 404, { message: '404: Not Found', code: 0 });
    else json(response, 200, question.yes);
  };

  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const record: Seen = {
        method: request.method ?? '',
        url: request.url ?? '',
        headers: request.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      seen.push(record);
      answering(record, response, request);
    });
  });

  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v10`;
  });
  after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  /** Ask a question of the server of this file, which answers as `how` says. */
  async function asked<Answer extends { ok: boolean }>(
    how: Answering,
    ask: (options: DiscordCheckOptions) => Promise<Answer>,
    options: DiscordCheckOptions = {},
  ): Promise<Answer> {
    seen.length = 0;
    answering = how;
    return ask({ restBaseUrl: base, ...options });
  }

  for (const { name, path, ask } of QUESTIONS) {
    it(
      `${name} sends one GET of ${path} with the token in the Authorization header, and nothing else of it`,
      QUICK,
      async () => {
        const answer = await asked(sayingYes, (options) => ask(TOKEN, options));
        assert.equal(answer.ok, true);
        assert.equal(seen.length, 1);
        const [request] = seen;
        assert.ok(request !== undefined);
        assert.deepEqual(
          {
            method: request.method,
            url: request.url,
            authorization: request.headers.authorization,
            body: request.body,
            contentType: request.headers['content-type'],
          },
          {
            method: 'GET',
            url: `/api/v10${path}`,
            authorization: `Bot ${TOKEN}`,
            body: '',
            contentType: undefined,
          },
        );
        // documented: reference (User Agent): `DiscordBot ($url, $versionNumber)`.
        assert.match(request.headers['user-agent'] ?? '', /^DiscordBot \(\S+, \S+\)/);
        const { authorization: _, ...others } = request.headers;
        assert.equal(JSON.stringify(others).includes(TOKEN), false, 'no other header holds the token');
        assert.equal(request.headers.cookie, undefined);
        assert.equal(JSON.stringify(answer).includes(TOKEN), false);
      },
    );

    it(
      `${name} rejects for a REST base that must not be used, before anything is sent, and without the token or the address in the error`,
      QUICK,
      async () => {
        const refused: readonly string[] = [
          'http://discord.example.com/api/v10',
          'http://127.0.0.2:8080/api/v10',
          'http://localhost.example.com/api/v10',
          'ftp://127.0.0.1/api/v10',
          'wss://discord.example.com/api/v10',
          'discord.example.com/api/v10',
          'not an address',
          '',
          `https://${TOKEN}@discord.example.com/api/v10`,
          'https://user@example.com/api/v10',
          `https://discord.example.com/api/v10?token=${TOKEN}`,
          `https://discord.example.com/api/v10#${TOKEN}`,
          `http://discord.example.com/${TOKEN}`,
          TOKEN,
        ];
        seen.length = 0;
        for (const restBaseUrl of refused) {
          // Also for a token no request can carry: the address is judged first.
          for (const token of [TOKEN, `${TOKEN} with a space`]) {
            await assert.rejects(ask(token, { restBaseUrl }), (error: unknown) => {
              assert.ok(error instanceof Error, restBaseUrl);
              assert.match(error.message, /^the REST base /, restBaseUrl);
              const said = `${error.message}\n${error.stack}\n${String(error.cause)}`;
              assert.equal(said.includes(TOKEN), false, 'the error holds the token');
              assert.equal(error.message.includes('example'), false, 'the error repeats the address');
              return true;
            });
          }
        }
        assert.equal(seen.length, 0);
        assert.deepEqual(blockedConnections, [], 'nothing was sent anywhere');
      },
    );

    it(`${name} answers no_token for a token no request can carry, and sends nothing`, QUICK, async () => {
      const spoiled: readonly (readonly [what: string, token: unknown])[] = [
        ['an empty text', ''],
        ['a space inside', `${TOKEN} again`],
        ['a space at its end', `${TOKEN} `],
        ['a tab', `${TOKEN}\tx`],
        ['a zero-width space left by a paste', `${TOKEN}${String.fromCodePoint(0x200b)}`],
        ['a byte order mark in front', `${String.fromCodePoint(0xfeff)}${TOKEN}`],
        ['a Korean letter', `${TOKEN}가`],
        ['a letter with an accent', `${TOKEN}é`],
        ['a NUL', `${TOKEN}${String.fromCodePoint(0)}`],
        ['a line feed at its end', `${TOKEN}\n`],
        ['a header of its own', `${TOKEN}\r\nx-injected: 1`],
        ['the delete character', `${TOKEN}${String.fromCodePoint(0x7f)}`],
        ['half of a pair', `${TOKEN}${String.fromCharCode(0xd83d)}`],
        ['nothing', undefined],
        ['null', null],
        ['a number', 42],
        ['a list', [TOKEN]],
        ['an object', { token: TOKEN }],
      ];
      for (const [what, token] of spoiled) {
        const answer = await asked(sayingYes, (options) => ask(token as string, options));
        assert.deepEqual(answer, { ok: false, problem: 'no_token' }, what);
        assert.equal(seen.length, 0, `a token with ${what} was sent`);
      }
    });

    it(
      `${name} sends a token of visible characters as it is, also when it is not shaped like a token: Discord is the judge`,
      QUICK,
      async () => {
        const visible = Array.from({ length: 0x7e - 0x21 + 1 }, (_, at) =>
          String.fromCharCode(0x21 + at),
        ).join('');
        for (const token of ['x', 'not-a-token', visible]) {
          const answer = await asked(
            (_seen, response) => json(response, 401, { message: '401: Unauthorized', code: 0 }),
            (options) => ask(token, options),
          );
          assert.deepEqual(answer, { ok: false, problem: 'token_refused', status: 401 });
          assert.deepEqual(
            seen.map((request) => request.headers.authorization),
            [`Bot ${token}`],
          );
        }
      },
    );

    it(
      `${name} sends one request, whatever the answer: nothing is asked again and nothing is kept`,
      QUICK,
      async () => {
        const refusals: readonly (readonly [Answering, problem: string, status: number | undefined])[] = [
          [
            (_seen, response) =>
              json(response, 429, { message: 'slow down', retry_after: 0.01 }, { 'retry-after': '1' }),
            'unreachable',
            429,
          ],
          [(_seen, response) => json(response, 503, { message: '503', code: 0 }), 'unreachable', 503],
          [(_seen, response) => json(response, 502, '<html>502 Bad Gateway</html>'), 'unreachable', 502],
          // A request that was answered with 421 is one the fetch of Node would make again by itself.
          [(_seen, response) => json(response, 421, { message: 'misdirected', code: 0 }), 'unreachable', 421],
          [
            (_seen, response) => json(response, 302, {}, { location: `${base}/users/@me` }),
            'unreachable',
            302,
          ],
          [(_seen, response) => json(response, 200, 'null'), 'unreachable', 200],
          [(_seen, response) => json(response, 200, '{"id":'), 'unreachable', 200],
          [
            (_seen, response) => json(response, 401, { message: '401: Unauthorized', code: 0 }),
            'token_refused',
            401,
          ],
          [(_seen, response) => json(response, 401, '<html>401</html>'), 'token_refused', 401],
          [(_seen, response) => json(response, 400, { message: 'General error', code: 0 }), 'refused', 400],
          [(_seen, _response, request) => request.socket.destroy(), 'unreachable', undefined],
        ];
        for (const [how, problem, status] of refusals) {
          const answer = (await asked(how, (options) => ask(TOKEN, options))) as DiscordRefusal;
          assert.deepEqual(
            [answer.ok, answer.problem, answer.status],
            [false, problem, status],
            `${problem} ${status}`,
          );
          assert.equal(seen.length, 1, `${seen.length} requests for an answer of ${status}`);
        }
        // And a question that was refused is answered when it is asked again: nothing was kept.
        const again = await asked(sayingYes, (options) => ask(TOKEN, options));
        assert.equal(again.ok, true);
        assert.equal(seen.length, 1);
      },
    );

    it(
      `${name} gives up a request that is not answered, or not answered to its end, in time`,
      QUICK,
      async () => {
        const hangs: readonly Answering[] = [
          () => {},
          (_seen, response) => {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.write('{"id":');
          },
        ];
        for (const how of hangs) {
          const answer = await asked(how, (options) => ask(TOKEN, options), { timeoutMs: 150 });
          assert.equal(answer.ok, false);
          assert.equal((answer as DiscordRefusal).problem, 'unreachable');
          assert.equal(seen.length, 1);
        }
      },
    );

    it(
      `${name} gives the request its usual time where the time it is handed is none, and never rejects for it`,
      QUICK,
      async () => {
        for (const timeoutMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 600_001, 2 ** 40]) {
          // The answer takes a moment, as a real one does: a limit of no time at all would end it first.
          const slow: Answering = (request, response) => {
            setTimeout(() => sayingYes(request, response), 20);
          };
          const answer = await asked(slow, (options) => ask(TOKEN, options), { timeoutMs });
          assert.equal(answer.ok, true, String(timeoutMs));
        }
      },
    );

    it(`${name} answers unreachable when nothing listens at the address`, QUICK, async () => {
      // A port of this machine that was listened on a moment ago and is closed now.
      const closed = http.createServer();
      await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
      const { port } = closed.address() as AddressInfo;
      await new Promise<void>((resolve) => closed.close(() => resolve()));
      const answer = await ask(TOKEN, { restBaseUrl: `http://127.0.0.1:${port}/api/v10`, timeoutMs: 2000 });
      assert.deepEqual(answer, UNREACHABLE);
    });

    it(
      `${name} hands on the token in no answer, whatever Discord or something in its place sends back`,
      QUICK,
      async () => {
        const echoes: readonly Answering[] = [
          (_seen, response) => json(response, 401, { message: `no ${TOKEN}`, code: 0 }),
          (_seen, response) =>
            json(response, 403, {
              message: TOKEN,
              code: 50001,
              errors: { [TOKEN]: { _errors: [{ code: TOKEN }] } },
            }),
          (_seen, response) =>
            json(response, 429, { message: TOKEN, retry_after: 1 }, { 'x-ratelimit-bucket': TOKEN }),
          (_seen, response) => json(response, 500, `the token was ${TOKEN}`),
          (_seen, response) => json(response, 200, `the token was ${TOKEN}`),
          (_seen, response) => json(response, 200, { id: TOKEN }),
          (_seen, response) => json(response, 200, [{ id: SERVER, name: `the server of ${TOKEN}` }]),
          (_seen, response) =>
            json(response, 200, {
              id: APPLICATION,
              type: 0,
              guild_id: TOKEN,
              owner: { id: TOKEN },
              team: { owner_user_id: TOKEN },
              interactions_endpoint_url: `https://example.com/${TOKEN}`,
              url: `wss://gateway.example.invalid/${TOKEN}`,
              session_start_limit: { total: 1000, remaining: 1, reset_after: 1, max_concurrency: 1 },
            }),
          (_seen, response) => json(response, 200, {}, { date: TOKEN }),
        ];
        for (const [index, how] of echoes.entries()) {
          const answer = await asked(how, (options) => ask(TOKEN, options));
          assert.equal(JSON.stringify(answer).includes(TOKEN), false, `echo ${index}`);
          assert.equal(seen.length, 1);
        }
      },
    );

    it(`${name} writes nothing, whatever becomes of the request`, QUICK, async (t) => {
      const written: string[] = [];
      const keep = (...parts: unknown[]): void => {
        written.push(parts.map(String).join(' '));
      };
      for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
        t.mock.method(console, method, keep);
      }
      t.mock.method(process, 'emitWarning', keep);
      t.mock.method(process.stderr, 'write', ((chunk: unknown) => {
        keep(chunk);
        return true;
      }) as typeof process.stderr.write);

      const outcomes: readonly Answering[] = [
        sayingYes,
        (_seen, response) => json(response, 401, { message: TOKEN, code: 0 }),
        (_seen, response) => json(response, 500, `the token was ${TOKEN}`),
        (_seen, _response, request) => request.socket.destroy(),
      ];
      for (const how of outcomes) await asked(how, (options) => ask(TOKEN, options));
      await assert.rejects(ask(TOKEN, { restBaseUrl: `http://discord.example.com/${TOKEN}` }));
      await ask(`${TOKEN} `, { restBaseUrl: base });
      assert.deepEqual(written, []);
    });
  }

  it('reads what each question is answered with', QUICK, async () => {
    const date = new Date(Math.floor(Date.now() / 1000) * 1000).toUTCString();
    const dated: Answering = (request, response) => {
      const question = QUESTIONS.find(({ path }) => request.url === `/api/v10${path}`);
      json(response, 200, question?.yes ?? {}, { date });
    };
    const near = (answer: { clockSkewMs?: number }): void => {
      // The same machine wrote the date, in whole seconds, a moment before it was compared.
      const skew = answer.clockSkewMs;
      assert.ok(skew !== undefined && skew >= 0 && skew < 10_000, String(skew));
    };

    const bot = await asked(dated, (options) => askBot(TOKEN, options));
    assert.ok(bot.ok);
    near(bot);
    assert.deepEqual({ ...bot, clockSkewMs: 0 }, { ok: true, botUserId: BOT, clockSkewMs: 0 });

    const application = await asked(dated, (options) => askApplication(TOKEN, options));
    assert.ok(application.ok);
    near(application);
    assert.deepEqual(
      { ...application, clockSkewMs: 0 },
      {
        ok: true,
        applicationId: APPLICATION,
        messageContent: true,
        interactionsEndpoint: false,
        publicBot: false,
        ownedByTeam: false,
        ownerUserId: OWNER,
        clockSkewMs: 0,
      },
    );

    const channel = await asked(dated, (options) => askChannel(TOKEN, CHANNEL, options));
    assert.ok(channel.ok);
    near(channel);
    assert.deepEqual(
      { ...channel, clockSkewMs: 0 },
      { ok: true, channelId: CHANNEL, text: true, guildId: SERVER, clockSkewMs: 0 },
    );

    const before = Date.now();
    const starts = await asked(dated, (options) => askSessionStarts(TOKEN, options));
    const afterwards = Date.now();
    assert.ok(starts.ok);
    near(starts);
    const { resetsAt, ...rest } = starts;
    assert.deepEqual(
      { ...rest, clockSkewMs: 0 },
      {
        ok: true,
        remaining: 998,
        total: 1000,
        resetAfterMs: 3_600_000,
        clockSkewMs: 0,
      },
    );
    assert.ok(resetsAt !== undefined && resetsAt >= before + 3_600_000 && resetsAt <= afterwards + 3_600_000);

    const guilds = await asked(dated, (options) => askGuilds(TOKEN, options));
    assert.ok(guilds.ok);
    near(guilds);
    assert.deepEqual(
      { ...guilds, clockSkewMs: 0 },
      { ok: true, guilds: [{ id: SERVER, name: 'machines' }], clockSkewMs: 0 },
    );
  });

  it('askChannel asks for the channel it is handed, and sends nothing for what is no id', QUICK, async () => {
    const other = await asked(
      (_seen, response) => json(response, 200, { id: OTHER, type: 15, guild_id: SERVER }),
      (options) => askChannel(TOKEN, OTHER, options),
    );
    assert.deepEqual(
      seen.map((request) => request.url),
      [`/api/v10/channels/${OTHER}`],
    );
    assert.ok(other.ok);
    assert.deepEqual([other.channelId, other.text, other.guildId], [OTHER, false, SERVER]);

    for (const channelId of [
      '',
      'general',
      '../users/@me',
      `${CHANNEL}/messages`,
      `${CHANNEL}?x=1`,
      7,
      undefined,
      null,
    ]) {
      const answer = await asked(sayingYes, (options) => askChannel(TOKEN, channelId as string, options));
      assert.deepEqual(answer, { ok: false, problem: 'refused' }, JSON.stringify(channelId));
      assert.equal(seen.length, 0, JSON.stringify(channelId));
    }
  });

  it('askChannel tells a channel the bot may not see from one that is not there', QUICK, async () => {
    const hidden = await asked(
      (_seen, response) => json(response, 403, { message: 'Missing Access', code: 50001 }),
      (options) => askChannel(TOKEN, CHANNEL, options),
    );
    assert.deepEqual(hidden, { ok: false, problem: 'not_visible', status: 403, code: 50001 });
    const gone = await asked(
      (_seen, response) => json(response, 404, { message: 'Unknown Channel', code: 10003 }),
      (options) => askChannel(TOKEN, CHANNEL, options),
    );
    assert.deepEqual(gone, { ok: false, problem: 'not_found', status: 404, code: 10003 });
  });

  describe('the clock', () => {
    /** Noon of a day in whole seconds, as an HTTP date can say it. */
    const DISCORD_TIME = Date.UTC(2026, 11, 5, 12, 0, 0);
    const HEADER = new Date(DISCORD_TIME).toUTCString();

    const dated =
      (date: string | undefined): Answering =>
      (request, response) => {
        const question = QUESTIONS.find(({ path }) => request.url === `/api/v10${path}`);
        if (date === undefined) response.sendDate = false;
        json(response, 200, question?.yes ?? {}, date === undefined ? {} : { date });
      };

    for (const { name, ask } of QUESTIONS) {
      it(
        `of ${name} is measured against the Date header of the answer, with the clock it is handed`,
        QUICK,
        async () => {
          const rows: readonly (readonly [machine: number, skew: number])[] = [
            [DISCORD_TIME, 0],
            [DISCORD_TIME + 7000, 7000],
            [DISCORD_TIME - 25_000, -25_000],
          ];
          for (const [machine, skew] of rows) {
            const answer = await asked(dated(HEADER), (options) => ask(TOKEN, options), {
              now: () => machine,
            });
            assert.equal(answer.ok, true);
            assert.equal((answer as { clockSkewMs?: number }).clockSkewMs, skew);
          }
        },
      );

      it(
        `of ${name} is left out when the answer names no date, or the clock gives no time, and the question is answered all the same`,
        QUICK,
        async () => {
          for (const date of [undefined, 'yesterday', '2026-12-05T12:00:00Z']) {
            const answer = await asked(dated(date), (options) => ask(TOKEN, options), {
              now: () => DISCORD_TIME,
            });
            assert.equal(answer.ok, true, date);
            assert.equal('clockSkewMs' in answer, false, date);
          }
          const clocks: readonly (() => number)[] = [
            () => Number.NaN,
            () => Number.POSITIVE_INFINITY,
            () => 'noon' as unknown as number,
            () => {
              throw new Error('no clock');
            },
          ];
          for (const now of clocks) {
            const answer = await asked(dated(HEADER), (options) => ask(TOKEN, options), { now });
            assert.equal(answer.ok, true);
            assert.equal('clockSkewMs' in answer, false);
          }
        },
      );
    }

    it(
      'is read once, when the head of the answer arrives, and not after its body was read',
      QUICK,
      async () => {
        let time = DISCORD_TIME + 2000;
        let readings = 0;
        let headRead: () => void = () => {};
        const read = new Promise<void>((resolve) => {
          headRead = resolve;
        });
        const now = (): number => {
          readings += 1;
          headRead();
          return time;
        };
        // The body is sent only once the clock was read, and a minute has passed by then.
        const slow: Answering = (_seen, response) => {
          response.writeHead(200, { 'content-type': 'application/json', date: HEADER });
          response.flushHeaders();
          void read.then(() => {
            time += 60_000;
            response.end(JSON.stringify(USER));
          });
        };
        const answer = await asked(slow, (options) => askBot(TOKEN, options), { now, timeoutMs: 5000 });
        assert.deepEqual(answer, { ok: true, botUserId: BOT, clockSkewMs: 2000 });
        assert.equal(readings, 1);
      },
    );

    it('names the time of the reset by the same reading of the clock', QUICK, async () => {
      let readings = 0;
      const now = (): number => {
        readings += 1;
        return DISCORD_TIME + 7000;
      };
      const answer = await asked(dated(HEADER), (options) => askSessionStarts(TOKEN, options), { now });
      assert.ok(answer.ok);
      assert.deepEqual([answer.clockSkewMs, answer.resetsAt], [7000, DISCORD_TIME + 7000 + 3_600_000]);
      assert.equal(readings, 1);
    });

    it(
      'of two questions that are asked at the same time is each measured against its own answer',
      QUICK,
      async () => {
        const later = new Date(DISCORD_TIME + 100_000).toUTCString();
        let headOfTheFirstRead: () => void = () => {};
        const headRead = new Promise<void>((resolve) => {
          headOfTheFirstRead = resolve;
        });
        let secondAnswered: () => void = () => {};
        const answered = new Promise<void>((resolve) => {
          secondAnswered = resolve;
        });
        // The answer about the application begins first and ends last: the whole answer about the
        // bot, with another date, arrives between its head and its body.
        const crossing: Answering = (request, response) => {
          if (request.url === '/api/v10/applications/@me') {
            response.writeHead(200, { 'content-type': 'application/json', date: later });
            response.flushHeaders();
            void answered.then(() => response.end(JSON.stringify(APPLICATION_JSON)));
          } else {
            void headRead.then(() => json(response, 200, USER, { date: HEADER }));
          }
        };
        seen.length = 0;
        answering = crossing;
        const asking = askApplication(TOKEN, {
          restBaseUrl: base,
          now: () => {
            headOfTheFirstRead();
            return DISCORD_TIME + 1000;
          },
        });
        const bot = await askBot(TOKEN, { restBaseUrl: base, now: () => DISCORD_TIME + 1000 });
        secondAnswered();
        const application = await asking;
        assert.deepEqual(bot, { ok: true, botUserId: BOT, clockSkewMs: 1000 });
        assert.equal(application.ok && application.clockSkewMs, -99_000);
        assert.equal(seen.length, 2);
      },
    );

    it('uses the clock of the machine when it is handed none', QUICK, async () => {
      const header = new Date(Math.floor(Date.now() / 1000) * 1000).toUTCString();
      const answer = await asked(dated(header), (options) => askBot(TOKEN, options));
      assert.ok(answer.ok && answer.clockSkewMs !== undefined);
      assert.ok(answer.clockSkewMs >= 0 && answer.clockSkewMs < 10_000, String(answer.clockSkewMs));
    });
  });
});

// ----------------------------------------------------------------------------- the client of a question

describe('the REST client of a question', () => {
  type Made = { options: DiscordRestOptions; calls: string[] };

  /** A stand-in for the REST client that says yes to every call, and what it was made with and asked. */
  function clients(): { made: Made[]; createRest: NonNullable<DiscordCheckOptions['createRest']> } {
    const made: Made[] = [];
    const createRest = (options: DiscordRestOptions): CheckRest => {
      const calls: string[] = [];
      made.push({ options, calls });
      return {
        currentUser: async () => {
          calls.push('currentUser');
          return yes(USER);
        },
        currentApplication: async () => {
          calls.push('currentApplication');
          return yes(APPLICATION_JSON);
        },
        channel: async (channelId) => {
          calls.push(`channel ${channelId}`);
          return yes(CHANNEL_JSON);
        },
        gatewayBot: async () => {
          calls.push('gatewayBot');
          return yes(GATEWAY_JSON);
        },
        guilds: async () => {
          calls.push('guilds');
          return yes(GUILDS_JSON);
        },
      };
    };
    return { made, createRest };
  }

  const CALLS: Readonly<Record<string, string>> = {
    askBot: 'currentUser',
    askApplication: 'currentApplication',
    askChannel: `channel ${CHANNEL}`,
    askSessionStarts: 'gatewayBot',
    askGuilds: 'guilds',
  };

  for (const { name, ask } of QUESTIONS) {
    it(
      `of ${name} is made for that question, asked once, and for Discord's own address unless another is handed in`,
      QUICK,
      async () => {
        const { made, createRest } = clients();

        assert.equal((await ask(TOKEN, { createRest })).ok, true);
        assert.equal((await ask(TOKEN, { createRest, restBaseUrl: 'http://127.0.0.1:9/api/v10' })).ok, true);

        assert.deepEqual(
          made.map(({ calls }) => calls),
          [[CALLS[name]], [CALLS[name]]],
          'each question makes a client of its own and calls it once',
        );
        const [plain, elsewhere] = made.map(({ options }) => options);
        assert.ok(plain !== undefined && elsewhere !== undefined);
        // No base is named, so the client takes Discord's own; and no User-Agent but the client's.
        assert.deepEqual(Object.keys(plain).sort(), ['logger', 'requestTimeoutMs', 'token']);
        assert.equal(elsewhere.baseUrl, 'http://127.0.0.1:9/api/v10');
      },
    );

    it(
      `of ${name} is handed the token as a function, a time for its request and a logger that says nothing`,
      QUICK,
      async (t) => {
        const written: unknown[] = [];
        for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
          t.mock.method(console, method, (...parts: unknown[]) => written.push(parts));
        }
        const { made, createRest } = clients();

        await ask(TOKEN, { createRest });
        await ask(TOKEN, { createRest, timeoutMs: 2500 });
        await ask(TOKEN, { createRest, timeoutMs: 0 });

        const [usual, given, none] = made.map(({ options }) => options);
        assert.ok(usual !== undefined && given !== undefined && none !== undefined);
        assert.equal(usual.token(), TOKEN);
        assert.deepEqual(
          [usual.requestTimeoutMs, given.requestTimeoutMs, none.requestTimeoutMs],
          [10_000, 2500, 10_000],
        );
        usual.logger.info('a line', { token: TOKEN });
        usual.logger.warn('a line', { token: TOKEN });
        usual.logger.error('a line', { token: TOKEN });
        assert.deepEqual(written, []);
      },
    );
  }

  it(
    'names the time of a reset by one reading of the clock where nothing was heard of the answer, and no skew',
    QUICK,
    async () => {
      const { createRest } = clients();
      let readings = 0;
      const now = (): number => {
        readings += 1;
        return 1_800_000_000_000;
      };

      const starts = await askSessionStarts(TOKEN, { createRest, now });
      assert.deepEqual(starts, {
        ok: true,
        remaining: 998,
        total: 1000,
        resetAfterMs: 3_600_000,
        resetsAt: 1_800_000_000_000 + 3_600_000,
      });
      assert.equal(readings, 1);

      // No other question reads the clock for an answer it heard nothing of.
      readings = 0;
      assert.deepEqual(await askBot(TOKEN, { createRest, now }), { ok: true, botUserId: BOT });
      assert.equal(readings, 0);
    },
  );

  it(
    'names no time of a reset, and does not reject, where the clock cannot be asked or gives no time',
    QUICK,
    async () => {
      const { createRest } = clients();
      const clocks: readonly (() => number)[] = [
        () => {
          throw new Error('no clock');
        },
        () => Number.NaN,
        () => Number.POSITIVE_INFINITY,
        () => 'noon' as unknown as number,
      ];
      for (const now of clocks) {
        assert.deepEqual(await askSessionStarts(TOKEN, { createRest, now }), {
          ok: true,
          remaining: 998,
          total: 1000,
          resetAfterMs: 3_600_000,
        });
      }
    },
  );

  it('is not asked for the time of a reset by a question that failed', QUICK, async () => {
    let readings = 0;
    const createRest = (): CheckRest => ({
      ...clients().createRest({ token: () => TOKEN, logger: { info() {}, warn() {}, error() {} } }),
      gatewayBot: async () => no(refusedWith(401)),
    });
    const answer = await askSessionStarts(TOKEN, {
      createRest,
      now: () => {
        readings += 1;
        return 0;
      },
    });
    assert.deepEqual(answer, { ok: false, problem: 'token_refused', status: 401 });
    assert.equal(readings, 0);
  });
});
