/**
 * The bridge as a process: at most one per account, started by the service manager or by a
 * person in a terminal, and stopped by a signal.
 *
 * `runDaemon` is everything between "the process was started" and "the process may exit": it
 * takes the lock, starts the bridge (`startApp`), waits, and stops it in order. It never ends the
 * process itself; it resolves with the exit code and the caller exits with it.
 *
 * # One daemon per account
 *
 * Two daemons on one state directory would overwrite each other's state file, and two on one
 * Slack app would each get a part of the events. So the daemon holds a lock for as long as it
 * runs: the file `daemon.lock` in the state directory, created exclusively (it never replaces a
 * file another process may be creating at the same moment), readable by the owner only, holding
 * `{ pid, bootId, startedAt }` as JSON.
 *
 * - A lock is LIVE when it can be read, names the boot the machine is in now (`host.bootId()`)
 *   and a process that exists (`host.isAlive`), and that process is not this one.
 * - A live lock means another daemon runs: `runDaemon` prints one line that says so with the
 *   process id, touches nothing else and resolves with `EXIT.alreadyRunning`.
 * - Any other lock is left over from a daemon that died (unreadable, of an earlier boot, of a
 *   process that is gone): it is removed and taken. When the boot of the machine cannot be told,
 *   a lock whose process exists counts as live.
 * - The lock is removed when `runDaemon` resolves, whatever the exit code, but only if it is
 *   still this daemon's own.
 * - When the lock cannot be taken for another reason (the state directory cannot be created or
 *   written), one line says so and the result is `EXIT.failed`.
 *
 * # Running
 *
 * 1. `startApp(options.app)`. When it rejects (the configuration or a secrets file cannot be
 *    used), the message of the error is printed and the result is `EXIT.failed`. Those messages
 *    name files, lines and fields and never hold the content of a secrets file.
 * 2. When `app.ready` rejects, the bridge is stopped (`app.stop()`) and the result is
 *    `EXIT.failed`. Nothing is printed beyond one line: the bridge's own log has the reason.
 * 3. A signal (`SIGTERM`, `SIGINT`, `SIGHUP`) at any time after the lock is taken stops the
 *    bridge: `app.stop()` once, then `EXIT.ok`. Further signals while it stops change nothing. A
 *    signal that arrives before `startApp` has resolved is remembered and acted on as soon as
 *    there is an app to stop.
 * 4. An error nothing caught (`host.onUncaught`) is handed to `app.report`, the bridge is
 *    stopped, and the result is `EXIT.failed`, so that the service manager starts a fresh daemon.
 *    While there is no app yet, one line with the name of the error is printed instead. Its
 *    message is never printed: nothing has struck the secrets out of it.
 * 5. A stop that has not finished after `STOP_DEADLINE_MS` is given up: the result is
 *    `EXIT.failed`. (`startApp` kills agents itself well before that; this is the backstop for a
 *    stop that hangs.) A second uncaught error while stopping also ends the wait at once.
 *
 * `runDaemon` never rejects. Everything it prints is one line of English without a secret, a
 * token, an identifier of the workspace or a person, or a path outside the bridge's directories.
 */

import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import type { App, AppOptions } from './app.ts';
import { bridgePaths } from './config.ts';

/** How long a stop may take before the daemon gives up on it. */
export const STOP_DEADLINE_MS = 75_000;

/** The file name of the lock in the state directory. */
export const LOCK_FILE = 'daemon.lock';

/** Exit codes of the daemon. The service manager starts the daemon again after any of them. */
export const EXIT = Object.freeze({
  /** Stopped in order after a signal. */
  ok: 0,
  /** Could not start, or ended over an error. */
  failed: 1,
  /** The command line was not understood (used by the command-line front end). */
  usage: 2,
  /** Another daemon of this account is running. */
  alreadyRunning: 3,
});

