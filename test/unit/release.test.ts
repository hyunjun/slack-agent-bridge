import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, {
  closeSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { bridgeVersion, isCommitId, RELEASE_FILE, readRelease, writeRelease } from '../../src/release.ts';

const SHA = '0123456789abcdef0123456789abcdef01234567';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bridge-release-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** What can stand in the place of a file and never gives its content, or never stops giving it. */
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
 * The release and the version of a directory, asked in a process of its own with a time limit.
 * A reader that waits for a file ends with that process, and the test fails instead of holding
 * the suite for ever.
 */
function readElsewhere(root: string): { release: unknown; version: string } {
  const script = [
    `import { bridgeVersion, readRelease } from ${JSON.stringify(new URL('../../src/release.ts', import.meta.url).href)};`,
    'const [root] = process.argv.slice(1);',
    'process.stdout.write(JSON.stringify({ release: readRelease(root) ?? null, version: bridgeVersion(root) }));',
  ].join('\n');
  const output = execFileSync(process.execPath, ['--input-type=module', '--eval', script, root], {
    env: { PATH: '/usr/bin:/bin' },
    encoding: 'utf8',
    timeout: 20_000,
    killSignal: 'SIGKILL',
  });
  return JSON.parse(output);
}

/**
 * Writes a release with `writeRelease` in a process of its own with a time limit. A writer that
 * waits for what stands under a name ends with that process, and the test fails instead of
 * holding the suite for ever.
 */
function writeElsewhere(root: string, release: { sha: string; createdAt: string }): void {
  const script = [
    `import { writeRelease } from ${JSON.stringify(new URL('../../src/release.ts', import.meta.url).href)};`,
    'const [root, release] = process.argv.slice(1);',
    'writeRelease(root, JSON.parse(release));',
  ].join('\n');
  execFileSync(process.execPath, ['--input-type=module', '--eval', script, root, JSON.stringify(release)], {
    env: { PATH: '/usr/bin:/bin' },
    encoding: 'utf8',
    timeout: 20_000,
    killSignal: 'SIGKILL',
  });
}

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

  it('does not wait for a named pipe under the name it writes beside the file: the pipe is removed, not opened', () => {
    execFileSync('mkfifo', [join(dir, 'RELEASE.tmp')], { env: { PATH: '/usr/bin:/bin' } });
    writeElsewhere(dir, { sha: SHA, createdAt: '2026-01-01T00:00:00.000Z' });
    assert.deepEqual(readRelease(dir), { sha: SHA, createdAt: '2026-01-01T00:00:00.000Z' });
    assert.equal(lstatSync(join(dir, RELEASE_FILE)).isFile(), true);
    assert.deepEqual(readdirSync(dir), [RELEASE_FILE]);
  });

  it('writes through no link that stands under the name it writes beside the file', () => {
    const elsewhere = join(dir, 'elsewhere');
    writeFileSync(elsewhere, 'kept');
    symlinkSync(elsewhere, join(dir, 'RELEASE.tmp'));
    writeRelease(dir, { sha: SHA, createdAt: '2026-01-01T00:00:00.000Z' });
    assert.equal(readFileSync(elsewhere, 'utf8'), 'kept');
    assert.equal(
      lstatSync(join(dir, RELEASE_FILE)).isFile(),
      true,
      'the file is one of its own, not the link',
    );
    assert.deepEqual(readRelease(dir), { sha: SHA, createdAt: '2026-01-01T00:00:00.000Z' });
    assert.deepEqual(readdirSync(dir).sort(), [RELEASE_FILE, 'elsewhere']);
  });

  it('replaces what a deploy that was cut off left under the name it writes beside the file', () => {
    writeFileSync(join(dir, 'RELEASE.tmp'), '{"sha":"0123');
    writeRelease(dir, { sha: SHA, createdAt: '2026-01-01T00:00:00.000Z' });
    assert.deepEqual(readRelease(dir), { sha: SHA, createdAt: '2026-01-01T00:00:00.000Z' });
    assert.deepEqual(readdirSync(dir), [RELEASE_FILE]);
  });

  it('makes the file it writes beside the RELEASE file exclusively: what takes that name once it was removed is not written into', () => {
    const temporary = join(dir, 'RELEASE.tmp');
    const elsewhere = join(dir, 'elsewhere');
    writeFileSync(elsewhere, 'kept');
    // Somebody puts a link under the name between its removal and the making of the file.
    const remove = fs.rmSync;
    let taken = false;
    const watched = mock.method(fs, 'rmSync', ((path: fs.PathLike, options?: fs.RmOptions) => {
      remove(path, options);
      if (path === temporary && !taken) {
        taken = true;
        symlinkSync(elsewhere, temporary);
      }
    }) as typeof fs.rmSync);
    syncBuiltinESMExports();
    try {
      assert.throws(() => writeRelease(dir, { sha: SHA, createdAt: '2026-01-01T00:00:00.000Z' }), {
        code: 'EEXIST',
      });
    } finally {
      watched.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(taken, true, 'the name was taken inside the window');
    assert.equal(readFileSync(elsewhere, 'utf8'), 'kept');
    assert.equal(readRelease(dir), undefined, 'no release was written');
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

  it('throws with a code of the system for a directory under the name it writes beside the file, and leaves it', () => {
    mkdirSync(join(dir, 'RELEASE.tmp'));
    assert.throws(
      () => writeRelease(dir, { sha: SHA, createdAt: '2026-01-01T00:00:00.000Z' }),
      (error: NodeJS.ErrnoException) => /^(?:ERR_FS_)?EISDIR$/.test(error.code ?? ''),
    );
    assert.deepEqual(readdirSync(dir), ['RELEASE.tmp']);
    assert.equal(readRelease(dir), undefined);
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

  for (const [name, put] of ENDLESS) {
    it(`does not wait for ${name} in the place of the RELEASE file, and reads no release from it`, () => {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '0.1.0' }));
      put(join(dir, RELEASE_FILE));
      assert.deepEqual(readElsewhere(dir), { release: null, version: '0.1.0+dev' });
    });

    it(`does not wait for ${name} in the place of package.json, and still names a version`, () => {
      writeRelease(dir, { sha: SHA, createdAt: '2026-01-01T00:00:00.000Z' });
      put(join(dir, 'package.json'));
      assert.deepEqual(readElsewhere(dir), {
        release: { sha: SHA, createdAt: '2026-01-01T00:00:00.000Z' },
        version: '0.0.0+0123456',
      });
    });
  }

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
