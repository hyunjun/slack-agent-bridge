import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import fs, {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it, mock } from 'node:test';
import { pathToFileURL } from 'node:url';

import type { SlackIdentity } from '../../src/adapters/slack.ts';
import type { App, AppOptions } from '../../src/app.ts';
import { bridgePaths } from '../../src/config.ts';
import {
  type DaemonHost,
  EXIT,
  errorName,
  LOCK_FILE,
  runDaemon,
  STOP_DEADLINE_MS,
} from '../../src/daemon.ts';
import { ManualClock, settle } from '../fakes/clock.ts';

/** The boot the fake machine is in. */
const BOOT = 'boot-now';
/** The process of the daemon under test. */
const SELF = 4242;
/** A process that exists: another daemon. */
const OTHER = 5151;
/** A process that is gone. */
const GONE = 6161;
/** Planted in the message of every error a test makes up; no printed line may hold it. */
const MARKER = 'marker-7f3a-never-print';
const WHEN = '2026-01-01T00:00:00.000Z';
const IDENTITY: SlackIdentity = { botUserId: 'U0000000001', teamId: 'T0000000001', appId: 'A0000000001' };

const homes: string[] = [];
const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const home of homes.splice(0)) {
    try {
      chmodSync(bridgePaths(home).stateDir, 0o700);
    } catch {
      // The test made no state directory.
    }
    rmSync(home, { recursive: true, force: true });
  }
});

function newHome(): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-daemon-')));
  homes.push(home);
  return home;
}

function appOptions(home: string): AppOptions {
  return {
    home,
    base: { path: '/usr/bin:/bin', home, tmpdir: join(home, 'tmp') },
    version: '0.0.0+test',
    totalMemoryBytes: 8 * 2 ** 30,
  };
}

type HostFields = {
  pid?: number;
  /** The processes that exist. */
  alive?: readonly number[];
  /** The boot the machine is in; null when it cannot be told. */
  boot?: string | null;
  /** Runs when the daemon asks whether a process exists, before the answer. */
  onAsk?: (pid: number) => void;
  /** Runs whenever the daemon reads its own process id. */
  onPid?: () => void;
  home?: string;
};

type FakeHost = {
  host: DaemonHost;
  /** The processes that exist; a test may let one end. */
  alive: Set<number>;
  clock: ManualClock;
  /** Every line the daemon printed. */
  lines: string[];
  /** The signals the daemon watches; empty until it does. */
  watched(): readonly NodeJS.Signals[];
  /** Whether the daemon watches for errors nothing caught. */
  watchesErrors(): boolean;
  signal(name?: NodeJS.Signals): void;
  uncaught(error: unknown): void;
};

function fakeHost(fields: HostFields = {}): FakeHost {
  const clock = new ManualClock();
  const lines: string[] = [];
  const alive = new Set(fields.alive ?? []);
  const boot = fields.boot === undefined ? BOOT : fields.boot;
  let watched: readonly NodeJS.Signals[] = [];
  let onSignal: ((signal: NodeJS.Signals) => void) | undefined;
  let onUncaught: ((error: unknown) => void) | undefined;
  const host: DaemonHost = {
    pid: fields.pid ?? SELF,
    onSignal(signals, handler) {
      watched = [...signals];
      onSignal = handler;
    },
    onUncaught(handler) {
      onUncaught = handler;
    },
    isAlive(pid) {
      fields.onAsk?.(pid);
      return alive.has(pid);
    },
    async bootId() {
      if (boot === null) throw new Error(`the boot cannot be told ${MARKER}`);
      return boot;
    },
    after: (ms, fn) => clock.after(ms, fn),
    print(line) {
      lines.push(line);
    },
  };
  if (fields.onPid !== undefined) {
    const { onPid } = fields;
    const pid = host.pid;
    Object.defineProperty(host, 'pid', {
      get() {
        onPid();
        return pid;
      },
    });
  }
  return {
    host,
    alive,
    clock,
    lines,
    watched: () => watched,
    watchesErrors: () => onUncaught !== undefined,
    signal(name = 'SIGTERM') {
      assert.ok(onSignal, 'the daemon watches for signals');
      onSignal(name);
    },
    uncaught(error) {
      assert.ok(onUncaught, 'the daemon watches for errors nothing caught');
      onUncaught(error);
    },
  };
}

type StubApp = {
  app: App;
  ready: PromiseWithResolvers<SlackIdentity>;
  stopped: PromiseWithResolvers<number>;
  /** How often the daemon asked the bridge to stop. */
  stops(): number;
  /** What the daemon handed to the bridge's log. */
  reports: { what: string; error: unknown }[];
};

function stubApp(): StubApp {
  const ready = Promise.withResolvers<SlackIdentity>();
  const stopped = Promise.withResolvers<number>();
  const reports: { what: string; error: unknown }[] = [];
  let stops = 0;
  return {
    app: {
      ready: ready.promise,
      stop() {
        stops += 1;
        return stopped.promise;
      },
      report(what, error) {
        reports.push({ what, error });
      },
    },
    ready,
    stopped,
    stops: () => stops,
    reports,
  };
}

type Run = FakeHost & {
  home: string;
  stateDir: string;
  lockFile: string;
  bridge: StubApp;
  /** Settles what `start` returned. */
  starting: PromiseWithResolvers<App>;
  /** What the daemon started the bridge with, once per call. */
  starts: AppOptions[];
  result: Promise<number>;
  /** The exit code, once the daemon has resolved. */
  code(): number | undefined;
};

/** Start a daemon on a fake host with a bridge the test controls. */
function launch(fields: HostFields = {}): Run {
  const home = fields.home ?? newHome();
  const fake = fakeHost(fields);
  const bridge = stubApp();
  const starting = Promise.withResolvers<App>();
  const starts: AppOptions[] = [];
  let code: number | undefined;
  const result = runDaemon({
    app: appOptions(home),
    host: fake.host,
    start(options) {
      starts.push(options);
      return starting.promise;
    },
  });
  result.then((value) => {
    code = value;
  });
  const stateDir = bridgePaths(home).stateDir;
  return {
    ...fake,
    home,
    stateDir,
    lockFile: join(stateDir, LOCK_FILE),
    bridge,
    starting,
    starts,
    result,
    code: () => code,
  };
}

/** A daemon whose bridge has started and is ready. */
async function running(fields: HostFields = {}): Promise<Run> {
  const run = launch(fields);
  await settle();
  run.starting.resolve(run.bridge.app);
  run.bridge.ready.resolve(IDENTITY);
  await settle();
  return run;
}

/**
 * The exit code of a daemon once everything that was set in motion has run, or undefined when
 * it still runs. A daemon that wrongly keeps running fails its test at once instead of hanging.
 */
async function ended(run: Pick<Run, 'code'>): Promise<number | undefined> {
  await settle();
  return run.code();
}

/** Put a lock into the state directory of a home, as text or as the JSON of a value. */
function writeLock(home: string, lock: unknown): string {
  const stateDir = bridgePaths(home).stateDir;
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = join(stateDir, LOCK_FILE);
  writeFileSync(file, typeof lock === 'string' ? lock : `${JSON.stringify(lock)}\n`, { mode: 0o600 });
  return file;
}

function lockOf(file: string): { pid?: unknown; bootId?: unknown; startedAt?: unknown } {
  return JSON.parse(readFileSync(file, 'utf8')) as { pid?: unknown; bootId?: unknown; startedAt?: unknown };
}

/** Every entry below a directory with what touching it would change. */
function snapshot(root: string): Record<string, string> {
  const seen: Record<string, string> = {};
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      const kind = stat.isDirectory() ? 'directory' : stat.isSymbolicLink() ? 'link' : 'file';
      let content = '';
      try {
        if (stat.isFile()) content = readFileSync(path, 'utf8');
      } catch {
        content = '(not to be read)';
      }
      seen[`${prefix}${name}`] = [kind, stat.mode & 0o7777, stat.mtimeMs, content].join(' ');
      if (stat.isDirectory()) walk(path, `${prefix}${name}/`);
    }
  };
  walk(root, '');
  return seen;
}

function assertNothingPrintedHoldsTheMarker(lines: readonly string[]): void {
  for (const line of lines) {
    assert.equal(line.includes(MARKER), false, `a printed line holds the message of an error: ${line}`);
    assert.equal(/[\n\r]/.test(line), false, `a printed line is more than one line: ${JSON.stringify(line)}`);
  }
}

