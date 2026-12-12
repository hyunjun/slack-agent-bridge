/**
 * Whether a release reads a configuration of both chat services (`readsBothChatServices` of
 * `src/release.ts`): the judgement a deploy makes of the release it would go back to, by the
 * version its package gives itself. And the mark itself: the package of this repository gives
 * itself one version in every place that holds it, and that version is the one from which a
 * release reads both or a later one. Everything else about a release is held by
 * `test/unit/release.test.ts`.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { CHAT_SERVICES, parseConfig } from '../../src/config.ts';
import { bridgeVersion, READS_BOTH_FROM, readsBothChatServices, writeRelease } from '../../src/release.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const SHA = '0123456789abcdef0123456789abcdef01234567';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bridge-release-both-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A directory whose package gives itself a version. */
function packageOf(version: unknown): string {
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'slack-agent-bridge', version }));
  return dir;
}

describe('readsBothChatServices', () => {
  it('says yes of a package whose version is the one from which a release reads both, or a later one, by its three numbers', () => {
    assert.equal(READS_BOTH_FROM, '0.1.0');
    for (const version of [
      '0.1.0',
      '0.1.1',
      '0.1.10',
      '0.2.0',
      '0.10.0',
      '1.0.0',
      '1.0.0+build.5',
      '0.1.0+0123456',
      '2.0.1',
      '10.0.0',
      '123456789.0.0',
    ]) {
      assert.equal(readsBothChatServices(packageOf(version)), true, version);
    }
  });

  it('says no of a package whose version is an earlier one', () => {
    for (const version of ['0.0.0', '0.0.1', '0.0.9', '0.0.99', '0.0.100', '0.0.0+0123456']) {
      assert.equal(readsBothChatServices(packageOf(version)), false, version);
    }
  });

  it('compares the numbers as numbers, each in its place', () => {
    assert.equal(readsBothChatServices(packageOf('0.9.0')), true, 'nine is more than one');
    assert.equal(
      readsBothChatServices(packageOf('0.010.0')),
      true,
      'ten is more than one, also where it is written with a nought in front',
    );
    assert.equal(
      readsBothChatServices(packageOf('0.0.10')),
      false,
      'the last number does not count for the middle one',
    );
    assert.equal(readsBothChatServices(packageOf('1.0.0')), true, 'the first number counts first');
  });

  it('says no where the version is no three numbers, with or without a build behind a plus sign: a release that cannot be told is not gone back to with both sections', () => {
    const unsaid: readonly unknown[] = [
      '',
      '0.1',
      '1',
      'v0.1.0',
      '0.1.0-rc.1',
      '0.1.0-0',
      '1.0.0-beta',
      '0.1.0.0',
      ' 0.1.0',
      '0.1.0 ',
      '0.1.0\n',
      '0.1.x',
      'latest',
      '0.-1.0',
      '0.1.0+',
      '0.1.0+a b',
      '1234567890.0.0',
      7,
      0.1,
      null,
      ['0.1.0'],
      { major: 0, minor: 1, patch: 0 },
    ];
    for (const version of unsaid) {
      assert.equal(readsBothChatServices(packageOf(version)), false, JSON.stringify(version));
    }
  });

  it('says no where there is no package to read: no directory, no file, no JSON, no version', () => {
    assert.equal(readsBothChatServices(join(dir, 'missing')), false, 'a directory that is not there');
    assert.equal(readsBothChatServices(dir), false, 'no package.json');
    for (const content of ['', '{', '[]', 'null', '"0.1.0"', JSON.stringify({ name: 'x' })]) {
      writeFileSync(join(dir, 'package.json'), content);
      assert.equal(readsBothChatServices(dir), false, content);
    }
    rmSync(join(dir, 'package.json'));
    mkdirSync(join(dir, 'package.json'));
    assert.equal(readsBothChatServices(dir), false, 'a directory in its place');
  });

  it('judges the package and not the commit: a release and a working copy of one version are judged alike', () => {
    packageOf('0.1.0');
    assert.equal(readsBothChatServices(dir), true);
    writeRelease(dir, { sha: SHA, createdAt: '2026-01-01T00:00:00.000Z' });
    assert.equal(bridgeVersion(dir), '0.1.0+0123456');
    assert.equal(readsBothChatServices(dir), true);
    packageOf('0.0.0');
    assert.equal(readsBothChatServices(dir), false);
  });

  it('follows a link to a release, as the link a deploy points at the current one', () => {
    packageOf('0.1.0');
    const link = join(dir, 'current');
    symlinkSync(dir, link);
    assert.equal(readsBothChatServices(link), true);
  });

  it('never waits for what stands in the place of package.json: a named pipe is no package', () => {
    execFileSync('mkfifo', [join(dir, 'package.json')], { env: { PATH: '/usr/bin:/bin' } });
    // Asked in a process of its own with a time limit: a reader that waited would end with it.
    const script = [
      `import { readsBothChatServices } from ${JSON.stringify(new URL('../../src/release.ts', import.meta.url).href)};`,
      'process.stdout.write(JSON.stringify({ reads: readsBothChatServices(process.argv[1]) }));',
    ].join('\n');
    const output = execFileSync(process.execPath, ['--input-type=module', '--eval', script, dir], {
      env: { PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
      timeout: 20_000,
      killSignal: 'SIGKILL',
    });
    assert.deepEqual(JSON.parse(output), { reads: false });
  });
});

describe('the version of this package', () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version?: unknown };
  const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8')) as {
    version?: unknown;
    packages?: Record<string, { version?: unknown }>;
  };

  it('is one version of three numbers, the same in package.json and in the two places of package-lock.json', () => {
    assert.match(String(manifest.version), /^\d+\.\d+\.\d+$/);
    assert.equal(lock.version, manifest.version);
    assert.equal(lock.packages?.['']?.version, manifest.version);
  });

  it('is the one from which a release reads a configuration of both chat services, or a later one, and never an earlier one', () => {
    const numbers = (version: unknown): number[] => String(version).split('.').map(Number);
    const [has, needs] = [numbers(manifest.version), numbers(READS_BOTH_FROM)];
    const differs = needs.findIndex((needed, place) => has[place] !== needed);
    assert.ok(
      differs === -1 || (has[differs] ?? 0) > (needs[differs] ?? 0),
      `${manifest.version} is earlier than ${READS_BOTH_FROM}`,
    );
  });

  it('is told by the judgement of this working copy, whose reader takes both sections: the mark says what the code does', () => {
    assert.equal(readsBothChatServices(ROOT), true);
    assert.ok(bridgeVersion(ROOT).startsWith(`${manifest.version}+`), bridgeVersion(ROOT));
    const both = {
      machine: { name: 'mbp' },
      slack: { teamId: 'T0000000001', ownerUserId: 'U0000000001' },
      discord: {
        guildId: '100000000000000001',
        channelId: '100000000000000002',
        ownerUserId: '100000000000000003',
        applicationId: '100000000000000004',
      },
      defaults: { agent: 'claude', project: 'scratch' },
      projects: { scratch: { path: '~/agent-scratch' } },
      agents: { claude: { model: 'test-model', region: 'us-east-1' } },
    };
    assert.doesNotThrow(() => parseConfig(both, { home: '/Users/you' }, CHAT_SERVICES));
  });
});
