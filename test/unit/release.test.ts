import assert from 'node:assert/strict';
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { bridgeVersion, isCommitId, RELEASE_FILE, readRelease, writeRelease } from '../../src/release.ts';

const SHA = '0123456789abcdef0123456789abcdef01234567';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bridge-release-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('release', () => {
  it('knows a full commit id from everything else', () => {
    assert.equal(isCommitId(SHA), true);
    for (const other of [
      SHA.slice(1),
      `${SHA}0`,
      SHA.toUpperCase(),
      `${SHA.slice(0, 39)}g`,
      '',
      7,
      null,
      undefined,
      [SHA],
    ]) {
      assert.equal(isCommitId(other), false, String(other));
    }
  });

  it('reads back the release it wrote and leaves nothing else in the directory', () => {
    writeRelease(dir, { sha: SHA, createdAt: '2026-01-01T00:00:00.000Z' });
    assert.deepEqual(readRelease(dir), { sha: SHA, createdAt: '2026-01-01T00:00:00.000Z' });
    assert.deepEqual(readdirSync(dir), [RELEASE_FILE]);
    assert.equal(readFileSync(join(dir, RELEASE_FILE), 'utf8').endsWith('\n'), true);
  });

  it('names its file RELEASE and writes the commit and the time into it, and nothing else', () => {
    assert.equal(RELEASE_FILE, 'RELEASE');
    const more = { sha: SHA, createdAt: '2026-01-01T00:00:00.000Z', builtBy: 'somebody', extra: { a: 1 } };
    writeRelease(dir, more);
    assert.equal(
      readFileSync(join(dir, 'RELEASE'), 'utf8'),
      `{"sha":"${SHA}","createdAt":"2026-01-01T00:00:00.000Z"}\n`,
    );
    writeFileSync(join(dir, 'RELEASE'), JSON.stringify(more));
    assert.deepEqual(readRelease(dir), { sha: SHA, createdAt: '2026-01-01T00:00:00.000Z' });
  });

  it('puts a new file in the place of the old one and never writes into it', () => {
    const other = SHA.split('').reverse().join('');
    writeRelease(dir, { sha: SHA, createdAt: '2026-01-01T00:00:00.000Z' });
    // A reader that has opened the file goes on reading the file it opened, whole.
    const opened = openSync(join(dir, RELEASE_FILE), 'r');
    try {
      writeRelease(dir, { sha: other, createdAt: 'a time that is longer than the one before it' });
      assert.deepEqual(JSON.parse(readFileSync(opened, 'utf8')), {
        sha: SHA,
        createdAt: '2026-01-01T00:00:00.000Z',
      });
    } finally {
      closeSync(opened);
    }
    assert.deepEqual(readRelease(dir), {
      sha: other,
      createdAt: 'a time that is longer than the one before it',
    });
    assert.deepEqual(readdirSync(dir), [RELEASE_FILE]);
  });

  it('refuses to write a release that names no full commit id', () => {
    assert.throws(
      () => writeRelease(dir, { sha: 'abc1234', createdAt: '2026-01-01T00:00:00.000Z' }),
      TypeError,
    );
    assert.deepEqual(readdirSync(dir), []);
  });

  it('says so by throwing when the file cannot be written', () => {
    assert.throws(() =>
      writeRelease(join(dir, 'missing'), { sha: SHA, createdAt: '2026-01-01T00:00:00.000Z' }),
    );
  });

  it('takes any text that is not empty for the time of a release, and hands it on as it is', () => {
    for (const createdAt of ['2026-01-01T00:00:00.000Z', 'no time at all', ' ']) {
      writeRelease(dir, { sha: SHA, createdAt });
      assert.deepEqual(readRelease(dir), { sha: SHA, createdAt });
    }
  });

  it('reads no release from a file that was cut off, or where no file stands', () => {
    const whole = JSON.stringify({ sha: SHA, createdAt: '2026-01-01T00:00:00.000Z' });
    for (let length = 0; length < whole.length; length += 7) {
      writeFileSync(join(dir, RELEASE_FILE), whole.slice(0, length));
      assert.equal(readRelease(dir), undefined, whole.slice(0, length));
    }
    rmSync(join(dir, RELEASE_FILE));
    mkdirSync(join(dir, RELEASE_FILE));
    assert.equal(readRelease(dir), undefined, 'a directory');
    rmSync(join(dir, RELEASE_FILE), { recursive: true });
    symlinkSync(join(dir, 'nowhere'), join(dir, RELEASE_FILE));
    assert.equal(readRelease(dir), undefined, 'a link that leads nowhere');
    assert.equal(readRelease(join(dir, 'missing')), undefined, 'a directory that is not there');
    assert.equal(bridgeVersion(join(dir, 'missing')), '0.0.0+dev');
  });

  it('reads no release from a directory without the file or with one it cannot trust', () => {
    assert.equal(readRelease(dir), undefined);
    const broken: readonly string[] = [
      '',
      '{',
      '[]',
      'null',
      JSON.stringify({ sha: 'abc1234', createdAt: '2026-01-01T00:00:00.000Z' }),
      JSON.stringify({ sha: SHA }),
      JSON.stringify({ sha: SHA, createdAt: '' }),
      JSON.stringify({ sha: SHA, createdAt: 7 }),
    ];
    for (const content of broken) {
      writeFileSync(join(dir, RELEASE_FILE), content);
      assert.equal(readRelease(dir), undefined, content);
    }
  });

  it('calls a release by its package version and commit, and a working copy by `dev`', () => {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '0.1.0' }));
    assert.equal(bridgeVersion(dir), '0.1.0+dev');
    writeRelease(dir, { sha: SHA, createdAt: '2026-01-01T00:00:00.000Z' });
    assert.equal(bridgeVersion(dir), '0.1.0+0123456');
  });

  it('still names a version when the package cannot be read or gives itself no usable one', () => {
    assert.equal(bridgeVersion(dir), '0.0.0+dev');
    for (const content of [
      '{',
      '[]',
      'null',
      JSON.stringify({ version: 7 }),
      JSON.stringify({ version: 'a b\nc' }),
      JSON.stringify({ version: '' }),
      JSON.stringify({ version: ['1.2.3'] }),
      JSON.stringify({ version: '1.2.3\n' }),
      JSON.stringify({ version: ' 1.2.3' }),
      JSON.stringify({ version: '<@U0000000001>' }),
      JSON.stringify({ version: '1'.repeat(41) }),
    ]) {
      writeFileSync(join(dir, 'package.json'), content);
      assert.equal(bridgeVersion(dir), '0.0.0+dev', content);
    }
  });

  it('takes a version of up to forty of the characters a version has', () => {
    for (const version of ['1.2.3', '1.2.3-rc.1+build.5', 'v2', '1'.repeat(40)]) {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ version }));
      assert.equal(bridgeVersion(dir), `${version}+dev`);
    }
  });
});