describe('the lock of the daemon', { timeout: 30_000 }, () => {
  it('is a file in the state directory that only the owner can read, with the process, the boot and the start time', async () => {
    const before = Date.now();
    const run = launch();
    await settle();

    assert.equal(run.starts.length, 1, 'the bridge is started once the lock is held');
    assert.equal(run.lockFile, join(run.home, '.local/state/slack-agent-bridge/daemon.lock'));
    assert.equal(statSync(run.lockFile).mode & 0o777, 0o600);
    assert.equal(statSync(run.lockFile).nlink, 1);
    assert.equal(statSync(run.stateDir).mode & 0o777, 0o700);
    const lock = lockOf(run.lockFile);
    assert.deepEqual(Object.keys(lock), ['pid', 'bootId', 'startedAt']);
    assert.equal(lock.pid, SELF);
    assert.equal(lock.bootId, BOOT);
    const startedAt = Date.parse(String(lock.startedAt));
    assert.ok(startedAt >= before && startedAt <= Date.now(), 'the start time is the time of the start');
    assert.equal(new Date(startedAt).toISOString(), lock.startedAt);
    assert.deepEqual(readdirSync(run.stateDir), [LOCK_FILE], 'nothing else is left beside the lock');
    assert.deepEqual(run.lines, []);
  });

  it('starts the bridge with the options it was given', async () => {
    const run = launch();
    await settle();
    assert.deepEqual(run.starts, [appOptions(run.home)]);
  });

  it('finds a live lock: says so with the process id, touches nothing else and ends as already running', async () => {
    const home = newHome();
    const file = writeLock(home, { pid: OTHER, bootId: BOOT, startedAt: WHEN });
    const before = snapshot(home);
    const run = launch({ home, alive: [OTHER] });

    assert.equal(await ended(run), EXIT.alreadyRunning);
    assert.deepEqual(run.lines, [`another daemon is running (pid ${OTHER})`]);
    assert.equal(run.starts.length, 0, 'the bridge is not started');
    assert.deepEqual(snapshot(home), before, 'nothing below the home directory was touched');
    assert.deepEqual(lockOf(file), { pid: OTHER, bootId: BOOT, startedAt: WHEN });
    assert.deepEqual(run.watched(), [], 'no signal is taken from a process that has nothing to stop');
    assert.equal(run.clock.pending(), 0);
  });

  describe('leaves a live lock to the daemon that holds it', () => {
    // The process the lock names exists in every case; `null` for the boot of the machine means it cannot be told.
    const live: readonly (readonly [string, unknown, string | null])[] = [
      [
        'a lock that names this boot and a process that exists',
        { pid: OTHER, bootId: BOOT, startedAt: WHEN },
        BOOT,
      ],
      [
        'a lock that holds more than a lock has',
        { pid: OTHER, bootId: BOOT, startedAt: WHEN, more: [1] },
        BOOT,
      ],
      ['a lock that names no boot: its process decides', { pid: OTHER, bootId: null, startedAt: WHEN }, BOOT],
      ['a lock that says nothing about its boot: its process decides', { pid: OTHER, startedAt: WHEN }, BOOT],
      ['a lock whose boot is no text: its process decides', { pid: OTHER, bootId: 7, startedAt: WHEN }, BOOT],
      ['a lock whose boot is empty: its process decides', { pid: OTHER, bootId: '', startedAt: WHEN }, BOOT],
      [
        'a lock that names another boot, while the boot of the machine cannot be told',
        { pid: OTHER, bootId: 'boot-before', startedAt: WHEN },
        null,
      ],
      [
        'a lock that names no boot, while the boot of the machine cannot be told',
        { pid: OTHER, bootId: null },
        null,
      ],
    ];
    for (const [name, lock, boot] of live) {
      it(name, async () => {
        const home = newHome();
        writeLock(home, lock);
        const before = snapshot(home);
        const run = launch({ home, alive: [OTHER, SELF], boot });

        assert.equal(await ended(run), EXIT.alreadyRunning);
        assert.deepEqual(run.lines, [`another daemon is running (pid ${OTHER})`]);
        assert.equal(run.starts.length, 0);
        assert.deepEqual(snapshot(home), before);
      });
    }
  });

  describe('takes a lock that a daemon left behind', () => {
    // The processes OTHER and SELF exist, so that only what a case names makes its lock a left-over one.
    const leftOver: readonly (readonly [string, unknown, string | null])[] = [
      ['an empty file', '', BOOT],
      ['text that is no JSON', 'pid=5151', BOOT],
      ['the first half of a lock', '{"pid":5151,"boo', BOOT],
      ['JSON that is no object', '[5151]', BOOT],
      ['the JSON null', 'null', BOOT],
      ['a lock without a process id', { bootId: BOOT, startedAt: WHEN }, BOOT],
      ['a process id that is text', { pid: String(OTHER), bootId: BOOT, startedAt: WHEN }, BOOT],
      ['a process id that is no whole number', { pid: OTHER + 0.5, bootId: BOOT, startedAt: WHEN }, BOOT],
      ['the process id zero', { pid: 0, bootId: BOOT, startedAt: WHEN }, BOOT],
      ['a negative process id', { pid: -OTHER, bootId: BOOT, startedAt: WHEN }, BOOT],
      [
        'a lock of an earlier boot, although a process has its id now',
        { pid: OTHER, bootId: 'boot-before', startedAt: WHEN },
        BOOT,
      ],
      ['a lock of this boot whose process is gone', { pid: GONE, bootId: BOOT, startedAt: WHEN }, BOOT],
      ['a lock without a boot whose process is gone', { pid: GONE, bootId: null, startedAt: WHEN }, BOOT],
      ['a lock that names this very process', { pid: SELF, bootId: BOOT, startedAt: WHEN }, BOOT],
      [
        'a lock whose process is gone, while the boot of the machine cannot be told',
        { pid: GONE, bootId: 'boot-before', startedAt: WHEN },
        null,
      ],
      [
        'a lock that names this very process, while the boot of the machine cannot be told',
        { pid: SELF, bootId: null, startedAt: WHEN },
        null,
      ],
      ['an unreadable lock, while the boot of the machine cannot be told', '{', null],
    ];
    for (const [name, lock, boot] of leftOver) {
      it(name, async () => {
        const home = newHome();
        writeLock(home, lock);
        const run = launch({ home, alive: [OTHER, SELF], boot });
        await settle();

        assert.equal(run.code(), undefined, 'the daemon runs');
        assert.equal(run.starts.length, 1);
        assert.deepEqual(run.lines, []);
        assert.deepEqual(Object.keys(lockOf(run.lockFile)), ['pid', 'bootId', 'startedAt']);
        assert.equal(lockOf(run.lockFile).pid, SELF);
        assert.equal(lockOf(run.lockFile).bootId, boot, 'a boot that cannot be told is written as null');
        assert.equal(statSync(run.lockFile).mode & 0o777, 0o600);
        assert.deepEqual(readdirSync(run.stateDir), [LOCK_FILE], 'replacing a lock leaves nothing beside it');
        assertNothingPrintedHoldsTheMarker(run.lines);
      });
    }

    it('a link that leads nowhere', async () => {
      const home = newHome();
      mkdirSync(bridgePaths(home).stateDir, { recursive: true });
      symlinkSync(join(home, 'nowhere'), join(bridgePaths(home).stateDir, LOCK_FILE));
      const run = launch({ home });
      await settle();

      assert.equal(run.starts.length, 1);
      assert.equal(lstatSync(run.lockFile).isFile(), true, 'the link was replaced by a lock');
      assert.equal(lockOf(run.lockFile).pid, SELF);
      assert.equal(existsSync(join(home, 'nowhere')), false, 'nothing was written through the link');
    });

    it('a link to a file that is no lock, and leaves that file alone', async () => {
      const home = newHome();
      mkdirSync(bridgePaths(home).stateDir, { recursive: true });
      writeFileSync(join(home, 'elsewhere'), 'not a lock');
      symlinkSync(join(home, 'elsewhere'), join(bridgePaths(home).stateDir, LOCK_FILE));
      const run = launch({ home });
      await settle();

      assert.equal(run.starts.length, 1);
      assert.equal(lstatSync(run.lockFile).isFile(), true);
      assert.equal(readFileSync(join(home, 'elsewhere'), 'utf8'), 'not a lock');
    });
  });

  describe('names no boot when the host tells none that a lock can hold, as when the boot cannot be told', () => {
    const told: readonly (readonly [string, unknown])[] = [
      ['a text far longer than the name of a boot', 'b'.repeat(5000)],
      ['an empty text', ''],
      ['a number', 7],
      ['nothing', undefined],
    ];
    for (const [name, boot] of told) {
      it(name, async () => {
        const home = newHome();
        const fake = fakeHost();
        fake.host.bootId = async () => boot as string;
        const bridge = stubApp();
        let code: number | undefined;
        runDaemon({ app: appOptions(home), host: fake.host, start: async () => bridge.app }).then((value) => {
          code = value;
        });
        await settle();

        const lockFile = join(bridgePaths(home).stateDir, LOCK_FILE);
        assert.deepEqual(lockOf(lockFile), {
          pid: SELF,
          bootId: null,
          startedAt: lockOf(lockFile).startedAt,
        });
        assert.ok(statSync(lockFile).size < 200, 'the lock stays as short as a lock is');

        fake.signal();
        bridge.stopped.resolve(0);
        await settle();
        assert.equal(code, EXIT.ok);
        assert.equal(existsSync(lockFile), false, 'the daemon can still read its own lock, and removes it');
      });
    }
  });

  describe('is removed when the daemon ends, whatever the exit code', () => {
    const endings: readonly (readonly [string, number, (run: Run) => Promise<void>])[] = [
      [
        'after a signal',
        EXIT.ok,
        async (run) => {
          run.starting.resolve(run.bridge.app);
          await settle();
          run.signal();
          run.bridge.stopped.resolve(0);
        },
      ],
      [
        'when the bridge cannot be started',
        EXIT.failed,
        async (run) => {
          run.starting.reject(new Error('config.json cannot be used'));
        },
      ],
      [
        'when the bridge does not become ready',
        EXIT.failed,
        async (run) => {
          run.starting.resolve(run.bridge.app);
          run.bridge.ready.reject(new Error(MARKER));
          await settle();
          run.bridge.stopped.resolve(0);
        },
      ],
      [
        'after an error nothing caught',
        EXIT.failed,
        async (run) => {
          run.starting.resolve(run.bridge.app);
          await settle();
          run.uncaught(new Error(MARKER));
          run.bridge.stopped.resolve(0);
        },
      ],
      [
        'when the stop is given up',
        EXIT.failed,
        async (run) => {
          run.starting.resolve(run.bridge.app);
          await settle();
          run.signal();
          run.clock.advance(STOP_DEADLINE_MS);
        },
      ],
    ];
    for (const [name, code, end] of endings) {
      it(name, async () => {
        const run = launch();
        await settle();
        assert.equal(existsSync(run.lockFile), true, 'the lock is held while the daemon runs');
        await end(run);
        assert.equal(await ended(run), code);
        assert.equal(existsSync(run.lockFile), false);
        assert.deepEqual(readdirSync(run.stateDir), []);
      });
    }
  });

  it('leaves a lock under its name that is no longer its own', async () => {
    const run = await running({ alive: [OTHER] });
    writeLock(run.home, { pid: OTHER, bootId: BOOT, startedAt: WHEN });
    run.signal();
    run.bridge.stopped.resolve(0);

    assert.equal(await ended(run), EXIT.ok);
    assert.deepEqual(lockOf(run.lockFile), { pid: OTHER, bootId: BOOT, startedAt: WHEN });
  });

  it('ends in order when its lock is gone already', async () => {
    const run = await running();
    rmSync(run.lockFile);
    run.signal();
    run.bridge.stopped.resolve(0);

    assert.equal(await ended(run), EXIT.ok);
    assert.deepEqual(run.lines, []);
  });

  describe('cannot be taken for another reason: one line says so and the daemon fails', () => {
    const impossible: readonly (readonly [string, (home: string) => void, RegExp])[] = [
      [
        'a file is where a directory above the state directory should be',
        (home) => writeFileSync(join(home, '.local'), ''),
        /^the daemon could not take its lock \(ENOTDIR\)$/,
      ],
      [
        'the state directory cannot be written',
        (home) => {
          mkdirSync(bridgePaths(home).stateDir, { recursive: true });
          chmodSync(bridgePaths(home).stateDir, 0o500);
        },
        /^the daemon could not take its lock \(EACCES\)$/,
      ],
      [
        'the system will not let the lock be read, which says nothing about the daemon that holds it',
        (home) => chmodSync(writeLock(home, { pid: OTHER, bootId: BOOT, startedAt: WHEN }), 0o000),
        /^the daemon could not take its lock \(EACCES\)$/,
      ],
      [
        'a file is under the name of the guard',
        (home) => {
          mkdirSync(bridgePaths(home).stateDir, { recursive: true });
          writeFileSync(join(bridgePaths(home).stateDir, `${LOCK_FILE}.guard`), 'not a guard');
        },
        /^the daemon could not take its lock \(ENOTDIR\)$/,
      ],
      [
        'a directory is under the name of the lock',
        (home) => mkdirSync(join(bridgePaths(home).stateDir, LOCK_FILE), { recursive: true }),
        /^the daemon could not take its lock \(EISDIR\)$/,
      ],
      [
        'a file far larger than a lock is under its name, whatever it says',
        (home) => writeLock(home, { pid: GONE, bootId: BOOT, startedAt: WHEN, more: 'x'.repeat(8192) }),
        /^the daemon could not take its lock \(EFBIG\)$/,
      ],
    ];
    for (const [name, arrange, line] of impossible) {
      it(name, { skip: process.getuid?.() === 0 ? 'the superuser may write anywhere' : false }, async () => {
        const home = newHome();
        arrange(home);
        const before = snapshot(home);
        const run = launch({ home });

        assert.equal(await ended(run), EXIT.failed);
        assert.equal(run.lines.length, 1);
        assert.match(run.lines[0] ?? '', line);
        assert.equal((run.lines[0] ?? '').includes(home), false, 'the line names no path');
        assert.equal(run.starts.length, 0);
        assert.deepEqual(Object.keys(snapshot(home)), Object.keys(before), 'nothing was left behind');
      });
    }

    it('a home directory that is no absolute path', async () => {
      const fake = fakeHost();
      const code = await runDaemon({
        app: { ...appOptions('relative/home'), home: 'relative/home' },
        host: fake.host,
        start: async () => assert.fail('the bridge is not started without the lock'),
      });
      assert.equal(code, EXIT.failed);
      assert.deepEqual(fake.lines, ['the daemon could not take its lock (Error)']);
    });

    describe('a host whose process id is no process id, whose lock every other daemon would take for left over', () => {
      const ids: readonly (readonly [string, unknown])[] = [
        ['zero', 0],
        ['a negative number', -SELF],
        ['a fraction', SELF + 0.5],
        ['no number at all', Number.NaN],
        ['infinity', Number.POSITIVE_INFINITY],
        ['a number too large to be exact', 2 ** 53],
        ['a text', String(SELF)],
        ['nothing', undefined],
      ];
      for (const [name, pid] of ids) {
        it(name, async () => {
          const run = launch();
          run.host.pid = pid as number;

          assert.equal(await ended(run), EXIT.failed);
          assert.deepEqual(run.lines, ['the daemon could not take its lock (TypeError)']);
          assert.equal(run.starts.length, 0, 'the bridge is not started without the lock');
          assert.deepEqual(readdirSync(run.home), [], 'nothing was written');
          assert.deepEqual(run.watched(), []);
        });
      }
    });
  });
});

