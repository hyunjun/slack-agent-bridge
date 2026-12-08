import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import tls from 'node:tls';
import { pathToFileURL } from 'node:url';
import { WebSocket as PackageSocket, WebSocketServer } from 'ws';

import { buildChildEnv } from '../../src/adapters/env.ts';
import * as slackFake from '../fakes/fake-slack.ts';
import { blockedConnections, installLoopbackGuard } from '../fakes/loopback-guard.ts';

// The guard is what keeps a client that was handed the wrong address from reaching a real service,
// so every way this repository opens a connection is tried against it: the fetch and the WebSocket
// of Node itself, the package "ws", and the modules below them.
//
// The addresses that must be refused are ones where nothing real is: TEST-NET-1 (192.0.2.0/24,
// reserved for documentation) and names under .invalid (reserved, never resolved). Every attempt has
// a limit of its own, so a guard that let one through would fail a test here and not hang it.
installLoopbackGuard();
after(() => {
  assert.deepEqual(blockedConnections, [], 'a refusal was left in the list by a test that expected none');
});

const SUITE = { timeout: 20_000 };
/** How long an attempt may take before it counts as having left the machine. */
const ATTEMPT_LIMIT_MS = 3000;
const ELSEWHERE = '192.0.2.1';
/** An address of 2001:db8::/32, which is reserved for documentation as TEST-NET-1 is. */
const ELSEWHERE_V6 = '2001:db8::1';
const ELSEWHERE_NAME = 'stand-in.invalid';
const REFUSAL = /^loopback guard refused a connection to /;

/** What a failed attempt says about itself: the message of the error, or of its cause. */
type Outcome = { opened: boolean; message: string; code?: string };

async function fetched(url: string): Promise<Outcome> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(ATTEMPT_LIMIT_MS) });
    await response.arrayBuffer();
    return { opened: true, message: '' };
  } catch (error) {
    const cause = (error as { cause?: unknown }).cause;
    const message = cause instanceof Error ? cause.message : error instanceof Error ? error.message : '';
    return { opened: false, message };
  }
}

/** Open a WebSocket of Node itself and wait until it is open or closed. Its error event carries no reason. */
function nodeSocket(url: string): Promise<{ opened: boolean; closeCode?: number }> {
  return new Promise((resolve) => {
    const socket = new WebSocket(url);
    const limit = setTimeout(() => {
      socket.close();
      resolve({ opened: false });
    }, ATTEMPT_LIMIT_MS);
    socket.addEventListener('open', () => {
      clearTimeout(limit);
      socket.close();
      resolve({ opened: true });
    });
    socket.addEventListener('error', () => {});
    socket.addEventListener('close', (event) => {
      clearTimeout(limit);
      resolve({ opened: false, closeCode: event.code });
    });
  });
}

function packageSocket(url: string): Promise<Outcome> {
  return new Promise((resolve) => {
    const socket = new PackageSocket(url, { handshakeTimeout: ATTEMPT_LIMIT_MS });
    socket.on('open', () => {
      socket.terminate();
      resolve({ opened: true, message: '' });
    });
    socket.on('error', (error) => resolve({ opened: false, message: error.message }));
  });
}

/** The first thing a raw socket reports: that it connected, or its error. */
function connected(socket: net.Socket): Promise<Outcome> {
  return new Promise((resolve) => {
    const limit = setTimeout(() => {
      socket.destroy();
      resolve({ opened: false, message: 'no answer within the limit' });
    }, ATTEMPT_LIMIT_MS);
    socket.once('connect', () => {
      clearTimeout(limit);
      socket.destroy();
      resolve({ opened: true, message: '' });
    });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(limit);
      const outcome: Outcome = { opened: false, message: error.message };
      if (error.code !== undefined) outcome.code = error.code;
      resolve(outcome);
    });
  });
}

