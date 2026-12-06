import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import {
  type AppTokenAnswer,
  askAppToken,
  askBotToken,
  type BotTokenAnswer,
  requiredBotScopes,
  type SlackCheckOptions,
  tokenShape,
} from '../../src/adapters/slack-check.ts';
import { blockedConnections, installLoopbackGuard } from '../fakes/fake-slack.ts';

// Nothing here may reach the real service. A request is answered by a stand-in for `fetch` or
// by a server on 127.0.0.1; every connection that is not loopback is refused and counted, and
// the count is asserted to be zero when the file is done.
installLoopbackGuard();
after(() => {
  assert.deepEqual(blockedConnections, [], 'a request tried to leave the machine');
});

/** Assembled at run time: no token-shaped literal sits in this file. */
const BOT_TOKEN = ['xoxb', 'planted', 'bot', 'marker'].join('-');
const APP_TOKEN = ['xapp', '1', 'planted', 'app', 'marker'].join('-');

const TEAM = 'T0000000001';
const BOT_USER = 'U0000000002';
const APP = 'A0000000003';

/** No test here may hang: a request that is never answered ends by its own timeout. */
const QUICK = { timeout: 10_000 } as const;

type Call = { url: string; init: RequestInit };

/** A `fetch` that records what it was asked and answers with what the test says. */
function fakeFetch(answer: (call: Call) => unknown): { calls: Call[]; fetch: typeof fetch } {
  const calls: Call[] = [];
  const fake = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    return (await answer(call)) as Response;
  };
  return { calls, fetch: fake as typeof fetch };
}