describe('two daemons on one state directory', { timeout: 30_000 }, () => {
  /** The guard as daemons make it: a directory one daemon at a time is inside of while it takes or replaces the lock. */
  const guardOf = (stateDir: string): string => join(stateDir, `${LOCK_FILE}.guard`);

  const endInOrder = async (run: Run): Promise<void> => {
    run.starting.resolve(run.bridge.app);
    await settle();
    run.signal();
    run.bridge.stopped.resolve(0);
    assert.equal(await ended(run), EXIT.ok);
  };

  for (const [name, lock] of [
    ['with no lock there', undefined],
    ['with a left-over lock there', { pid: GONE, bootId: BOOT, startedAt: WHEN }],
    ['with an unreadable lock there', ''],
  ] as const) {
    it(`that start at the same moment ${name}: exactly one runs`, async () => {
      const home = newHome();
      if (lock !== undefined) writeLock(home, lock);
      const first = launch({ home, pid: 101, alive: [101, 102] });
      const second = launch({ home, pid: 102, alive: [101, 102] });
      await settle();

      assert.equal(first.starts.length + second.starts.length, 1, 'one bridge was started');
      const [winner, loser] = first.starts.length === 1 ? [first, second] : [second, first];
      assert.equal(await ended(loser), EXIT.alreadyRunning);
      assert.deepEqual(loser.lines, [`another daemon is running (pid ${winner.host.pid})`]);
      assert.equal(lockOf(winner.lockFile).pid, winner.host.pid);
      assert.deepEqual(readdirSync(winner.stateDir), [LOCK_FILE]);

      await endInOrder(winner);
      assert.equal(existsSync(winner.lockFile), false, 'the lock goes with the daemon that held it');
    });
  }

  it('one after the other: the second runs once the first has ended', async () => {
    const home = newHome();
    const first = launch({ home, pid: 101, alive: [101, 102] });
    await settle();
    await endInOrder(first);
    const second = launch({ home, pid: 102, alive: [101, 102] });
    await settle();
    assert.equal(second.starts.length, 1);
    assert.equal(lockOf(second.lockFile).pid, 102);
  });

  it('never replaces a lock that appeared between its look and its own creation: it reads again and judges again', async () => {
    const home = newHome();
    const stateDir = bridgePaths(home).stateDir;
    let planted = false;
    // Inside the guard the daemon has looked and found no lock. It reads its process id for the
    // name of the file it writes the lock to, and at that moment a lock appears that no daemon
    // of this version would create there: only the refusal of the creation itself is left.
    const run = launch({
      home,
      alive: [OTHER],
      onPid() {
        if (planted || !existsSync(guardOf(stateDir)) || existsSync(join(stateDir, LOCK_FILE))) return;
        planted = true;
        writeLock(home, { pid: OTHER, bootId: BOOT, startedAt: WHEN });
      },
    });

    await settle();
    assert.equal(planted, true, 'the other daemon took the lock inside the window');
    assert.equal(run.code(), EXIT.alreadyRunning);
    assert.deepEqual(run.lines, [`another daemon is running (pid ${OTHER})`]);
    assert.equal(run.starts.length, 0);
    assert.deepEqual(lockOf(run.lockFile), { pid: OTHER, bootId: BOOT, startedAt: WHEN });
    assert.deepEqual(readdirSync(stateDir), [LOCK_FILE], 'the file the lock was written to is gone');
  });

  it('does not remove the lock another daemon took while this one judged the left-over one', async () => {
    const home = newHome();
    writeLock(home, { pid: GONE, bootId: BOOT, startedAt: WHEN });
    let replaced = false;
    // While this daemon finds out that the old lock's process is gone, a faster daemon replaces the lock.
    const run = launch({
      home,
      alive: [OTHER],
      onAsk(pid) {
        if (pid !== GONE || replaced) return;
        replaced = true;
        writeLock(home, { pid: OTHER, bootId: BOOT, startedAt: WHEN });
      },
    });

    await settle();
    assert.equal(replaced, true);
    assert.equal(run.code(), EXIT.alreadyRunning);
    assert.deepEqual(run.lines, [`another daemon is running (pid ${OTHER})`]);
    assert.equal(run.starts.length, 0);
    assert.deepEqual(lockOf(run.lockFile), { pid: OTHER, bootId: BOOT, startedAt: WHEN });
    assert.deepEqual(readdirSync(run.stateDir), [LOCK_FILE]);
  });

  it('reads a lock that appears between two looks at the name, instead of removing it as one that cannot be read', async () => {
    const home = newHome();
    const file = writeLock(home, { pid: GONE, bootId: BOOT, startedAt: WHEN });
    let vanished = false;
    let appeared = false;
    // Inside the guard this daemon finds nothing to read under the name, because a faster daemon
    // has removed the left-over lock. Before it looks at what kind of thing is there, the faster
    // daemon has taken the lock.
    const lstat = fs.lstatSync;
    const watched = mock.method(fs, 'lstatSync', ((path: fs.PathLike, options?: undefined) => {
      if (vanished && !appeared && path === file) {
        appeared = true;
        writeLock(home, { pid: OTHER, bootId: BOOT, startedAt: WHEN });
      }
      return lstat(path, options);
    }) as typeof fs.lstatSync);
    syncBuiltinESMExports();
    try {
      const run = launch({
        home,
        alive: [OTHER],
        onAsk(pid) {
          if (pid !== GONE || vanished) return;
          rmSync(file);
          vanished = true;
        },
      });
      await settle();

      assert.equal(appeared, true, 'the other daemon took the lock inside the window');
      assert.equal(run.code(), EXIT.alreadyRunning);
      assert.deepEqual(run.lines, [`another daemon is running (pid ${OTHER})`]);
      assert.equal(run.starts.length, 0);
      assert.deepEqual(lockOf(file), { pid: OTHER, bootId: BOOT, startedAt: WHEN });
      assert.deepEqual(readdirSync(run.stateDir), [LOCK_FILE]);
    } finally {
      watched.mock.restore();
      syncBuiltinESMExports();
    }
  });

  it('counts a daemon that is replacing the left-over lock right now as a daemon that runs', async () => {
    const home = newHome();
    const file = writeLock(home, { pid: GONE, bootId: BOOT, startedAt: WHEN });
    const guard = guardOf(bridgePaths(home).stateDir);
    mkdirSync(guard);
    writeFileSync(join(guard, `${OTHER}.0123456789abcdef`), JSON.stringify({ pid: OTHER, bootId: BOOT }));
    const before = snapshot(home);
    const run = launch({ home, alive: [OTHER] });
    await settle();

    assert.equal(run.code(), EXIT.alreadyRunning);
    assert.deepEqual(run.lines, [`another daemon is running (pid ${OTHER})`]);
    assert.equal(run.starts.length, 0);
    assert.equal(lockOf(file).pid, GONE, 'the left-over lock is the other daemon’s to remove');
    assert.deepEqual(Object.keys(snapshot(home)), Object.keys(before), 'nothing was added or removed');
  });

  it('creates no lock while another daemon is inside the guard, also when no lock is there', async () => {
    const home = newHome();
    const guard = guardOf(bridgePaths(home).stateDir);
    mkdirSync(guard, { recursive: true });
    writeFileSync(join(guard, `${OTHER}.0123456789abcdef`), JSON.stringify({ pid: OTHER, bootId: BOOT }));
    const before = snapshot(home);
    const run = launch({ home, alive: [OTHER] });
    await settle();

    assert.equal(run.code(), EXIT.alreadyRunning);
    assert.deepEqual(run.lines, [`another daemon is running (pid ${OTHER})`]);
    assert.equal(run.starts.length, 0);
    assert.deepEqual(Object.keys(snapshot(home)), Object.keys(before), 'nothing was added or removed');
  });

  it('takes the lock of a daemon that ends while its lock is being judged', async () => {
    const home = newHome();
    const file = writeLock(home, { pid: GONE, bootId: BOOT, startedAt: WHEN });
    let replaced = false;
    // The left-over lock is replaced by a daemon that runs, and that daemon ends in order at the
    // very moment this one, inside the guard, asks whether its process exists.
    const run = launch({
      home,
      alive: [OTHER],
      onAsk(pid) {
        if (pid === GONE && !replaced) {
          replaced = true;
          writeLock(home, { pid: OTHER, bootId: BOOT, startedAt: WHEN });
        }
        if (pid === OTHER && run.alive.has(OTHER)) {
          run.alive.delete(OTHER);
          rmSync(file);
        }
      },
    });
    await settle();

    assert.equal(run.alive.has(OTHER), false, 'the other daemon ended inside the window');
    assert.equal(run.code(), undefined, 'this daemon runs');
    assert.equal(run.starts.length, 1);
    assert.equal(lockOf(run.lockFile).pid, SELF);
    assert.deepEqual(readdirSync(run.stateDir), [LOCK_FILE]);
  });

  describe('takes over from a daemon that died while it replaced the left-over lock', () => {
    const remains: readonly (readonly [string, (guard: string) => void])[] = [
      [
        'its entry names a process that is gone',
        (guard) =>
          writeFileSync(join(guard, `${GONE}.0123456789abcdef`), JSON.stringify({ pid: GONE, bootId: BOOT })),
      ],
      [
        'its entry is of an earlier boot',
        (guard) =>
          writeFileSync(
            join(guard, `${OTHER}.0123456789abcdef`),
            JSON.stringify({ pid: OTHER, bootId: 'boot-before' }),
          ),
      ],
      ['its entry cannot be read', (guard) => writeFileSync(join(guard, `${OTHER}.0123456789abcdef`), '')],
      [
        'it left two entries',
        (guard) => {
          writeFileSync(join(guard, `${GONE}.0123456789abcdef`), JSON.stringify({ pid: GONE, bootId: BOOT }));
          writeFileSync(join(guard, `${GONE}.fedcba9876543210`), 'x');
        },
      ],
      ['it left the directory empty', () => {}],
    ];
    for (const [name, arrange] of remains) {
      it(name, async () => {
        const home = newHome();
        writeLock(home, { pid: GONE, bootId: BOOT, startedAt: WHEN });
        const guard = guardOf(bridgePaths(home).stateDir);
        mkdirSync(guard);
        arrange(guard);
        const run = launch({ home, alive: [OTHER] });
        await settle();

        assert.equal(run.starts.length, 1);
        assert.equal(lockOf(run.lockFile).pid, SELF);
        assert.deepEqual(readdirSync(run.stateDir), [LOCK_FILE], 'the guard is gone with its entries');
      });
    }
  });

  it('removes what an earlier process of the same id left of its own attempt', async () => {
    const home = newHome();
    writeLock(home, { pid: GONE, bootId: BOOT, startedAt: WHEN });
    const stateDir = bridgePaths(home).stateDir;
    writeFileSync(join(stateDir, `${LOCK_FILE}.${SELF}.new`), 'half a lock');
    mkdirSync(join(stateDir, `${LOCK_FILE}.guard.${SELF}`));
    writeFileSync(join(stateDir, `${LOCK_FILE}.guard.${SELF}`, `${SELF}.0123456789abcdef`), 'x');
    const run = launch({ home });
    await settle();

    assert.equal(run.starts.length, 1);
    assert.equal(lockOf(run.lockFile).pid, SELF);
    assert.deepEqual(readdirSync(stateDir), [LOCK_FILE]);
  });

  it('gives up when the name of the lock is taken again at every try: one line says so, and nothing of its own is left', async () => {
    const home = newHome();
    const stateDir = bridgePaths(home).stateDir;
    let planted = 0;
    // Whenever this daemon, inside the guard, has found the name free and is about to create its
    // lock, a lock that some daemon left behind is there again. The count keeps a daemon that
    // never gave up from trying for ever.
    const run = launch({
      home,
      onPid() {
        if (planted >= 1000 || !existsSync(guardOf(stateDir)) || existsSync(join(stateDir, LOCK_FILE)))
          return;
        planted += 1;
        writeLock(home, { pid: GONE, bootId: BOOT, startedAt: WHEN });
      },
    });

    assert.equal(await ended(run), EXIT.failed);
    assert.deepEqual(run.lines, ['the daemon could not take its lock (Error)']);
    assert.equal(run.starts.length, 0);
    assert.ok(planted > 1 && planted < 1000, `it tried again and then gave up (${planted} tries)`);
    assert.equal(lockOf(run.lockFile).pid, GONE, 'what is under the name is not its own');
    assert.deepEqual(
      readdirSync(stateDir),
      [LOCK_FILE],
      'the guard and the file it wrote its lock to are gone',
    );
  });

  it('gives up when the guard never comes free: one line says so, and nothing of its own is left', async () => {
    const home = newHome();
    const stateDir = bridgePaths(home).stateDir;
    const guard = guardOf(stateDir);
    mkdirSync(guard, { recursive: true });
    const leave = (index: number): void =>
      writeFileSync(
        join(guard, `${GONE}.${String(index).padStart(16, '0')}`),
        JSON.stringify({ pid: GONE, bootId: BOOT }),
      );
    leave(0);
    let left = 1;
    // Whenever this daemon finds that the daemon inside the guard is gone, another one has died
    // there and left its entry. The count keeps a daemon that never gave up from trying for ever.
    const run = launch({
      home,
      onAsk(pid) {
        if (pid !== GONE || left >= 1000) return;
        leave(left);
        left += 1;
      },
    });

    assert.equal(await ended(run), EXIT.failed);
    assert.deepEqual(run.lines, ['the daemon could not take its lock (Error)']);
    assert.equal(run.starts.length, 0);
    assert.ok(left > 2 && left < 1000, `it tried again and then gave up (${left} entries)`);
    assert.deepEqual(
      readdirSync(stateDir),
      [`${LOCK_FILE}.guard`],
      'no lock, and nothing of its own beside the guard',
    );
  });
});

