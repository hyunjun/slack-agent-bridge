import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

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

describe('probeSandbox', () => {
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
    const bwrap = calls[0]?.args ?? [];
    assert.ok(bwrap.includes('--unshare-pid') && bwrap.includes('--unshare-net'));
    assert.deepEqual(bwrap.slice(bwrap.indexOf('unshare')), [
      'unshare',
      '--user',
      '--map-root-user',
      '--pid',
      '--mount',
      '--fork',
      'true',
    ]);
  });

  it('says which part failed and how, and stops at the first failure', async () => {
    const cases: readonly (readonly [unknown, string])[] = [
      [Object.assign(new Error('spawn bwrap ENOENT'), { code: 'ENOENT' }), 'is not installed'],
      [Object.assign(new Error('Command failed'), { code: 1 }), 'exited with status 1'],
      [Object.assign(new Error('Command failed'), { code: 'EACCES' }), 'failed (EACCES)'],
      [Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM' }), 'timed out'],
      [Object.assign(new Error('Command failed'), { signal: 'SIGSEGV' }), 'was ended by SIGSEGV'],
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
