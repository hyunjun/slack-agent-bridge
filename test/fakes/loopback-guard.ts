/**
 * The guard every stand-in's tests install: no connection of the test process leaves the machine.
 *
 * `installLoopbackGuard()` replaces `net.Socket.prototype.connect`, the one function every outbound
 * TCP connection of a Node process passes: `net.connect`, `tls.connect`, `http` and `https`, the
 * `fetch` and the `WebSocket` of Node itself, and the package "ws". A connection whose host is
 * `127.0.0.1`, `localhost` or `::1`, or that goes to a Unix socket, is handed to the system as it
 * is. Every other one is refused before any name is looked up: the socket is destroyed with an
 * error that names the host and the port and nothing else of the request, and the attempt is added
 * to `blockedConnections`. A host is judged by how it is written, so another name or address of
 * this machine is refused like one elsewhere.
 *
 * So a client that was built without the address of a stand-in fails on this machine instead of
 * reaching the real service, and a test file asserts at its end that `blockedConnections` is
 * empty. A test that provokes a refusal on purpose takes its entry out of the list again.
 *
 * The guard stays installed for the life of the process; installing it again changes nothing.
 * It does not see what is no TCP connection of the thread it was installed in: a UDP packet, a
 * lookup made by hand, or a connection opened by a child process or by a worker thread.
 *
 * It cannot be installed in a process that sends its requests through a proxy named in its
 * environment: such a request is a connection to the proxy, which may stand on this machine, and
 * leaves through it. `installLoopbackGuard()` throws there instead of promising what it cannot
 * keep.
 */

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

/** Connection attempts the loopback guard refused. A test asserts that this stays empty. */
export const blockedConnections: { host: string; port: number }[] = [];

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

type ConnectTarget = { local: true } | { local: false; host: string; port: number };

function connectTarget(args: unknown[]): ConnectTarget {
  // net.connect() hands over an internally normalised [options, callback] array.
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (typeof first === 'object' && first !== null) {
    const options = first as { path?: unknown; host?: unknown; hostname?: unknown; port?: unknown };
    if (typeof options.path === 'string') return { local: true };
    const host = String(options.host ?? options.hostname ?? 'localhost');
    return { local: LOOPBACK_HOSTS.has(host), host, port: Number(options.port) };
  }
  if (typeof first === 'string' && Number.isNaN(Number(first))) return { local: true };
  const host = typeof args[1] === 'string' ? args[1] : 'localhost';
  return { local: LOOPBACK_HOSTS.has(host), host, port: Number(first) };
}

/**
 * Whether this process sends its requests through a proxy that its environment names.
 *
 * measured on Node 26.14: started with `--use-env-proxy`, with that flag in NODE_OPTIONS or with
 * NODE_USE_ENV_PROXY=1, both the `fetch` and the `http` of Node hand a request for another host
 * to the proxy that HTTP_PROXY or HTTPS_PROXY names, in capitals or in small letters. The agents
 * of `http` and `https` then hold the environment they read the proxy from, and hold none in a
 * process that was started without (the option `proxyEnv` of Node's `http.Agent`).
 */
function sendsThroughProxy(): boolean {
  return [http.globalAgent, https.globalAgent].some((agent) => {
    const { proxyEnv } =
      (agent as { options?: { proxyEnv?: Record<string, string | undefined> } }).options ?? {};
    if (proxyEnv === undefined) return false;
    return Object.keys(proxyEnv).some(
      (name) => /^https?_proxy$/i.test(name) && (proxyEnv[name] ?? '') !== '',
    );
  });
}

let guardInstalled = false;

/**
 * Refuse every outbound TCP connection of this process that is not loopback, before any DNS lookup,
 * and record the attempt. A client that was built without the fake's URL then fails locally instead
 * of reaching the real service. Stays installed for the life of the process.
 *
 * Throws in a process that sends its requests through a proxy named in its environment, where a
 * request for any host is a connection to the proxy.
 */
export function installLoopbackGuard(): void {
  if (guardInstalled) return;
  if (sendsThroughProxy()) {
    throw new Error(
      'the loopback guard cannot keep this process on the machine: it sends its requests through a proxy ' +
        'named in its environment; start it without --use-env-proxy and without NODE_USE_ENV_PROXY',
    );
  }
  guardInstalled = true;
  const original = net.Socket.prototype.connect as (this: net.Socket, ...args: unknown[]) => net.Socket;
  const guarded = function guardedConnect(this: net.Socket, ...args: unknown[]): net.Socket {
    const target = connectTarget(args);
    if (target.local) return original.apply(this, args);
    blockedConnections.push({ host: target.host, port: target.port });
    const error = new Error(`loopback guard refused a connection to ${target.host}:${target.port}`);
    process.nextTick(() => this.destroy(error));
    return this;
  };
  net.Socket.prototype.connect = guarded as typeof net.Socket.prototype.connect;
}
