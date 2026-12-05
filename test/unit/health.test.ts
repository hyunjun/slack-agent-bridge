import assert from 'node:assert/strict';
import {
  chmodSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { type Health, healthFile, readHealth, removeHealth, writeHealth } from '../../src/health.ts';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bridge-health-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const health = (fields: Partial<Health> = {}): Health => ({
  pid: 4242,
  version: '0.1.0+abc1234',
  startedAt: '2026-01-01T00:00:00.000Z',
  state: 'connected',
  updatedAt: '2026-01-01T00:00:05.000Z',
  ...fields,
});

describe('the health file', () => {
  it('lives in the state directory', () => {
    assert.equal(healthFile('/state'), '/state/health.json');
  });

  it('reads back what was written, and only the owner can read the file', () => {
    const file = healthFile(dir);
    writeHealth(file, health({ sandbox: 'bubblewrap: bwrap is not installed' }));
    assert.deepEqual(readHealth(file), health({ sandbox: 'bubblewrap: bwrap is not installed' }));
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(readFileSync(file, 'utf8').endsWith('\n'), true);
  });

  it('replaces the file as a whole and leaves nothing beside it', () => {
    const file = healthFile(dir);
    writeHealth(file, health({ state: 'starting' }));
    writeHealth(file, health({ state: 'stopping' }));
    assert.equal(readHealth(file)?.state, 'stopping');
    assert.deepEqual(readdirSync(dir), ['health.json']);
  });

  it('puts a new file in the place of the old one and never writes into it', () => {
    const file = healthFile(dir);
    writeHealth(file, health({ state: 'starting' }));
    // A reader that has opened the file goes on reading the file it opened, whole.
    const opened = openSync(file, 'r');
    try {
      writeHealth(file, health({ state: 'connected', sandbox: 'a reason long enough to change the length' }));
      assert.deepEqual(JSON.parse(readFileSync(opened, 'utf8')), health({ state: 'starting' }));
    } finally {
      closeSync(opened);
    }
    assert.equal(readHealth(file)?.state, 'connected');
    assert.equal(statSync(file).mode & 0o777, 0o600);
  });

  it('writes beside the file under a name of its own process, so two daemons do not write into one file', () => {
    const file = healthFile(dir);
    // What a daemon with another process id left when it was cut off in the middle.
    writeFileSync(`${file}.4243.tmp`, '{"pid":4243,"vers');
    writeHealth(file, health({ pid: 4242 }));
    assert.deepEqual(readHealth(file), health({ pid: 4242 }));
    assert.deepEqual(readdirSync(dir).sort(), ['health.json', 'health.json.4243.tmp']);
    assert.equal(readFileSync(`${file}.4243.tmp`, 'utf8'), '{"pid":4243,"vers');
  });

  it('says so by throwing when the file cannot be written', () => {
    assert.throws(() => writeHealth(join(dir, 'missing', 'health.json'), health()));
  });

  it('leaves nothing beside the file when it cannot be put in place', () => {
    const file = healthFile(dir);
    // A directory that is not empty stands where the file belongs: nothing can take its place.
    mkdirSync(file);
    writeFileSync(join(file, 'in the way'), '');
    assert.throws(() => writeHealth(file, health()));
    assert.deepEqual(readdirSync(dir), ['health.json']);
    assert.equal(readHealth(file), undefined, 'a directory holds no health record');
  });

  it('reads nothing from a file that is missing, unreadable or no health record', () => {
    const file = healthFile(dir);
    assert.equal(readHealth(file), undefined);
    const broken: readonly string[] = [
      '',
      '{',
      '[]',
      'null',
      '"connected"',
      JSON.stringify({ ...health(), pid: 0 }),
      JSON.stringify({ ...health(), pid: 1.5 }),
      JSON.stringify({ ...health(), pid: '4242' }),
      JSON.stringify({ ...health(), version: '' }),
      JSON.stringify({ ...health(), version: 7 }),
      JSON.stringify({ ...health(), startedAt: null }),
      JSON.stringify({ ...health(), updatedAt: undefined }),
      JSON.stringify({ ...health(), state: 'fine' }),
      JSON.stringify({ ...health(), state: ['connected'] }),
      JSON.stringify({ ...health(), pid: -4242 }),
      JSON.stringify({ ...health(), pid: null }),
      JSON.stringify({ ...health(), pid: [4242] }),
      // A number that no longer tells one whole number from the next.
      JSON.stringify(health()).replace('"pid":4242', '"pid":9007199254740993'),
      JSON.stringify(health()).replace('"pid":4242', '"pid":1e400'),
      JSON.stringify({ ...health(), startedAt: '' }),
      JSON.stringify({ ...health(), updatedAt: '' }),
      JSON.stringify({ ...health(), updatedAt: 1_767_225_605_000 }),
      JSON.stringify({ ...health(), state: '' }),
      JSON.stringify({ ...health(), state: 'Connected' }),
      JSON.stringify({ ...health(), state: 'toString' }),
      JSON.stringify([health()]),
      // Every half of a file that was cut off while it was written in place.
      ...Array.from({ length: 12 }, (_, cut) => JSON.stringify(health()).slice(0, cut * 10 + 1)),
      `${JSON.stringify(health())}\n${JSON.stringify(health())}\n`,
    ];
    for (const content of broken) {
      writeFileSync(file, content);
      assert.equal(readHealth(file), undefined, content);
    }
  });

  it('reads nothing where a directory, a dangling link or a file nobody may read stands for the file', {
    skip: process.getuid?.() === 0 ? 'the superuser can read anything' : false,
  }, () => {
    const file = healthFile(dir);
    mkdirSync(file);
    assert.equal(readHealth(file), undefined, 'a directory');
    rmSync(file, { recursive: true });

    symlinkSync(join(dir, 'nowhere.json'), file);
    assert.equal(readHealth(file), undefined, 'a link that leads nowhere');
    rmSync(file);

    writeHealth(file, health());
    chmodSync(file, 0o000);
    assert.equal(readHealth(file), undefined, 'a file that cannot be read');
    chmodSync(file, 0o600);
    assert.deepEqual(readHealth(file), health());
  });

  it('reads every state a daemon can be in, and the reason of the sandbox only when there is one', () => {
    const file = healthFile(dir);
    for (const state of ['starting', 'connected', 'disconnected', 'stopping', 'failed'] as const) {
      writeHealth(file, health({ state }));
      assert.deepEqual(readHealth(file), health({ state }));
    }
    writeFileSync(file, JSON.stringify({ ...health(), sandbox: '' }));
    assert.deepEqual(readHealth(file), health(), 'an empty reason is no reason');
  });

  it('removes the file, and does nothing and never throws where there is none to remove', () => {
    const file = healthFile(dir);
    writeHealth(file, health());
    removeHealth(file);
    assert.equal(readHealth(file), undefined);
    assert.deepEqual(readdirSync(dir), []);
    assert.doesNotThrow(() => removeHealth(file));
    assert.doesNotThrow(() => removeHealth(join(dir, 'missing', 'health.json')));
    assert.doesNotThrow(() => removeHealth(dir), 'a directory in its place is left alone');
  });

  it('keeps of a record only what a health record has', () => {
    const file = healthFile(dir);
    writeFileSync(file, JSON.stringify({ ...health(), sandbox: 7, token: 'x', extra: { a: 1 } }));
    assert.deepEqual(readHealth(file), health());
  });
});
