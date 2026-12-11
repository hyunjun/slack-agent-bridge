/**
 * The health file: one small JSON file in the state directory in which the daemon says what it
 * is and how it is doing, for `doctor`, for a deploy that waits for the new version to come up,
 * and for a person who looks.
 *
 * It holds nothing secret and nothing of a conversation. It is written whole each time (to a
 * temporary file that is renamed over it), so a reader never sees half of one. And a reader never
 * waits for it: what stands in its place and is no regular file (a named pipe, a device, a
 * socket) is taken for a file that cannot be read, and nothing is read from it. Nor does the
 * writer wait: the temporary file is made anew, and whatever stood under its name (a named pipe,
 * a link) is removed and never opened.
 *
 * A daemon that is not connected says why where the connection of its chat service says why
 * (`why`, `HealthWhy`). Beside `starting` and `disconnected` it says what the daemon waits for:
 * few session starts are left and it does not connect before a time (`session_starts`), or the
 * chat service cannot be reached and it keeps trying (`unreachable`). Beside `failed` it says
 * why the daemon is not there. Its connection ended for good (`ended`), with the word of the
 * connection for the reason. Or the connection refused to start (`refused`), with its word for
 * what is wrong and its one sentence about it: what is wrong, and what a person does about it,
 * in fixed English words that hold no token, no id and nothing anybody wrote in chat. The member
 * is written only when there is something to say. A record without it is a whole record, and
 * the member changes no other: a reader that does not know it reads the members it knows.
 *
 * A daemon of a machine of several chat services says of each of them what a daemon of one says
 * of itself: a state, and beside it the reason where there is one (`services`, `ServiceHealth`),
 * under the name of the chat service. `state` is then what they come to together (`wholeOf`),
 * which is `connected` only where every chat service is, and `failed` only where every one has
 * failed: a daemon that goes on with one chat service while another has failed says
 * `disconnected`, and beside the one that failed why. `why` beside that `state` is said only
 * where every chat service has failed, as the reason of the one that was lost last; every other
 * reason stands with its chat service. The member is the last of a record and is written on such
 * a machine alone: the record of a machine of one chat service is the record without it, and a
 * reader that does not know the member reads `state`, which says truly whether the daemon is
 * connected everywhere.
 *
 * Such a daemon goes on without a chat service that failed, and tries it again by itself where a
 * try can help (`app.ts`). Beside `failed` it then says when (`ServiceHealth.retryAt`): the time
 * of the next try, and from the moment a try begins the time that try began. The daemon writes
 * the file when a try begins, so a record whose time of a try is not after the time the record
 * was written (`updatedAt`) is that of a try under way, and every other names a try to come. A
 * chat service that failed and says no such time is not tried again: it stays failed until the
 * daemon is started again.
 */

import { closeSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { readRegularFile } from './config.ts';

export type HealthState = 'starting' | 'connected' | 'disconnected' | 'stopping' | 'failed';

/** Why a daemon is not connected, as the connection of its chat service says it. */
export type HealthWhy =
  /** Few session starts are left: the daemon does not connect before `until`, an ISO time. */
  | { kind: 'session_starts'; until: string }
  /** The chat service cannot be reached, and the daemon keeps trying. */
  | { kind: 'unreachable' }
  /**
   * The connection ended for good, and the daemon stopped over it: a person has to repair
   * something before a daemon can connect again. `reason` is the word of the connection for why.
   */
  | { kind: 'ended'; reason: string }
  /**
   * The connection refused to start, and the start of the daemon failed over it: a person has to
   * repair something before a start can work. `reason` is the word of the connection for what
   * is wrong, and `sentence` its one sentence about it: what is wrong, and what to do.
   */
  | { kind: 'refused'; reason: string; sentence: string };

export type Health = {
  /** Process id of the daemon that wrote the file. */
  pid: number;
  /** Version of the bridge, as `bridgeVersion` gives it. */
  version: string;
  /** When that daemon started, as an ISO time. */
  startedAt: string;
  state: HealthState;
  /** When the file was written, as an ISO time. */
  updatedAt: string;
  /** Why the sandbox does not work on this machine, when the daemon found that at its start. */
  sandbox?: string;
  /**
   * Why the daemon is not connected, where the connection of its chat service says why: what it
   * waits for beside `starting` and `disconnected`, and why its connection ended for good or
   * refused to start beside `failed`. Absent when there is nothing to say.
   */
  why?: HealthWhy;
  /**
   * On a machine of several chat services: what the daemon says of each, under the name of the
   * chat service. `state` is then what they come to together (`wholeOf`). Absent on a machine
   * of one chat service.
   */
  services?: Record<string, ServiceHealth>;
};

/** What a daemon of several chat services says of one of them. */
export type ServiceHealth = {
  state: HealthState;
  /** Why this chat service is not connected, where its connection says why. */
  why?: HealthWhy;
  /**
   * When the daemon tries this chat service again, as an ISO time: written only beside `failed`,
   * for a chat service the daemon goes on without and tries again by itself. While a try is
   * under way it is the time that try began, which is not after `updatedAt` of the record.
   * Absent where no try is to come.
   */
  retryAt?: string;
};

const STATES: readonly string[] = ['starting', 'connected', 'disconnected', 'stopping', 'failed'];

/**
 * What the chat services of a machine come to together, from what the daemon says of each:
 *
 * | what is said of them              | together       |
 * | --------------------------------- | -------------- |
 * | of one, `stopping`                | `stopping`     |
 * | of every one, `failed`            | `failed`       |
 * | else, of one, `starting`          | `starting`     |
 * | of every one, `connected`         | `connected`    |
 * | anything else                     | `disconnected` |
 *
 * Of one chat service that is what is said of it. The list is not changed.
 */
export function wholeOf(states: readonly HealthState[]): HealthState {
  if (states.includes('stopping')) return 'stopping';
  if (states.every((state) => state === 'failed')) return 'failed';
  if (states.includes('starting')) return 'starting';
  return states.every((state) => state === 'connected') ? 'connected' : 'disconnected';
}

/** Where the health file of a state directory is. */
export function healthFile(stateDir: string): string {
  return join(stateDir, 'health.json');
}

/**
 * Write the health file, readable by the owner only. A file that was there is replaced as a
 * whole and never written into; when that fails, nothing is left beside it. It never waits:
 * the temporary file it writes beside the health file is made anew, and what stood under that
 * name is removed and not opened.
 * @throws when the file cannot be written; the caller decides whether that matters.
 */
export function writeHealth(file: string, health: Health): void {
  const temporary = `${file}.${health.pid}.tmp`;
  try {
    // Whatever is there was left by an earlier process of the same id.
    rmSync(temporary, { force: true });
    // Created exclusively: never written through a link or into what somebody else made.
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      writeFileSync(fd, `${JSON.stringify(health)}\n`);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, file);
  } catch (error) {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // The failure that matters is the one that is thrown on.
    }
    throw error;
  }
}

