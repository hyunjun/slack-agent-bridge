import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, {
  chmodSync,
  closeSync,
  lstatSync,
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
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { type Health, healthFile, readHealth, removeHealth, writeHealth } from '../../src/health.ts';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bridge-health-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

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
 * What `readHealth` reads from a file, asked in a process of its own with a time limit. A reader
 * that waits for the file ends with that process, and the test fails instead of holding the
 * suite for ever.
 */
function readElsewhere(file: string): { health: Health | null } {
  const script = [
    `import { readHealth } from ${JSON.stringify(new URL('../../src/health.ts', import.meta.url).href)};`,
    'const [file] = process.argv.slice(1);',
    'process.stdout.write(JSON.stringify({ health: readHealth(file) ?? null }));',
  ].join('\n');
  const output = execFileSync(process.execPath, ['--input-type=module', '--eval', script, file], {
    env: { PATH: '/usr/bin:/bin' },
    encoding: 'utf8',
    timeout: 20_000,
    killSignal: 'SIGKILL',
  });
  return JSON.parse(output);
}

/**
 * Writes a record with `writeHealth` in a process of its own with a time limit. A writer that
 * waits for what stands under a name ends with that process, and the test fails instead of
 * holding the suite for ever.
 */
function writeElsewhere(file: string, record: Health): void {
  const script = [
    `import { writeHealth } from ${JSON.stringify(new URL('../../src/health.ts', import.meta.url).href)};`,
    'const [file, record] = process.argv.slice(1);',
    'writeHealth(file, JSON.parse(record));',
  ].join('\n');
  execFileSync(process.execPath, ['--input-type=module', '--eval', script, file, JSON.stringify(record)], {
    env: { PATH: '/usr/bin:/bin' },
    encoding: 'utf8',
    timeout: 20_000,
    killSignal: 'SIGKILL',
  });
}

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

  it('does not wait for a named pipe under the name it writes beside the file: the pipe is removed, not opened', () => {
    const file = healthFile(dir);
    execFileSync('mkfifo', [`${file}.4242.tmp`], { env: { PATH: '/usr/bin:/bin' } });
    writeElsewhere(file, health({ pid: 4242 }));
    assert.deepEqual(readHealth(file), health({ pid: 4242 }));
    assert.equal(lstatSync(file).isFile(), true);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(dir), ['health.json']);
  });

  it('writes through no link that stands under the name it writes beside the file', () => {
    const file = healthFile(dir);
    const elsewhere = join(dir, 'elsewhere');
    writeFileSync(elsewhere, 'kept');
    symlinkSync(elsewhere, `${file}.4242.tmp`);
    writeHealth(file, health({ pid: 4242 }));
    assert.equal(readFileSync(elsewhere, 'utf8'), 'kept');
    assert.equal(lstatSync(file).isFile(), true, 'the health file is a file of its own, not the link');
    assert.deepEqual(readHealth(file), health({ pid: 4242 }));
    assert.deepEqual(readdirSync(dir).sort(), ['elsewhere', 'health.json']);
  });

  it('makes its file anew where an earlier process of the same id left one: only the owner can read it', () => {
    const file = healthFile(dir);
    writeFileSync(`${file}.4242.tmp`, '{"pid":4242,"vers');
    chmodSync(`${file}.4242.tmp`, 0o644);
    writeHealth(file, health({ pid: 4242 }));
    assert.deepEqual(readHealth(file), health({ pid: 4242 }));
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(dir), ['health.json']);
  });

  it('makes the file it writes beside the health file exclusively: what takes that name once it was removed is not written into', () => {
    const file = healthFile(dir);
    const temporary = `${file}.4242.tmp`;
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
      assert.throws(() => writeHealth(file, health({ pid: 4242 })), { code: 'EEXIST' });
    } finally {
      watched.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(taken, true, 'the name was taken inside the window');
    assert.equal(readFileSync(elsewhere, 'utf8'), 'kept');
    assert.deepEqual(readdirSync(dir), ['elsewhere'], 'no health file, and nothing is left beside it');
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

  for (const [name, put] of ENDLESS) {
    it(`does not wait for ${name} in the place of the file, and reads nothing from it`, () => {
      const file = healthFile(dir);
      put(file);
      assert.deepEqual(readElsewhere(file), { health: null });
      // The next record a daemon writes takes that place, as it takes the place of a file.
      writeHealth(file, health());
      assert.deepEqual(readElsewhere(file), { health: health() });
      assert.deepEqual(readdirSync(dir), ['health.json']);
    });
  }

  it('reads nothing where a device or a socket stands for the file', async () => {
    const file = healthFile(dir);
    symlinkSync('/dev/null', file);
    assert.equal(readHealth(file), undefined, 'a device');
    rmSync(file);

    // A socket cannot even be opened.
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(file, resolve);
    });
    try {
      assert.equal(readHealth(file), undefined, 'a socket');
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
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

describe('why a daemon is not connected, in the health file', () => {
  type Why = NonNullable<Health['why']>;

  /** The time a daemon that waits for session starts waits until, as the file holds a time. */
  const UNTIL = '2026-01-01T00:05:00.000Z';

  /** The one sentence of a start that was refused: what is wrong, and what a person does about it. */
  const SENTENCE = 'Discord refused the bot token: give the bridge a valid one';

  /** Every reason a daemon gives, each beside a state it gives it with. */
  const REASONS: readonly (readonly [Health['state'], Why])[] = [
    ['starting', { kind: 'session_starts', until: UNTIL }],
    ['starting', { kind: 'unreachable' }],
    ['disconnected', { kind: 'session_starts', until: UNTIL }],
    ['disconnected', { kind: 'unreachable' }],
    ['failed', { kind: 'ended', reason: 'token_refused' }],
    ['failed', { kind: 'refused', reason: 'token_refused', sentence: SENTENCE }],
  ];

  it('reads back what a daemon waits for, why its connection ended for good, and why its start was refused', () => {
    const file = healthFile(dir);
    for (const [state, why] of REASONS) {
      writeHealth(file, health({ state, why }));
      assert.deepEqual(readHealth(file), health({ state, why }), JSON.stringify(why));
    }
    writeHealth(
      file,
      health({ state: 'starting', sandbox: 'no sandbox here', why: { kind: 'unreachable' } }),
    );
    assert.deepEqual(
      readHealth(file),
      health({ state: 'starting', sandbox: 'no sandbox here', why: { kind: 'unreachable' } }),
    );
  });

  it('is a member of its own beside the others: a record without it is its five members and a line break, byte for byte, and one with it holds each of them as the record without it does', () => {
    const file = healthFile(dir);
    const plain =
      '{"pid":4242,"version":"0.1.0+abc1234","startedAt":"2026-01-01T00:00:00.000Z","state":"connected","updatedAt":"2026-01-01T00:00:05.000Z"}\n';
    writeHealth(file, health());
    assert.equal(readFileSync(file, 'utf8'), plain);

    for (const [state, why] of REASONS) {
      writeHealth(file, health({ state, why }));
      const text = readFileSync(file, 'utf8');
      assert.equal(text, `${JSON.stringify({ ...health({ state }), why })}\n`);
      // What a reader that does not know the member reads: the members it knows, each unchanged.
      const { why: written, ...known } = JSON.parse(text);
      assert.deepEqual(written, why);
      assert.deepEqual(known, health({ state }));
    }
  });

  it('leaves out what is no reason a daemon gives, and reads the rest of the record as it is', () => {
    const file = healthFile(dir);
    const none: readonly unknown[] = [
      null,
      7,
      true,
      'unreachable',
      [],
      [{ kind: 'unreachable' }],
      {},
      { kind: 7 },
      { kind: '' },
      { kind: 'waiting' },
      { kind: 'Unreachable' },
      { kind: 'toString' },
      { kind: ['unreachable'] },
      { kind: 'session_starts' },
      { kind: 'session_starts', until: '' },
      { kind: 'session_starts', until: 1_767_225_900_000 },
      { kind: 'session_starts', until: null },
      { kind: 'session_starts', reason: 'token_refused' },
      { kind: 'ended' },
      { kind: 'ended', reason: '' },
      { kind: 'ended', reason: 7 },
      { kind: 'ended', reason: ['token_refused'] },
      { kind: 'ended', until: UNTIL },
      { kind: 'refused' },
      { kind: 'refused', reason: 'token_refused' },
      { kind: 'refused', sentence: SENTENCE },
      { kind: 'refused', reason: '', sentence: SENTENCE },
      { kind: 'refused', reason: 'token_refused', sentence: '' },
      { kind: 'refused', reason: 7, sentence: SENTENCE },
      { kind: 'refused', reason: 'token_refused', sentence: [SENTENCE] },
      { kind: 'refused', reason: 'token_refused', until: UNTIL },
      { kind: 'Refused', reason: 'token_refused', sentence: SENTENCE },
      { until: UNTIL },
      { reason: 'token_refused' },
      { reason: 'token_refused', sentence: SENTENCE },
    ];
    for (const why of none) {
      for (const state of ['starting', 'disconnected', 'failed', 'connected'] as const) {
        writeFileSync(file, JSON.stringify({ ...health({ state }), why }));
        assert.deepEqual(readHealth(file), health({ state }), `${state} ${JSON.stringify(why)}`);
      }
    }
  });

  it('keeps of a reason only what a reason of its kind has', () => {
    const file = healthFile(dir);
    const rows: readonly (readonly [written: Record<string, unknown>, read: Why])[] = [
      [
        { kind: 'session_starts', until: UNTIL, remaining: 99, reason: 'token_refused', token: 'x' },
        { kind: 'session_starts', until: UNTIL },
      ],
      [
        { kind: 'unreachable', until: UNTIL, reason: 'token_refused', extra: { a: 1 } },
        { kind: 'unreachable' },
      ],
      [
        { kind: 'ended', reason: 'close_code', closeCode: 4013, until: UNTIL, sentence: 'x' },
        { kind: 'ended', reason: 'close_code' },
      ],
      [
        { kind: 'refused', reason: 'no_token', sentence: SENTENCE, until: UNTIL, message: 'x', token: 'x' },
        { kind: 'refused', reason: 'no_token', sentence: SENTENCE },
      ],
    ];
    for (const [written, read] of rows) {
      writeFileSync(file, JSON.stringify({ ...health({ state: 'starting' }), why: written }));
      assert.deepEqual(readHealth(file), health({ state: 'starting', why: read }), JSON.stringify(written));
    }
  });

  it('checks neither what the time nor what the word or the sentence of a reason says, as it checks no other text of a record', () => {
    const file = healthFile(dir);
    for (const why of [
      { kind: 'session_starts', until: 'soon' },
      { kind: 'ended', reason: 'a reason of a later release' },
      { kind: 'refused', reason: 'A reason of a later release', sentence: 'two\nlines' },
    ] as const) {
      writeFileSync(file, JSON.stringify({ ...health({ state: 'starting' }), why }));
      assert.deepEqual(readHealth(file), health({ state: 'starting', why }));
    }
  });
});
