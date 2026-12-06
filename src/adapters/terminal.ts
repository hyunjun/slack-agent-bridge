/**
 * The terminal as `init` talks to it: lines out, answers in, and input that stays invisible
 * while a secret is typed.
 *
 * `createTerminalPrompter` reads from one input stream and writes to one output stream; the
 * command line passes the process's own, tests pass streams of their own.
 *
 * - `say(line)` writes the line and a line break.
 * - `ask(question, { default })` writes the question, the default in square brackets when there
 *   is one, and a space, without a line break, then resolves with the next line of input without
 *   surrounding whitespace, or with the default when that is empty.
 * - `ask(question, { secret: true })`: when the input is a terminal it is switched to raw mode
 *   for the question, so nothing typed is shown, not even a placeholder per character. Backspace
 *   removes the last character, Enter ends the answer, Ctrl-C and Ctrl-D end the input. A line
 *   break is written when the answer ends. The terminal is put back into its earlier mode before
 *   the promise settles, whatever happens. When the input is no terminal the next line is read
 *   as it is: nothing echoes there.
 * - No line break is written behind a question that got its answer as a line. On a terminal the
 *   person's Enter, which the terminal shows, has ended the line of the question by then. When
 *   the input is no terminal (a pipe, a file) nothing is shown there, so nothing ends that line:
 *   what is written next follows the question on the same line.
 * - Input answers the questions in the order it arrives, whenever it arrives. A line that comes
 *   while no question is open is not dropped: it waits and answers the next question, a secret
 *   one as well, and the lines after it answer the questions after that. On a terminal such a
 *   line was shown when it was typed, whatever the question it answers asks for.
 * - One question at a time: a second `ask` while one is open rejects with a `TypeError`.
 * - `ask` rejects with `InputEnded` when the input ends before an answer came, also for every
 *   later question.
 * - `close()` stops reading and puts the terminal back; it settles an open question as ended.
 *
 * Nothing that was typed is ever written to the output, and no answer is kept after it was
 * handed over.
 */

import { StringDecoder } from 'node:string_decoder';

import type { Prompter } from '../init.ts';

/** The input ended (end of file, Ctrl-C, Ctrl-D, or `close()`) before an answer came. */
export class InputEnded extends Error {
  constructor() {
    super('the input ended');
    this.name = 'InputEnded';
  }
}

/** The input stream of a terminal: a readable stream that may be switched to raw mode. */
export type TerminalInput = NodeJS.ReadableStream & {
  isTTY?: boolean;
  setRawMode?(mode: boolean): unknown;
};

export type TerminalPrompter = Prompter & {
  /** Stop reading and put the terminal back as it was. */
  close(): void;
};

const CTRL_C = '\u0003';
const CTRL_D = '\u0004';
const BACKSPACE = '\b';
const DELETE = '\u007f';

/** What reading the keys of a raw answer gives in place of an answer when a key ended the input. */
const INPUT_ENDED_BY_KEY = Symbol('a key ended the input');

/** The question that waits for its answer. */
type OpenQuestion = {
  /** The terminal was switched to raw mode for this question, and its keys are read one by one. */
  raw: boolean;
  /** The mode the terminal was in before, to be put back. */
  wasRaw: boolean;
  /** The characters of a raw answer so far. Emptied when the question is settled. */
  typed: string[];
  fallback: string | undefined;
  resolve(answer: string): void;
  reject(reason: Error): void;
};