/** An answer of the Web API. Without `headers` it carries neither scopes nor a date. */
const reply = (body: string, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(body, { status, headers });

const COMPLETE = JSON.stringify({
  ok: true,
  url: 'wss://example.invalid/link',
  team_id: TEAM,
  user_id: BOT_USER,
  app_id: APP,
});

/** The two questions, each with the token it is asked with. */
const QUESTIONS: readonly {
  name: string;
  token: string;
  method: string;
  ask(token: string, options?: SlackCheckOptions): Promise<BotTokenAnswer | AppTokenAnswer>;
}[] = [
  { name: 'askBotToken', token: BOT_TOKEN, method: 'auth.test', ask: askBotToken },
  { name: 'askAppToken', token: APP_TOKEN, method: 'apps.connections.open', ask: askAppToken },
];

describe('tokenShape', () => {
  it('tells a bot token and an app-level token by their prefix alone', () => {
    const rows: readonly (readonly [unknown, 'bot' | 'app' | 'other'])[] = [
      ['xoxb-abc', 'bot'],
      ['xoxb-', 'bot'],
      ['xapp-1-abc', 'app'],
      ['xapp-', 'app'],
      ['xoxp-abc', 'other'],
      ['xoxa-abc', 'other'],
      ['xoxb', 'other'],
      ['xapp', 'other'],
      ['xoxbx-abc', 'other'],
      ['xapps-1-abc', 'other'],
      ['XOXB-abc', 'other'],
      ['XAPP-1-abc', 'other'],
      ['Xapp-1-abc', 'other'],
      [' xoxb-abc', 'other'],
      ['token xoxb-abc', 'other'],
      ['', 'other'],
      [undefined, 'other'],
      [null, 'other'],
      [0, 'other'],
      [{}, 'other'],
      [['xoxb-abc'], 'other'],
      [Symbol('xoxb-abc'), 'other'],
    ];
    for (const [token, shape] of rows) assert.equal(tokenShape(token), shape, String(token));
  });
});

describe('requiredBotScopes', () => {
  const manifest = (bot: unknown): unknown => ({ oauth_config: { scopes: { bot } } });

  it('lists the bot scopes of the manifest of this repository', () => {
    const file = join(import.meta.dirname, '..', '..', 'manifest', 'slack-app.json');
    assert.deepEqual(requiredBotScopes(JSON.parse(readFileSync(file, 'utf8'))), [
      'chat:write',
      'files:write',
      'im:history',
      'reactions:write',
    ]);
  });

  it('lists each scope once, in the order of the manifest', () => {
    assert.deepEqual(requiredBotScopes(manifest(['im:history', 'chat:write', 'im:history'])), [
      'im:history',
      'chat:write',
    ]);
  });

  it('leaves out entries that are no non-empty text', () => {
    const entries = [
      'chat:write',
      '',
      7,
      null,
      undefined,
      ['im:history'],
      { scope: 'x' },
      true,
      'files:write',
    ];
    assert.deepEqual(requiredBotScopes(manifest(entries)), ['chat:write', 'files:write']);
  });

  it('gives no scope for a manifest of another shape', () => {
    const shapes: readonly unknown[] = [
      undefined,
      null,
      'chat:write',
      7,
      [],
      ['chat:write'],
      {},
      { oauth_config: null },
      { oauth_config: [] },
      { oauth_config: { scopes: 'chat:write' } },
      { oauth_config: { scopes: {} } },
      { oauth_config: { scopes: { user: ['chat:write'] } } },
      manifest('chat:write'),
      manifest({ 0: 'chat:write' }),
      manifest(null),
      // What an object only inherits is not what the manifest says.
      Object.create({ oauth_config: { scopes: { bot: ['chat:write'] } } }),
      // A list is no manifest, whatever it carries.
      Object.assign([], { oauth_config: { scopes: { bot: ['chat:write'] } } }),
    ];
    for (const shape of shapes) assert.deepEqual(requiredBotScopes(shape), [], JSON.stringify(shape));
  });

  it('gives no scope, without throwing, for a manifest that cannot be read', () => {
    const hostile = {
      get oauth_config(): never {
        throw new Error('no manifest for you');
      },
    };
    assert.deepEqual(requiredBotScopes(hostile), []);
  });

  it('returns a list of its own', () => {
    const source = manifest(['chat:write']);
    requiredBotScopes(source).push('admin');
    assert.deepEqual(requiredBotScopes(source), ['chat:write']);
  });
});

describe('the answers of askBotToken and askAppToken', () => {
  const OK_BOT = { ok: true, teamId: TEAM, botUserId: BOT_USER, appId: APP, scopes: [] };
  const OK_APP = { ok: true };
  const UNREACHABLE = { ok: false, problem: 'unreachable' };
  const REFUSED = { ok: false, problem: 'refused' };
  const REFUSED_WITH_CODE = { ok: false, problem: 'refused', code: 'invalid_auth' };

  const BODIES = {
    'ok true, complete': COMPLETE,
    'ok true without team or user': JSON.stringify({ ok: true }),
    'ok false with a code': JSON.stringify({ ok: false, error: 'invalid_auth' }),
    'ok false with a code that is no plain word': JSON.stringify({ ok: false, error: 'Invalid Auth!' }),
    'not JSON': '<html><body>502 Bad Gateway</body></html>',
    'a JSON array': JSON.stringify([{ ok: true, team_id: TEAM, user_id: BOT_USER }]),
    empty: '',
  } as const;
  type Body = keyof typeof BODIES;

  /**
   * What a body means at status 200, at a status from 400 to 499 other than 429, and at 500 and
   * above, which is also what it means at 429.
   */
  type Row = readonly [body: Body, at200: unknown, at4xx: unknown, at5xx: unknown];

  const SAME_FOR_BOTH: readonly Row[] = [
    ['ok false with a code', REFUSED_WITH_CODE, REFUSED_WITH_CODE, UNREACHABLE],
    ['ok false with a code that is no plain word', REFUSED, REFUSED, UNREACHABLE],
    ['not JSON', UNREACHABLE, REFUSED, UNREACHABLE],
    ['a JSON array', UNREACHABLE, REFUSED, UNREACHABLE],
    ['empty', UNREACHABLE, REFUSED, UNREACHABLE],
  ];
  const TABLES: Readonly<Record<string, readonly Row[]>> = {
    askBotToken: [
      ['ok true, complete', OK_BOT, REFUSED, UNREACHABLE],
      ['ok true without team or user', UNREACHABLE, REFUSED, UNREACHABLE],
      ...SAME_FOR_BOTH,
    ],
    askAppToken: [
      ['ok true, complete', OK_APP, REFUSED, UNREACHABLE],
      ['ok true without team or user', OK_APP, REFUSED, UNREACHABLE],
      ...SAME_FOR_BOTH,
    ],
  };
  const STATUSES: readonly (readonly [status: number, column: 1 | 2 | 3])[] = [
    [200, 1],
    [400, 2],
    [401, 2],
    // The neighbours of 429 are refusals like every other status from 400 to 499.
    [428, 2],
    [430, 2],
    [499, 2],
    // Too many requests: Slack did not judge the token, whatever the body says.
    [429, 3],
    [500, 3],
    [503, 3],
  ];

  for (const { name, token, ask } of QUESTIONS) {
    describe(name, () => {
      for (const row of TABLES[name] ?? []) {
        for (const [status, column] of STATUSES) {
          it(`answers status ${status} with a body that is ${row[0]} as the table says`, QUICK, async () => {
            const { calls, fetch } = fakeFetch(() => reply(BODIES[row[0]], status));
            const answer = await ask(token, { fetch });
            assert.deepEqual(answer, row[column]);
            assert.equal(calls.length, 1, 'one call sends one request, whatever the answer');
          });
        }
      }

      it('answers unreachable when the request fails, however it fails', QUICK, async () => {
        const failures: readonly (() => unknown)[] = [
          () => {
            throw new TypeError('fetch failed');
          },
          () => Promise.reject(new Error('socket hang up')),
          () => Promise.reject('not an error object'),
          () => Promise.reject(undefined),
          // An answer whose body cannot be read, and things that are no answer at all.
          () => ({ status: 200, headers: new Headers(), text: () => Promise.reject(new Error('aborted')) }),
          () => ({ status: 200, text: async () => COMPLETE }),
          () => ({ status: '200', headers: new Headers(), text: async () => COMPLETE }),
          () => undefined,
          () => 'ok',
        ];
        for (const failure of failures) {
          const { calls, fetch } = fakeFetch(failure);
          assert.deepEqual(await ask(token, { fetch }), UNREACHABLE);
          assert.equal(calls.length, 1, 'a failed request is not sent again');
        }
      });

      it(
        'answers unreachable when the request is not answered within the time it may take',
        QUICK,
        async () => {
          // Like the real one: the request ends when its signal fires, and not before.
          const { calls, fetch } = fakeFetch(
            ({ init }) =>
              new Promise((_, reject) => {
                const signal = init.signal as AbortSignal;
                signal.addEventListener('abort', () => reject(signal.reason));
              }),
          );
          assert.deepEqual(await ask(token, { fetch, timeoutMs: 30 }), UNREACHABLE);
          assert.equal(calls.length, 1);
        },
      );

      it(
        'answers unreachable for a redirect, whatever its body says: it says nothing about the token',
        QUICK,
        async () => {
          for (const status of [300, 301, 302, 303, 307, 308, 399]) {
            for (const [name, body] of Object.entries(BODIES)) {
              const { calls, fetch } = fakeFetch(() =>
                reply(body, status, { location: 'https://example.com/' }),
              );
              assert.deepEqual(
                await ask(token, { fetch }),
                UNREACHABLE,
                `${status} with a body that is ${name}`,
              );
              assert.equal(calls.length, 1, 'the redirect is not followed');
            }
          }
        },
      );

      it(
        'answers unreachable for too many requests, also when the body names a reason: the token was not judged',
        QUICK,
        async () => {
          const bodies: readonly string[] = [
            ...Object.values(BODIES),
            JSON.stringify({ ok: false, error: 'ratelimited' }),
            JSON.stringify({ ok: false, error: 'invalid_auth', team_id: TEAM, user_id: BOT_USER }),
          ];
          // With and without a time to wait: the answer is the same, and nothing is waited for.
          const headed: readonly Record<string, string>[] = [{}, { 'retry-after': '30' }];
          for (const body of bodies) {
            for (const headers of headed) {
              const { calls, fetch } = fakeFetch(() => reply(body, 429, headers));
              assert.deepEqual(await ask(token, { fetch }), UNREACHABLE, body);
              assert.equal(calls.length, 1, 'the request is not sent again');
            }
          }
          // The same words under a status that judges the token are a refusal.
          const judged = fakeFetch(() => reply(JSON.stringify({ ok: false, error: 'ratelimited' })));
          assert.deepEqual(await ask(token, { fetch: judged.fetch }), { ...REFUSED, code: 'ratelimited' });
        },
      );

      it('judges every other status below 400 by its body', QUICK, async () => {
        const { fetch } = fakeFetch(() => reply(COMPLETE, 201));
        assert.equal((await ask(token, { fetch })).ok, true);
        const refusing = fakeFetch(() => reply(BODIES['ok false with a code'], 202));
        assert.deepEqual(await ask(token, { fetch: refusing.fetch }), REFUSED_WITH_CODE);
      });

      it(
        'passes on an error code only when it is one short word of small letters, digits and underscores',
        QUICK,
        async () => {
          const rows: readonly (readonly [unknown, string | undefined])[] = [
            ['invalid_auth', 'invalid_auth'],
            ['not_allowed_token_type', 'not_allowed_token_type'],
            ['ratelimited', 'ratelimited'],
            ['error_42', 'error_42'],
            ['a'.repeat(80), 'a'.repeat(80)],
            ['a'.repeat(81), undefined],
            ['Invalid_Auth', undefined],
            ['invalid auth', undefined],
            ['invalid-auth', undefined],
            ['invalid_auth\n', undefined],
            ['', undefined],
            [42, undefined],
            [null, undefined],
            [['invalid_auth'], undefined],
            [{ code: 'invalid_auth' }, undefined],
          ];
          for (const [error, code] of rows) {
            const { fetch } = fakeFetch(() => reply(JSON.stringify({ ok: false, error })));
            const expected = code === undefined ? REFUSED : { ...REFUSED, code };
            assert.deepEqual(await ask(token, { fetch }), expected, JSON.stringify(error));
          }
        },
      );

      it('takes a code only from a body in which Slack says no', QUICK, async () => {
        // A status that refuses with a body that says yes: the refusal stands, and the body names no reason.
        const contradicting = JSON.stringify({
          ok: true,
          error: 'invalid_auth',
          team_id: TEAM,
          user_id: BOT_USER,
        });
        for (const status of [400, 401, 403]) {
          const { fetch } = fakeFetch(() => reply(contradicting, status));
          assert.deepEqual(await ask(token, { fetch }), REFUSED, String(status));
        }
        // An answer that says yes is no refusal, whatever else it carries.
        const { fetch } = fakeFetch(() => reply(contradicting));
        assert.equal((await ask(token, { fetch })).ok, true);
      });

      it('takes only a boolean ok for an answer of Slack', QUICK, async () => {
        for (const ok of ['true', 1, null, 'false', 0, {}, []]) {
          const { fetch } = fakeFetch(() => reply(JSON.stringify({ ok, team_id: TEAM, user_id: BOT_USER })));
          assert.deepEqual(await ask(token, { fetch }), UNREACHABLE, JSON.stringify(ok));
        }
        for (const body of ['null', '7', '"ok"', 'true']) {
          const { fetch } = fakeFetch(() => reply(body));
          assert.deepEqual(await ask(token, { fetch }), UNREACHABLE, body);
        }
      });
    });
  }

  it('confirms a bot token only when Slack names a team and a user as non-empty text', QUICK, async () => {
    const lacking: readonly Record<string, unknown>[] = [
      { team_id: TEAM },
      { user_id: BOT_USER },
      { team_id: '', user_id: BOT_USER },
      { team_id: TEAM, user_id: '' },
      { team_id: 7, user_id: BOT_USER },
      { team_id: TEAM, user_id: null },
      { team_id: [TEAM], user_id: BOT_USER },
      { team: TEAM, user: BOT_USER },
    ];
    for (const fields of lacking) {
      const { fetch } = fakeFetch(() => reply(JSON.stringify({ ok: true, ...fields })));
      assert.deepEqual(await askBotToken(BOT_TOKEN, { fetch }), UNREACHABLE, JSON.stringify(fields));
    }
  });

  it('names the app only when auth.test names it', QUICK, async () => {
    const named = (fields: Record<string, unknown>): Promise<BotTokenAnswer> =>
      askBotToken(BOT_TOKEN, {
        fetch: fakeFetch(() =>
          reply(JSON.stringify({ ok: true, team_id: TEAM, user_id: BOT_USER, ...fields })),
        ).fetch,
      });
    assert.deepEqual(await named({ app_id: APP }), { ...OK_BOT });
    for (const fields of [{}, { app_id: '' }, { app_id: 7 }, { app_id: null }]) {
      const answer = await named(fields);
      assert.deepEqual(answer, { ok: true, teamId: TEAM, botUserId: BOT_USER, scopes: [] });
      assert.equal('appId' in answer, false);
    }
  });
});

describe('the token', () => {
  /** Everything of a request but its Authorization header, as text. */
  const restOf = (call: Call): string => {
    const headers = new Headers(call.init.headers);
    headers.delete('authorization');
    return JSON.stringify([call.url, [...headers], String(call.init.body ?? ''), call.init.method]);
  };

  for (const { name, token, method, ask } of QUESTIONS) {
    it(
      `of ${name} travels in the Authorization header of a POST request and nowhere else`,
      QUICK,
      async () => {
        const { calls, fetch } = fakeFetch(() => reply(COMPLETE));
        await ask(token, { fetch });
        const [call] = calls;
        assert.ok(call !== undefined);
        assert.equal(call.url, `https://slack.com/api/${method}`);
        assert.equal(call.init.method, 'POST');
        assert.equal(new Headers(call.init.headers).get('authorization'), `Bearer ${token}`);
        assert.equal(restOf(call).includes(token), false);
        assert.equal(call.init.body, '', 'the request has no body to hold a token');
        assert.equal(call.init.redirect, 'error', 'the request follows no redirect to another address');
        assert.ok(call.init.signal instanceof AbortSignal);
      },
    );

    it(`of ${name} is in no answer, whatever Slack or something in its place sends back`, QUICK, async () => {
      // Each of these puts the token where a value of the answer is read from.
      const echoes: readonly Response[] = [
        reply(JSON.stringify({ ok: false, error: token })),
        reply(JSON.stringify({ ok: false, error: token }), 401),
        reply(JSON.stringify({ ok: true, team_id: token, user_id: BOT_USER })),
        reply(JSON.stringify({ ok: true, team_id: TEAM, user_id: token })),
        reply(JSON.stringify({ ok: true, team_id: TEAM, user_id: BOT_USER, app_id: token })),
        reply(
          JSON.stringify({
            ok: true,
            team_id: `T${token}`,
            user_id: BOT_USER,
            url: `wss://x.invalid/${token}`,
          }),
        ),
        reply(COMPLETE, 200, { 'x-oauth-scopes': `chat:write,${token},im:history` }),
        reply(`the token was ${token}`, 200),
        reply(`the token was ${token}`, 403),
        reply(`the token was ${token}`, 500),
      ];
      for (const [index, echo] of echoes.entries()) {
        const answer = await ask(token, { fetch: fakeFetch(() => echo).fetch });
        assert.equal(JSON.stringify(answer).includes(token), false, `echo ${index}`);
      }
      // What is left of an answer that held the token is still an answer.
      const scoped = await askBotToken(token, {
        fetch: fakeFetch(() => reply(COMPLETE, 200, { 'x-oauth-scopes': `chat:write,${token},im:history` }))
          .fetch,
      });
      assert.deepEqual(scoped.ok && scoped.scopes, ['chat:write', 'im:history']);
    });

    it(`of ${name} is in no answer when the request fails with an error that quotes it`, QUICK, async () => {
      const { fetch } = fakeFetch(() => {
        throw new TypeError(`"Bearer ${token}" is an invalid header value`);
      });
      const answer = await ask(token, { fetch });
      assert.deepEqual(answer, { ok: false, problem: 'unreachable' });
    });

    it(
      `of ${name} is in no log line: nothing is written, whatever becomes of the request`,
      QUICK,
      async (t) => {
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

        const outcomes: readonly (() => unknown)[] = [
          () => reply(COMPLETE),
          () => reply(JSON.stringify({ ok: false, error: token }), 401),
          () => reply(`the token was ${token}`, 500),
          () => {
            throw new TypeError(`"Bearer ${token}" is an invalid header value`);
          },
        ];
        for (const outcome of outcomes) await ask(token, { fetch: fakeFetch(outcome).fetch });
        await assert.rejects(ask(token, { slackApiUrl: `http://slack.example.com/${token}/` }));
        assert.deepEqual(written, []);
      },
    );

    it(`of ${name} is in no error a refused URL is rejected with`, QUICK, async () => {
      const { calls, fetch } = fakeFetch(() => reply(COMPLETE));
      // Each rule that refuses a URL, with the token in the URL it refuses.
      for (const slackApiUrl of [
        'http://slack.example.com/api/',
        'not a url',
        `not a url ${token}`,
        token,
        `http://slack.example.com/${token}/`,
        `ftp://slack.example.com/${token}/`,
        `https://${token}@slack.example.com/api/`,
        `https://slack.example.com/?token=${token}`,
        `https://slack.example.com/api/#${token}`,
      ]) {
        await assert.rejects(ask(token, { slackApiUrl, fetch }), (error: unknown) => {
          assert.ok(error instanceof TypeError);
          const said = `${error.message}\n${error.stack}\n${String(error.cause)}`;
          assert.equal(said.includes(token), false, 'the error holds the token');
          assert.equal(error.message.includes('example'), false, 'the error repeats the URL');
          return true;
        });
      }
      assert.equal(calls.length, 0);
    });
  }

  it('is sent as it is, also when it is not shaped like a token: Slack is the judge', QUICK, async () => {
    const { calls, fetch } = fakeFetch(() => reply(JSON.stringify({ ok: false, error: 'invalid_auth' })));
    const answer = await askBotToken('not-a-token', { fetch });
    assert.deepEqual(answer, { ok: false, problem: 'refused', code: 'invalid_auth' });
    assert.equal(new Headers(calls[0]?.init.headers).get('authorization'), 'Bearer not-a-token');
  });
});

describe('a token that no request can carry', () => {
  const REFUSED_UNSENT = { ok: false, problem: 'refused' };

  /** What turns a token into one that cannot stand in a header, each by the character it adds. */
  const SPOILED: readonly (readonly [name: string, spoil: (token: string) => string])[] = [
    ['a zero-width space left by a paste', (token) => `${token}\u200b`],
    ['a zero-width space in front', (token) => `\u200b${token}`],
    ['a byte order mark in front', (token) => `\ufeff${token}`],
    ['a Korean letter', (token) => `${token}가`],
    ['a full-width digit', (token) => `${token}\uff11`],
    ['a NUL', (token) => `${token}\u0000`],
    ['a NUL in the middle', (token) => `${token.slice(0, 6)}\u0000${token.slice(6)}`],
    ['a line feed in the middle', (token) => `${token.slice(0, 6)}\n${token.slice(6)}`],
    ['a line feed at its end', (token) => `${token}\n`],
    ['a carriage return at its end', (token) => `${token}\r`],
    ['a header of its own', (token) => `${token}\r\nx-injected: 1`],
    ['a control character', (token) => `${token}\u0001`],
    ['an escape sequence', (token) => `\u001b[31m${token}`],
    ['the delete character', (token) => `${token}\u007f`],
    ['the first character above the bytes', (token) => `${token}\u0100`],
    ['an emoji', (token) => `${token}👍`],
    ['half of a pair', (token) => `${token}\ud83d`],
  ];

  for (const { name, token, ask } of QUESTIONS) {
    it(`${name} answers refused without a code, and sends nothing`, QUICK, async () => {
      for (const [what, spoil] of SPOILED) {
        // Whatever would be answered: nothing is asked.
        const { calls, fetch } = fakeFetch(() => reply(COMPLETE));
        const answer = await ask(spoil(token), { fetch });
        assert.deepEqual(answer, REFUSED_UNSENT, what);
        assert.equal(calls.length, 0, `a token with ${what} was sent`);
      }
    });

    it(`${name} answers so for what is no text at all, and does not reject`, QUICK, async () => {
      for (const value of [undefined, null, 42, {}, [token], Symbol('a token')]) {
        const { calls, fetch } = fakeFetch(() => reply(COMPLETE));
        assert.deepEqual(await ask(value as unknown as string, { fetch }), REFUSED_UNSENT, typeof value);
        assert.equal(calls.length, 0);
      }
    });

    it(
      `${name} still rejects for a URL that must not be used, without the token in the error`,
      QUICK,
      async () => {
        const { calls, fetch } = fakeFetch(() => reply(COMPLETE));
        const spoiled = `${token}\u200b`;
        await assert.rejects(
          ask(spoiled, { slackApiUrl: 'http://slack.example.com/api/', fetch }),
          (error: unknown) => {
            assert.ok(error instanceof TypeError && /slackApiUrl/.test(error.message));
            assert.equal(`${error.message}\n${error.stack}`.includes(token), false);
            return true;
          },
        );
        assert.equal(calls.length, 0);
      },
    );

    it(
      `${name} sends a token of characters a header value may hold as it is: Slack is the judge`,
      QUICK,
      async () => {
        const printable = Array.from({ length: 0x7e - 0x20 + 1 }, (_, at) => String.fromCharCode(0x20 + at));
        const carried: readonly string[] = [
          `${token}\tand a tab`,
          `${token} and a space`,
          `${token}${printable.join('')}x`,
          `${token}\u00e9`,
          `${token}\u0080\u00a0\u00ffx`,
        ];
        for (const sent of carried) {
          const { calls, fetch } = fakeFetch(() =>
            reply(JSON.stringify({ ok: false, error: 'invalid_auth' })),
          );
          assert.deepEqual(await ask(sent, { fetch }), { ...REFUSED_UNSENT, code: 'invalid_auth' });
          assert.equal(calls.length, 1);
          assert.equal(new Headers(calls[0]?.init.headers).get('authorization'), `Bearer ${sent}`);
        }
      },
    );
  }
});

describe('the address of the Web API', () => {
  for (const { name, token, method, ask } of QUESTIONS) {
    it(`${name} reaches Slack over https, and a loopback host also over plain http`, QUICK, async () => {
      const rows: readonly (readonly [string | undefined, string])[] = [
        [undefined, `https://slack.com/api/${method}`],
        ['https://slack.com/api/', `https://slack.com/api/${method}`],
        ['https://slack.com/api', `https://slack.com/api/${method}`],
        ['https://slack.example.com:8443/base/', `https://slack.example.com:8443/base/${method}`],
        ['https://192.0.2.1/api/', `https://192.0.2.1/api/${method}`],
        ['HTTPS://SLACK.COM/api/', `https://slack.com/api/${method}`],
        ['http://127.0.0.1:8080/api/', `http://127.0.0.1:8080/api/${method}`],
        ['http://127.0.0.1:8080/api', `http://127.0.0.1:8080/api/${method}`],
        ['http://127.0.0.1:8080', `http://127.0.0.1:8080/${method}`],
        ['http://localhost:8080/api/', `http://localhost:8080/api/${method}`],
        ['HTTP://LOCALHOST:8080/api/', `http://localhost:8080/api/${method}`],
        ['http://[::1]:8080/api/', `http://[::1]:8080/api/${method}`],
        // Other spellings of the same loopback address, as a URL is parsed.
        ['http://127.1:8080/api/', `http://127.0.0.1:8080/api/${method}`],
        ['http://[0:0:0:0:0:0:0:1]:8080/api/', `http://[::1]:8080/api/${method}`],
      ];
      for (const [slackApiUrl, expected] of rows) {
        const { calls, fetch } = fakeFetch(() => reply(COMPLETE));
        const options = slackApiUrl === undefined ? { fetch } : { slackApiUrl, fetch };
        assert.equal((await ask(token, options)).ok, true, slackApiUrl);
        assert.deepEqual(
          calls.map((call) => call.url),
          [expected],
        );
      }
    });

    it(`${name} rejects with a TypeError for any other URL, before anything is sent`, QUICK, async () => {
      const refused: readonly string[] = [
        'http://slack.com/api/',
        'http://slack.example.com/api/',
        'http://127.0.0.2:8080/api/',
        'http://127.0.0.1.example.com/api/',
        'http://localhost.example.com/api/',
        'http://localhost.:8080/api/',
        'http://0.0.0.0:8080/api/',
        'http://[::2]:8080/api/',
        'http://[::ffff:127.0.0.1]:8080/api/',
        'ftp://127.0.0.1/api/',
        'ws://127.0.0.1:8080/api/',
        'wss://slack.com/api/',
        'file:///api/',
        'localhost:8080/api/',
        'slack.com/api/',
        '/api/',
        'not a url',
        '',
        // No base URL: a request holds nothing secret outside its Authorization header.
        'https://user:pw@example.com/api/',
        'https://user@example.com/api/',
        'https://slack.com/api/?token=x',
        'https://slack.com/api/#fragment',
        'http://127.0.0.1:8080/api/?x=1',
      ];
      for (const slackApiUrl of refused) {
        const { calls, fetch } = fakeFetch(() => reply(COMPLETE));
        await assert.rejects(
          ask(token, { slackApiUrl, fetch }),
          (error: unknown) => error instanceof TypeError && /slackApiUrl/.test(error.message),
          slackApiUrl,
        );
        assert.equal(calls.length, 0, `nothing was sent to ${slackApiUrl}`);
      }
    });

    it(
      `${name} rejects for nothing but its URL: a time limit that cannot be used gives the default`,
      QUICK,
      async () => {
        for (const timeoutMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 600_001, 2 ** 40]) {
          // The answer takes a moment, as a real one does: a limit of no time at all would end it first.
          const { calls, fetch } = fakeFetch(
            ({ init }) =>
              new Promise((resolve, reject) => {
                const signal = init.signal as AbortSignal;
                signal.addEventListener('abort', () => reject(signal.reason));
                setTimeout(() => resolve(reply(COMPLETE)), 20);
              }),
          );
          assert.equal((await ask(token, { fetch, timeoutMs })).ok, true, String(timeoutMs));
          const signal = calls[0]?.init.signal;
          assert.ok(signal instanceof AbortSignal && !signal.aborted, 'the request still has a time limit');
        }
      },
    );
  }
});

