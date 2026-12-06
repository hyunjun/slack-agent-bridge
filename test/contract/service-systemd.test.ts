import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import {
  type CommandResult,
  DEFAULT_SERVICE_LABEL,
  type ServiceSpec,
  THROTTLE_SEC,
} from '../../src/adapters/service.ts';
import {
  createSystemdService,
  installedProgram,
  SystemdError,
  systemdUnit,
  unitPath,
} from '../../src/adapters/service-systemd.ts';
import { processWiring } from '../../src/cli.ts';

// The systemd adapter against the user manager of the account that runs the tests: what the unit
// tests take from the manual pages of systemd is shown here by systemd itself. The last step asks
// that manager through the wiring of the command line, whose runner is not the one of this test.
//
// It installs a unit among the units of that account, so it runs only where that is asked for:
// with BRIDGE_REQUIRE_SYSTEMD=1, which CI sets on Linux. Everywhere else it is skipped, and no
// account of a developer or an owner is touched. Where it is asked for and no user manager
// answers, it fails. The unit has a label of this test's own with a random part, never the
// bridge's; its daemon is a script in a temporary directory; and whatever happens, the unit is
// removed again at the end.

const REQUIRED = process.env.BRIDGE_REQUIRE_SYSTEMD === '1';

/** A variable in braces, which systemd expands in a command line. Put together here: written out, it reads like a placeholder. */
const BRACED = ['$', '{HOME}'].join('');

/**
 * The daemon the unit runs in the place of the bridge. It writes down how it was started, in a
 * directory `record` beside itself: one line per start with its process id, its arguments, its
 * working directory, its umask, the three variables of the unit and the names of every variable
 * it has. It prints one line to each of its outputs. It leaves a child in a session of its own
 * behind, which it never ends. Asked to stop, it writes that down and exits with 0 a moment
 * later; on SIGUSR2 it exits with 7 at once, as a daemon that fails.
 */
const DAEMON = `
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const record = join(import.meta.dirname, 'record');
mkdirSync(record, { recursive: true });
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
child.unref();
process.stdout.write('out ' + process.pid + '\\n');
process.stderr.write('err ' + process.pid + '\\n');
process.on('SIGTERM', () => {
  writeFileSync(join(record, 'asked-' + process.pid), '');
  setTimeout(() => process.exit(0), 300);
});
process.on('SIGUSR2', () => process.exit(7));
appendFileSync(
  join(record, 'starts'),
  JSON.stringify({
    pid: process.pid,
    child: child.pid ?? 0,
    args: process.argv.slice(2),
    cwd: process.cwd(),
    umask: process.umask(),
    path: process.env.PATH ?? null,
    home: process.env.HOME ?? null,
    lang: process.env.LANG ?? null,
    names: Object.keys(process.env).sort(),
  }) + '\\n',
);
setInterval(() => {}, 1000);
`;

/** How the daemon says it was started. */
type Start = {
  pid: number;
  child: number;
  args: string[];
  cwd: string;
  umask: number;
  path: string | null;
  home: string | null;
  lang: string | null;
  names: string[];
};

/** How long the daemon takes to exit once it was asked to stop: the delay it is written with. */
const DAEMON_STOP_MS = 300;