/**
 * The terminal on a pair of streams. See the header.
 *
 * Where the header leaves a choice:
 * - A line ends with a line feed, a carriage return, or the two in that order. What follows a
 *   line end in the same chunk is kept for the next question.
 * - A line feed that arrives in a later chunk than its carriage return still belongs to it.
 *   There is one exception, because Enter is a carriage return in raw mode and a line feed
 *   otherwise: after the Enter that ended a secret, a line feed that is read as a plain line is
 *   the Enter of the next question. (Pasted text whose line end is cut in two exactly there
 *   therefore answers the next plain question with an empty line.)
 * - An answer is a line that has its end. Text that the end of the input cuts off is no answer:
 *   the question is settled as ended, so that half a line is never taken for a whole one. A
 *   line that had arrived whole before the input ended still answers a later question.
 * - The input is read only while a question is open. Between questions the stream is paused:
 *   what arrives early waits in the stream, and a process that asks nothing more can end.
 * - A terminal is an input that says so (`isTTY`) and can be switched (`setRawMode`). When the
 *   switch itself fails, the secret question rejects with that failure: nothing was hidden.
 * - In raw mode every key but the five the header names is part of the answer.
 * - A line break is also written when a question of either kind ends without an answer: the
 *   cursor stands behind the question, and what is shown next starts on a line of its own.
 * - A question asked after the input ended is not written; it only rejects.
 * - An input that had ended, failed or been closed before the first question was asked does not
 *   say so again. It is known by what it says of itself (`readable`), and that question rejects
 *   like every other after the end.
 */