/** What the daemon needs from the process it runs in. Tests replace all of it. */
export type DaemonHost = {
  /** The id of this process. */
  pid: number;
  /** Calls `handler` every time one of the signals arrives, in place of the default action. */
  onSignal(signals: readonly NodeJS.Signals[], handler: (signal: NodeJS.Signals) => void): void;
  /** Calls `handler` for every uncaught exception and unhandled rejection, in place of the default action. */
  onUncaught(handler: (error: unknown) => void): void;
  /** Whether a process with that id exists. */
  isAlive(pid: number): boolean;
  /** Names the boot the machine is in (`ProcessPort.bootId`); rejects when that cannot be told. */
  bootId(): Promise<string>;
  /** Calls `fn` once after `ms` milliseconds; the returned function cancels it. */
  after(ms: number, fn: () => void): () => void;
  /** Writes one line where a person or the service manager's output file gets it. */
  print(line: string): void;
};

export type DaemonOptions = {
  /** What the bridge is started with. `home` also says where the state directory is. */
  app: AppOptions;
  host: DaemonHost;
  /** Starts the bridge; `startApp` by default. Tests replace it. */
  start?: (options: AppOptions) => Promise<App>;
};

/** The signals that stop the daemon. */
const SIGNALS: readonly NodeJS.Signals[] = ['SIGTERM', 'SIGINT', 'SIGHUP'];

/**
 * How often a step of taking the lock starts over before it gives up. A step starts over only
 * when another daemon moved between two looks at the same name, which the few daemons that
 * can start at one moment do a few times at most.
 */
const LOCK_ROUNDS = 20;

/** A lock is one short line. What is longer than this was written by no daemon. */
const LOCK_BYTES = 4096;

/** A boot is named by a short word. A longer text would make a lock longer than a lock may be. */
const BOOT_ID_LENGTH = 200;

/** Characters that would break a printed line in two or act on a terminal. */
const CONTROL = /[\p{Cc}\u2028\u2029]/gu;

const PLAIN_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const ERROR_CODE = /^[A-Z][A-Z0-9_]{1,40}$/;

function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}

/** Why what is under a name cannot be read as a lock, named as the system names such a thing. */
function refusal(code: 'EISDIR' | 'ENOTSUP' | 'EFBIG'): Error {
  return Object.assign(new Error(code), { code });
}

/**
 * What may be shown of an error that nothing has struck the secrets out of: its name when that
 * is a plain word (`Error` otherwise), or for a value that is no error the kind of value it is.
 * Never its message. Never throws.
 */
export function errorName(error: unknown): string {
  try {
    if (!(error instanceof Error)) return typeof error;
    const name: unknown = error.name;
    return typeof name === 'string' && PLAIN_NAME.test(name) ? name : 'Error';
  } catch {
    return 'Error';
  }
}

/** Why a step failed: the error code of the system when there is one, the name of the error otherwise. */
function reasonOf(error: unknown): string {
  try {
    const code = codeOf(error);
    if (code !== undefined && ERROR_CODE.test(code)) return code;
  } catch {
    // An error that cannot be read is named below.
  }
  return errorName(error);
}

/** The message of an error as lines fit to print, or one line with its name when it has none. */
function messageLines(error: unknown): string[] {
  const message = error instanceof Error ? String(error.message) : '';
  const lines = message
    .split(/\r\n|\n|\r/)
    .map((line) => line.replace(CONTROL, '').trimEnd())
    .filter((line) => line.trim() !== '');
  return lines.length > 0 ? lines : [`the bridge could not start (${errorName(error)})`];
}

// ----------------------------------------------------------------------------- lock

type Lock = { held: true; release(): void } | { held: false; pid: number };