describe('the bridge as a user service of a real systemd', {
  skip: REQUIRED ? false : 'it installs a unit in the account: asked for with BRIDGE_REQUIRE_SYSTEMD=1',
  concurrency: false,
}, () => {
  const account = userInfo();
  /** The units of a user manager lie below the home directory the account has in the user database. */
  const home = account.homedir;
  const label = `bridge-systemd-test-${randomBytes(4).toString('hex')}`;
  const unit = `${label}.service`;
  const file = REQUIRED ? unitPath(home, label) : '';
  const wanted = join(dirname(file), 'default.target.wants', unit);
  const scratch = REQUIRED ? realpathSync(mkdtempSync(join(tmpdir(), 'bridge-systemd-'))) : '';

  /** Every call of a program of systemd, with what it answered: shown when a step fails. */
  const asked: string[] = [];

  /**
   * Runs a program of systemd in an environment of its own: a fixed PATH, no language, and the
   * variables the adapter hands over. Nothing of the environment of the test reaches it.
   */
  const run = (
    command: string,
    args: readonly string[],
    env: Readonly<Record<string, string>>,
  ): Promise<CommandResult> =>
    new Promise((resolveRun) => {
      execFile(
        command,
        [...args],
        {
          env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'C', ...env },
          encoding: 'utf8',
          timeout: 150_000,
          killSignal: 'SIGKILL',
        },
        (error, stdout, stderr) => {
          const status: unknown = error === null ? 0 : error.code;
          const code = typeof status === 'number' ? status : status === 'ENOENT' ? 127 : 1;
          asked.push(
            `${[command, ...args].join(' ')} -> ${code}${stdout === '' ? '' : `\n  out: ${stdout.trim()}`}${stderr === '' ? '' : `\n  err: ${stderr.trim()}`}`,
          );
          resolveRun({ code, stdout, stderr });
        },
      );
    });

  const service = createSystemdService({
    run,
    uid: account.uid,
    home,
    runtimeDir: process.env.XDG_RUNTIME_DIR,
  });
  const runtimeEnv = { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${account.uid}` };

  /** A directory with the daemon in it, and where that daemon writes down its starts. */
  const daemonIn = (directory: string): { entry: string; record: string } => {
    mkdirSync(directory, { recursive: true });
    const entry = join(directory, 'daemon.mjs');
    writeFileSync(entry, DAEMON);
    return { entry, record: join(directory, 'record') };
  };

  const startsIn = (record: string): Start[] => {
    let text = '';
    try {
      text = readFileSync(join(record, 'starts'), 'utf8');
    } catch {
      // No daemon has started yet.
    }
    return text
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as Start);
  };

  /** Whether a process is gone: the system knows none of that id, or only what is left of one that ended. */
  const gone = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ESRCH';
    }
    try {
      // The state of the process follows the name in brackets: Z is a process that has ended.
      return /\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
    } catch {
      return true;
    }
  };

  /** Wait until something holds, looking ten times a second. */
  const until = async (holds: () => boolean, ms: number, what: string): Promise<void> => {
    const end = Date.now() + ms;
    while (!holds()) {
      assert.ok(Date.now() < end, `${what}, after ${ms} ms`);
      await delay(100);
    }
  };

  /** The start of the daemon with that number, once it has happened; no later start has by then. */
  const started = async (record: string, number: number, ms = 30_000): Promise<Start> => {
    await until(() => startsIn(record).length >= number, ms, `the daemon was started ${number} times`);
    const starts = startsIn(record);
    assert.equal(starts.length, number, 'the daemon was started as often as the steps so far say');
    return starts[number - 1] as Start;
  };

  // The first definition is plain, so that what the steps show about the life of the service does
  // not depend on how values are quoted. The second one holds what is hard to write into a unit.
  const plain = REQUIRED ? daemonIn(join(scratch, 'plain')) : { entry: '', record: '' };
  const plainSpec: ServiceSpec = {
    label,
    node: process.execPath,
    entry: plain.entry,
    args: ['first'],
    workingDirectory: join(scratch, 'plain'),
    home: join(scratch, 'plain'),
    path: `${dirname(process.execPath)}:/usr/bin:/bin`,
    lang: 'C.UTF-8',
    outputDir: join(scratch, 'plain-output'),
  };

  // Node loads no module from a path with a backslash in it, so the entry file has none; the
  // working directory has one.
  const ODD = `100% $HOME ${BRACED} "double" 'single' ; # 한글`;
  const odd = REQUIRED ? daemonIn(join(scratch, `odd entry ${ODD}`)) : { entry: '', record: '' };
  const oddProgram = join(scratch, 'a program 100% #1 ; x');
  const oddSpec: ServiceSpec = {
    label,
    // A name systemd takes for a program: no quote, no backslash and no dollar sign.
    node: join(oddProgram, 'node'),
    entry: odd.entry,
    args: [
      'second',
      'two words',
      `100% $HOME ${BRACED} $$ %h %%`,
      'back\\slash "double" \'single\'',
      '$',
      ';',
      '\\;',
      '-x',
      '  spaces at both ends  ',
      'ExecStart=/bin/false',
      '한글',
    ],
    workingDirectory: join(scratch, `odd work back\\slash ${ODD}`),
    home: join(scratch, `home 100% $HOME ${BRACED} "double" back\\slash `),
    path: `${dirname(process.execPath)}:/usr/bin:/bin:${join(scratch, 'tools 100% $x "double" back\\slash')}`,
    lang: 'C',
    outputDir: join(scratch, 'output 100% $x "double" back\\slash '),
  };

  /** How the service stands, as systemd and the files say it: for the lines of a step that failed. */
  const describeService = async (): Promise<string> => {
    const shown = await run(
      'systemctl',
      [
        '--user',
        'show',
        '--property=LoadState,LoadError,ActiveState,SubState,Result,MainPID,ExecMainCode,ExecMainStatus,NRestarts,ExecStart,WorkingDirectory,Environment,StandardOutput,StandardError',
        unit,
      ],
      runtimeEnv,
    );
    const read = (path: string): string => {
      try {
        return readFileSync(path, 'utf8').slice(-2000);
      } catch (error) {
        return `(${(error as NodeJS.ErrnoException).code ?? 'unreadable'})`;
      }
    };
    return [
      `systemctl show exited with ${shown.code}:`,
      shown.stdout,
      shown.stderr,
      `the unit ${file}:`,
      read(file),
      'the starts of the plain daemon:',
      read(join(plain.record, 'starts')),
      'the starts of the odd daemon:',
      read(join(odd.record, 'starts')),
      'what the plain daemon printed to its error output:',
      read(join(plainSpec.outputDir, 'daemon.err.log')),
      'what the odd daemon printed to its error output:',
      read(join(oddSpec.outputDir, 'daemon.err.log')),
      'the last calls:',
      ...asked.slice(-12),
    ].join('\n');
  };

  /** The step that failed first: the steps are one sequence, and each builds on the one before. */
  let failed: string | undefined;

  /** One step of the sequence. After a step that failed, the later ones fail without doing anything. */
  const step = (name: string, body: (t: TestContext) => Promise<void>): void => {
    it(name, { timeout: 180_000 }, async (t) => {
      assert.equal(failed, undefined, 'an earlier step of the sequence failed');
      try {
        await body(t);
      } catch (error) {
        failed = name;
        t.diagnostic(
          await describeService().catch((problem: unknown) => `no description: ${String(problem)}`),
        );
        throw error;
      }
    });
  };

  after(async () => {
    if (!REQUIRED) return;
    // Whatever happened above: nothing of the unit is left in the account, and no process of it.
    await service.uninstall(label).catch(() => {});
    for (const args of [
      ['stop', unit],
      ['disable', unit],
    ]) {
      await run('systemctl', ['--user', ...args], runtimeEnv).catch(() => {});
    }
    rmSync(file, { force: true });
    rmSync(`${file}.new`, { force: true });
    rmSync(wanted, { force: true });
    await run('systemctl', ['--user', 'daemon-reload'], runtimeEnv).catch(() => {});
    await run('systemctl', ['--user', 'reset-failed', unit], runtimeEnv).catch(() => {});
    for (const start of [...startsIn(plain.record), ...startsIn(odd.record)]) {
      for (const pid of [start.pid, start.child]) {
        try {
          // Only a process that still stands in a directory of this test is one of its own.
          if (pid > 1 && readlinkSync(`/proc/${pid}/cwd`).startsWith(scratch)) process.kill(pid, 'SIGKILL');
        } catch {
          // Gone, as it should be.
        }
      }
    }
    rmSync(scratch, { recursive: true, force: true });
  });

  step(
    'a user manager answers for this account, and knows no service under the label of the test',
    async (t) => {
      assert.notEqual(label, DEFAULT_SERVICE_LABEL);
      assert.equal(existsSync(file), false, 'no unit of that name is in the account');
      const version = await run('systemctl', ['--version'], runtimeEnv);
      t.diagnostic(`systemd: ${version.stdout.split('\n')[0] ?? ''}`);
      t.diagnostic(`the runtime directory handed to systemctl: ${runtimeEnv.XDG_RUNTIME_DIR}`);
      try {
        assert.deepEqual(await service.status(label), { loaded: false });
      } catch (error) {
        if (error instanceof SystemdError && error.unreachable) {
          assert.fail(
            `BRIDGE_REQUIRE_SYSTEMD is 1 and no user manager of this account answered (systemctl ${error.verb} exited with ${error.code}): ${asked.at(-1)}`,
          );
        }
        throw error;
      }
    },
  );

  step('a runtime directory without a user manager is a failure of its own: unreachable', async () => {
    const empty = join(scratch, 'no manager');
    mkdirSync(empty);
    const nowhere = createSystemdService({ run, uid: account.uid, home, runtimeDir: empty });
    for (const act of [
      () => nowhere.status(label),
      () => nowhere.restart(label),
      () => nowhere.stop(label),
    ]) {
      await assert.rejects(act(), (error: unknown) => {
        assert.ok(error instanceof SystemdError, String(error));
        assert.equal(error.unreachable, true, `systemctl said: ${asked.at(-1)}`);
        return true;
      });
    }
    // Asked the same way, the manager of the account answers: the failure is about the directory.
    assert.deepEqual(await service.status(label), { loaded: false });
  });

  step('install starts the daemon, and status says loaded and running with its process id', async () => {
    await service.install(plainSpec);
    const first = await started(plain.record, 1);
    assert.deepEqual(await service.status(label), { loaded: true, running: true, pid: first.pid });
    assert.equal(gone(first.pid), false);
    assert.equal(gone(first.child), false);
  });

  step(
    'the unit is a file of mode 0644 that systemd has enabled, and installedProgram reads it back',
    async () => {
      assert.equal(readFileSync(file, 'utf8'), systemdUnit(plainSpec));
      assert.equal(lstatSync(file).isFile(), true);
      assert.equal(statSync(file).mode & 0o777, 0o644);
      assert.equal(existsSync(`${file}.new`), false);
      assert.equal(lstatSync(wanted).isSymbolicLink(), true, 'wanted by default.target');
      assert.deepEqual(installedProgram(home, label), {
        node: plainSpec.node,
        entry: plainSpec.entry,
        args: ['first'],
      });
    },
  );

  step(
    'the daemon is started as the unit says, with PATH, HOME and LANG as the unit gives them',
    async (t) => {
      const first = await started(plain.record, 1);
      assert.deepEqual(first.args, ['first']);
      assert.equal(first.cwd, plainSpec.workingDirectory);
      assert.equal(first.umask, 0o077);
      assert.deepEqual(
        { path: first.path, home: first.home, lang: first.lang },
        { path: plainSpec.path, home: plainSpec.home, lang: plainSpec.lang },
      );
      const added = first.names.filter((name) => !['PATH', 'HOME', 'LANG'].includes(name));
      t.diagnostic(`what the user manager adds to the environment of the daemon: ${added.join(' ')}`);
    },
  );

  step('what the daemon prints arrives in the two output files, which only the owner can read', async () => {
    const first = await started(plain.record, 1);
    const out = join(plainSpec.outputDir, 'daemon.out.log');
    const err = join(plainSpec.outputDir, 'daemon.err.log');
    await until(
      () => existsSync(out) && existsSync(err) && readFileSync(err, 'utf8').includes(`err ${first.pid}\n`),
      10_000,
      'the daemon printed to its outputs',
    );
    assert.equal(readFileSync(out, 'utf8'), `out ${first.pid}\n`);
    assert.equal(readFileSync(err, 'utf8'), `err ${first.pid}\n`);
    assert.equal(statSync(out).mode & 0o777, 0o600);
    assert.equal(statSync(err).mode & 0o777, 0o600);
    assert.equal(statSync(plainSpec.outputDir).mode & 0o777, 0o700);
  });

  step(
    'a daemon that exits is started again after the restart delay; meanwhile the service is loaded and not running, with its exit code',
    async () => {
      const first = await started(plain.record, 1);
      process.kill(first.pid, 'SIGUSR2');
      await until(() => gone(first.pid), 10_000, 'the daemon exited');
      const exited = Date.now();
      const between = { loaded: true, running: false, lastExitCode: 7 };
      // systemd learns of the exit a moment after the process has ended.
      let found = await service.status(label);
      for (let looks = 0; looks < 20 && found.loaded && found.running; looks += 1) {
        await delay(100);
        found = await service.status(label);
      }
      assert.deepEqual(found, between);
      // What a daemon that ends by itself leaves in its control group is killed.
      await until(() => gone(first.child), 10_000, 'the child of the daemon that exited is gone');
      assert.deepEqual(await service.status(label), between);

      const second = await started(plain.record, 2, (THROTTLE_SEC + 30) * 1000);
      const waited = Date.now() - exited;
      assert.ok(waited >= (THROTTLE_SEC - 1) * 1000, `started again after ${waited} ms`);
      assert.notEqual(second.pid, first.pid);
      assert.deepEqual(await service.status(label), { loaded: true, running: true, pid: second.pid });
      // The second daemon adds to the output files of the first.
      assert.equal(
        readFileSync(join(plainSpec.outputDir, 'daemon.out.log'), 'utf8'),
        `out ${first.pid}\nout ${second.pid}\n`,
      );
    },
  );

  step(
    'stop asks the daemon to stop and resolves when it is gone; the child it left is gone as well, and the service is not loaded',
    async () => {
      const second = await started(plain.record, 2);
      const begun = Date.now();
      await service.stop(label);
      const took = Date.now() - begun;
      assert.equal(gone(second.pid), true, 'the daemon is gone when stop resolves');
      assert.equal(
        existsSync(join(plain.record, `asked-${second.pid}`)),
        true,
        'the daemon was asked to stop',
      );
      assert.ok(took >= DAEMON_STOP_MS - 50, `stop waited for the daemon: ${took} ms`);
      await until(() => gone(second.child), 10_000, 'the child the daemon left is gone');
      assert.deepEqual(await service.status(label), { loaded: false });
      assert.equal(existsSync(file), true, 'the unit stays');
      assert.equal(lstatSync(wanted).isSymbolicLink(), true, 'and stays enabled');
      // A second stop has nothing to do.
      await service.stop(label);
    },
  );

  step('start starts a service that was stopped, and leaves one that runs alone', async () => {
    // Nothing has started the daemon since it was stopped.
    assert.equal(startsIn(plain.record).length, 2);
    await service.start(label);
    const third = await started(plain.record, 3);
    assert.deepEqual(await service.status(label), { loaded: true, running: true, pid: third.pid });
    await service.start(label);
    assert.deepEqual(await service.status(label), { loaded: true, running: true, pid: third.pid });
    assert.equal(startsIn(plain.record).length, 3);
  });

  step('restart replaces the process', async () => {
    const third = await started(plain.record, 3);
    await service.restart(label);
    const fourth = await started(plain.record, 4);
    assert.notEqual(fourth.pid, third.pid);
    assert.equal(gone(third.pid), true, 'the daemon before is gone when restart resolves');
    assert.equal(existsSync(join(plain.record, `asked-${third.pid}`)), true, 'it was asked to stop');
    assert.deepEqual(await service.status(label), { loaded: true, running: true, pid: fourth.pid });
  });

  step(
    'a second install with another definition takes effect, and systemd reads every value back as it was given',
    async (t) => {
      const fourth = await started(plain.record, 4);
      mkdirSync(oddProgram);
      symlinkSync(process.execPath, oddSpec.node);
      mkdirSync(oddSpec.home);
      mkdirSync(oddSpec.workingDirectory);

      await service.install(oddSpec);

      assert.equal(gone(fourth.pid), true, 'the daemon of the definition before is gone');
      assert.equal(startsIn(plain.record).length, 4, 'and was not started again');
      const fifth = await started(odd.record, 1);
      assert.deepEqual(await service.status(label), { loaded: true, running: true, pid: fifth.pid });
      assert.deepEqual(fifth.args, oddSpec.args);
      assert.equal(fifth.cwd, oddSpec.workingDirectory);
      assert.equal(fifth.umask, 0o077);
      assert.deepEqual(
        { path: fifth.path, home: fifth.home, lang: fifth.lang },
        { path: oddSpec.path, home: oddSpec.home, lang: oddSpec.lang },
      );
      assert.equal(readFileSync(join(oddSpec.outputDir, 'daemon.out.log'), 'utf8'), `out ${fifth.pid}\n`);
      assert.equal(readFileSync(join(oddSpec.outputDir, 'daemon.err.log'), 'utf8'), `err ${fifth.pid}\n`);
      assert.equal(readFileSync(file, 'utf8'), systemdUnit(oddSpec));
      assert.equal(statSync(file).mode & 0o777, 0o644);
      assert.deepEqual(installedProgram(home, label), {
        node: oddSpec.node,
        entry: oddSpec.entry,
        args: [...oddSpec.args],
      });
      const added = fifth.names.filter((name) => !['PATH', 'HOME', 'LANG'].includes(name));
      t.diagnostic(`what the user manager adds to the environment of the daemon: ${added.join(' ')}`);
    },
  );

  step('uninstall leaves no unit and no process, and succeeds again when there is nothing', async (t) => {
    const fifth = await started(odd.record, 1);
    await service.uninstall(label);
    // The last thing an uninstall asks is that systemd forget a failure of the service.
    t.diagnostic(`what systemd answers at the end of an uninstall: ${asked.at(-1) ?? ''}`);
    assert.equal(gone(fifth.pid), true, 'the daemon is gone when uninstall resolves');
    await until(() => gone(fifth.child), 10_000, 'the child the daemon left is gone');
    assert.equal(existsSync(file), false);
    assert.equal(existsSync(`${file}.new`), false);
    assert.throws(() => lstatSync(wanted), /ENOENT/, 'systemd removed the link it had made');
    assert.equal(installedProgram(home, label), undefined);
    assert.deepEqual(await service.status(label), { loaded: false });
    const known = await run('systemctl', ['--user', 'show', '--property=LoadState', unit], runtimeEnv);
    assert.equal(known.stdout.trim(), 'LoadState=not-found');
    await service.uninstall(label);
    await assert.rejects(service.start(label), (error: unknown) => {
      assert.ok(error instanceof SystemdError && error.verb === 'unit', String(error));
      return true;
    });
    await assert.rejects(service.restart(label), (error: unknown) => {
      assert.ok(
        error instanceof SystemdError && error.verb === 'restart' && !error.unreachable,
        String(error),
      );
      return true;
    });
    assert.equal(startsIn(odd.record).length, 1, 'nothing was started');
  });

  step('logind says whether the account lingers, and answers a request to make it linger', async (t) => {
    const before = asked.length;
    const lingering = await service.lingering();
    const enabled = await service.enableLinger();
    const afterwards = await service.lingering();
    for (const call of asked.slice(before)) t.diagnostic(call);
    t.diagnostic(`lingering: ${lingering}; asked for it: ${enabled}; lingering afterwards: ${afterwards}`);
    assert.ok(lingering === undefined || typeof lingering === 'boolean');
    assert.equal(typeof enabled, 'boolean');
    // A request logind granted is in effect, and one for an account that lingers changes nothing.
    if (enabled || lingering === true) assert.equal(afterwards, true);
  });

  step(
    'the wiring of the command line reaches that user manager with its own runner, also where the environment names the runtime directory of another account',
    async (t) => {
      // What the commands of the bridge run systemctl and loginctl with: no part of this test's runner.
      const wiring = processWiring();
      assert.equal(wiring.uid, account.uid);
      const asItStands = wiring.systemd(home, process.env.XDG_RUNTIME_DIR);
      assert.deepEqual(await asItStands.status(label), { loaded: false });
      // The root of the file system is a directory of another account, as the runtime directory is
      // that a shell entered with plain su keeps: the manager of this account is asked all the same.
      if (statSync('/').uid !== account.uid) {
        const elsewhere = wiring.systemd(home, '/');
        assert.deepEqual(await elsewhere.status(label), { loaded: false });
        const lingering = await elsewhere.lingering();
        assert.ok(lingering === undefined || typeof lingering === 'boolean');
        t.diagnostic(`lingering, as the wiring of the command line is told: ${lingering}`);
      }
    },
  );
});