/**
 * Remove the health file: the daemon that wrote it has stopped in order, and a file that stayed
 * would name a process that is gone. Does nothing when there is no file, and never throws.
 */
export function removeHealth(file: string): void {
  try {
    rmSync(file, { force: true });
  } catch {
    // A file that cannot be removed says `stopping`, which is still true enough.
  }
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

/**
 * Why a daemon is not connected, as a record holds it: an object of one of the four kinds, with
 * the time, the word and the sentence of its kind each as a text that is not empty. Of such an
 * object only what its kind has is kept. Undefined for anything else.
 */
function whyOf(value: unknown): HealthWhy | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const { kind, until, reason, sentence } = value as Record<string, unknown>;
  if (kind === 'session_starts') return isText(until) ? { kind, until } : undefined;
  if (kind === 'unreachable') return { kind };
  if (kind === 'ended') return isText(reason) ? { kind, reason } : undefined;
  if (kind === 'refused') return isText(reason) && isText(sentence) ? { kind, reason, sentence } : undefined;
  return undefined;
}

/**
 * How a chat service is named in a record: a short word of small letters, digits and
 * underscores that begins with a letter, as the sections of `config.json` are named.
 */
const SERVICE_NAME = /^[a-z][a-z0-9_]{0,39}$/;

/**
 * What a record says of each chat service: an object with a member for at least one, in which
 * every member is named as a chat service is and holds an object with a known state. Of each
 * only what a daemon says of one is kept: the state, the reason where it is one of a kind this
 * reader knows, and the time of the next try where it is a text that is not empty. Undefined
 * for anything else: one member that is not that leaves nothing to be said of the others. A
 * list is none: its members have numbers for names, and no state.
 */
function servicesOf(value: unknown): Record<string, ServiceHealth> | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const entries: [string, ServiceHealth][] = [];
  for (const [name, said] of Object.entries(value)) {
    if (!SERVICE_NAME.test(name)) return undefined;
    if (typeof said !== 'object' || said === null) return undefined;
    const { state, why, retryAt } = said as Record<string, unknown>;
    if (typeof state !== 'string' || !STATES.includes(state)) return undefined;
    const reason = whyOf(why);
    const known = state as HealthState;
    const of: ServiceHealth = reason === undefined ? { state: known } : { state: known, why: reason };
    if (isText(retryAt)) of.retryAt = retryAt;
    entries.push([name, of]);
  }
  // Each a member of its own, whatever its name is: a name every object has is one as well.
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

/**
 * Read a health file.
 *
 * @returns What the file says, or `undefined` when there is no file, it cannot be read, or it
 *   does not hold a health record: a process id that is a whole number above zero, a known
 *   state, and a version, a start time and a time of writing that are texts and not empty. What
 *   those texts say is not checked, nor whether a process can have that id: whoever shows one of
 *   them or asks the system about the process takes care of that. The same holds for the time,
 *   the word and the sentence of `why`, which is left out when it is no reason of a kind this
 *   reader knows. `services` is left out when it is not what a daemon says of its chat
 *   services: an object with a member for at least one, each under a name as a chat service
 *   has one and with a known state. Whether `state` is what those come to together is not
 *   checked, and neither is what the time of a next try says, nor which state it stands beside.
 *   Fields it does not know are left out of the result. Never throws, and never waits: what is
 *   no regular file cannot be read, and nothing is read from it.
 */
export function readHealth(file: string): Health | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readRegularFile(file));
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  const { pid, version, startedAt, state, updatedAt, sandbox, why, services } = parsed as Record<
    string,
    unknown
  >;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 1) return undefined;
  if (!isText(version) || !isText(startedAt) || !isText(updatedAt)) return undefined;
  if (typeof state !== 'string' || !STATES.includes(state)) return undefined;
  const health: Health = { pid, version, startedAt, state: state as HealthState, updatedAt };
  if (isText(sandbox)) health.sandbox = sandbox;
  const reason = whyOf(why);
  if (reason !== undefined) health.why = reason;
  const each = servicesOf(services);
  if (each !== undefined) health.services = each;
  return health;
}