/**
 * Take the lock of a state directory for the process of `host`, by the rules under "One daemon
 * per account" in the header.
 *
 * Three things keep two daemons that start at the same moment from both holding it:
 *
 * - The lock appears under its name with its content already in it. The content is written to a
 *   file of this process's own, which is then linked to the name. Linking refuses a name that is
 *   taken exactly as creating a file with the flag `wx` does, and no daemon can ever read a lock
 *   that exists and is still empty, which it would take for a left-over one.
 * - A lock is created, and a left-over lock is judged and removed, only inside a guard that one
 *   daemon at a time holds. So between a daemon's look at the lock and what it does about it,
 *   the name can lose its lock (a daemon that ends removes its own, without the guard) and can
 *   never get another one. Without the guard, two daemons that found the same left-over lock
 *   could both remove "it", and the slower one would remove the lock the faster had just taken.
 * - The guard is a directory. A daemon takes it by moving a directory of its own, which holds
 *   one entry, to the guard's name; the system refuses that move while a directory with an entry
 *   in it is there. The entry of a daemon that died inside the guard has a name of its own, so
 *   removing it can never remove the entry of a daemon that took the guard meanwhile.
 *
 * Readings of the header where it leaves a choice:
 * - A lock can be read when the process it names can be read. Its boot only ever shows that a
 *   lock is left over: when the lock names a boot and the machine is in another one. A lock
 *   that names no boot (it was written while the boot could not be told) or whose boot cannot
 *   be read is judged like any lock while the boot cannot be told: it is live when its process
 *   exists. Taking it for left over would start a second daemon next to a running one.
 * - A daemon that is inside the guard at this moment is taking the lock: it counts as a daemon
 *   that runs.
 * - A lock the system will not let this process read, or something under the lock's name that
 *   is no file of a lock's size (a directory, a pipe, a device, a file far larger), was left by
 *   no daemon and says nothing about one: the lock cannot be taken.
 * - A host whose process id is no process id cannot take the lock: a lock that names no process
 *   is one every other daemon takes for left over, so it would keep nobody out.
 *
 * @param bootId The boot the machine is in, or undefined when that cannot be told.
 * @throws when the lock cannot be taken for a reason that is not another daemon.
 */