describe('daemons in processes of their own', { timeout: 180_000 }, () => {
  /**
   * A daemon in a process of its own. It prints `ready`, waits until the gate file appears so
   * that all contenders leave together, prints `held` when its bridge is started and `said:`
   * before every line of the daemon, and exits with the code of the daemon. Nothing of this
   * process's environment reaches it.
   */
  const CONTENDER = `
    import { existsSync } from 'node:fs';
    import { runDaemon } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, '../../src/daemon.ts')).href)};

    const [home, gate] = process.argv.slice(2);
    const host = {
      pid: process.pid,
      onSignal(signals, handler) {
        for (const signal of signals) process.on(signal, () => handler(signal));
      },
      onUncaught() {},
      isAlive(pid) {
        try {
          process.kill(pid, 0);
          return true;
        } catch (error) {
          return error.code !== 'ESRCH';
        }
      },
      bootId: async () => 'boot-now',
      after(ms, fn) {
        const timer = setTimeout(fn, ms);
        return () => clearTimeout(timer);
      },
      print(line) {
        process.stdout.write('said: ' + line + '\\n');
      },
    };
    const alive = setInterval(() => {}, 1000);
    process.stdout.write('ready\\n');
    while (!existsSync(gate)) await new Promise((resolve) => setImmediate(resolve));
    const code = await runDaemon({
      app: { home, base: { path: '/usr/bin:/bin', home, tmpdir: home }, version: 'test', totalMemoryBytes: 0 },
      host,
      start: async () => {
        process.stdout.write('held\\n');
        return { ready: Promise.resolve({}), stop: async () => 0, report() {} };
      },
    });
    clearInterval(alive);
    process.exit(code);
  `;

  type Contender = { child: ChildProcess; printed(): string; exit: Promise<number | null> };

  const contender = (script: string, ...args: string[]): Contender => {
    const child = spawn(process.execPath, [script, ...args], {
      env: { PATH: '/usr/bin:/bin' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    let printed = '';
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      printed += chunk;
    });
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      printed += chunk;
    });
    const exit = new Promise<number | null>((resolveExit, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolveExit(code));
    });
    return { child, printed: () => printed, exit };
  };

  /** Resolves when the contender has printed the word, or with false when it ended without. */
  const prints = (one: Contender, word: string): Promise<boolean> =>
    new Promise((resolvePrinted) => {
      const look = (): void => {
        if (one.printed().includes(`${word}\n`)) resolvePrinted(true);
      };
      one.child.stdout?.on('data', look);
      one.exit.then(
        () => resolvePrinted(one.printed().includes(`${word}\n`)),
        () => resolvePrinted(false),
      );
      look();
    });

  it('that all start at the same moment on one state directory: exactly one runs, every time', async () => {
    const scratch = newHome();
    const script = join(scratch, 'contender.mjs');
    writeFileSync(script, CONTENDER);
    const before: readonly unknown[] = [
      undefined,
      { pid: process.pid, bootId: 'boot-before', startedAt: WHEN },
      '',
      { pid: process.pid, bootId: 'boot-before', startedAt: WHEN },
      undefined,
      { pid: process.pid, bootId: 'boot-before', startedAt: WHEN },
    ];
    for (const [round, lock] of before.entries()) {
      const home = newHome();
      const stateDir = bridgePaths(home).stateDir;
      if (lock !== undefined) writeLock(home, lock);
      const gate = join(scratch, `gate-${round}`);
      const all = Array.from({ length: 6 }, () => contender(script, home, gate));
      const ready = await Promise.all(all.map((one) => prints(one, 'ready')));
      assert.deepEqual(
        ready,
        all.map(() => true),
        all.map((one) => one.printed()).join('\n'),
      );

      writeFileSync(gate, '');
      const held = await Promise.all(all.map((one) => prints(one, 'held')));
      const holders = all.filter((_, index) => held[index] === true);
      const others = all.filter((_, index) => held[index] !== true);
      const report = `round ${round}: ${all.map((one) => JSON.stringify(one.printed())).join(' ')}`;
      assert.equal(holders.length, 1, `exactly one daemon holds the lock. ${report}`);
      assert.deepEqual(
        await Promise.all(others.map((one) => one.exit)),
        others.map(() => EXIT.alreadyRunning),
        report,
      );
      const [holder] = holders;
      assert.ok(holder);
      assert.equal(lockOf(join(stateDir, LOCK_FILE)).pid, holder.child.pid);
      assert.deepEqual(readdirSync(stateDir), [LOCK_FILE], 'no contender left anything beside the lock');

      holder.child.kill('SIGTERM');
      assert.equal(await holder.exit, EXIT.ok, report);
      assert.deepEqual(readdirSync(stateDir), []);
    }
  });

  /**
   * The exit code of a contender, or `still running` when it has not ended after `ms`. A daemon
   * that reads something without an end cannot be stopped from inside its own process, which is
   * why these daemons run in processes of their own.
   */
  const endsWithin = (one: Contender, ms: number): Promise<number | null | 'still running'> =>
    new Promise((resolveEnded) => {
      const timer = setTimeout(() => resolveEnded('still running'), ms);
      one.exit.then(
        (code) => {
          clearTimeout(timer);
          resolveEnded(code);
        },
        () => {
          clearTimeout(timer);
          resolveEnded(null);
        },
      );
    });

  const makePipe = (path: string): void => {
    execFileSync('/usr/bin/mkfifo', [path], { env: { PATH: '/usr/bin:/bin' } });
  };

  /** A contender on a home of its own, with the gate open. */
  const lone = (
    arrange: (lockFile: string) => void,
  ): { one: Contender; lockFile: string; stateDir: string } => {
    const scratch = newHome();
    const script = join(scratch, 'contender.mjs');
    writeFileSync(script, CONTENDER);
    const gate = join(scratch, 'gate');
    writeFileSync(gate, '');
    const home = newHome();
    const stateDir = bridgePaths(home).stateDir;
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const lockFile = join(stateDir, LOCK_FILE);
    arrange(lockFile);
    return { one: contender(script, home, gate), lockFile, stateDir };
  };

  describe('do not read for ever what is under the name of the lock and is no file: one line says so and the daemon fails', () => {
    const things: readonly (readonly [string, (lockFile: string) => void, (lockFile: string) => boolean])[] =
      [
        ['a named pipe', makePipe, (lockFile) => lstatSync(lockFile).isFIFO()],
        [
          'a link to a device that never ends',
          (lockFile) => symlinkSync('/dev/zero', lockFile),
          (lockFile) => lstatSync(lockFile).isSymbolicLink(),
        ],
      ];
    for (const [name, put, isStillThere] of things) {
      it(name, async () => {
        const { one, lockFile, stateDir } = lone(put);

        assert.equal(await endsWithin(one, 30_000), EXIT.failed, one.printed());
        assert.match(one.printed(), /^said: the daemon could not take its lock \(ENOTSUP\)$/m);
        assert.equal(one.printed().includes('held\n'), false, 'the bridge is not started');
        assert.deepEqual(readdirSync(stateDir), [LOCK_FILE], 'nothing was left beside it');
        assert.equal(isStillThere(lockFile), true, 'and it is left as it was');
      });
    }
  });

  it('end in order when a named pipe has taken the place of their lock, and leave it there', async () => {
    const { one, lockFile, stateDir } = lone(() => {});
    assert.equal(await prints(one, 'held'), true, one.printed());
    rmSync(lockFile);
    makePipe(lockFile);
    one.child.kill('SIGTERM');

    assert.equal(await endsWithin(one, 30_000), EXIT.ok, one.printed());
    assert.equal(lstatSync(lockFile).isFIFO(), true, 'what is under the name is not theirs to remove');
    assert.deepEqual(readdirSync(stateDir), [LOCK_FILE]);
  });

  /**
   * A process that reads the lock as fast as it can until the stop file appears, and then says
   * how often it found a lock and how often what it found was not a whole lock.
   */
  const READER = `
    import { existsSync, readFileSync } from 'node:fs';

    const [lock, stop] = process.argv.slice(2);
    let whole = 0;
    let broken = 0;
    process.stdout.write('ready\\n');
    for (let turn = 0; ; turn += 1) {
      try {
        const text = readFileSync(lock, 'utf8');
        if (text.endsWith('}\\n') && Number.isSafeInteger(JSON.parse(text).pid)) whole += 1;
        else broken += 1;
      } catch (error) {
        if (error.code !== 'ENOENT') broken += 1;
      }
      if (turn % 512 === 0) {
        await new Promise((resolve) => setImmediate(resolve));
        if (existsSync(stop)) break;
      }
    }
    process.stdout.write(JSON.stringify({ whole, broken }) + '\\n');
  `;

  it('never show a lock that is empty or half written to a process that reads it all the time', async () => {
    const scratch = newHome();
    const script = join(scratch, 'reader.mjs');
    writeFileSync(script, READER);
    const home = newHome();
    const lockFile = join(bridgePaths(home).stateDir, LOCK_FILE);
    const stop = join(scratch, 'stop');
    const reader = contender(script, lockFile, stop);
    assert.equal(await prints(reader, 'ready'), true, reader.printed());

    // Each round takes the lock and gives it back; every other round finds a left-over lock first,
    // which the test puts there whole, as a daemon would have.
    mkdirSync(bridgePaths(home).stateDir, { recursive: true });
    const leftOver = join(scratch, 'left-over');
    for (let round = 0; round < 400; round += 1) {
      if (round % 2 === 1) {
        writeFileSync(leftOver, `${JSON.stringify({ pid: GONE, bootId: BOOT, startedAt: WHEN })}\n`);
        renameSync(leftOver, lockFile);
      }
      const run = launch({ home });
      await settle();
      run.starting.resolve(run.bridge.app);
      await settle();
      run.signal();
      run.bridge.stopped.resolve(0);
      assert.equal(await ended(run), EXIT.ok);
    }
    writeFileSync(stop, '');
    assert.equal(await reader.exit, 0, reader.printed());

    const seen = JSON.parse(reader.printed().split('\n')[1] ?? '{}') as { whole?: number; broken?: number };
    assert.equal(seen.broken, 0, 'what is under the name of the lock is always a whole lock');
    assert.ok((seen.whole ?? 0) > 0, 'the reader did find locks');
  });
});