describe('the scopes of a bot token', () => {
  it('are read from the x-oauth-scopes header, each once, in its order', QUICK, async () => {
    const rows: readonly (readonly [string | undefined, readonly string[]])[] = [
      [undefined, []],
      ['', []],
      ['   ', []],
      [',', []],
      ['chat:write', ['chat:write']],
      ['chat:write,im:history,files:write', ['chat:write', 'im:history', 'files:write']],
      ['chat:write, im:history,  files:write', ['chat:write', 'im:history', 'files:write']],
      [' chat:write ,im:history,, ,files:write, ', ['chat:write', 'im:history', 'files:write']],
      ['chat:write im:history\tfiles:write', ['chat:write', 'im:history', 'files:write']],
      ['im:history,chat:write,im:history', ['im:history', 'chat:write']],
    ];
    for (const [header, scopes] of rows) {
      const headers = header === undefined ? undefined : { 'x-oauth-scopes': header };
      const { fetch } = fakeFetch(() => reply(COMPLETE, 200, headers));
      const answer = await askBotToken(BOT_TOKEN, { fetch });
      assert.deepEqual(answer.ok && answer.scopes, scopes, JSON.stringify(header));
    }
  });
});

describe('the clock skew', () => {
  /** Noon of a day in whole seconds, as an HTTP date can say it. */
  const SLACK_TIME = Date.UTC(2026, 11, 5, 12, 0, 0);
  const dated = (date: string | undefined): Response =>
    reply(COMPLETE, 200, date === undefined ? {} : { date });
  const skewOf = async (date: string | undefined, now: () => number): Promise<number | undefined> => {
    const answer = await askBotToken(BOT_TOKEN, { fetch: fakeFetch(() => dated(date)).fetch, now });
    assert.equal(answer.ok, true);
    if (!answer.ok) return undefined;
    assert.equal(
      'clockSkewMs' in answer,
      answer.clockSkewMs !== undefined,
      'a skew that is unknown is left out',
    );
    return answer.clockSkewMs;
  };

  it(
    'is this machine clock minus the time of the Date header: above zero ahead, below zero behind',
    QUICK,
    async () => {
      const header = new Date(SLACK_TIME).toUTCString();
      assert.equal(header, 'Sat, 05 Dec 2026 12:00:00 GMT');
      const rows: readonly (readonly [machine: number, skew: number])[] = [
        [SLACK_TIME, 0],
        [SLACK_TIME + 7000, 7000],
        [SLACK_TIME - 7000, -7000],
        [SLACK_TIME + 450, 450],
        [SLACK_TIME + 3_600_000, 3_600_000],
        [SLACK_TIME - 86_400_000, -86_400_000],
      ];
      for (const [machine, skew] of rows) assert.equal(await skewOf(header, () => machine), skew);
    },
  );

  it('is left out when the Date header is missing or is no date', QUICK, async () => {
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
    ];
    for (const date of noDates) assert.equal(await skewOf(date, () => SLACK_TIME), undefined, date);
  });

  it('is left out when the clock gives no time, and the token is confirmed all the same', QUICK, async () => {
    const header = new Date(SLACK_TIME).toUTCString();
    const clocks: readonly (() => number)[] = [
      () => Number.NaN,
      () => Number.POSITIVE_INFINITY,
      () => 'noon' as unknown as number,
      () => {
        throw new Error('no clock');
      },
    ];
    for (const now of clocks) assert.equal(await skewOf(header, now), undefined);
  });

  it('is measured once, at the moment the answer arrived, not after its body was read', QUICK, async () => {
    let time = SLACK_TIME + 2000;
    let readings = 0;
    const now = (): number => {
      readings += 1;
      return time;
    };
    // The body takes a minute to arrive: that minute is not part of the skew.
    const slow = {
      status: 200,
      headers: new Headers({ date: new Date(SLACK_TIME).toUTCString() }),
      text: async () => {
        time += 60_000;
        return COMPLETE;
      },
    };
    const answer = await askBotToken(BOT_TOKEN, { fetch: fakeFetch(() => slow).fetch, now });
    assert.equal(answer.ok && answer.clockSkewMs, 2000);
    assert.equal(readings, 1);
  });

  it('uses the clock of the machine when none is given', QUICK, async () => {
    const header = new Date(Math.floor(Date.now() / 1000) * 1000).toUTCString();
    const answer = await askBotToken(BOT_TOKEN, { fetch: fakeFetch(() => dated(header)).fetch });
    assert.ok(answer.ok && answer.clockSkewMs !== undefined);
    assert.ok(answer.clockSkewMs >= 0 && answer.clockSkewMs < 5000, String(answer.clockSkewMs));
  });
});