function requested(url: string): Promise<Outcome> {
  return new Promise((resolve) => {
    const request = http.get(url, { timeout: ATTEMPT_LIMIT_MS }, (response) => {
      response.resume();
      resolve({ opened: true, message: '' });
    });
    request.on('timeout', () => request.destroy(new Error('no answer within the limit')));
    request.on('error', (error) => resolve({ opened: false, message: error.message }));
  });
}

/**
 * What becomes of the guard in a process of its own: `installed`, or `refused: ` and the message
 * of what it threw. The process opens no connection; its environment is built from an allowlist
 * and what `extra` adds.
 */
function installedIn(extra: Record<string, string>, flags: string[] = []): string {
  const guard = pathToFileURL(join(import.meta.dirname, '../fakes/loopback-guard.ts')).href;
  const script = `
const { installLoopbackGuard } = await import(${JSON.stringify(guard)});
try {
  installLoopbackGuard();
  process.stdout.write('installed');
} catch (error) {
  process.stdout.write('refused: ' + error.message);
}`;
  const home = tmpdir();
  const env = buildChildEnv(
    { path: `${dirname(process.execPath)}:/usr/bin:/bin`, home, tmpdir: home },
    extra,
  );
  const run = spawnSync(process.execPath, [...flags, '--input-type=module', '-e', script], {
    env,
    cwd: home,
    encoding: 'utf8',
    timeout: 15_000,
  });
  return run.status === 0 && run.stderr === '' ? run.stdout : `failed: ${run.status} ${run.stderr}`;
}