describe('the bridge the daemon starts by default', { timeout: 120_000 }, () => {
  it('is the real one: without a configuration it names the file it cannot read, and fails', async () => {
    const home = newHome();
    const fake = fakeHost();
    const code = await runDaemon({ app: appOptions(home), host: fake.host });

    assert.equal(code, EXIT.failed);
    assert.deepEqual(fake.lines, [
      `invalid configuration in ${join(bridgePaths(home).configDir, 'config.json')}:`,
      '  (file): cannot be read (ENOENT)',
    ]);
    assert.equal(existsSync(join(bridgePaths(home).stateDir, LOCK_FILE)), false);
  });

  it('cannot be loaded: one line says so with the code of the failure, whose message names files of the installation', async () => {
    const hooks = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier !== './app.ts') return nextResolve(specifier, context);
        throw Object.assign(new Error(`Cannot find module '/Users/you/${MARKER}/src/app.ts'`), {
          code: 'ERR_MODULE_NOT_FOUND',
        });
      },
    });
    try {
      const home = newHome();
      const fake = fakeHost();
      const code = await runDaemon({ app: appOptions(home), host: fake.host });

      assert.equal(code, EXIT.failed);
      assert.deepEqual(fake.lines, ['the bridge could not be loaded (ERR_MODULE_NOT_FOUND)']);
      assert.equal(existsSync(join(bridgePaths(home).stateDir, LOCK_FILE)), false);
    } finally {
      hooks.deregister();
    }
  });
});

