import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { createFileLogger, type FileLogger, LOG_LINE_LIMIT } from '../../src/adapters/logger.ts';

const T0 = Date.UTC(2026, 0, 2, 3, 4, 5, 678);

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

  it('never throws and counts what it could not write', () => {
    const root = dir();
    const file = join(root, 'gone', 'bridge.log');
    const logger = open({ file });
    logger.info('written');
    rmSync(join(root, 'gone'), { recursive: true, force: true });
    // The open descriptor still works on most systems; closing makes every later line a drop.
    logger.close();
    logger.warn('after close');
    logger.error('after close');
    assert.equal(logger.dropped(), 2);

    const blocked = open({ file: join(file, 'under-a-file-that-is-no-directory', 'bridge.log') });
    assert.doesNotThrow(() => blocked.info('cannot be written'));
  });
});