function takeLock(stateDir: string, host: DaemonHost, bootId: string | undefined): Lock {
  if (!Number.isSafeInteger(host.pid) || host.pid < 1) {
    throw new TypeError('the host names no process id');
  }
  const file = join(stateDir, LOCK_FILE);
  const guard = `${file}.guard`;
  const text = `${JSON.stringify({
    pid: host.pid,
    bootId: bootId ?? null,
    startedAt: new Date().toISOString(),
  })}\n`;

  /**
   * What is under a name: its text, undefined when nothing is there, and the empty text for a
   * link that leads nowhere, which is there although reading it finds nothing.
   * @throws when the system will not let it be read, and when it is no file of a lock's size:
   *   that says nothing about the lock.
   */
  const read = (path: string): string | undefined => {
    for (let round = 0; round < LOCK_ROUNDS; round += 1) {
      let descriptor: number;
      try {
        // Opened without waiting: a pipe under the name would keep a plain read waiting for ever.
        descriptor = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
      } catch (error) {
        if (codeOf(error) !== 'ENOENT') throw error;
        const entry = lstatSync(path, { throwIfNoEntry: false });
        if (entry === undefined) return undefined;
        if (entry.isSymbolicLink()) return '';
        // A file has appeared since the read found none: another daemon's lock. Read it.
        continue;
      }
      try {
        const entry = fstatSync(descriptor);
        if (entry.isDirectory()) throw refusal('EISDIR');
        // A pipe or a device has no end to read up to.
        if (!entry.isFile()) throw refusal('ENOTSUP');
        if (entry.size > LOCK_BYTES) throw refusal('EFBIG');
        return readFileSync(descriptor, 'utf8');
      } finally {
        closeSync(descriptor);
      }
    }
    return undefined;
  };

  /** The process a lock names when the lock is live. A left-over lock names none. */
  const liveOwner = (content: string): number | undefined => {
    let lock: unknown;
    try {
      lock = JSON.parse(content);
    } catch {
      return undefined;
    }
    if (typeof lock !== 'object' || lock === null) return undefined;
    const { pid, bootId: boot } = lock as { pid?: unknown; bootId?: unknown };
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 1 || pid === host.pid) {
      return undefined;
    }
    // Two boots that are both known and differ: the process the lock names ended with its boot.
    if (typeof boot === 'string' && boot !== '' && bootId !== undefined && boot !== bootId) return undefined;
    return host.isAlive(pid) ? pid : undefined;
  };

  const release = (): void => {
    try {
      // Only the text this daemon wrote is its own; another daemon's lock under the name stays.
      if (read(file) === text) rmSync(file, { force: true });
    } catch {
      // Gone, or not to be read: not this daemon's to remove.
    }
  };

  /** Create the lock under its name. False when the name is taken. */
  const create = (): boolean => {
    const fresh = `${file}.${host.pid}.new`;
    // Whatever is there was left by an earlier process of the same id.
    rmSync(fresh, { force: true });
    writeFileSync(fresh, text, { flag: 'wx', mode: 0o600 });
    try {
      linkSync(fresh, file);
      return true;
    } catch (error) {
      if (codeOf(error) === 'EEXIST') return false;
      throw error;
    } finally {
      try {
        rmSync(fresh, { force: true });
      } catch {
        // The lock is decided either way; a file that stays is removed by the next start.
      }
    }
  };

  /**
   * Take the guard, do `step` inside it and give the guard back.
   * @returns What `step` returned; or, when another daemon holds the guard right now, that
   *   daemon as the one that runs.
   */
  const insideGuard = (step: () => Lock | undefined): Lock | undefined => {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const own = `${guard}.${host.pid}`;
    const entry = `${host.pid}.${randomBytes(8).toString('hex')}`;
    // Whatever is there was left by an earlier process of the same id.
    rmSync(own, { recursive: true, force: true });
    mkdirSync(own, { mode: 0o700 });
    try {
      writeFileSync(join(own, entry), text, { mode: 0o600 });
      for (let round = 0; round < LOCK_ROUNDS; round += 1) {
        try {
          renameSync(own, guard);
        } catch (error) {
          if (codeOf(error) !== 'ENOTEMPTY' && codeOf(error) !== 'EEXIST') throw error;
          let names: string[] = [];
          try {
            names = readdirSync(guard);
          } catch (gone) {
            if (codeOf(gone) !== 'ENOENT') throw gone;
          }
          for (const name of names) {
            const pid = liveOwner(read(join(guard, name)) ?? '');
            if (pid !== undefined) return { held: false, pid };
            // Left by a daemon that died inside the guard.
            rmSync(join(guard, name), { force: true });
          }
          continue;
        }
        try {
          return step();
        } finally {
          rmSync(join(guard, entry), { force: true });
          try {
            rmdirSync(guard);
          } catch {
            // Another daemon has moved in already.
          }
        }
      }
      throw new Error('the guard of the lock never came free');
    } finally {
      rmSync(own, { recursive: true, force: true });
    }
  };

  for (let round = 0; round < LOCK_ROUNDS; round += 1) {
    // A live lock is left exactly as it was found: nothing is written, not even the guard.
    const found = read(file);
    const owner = found === undefined ? undefined : liveOwner(found);
    if (owner !== undefined) return { held: false, pid: owner };

    const lock = insideGuard(() => {
      const content = read(file);
      if (content !== undefined) {
        const pid = liveOwner(content);
        if (pid !== undefined) return { held: false, pid };
        rmSync(file, { force: true });
      }
      return create() ? { held: true, release } : undefined;
    });
    if (lock !== undefined) return lock;
    // The creation was refused: something took the name while this daemon was inside the guard.
    // Read what is there now and judge again.
  }
  throw new Error('the lock kept changing hands');
}

/** The boot the machine is in, or undefined when the host cannot tell or tells no short text. */
async function bootOf(host: DaemonHost): Promise<string | undefined> {
  try {
    const id: unknown = await host.bootId();
    return typeof id === 'string' && id !== '' && id.length <= BOOT_ID_LENGTH ? id : undefined;
  } catch {
    return undefined;
  }
}

// ----------------------------------------------------------------------------- running

/** Start the bridge: with the caller's function, or with `startApp`, which is only loaded now. */
async function begin(options: DaemonOptions): Promise<App> {
  let start = options.start;
  if (start === undefined) {
    try {
      start = (await import('./app.ts')).startApp;
    } catch (error) {
      // The message of a failed import names files of the installation; the reason is enough.
      throw new Error(`the bridge could not be loaded (${reasonOf(error)})`);
    }
  }
  return start(options.app);
}

/**
 * Run the bridge until it is told to stop. See the header.
 * @returns The exit code: one of `EXIT`.
 */