describe('running the bridge', { timeout: 30_000 }, () => {
  it('prints the message of the error when the bridge cannot be started, and fails', async () => {
    const run = launch();
    await settle();
    const message = [
      'invalid configuration in /home/user/.config/slack-agent-bridge/config.json:',
      '  machine.name: must be a short single-line name',
      '  projects.web.path: must be an absolute path or start with "~/"',
    ];
    run.starting.reject(new Error(message.join('\n')));

    assert.equal(await ended(run), EXIT.failed);
    assert.deepEqual(run.lines, message);
    assert.equal(run.bridge.stops(), 0, 'there is no bridge to stop');
    assert.equal(existsSync(run.lockFile), false);
  });

  it('prints such a message one line at a time, without characters that act on a terminal', async () => {
    const run = launch();
    await settle();
    run.starting.reject(new Error('first\r\nsecond \u001b[31mred\u0007 \n\n   \rthird\u0000'));

    assert.equal(await ended(run), EXIT.failed);
    assert.deepEqual(run.lines, ['first', 'second [31mred', 'third']);
  });

  describe('names what was thrown when there is no message to print', () => {
    const cases: readonly (readonly [string, unknown, string])[] = [
      ['an error without a message', new TypeError(''), 'the bridge could not start (TypeError)'],
      ['an error whose message is blank', new RangeError(' \n '), 'the bridge could not start (RangeError)'],
      ['a text', `a text ${MARKER}`, 'the bridge could not start (string)'],
      ['nothing', undefined, 'the bridge could not start (undefined)'],
      ['an object that is no error', { message: MARKER }, 'the bridge could not start (object)'],
    ];
    for (const [name, thrown, line] of cases) {
      it(name, async () => {
        const run = launch();
        await settle();
        run.starting.reject(thrown);
        assert.equal(await ended(run), EXIT.failed);
        assert.deepEqual(run.lines, [line]);
      });
    }
  });

  it('treats a start that throws at once like a start that rejects', async () => {
    const home = newHome();
    const fake = fakeHost();
    const code = await runDaemon({
      app: appOptions(home),
      host: fake.host,
      start() {
        throw new Error('slack.env does not set SLACK_BOT_TOKEN');
      },
    });
    assert.equal(code, EXIT.failed);
    assert.deepEqual(fake.lines, ['slack.env does not set SLACK_BOT_TOKEN']);
    assert.equal(existsSync(join(bridgePaths(home).stateDir, LOCK_FILE)), false);
  });

  it('stops the bridge and fails when it does not become ready, and says so in one line', async () => {
    const run = launch();
    await settle();
    run.starting.resolve(run.bridge.app);
    run.bridge.ready.reject(new Error(`the tokens were refused ${MARKER}`));
    await settle();

    assert.equal(run.bridge.stops(), 1);
    assert.equal(run.code(), undefined, 'the daemon waits for the stop');
    run.bridge.stopped.resolve(0);
    assert.equal(await ended(run), EXIT.failed);
    assert.deepEqual(run.lines, ['the bridge could not start; its log has the reason']);
    assert.deepEqual(run.bridge.reports, [], 'the bridge has logged its own failure');
  });

  it('watches for SIGTERM, SIGINT and SIGHUP and for errors nothing caught from the moment it holds the lock', async () => {
    const run = launch();
    assert.deepEqual(run.watched(), [], 'not before the lock is taken');
    assert.equal(run.watchesErrors(), false);
    await settle();
    assert.deepEqual(run.watched(), ['SIGTERM', 'SIGINT', 'SIGHUP']);
    assert.equal(run.watchesErrors(), true);
    assert.equal(run.starts.length, 1);
  });

  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    it(`stops the bridge once and ends in order on ${signal}`, async () => {
      const run = await running();
      run.signal(signal);
      await settle();

      assert.equal(run.bridge.stops(), 1);
      assert.equal(run.code(), undefined, 'the daemon waits for the stop');
      assert.equal(existsSync(run.lockFile), true, 'the lock is held until the bridge has stopped');
      run.bridge.stopped.resolve(2);
      assert.equal(await ended(run), EXIT.ok);
      assert.deepEqual(run.lines, []);
      assert.equal(run.clock.pending(), 0, 'the deadline of the stop is called off');
    });
  }

  it('changes nothing on further signals while the bridge stops', async () => {
    const run = await running();
    run.signal('SIGTERM');
    run.signal('SIGINT');
    run.signal('SIGTERM');
    run.signal('SIGHUP');
    await settle();
    assert.equal(run.bridge.stops(), 1);
    assert.equal(run.code(), undefined);
    run.bridge.stopped.resolve(0);
    assert.equal(await ended(run), EXIT.ok);
    assert.equal(run.bridge.stops(), 1);
  });

  it('remembers a signal that arrives before the bridge has started, and stops the bridge as soon as there is one', async () => {
    const run = launch();
    await settle();
    run.signal();
    await settle();
    assert.equal(run.code(), undefined, 'there is nothing to stop yet');
    assert.equal(existsSync(run.lockFile), true);

    run.starting.resolve(run.bridge.app);
    await settle();
    assert.equal(run.bridge.stops(), 1);
    run.bridge.stopped.resolve(0);
    assert.equal(await ended(run), EXIT.ok);
    assert.deepEqual(run.lines, []);
  });

  it('hands an error nothing caught to the bridge, stops it and fails, and prints nothing', async () => {
    const run = await running();
    const error = new Error(`boom ${MARKER}`);
    run.uncaught(error);
    await settle();

    assert.equal(run.bridge.reports.length, 1);
    assert.equal(run.bridge.reports[0]?.error, error, 'the bridge gets the error itself');
    assert.equal(typeof run.bridge.reports[0]?.what, 'string');
    assert.equal(run.bridge.stops(), 1);
    assert.equal(run.code(), undefined);
    run.bridge.stopped.resolve(0);
    assert.equal(await ended(run), EXIT.failed);
    assert.deepEqual(run.lines, []);
  });

  it('fails all the same when the bridge cannot take the error', async () => {
    const run = launch();
    await settle();
    run.starting.resolve({
      ...run.bridge.app,
      report() {
        throw new Error(MARKER);
      },
    });
    await settle();
    run.uncaught(new Error(MARKER));
    run.bridge.stopped.resolve(0);
    assert.equal(await ended(run), EXIT.failed);
    assert.equal(run.bridge.stops(), 1);
    assert.deepEqual(run.lines, []);
  });

  describe('prints the name of an error nothing caught while there is no bridge, never its message', () => {
    class ChatError extends Error {
      constructor(message: string) {
        super(message);
        this.name = 'ChatError';
      }
    }
    const named = (name: unknown): Error => Object.assign(new Error(MARKER), { name });
    const cases: readonly (readonly [string, unknown, string])[] = [
      ['a plain error', new Error(MARKER), 'Error'],
      ['a type error', new TypeError(MARKER), 'TypeError'],
      ['an error of the bridge', new ChatError(MARKER), 'ChatError'],
      ['an error whose name is a sentence', named(`Leaked ${MARKER}`), 'Error'],
      ['an error whose name has a line break', named('Type\nError'), 'Error'],
      ['an error without a name', named(''), 'Error'],
      ['an error whose name is no text', named({ toString: () => MARKER }), 'Error'],
      ['a text', MARKER, 'string'],
      ['nothing', undefined, 'undefined'],
      ['null', null, 'object'],
      ['an object that is no error', { name: MARKER, message: MARKER }, 'object'],
    ];
    for (const [what, error, name] of cases) {
      it(what, async () => {
        const run = launch();
        await settle();
        run.uncaught(error);
        await settle();

        assert.deepEqual(run.lines, [`an error was not caught (${name})`]);
        assert.equal(errorName(error), name);
        assert.equal(run.code(), undefined, 'the daemon waits for a bridge to stop');

        run.starting.resolve(run.bridge.app);
        await settle();
        assert.equal(run.bridge.stops(), 1, 'the bridge is stopped as soon as there is one');
        assert.deepEqual(run.bridge.reports, [], 'what was printed instead is not handed over later');
        run.bridge.stopped.resolve(0);
        assert.equal(await ended(run), EXIT.failed);
        assert.deepEqual(run.lines, [`an error was not caught (${name})`]);
      });
    }
  });

  it('gives up on a stop that has not finished at the deadline', async () => {
    const run = await running();
    run.signal();
    await settle();
    assert.equal(run.clock.pending(), 1);

    run.clock.advance(STOP_DEADLINE_MS - 1);
    await settle();
    assert.equal(run.code(), undefined, 'one millisecond before the deadline the daemon still waits');

    run.clock.advance(1);
    assert.equal(await ended(run), EXIT.failed);
    assert.deepEqual(run.lines, [`the bridge did not stop within ${STOP_DEADLINE_MS / 1000} seconds`]);
    assert.equal(existsSync(run.lockFile), false);

    run.bridge.stopped.resolve(0);
    await settle();
    assert.equal(run.lines.length, 1, 'a stop that finishes later changes nothing');
    assert.equal(run.bridge.stops(), 1);
  });

  describe('stops the bridge and ends in order although the host cannot set or call off the deadline', () => {
    const hosts: readonly (readonly [string, DaemonHost['after']])[] = [
      [
        'setting the deadline throws',
        () => {
          throw new Error(MARKER);
        },
      ],
      ['setting the deadline gives nothing to call it off with', () => undefined as never],
      [
        'calling the deadline off throws',
        () => () => {
          throw new Error(MARKER);
        },
      ],
    ];
    for (const [name, after] of hosts) {
      it(name, async () => {
        const run = await running();
        run.host.after = after;
        assert.doesNotThrow(
          () => run.signal(),
          'the failure of the host is not handed to whoever sent the signal',
        );
        await settle();
        assert.equal(run.bridge.stops(), 1);
        assert.equal(run.code(), undefined, 'the daemon waits for the stop');

        run.bridge.stopped.resolve(0);
        assert.equal(await ended(run), EXIT.ok);
        assert.deepEqual(run.lines, []);
        assert.equal(existsSync(run.lockFile), false, 'the lock is given back');
      });

      it(`${name}, when the bridge does not become ready`, async () => {
        const run = launch();
        await settle();
        run.host.after = after;
        run.starting.resolve(run.bridge.app);
        run.bridge.ready.reject(new Error(MARKER));
        await settle();
        assert.equal(run.bridge.stops(), 1);

        run.bridge.stopped.resolve(0);
        assert.equal(await ended(run), EXIT.failed);
        assert.deepEqual(run.lines, ['the bridge could not start; its log has the reason']);
        assert.equal(existsSync(run.lockFile), false);
      });
    }
  });

  it('has set the deadline before it asks the bridge to stop: a daemon that ends from inside that request leaves no timer', async () => {
    const run = launch();
    await settle();
    let stops = 0;
    run.starting.resolve({
      ...run.bridge.app,
      stop() {
        stops += 1;
        // Two errors nothing caught end the wait at once, here before the request has returned.
        run.uncaught(new Error(MARKER));
        run.uncaught(new Error(MARKER));
        return run.bridge.stopped.promise;
      },
    });
    await settle();
    run.signal();

    assert.equal(await ended(run), EXIT.failed);
    assert.equal(stops, 1);
    assert.equal(run.clock.pending(), 0, 'the deadline is called off');
    assert.deepEqual(run.lines, ['a second error was not caught while the bridge was stopping']);
    assert.equal(existsSync(run.lockFile), false);
  });

  it('says nothing more when a stop it has given up on fails later', async () => {
    const run = await running();
    run.signal();
    await settle();
    run.clock.advance(STOP_DEADLINE_MS);
    assert.equal(await ended(run), EXIT.failed);
    assert.equal(run.lines.length, 1);

    run.bridge.stopped.reject(new Error(MARKER));
    await settle();
    assert.equal(run.lines.length, 1);
    assert.equal(run.code(), EXIT.failed);
  });

  it('ends the wait at once when a second error is not caught while the bridge stops', async () => {
    const run = await running();
    run.uncaught(new Error(`first ${MARKER}`));
    await settle();
    assert.equal(run.code(), undefined);
    run.uncaught(new Error(`second ${MARKER}`));

    assert.equal(await ended(run), EXIT.failed);
    assert.equal(run.bridge.stops(), 1);
    assert.equal(run.bridge.reports.length, 2, 'both errors go to the log of the bridge');
    assert.deepEqual(run.lines, ['a second error was not caught while the bridge was stopping']);
    assert.equal(run.clock.pending(), 0);
    assert.equal(existsSync(run.lockFile), false);
  });

  it('keeps waiting for the stop when the first error nothing caught arrives while the bridge stops', async () => {
    const run = await running();
    run.signal();
    await settle();
    run.uncaught(new Error(MARKER));
    await settle();
    assert.equal(run.code(), undefined, 'the stop is still waited for');
    assert.equal(run.bridge.reports.length, 1);

    run.bridge.stopped.resolve(0);
    assert.equal(await ended(run), EXIT.failed, 'but the daemon no longer ends in order');
    assert.deepEqual(run.lines, []);
  });

  it('fails when the stop itself fails, and names the error without its message', async () => {
    const run = await running();
    run.signal();
    await settle();
    run.bridge.stopped.reject(new TypeError(MARKER));

    assert.equal(await ended(run), EXIT.failed);
    assert.deepEqual(run.lines, ['the bridge did not stop in order (TypeError)']);
    assert.equal(run.clock.pending(), 0);
    assert.equal(existsSync(run.lockFile), false);
  });

  it('fails when the bridge throws instead of stopping', async () => {
    const run = launch();
    await settle();
    let stops = 0;
    run.starting.resolve({
      ...run.bridge.app,
      stop() {
        stops += 1;
        throw new RangeError(MARKER);
      },
    });
    await settle();
    run.signal();
    assert.equal(await ended(run), EXIT.failed);
    assert.equal(stops, 1);
    assert.deepEqual(run.lines, ['the bridge did not stop in order (RangeError)']);
  });

  it('does not take a bridge that fails to become ready while it is stopping for a failure to start', async () => {
    const run = launch();
    await settle();
    run.starting.resolve(run.bridge.app);
    await settle();
    run.signal();
    // Closing the connection makes the start that was under way reject.
    run.bridge.ready.reject(new Error(MARKER));
    await settle();
    run.bridge.stopped.resolve(0);

    assert.equal(await ended(run), EXIT.ok);
    assert.deepEqual(run.lines, []);
    assert.equal(run.bridge.stops(), 1);
  });

  it('changes nothing once it has ended', async () => {
    const run = await running();
    run.signal();
    run.bridge.stopped.resolve(0);
    assert.equal(await ended(run), EXIT.ok);

    writeLock(run.home, { pid: OTHER, bootId: BOOT, startedAt: WHEN });
    run.signal();
    run.uncaught(new Error(MARKER));
    run.uncaught(new Error(MARKER));
    await settle();
    assert.equal(run.bridge.stops(), 1);
    assert.deepEqual(run.lines, []);
    assert.equal(run.clock.pending(), 0);
    assert.equal(lockOf(run.lockFile).pid, OTHER, 'the lock of a later daemon is not touched');
  });

  it('resolves although the host cannot print', async () => {
    const home = newHome();
    writeLock(home, { pid: OTHER, bootId: BOOT, startedAt: WHEN });
    const refused = fakeHost({ alive: [OTHER] });
    refused.host.print = () => {
      throw new Error(MARKER);
    };
    assert.equal(await runDaemon({ app: appOptions(home), host: refused.host }), EXIT.alreadyRunning);

    const failing = fakeHost();
    failing.host.print = () => {
      throw new Error(MARKER);
    };
    const code = await runDaemon({
      app: appOptions(newHome()),
      host: failing.host,
      start: () => Promise.reject(new Error('config.json cannot be used')),
    });
    assert.equal(code, EXIT.failed);
  });

  it('fails instead of waiting for ever when what was started is no bridge', async () => {
    const run = launch();
    await settle();
    run.starting.resolve(undefined as never);

    assert.equal(await ended(run), EXIT.failed);
    assert.deepEqual(run.lines, ['the daemon failed (TypeError)']);
    assert.equal(existsSync(run.lockFile), false);
  });

  it('fails instead of rejecting when the host cannot watch for signals, and gives the lock back', async () => {
    const home = newHome();
    const fake = fakeHost();
    fake.host.onSignal = () => {
      throw new TypeError(MARKER);
    };
    let starts = 0;
    const code = await runDaemon({
      app: appOptions(home),
      host: fake.host,
      start: async () => {
        starts += 1;
        return stubApp().app;
      },
    });
    assert.equal(code, EXIT.failed);
    assert.equal(starts, 0);
    assert.deepEqual(fake.lines, ['the daemon could not watch for signals and errors (TypeError)']);
    assert.equal(existsSync(join(bridgePaths(home).stateDir, LOCK_FILE)), false);
  });
});