describe('one call', () => {
  for (const { name, token, ask } of QUESTIONS) {
    it(`of ${name} sends one request: nothing is retried and nothing is cached`, QUICK, async () => {
      const answers = [
        reply('', 429, { 'retry-after': '1' }),
        reply('', 503),
        reply(JSON.stringify({ ok: false, error: 'ratelimited' }), 429),
        reply(COMPLETE),
        reply(COMPLETE),
      ];
      const { calls, fetch } = fakeFetch(() => answers.shift());
      const results: boolean[] = [];
      for (let asked = 1; asked <= 5; asked += 1) {
        results.push((await ask(token, { fetch })).ok);
        assert.equal(calls.length, asked, 'each call sent exactly one request');
      }
      assert.deepEqual(results, [false, false, false, true, true]);
    });
  }
});

describe('against a real HTTP server on this machine', () => {
  type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string };
  const seen: Seen[] = [];
  let base = '';

  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const url = request.url ?? '';
      seen.push({
        method: request.method ?? '',
        url,
        headers: request.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      if (url.startsWith('/api/')) {
        const headers = { 'content-type': 'application/json', 'x-oauth-scopes': 'chat:write,im:history' };
        response.writeHead(200, url === '/api/auth.test' ? headers : { 'content-type': 'application/json' });
        response.end(COMPLETE);
      } else if (url.startsWith('/moved/')) {
        response.writeHead(302, { location: `/api/${url.slice('/moved/'.length)}` });
        response.end();
      } else if (url.startsWith('/slow/')) {
        // The start of an answer whose body never ends.
        response.writeHead(200, { 'content-type': 'application/json' });
        response.write('{"ok":');
      } else if (url.startsWith('/reset/')) {
        request.socket.destroy();
      }
      // Everything else is never answered.
    });
  });

  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  for (const { name, token, method, ask } of QUESTIONS) {
    it(
      `${name} sends a POST of ${method} with the token in the Authorization header and an empty body`,
      QUICK,
      async () => {
        seen.length = 0;
        const answer = await ask(token, { slackApiUrl: `${base}/api/` });
        assert.equal(answer.ok, true);
        assert.equal(seen.length, 1);
        const [request] = seen;
        assert.ok(request !== undefined);
        assert.deepEqual(
          {
            method: request.method,
            url: request.url,
            authorization: request.headers.authorization,
            contentType: request.headers['content-type'],
            contentLength: request.headers['content-length'],
            body: request.body,
          },
          {
            method: 'POST',
            url: `/api/${method}`,
            authorization: `Bearer ${token}`,
            contentType: 'application/x-www-form-urlencoded',
            contentLength: '0',
            body: '',
          },
        );
        const { authorization: _, ...others } = request.headers;
        assert.equal(JSON.stringify(others).includes(token), false, 'no other header holds the token');
        assert.equal(request.headers.cookie, undefined);
      },
    );

    it(
      `${name} follows no redirect: the token goes to the address it was sent to and no further`,
      QUICK,
      async () => {
        seen.length = 0;
        const answer = await ask(token, { slackApiUrl: `${base}/moved/` });
        assert.deepEqual(answer, { ok: false, problem: 'unreachable' });
        assert.deepEqual(
          seen.map((request) => request.url),
          [`/moved/${method}`],
        );
      },
    );

    it(
      `${name} gives up a request that is not answered, or not answered to the end, in time`,
      QUICK,
      async () => {
        for (const path of ['/silent/', '/slow/']) {
          seen.length = 0;
          const answer = await ask(token, { slackApiUrl: `${base}${path}`, timeoutMs: 150 });
          assert.deepEqual(answer, { ok: false, problem: 'unreachable' }, path);
          assert.equal(seen.length, 1, path);
        }
      },
    );

    it(`${name} answers unreachable when the connection breaks or nothing listens`, QUICK, async () => {
      seen.length = 0;
      assert.deepEqual(await ask(token, { slackApiUrl: `${base}/reset/` }), {
        ok: false,
        problem: 'unreachable',
      });
      assert.equal(seen.length, 1);
      // A port of this machine that was listened on a moment ago and is closed now.
      const closed = http.createServer();
      await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
      const { port } = closed.address() as AddressInfo;
      await new Promise<void>((resolve) => closed.close(() => resolve()));
      assert.deepEqual(await ask(token, { slackApiUrl: `http://127.0.0.1:${port}/api/`, timeoutMs: 2000 }), {
        ok: false,
        problem: 'unreachable',
      });
    });
  }

  it(
    'sends with the fetch of the machine when it is handed none, to the address it is given',
    QUICK,
    async () => {
      // TEST-NET-1, reserved for documentation: the guard of this file refuses the connection, and
      // even without the guard nothing real is there.
      const answer = await askBotToken(BOT_TOKEN, { slackApiUrl: 'https://192.0.2.1/api/', timeoutMs: 2000 });
      assert.deepEqual(answer, { ok: false, problem: 'unreachable' });
      assert.deepEqual(blockedConnections.splice(0), [{ host: '192.0.2.1', port: 443 }]);
    },
  );

  it('reads the identity, the scopes and the clock skew of a bot token from the answer', QUICK, async () => {
    const answer = await askBotToken(BOT_TOKEN, { slackApiUrl: `${base}/api/` });
    assert.ok(answer.ok);
    const { clockSkewMs, ...rest } = answer;
    assert.deepEqual(rest, {
      ok: true,
      teamId: TEAM,
      botUserId: BOT_USER,
      appId: APP,
      scopes: ['chat:write', 'im:history'],
    });
    // The same machine wrote the date, in whole seconds, a moment before it was compared.
    assert.ok(clockSkewMs !== undefined && clockSkewMs > -1000 && clockSkewMs < 10_000, String(clockSkewMs));
  });

  it(
    'sends nothing for a token that cannot stand in a header, and answers refused without a code',
    QUICK,
    async () => {
      seen.length = 0;
      const answer = await askBotToken(`${BOT_TOKEN}\r\nx-injected: 1`, { slackApiUrl: `${base}/api/` });
      assert.deepEqual(answer, { ok: false, problem: 'refused' });
      assert.equal(seen.length, 0);
    },
  );

  it(
    'takes for a token no request can carry exactly what the fetch of this machine cannot send',
    QUICK,
    async () => {
      // Every character of one byte, and some of the many above: in the middle of a token.
      const units = [
        ...Array.from({ length: 0x100 }, (_, unit) => unit),
        ...[0x100, 0x17f, 0x200b, 0x3000, 0xac00, 0xd83d, 0xfeff, 0xffff],
      ];
      const refused: number[] = [];
      for (const unit of units) {
        const token = `xoxb-planted${String.fromCharCode(unit)}marker`;
        seen.length = 0;
        const answer = await askBotToken(token, { slackApiUrl: `${base}/api/` });
        if (answer.ok) {
          // It arrived as it was sent: nothing was dropped or put in its place on the way.
          assert.deepEqual(
            seen.map((request) => request.headers.authorization),
            [`Bearer ${token}`],
            `U+${unit.toString(16)}`,
          );
        } else {
          // Never "unreachable": a token the fetch cannot send was not handed to it.
          assert.deepEqual(answer, { ok: false, problem: 'refused' }, `U+${unit.toString(16)}`);
          assert.equal(seen.length, 0, `U+${unit.toString(16)}`);
          refused.push(unit);
        }
      }
      // What a header value may not hold: the control characters but the tab, and all above a byte.
      const expected = units.filter((unit) => (unit < 0x20 && unit !== 0x09) || unit === 0x7f || unit > 0xff);
      assert.deepEqual(refused, expected);
    },
  );
});
