/**
 * The health file: one small JSON file in the state directory in which the daemon says what it
 * is and how it is doing, for `doctor`, for a deploy that waits for the new version to come up,
 * and for a person who looks.
 *
 * It holds nothing secret and nothing of a conversation. It is written whole each time (to a
 * temporary file that is renamed over it), so a reader never sees half of one.
 */

import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type HealthState = 'starting' | 'connected' | 'disconnected' | 'stopping' | 'failed';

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
};

const STATES: readonly string[] = ['starting', 'connected', 'disconnected', 'stopping', 'failed'];

/** Where the health file of a state directory is. */
export function healthFile(stateDir: string): string {
  return join(stateDir, 'health.json');
}

/**
 * Write the health file, readable by the owner only. A file that was there is replaced as a
 * whole and never written into; when that fails, nothing is left beside it.
 * @throws when the file cannot be written; the caller decides whether that matters.
 */
export function writeHealth(file: string, health: Health): void {
  const temporary = `${file}.${health.pid}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(health)}\n`, { mode: 0o600 });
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
 * Read a health file.
 *
 * @returns What the file says, or `undefined` when there is no file, it cannot be read, or it
 *   does not hold a health record: a process id that is a whole number above zero, a known
 *   state, and a version, a start time and a time of writing that are texts and not empty. What
 *   those texts say is not checked, nor whether a process can have that id: whoever shows one of
 *   them or asks the system about the process takes care of that. Fields it does not know are
 *   left out of the result. Never throws.
 */
export function readHealth(file: string): Health | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  const { pid, version, startedAt, state, updatedAt, sandbox } = parsed as Record<string, unknown>;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 1) return undefined;
  if (!isText(version) || !isText(startedAt) || !isText(updatedAt)) return undefined;
  if (typeof state !== 'string' || !STATES.includes(state)) return undefined;
  const health: Health = { pid, version, startedAt, state: state as HealthState, updatedAt };
  if (isText(sandbox)) health.sandbox = sandbox;
  return health;
}
