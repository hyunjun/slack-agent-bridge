/**
 * Keeps the machine awake while turns are running.
 *
 * A laptop that goes to sleep by itself stops a long task in the middle. On macOS the system's own
 * `caffeinate` holds off idle sleep for as long as it runs; one process is started with the first
 * hold and ended with the last release. It is told to watch the bridge (`-w`), so it also ends
 * when the bridge dies without releasing. Closing the lid still puts the machine to sleep.
 *
 * A helper that ends by itself while holds last (somebody killed it) is started again. Between a
 * first hold and the last release it is started `HELPER_STARTS` times at most: one that cannot
 * stay up is not started for ever, and the log says when the machine is no longer kept awake.
 *
 * On other systems nothing is done: a server does not sleep by itself.
 */

import { type ChildProcess, spawn } from 'node:child_process';

import type { AwakePort, Logger } from '../ports.ts';

const CAFFEINATE = '/usr/bin/caffeinate';

/** How often the helper is started between a first hold and the last release, the first time included. */
export const HELPER_STARTS = 3;

/** What `createAwakePort` uses; tests replace the part that starts a process. */
export type AwakeDeps = {
  logger: Logger;
  platform?: NodeJS.Platform;
  /** The process to watch; the bridge itself by default. */
  pid?: number;
  /** Starts the process that keeps the machine awake and returns a function that ends it. */
  start?: (pid: number) => () => void;
};

/**
 * Tell the log. A logger that fails must not make a hold or a release throw, nor throw into the
 * event loop from where the helper is watched.
 */
function warn(logger: Logger, message: string, fields: Record<string, unknown>): void {
  try {
    logger.warn(message, fields);
  } catch {
    // There is nowhere left to say so.
  }
}

/** What the log is told when the helper cannot be started. */
const NOT_STARTED = 'the machine could not be kept awake';

function nameOf(error: unknown): string {
  return error instanceof Error ? error.name : 'error';
}

function startCaffeinate(logger: Logger): (pid: number) => () => void {
  return (pid) => {
    let child: ChildProcess | undefined;
    let wanted = true;
    let starts = 0;
    const launch = (): void => {
      starts += 1;
      try {
        // -i: no idle sleep. -w: end when the watched process ends. Nothing of the bridge's
        // environment is passed on.
        const helper = spawn(CAFFEINATE, ['-i', '-w', String(pid)], {
          stdio: 'ignore',
          env: { PATH: '/usr/bin:/bin' },
        });
        child = helper;
        helper.once('error', (error) => warn(logger, NOT_STARTED, { error: error.name }));
        helper.once('exit', (code, signal) => {
          // Ended by the release: that is how it was meant to end.
          if (!wanted) return;
          if (starts < HELPER_STARTS) {
            warn(logger, 'the helper that keeps the machine awake ended and is started again', {
              code,
              signal,
            });
            launch();
          } else {
            warn(logger, 'the machine is no longer kept awake: its helper keeps ending', { code, signal });
          }
        });
      } catch (error) {
        warn(logger, NOT_STARTED, { error: nameOf(error) });
      }
    };
    launch();
    return () => {
      wanted = false;
      try {
        child?.kill('SIGTERM');
      } catch {
        // Already gone.
      }
    };
  };
}

/**
 * The port that keeps this machine awake, or undefined on a system where the bridge has no means
 * to do so.
 *
 * Guarantees: holds can overlap and are counted; the machine is kept awake from the first hold
 * until the last one is released, as far as the helper can be kept running; releasing a hold
 * twice counts once; nothing throws, whatever the helper and the logger do.
 */
export function createAwakePort(deps: AwakeDeps): AwakePort | undefined {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'darwin') return undefined;
  const start = deps.start ?? startCaffeinate(deps.logger);
  const pid = deps.pid ?? process.pid;
  let holds = 0;
  let stop: (() => void) | undefined;

  return {
    hold() {
      holds += 1;
      if (holds === 1) {
        try {
          stop = start(pid);
        } catch (error) {
          warn(deps.logger, NOT_STARTED, { error: nameOf(error) });
        }
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        holds -= 1;
        if (holds === 0) {
          const end = stop;
          stop = undefined;
          try {
            end?.();
          } catch {
            // Nothing to do: the process is gone or was never started.
          }
        }
      };
    },
  };
}
