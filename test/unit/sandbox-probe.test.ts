import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { probeSandbox } from '../../src/adapters/sandbox-probe.ts';

const PATH = '/usr/bin:/bin:/usr/sbin:/sbin';

type Call = { command: string; args: readonly string[]; path: string };

function recorder(fail: (call: Call) => unknown = () => undefined) {
  const calls: Call[] = [];
  const run = async (command: string, args: readonly string[], path: string): Promise<void> => {
    const call = { command, args, path };
    calls.push(call);
    const error = fail(call);
    if (error !== undefined) throw error;
  };
  return { calls, run };
}

/** What docs/linux.md tells a person to run: a user and PID namespace inside bubblewrap. */
const NAMESPACE_INSIDE_BUBBLEWRAP = [
  ...['--ro-bind', '/', '/', '--unshare-net', '--unshare-pid', '--proc', '/proc', '--dev', '/dev'],
  ...['--cap-drop', 'ALL', 'unshare', '--user', '--map-root-user', '--pid', '--mount', '--fork', 'true'],
];

describe('probeSandbox', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  /** A directory to use as the PATH, with shell scripts in it that stand in for the commands. */
  const commands = (scripts: Readonly<Record<string, string>>): string => {
    const bin = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-sandbox-probe-')));
    roots.push(bin);
    for (const [name, body] of Object.entries(scripts)) {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    }
    return bin;
  };

  it('runs a no-op under sandbox-exec on macOS', async () => {
    const { calls, run } = recorder();
    assert.deepEqual(await probeSandbox({ path: PATH, platform: 'darwin', run }), { ok: true });
    assert.deepEqual(calls, [
      {
        command: '/usr/bin/sandbox-exec',
        args: ['-p', '(version 1)(allow default)', '/usr/bin/true'],
        path: PATH,
      },
    ]);
  });

  it('makes a namespace inside bubblewrap and asks for socat on Linux, with the path it was given', async () => {
    const { calls, run } = recorder();
    assert.deepEqual(await probeSandbox({ path: '/opt/tools/bin:/usr/bin', platform: 'linux', run }), {
      ok: true,
    });
    assert.deepEqual(
      calls.map((call) => [call.command, call.path]),
      [
        ['bwrap', '/opt/tools/bin:/usr/bin'],
        ['socat', '/opt/tools/bin:/usr/bin'],
      ],
    );
    assert.deepEqual(
      calls.map((call) => call.args),
      [NAMESPACE_INSIDE_BUBBLEWRAP, ['-V']],
    );
  });

  it('says which part failed and how, and stops at the first failure', async () => {
    const cases: readonly (readonly [unknown, string])[] = [
      [Object.assign(new Error('spawn bwrap ENOENT'), { code: 'ENOENT' }), 'is not installed'],
      [Object.assign(new Error('Command failed'), { code: 1 }), 'exited with status 1'],
      [Object.assign(new Error('Command failed'), { code: 'EACCES' }), 'failed (EACCES)'],
      [Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM' }), 'timed out'],
      [Object.assign(new Error('Command failed'), { signal: 'SIGSEGV' }), 'was ended by SIGSEGV'],
      [new Error('Command failed: MARKER-IN-MESSAGE'), 'failed'],
      ['not an error object', 'failed'],
    ];
    for (const [error, how] of cases) {
      const { calls, run } = recorder((call) => (call.command === 'bwrap' ? error : undefined));
      assert.deepEqual(await probeSandbox({ path: PATH, platform: 'linux', run }), {
        ok: false,
        reason: `a user and PID namespace inside bubblewrap: bwrap ${how}`,
      });
      assert.equal(calls.length, 1, 'socat is not asked after bubblewrap failed');
    }
  });

  it('reports a missing socat although bubblewrap works', async () => {
    const { run } = recorder((call) =>
      call.command === 'socat'
        ? Object.assign(new Error('spawn socat ENOENT'), { code: 'ENOENT' })
        : undefined,
    );
    assert.deepEqual(await probeSandbox({ path: PATH, platform: 'linux', run }), {
      ok: false,
      reason: 'socat: socat is not installed',
    });
  });

  it('never puts the output of a command into the reason', async () => {
    const error = Object.assign(new Error('Command failed: bwrap\nbwrap: MARKER-IN-OUTPUT'), {
      code: 1,
      stderr: 'bwrap: MARKER-IN-OUTPUT',
    });
    const { run } = recorder(() => error);
    const check = await probeSandbox({ path: PATH, platform: 'linux', run });
    assert.equal(JSON.stringify(check).includes('MARKER'), false);
  });

  it('knows no sandbox for other platforms, including a name that is a property of every object', async () => {
    for (const platform of ['win32', 'freebsd', 'constructor', 'toString'] as const) {
      const { calls, run } = recorder();
      assert.deepEqual(await probeSandbox({ path: PATH, platform: platform as NodeJS.Platform, run }), {
        ok: false,
        reason: `no sandbox is known for ${platform}`,
      });
      assert.deepEqual(calls, []);
    }
  });

  it('hands the commands it runs their arguments, the path it was given, and nothing of its own environment', {
    timeout: 30_000,
  }, async () => {
    // Each stand-in writes down, next to itself, the environment and the arguments it was started with.
    const record = '/usr/bin/env > "$0.env"\nprintf \'%s\\n\' "$@" > "$0.args"';
    const bin = commands({ bwrap: record, socat: record });
    process.env.BRIDGE_PROBE_TEST_MARKER = 'leak';
    try {
      assert.deepEqual(await probeSandbox({ path: bin, platform: 'linux' }), { ok: true });
    } finally {
      delete process.env.BRIDGE_PROBE_TEST_MARKER;
    }
    const lines = (file: string): string[] =>
      readFileSync(join(bin, file), 'utf8')
        .split('\n')
        .filter((line) => line !== '');
    assert.deepEqual(lines('bwrap.args'), NAMESPACE_INSIDE_BUBBLEWRAP);
    assert.deepEqual(lines('socat.args'), ['-V']);
    for (const name of ['bwrap', 'socat']) {
      const env = new Map(
        lines(`${name}.env`).map((line) => [
          line.slice(0, line.indexOf('=')),
          line.slice(line.indexOf('=') + 1),
        ]),
      );
      assert.equal(env.get('PATH'), bin);
      assert.equal(env.get('LANG'), 'C');
      // Whatever else is there, the shell that ran the stand-in put it there itself.
      for (const key of env.keys()) {
        assert.ok(
          ['PATH', 'LANG', 'PWD', 'OLDPWD', 'SHLVL', '_'].includes(key),
          `the command was handed ${key}`,
        );
      }
    }
  });

  it('gives a command its time and no more, also one that does not end when it is asked to', {
    timeout: 30_000,
  }, async () => {
    // Asked to end, this one runs on for its ten seconds and then ends well.
    const bin = commands({ bwrap: "trap '' TERM\nexec /bin/sleep 10", socat: 'exit 0' });
    const began = performance.now();
    assert.deepEqual(await probeSandbox({ path: bin, platform: 'linux', timeoutMs: 300 }), {
      ok: false,
      reason: 'a user and PID namespace inside bubblewrap: bwrap timed out',
    });
    assert.ok(performance.now() - began < 5000, 'the answer came when the time was up');
  });

  it('answers no when a command it found fails or cannot be run', { timeout: 30_000 }, async () => {
    const failing = commands({ bwrap: 'echo MARKER-IN-OUTPUT >&2\nexit 3', socat: 'exit 0' });
    assert.deepEqual(await probeSandbox({ path: failing, platform: 'linux' }), {
      ok: false,
      reason: 'a user and PID namespace inside bubblewrap: bwrap exited with status 3',
    });
    const withoutSocat = commands({ bwrap: 'exit 0' });
    assert.deepEqual(await probeSandbox({ path: withoutSocat, platform: 'linux' }), {
      ok: false,
      reason: 'socat: socat is not installed',
    });
    const notRunnable = commands({ bwrap: 'exit 0', socat: 'exit 0' });
    chmodSync(join(notRunnable, 'bwrap'), 0o644);
    assert.deepEqual(await probeSandbox({ path: notRunnable, platform: 'linux' }), {
      ok: false,
      reason: 'a user and PID namespace inside bubblewrap: bwrap failed (EACCES)',
    });
  });

  it('finds a working sandbox on this machine where one is required', {
    skip:
      process.platform === 'darwin' || process.env.BRIDGE_REQUIRE_SANDBOX === '1'
        ? false
        : 'the sandbox is optional here',
    timeout: 30_000,
  }, async () => {
    assert.deepEqual(await probeSandbox({ path: PATH }), { ok: true });
  });

  it('answers no, without rejecting, when the programs are not on the path', {
    timeout: 30_000,
  }, async () => {
    const check = await probeSandbox({ path: '/nonexistent-directory', platform: 'linux' });
    assert.deepEqual(check, {
      ok: false,
      reason: 'a user and PID namespace inside bubblewrap: bwrap is not installed',
    });
  });
});
