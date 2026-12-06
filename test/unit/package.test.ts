import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const ROOT = join(import.meta.dirname, '..', '..');

describe('the package', () => {
  it('names the Node.js it needs, and has npm refuse to install under an older one', () => {
    const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      engines?: { node?: string };
    };
    assert.equal(manifest.engines?.node, '>=26.0.0');
    // Without this setting npm only warns, and the first command then fails with an error that
    // does not name the cause: an older Node.js cannot load a .ts file.
    const settings = readFileSync(join(ROOT, '.npmrc'), 'utf8')
      .split('\n')
      .map((line) => line.trim());
    assert.ok(settings.includes('engine-strict=true'), 'the .npmrc of the repository sets engine-strict');
  });
});