/** One thing that can happen to a daemon that holds the lock. */
type Step =
  | 'a signal'
  | 'an error nothing caught'
  | 'start resolves'
  | 'start rejects'
  | 'ready resolves'
  | 'ready rejects'
  | 'stop resolves'
  | 'stop rejects'
  | 'the deadline passes';

/** Make one thing happen. Every error the test makes up carries the marker. */
function act(run: Run, step: Step): void {
  switch (step) {
    case 'a signal':
      run.signal();
      break;
    case 'an error nothing caught':
      run.uncaught(new Error(`nothing caught this ${MARKER}`));
      break;
    case 'start resolves':
      run.starting.resolve(run.bridge.app);
      break;
    case 'start rejects':
      run.starting.reject(new Error('config.json cannot be used'));
      break;
    case 'ready resolves':
      run.bridge.ready.resolve(IDENTITY);
      break;
    case 'ready rejects':
      run.bridge.ready.reject(new Error(`not ready ${MARKER}`));
      break;
    case 'stop resolves':
      run.bridge.stopped.resolve(0);
      break;
    case 'stop rejects':
      run.bridge.stopped.reject(new Error(`not stopped ${MARKER}`));
      break;
    case 'the deadline passes':
      run.clock.advance(STOP_DEADLINE_MS);
      break;
  }
}

