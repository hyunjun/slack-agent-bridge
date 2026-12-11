import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { createFileLogger, type FileLogger, LOG_LINE_LIMIT } from '../../src/adapters/logger.ts';

const T0 = Date.UTC(2026, 0, 2, 3, 4, 5, 678);

function mkfifo(path: string): void {
  execFileSync('mkfifo', [path], { env: { PATH: '/usr/bin:/bin' } });
}

/**
 * What can stand in the place of the log file and is no regular file. A plain open of the first
 * waits for a reader that never comes; the others would take every line and keep none, or hand
 * it to whoever reads.
 */
const NO_REGULAR_FILE: readonly (readonly [name: string, put: (path: string) => void, read: boolean])[] = [
  ['a named pipe nobody reads from', mkfifo, false],
  ['a named pipe somebody reads from', mkfifo, true],
  [
    'a link to a named pipe',
    (path) => {
      mkfifo(`${path}.pipe`);
      symlinkSync(`${path}.pipe`, path);
    },
    false,
  ],
  ['a link to a device', (path) => symlinkSync('/dev/null', path), false],
];

/** What the logger says of such a thing when it is asked to open it: one line that names the file. */
function refusalOf(file: string): string {
  return `log file ${file} is not a regular file; remove it or move it away`;
}

/**
 * What a logger makes of a file, asked in a process of its own with a time limit: how many of
 * two lines it lost, what it says when it is then asked to open the file, and what arrived at
 * whoever reads from the file. A logger that waits for the file ends with that process, and the
 * test fails instead of holding the suite for ever.
 *
 * @param read Whether somebody reads from the file while the logger is at work: a named pipe
 *   can be opened for writing only then.
 */
function logElsewhere(
  file: string,
  read = false,
): { dropped: number; refused: string | null; arrived: string } {
  const script = [
    "import { closeSync, constants, openSync, readSync } from 'node:fs';",
    `import { createFileLogger } from ${JSON.stringify(new URL('../../src/adapters/logger.ts', import.meta.url).href)};`,
    'const [file, read] = process.argv.slice(1);',
    "const reader = read === 'read' ? openSync(file, constants.O_RDONLY | constants.O_NONBLOCK) : undefined;",
    'const logger = createFileLogger({ file });',
    "logger.info('one');",
    "logger.warn('two');",
    'const dropped = logger.dropped();',
    'let refused = null;',
    'try {',
    '  logger.open();',
    '} catch (error) {',
    '  refused = error.message;',
    '}',
    'logger.close();',
    "let arrived = '';",
    'if (reader !== undefined) {',
    '  const buffer = Buffer.alloc(4096);',
    '  try {',
    "    arrived = buffer.toString('utf8', 0, readSync(reader, buffer));",
    '  } catch (error) {',
    "    if (error.code !== 'EAGAIN') throw error;",
    '  }',
    '  closeSync(reader);',
    '}',
    'process.stdout.write(JSON.stringify({ dropped, refused, arrived }));',
  ].join('\n');
  const output = execFileSync(
    process.execPath,
    ['--input-type=module', '--eval', script, file, read ? 'read' : 'alone'],
    { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 20_000, killSignal: 'SIGKILL' },
  );
  return JSON.parse(output);
}

