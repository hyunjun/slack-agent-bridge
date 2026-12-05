/**
 * Keeps the machine awake while turns are running.
 *
 * A laptop that goes to sleep by itself stops a long task in the middle. On macOS the system's own
 * `caffeinate` holds off idle sleep for as long as it runs; one process is started with the first
 * hold and ended with the last release. It is told to watch the bridge (`-w`), so it also ends
 * when the bridge dies without releasing. Closing the lid still puts the machine to sleep.
 *
 * On other systems nothing is done: a server does not sleep by itself.
 */

import { type ChildProcess, spawn } from 'node:child_process';

import type { AwakePort, Logger } from '../ports.ts';

const CAFFEINATE = '/usr/bin/caffeinate';

/** What `createAwakePort` uses; tests replace the part that starts a process. */
export type AwakeDeps = {
  logger: Logger;
  platform?: NodeJS.Platform;
  /** The process to watch; the bridge itself by default. */
  pid?: number;
  /** Starts the process that keeps the machine awake and returns a function that ends it. */
  start?: (pid: number) => () => void;
};

function startCaffeinate(logger: Logger): (pid: number) => () => void {
  return (pid) => {
    let child: ChildProcess | undefined;
    try {
      // -i: no idle sleep. -w: end when the watched process ends. Nothing of the bridge's
      // environment is passed on.
      child = spawn(CAFFEINATE, ['-i', '-w', String(pid)], {
        stdio: 'ignore',
        env: { PATH: '/usr/bin:/bin' },
      });
      child.once('error', (error) => {
        logger.warn('the machine could not be kept awake', { error: error.name });
      });
    } catch (error) {
      logger.warn('the machine could not be kept awake', {
        error: error instanceof Error ? error.name : 'error',
      });
    }
    return () => {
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
 * until the last one is released; releasing a hold twice counts once; nothing throws.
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
          deps.logger.warn('the machine could not be kept awake', {
            error: error instanceof Error ? error.name : 'error',
          });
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