describe('the order of events', { timeout: 30_000 }, () => {
  /** Play the steps on a fresh daemon; it must not end before the last one. */
  const play = async (steps: readonly Step[], home?: string): Promise<Run> => {
    const run = launch(home === undefined ? {} : { home });
    await settle();
    for (const [index, step] of steps.entries()) {
      assert.equal(run.code(), undefined, `the daemon ended before step ${index + 1} (${step})`);
      act(run, step);
      await settle();
    }
    return run;
  };

  type When = 'before the bridge has started' | 'before it is ready' | 'after it is ready' | 'while it stops';
  type Else =
    | 'nothing'
    | 'ready rejects'
    | 'an uncaught error'
    | 'a second signal'
    | 'a stop that never ends';
  type Cell = { steps: readonly Step[]; code: number } | { never: string };

  /**
   * When the signal arrives, against what else happens. In the last row the bridge is already
   * stopping when the signal arrives, so what else happens is what began the stop.
   */
  const matrix: Record<When, Record<Else, Cell>> = {
    'before the bridge has started': {
      nothing: { steps: ['a signal', 'start resolves', 'stop resolves'], code: EXIT.ok },
      'ready rejects': {
        steps: ['a signal', 'start resolves', 'ready rejects', 'stop resolves'],
        code: EXIT.ok,
      },
      'an uncaught error': {
        steps: ['a signal', 'an error nothing caught', 'start resolves', 'stop resolves'],
        code: EXIT.failed,
      },
      'a second signal': {
        steps: ['a signal', 'a signal', 'start resolves', 'stop resolves'],
        code: EXIT.ok,
      },
      'a stop that never ends': {
        steps: ['a signal', 'start resolves', 'the deadline passes'],
        code: EXIT.failed,
      },
    },
    'before it is ready': {
      nothing: { steps: ['start resolves', 'a signal', 'stop resolves'], code: EXIT.ok },
      'ready rejects': {
        steps: ['start resolves', 'a signal', 'ready rejects', 'stop resolves'],
        code: EXIT.ok,
      },
      'an uncaught error': {
        steps: ['start resolves', 'a signal', 'an error nothing caught', 'stop resolves'],
        code: EXIT.failed,
      },
      'a second signal': {
        steps: ['start resolves', 'a signal', 'a signal', 'stop resolves'],
        code: EXIT.ok,
      },
      'a stop that never ends': {
        steps: ['start resolves', 'a signal', 'the deadline passes'],
        code: EXIT.failed,
      },
    },
    'after it is ready': {
      nothing: { steps: ['start resolves', 'ready resolves', 'a signal', 'stop resolves'], code: EXIT.ok },
      'ready rejects': { never: 'a bridge that is ready does not fail to become ready' },
      'an uncaught error': {
        steps: ['start resolves', 'ready resolves', 'a signal', 'an error nothing caught', 'stop resolves'],
        code: EXIT.failed,
      },
      'a second signal': {
        steps: ['start resolves', 'ready resolves', 'a signal', 'a signal', 'stop resolves'],
        code: EXIT.ok,
      },
      'a stop that never ends': {
        steps: ['start resolves', 'ready resolves', 'a signal', 'the deadline passes'],
        code: EXIT.failed,
      },
    },
    'while it stops': {
      nothing: { never: 'a bridge does not stop over nothing' },
      'ready rejects': {
        steps: ['start resolves', 'ready rejects', 'a signal', 'stop resolves'],
        code: EXIT.failed,
      },
      'an uncaught error': {
        steps: ['start resolves', 'ready resolves', 'an error nothing caught', 'a signal', 'stop resolves'],
        code: EXIT.failed,
      },
      'a second signal': {
        steps: ['start resolves', 'ready resolves', 'a signal', 'a signal', 'a signal', 'stop resolves'],
        code: EXIT.ok,
      },
      'a stop that never ends': {
        steps: [
          'start resolves',
          'ready resolves',
          'an error nothing caught',
          'a signal',
          'the deadline passes',
        ],
        code: EXIT.failed,
      },
    },
  };

  for (const [when, row] of Object.entries(matrix)) {
    describe(`a signal ${when}`, () => {
      for (const [what, cell] of Object.entries(row)) {
        if ('never' in cell) continue;
        it(`and ${what}: ${cell.steps.join(', ')}`, async () => {
          const run = await play(cell.steps);
          assert.equal(await ended(run), cell.code);
          assert.equal(run.bridge.stops(), 1, 'the bridge is stopped exactly once');
          assert.equal(existsSync(run.lockFile), false, 'the lock is gone');
          assert.equal(run.clock.pending(), 0, 'no timer is left');
          assertNothingPrintedHoldsTheMarker(run.lines);
        });
      }
    });
  }

  it('covers every pairing of the table, or says why it cannot happen', () => {
    const cells = Object.values(matrix).flatMap((row) => Object.values(row));
    assert.equal(cells.length, 20);
    assert.deepEqual(
      cells.flatMap((cell) => ('never' in cell ? [cell.never] : [])),
      ['a bridge that is ready does not fail to become ready', 'a bridge does not stop over nothing'],
    );
  });

  describe('in other orders', () => {
    const orders: readonly (readonly [readonly Step[], number])[] = [
      [['an error nothing caught', 'a signal', 'start resolves', 'stop resolves'], EXIT.failed],
      [['start resolves', 'an error nothing caught', 'ready rejects', 'stop resolves'], EXIT.failed],
      [['start resolves', 'ready rejects', 'an error nothing caught', 'stop resolves'], EXIT.failed],
      [['start resolves', 'a signal', 'an error nothing caught', 'an error nothing caught'], EXIT.failed],
      [['start resolves', 'an error nothing caught', 'an error nothing caught'], EXIT.failed],
      [['an error nothing caught', 'start resolves', 'an error nothing caught'], EXIT.failed],
      [['start resolves', 'a signal', 'stop rejects'], EXIT.failed],
    ];
    for (const [steps, code] of orders) {
      it(steps.join(', '), async () => {
        const run = await play(steps);
        assert.equal(await ended(run), code);
        assert.equal(run.bridge.stops(), 1);
        assert.equal(existsSync(run.lockFile), false);
        assert.equal(run.clock.pending(), 0);
        assertNothingPrintedHoldsTheMarker(run.lines);
      });
    }
  });

  it('a signal and an error before a bridge that never starts: the daemon fails with the message of the start', async () => {
    const run = await play(['a signal', 'an error nothing caught', 'start rejects']);
    assert.equal(await ended(run), EXIT.failed);
    assert.equal(run.bridge.stops(), 0);
    assert.deepEqual(run.lines, ['an error was not caught (Error)', 'config.json cannot be used']);
    assert.equal(existsSync(run.lockFile), false);
  });

  it('a signal before a bridge that cannot be started: the daemon fails', async () => {
    const run = await play(['a signal', 'start rejects']);
    assert.equal(await ended(run), EXIT.failed);
    assert.equal(run.bridge.stops(), 0);
    assert.deepEqual(run.lines, ['config.json cannot be used']);
  });
});

describe('every order of events', { timeout: 300_000 }, () => {
  /**
   * The daemon as the header describes it, in as few words as possible: what it has been asked,
   * whether it has failed, and whether it is over. Every sequence of events is played on the
   * daemon and on this, and after every event the two must agree.
   */
  type Model = {
    phase: 'starting' | 'running' | 'stopping' | 'over';
    failed: boolean;
    stopWanted: boolean;
    uncaught: number;
    stops: number;
    reports: number;
    hasBridge: boolean;
    startSettled: boolean;
    readySettled: boolean;
    stopSettled: boolean;
  };

  const fresh = (): Model => ({
    phase: 'starting',
    failed: false,
    stopWanted: false,
    uncaught: 0,
    stops: 0,
    reports: 0,
    hasBridge: false,
    startSettled: false,
    readySettled: false,
    stopSettled: false,
  });

  const follow = (model: Model, step: Step): void => {
    const stop = (): void => {
      if (model.phase !== 'running') return;
      model.phase = 'stopping';
      model.stops += 1;
    };
    const end = (failed: boolean): void => {
      if (model.phase === 'over') return;
      if (failed) model.failed = true;
      model.phase = 'over';
    };
    switch (step) {
      case 'a signal':
        if (model.phase === 'starting') model.stopWanted = true;
        else stop();
        break;
      case 'an error nothing caught':
        model.uncaught += 1;
        if (model.hasBridge) model.reports += 1;
        if (model.phase === 'over') break;
        model.failed = true;
        if (model.phase === 'starting') model.stopWanted = true;
        else if (model.phase === 'running') stop();
        else if (model.uncaught > 1) end(true);
        break;
      case 'start resolves':
        model.startSettled = true;
        model.hasBridge = true;
        model.phase = 'running';
        if (model.stopWanted) stop();
        break;
      case 'start rejects':
        model.startSettled = true;
        end(true);
        break;
      case 'ready resolves':
        model.readySettled = true;
        break;
      case 'ready rejects':
        model.readySettled = true;
        if (model.phase === 'running') {
          model.failed = true;
          stop();
        }
        break;
      case 'stop resolves':
        model.stopSettled = true;
        end(false);
        break;
      case 'stop rejects':
        model.stopSettled = true;
        end(true);
        break;
      case 'the deadline passes':
        end(true);
        break;
    }
  };

  /** The events that can happen next: only what the test could really do to a daemon in that state. */
  const possible = (model: Model): Step[] => {
    const steps: Step[] = ['a signal', 'an error nothing caught'];
    if (!model.startSettled) steps.push('start resolves', 'start rejects');
    if (model.hasBridge && !model.readySettled) steps.push('ready resolves', 'ready rejects');
    if (model.stops > 0 && !model.stopSettled) steps.push('stop resolves', 'stop rejects');
    if (model.phase === 'stopping') steps.push('the deadline passes');
    return steps;
  };

  // Four events reach every state the daemon can be in, so five try every event in every state.
  it('of five events: one stop at most, the exit code of the header, the lock gone exactly at the end', async () => {
    const home = newHome();
    const stateDir = bridgePaths(home).stateDir;
    const sequences: Step[][] = [];
    const extend = (steps: Step[], model: Model): void => {
      if (steps.length === 5) {
        sequences.push(steps);
        return;
      }
      for (const step of possible(model)) {
        const next = { ...model };
        follow(next, step);
        extend([...steps, step], next);
      }
    };
    extend([], fresh());
    assert.ok(sequences.length > 1000, `only ${sequences.length} sequences`);

    for (const steps of sequences) {
      rmSync(stateDir, { recursive: true, force: true });
      const run = launch({ home });
      await settle();
      const model = fresh();
      for (const [index, step] of steps.entries()) {
        act(run, step);
        follow(model, step);
        await settle();
        const where = `after step ${index + 1} of: ${steps.join(', ')}`;
        const over = model.phase === 'over';
        assert.equal(run.code(), over ? (model.failed ? EXIT.failed : EXIT.ok) : undefined, where);
        assert.equal(run.bridge.stops(), model.stops, `stops ${where}`);
        assert.equal(run.bridge.reports.length, model.reports, `reports ${where}`);
        assert.equal(existsSync(run.lockFile), !over, `the lock ${where}`);
        assert.equal(run.clock.pending(), model.phase === 'stopping' ? 1 : 0, `timers ${where}`);
      }
      assertNothingPrintedHoldsTheMarker(run.lines);
    }
  });
});