describe('createFileLogger', () => {
  const roots: string[] = [];
  const loggers: FileLogger[] = [];
  afterEach(() => {
    for (const logger of loggers.splice(0)) logger.close();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  const dir = (): string => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-logger-')));
    roots.push(root);
    return root;
  };
  const open = (options: Parameters<typeof createFileLogger>[0]): FileLogger => {
    const logger = createFileLogger({ now: () => T0, ...options });
    loggers.push(logger);
    return logger;
  };
  const lines = (file: string): unknown[] =>
    readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line));
  /** How many files and sockets this process holds open. */
  const openDescriptors = (): number => readdirSync('/dev/fd').length;

  it('writes one JSON object per line with the time, the level, the message and the fields', () => {
    const file = join(dir(), 'logs', 'bridge.log');
    const logger = open({ file });
    logger.info('started');
    logger.warn('slow', { sessionId: 'ses_1', ms: 1200 });
    logger.error('failed', { error: new RangeError('out of range') });
    assert.deepEqual(lines(file), [
      { t: '2026-01-02T03:04:05.678Z', level: 'info', msg: 'started' },
      { t: '2026-01-02T03:04:05.678Z', level: 'warn', msg: 'slow', fields: { sessionId: 'ses_1', ms: 1200 } },
      {
        t: '2026-01-02T03:04:05.678Z',
        level: 'error',
        msg: 'failed',
        fields: { error: 'RangeError: out of range' },
      },
    ]);
    assert.equal(logger.dropped(), 0);
  });

  it('creates the file and its directory for the owner only', () => {
    const root = dir();
    const file = join(root, 'logs', 'bridge.log');
    open({ file }).info('x');
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(join(root, 'logs')).mode & 0o777, 0o700);
  });

  it('never writes a secret, wherever it turns up and however JSON spells it', () => {
    const file = join(dir(), 'bridge.log');
    // Assembled at run time: no token-shaped literal in this file.
    const token = ['not', 'a', 'real', 'token', '0123456789'].join('-');
    const quoted = 'pass"word\\with\nbreak';
    const logger = open({ file, secrets: [token, quoted, 'abc'] });
    logger.info(`the token ${token} in a message`);
    logger.warn('in fields', { header: `Bearer ${token}`, nested: { list: [quoted, token] } });
    logger.error(`as a key: ${quoted}`, { [token]: 1 });
    // A secret too short to search for is left alone: it would turn up inside ordinary words.
    logger.info('the word abc stays');
    const text = readFileSync(file, 'utf8');
    assert.equal(text.includes(token), false);
    assert.equal(text.includes(quoted), false);
    assert.equal(text.includes(JSON.stringify(quoted).slice(1, -1)), false);
    assert.equal((text.match(/\[redacted\]/g) ?? []).length, 6);
    assert.ok(text.includes('the word abc stays'));
    assert.equal(lines(file).length, 4, 'every line is still valid JSON');
  });

  it('replaces a secret that contains another one as a whole', () => {
    const file = join(dir(), 'bridge.log');
    const inner = 'inner-secret';
    const outer = `prefix-${inner}-suffix`;
    open({ file, secrets: [inner, outer] }).info(`value ${outer} end`);
    assert.deepEqual(lines(file), [
      { t: '2026-01-02T03:04:05.678Z', level: 'info', msg: 'value [redacted] end' },
    ]);
  });

  it('replaces a secret that begins with another one as a whole, in whatever order they were handed in', () => {
    const short = 'shared-start';
    const long = `${short}-and-the-rest-of-it`;
    for (const secrets of [
      [short, long],
      [long, short],
    ]) {
      const file = join(dir(), 'bridge.log');
      open({ file, secrets }).info(`both ${long} and ${short} end`, { key: long });
      assert.deepEqual(lines(file), [
        {
          t: '2026-01-02T03:04:05.678Z',
          level: 'info',
          msg: 'both [redacted] and [redacted] end',
          fields: { key: '[redacted]' },
        },
      ]);
    }
  });

  it('takes a secret letter by letter, also when it reads like a pattern', () => {
    const file = join(dir(), 'bridge.log');
    const pattern = 'a.*z+(b|c)[d-f]{2}$^?';
    const logger = open({ file, secrets: [pattern, '$&-and-$1'] });
    logger.info(`the secret ${pattern} and what it would match: axxzzbdd`);
    logger.info('a mark that stands for the match in a replacement: $&-and-$1');
    assert.deepEqual(
      lines(file).map((line) => (line as { msg: string }).msg),
      [
        'the secret [redacted] and what it would match: axxzzbdd',
        'a mark that stands for the match in a replacement: [redacted]',
      ],
    );
  });

  it('ignores a secret that is no text', () => {
    const file = join(dir(), 'bridge.log');
    const secrets = [undefined, null, 1234567, { length: 12 }, 'a-real-secret'] as unknown as string[];
    const logger = open({ file, secrets });
    logger.info('the number 1234567 stays and a-real-secret goes', { n: 1234567 });
    assert.deepEqual(lines(file), [
      {
        t: '2026-01-02T03:04:05.678Z',
        level: 'info',
        msg: 'the number 1234567 stays and [redacted] goes',
        fields: { n: 1234567 },
      },
    ]);
  });

  it('writes a number whose digits hold a secret as text, so that the line stays one JSON object', () => {
    const file = join(dir(), 'bridge.log');
    const logger = open({ file, secrets: ['600000'] });
    logger.info('waited', { ms: 600000, at: 1600000123, list: [600000, 7], other: 599999, big: 600000n });
    assert.equal(readFileSync(file, 'utf8').includes('600000'), false);
    assert.deepEqual(lines(file), [
      {
        t: '2026-01-02T03:04:05.678Z',
        level: 'info',
        msg: 'waited',
        fields: {
          ms: '[redacted]',
          at: '1[redacted]123',
          list: ['[redacted]', 7],
          other: 599999,
          big: '[redacted]',
        },
      },
    ]);
  });

  it('cuts a line that is too long, says so, and does not leave half a secret behind', () => {
    const file = join(dir(), 'bridge.log');
    const secret = 'S'.repeat(40);
    const logger = open({ file, secrets: [secret] });
    logger.info(`${'m'.repeat(480)}${secret}${'z'.repeat(LOG_LINE_LIMIT)}`, { big: 'f'.repeat(100) });
    const [entry] = lines(file) as { msg: string; cut: number; fields?: unknown }[];
    assert.ok(entry !== undefined);
    assert.equal(entry.msg.length, 500);
    assert.ok(entry.msg.endsWith('[redacted]zzzzzzzzzz'));
    assert.equal(entry.fields, undefined);
    assert.ok(entry.cut > LOG_LINE_LIMIT);
    assert.equal(readFileSync(file, 'utf8').includes('SSSS'), false);
    assert.ok(readFileSync(file, 'utf8').length <= LOG_LINE_LIMIT + 1);
  });

  it('cuts a line by what it holds once the secrets are struck out, and strikes them out of what is left', () => {
    const file = join(dir(), 'bridge.log');
    // A secret that JSON spells differently: a cut through its middle must not leave a part behind.
    const quoted = `quote"${'Q'.repeat(30)}\\slash`;
    const short = 'abc123';
    const logger = open({ file, secrets: [quoted, short] });
    logger.info(`${'m'.repeat(480)}${quoted}${'z'.repeat(LOG_LINE_LIMIT)}`);
    // Every secret here becomes four characters longer: the line fits before and not afterwards.
    logger.info(`${short} `.repeat(1000));
    const [first, second] = lines(file) as { msg: string; cut?: number }[];
    assert.ok(first !== undefined && second !== undefined);
    assert.equal(first.msg, `${'m'.repeat(480)}[redacted]zzzzzzzzzz`);
    assert.equal(second.msg, '[redacted] '.repeat(50).slice(0, 500));
    assert.equal(second.cut, '{"t":"2026-01-02T03:04:05.678Z","level":"info","msg":""}'.length + 11_000);
    const text = readFileSync(file, 'utf8');
    assert.equal(text.includes('QQQQ'), false);
    assert.equal(text.includes('quote'), false);
    assert.equal(text.includes(short), false);
    for (const line of text.split('\n')) assert.ok(line.length <= LOG_LINE_LIMIT);
  });

  it('strikes out of a cut line what only reads as a secret once JSON has spelled it', () => {
    const file = join(dir(), 'bridge.log');
    // The secret holds a backslash and the letter n; the message holds a line break in their place.
    const secret = 'first\\nsecond-half';
    open({ file, secrets: [secret] }).info(`first\nsecond-half ${'z'.repeat(LOG_LINE_LIMIT)}`);
    const text = readFileSync(file, 'utf8');
    assert.equal(text.includes(secret), false);
    assert.equal(
      (lines(file)[0] as { msg: string }).msg,
      `[redacted] ${'z'.repeat(500 - 'first second-half '.length)}`,
    );
  });

  it('says how long a cut line was without writing a secret as that number', () => {
    const file = join(dir(), 'bridge.log');
    const overhead = '{"t":"2026-01-02T03:04:05.678Z","level":"info","msg":""}'.length;
    open({ file, secrets: ['100000'] }).info('x'.repeat(100_000 - overhead));
    assert.deepEqual(lines(file), [
      { t: '2026-01-02T03:04:05.678Z', level: 'info', msg: 'x'.repeat(500), cut: '[redacted]' },
    ]);
  });

  it('writes what cannot be serialised by its kind instead of failing', () => {
    const file = join(dir(), 'bridge.log');
    const circular: Record<string, unknown> = { name: 'loop' };
    circular.self = circular;
    const logger = open({ file });
    logger.info('odd values', {
      circular,
      fn: () => 1,
      sym: Symbol('s'),
      big: 10n ** 30n,
      nothing: undefined,
    });
    assert.deepEqual(lines(file), [
      {
        t: '2026-01-02T03:04:05.678Z',
        level: 'info',
        msg: 'odd values',
        fields: {
          circular: { name: 'loop', self: '[circular]' },
          fn: '[function]',
          sym: '[symbol]',
          big: '1000000000000000000000000000000',
        },
      },
    ]);
    assert.equal(logger.dropped(), 0);
  });

  it('writes no more than a hundred entries of a list or an object, and nothing below six levels', () => {
    const file = join(dir(), 'bridge.log');
    const deep = { a: { b: { c: { d: { e: { f: { g: 'too deep' } } } } } } };
    const many = Object.fromEntries(Array.from({ length: 150 }, (_, index) => [`k${index}`, index]));
    open({ file }).info('large', { list: Array.from({ length: 150 }, (_, index) => index), many, deep });
    const [entry] = lines(file) as {
      fields: { list: number[]; many: Record<string, number>; deep: unknown };
    }[];
    assert.ok(entry !== undefined);
    assert.deepEqual(
      entry.fields.list,
      Array.from({ length: 100 }, (_, index) => index),
    );
    assert.deepEqual(
      Object.keys(entry.fields.many),
      Array.from({ length: 100 }, (_, index) => `k${index}`),
    );
    assert.deepEqual(entry.fields.deep, { a: { b: { c: { d: { e: '[nested too deep]' } } } } });
  });

  it('rotates before a line that would take the file beyond its size, and keeps the given number of copies', () => {
    const file = join(dir(), 'bridge.log');
    const logger = open({ file, maxBytes: 1024, keep: 2 });
    const message = 'x'.repeat(400);
    for (let index = 0; index < 9; index += 1) logger.info(`${index} ${message}`);
    // Each line is about 470 bytes, so a file holds two of them.
    const first = (name: string): string => (lines(name)[0] as { msg: string }).msg.slice(0, 1);
    assert.equal(first(file), '8');
    assert.equal(first(`${file}.1`), '6');
    assert.equal(first(`${file}.2`), '4');
    assert.equal(existsSync(`${file}.3`), false);
    for (const name of [file, `${file}.1`, `${file}.2`]) {
      assert.ok(statSync(name).size <= 1024, name);
      assert.equal(statSync(name).mode & 0o777, 0o600);
    }
    assert.equal(logger.dropped(), 0);
  });

  it('keeps no copy when told to keep none', () => {
    const file = join(dir(), 'bridge.log');
    const logger = open({ file, maxBytes: 1024, keep: 0 });
    for (let index = 0; index < 5; index += 1) logger.info(`${index} ${'x'.repeat(600)}`);
    assert.equal((lines(file)[0] as { msg: string }).msg.slice(0, 1), '4');
    assert.equal(existsSync(`${file}.1`), false);
  });

  it('does not rotate an empty file, and never rotates at less than a kilobyte', () => {
    const root = dir();
    const large = join(root, 'large.log');
    open({ file: large, maxBytes: 1024, keep: 2 }).info('x'.repeat(3000));
    assert.equal(lines(large).length, 1);
    assert.equal(existsSync(`${large}.1`), false);

    const small = join(root, 'small.log');
    const logger = open({ file: small, maxBytes: 1, keep: 2 });
    for (let index = 0; index < 5; index += 1) logger.info(`line ${index}`);
    assert.equal(lines(small).length, 5);
    assert.equal(existsSync(`${small}.1`), false);
  });

  it('counts what a file that is already there holds towards its size', () => {
    const file = join(dir(), 'bridge.log');
    const first = open({ file, maxBytes: 1024, keep: 1 });
    first.info(`old ${'x'.repeat(800)}`);
    first.close();
    open({ file, maxBytes: 1024, keep: 1 }).info(`new ${'y'.repeat(300)}`);
    assert.equal((lines(file)[0] as { msg: string }).msg.slice(0, 3), 'new');
    assert.equal((lines(`${file}.1`)[0] as { msg: string }).msg.slice(0, 3), 'old');
  });

  it('goes on appending to a file that is already there', () => {
    const file = join(dir(), 'bridge.log');
    const first = open({ file });
    first.info('one');
    first.close();
    open({ file }).info('two');
    assert.deepEqual(
      lines(file).map((line) => (line as { msg: string }).msg),
      ['one', 'two'],
    );
  });

  it('appends to a regular file that is already there and leaves its mode as it is, also through a link', () => {
    const root = dir();
    const file = join(root, 'bridge.log');
    const old = `${JSON.stringify({ t: '2026-01-01T00:00:00.000Z', level: 'info', msg: 'old' })}\n`;
    writeFileSync(file, old);
    chmodSync(file, 0o640);
    const logger = open({ file });
    logger.info('new');
    assert.equal(
      readFileSync(file, 'utf8'),
      `${old}${JSON.stringify({ t: '2026-01-02T03:04:05.678Z', level: 'info', msg: 'new' })}\n`,
    );
    assert.equal(statSync(file).mode & 0o777, 0o640);
    assert.equal(logger.dropped(), 0);

    // A link to a regular file is that file, as it is for a plain open.
    const link = join(root, 'link.log');
    symlinkSync(file, link);
    open({ file: link }).info('through the link');
    assert.deepEqual(
      lines(file).map((line) => (line as { msg: string }).msg),
      ['old', 'new', 'through the link'],
    );
    assert.equal(lstatSync(link).isSymbolicLink(), true);
    assert.equal(statSync(file).mode & 0o777, 0o640);
  });

  for (const [name, put, read] of NO_REGULAR_FILE) {
    it(`does not wait for ${name} in the place of the file: it writes no line to it and says that it is no regular file`, () => {
      const file = join(dir(), 'bridge.log');
      put(file);
      assert.deepEqual(logElsewhere(file, read), { dropped: 2, refused: refusalOf(file), arrived: '' });
      assert.equal(lstatSync(file).isFile(), false, 'what stood there stands there still');
    });
  }

  it('writes no line to a socket in the place of the file, and says that it is no regular file', async () => {
    const file = join(dir(), 'bridge.log');
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(file, resolve);
    });
    try {
      const logger = open({ file });
      logger.info('lost');
      assert.equal(logger.dropped(), 1);
      assert.throws(() => logger.open(), new Error(refusalOf(file)));
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  it('closes again what it opened and refused: nothing of a device in the place of the file stays open', () => {
    const file = join(dir(), 'bridge.log');
    symlinkSync('/dev/null', file);
    const logger = open({ file });
    const before = openDescriptors();
    logger.info('lost');
    logger.warn('lost');
    assert.throws(() => logger.open(), new Error(refusalOf(file)));
    assert.equal(openDescriptors(), before, 'every try closed what it had opened');
    assert.equal(logger.dropped(), 2);
  });

  it('opens the file when it is asked to, before the first line, and does nothing when the file is open', () => {
    const root = dir();
    const file = join(root, 'logs', 'bridge.log');
    const logger = open({ file });
    assert.equal(existsSync(file), false, 'nothing is opened before it is asked for');
    const before = openDescriptors();
    logger.open();
    assert.equal(openDescriptors(), before + 1, 'the file is open');
    assert.equal(statSync(file).size, 0);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(join(root, 'logs')).mode & 0o777, 0o700);
    logger.open();
    logger.info('one');
    logger.open();
    assert.equal(openDescriptors(), before + 1, 'a file that is open is not opened a second time');
    assert.deepEqual(
      lines(file).map((line) => (line as { msg: string }).msg),
      ['one'],
    );
    assert.equal(logger.dropped(), 0);
  });

  it('throws the error of the system when it is asked to open a file that cannot be opened, and opens it once it can', () => {
    const root = dir();
    // A directory stands where the file belongs.
    const taken = join(root, 'bridge.log');
    mkdirSync(taken);
    assert.throws(() => open({ file: taken }).open(), { code: 'EISDIR' });

    // The place of the directory is taken by a file, so neither it nor the log can be made.
    writeFileSync(join(root, 'logs'), 'not a directory');
    const file = join(root, 'logs', 'bridge.log');
    const logger = open({ file });
    assert.throws(
      () => logger.open(),
      (error: NodeJS.ErrnoException) => /^E[A-Z]+$/.test(error.code ?? ''),
    );
    assert.equal(logger.dropped(), 0, 'no line was lost: none was logged');
    rmSync(join(root, 'logs'));
    logger.open();
    logger.info('written');
    assert.deepEqual(
      lines(file).map((line) => (line as { msg: string }).msg),
      ['written'],
    );
  });

  it('refuses to open a log that was closed', () => {
    const file = join(dir(), 'bridge.log');
    const logger = open({ file });
    logger.close();
    assert.throws(() => logger.open(), /^Error: the log is closed$/);
    assert.equal(existsSync(file), false);
  });

  it('gives every written line to the mirror, redacted, and survives a mirror that throws', () => {
    const file = join(dir(), 'bridge.log');
    const seen: string[] = [];
    const secret = 'mirror-secret-value';
    const logger = open({
      file,
      secrets: [secret],
      mirror: (line) => {
        seen.push(line);
        if (seen.length === 2) throw new Error('the terminal is gone');
      },
    });
    logger.info(`first ${secret}`);
    logger.info('second');
    logger.info('third');
    assert.equal(seen.length, 3);
    assert.equal(seen.join('\n').includes(secret), false);
    assert.equal(lines(file).length, 3);
    assert.equal(logger.dropped(), 0);
  });

  it('drops and counts every line after it was closed, and can be closed twice', () => {
    const file = join(dir(), 'bridge.log');
    const logger = open({ file });
    logger.info('written');
    logger.close();
    logger.close();
    logger.warn('after close');
    logger.error('after close');
    assert.equal(logger.dropped(), 2);
    assert.equal(lines(file).length, 1);
  });

  it('never throws when the file cannot be opened, counts what it lost, and writes again once it can', () => {
    const root = dir();
    // The place of the directory is taken by a file, so neither it nor the log can be made.
    writeFileSync(join(root, 'logs'), 'not a directory');
    const file = join(root, 'logs', 'bridge.log');
    const seen: string[] = [];
    const logger = open({ file, mirror: (line) => seen.push(line) });
    assert.doesNotThrow(() => logger.info('lost one'));
    assert.doesNotThrow(() => logger.error('lost two', { error: new Error('x') }));
    assert.equal(logger.dropped(), 2);
    assert.deepEqual(seen, [], 'a line that was not written is not mirrored either');

    rmSync(join(root, 'logs'));
    logger.info('written');
    assert.equal(logger.dropped(), 2);
    assert.deepEqual(
      lines(file).map((line) => (line as { msg: string }).msg),
      ['written'],
    );
    assert.equal(seen.length, 1);
  });

  it('never throws on what cannot be made a line, and counts it', () => {
    const file = join(dir(), 'bridge.log');
    const hostile = {
      get boom(): never {
        throw new Error('a field that cannot be read');
      },
    };
    const unprintable = { toString: () => ({}) } as unknown as string;
    const logger = open({ file, now: () => Number.NaN });
    assert.doesNotThrow(() => logger.info('no time'));
    const timed = open({ file });
    assert.doesNotThrow(() => timed.info('hostile fields', hostile));
    assert.doesNotThrow(() => timed.info(unprintable));
    timed.info('fine');
    assert.equal(logger.dropped(), 1);
    assert.equal(timed.dropped(), 2);
    assert.deepEqual(
      lines(file).map((line) => (line as { msg: string }).msg),
      ['fine'],
    );
  });

  it('makes the file anew when it was deleted while the log was open, alone or with its directory', () => {
    const root = dir();
    const file = join(root, 'logs', 'bridge.log');
    const logger = open({ file });
    logger.info('one');
    rmSync(file);
    logger.info('two');
    assert.deepEqual(
      lines(file).map((line) => (line as { msg: string }).msg),
      ['two'],
    );
    rmSync(join(root, 'logs'), { recursive: true, force: true });
    logger.info('three');
    logger.info('four');
    assert.deepEqual(
      lines(file).map((line) => (line as { msg: string }).msg),
      ['three', 'four'],
    );
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(join(root, 'logs')).mode & 0o777, 0o700);
    assert.equal(logger.dropped(), 0);
  });

  it('never writes a value it is told to conceal while it runs, from then on, wherever it turns up and however JSON spells it, and goes on striking out what it was made with', () => {
    const file = join(dir(), 'bridge.log');
    // Assembled at run time: no token-shaped literal in this file.
    const first = ['the', 'token', 'of', 'the', 'start', '0123'].join('-');
    const repaired = ['the', 'token', 'a', 'person', 'wrote', 'later', '4567'].join('-');
    const quoted = 'a"later\\value\nof two lines';
    const mirrored: string[] = [];
    const logger = open({ file, secrets: [first], mirror: (line) => mirrored.push(line) });
    logger.info(`before: ${first} and ${repaired}`);

    logger.conceal([repaired, quoted, 'abc']);

    logger.info(`after: ${first} and ${repaired}`);
    logger.warn('in fields', { header: `Bearer ${repaired}`, nested: { list: [quoted, first] } });
    logger.error(`as a key: ${quoted}`, { [repaired]: 1 });
    // A value too short to search for is left alone, as one the log was made with.
    logger.info('the word abc stays');
    assert.deepEqual(lines(file), [
      // What was written before the log was told is as it was written: the file is not written again.
      { t: '2026-01-02T03:04:05.678Z', level: 'info', msg: `before: [redacted] and ${repaired}` },
      { t: '2026-01-02T03:04:05.678Z', level: 'info', msg: 'after: [redacted] and [redacted]' },
      {
        t: '2026-01-02T03:04:05.678Z',
        level: 'warn',
        msg: 'in fields',
        fields: { header: 'Bearer [redacted]', nested: { list: ['[redacted]', '[redacted]'] } },
      },
      {
        t: '2026-01-02T03:04:05.678Z',
        level: 'error',
        msg: 'as a key: [redacted]',
        fields: { '[redacted]': 1 },
      },
      { t: '2026-01-02T03:04:05.678Z', level: 'info', msg: 'the word abc stays' },
    ]);
    assert.deepEqual(
      mirrored.slice(1).filter((line) => line.includes(repaired) || line.includes(first)),
      [],
    );
    assert.equal(logger.dropped(), 0);
  });

  it('strikes out a value it is told later as a whole where it holds one it knew, or begins with one, and a number whose digits hold it', () => {
    const file = join(dir(), 'bridge.log');
    const inner = 'inner-secret';
    const logger = open({ file, secrets: [inner] });
    const outer = `prefix-${inner}-suffix`;
    const longer = `${inner}-and-the-rest-of-it`;

    logger.conceal([outer, longer, '700000']);

    logger.info(`value ${outer} end, ${longer} end, ${inner} end`, { ms: 700000, at: 1700000123 });
    assert.deepEqual(lines(file), [
      {
        t: '2026-01-02T03:04:05.678Z',
        level: 'info',
        msg: 'value [redacted] end, [redacted] end, [redacted] end',
        fields: { ms: '[redacted]', at: '1[redacted]123' },
      },
    ]);
  });

  it('cuts a line that is too long without leaving half of a value it was told later', () => {
    const file = join(dir(), 'bridge.log');
    const later = 'L'.repeat(40);
    const logger = open({ file });
    logger.conceal([later]);
    logger.info(`${'x'.repeat(480)}${later}${'y'.repeat(LOG_LINE_LIMIT)}`);
    const text = readFileSync(file, 'utf8');
    assert.equal(text.includes('LLL'), false, 'no part of the value is left');
    assert.equal(lines(file).length, 1);
  });

  it('is told the same values again and again without a word, takes what is no text for nothing, and never throws: for what is no list, and after it was closed', () => {
    const file = join(dir(), 'bridge.log');
    const token = ['told', 'again', 'and', 'again', '89'].join('-');
    const logger = open({ file });
    for (let told = 0; told < 1000; told += 1) logger.conceal([token]);
    const hostile = [undefined, null, 7654321, { length: 12 }, token] as unknown as string[];
    assert.doesNotThrow(() => logger.conceal(hostile));
    assert.doesNotThrow(() => logger.conceal(undefined as unknown as string[]));
    assert.doesNotThrow(() => logger.conceal(token as unknown as string[]));
    assert.doesNotThrow(() => logger.conceal([]));
    logger.info(`the number 7654321 stays and ${token} goes`, { n: 7654321 });
    assert.deepEqual(lines(file), [
      {
        t: '2026-01-02T03:04:05.678Z',
        level: 'info',
        msg: 'the number 7654321 stays and [redacted] goes',
        fields: { n: 7654321 },
      },
    ]);
    logger.close();
    assert.doesNotThrow(() => logger.conceal(['told-after-the-close']));
    assert.equal(logger.dropped(), 0);
  });
});
