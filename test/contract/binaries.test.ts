import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import {
  claudeBinaryPath,
  codexBinaryPath,
  installedVersion,
  pinnedClaudeCodeVersion,
} from '../../src/adapters/binaries.ts';
import { buildChildEnv } from '../../src/adapters/env.ts';

// The pinned agent binaries must exist for this platform and report the pinned versions.
// This is what proves that package-lock.json carries the right platform packages on each CI runner.

const scratch = mkdtempSync(join(tmpdir(), 'bridge-binaries-'));
mkdirSync(join(scratch, 'claude-home'));
mkdirSync(join(scratch, 'codex-home'));
after(() => rmSync(scratch, { recursive: true, force: true }));

const env = buildChildEnv(
  { path: '/usr/bin:/bin', home: scratch, tmpdir: scratch },
  { CLAUDE_CONFIG_DIR: join(scratch, 'claude-home'), CODEX_HOME: join(scratch, 'codex-home') },
);

function version(binary: string): string {
  return execFileSync(binary, ['--version'], { env, encoding: 'utf8', timeout: 30_000 }).trim();
}

describe('pinned agent binaries', () => {
  it('finds an executable Claude Code binary of the version the Agent SDK says it bundles', () => {
    const binary = claudeBinaryPath();
    assert.doesNotThrow(() => accessSync(binary, constants.X_OK));
    // The binary prints its version and its name: "2.1.336 (Claude Code)".
    assert.equal(version(binary).split(' ')[0], pinnedClaudeCodeVersion());
  });

  it('finds an executable Codex binary that matches the pinned package version', () => {
    const binary = codexBinaryPath();
    assert.doesNotThrow(() => accessSync(binary, constants.X_OK));
    const pinned = installedVersion('@openai/codex');
    assert.ok(version(binary).includes(pinned), `expected ${pinned}`);
  });

  it('rejects platforms without a pinned Codex binary', () => {
    assert.throws(() => codexBinaryPath('sunos', 'x64'), /no pinned Codex binary for sunos-x64/);
  });
});