export async function runDaemon(options: DaemonOptions): Promise<number> {
  const { host } = options;
  const say = (line: string): void => {
    try {
      host.print(line);
    } catch {
      // There is nowhere else to say it.
    }
  };

  let lock: Extract<Lock, { held: true }>;
  try {
    const bootId = await bootOf(host);
    const taken = takeLock(bridgePaths(options.app.home).stateDir, host, bootId);
    if (!taken.held) {
      say(`another daemon is running (pid ${taken.pid})`);
      return EXIT.alreadyRunning;
    }
    lock = taken;
  } catch (error) {
    say(`the daemon could not take its lock (${reasonOf(error)})`);
    return EXIT.failed;
  }

  // Nothing waits between taking the lock and watching for signals, so none arrives in between.
  return new Promise<number>((resolve) => {
    /** No app yet; an app that runs; an app that is being stopped; over. */
    let phase: 'starting' | 'running' | 'stopping' | 'over' = 'starting';
    let app: App | undefined;
    /** Whether anything went wrong. The exit code is decided from this alone, in `end`. */
    let failed = false;
    /** A signal or an error asked for a stop while there was no app to stop. */
    let stopWanted = false;
    let uncaught = 0;
    let cancelDeadline: () => void = () => {};

    /** The one way out. Nothing in it can keep the daemon from giving its lock back and resolving. */
    const end = (): void => {
      if (phase === 'over') return;
      phase = 'over';
      try {
        cancelDeadline();
      } catch {
        // A deadline the host cannot call off, or gave nothing to call it off with, finds the
        // daemon over when it passes.
      }
      lock.release();
      resolve(failed ? EXIT.failed : EXIT.ok);
    };

    /** End at once over something that went wrong, unless it is over already. */
    const giveUp = (line: string): void => {
      if (phase === 'over') return;
      failed = true;
      say(line);
      end();
    };

    /** Stop the bridge, once. Whoever asks has already settled whether that is a failure. */
    const stop = (): void => {
      if (phase !== 'running' || app === undefined) return;
      phase = 'stopping';
      const bridge = app;
      // The deadline is set before the bridge is asked to stop, so that whatever the request sets
      // off, also an end of the daemon from inside it, finds the deadline there to call off.
      try {
        cancelDeadline = host.after(STOP_DEADLINE_MS, () => {
          giveUp(`the bridge did not stop within ${STOP_DEADLINE_MS / 1000} seconds`);
        });
      } catch {
        // A host that cannot set the deadline leaves the stop without its backstop. The bridge is
        // stopped all the same, and whoever asked for the stop is not handed the host's failure.
      }
      new Promise<unknown>((resolveStop) => {
        resolveStop(bridge.stop());
      }).then(end, (error: unknown) => {
        giveUp(`the bridge did not stop in order (${errorName(error)})`);
      });
    };

    const onSignal = (): void => {
      if (phase === 'starting') stopWanted = true;
      else stop();
    };

    const onUncaught = (error: unknown): void => {
      uncaught += 1;
      if (app === undefined) {
        say(`an error was not caught (${errorName(error)})`);
      } else {
        try {
          app.report('an error was not caught', error);
        } catch {
          // The bridge's log is the only place the error may go.
        }
      }
      if (phase === 'over') return;
      failed = true;
      if (phase === 'starting') stopWanted = true;
      else if (phase === 'running') stop();
      else if (uncaught > 1) giveUp('a second error was not caught while the bridge was stopping');
    };

    const started = (bridge: App): void => {
      app = bridge;
      phase = 'running';
      // `ready` gets a handler whatever comes next: its rejection is never an error nothing caught.
      Promise.resolve(bridge.ready).then(undefined, () => {
        // A stop that is under way was asked for by something else, and that decides the result.
        if (phase !== 'running') return;
        failed = true;
        say('the bridge could not start; its log has the reason');
        stop();
      });
      if (stopWanted) stop();
    };

    const notStarted = (error: unknown): void => {
      failed = true;
      for (const line of messageLines(error)) say(line);
      end();
    };

    try {
      host.onUncaught(onUncaught);
      host.onSignal(SIGNALS, onSignal);
      begin(options)
        .then(started, notStarted)
        .catch((error: unknown) => {
          giveUp(`the daemon failed (${errorName(error)})`);
        });
    } catch (error) {
      giveUp(`the daemon could not watch for signals and errors (${errorName(error)})`);
    }
  });
}
