/**
 * The bridge's log: one JSON object per line, in a file only its owner can read.
 *
 * The core promises to log names and never content, and adapters redact what they know to be
 * secret. This logger is the last line behind both: every value it was told is a secret is
 * replaced before a line is written, wherever it turns up.
 *
 * The file is rotated by size, so a bridge that runs for months does not fill the disk.
 */

import { closeSync, fstatSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

import type { Logger } from '../ports.ts';

/** Largest size of the log file before it is rotated, by default. */
export const DEFAULT_LOG_BYTES = 5 * 1024 * 1024;

/** Rotated files kept next to the current one, by default. */
export const DEFAULT_LOGS_KEPT = 3;

/** Longest line written; a longer one is cut and says so. */
export const LOG_LINE_LIMIT = 8192;

/** A secret shorter than this is not searched for: it would turn up inside ordinary words. */
const SHORTEST_SECRET = 6;

const REDACTED = '[redacted]';

export type FileLoggerOptions = {
  /** Absolute path of the log file. Its directory is created when it is missing. */
  file: string;
  /** Size after which the file is rotated. */
  maxBytes?: number;
  /** How many rotated files are kept (`file.1` is the newest). Zero keeps none. */
  keep?: number;
  /** Values that must never be written: tokens and keys the process holds. */
  secrets?: readonly string[];
  /** Also receives every line as it was written, without the line break (for a foreground run). */
  mirror?: (line: string) => void;
  /** The time of a line; the system clock by default. */
  now?: () => number;
};

export type FileLogger = Logger & {
  /** Close the file. Lines logged afterwards are dropped. */
  close(): void;
  /** Lines that could not be written since the logger was created. */
  dropped(): number;
};

/**
 * A value as it can stand in a JSON line: errors by name and message, what cannot be serialised by its type.
 * @param numeral What a number is written as: itself, or text when its digits hold a secret.
 */
function plain(
  value: unknown,
  seen: Set<unknown>,
  depth: number,
  numeral: (value: number) => number | string,
): unknown {
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  if (typeof value === 'number') return numeral(value);
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'function' || typeof value === 'symbol') return `[${typeof value}]`;
  if (typeof value !== 'object' || value === null) return value;
  if (seen.has(value)) return '[circular]';
  if (depth >= 6) return '[nested too deep]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.slice(0, 100).map((item) => plain(item, seen, depth + 1, numeral));
    }
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value).slice(0, 100)) {
      out[key] = plain(item, seen, depth + 1, numeral);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/** Every form in which a secret can stand in a JSON line: as it is, and as JSON writes it. */
function formsOf(secrets: readonly string[]): string[] {
  const forms = new Set<string>();
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length < SHORTEST_SECRET) continue;
    forms.add(secret);
    forms.add(JSON.stringify(secret).slice(1, -1));
  }
  // Longest first, so that a secret that contains another is replaced whole.
  return [...forms].sort((left, right) => right.length - left.length);
}

/**
 * Open the log.
 *
 * Guarantees:
 * - No method throws, whatever is logged and whatever happens to the file; a line that cannot be
 *   written is counted in `dropped()`.
 * - A line is one JSON object on one line: `t` (ISO time), `level`, `msg` and, when given,
 *   `fields`. It is at most `LOG_LINE_LIMIT` characters long; a longer one is replaced by a line
 *   that carries the start of the message and says that it was cut.
 * - No line holds a value from `secrets`, neither as it is nor in the form JSON gives it. A
 *   number whose digits hold one is written as text with the secret struck out, so the line
 *   stays one JSON object.
 * - The file and its rotated copies are created with mode 0600. The file is rotated before a
 *   line that would take it beyond `maxBytes`; at most `keep` rotated files exist.
 * - A file that was deleted while the log was open, alone or with its directory, is made anew
 *   for the next line: no line is written where nobody can read it.
 */
export function createFileLogger(options: FileLoggerOptions): FileLogger {
  const maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_LOG_BYTES);
  const keep = Math.max(0, Math.floor(options.keep ?? DEFAULT_LOGS_KEPT));
  const now = options.now ?? Date.now;
  const forms = formsOf(options.secrets ?? []);
  let fd: number | undefined;
  let size = 0;
  let closed = false;
  let dropped = 0;

  const open = (): void => {
    mkdirSync(dirname(options.file), { recursive: true, mode: 0o700 });
    fd = openSync(options.file, 'a', 0o600);
    size = fstatSync(fd).size;
  };

  const shut = (): void => {
    if (fd === undefined) return;
    try {
      closeSync(fd);
    } catch {
      // Nothing to do about a file that will not close.
    }
    fd = undefined;
  };

  const rotate = (): void => {
    shut();
    if (keep === 0) {
      rmSync(options.file, { force: true });
    } else {
      rmSync(`${options.file}.${keep}`, { force: true });
      for (let index = keep - 1; index >= 1; index -= 1) {
        try {
          renameSync(`${options.file}.${index}`, `${options.file}.${index + 1}`);
        } catch {
          // That copy does not exist yet.
        }
      }
      renameSync(options.file, `${options.file}.1`);
    }
    open();
  };

  const redact = (line: string): string => forms.reduce((out, form) => out.replaceAll(form, REDACTED), line);

  /**
   * A number as a line can hold it. Outside a string the mark that replaces a secret is no JSON,
   * so a number whose digits hold a secret becomes text here, before the line is put together.
   */
  const numeral = (value: number): number | string => {
    const digits = String(value);
    const struck = redact(digits);
    return struck === digits ? value : struck;
  };

  const lineOf = (level: string, message: string, fields: Record<string, unknown> | undefined): string => {
    const entry: Record<string, unknown> = { t: new Date(now()).toISOString(), level, msg: String(message) };
    if (fields !== undefined) entry.fields = plain(fields, new Set(), 0, numeral);
    const line = redact(JSON.stringify(entry));
    if (line.length <= LOG_LINE_LIMIT) return line;
    // Redacted before it is cut: a cut through the middle of a secret would leave half of it.
    const msg = redact(String(message)).slice(0, 500);
    return redact(JSON.stringify({ t: entry.t, level, msg, cut: numeral(line.length) }));
  };

  const write = (level: string, message: string, fields: Record<string, unknown> | undefined): void => {
    if (closed) {
      dropped += 1;
      return;
    }
    try {
      const line = lineOf(level, message, fields);
      const bytes = Buffer.from(`${line}\n`, 'utf8');
      if (fd === undefined) open();
      else if (fstatSync(fd).nlink === 0) {
        // The file was deleted, alone or with its directory: what is written to it now is gone.
        shut();
        open();
      }
      if (size > 0 && size + bytes.length > maxBytes) rotate();
      if (fd === undefined) throw new Error('the log file is not open');
      writeSync(fd, bytes);
      size += bytes.length;
      try {
        options.mirror?.(line);
      } catch {
        // A mirror that fails does not lose the line: it is in the file.
      }
    } catch {
      dropped += 1;
      shut();
    }
  };

  return {
    info: (message, fields) => write('info', message, fields),
    warn: (message, fields) => write('warn', message, fields),
    error: (message, fields) => write('error', message, fields),
    close() {
      closed = true;
      shut();
    },
    dropped: () => dropped,
  };
}