describe('installedVersion', () => {
  const NAME = 'pinned-package';
  let made = 0;

  /**
   * A directory with a `node_modules` of its own that holds the directory of one package, below
   * the scratch directory of these tests: nothing is put into the `node_modules` of the bridge.
   */
  function installation(): { root: string; manifest: string } {
    made += 1;
    const root = join(scratch, `installation-${made}`);
    mkdirSync(join(root, 'node_modules', NAME), { recursive: true });
    return { root, manifest: join(root, 'node_modules', NAME, 'package.json') };
  }

  /** What can stand in the place of the file and never gives its content, or never stops giving it. */
  const ENDLESS: readonly (readonly [name: string, put: (path: string) => void])[] = [
    [
      'a named pipe',
      (path) => {
        execFileSync('mkfifo', [path], { env: { PATH: '/usr/bin:/bin' } });
      },
    ],
    ['a link to a device that never ends', (path) => symlinkSync('/dev/zero', path)],
  ];

  /**
   * What `installedVersion` makes of a package, asked in a process of its own with a time limit.
   * A reader that waits for the file ends with that process, and the test fails instead of
   * holding the suite for ever.
   */
  function versionElsewhere(name: string, from: string): { threw: string } | { returned: unknown } {
    const script = [
      `import { installedVersion } from ${JSON.stringify(new URL('../../src/adapters/binaries.ts', import.meta.url).href)};`,
      'const [name, from] = process.argv.slice(1);',
      'let outcome;',
      'try {',
      '  outcome = { returned: installedVersion(name, from) };',
      '} catch (error) {',
      '  outcome = { threw: error.message };',
      '}',
      'process.stdout.write(JSON.stringify(outcome));',
    ].join('\n');
    const output = execFileSync(process.execPath, ['--input-type=module', '--eval', script, name, from], {
      env: { PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
      timeout: 20_000,
      killSignal: 'SIGKILL',
    });
    return JSON.parse(output);
  }

  it('reads the version of the package that is found from the directory it is given, the way Node looks up node_modules', () => {
    const { root, manifest } = installation();
    writeFileSync(manifest, JSON.stringify({ name: NAME, version: '1.2.3' }));
    assert.equal(installedVersion(NAME, root), '1.2.3');
    mkdirSync(join(root, 'src', 'adapters'), { recursive: true });
    assert.equal(installedVersion(NAME, join(root, 'src', 'adapters')), '1.2.3');
    assert.deepEqual(versionElsewhere(NAME, root), { returned: '1.2.3' });
  });

  it('looks from its own directory when it is given none: the packages of the bridge', () => {
    const pinned: unknown = JSON.parse(
      readFileSync(new URL('../../node_modules/@openai/codex/package.json', import.meta.url), 'utf8'),
    );
    assert.equal(installedVersion('@openai/codex'), (pinned as { version?: unknown }).version);
    assert.throws(() => installedVersion(NAME), /^Error: pinned-package is not installed$/);
  });

  it('throws the error of the system for a package.json the account may not read', {
    skip: process.getuid?.() === 0 ? 'the superuser can read anything' : false,
  }, () => {
    const { root, manifest } = installation();
    writeFileSync(manifest, JSON.stringify({ name: NAME, version: '1.2.3' }));
    chmodSync(manifest, 0o000);
    assert.throws(() => installedVersion(NAME, root), { code: 'EACCES' });
  });

  for (const [name, put] of ENDLESS) {
    it(`does not wait for ${name} in the place of the package.json of a package, and throws as for a file that cannot be read`, () => {
      const { root, manifest } = installation();
      put(manifest);
      assert.deepEqual(versionElsewhere(NAME, root), { threw: `${manifest} is not a regular file` });
    });
  }
});

describe('pinnedClaudeCodeVersion', () => {
  it('is the version of Claude Code that the package.json of the installed Agent SDK names', () => {
    const manifest: unknown = JSON.parse(
      readFileSync(
        new URL('../../node_modules/@anthropic-ai/claude-agent-sdk/package.json', import.meta.url),
        'utf8',
      ),
    );
    const named = (manifest as { claudeCodeVersion?: unknown }).claudeCodeVersion;
    assert.equal(pinnedClaudeCodeVersion(), named);
    assert.match(pinnedClaudeCodeVersion(), /^\d+\.\d+\.\d+/);
  });

  it('reads the field of a manifest it is handed, and not the version of the SDK itself', () => {
    for (const named of ['2.1.336', '10.0.0', '3.0.0-beta.2', '2.1.336+build.7', '0.0.1-rc1+sha.1a2b3c4']) {
      assert.equal(pinnedClaudeCodeVersion({ version: '0.3.336', claudeCodeVersion: named }), named);
    }
  });

  it('throws when the manifest names no version of Claude Code', () => {
    /** A field that an object only inherits is not a field of the manifest. */
    const inherited: unknown = Object.create({ claudeCodeVersion: '2.1.336' });
    const manifests: readonly unknown[] = [
      {},
      { version: '0.3.336' },
      { claudeCodeVersion: undefined },
      { claudeCodeVersion: null },
      { claudeCodeVersion: 2.1 },
      { claudeCodeVersion: ['2.1.336'] },
      { claudeCodeVersion: { major: 2 } },
      { claudeCodeVersion: '' },
      { claudeCodeVersion: 'latest' },
      { claudeCodeVersion: '2.1' },
      { claudeCodeVersion: '2.1.x' },
      { claudeCodeVersion: 'v2.1.336' },
      { claudeCodeVersion: '^2.1.336' },
      { claudeCodeVersion: '2.1.336 (Claude Code)' },
      { claudeCodeVersion: ' 2.1.336' },
      { claudeCodeVersion: '2.1.336\n' },
      { claudeCodeVersion: '2.1.336-' },
      { claudeCodeVersion: '2.1.336.7' },
      inherited,
      null,
      'a manifest',
      7,
      [],
    ];
    for (const manifest of manifests) {
      assert.throws(
        () => pinnedClaudeCodeVersion(manifest),
        /^Error: the Agent SDK does not name the version of Claude Code it bundles$/,
        JSON.stringify(manifest),
      );
    }
  });
});
