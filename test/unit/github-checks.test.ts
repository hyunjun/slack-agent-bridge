import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { homedir, hostname, userInfo } from 'node:os';
import { after, afterEach, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import {
  BODY_BYTES,
  type ChecksAnswer,
  commitRuns,
  PAGE_SIZE,
  PAGES,
  REDIRECTS,
  repositoryOf,
  USER_AGENT,
} from '../../src/adapters/github-checks.ts';
import { blockedConnections, installLoopbackGuard } from '../fakes/fake-slack.ts';

// Nothing here may reach GitHub. Every request is answered by a server on 127.0.0.1 that the
// test starts, or by a stand-in for `fetch`; every connection that is not loopback is refused
// and counted, and the count is asserted to be zero when the file is done.
installLoopbackGuard();
after(() => {
  assert.deepEqual(blockedConnections, [], 'a request tried to leave the machine');
});

/** No test here may hang: a request that is never answered ends by the time limit of the question. */
const QUICK = { timeout: 30_000 } as const;

const SHA = '0123456789abcdef0123456789abcdef01234567';
const OTHER_SHA = 'f'.repeat(40);
/** Planted in the environment; nothing that is sent may hold it. */
const MARKER = 'marker-7d2a-never-send';

/** The two forms of an address on github.com. The second is put together here: written out, it reads like an e-mail address. */
const HTTPS = 'https://github.com/example/bridge.git';
const SSH = ['git', 'github.com:example/bridge.git'].join('@');

const API = 'https://api.github.com';
/** What is asked for the runs of `SHA` in the repository of the two addresses: one page. */
const pageUrl = (page: number, sha = SHA): string =>
  `${API}/repos/example/bridge/actions/runs?head_sha=${sha}&per_page=${PAGE_SIZE}&page=${page}`;

/** One run of a workflow as the API lists it: with much more than the two fields that are judged. */
const run = (
  status: string,
  conclusion: string | null = null,
  more: object = {},
): Record<string, unknown> => ({
  id: 7,
  name: 'ci',
  head_sha: SHA,
  head_branch: 'main',
  status,
  conclusion,
  actor: { login: 'someone' },
  repository: { full_name: 'example/bridge', private: false },
  ...more,
});
const PASSED = run('completed', 'success');

/** One page of an answer: the runs it lists, and how many runs the API counts in all. */
const page = (runs: readonly unknown[], total: unknown = runs.length): string =>
  JSON.stringify({ total_count: total, workflow_runs: runs });

/** What the two fields of a run come to in an answer. */
const judged = (status: unknown, conclusion: unknown = null) => ({ status, conclusion });

const UNREACHABLE: ChecksAnswer = { ok: false, problem: 'unreachable' };
const UNREADABLE: ChecksAnswer = { ok: false, problem: 'unreadable' };
const NOT_GITHUB: ChecksAnswer = { ok: false, problem: 'not_github' };

/** One request as the server received it. */
type Seen = { method: string; path: string; headers: http.IncomingHttpHeaders; body: string };

/**
 * What the server does with a request: answers it, breaks the connection (`reset`), never
 * answers (`hang`), sends a body that never ends (`endless`), breaks off in the middle of a
 * body (`half`), or begins a body and sends no more of it (`stall`).
 */
type Scripted =
  | { status?: number; headers?: Record<string, string>; body?: string | Buffer; afterMs?: number }
  | 'reset'
  | 'hang'
  | 'endless'
  | 'half'
  | 'stall';

const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
    });
  }
});

/**
 * A server on 127.0.0.1 in the place of the API, and the `fetch` that leads to it: what is asked
 * of `https://api.github.com` goes to the server, under the same path and with the same request.
 * `asked` holds every address the module asked for, as it asked for it. An address anywhere else
 * is not followed: it is noted in `elsewhere`, and the request fails.
 */