describe('the loopback guard', SUITE, () => {
  let server: http.Server;
  let sockets: WebSocketServer;
  let port = 0;

  before(async () => {
    server = http.createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain' }).end('here');
    });
    sockets = new WebSocketServer({ server });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  after(async () => {
    for (const client of sockets.clients) client.terminate();
    sockets.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('lets fetch, both WebSockets and a raw socket reach a server on this machine', async () => {
    assert.deepEqual(await fetched(`http://127.0.0.1:${port}/`), { opened: true, message: '' });
    assert.deepEqual(await fetched(`http://localhost:${port}/`), { opened: true, message: '' });
    assert.deepEqual(await nodeSocket(`ws://127.0.0.1:${port}/`), { opened: true });
    assert.deepEqual(await packageSocket(`ws://127.0.0.1:${port}/`), { opened: true, message: '' });
    assert.deepEqual(await connected(net.connect(port, '127.0.0.1')), { opened: true, message: '' });
    assert.deepEqual(await connected(net.connect({ port, host: 'localhost' })), {
      opened: true,
      message: '',
    });

    assert.deepEqual(blockedConnections, []);
  });

  it('lets both WebSockets reach this machine by its name, which the system resolves', async () => {
    assert.deepEqual(await nodeSocket(`ws://localhost:${port}/`), { opened: true });
    assert.deepEqual(await packageSocket(`ws://localhost:${port}/`), { opened: true, message: '' });
    // A name is written in small letters by the time a connection is made.
    assert.deepEqual(await fetched(`http://LOCALHOST:${port}/`), { opened: true, message: '' });

    assert.deepEqual(blockedConnections, []);
  });

  it('lets a connection to ::1 and to a Unix socket through to the system, which answers for itself', async () => {
    // Nothing listens on either: the refusal that comes back is the system's, not the guard's.
    const overIpv6 = await connected(net.connect({ port, host: '::1' }));
    const overPath = await connected(net.connect(join(tmpdir(), `no-such-socket-${process.pid}`)));

    assert.equal(overIpv6.opened, false);
    assert.doesNotMatch(overIpv6.message, REFUSAL);
    assert.equal(overPath.code, 'ENOENT');
    assert.deepEqual(blockedConnections, []);
  });

  it('lets fetch and both WebSockets through to ::1 as well', async () => {
    // The server of this file listens on 127.0.0.1 only: what comes back is the system's answer.
    const byFetch = await fetched(`http://[::1]:${port}/`);
    await nodeSocket(`ws://[::1]:${port}/`);
    const byPackage = await packageSocket(`ws://[::1]:${port}/`);

    assert.doesNotMatch(byFetch.message, REFUSAL);
    assert.doesNotMatch(byPackage.message, REFUSAL);
    assert.deepEqual(blockedConnections, []);
  });

  it('refuses the fetch of Node to another address, and records its host and port', async () => {
    const secure = await fetched(`https://${ELSEWHERE}/api/v10/gateway`);
    const plain = await fetched(`http://${ELSEWHERE}/`);
    const withPort = await fetched(`http://${ELSEWHERE}:8080/`);

    for (const outcome of [secure, plain, withPort]) {
      assert.equal(outcome.opened, false);
      assert.match(outcome.message, REFUSAL);
    }
    assert.deepEqual(blockedConnections.splice(0), [
      { host: ELSEWHERE, port: 443 },
      { host: ELSEWHERE, port: 80 },
      { host: ELSEWHERE, port: 8080 },
    ]);
  });

  it('refuses the WebSocket of Node to another address, and records its host and port', async () => {
    const secure = await nodeSocket(`wss://${ELSEWHERE}/?v=10&encoding=json`);
    const plain = await nodeSocket(`ws://${ELSEWHERE}:8080/`);

    assert.deepEqual(secure, { opened: false, closeCode: 1006 });
    assert.deepEqual(plain, { opened: false, closeCode: 1006 });
    assert.deepEqual(blockedConnections.splice(0), [
      { host: ELSEWHERE, port: 443 },
      { host: ELSEWHERE, port: 8080 },
    ]);
  });

  it('refuses the client of the package "ws" to another address, and records its host and port', async () => {
    const secure = await packageSocket(`wss://${ELSEWHERE}/`);
    const plain = await packageSocket(`ws://${ELSEWHERE}:8080/`);

    assert.match(secure.message, REFUSAL);
    assert.match(plain.message, REFUSAL);
    assert.deepEqual(blockedConnections.splice(0), [
      { host: ELSEWHERE, port: 443 },
      { host: ELSEWHERE, port: 8080 },
    ]);
  });

  it('refuses an address of IPv6 that is not this machine, for fetch and for both WebSockets', async () => {
    const byFetch = await fetched(`https://[${ELSEWHERE_V6}]/api/v10/gateway`);
    const bySocket = await nodeSocket(`wss://[${ELSEWHERE_V6}]/?v=10&encoding=json`);
    const byPackage = await packageSocket(`ws://[${ELSEWHERE_V6}]:8080/`);
    const byNet = await connected(net.connect({ host: ELSEWHERE_V6, port: 86 }));

    assert.match(byFetch.message, REFUSAL);
    assert.deepEqual(bySocket, { opened: false, closeCode: 1006 });
    assert.match(byPackage.message, REFUSAL);
    assert.match(byNet.message, REFUSAL);
    assert.deepEqual(blockedConnections.splice(0), [
      { host: ELSEWHERE_V6, port: 443 },
      { host: ELSEWHERE_V6, port: 443 },
      { host: ELSEWHERE_V6, port: 8080 },
      { host: ELSEWHERE_V6, port: 86 },
    ]);
  });

  it('refuses a host name by the name itself, before anything looks it up', async () => {
    // A lookup of a name under .invalid fails with ENOTFOUND; the guard's own message shows that
    // none was made.
    const byFetch = await fetched(`https://${ELSEWHERE_NAME}/`);
    const bySocket = await nodeSocket(`wss://${ELSEWHERE_NAME}/`);
    const byPackage = await packageSocket(`wss://${ELSEWHERE_NAME}:8443/`);

    assert.match(byFetch.message, REFUSAL);
    assert.equal(bySocket.opened, false);
    assert.match(byPackage.message, REFUSAL);
    assert.deepEqual(blockedConnections.splice(0), [
      { host: ELSEWHERE_NAME, port: 443 },
      { host: ELSEWHERE_NAME, port: 443 },
      { host: ELSEWHERE_NAME, port: 8443 },
    ]);
  });

  it('refuses the modules below them: net, tls and http, however the address is handed over', async () => {
    const byPortAndHost = await connected(net.connect(81, ELSEWHERE));
    const byOptions = await connected(net.connect({ host: ELSEWHERE, port: 82 }));
    const byMethod = await connected(new net.Socket().connect(83, ELSEWHERE));
    const overTls = await connected(tls.connect({ host: ELSEWHERE, port: 443 }));
    const overHttp = await requested(`http://${ELSEWHERE}:84/`);

    for (const outcome of [byPortAndHost, byOptions, byMethod, overTls, overHttp]) {
      assert.equal(outcome.opened, false);
      assert.match(outcome.message, REFUSAL);
    }
    assert.deepEqual(blockedConnections.splice(0), [
      { host: ELSEWHERE, port: 81 },
      { host: ELSEWHERE, port: 82 },
      { host: ELSEWHERE, port: 83 },
      { host: ELSEWHERE, port: 443 },
      { host: ELSEWHERE, port: 84 },
    ]);
  });

  it('takes only 127.0.0.1, localhost and ::1 for this machine', async () => {
    // Other addresses that end on this machine are refused like any address elsewhere: a stand-in
    // listens on 127.0.0.1, and a client has no reason to go anywhere else.
    const wildcard = await fetched(`http://0.0.0.0:${port}/`);
    const otherLoopback = await fetched(`http://127.0.0.2:${port}/`);
    const mapped = await fetched(`http://[::ffff:127.0.0.1]:${port}/`);
    // A name is judged as it is written: one that would resolve to this machine is not looked up.
    const below = await fetched(`http://stand-in.localhost:${port}/`);
    const withDot = await fetched(`http://localhost.:${port}/`);

    for (const outcome of [wildcard, otherLoopback, mapped, below, withDot]) {
      assert.match(outcome.message, REFUSAL);
    }
    assert.deepEqual(blockedConnections.splice(0), [
      { host: '0.0.0.0', port },
      { host: '127.0.0.2', port },
      { host: '::ffff:7f00:1', port },
      { host: 'stand-in.localhost', port },
      { host: 'localhost.', port },
    ]);
  });

  it('names the refused address in the error and nothing else of the request', async () => {
    const outcome = await fetched(`https://${ELSEWHERE}/secret-path?token=secret-value`);

    assert.equal(outcome.message, `loopback guard refused a connection to ${ELSEWHERE}:443`);
    blockedConnections.splice(0);
  });

  it('changes nothing when it is installed again', async () => {
    const installed = net.Socket.prototype.connect;

    installLoopbackGuard();
    installLoopbackGuard();
    await connected(net.connect(85, ELSEWHERE));

    assert.equal(net.Socket.prototype.connect, installed);
    assert.deepEqual(blockedConnections.splice(0), [{ host: ELSEWHERE, port: 85 }]);
  });

  it('cannot be installed in a process that sends its requests through a proxy of its environment', () => {
    // Nothing listens on the discard port, and the processes open no connection.
    const proxy = 'http://127.0.0.1:9';
    const refusal = /^refused: the loopback guard cannot keep this process on the machine: /;

    assert.match(installedIn({ NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxy }), refusal);
    assert.match(installedIn({ https_proxy: proxy }, ['--use-env-proxy']), refusal);
    assert.match(installedIn({ NODE_OPTIONS: '--use-env-proxy', HTTPS_PROXY: proxy }), refusal);
    // The message names no address of the proxy, which can hold a password.
    assert.equal(installedIn({ NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxy }).includes('127.0.0.1'), false);
  });

  it('is installed where no proxy is in use: none is named, or the process does not read the name', () => {
    assert.equal(installedIn({}), 'installed');
    assert.equal(installedIn({ HTTP_PROXY: 'http://127.0.0.1:9' }), 'installed');
    assert.equal(installedIn({ NODE_USE_ENV_PROXY: '1' }), 'installed');
  });

  it('is the guard the Slack stand-in exports under the same two names', () => {
    assert.equal(slackFake.installLoopbackGuard, installLoopbackGuard);
    assert.equal(slackFake.blockedConnections, blockedConnections);
  });
});
