import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { accessSync, constants, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { claudeBinaryPath, codexBinaryPath, installedVersion } from '../../src/adapters/binaries.ts';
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
  it('finds an executable Claude Code binary that matches the Agent SDK version', () => {
    const binary = claudeBinaryPath();
    assert.doesNotThrow(() => accessSync(binary, constants.X_OK));
    // SDK 0.3.N bundles Claude Code 2.1.N.
    const patch = installedVersion('@anthropic-ai/claude-agent-sdk').split('.')[2];
    assert.match(version(binary), new RegExp(`^2\\.1\\.${patch}\\b`));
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