export function createTerminalPrompter(
  input: TerminalInput,
  output: NodeJS.WritableStream,
): TerminalPrompter {
  const decoder = new StringDecoder('utf8');
  /** Input that arrived and belongs to no answer yet. */
  let pending = '';
  /**
   * Set while the last line taken ended with a carriage return and nothing has arrived since: a
   * line feed that comes next may be the second half of that line end. `key` when the carriage
   * return was the Enter of an answer typed in raw mode, `line` when it ended a plain line.
   */
  let afterReturn: 'key' | 'line' | undefined;
  /** No more input will come: the stream ended or failed, a key ended it, or `close()` was called. */
  let ended = false;
  let listening = false;
  let open: OpenQuestion | undefined;

  /**
   * Drops the line feed that completes a line end whose carriage return was taken earlier.
   *
   * After a plain line it always does. After the Enter of a raw answer it only does where keys
   * are read again, where a line feed can only be the rest of something pasted: read as a plain
   * line it is the Enter of the next question.
   */
  function dropSecondHalf(readingKeys: boolean): void {
    if (afterReturn === undefined || pending === '') return;
    if ((afterReturn === 'line' || readingKeys) && pending.startsWith('\n')) pending = pending.slice(1);
    afterReturn = undefined;
  }

  /** Takes the line end at `index` out of `pending`, with everything before it. */
  function takeThrough(index: number, readingKeys: boolean): void {
    const carriageReturn = pending[index] === '\r';
    pending = pending.slice(index + 1);
    if (!carriageReturn) return;
    // A line feed that came with it is its second half; one that has not come yet may be.
    if (pending.startsWith('\n')) pending = pending.slice(1);
    else if (pending === '') afterReturn = readingKeys ? 'key' : 'line';
  }

  /** The next whole line, taken out of `pending`; undefined while its end has not arrived. */
  function nextLine(): string | undefined {
    dropSecondHalf(false);
    const end = pending.search(/[\r\n]/);
    if (end === -1) return undefined;
    const line = pending.slice(0, end);
    takeThrough(end, false);
    return line;
  }

  /**
   * Reads `pending` as keys typed in raw mode, up to the key that ends the answer. Undefined
   * while that key has not arrived: every key read so far is then held by the question itself.
   */
  function nextTyped(question: OpenQuestion): string | typeof INPUT_ENDED_BY_KEY | undefined {
    dropSecondHalf(true);
    let index = 0;
    for (const key of pending) {
      if (key === '\r' || key === '\n') {
        takeThrough(index, true);
        return question.typed.join('');
      }
      if (key === CTRL_C || key === CTRL_D) return INPUT_ENDED_BY_KEY;
      if (key === BACKSPACE || key === DELETE) question.typed.pop();
      else question.typed.push(key);
      index += key.length;
    }
    pending = '';
    return undefined;
  }

  /**
   * Closes the open question: the stream stops, the terminal is as the question found it, and
   * the line the question stands on is ended where nothing else ended it.
   */
  function leave(question: OpenQuestion, answered: boolean): void {
    open = undefined;
    question.typed.length = 0;
    if (listening) input.pause();
    if (question.raw) {
      try {
        input.setRawMode?.(question.wasRaw);
      } catch {
        // The terminal is gone; there is no mode left to put back.
      }
    }
    // The Enter of a raw answer was not shown, and a question without an answer got none.
    if (!question.raw && answered) return;
    try {
      output.write('\n');
    } catch {
      // Nothing can be shown any more, and the question still has to be settled.
    }
  }

  /** Settles the open question, if any, as ended. Input that was cut off is dropped with it. */
  function endOpenQuestion(): void {
    pending = '';
    afterReturn = undefined;
    const question = open;
    if (question === undefined) return;
    leave(question, false);
    question.reject(new InputEnded());
  }

  /** Hands the open question its answer when the input holds one, and ends it when none can come. */
  function advance(): void {
    const question = open;
    if (question === undefined) return;
    const line = question.raw ? nextTyped(question) : nextLine();
    if (line === INPUT_ENDED_BY_KEY) {
      ended = true;
      endOpenQuestion();
      return;
    }
    if (line === undefined) {
      if (ended) endOpenQuestion();
      return;
    }
    leave(question, true);
    const answer = line.trim();
    question.resolve(answer === '' && question.fallback !== undefined ? question.fallback : answer);
  }

  function onData(chunk: unknown): void {
    if (typeof chunk === 'string') pending += chunk;
    else if (chunk instanceof Uint8Array) pending += decoder.write(chunk);
    advance();
  }

  /**
   * The stream ended, was closed or failed. Lines that arrived whole stay for later questions;
   * what the end cut off is dropped, with the open question or right here when none is open.
   */
  function onEnd(): void {
    ended = true;
    advance();
    if (open !== undefined) return;
    dropSecondHalf(false);
    pending = pending.slice(0, Math.max(pending.lastIndexOf('\n'), pending.lastIndexOf('\r')) + 1);
  }

  function listen(): void {
    if (!listening) {
      listening = true;
      input.on('data', onData);
      input.on('end', onEnd);
      input.on('close', onEnd);
      input.on('error', onEnd);
    }
    input.resume();
  }

  function ask(question: string, options: { secret?: boolean; default?: string } = {}): Promise<string> {
    if (open !== undefined) {
      return Promise.reject(new TypeError('one question at a time: the earlier one is still open'));
    }
    // An input that ended when nobody listened tells of it by no event any more.
    if (input.readable === false) ended = true;
    if (ended && pending === '') return Promise.reject(new InputEnded());
    return new Promise<string>((resolve, reject) => {
      const fallback = options.default;
      output.write(`${question}${fallback === undefined || fallback === '' ? '' : ` [${fallback}]`} `);
      const raw = options.secret === true && input.isTTY === true && typeof input.setRawMode === 'function';
      // A terminal of Node says which mode it is in; one that does not say is taken to be cooked.
      const wasRaw = raw && (input as { isRaw?: unknown }).isRaw === true;
      // Thrown from here, a failed switch rejects the question before anything is read.
      if (raw) input.setRawMode?.(true);
      open = { raw, wasRaw, typed: [], fallback, resolve, reject };
      advance();
      if (open !== undefined) listen();
    });
  }

  return {
    say(line) {
      output.write(`${line}\n`);
    },
    ask,
    close() {
      ended = true;
      if (listening) {
        listening = false;
        input.off('data', onData);
        input.off('end', onEnd);
        input.off('close', onEnd);
        input.off('error', onEnd);
        input.pause();
      }
      endOpenQuestion();
    },
  };
}