async function standIn(answer: (seen: Seen, nth: number) => Scripted) {
  const seen: Seen[] = [];
  const asked: string[] = [];
  const elsewhere: string[] = [];
  /** The bytes of bodies that never end which the server got rid of. */
  const written = { bytes: 0 };
  const sockets = new Set<Socket>();
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const record: Seen = {
        method: request.method ?? '',
        path: request.url ?? '',
        headers: request.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      seen.push(record);
      const scripted = answer(record, seen.length);
      if (scripted === 'hang') return;
      if (scripted === 'reset') {
        request.socket.destroy();
        return;
      }
      if (scripted === 'half' || scripted === 'stall') {
        response.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' });
        response.write('{"total_count": 1, "workflow_runs": [');
        if (scripted === 'half') setTimeout(() => request.socket.destroy(), 20);
        return;
      }
      if (scripted === 'endless') {
        response.writeHead(200, { 'content-type': 'application/json' });
        const chunk = Buffer.alloc(64 * 1024, 0x20);
        const more = (): void => {
          while (!response.destroyed && response.write(chunk)) written.bytes += chunk.byteLength;
          if (!response.destroyed) response.once('drain', more);
        };
        more();
        return;
      }
      const send = (): void => {
        response.writeHead(scripted.status ?? 200, {
          'content-type': 'application/json',
          ...scripted.headers,
        });
        response.end(scripted.body ?? '');
      };
      if (scripted.afterMs === undefined) send();
      else setTimeout(send, scripted.afterMs);
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  servers.push(server);
  await new Promise<void>((resolveListen) => {
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const { port } = server.address() as AddressInfo;
  const send = (async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    asked.push(url.href);
    if (url.origin !== API) {
      elsewhere.push(url.href);
      throw new Error('the test follows no address but that of the API');
    }
    return fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, init);
  }) as typeof fetch;
  return { fetch: send, seen, asked, elsewhere, written, open: () => sockets.size };
}

/** A server that answers every request with one page of runs. */
const answering = (body: string | Buffer, status = 200, headers: Record<string, string> = {}) =>
  standIn(() => ({ status, body, headers }));

describe('repositoryOf', () => {
  it('reads the owner and the repository from the two forms of an address on github.com', () => {
    const named = { owner: 'example', repository: 'bridge' };
    const addresses: readonly (readonly [string, { owner: string; repository: string }])[] = [
      ['https://github.com/example/bridge.git', named],
      ['https://github.com/example/bridge', named],
      ['https://github.com/example/bridge/', named],
      ['https://github.com/example/bridge.git/', named],
      ['https://GitHub.com/example/bridge.git', named],
      [['git', 'github.com:example/bridge.git'].join('@'), named],
      [['git', 'github.com:example/bridge'].join('@'), named],
      [['git', 'GitHub.com:example/bridge.GIT'].join('@'), named],
      ['https://github.com/Some-Org/my.repo_name-2', { owner: 'Some-Org', repository: 'my.repo_name-2' }],
      ['https://github.com/user_shortcode/x', { owner: 'user_shortcode', repository: 'x' }],
      ['https://github.com/a/b.git.git', { owner: 'a', repository: 'b.git' }],
    ];
    for (const [address, repository] of addresses) {
      assert.deepEqual(repositoryOf(address), repository, address);
    }
  });

  it('names no repository for any other address', () => {
    const at = (user: string, rest: string): string => [user, rest].join('@');
    const others: readonly unknown[] = [
      '',
      'github.com/example/bridge',
      'http://github.com/example/bridge.git',
      'ssh://github.com/example/bridge.git',
      `ssh://${at('git', 'github.com/example/bridge.git')}`,
      'git://github.com/example/bridge.git',
      'https://gitlab.com/example/bridge.git',
      'https://github.com.example.org/example/bridge.git',
      'https://example.org/github.com/example/bridge',
      'https://api.github.com/example/bridge',
      'https://www.github.com/example/bridge',
      'https://github.com:443/example/bridge.git',
      `https://${at('user', 'github.com/example/bridge.git')}`,
      `https://${at('user:secret', 'github.com/example/bridge.git')}`,
      at('git', 'gitlab.com:example/bridge.git'),
      at('git', 'github.com.example.org:example/bridge.git'),
      at('someone', 'github.com:example/bridge.git'),
      at('git', 'github.com/example/bridge.git'),
      at('git', 'github.com:example/bridge/extra'),
      at('git', 'github.com:bridge.git'),
      'github.com:example/bridge.git',
      'https://github.com/example',
      'https://github.com/example/',
      'https://github.com//bridge',
      'https://github.com/example/bridge/tree/main',
      'https://github.com/example/bridge?tab=readme',
      'https://github.com/example/bridge#readme',
      'https://github.com/example/bridge.git ',
      ' https://github.com/example/bridge.git',
      'https://github.com/example/bridge.git\n',
      'https://github.com/example/bridge\nhttps://github.com/other/one',
      'https://github.com/exa mple/bridge',
      'https://github.com/example/bri%2Fdge',
      'https://github.com/example/..',
      'https://github.com/../bridge',
      'https://github.com/example/.',
      'https://github.com/example/.git',
      `https://github.com/example/${'x'.repeat(101)}`,
      '/srv/git/bridge.git',
      '../bridge',
      'file:///srv/git/example/bridge.git',
      undefined,
      null,
      7,
      {},
      ['https://github.com/example/bridge.git'],
    ];
    for (const address of others) assert.equal(repositoryOf(address), undefined, String(address));
  });
});

describe('commitRuns: what is asked', () => {
  it(
    'asks the API for the runs of the commit in the repository of the remote, with one GET request',
    QUICK,
    async () => {
      for (const remote of [HTTPS, SSH, 'https://github.com/example/bridge']) {
        const api = await answering(page([PASSED]));
        assert.deepEqual(await commitRuns(remote, SHA, { fetch: api.fetch }), {
          ok: true,
          runs: [judged('completed', 'success')],
        });
        assert.deepEqual(api.asked, [pageUrl(1)], remote);
        assert.equal(
          pageUrl(1),
          `https://api.github.com/repos/example/bridge/actions/runs?head_sha=${SHA}&per_page=100&page=1`,
        );
        assert.equal(api.seen.length, 1);
        assert.deepEqual([api.seen[0]?.method, api.seen[0]?.body], ['GET', '']);
        assert.equal(
          api.seen[0]?.path,
          `/repos/example/bridge/actions/runs?head_sha=${SHA}&per_page=100&page=1`,
        );
      }
    },
  );

  it(
    'names no person and no machine: a fixed User-Agent, an Accept, no credential and nothing of the environment',
    QUICK,
    async () => {
      const planted = [
        'GH_TOKEN',
        'GITHUB_TOKEN',
        'GH_ENTERPRISE_TOKEN',
        'HTTP_COOKIE',
        'BRIDGE_CHECKS_TEST',
      ];
      const before = planted.map((name) => process.env[name]);
      for (const name of planted) process.env[name] = MARKER;
      const api = await answering(page([PASSED]));
      try {
        await commitRuns(HTTPS, SHA, { fetch: api.fetch });
      } finally {
        for (const [index, name] of planted.entries()) {
          if (before[index] === undefined) delete process.env[name];
          else process.env[name] = before[index];
        }
      }
      const [request] = api.seen;
      assert.ok(request);
      assert.equal(request.headers['user-agent'], 'slack-agent-bridge');
      assert.equal(USER_AGENT, 'slack-agent-bridge');
      assert.equal(request.headers.accept, 'application/vnd.github+json');
      for (const name of ['authorization', 'cookie', 'proxy-authorization', 'referer', 'from', 'origin']) {
        assert.equal(request.headers[name], undefined, name);
      }
      // Beyond those two it carries what this `fetch` sends with every request, and nothing else:
      // the headers of a request that was handed none.
      await api.fetch(`${API}/bare`);
      const bare = api.seen.at(-1);
      assert.ok(bare !== undefined && bare !== request && bare.path === '/bare');
      assert.deepEqual(Object.keys(request.headers).sort(), Object.keys(bare.headers).sort());
      for (const [name, value] of Object.entries(bare.headers)) {
        if (name !== 'user-agent' && name !== 'accept') assert.equal(request.headers[name], value, name);
      }
      // The two headers of its own are the fixed texts above, whatever this machine and this
      // account are called. The names are looked for in everything else the request carries: an
      // account can bear a name that the name of the project holds, as the one does that the
      // tests run under in the containers of CI.
      const beyond = Object.entries(request.headers)
        .filter(([name]) => name !== 'user-agent' && name !== 'accept')
        .map(([, value]) => String(value));
      assert.equal(beyond.length, Object.keys(request.headers).length - 2);
      const personal = [MARKER, hostname(), userInfo().username, homedir()].filter((text) => text.length > 2);
      assert.ok(personal.length >= 2, 'the machine and the person have names to look for');
      for (const text of [...personal, 'bridge']) {
        assert.equal(
          beyond.some((value) => value.includes(text)),
          false,
          'nothing of this machine or this person',
        );
      }
    },
  );

  it('sends nothing for an address that names no repository on github.com', QUICK, async () => {
    const at = (user: string, rest: string): string => [user, rest].join('@');
    const others: readonly string[] = [
      '',
      'https://gitlab.com/example/bridge.git',
      'https://github.com.example.org/example/bridge.git',
      at('git', 'example.org:example/bridge.git'),
      `https://${at('user:secret', 'github.com/example/bridge.git')}`,
      'http://github.com/example/bridge.git',
      '/srv/git/bridge.git',
      'https://github.com/example/bridge/../../other/one',
    ];
    const api = await answering(page([PASSED]));
    for (const remote of others) {
      assert.deepEqual(await commitRuns(remote, SHA, { fetch: api.fetch }), NOT_GITHUB, remote);
    }
    for (const remote of [undefined, null, 7, {}]) {
      assert.deepEqual(await commitRuns(remote as never, SHA, { fetch: api.fetch }), NOT_GITHUB);
    }
    assert.deepEqual(api.asked, [], 'nothing was asked');
  });

  it('rejects for a commit id that is none, before anything is sent', QUICK, async () => {
    const api = await answering(page([PASSED]));
    const none: readonly unknown[] = [
      '',
      'main',
      SHA.slice(0, 7),
      SHA.slice(0, 39),
      `${SHA}0`,
      SHA.toUpperCase(),
      `${SHA}&per_page=1`,
      ` ${SHA}`,
      `${SHA}\n`,
      undefined,
      null,
      7,
    ];
    for (const sha of none) {
      await assert.rejects(commitRuns(HTTPS, sha as never, { fetch: api.fetch }), TypeError, String(sha));
      // The address is not even looked at: a question without a commit is none.
      await assert.rejects(commitRuns('', sha as never, { fetch: api.fetch }), TypeError, String(sha));
    }
    assert.deepEqual(api.asked, []);
  });
});

describe('commitRuns: what an answer comes to', () => {
  it(
    'gives the status and the conclusion of every run, as the API gave them, and nothing else of it',
    QUICK,
    async () => {
      const listed = [
        PASSED,
        run('completed', 'failure'),
        run('in_progress'),
        run('queued', null),
        run('completed', 'cancelled'),
        { head_sha: SHA },
        { head_sha: SHA, status: 7, conclusion: ['success'] },
      ];
      const api = await answering(page(listed));
      const answer = await commitRuns(HTTPS, SHA, { fetch: api.fetch });
      assert.deepEqual(answer, {
        ok: true,
        runs: [
          judged('completed', 'success'),
          judged('completed', 'failure'),
          judged('in_progress'),
          judged('queued'),
          judged('completed', 'cancelled'),
          { status: undefined, conclusion: undefined },
          { status: 7, conclusion: ['success'] },
        ],
      });
      assert.ok(answer.ok);
      for (const one of answer.runs) assert.deepEqual(Object.keys(one), ['status', 'conclusion']);
    },
  );

  it('answers with no run for a commit that has none', QUICK, async () => {
    const api = await answering(page([]));
    assert.deepEqual(await commitRuns(HTTPS, SHA, { fetch: api.fetch }), { ok: true, runs: [] });
    assert.equal(api.asked.length, 1);
  });

  describe('is refused, with the status, for every status that is neither 200 nor a redirect', () => {
    const refusals: readonly (readonly [string, number, string])[] = [
      ['a repository that is not public, or not there', 404, '{"message":"Not Found"}'],
      ['the limit on requests without credentials', 403, '{"message":"API rate limit exceeded"}'],
      ['too many requests', 429, '{"message":"You have exceeded a secondary rate limit"}'],
      ['a request the API takes for one without credentials', 401, '{"message":"Requires authentication"}'],
      ['an API that is down', 503, 'Service Unavailable'],
      ['an API that failed', 500, ''],
      ['an answer without content', 204, ''],
      ['another answer that is no 200, although it holds the runs', 201, page([PASSED])],
      ['a choice of places', 300, ''],
      ['an answer that nothing has changed', 304, ''],
    ];
    for (const [name, status, body] of refusals) {
      it(`${name}: ${status}`, QUICK, async () => {
        const api = await answering(body, status);
        assert.deepEqual(await commitRuns(HTTPS, SHA, { fetch: api.fetch }), {
          ok: false,
          problem: 'refused',
          status,
        });
        assert.equal(api.asked.length, 1, 'nothing is asked again');
      });
    }
  });

  describe('is unreachable when there is no answer', () => {
    it('a connection that is broken', QUICK, async () => {
      const api = await standIn(() => 'reset');
      assert.deepEqual(await commitRuns(HTTPS, SHA, { fetch: api.fetch }), UNREACHABLE);
      assert.equal(api.asked.length, 1, 'nothing is asked again');
    });

    it('an answer that breaks off in the middle', QUICK, async () => {
      const api = await standIn(() => 'half');
      assert.deepEqual(await commitRuns(HTTPS, SHA, { fetch: api.fetch }), UNREACHABLE);
    });

    it('a `fetch` that fails by itself, whatever it throws', QUICK, async () => {
      for (const thrown of [new TypeError(`fetch failed ${MARKER}`), MARKER, undefined]) {
        const failing = (async () => {
          throw thrown;
        }) as unknown as typeof fetch;
        assert.deepEqual(await commitRuns(HTTPS, SHA, { fetch: failing }), UNREACHABLE);
      }
      assert.deepEqual(await commitRuns(HTTPS, SHA, { fetch: undefined as never }), UNREACHABLE);
      assert.deepEqual(await commitRuns(HTTPS, SHA, undefined as never), UNREACHABLE);
    });

    it('a server that never answers: the question ends at its time limit', QUICK, async () => {
      const api = await standIn(() => 'hang');
      const began = Date.now();
      assert.deepEqual(await commitRuns(HTTPS, SHA, { fetch: api.fetch, timeoutMs: 300 }), UNREACHABLE);
      const took = Date.now() - began;
      assert.ok(took >= 250 && took < 5000, `it took ${took} ms`);
    });

    it(
      'an answer that begins and does not go on: the time limit holds for the reading as well',
      QUICK,
      async () => {
        const api = await standIn(() => 'stall');
        const began = Date.now();
        assert.deepEqual(await commitRuns(HTTPS, SHA, { fetch: api.fetch, timeoutMs: 300 }), UNREACHABLE);
        const took = Date.now() - began;
        assert.ok(took >= 250 && took < 5000, `it took ${took} ms`);
      },
    );

    it('has one time limit for the whole question, not one for each request', QUICK, async () => {
      // Each page takes less than the limit, and the three of them together more.
      const api = await standIn((_seen, nth) => ({
        afterMs: 250,
        body: page(
          Array.from({ length: PAGE_SIZE }, () => PASSED),
          PAGE_SIZE * 3,
        ),
        status: nth > 3 ? 500 : 200,
      }));
      const began = Date.now();
      // With a limit for each request the three pages would all arrive, and there would be an answer.
      assert.deepEqual(await commitRuns(HTTPS, SHA, { fetch: api.fetch, timeoutMs: 600 }), UNREACHABLE);
      assert.ok(Date.now() - began < 5000);
      assert.ok(api.asked.length <= 3, `asked ${api.asked.length} times`);
    });

    it('takes the default for a time limit that is none, and never waits without one', QUICK, async () => {
      for (const timeoutMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 600_001, '300' as never]) {
        const api = await standIn(() => ({ afterMs: 150, body: page([PASSED]) }));
        // A limit of nothing, taken as it stands, would be over before the answer.
        assert.deepEqual(
          await commitRuns(HTTPS, SHA, { fetch: api.fetch, timeoutMs }),
          { ok: true, runs: [judged('completed', 'success')] },
          String(timeoutMs),
        );
      }
    });
  });

  describe('is unreadable when what came back is not the runs of the commit', () => {
    const bodies: readonly (readonly [string, string])[] = [
      ['no JSON', 'no runs found'],
      ['nothing', ''],
      ['a page of a website', '<!DOCTYPE html><html><body>Sign in</body></html>'],
      ['JSON null', 'null'],
      ['a list', JSON.stringify([PASSED])],
      ['a text', JSON.stringify('completed')],
      ['an object without runs', JSON.stringify({ total_count: 1 })],
      ['an object without a count', JSON.stringify({ workflow_runs: [PASSED] })],
      ['runs that are no list', JSON.stringify({ total_count: 1, workflow_runs: PASSED })],
      ['a count that is a text', page([PASSED], '1')],
      ['a count below nothing', page([], -1)],
      ['a count that is no whole number', page([PASSED], 0.5)],
      ['a count that is none', page([PASSED], null)],
      ['a run that is a text', page(['completed'])],
      ['a run that is nothing', page([PASSED, null])],
      ['a run that is a list', page([[PASSED]])],
      ['a run of another commit', page([run('completed', 'success', { head_sha: OTHER_SHA })])],
      ['a run of another commit among those of this one', page([PASSED, { ...PASSED, head_sha: OTHER_SHA }])],
      ['a run that names no commit', page([{ status: 'completed', conclusion: 'success' }])],
      ['a run that names the commit in other letters', page([{ ...PASSED, head_sha: SHA.toUpperCase() }])],
      ['a run that names the start of the commit', page([{ ...PASSED, head_sha: SHA.slice(0, 7) }])],
    ];
    for (const [name, body] of bodies) {
      it(name, QUICK, async () => {
        const api = await answering(body);
        assert.deepEqual(await commitRuns(HTTPS, SHA, { fetch: api.fetch }), UNREADABLE);
        assert.equal(api.asked.length, 1, 'nothing is asked again');
      });
    }

    it('what a `fetch` resolves with that is no answer', QUICK, async () => {
      const broken: readonly unknown[] = [
        undefined,
        null,
        {},
        'a text',
        { status: '200' },
        { status: 200 },
        { status: 200.5, body: null },
        { status: 302, headers: null, body: null },
        { status: 302, headers: { get: () => 7 }, body: null },
      ];
      for (const response of broken) {
        const odd = (async () => response) as unknown as typeof fetch;
        assert.deepEqual(await commitRuns(HTTPS, SHA, { fetch: odd }), UNREADABLE, String(response));
      }
    });
  });

  describe('reads at most BODY_BYTES of an answer', () => {
    /** A page of runs that is exactly that many bytes long: the blanks at its end count. */
    const padded = (bytes: number): Buffer => {
      const text = page([PASSED]);
      return Buffer.concat([Buffer.from(text), Buffer.alloc(bytes - Buffer.byteLength(text), 0x20)]);
    };

    it('takes an answer of exactly that length, and none that is one byte longer', QUICK, async () => {
      assert.equal(BODY_BYTES, 8 * 1024 * 1024);
      const fits = await answering(padded(BODY_BYTES));
      assert.deepEqual(await commitRuns(HTTPS, SHA, { fetch: fits.fetch }), {
        ok: true,
        runs: [judged('completed', 'success')],
      });
      const over = await answering(padded(BODY_BYTES + 1));
      assert.deepEqual(await commitRuns(HTTPS, SHA, { fetch: over.fetch }), UNREADABLE);
    });

    it('stops reading an answer that never ends, long before the time is over', QUICK, async () => {
      const api = await standIn(() => 'endless');
      const began = Date.now();
      assert.deepEqual(await commitRuns(HTTPS, SHA, { fetch: api.fetch, timeoutMs: 20_000 }), UNREADABLE);
      assert.ok(Date.now() - began < 10_000, 'it did not read until its time was over');
      // The connection is let go of: the server is not left sending.
      for (let waited = 0; waited < 250 && api.open() > 0; waited += 1) await delay(20);
      assert.equal(api.open(), 0, 'the connection was closed');
      assert.ok(api.written.bytes < BODY_BYTES * 4, `the server sent ${api.written.bytes} bytes`);
    });
  });

  describe('follows a redirect to the same host only', () => {
    const MOVED = `${API}/repositories/1234/actions/runs?head_sha=${SHA}&per_page=${PAGE_SIZE}&page=1`;

    for (const status of [301, 302, 303, 307, 308]) {
      it(`${status} to the API itself: the answer from there counts`, QUICK, async () => {
        const api = await standIn((seen) =>
          seen.path.startsWith('/repos/')
            ? { status, headers: { location: MOVED }, body: '{"message":"Moved Permanently"}' }
            : { body: page([PASSED]) },
        );
        assert.deepEqual(await commitRuns(HTTPS, SHA, { fetch: api.fetch }), {
          ok: true,
          runs: [judged('completed', 'success')],
        });
        assert.deepEqual(api.asked, [pageUrl(1), MOVED]);
        assert.deepEqual(
          api.seen.map((request) => [request.method, request.headers['user-agent'], request.headers.accept]),
          [
            ['GET', 'slack-agent-bridge', 'application/vnd.github+json'],
            ['GET', 'slack-agent-bridge', 'application/vnd.github+json'],
          ],
          'the same request, with nothing added',
        );
      });
    }

    it(
      'takes a place that is written from the root of the host, or from where it was asked',
      QUICK,
      async () => {
        for (const [place, followed] of [
          ['/repositories/1234/actions/runs?page=1', `${API}/repositories/1234/actions/runs?page=1`],
          ['runs2?page=1', `${API}/repos/example/bridge/actions/runs2?page=1`],
        ] as const) {
          const api = await standIn((_seen, nth) =>
            nth === 1 ? { status: 302, headers: { location: place } } : { body: page([PASSED]) },
          );
          assert.equal((await commitRuns(HTTPS, SHA, { fetch: api.fetch })).ok, true, place);
          assert.deepEqual(api.asked, [pageUrl(1), followed]);
        }
      },
    );

    describe('asks nothing of any other place, and gives no answer', () => {
      const elsewhere: readonly string[] = [
        'https://example.org/repos/example/bridge/actions/runs',
        'https://github.com/login',
        'https://api.github.com.example.org/repos/example/bridge/actions/runs',
        'http://api.github.com/repos/example/bridge/actions/runs',
        'https://api.github.com:8443/repos/example/bridge/actions/runs',
        '//example.org/repos/example/bridge/actions/runs',
        // The API under the name of a user: put together here, written out it reads like an e-mail address.
        `https://${['user', 'api.github.com/repos/example/bridge/actions/runs'].join('@')}`,
        `https://${['user:secret', 'api.github.com/repos/example/bridge/actions/runs'].join('@')}`,
        'ftp://api.github.com/x',
        'http://[',
      ];
      for (const place of elsewhere) {
        it(place, QUICK, async () => {
          const api = await standIn(() => ({ status: 302, headers: { location: place } }));
          assert.deepEqual(await commitRuns(HTTPS, SHA, { fetch: api.fetch }), UNREADABLE);
          assert.deepEqual(api.asked, [pageUrl(1)], 'only the API was asked, once');
          assert.deepEqual(api.elsewhere, []);
        });
      }
    });

    it('gives no answer for a redirect that names no place', QUICK, async () => {
      const api = await standIn(() => ({ status: 301 }));
      assert.deepEqual(await commitRuns(HTTPS, SHA, { fetch: api.fetch }), UNREADABLE);
      assert.equal(api.asked.length, 1);
    });

    it(`follows ${REDIRECTS} redirects in a row, and no more`, QUICK, async () => {
      assert.equal(REDIRECTS, 3);
      const hop = (nth: number): string => `${API}/hop/${nth}`;
      const through = await standIn((_seen, nth) =>
        nth <= REDIRECTS ? { status: 302, headers: { location: hop(nth) } } : { body: page([PASSED]) },
      );
      assert.equal((await commitRuns(HTTPS, SHA, { fetch: through.fetch })).ok, true);
      assert.deepEqual(through.asked, [pageUrl(1), hop(1), hop(2), hop(3)]);

      const round = await standIn((_seen, nth) => ({ status: 302, headers: { location: hop(nth) } }));
      assert.deepEqual(await commitRuns(HTTPS, SHA, { fetch: round.fetch }), UNREADABLE);
      assert.equal(round.asked.length, REDIRECTS + 1, 'the request and three more');
    });

    it(
      'leaves no redirect to `fetch`: where one points is looked at before anything is sent there',
      QUICK,
      async () => {
        const modes: unknown[] = [];
        const api = await answering(page([PASSED]));
        const watching = ((...asked: Parameters<typeof fetch>) => {
          modes.push(asked[1]?.redirect);
          return api.fetch(...asked);
        }) as typeof fetch;
        await commitRuns(HTTPS, SHA, { fetch: watching });
        assert.deepEqual(modes, ['manual']);
      },
    );
  });

  describe('sees every run of the commit before it answers', () => {
    /** The runs of a commit with that many runs, numbered, of which the last one failed. */
    const numbered = (count: number): Record<string, unknown>[] =>
      Array.from({ length: count }, (_unused, index) =>
        run('completed', index === count - 1 ? 'failure' : 'success', { id: index + 1 }),
      );
    /** A server that lists the runs page by page, as the API does. */
    const paging = (runs: readonly unknown[], total: number = runs.length) =>
      standIn((seen) => {
        const number = Number(new URL(seen.path, API).searchParams.get('page'));
        return { body: page(runs.slice((number - 1) * PAGE_SIZE, number * PAGE_SIZE), total) };
      });

    it('asks for the next page until it has read as many runs as the API counts', QUICK, async () => {
      assert.equal(PAGE_SIZE, 100);
      const api = await paging(numbered(250));
      const answer = await commitRuns(HTTPS, SHA, { fetch: api.fetch });
      assert.ok(answer.ok);
      assert.equal(answer.runs.length, 250);
      assert.deepEqual(
        answer.runs.at(-1),
        judged('completed', 'failure'),
        'the run of the last page is among them',
      );
      assert.deepEqual(api.asked, [pageUrl(1), pageUrl(2), pageUrl(3)]);
    });

    it(
      'asks once for a commit whose runs fill one page exactly, and twice for one run more',
      QUICK,
      async () => {
        const full = await paging(numbered(PAGE_SIZE));
        assert.equal((await commitRuns(HTTPS, SHA, { fetch: full.fetch })).ok, true);
        assert.deepEqual(full.asked, [pageUrl(1)]);

        const more = await paging(numbered(PAGE_SIZE + 1));
        const answer = await commitRuns(HTTPS, SHA, { fetch: more.fetch });
        assert.ok(answer.ok);
        assert.equal(answer.runs.length, PAGE_SIZE + 1);
        assert.deepEqual(more.asked, [pageUrl(1), pageUrl(2)]);
      },
    );

    it('gives no answer when the API counts more runs than it lists', QUICK, async () => {
      const api = await paging(numbered(150), 151);
      assert.deepEqual(await commitRuns(HTTPS, SHA, { fetch: api.fetch }), UNREADABLE);
      assert.deepEqual(api.asked, [pageUrl(1), pageUrl(2), pageUrl(3)], 'until a page comes back empty');
    });

    it('gives every run it was handed when the API counts fewer than it lists', QUICK, async () => {
      const api = await paging(numbered(5), 3);
      const answer = await commitRuns(HTTPS, SHA, { fetch: api.fetch });
      assert.ok(answer.ok);
      assert.equal(answer.runs.length, 5);
    });

    it(
      `reads ${PAGES} pages at most: a commit with more runs than they hold gets no answer`,
      QUICK,
      async () => {
        assert.equal(PAGES, 10);
        const within = await paging(numbered(PAGES * PAGE_SIZE));
        const all = await commitRuns(HTTPS, SHA, { fetch: within.fetch });
        assert.ok(all.ok);
        assert.equal(all.runs.length, PAGES * PAGE_SIZE);
        assert.equal(within.asked.length, PAGES);

        const beyond = await paging(numbered(PAGES * PAGE_SIZE + 1));
        assert.deepEqual(await commitRuns(HTTPS, SHA, { fetch: beyond.fetch }), UNREADABLE);
        assert.equal(beyond.asked.length, PAGES, 'no page beyond the last one is asked for');
      },
    );

    it('gives no answer when a later page cannot be read or is refused', QUICK, async () => {
      const refused = await standIn((_seen, nth) =>
        nth === 1 ? { body: page(numbered(PAGE_SIZE), 150) } : { status: 403, body: '{}' },
      );
      assert.deepEqual(await commitRuns(HTTPS, SHA, { fetch: refused.fetch }), {
        ok: false,
        problem: 'refused',
        status: 403,
      });
      const broken = await standIn((_seen, nth) =>
        nth === 1 ? { body: page(numbered(PAGE_SIZE), 150) } : { body: '{' },
      );
      assert.deepEqual(await commitRuns(HTTPS, SHA, { fetch: broken.fetch }), UNREADABLE);
    });
  });
});
