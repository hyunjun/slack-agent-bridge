import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { describe, it } from 'node:test';

import type { TerminalInput, TerminalPrompter } from '../../src/adapters/terminal.ts';
import { createTerminalPrompter, InputEnded } from '../../src/adapters/terminal.ts';

/** Hard limit of one test: a question that is never settled fails instead of hanging. */
const LIMIT = { timeout: 5000 };

const CTRL_C = String.fromCharCode(3);
const CTRL_D = String.fromCharCode(4);
const BACKSPACE = String.fromCharCode(8);
const DELETE = String.fromCharCode(127);

type FakeInput = PassThrough & TerminalInput & { isRaw?: boolean };

/** An input that is no terminal: a pipe. */
function pipe(): FakeInput {
  return new PassThrough();
}

/**
 * An input that is a terminal. `modes` records every switch of its mode, and `isRaw` follows
 * them the way a terminal of Node does.
 */
function terminal(options: { raw?: boolean } = {}): { input: FakeInput; modes: boolean[] } {
  const input: FakeInput = new PassThrough();
  const modes: boolean[] = [];
  input.isTTY = true;
  input.isRaw = options.raw === true;
  input.setRawMode = (mode: boolean): void => {
    modes.push(mode);
    input.isRaw = mode;
  };
  return { input, modes };
}

/** An output that keeps everything written to it. */
function collector(): { output: Writable; text(): string } {
  const chunks: string[] = [];
  const output = new Writable({
    write(chunk: Buffer | string, _encoding, done) {
      chunks.push(chunk.toString());
      done();
    },
  });
  return { output, text: () => chunks.join('') };
}

function prompterOn(input: FakeInput): { prompter: TerminalPrompter; shown(): string } {
  const { output, text } = collector();
  return { prompter: createTerminalPrompter(input, output), shown: text };
}

/** One turn of the event loop: everything the streams had to deliver has been delivered. */
function turn(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/** How a promise stands right now, without waiting for it. */
function watch(promise: Promise<unknown>): { state(): 'pending' | 'resolved' | 'rejected' } {
  let state: 'pending' | 'resolved' | 'rejected' = 'pending';
  promise.then(
    () => {
      state = 'resolved';
    },
    () => {
      state = 'rejected';
    },
  );
  return { state: () => state };
}

/** Writes the chunks one by one, each in a turn of its own, as bytes. */
async function feed(input: FakeInput, chunks: readonly (string | Buffer)[]): Promise<void> {
  for (const chunk of chunks) {
    input.write(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    await turn();
  }
}

describe('the terminal prompter: lines out', () => {
  it('say writes the line and a line break', LIMIT, () => {
    const { prompter, shown } = prompterOn(pipe());

    prompter.say('첫 줄');
    prompter.say('');
    prompter.say('second');

    assert.equal(shown(), '첫 줄\n\nsecond\n');
  });

  it('ask writes the question and a space, without a line break', LIMIT, async () => {
    const input = pipe();
    const { prompter, shown } = prompterOn(input);

    const answer = prompter.ask('이름:');
    const asked = shown();
    input.write('x\n');
    await answer;

    assert.equal(asked, '이름: ');
    assert.equal(shown(), '이름: ');
  });

  it('ask writes the default in square brackets between the question and the space', LIMIT, async () => {
    const input = pipe();
    const { prompter, shown } = prompterOn(input);

    const answer = prompter.ask('리전:', { default: 'us-east-1' });
    input.write('\n');
    await answer;

    assert.equal(shown(), '리전: [us-east-1] ');
  });
});

describe('the terminal prompter: answers in', () => {
  it('resolves with the next line of input without surrounding whitespace', LIMIT, async () => {
    const input = pipe();
    const { prompter } = prompterOn(input);

    const answer = prompter.ask('q');
    input.write('  \t two words \t \n');

    assert.equal(await answer, 'two words');
  });

  it(
    'gives the default for an empty or blank answer, and an empty answer when there is none',
    LIMIT,
    async () => {
      const table: readonly { typed: string; fallback?: string; answer: string }[] = [
        { typed: '\n', fallback: 'kept', answer: 'kept' },
        { typed: '   \n', fallback: 'kept', answer: 'kept' },
        { typed: 'typed\n', fallback: 'kept', answer: 'typed' },
        { typed: '\n', answer: '' },
        { typed: '  \n', answer: '' },
      ];
      for (const row of table) {
        const input = pipe();
        const { prompter } = prompterOn(input);
        const options = row.fallback === undefined ? {} : { default: row.fallback };

        const answer = prompter.ask('q', options);
        input.write(row.typed);

        assert.equal(await answer, row.answer, JSON.stringify(row));
      }
    },
  );

  it('ends a line at a line feed, a carriage return or both, however the chunks fall', LIMIT, async () => {
    // Each row: the chunks as they arrive, and what two questions in a row are answered with.
    const table: readonly { chunks: readonly string[]; answers: readonly [string, string] }[] = [
      { chunks: ['one\ntwo\n'], answers: ['one', 'two'] },
      { chunks: ['one\rtwo\r'], answers: ['one', 'two'] },
      { chunks: ['one\r\ntwo\r\n'], answers: ['one', 'two'] },
      { chunks: ['one\r', '\ntwo\r', '\n'], answers: ['one', 'two'] },
      { chunks: ['on', 'e\n', 'tw', 'o\n'], answers: ['one', 'two'] },
      { chunks: ['one\n\ntwo\n'], answers: ['one', ''] },
      { chunks: ['one\r\rtwo\r'], answers: ['one', ''] },
      { chunks: ['one\r\n\r\ntwo\r\n'], answers: ['one', ''] },
      { chunks: ['one\n\rtwo\n'], answers: ['one', ''] },
    ];
    for (const row of table) {
      const input = pipe();
      const { prompter } = prompterOn(input);

      const first = prompter.ask('first');
      await feed(input, row.chunks);
      const second = prompter.ask('second');

      assert.deepEqual([await first, await second], row.answers, JSON.stringify(row.chunks));
    }
  });

  it('keeps what follows a line end in the same chunk for the next question', LIMIT, async () => {
    const input = pipe();
    const { prompter } = prompterOn(input);

    const first = prompter.ask('first');
    input.write('one\ntwo\nthr');
    const one = await first;
    const two = await prompter.ask('second');
    const third = prompter.ask('third');
    input.write('ee\n');

    assert.deepEqual([one, two, await third], ['one', 'two', 'three']);
  });

  it('reads characters of several bytes that arrive in pieces', LIMIT, async () => {
    const bytes = Buffer.from('한글 이름 🙂\n', 'utf8');
    for (let cut = 1; cut < bytes.length; cut += 1) {
      const input = pipe();
      const { prompter } = prompterOn(input);

      const answer = prompter.ask('q');
      await feed(input, [bytes.subarray(0, cut), bytes.subarray(cut)]);

      assert.equal(await answer, '한글 이름 🙂', `cut after ${cut} bytes`);
    }
  });

  it('reads an input that hands over text instead of bytes', LIMIT, async () => {
    const input = pipe();
    input.setEncoding('utf8');
    const { prompter } = prompterOn(input);

    const first = prompter.ask('first');
    input.write('한글 🙂\nsecond line\n');

    assert.equal(await first, '한글 🙂');
    assert.equal(await prompter.ask('second', { secret: true }), 'second line');
  });

  it('reads only while a question is open: what comes early waits for the next one', LIMIT, async () => {
    const input = pipe();
    const { prompter } = prompterOn(input);

    const first = prompter.ask('first');
    input.write('one\n');
    await first;
    const pausedBetween = input.isPaused();
    input.write('early\n');
    await turn();
    const second = await prompter.ask('second');

    assert.equal(pausedBetween, true, 'the input was still being read between two questions');
    assert.equal(second, 'early');
    assert.equal(input.isPaused(), true);
  });

  it('hands an answer over once: the next question waits for new input', LIMIT, async () => {
    const input = pipe();
    const { prompter } = prompterOn(input);

    const first = prompter.ask('first');
    input.write('one\n');
    await first;
    const second = prompter.ask('second');
    const watched = watch(second);
    await turn();
    const before = watched.state();
    input.write('two\n');

    assert.equal(before, 'pending');
    assert.equal(await second, 'two');
  });

  it(
    'answers the next questions, in order, with the lines that came while none was open, a secret one as well',
    LIMIT,
    async () => {
      const { input, modes } = terminal();
      const { prompter } = prompterOn(input);

      const first = prompter.ask('first');
      input.write('one\n');
      await first;
      // Typed while nothing is asked, as during a long wait: three lines, one of them empty.
      await feed(input, ['two\n', '\n', 'four\n']);
      const second = await prompter.ask('second');
      const third = await prompter.ask('third', { default: 'kept' });
      const fourth = await prompter.ask('fourth', { secret: true });
      const fifth = prompter.ask('fifth');
      const watched = watch(fifth);
      await turn();
      const afterTheLines = watched.state();
      input.write('five\n');

      assert.deepEqual([second, third, fourth], ['two', 'kept', 'four']);
      // Each line answered one question: the next one waits for new input.
      assert.equal(afterTheLines, 'pending');
      assert.equal(await fifth, 'five');
      assert.deepEqual(modes, [true, false]);
    },
  );
});

describe('the terminal prompter: an input that is no terminal', () => {
  it(
    'writes nothing behind a question that was answered: what is shown next follows it on its line',
    LIMIT,
    async () => {
      const input = pipe();
      const { prompter, shown } = prompterOn(input);

      const name = prompter.ask('이름:', { default: 'studio' });
      input.write('\n');
      await name;
      const token = prompter.ask('토큰:', { secret: true });
      input.write('secret\n');
      await token;
      prompter.say('다음 줄');
      const region = prompter.ask('리전:');
      input.write('us-east-1\n');
      await region;
      prompter.say('끝');

      // Nothing echoes on a pipe, and nothing stands in for the Enter a terminal would show.
      assert.equal(shown(), '이름: [studio] 토큰: 다음 줄\n리전: 끝\n');
    },
  );
});

describe('the terminal prompter: a secret on a terminal', () => {
  it('switches to raw mode for the question and back before the answer is handed over', LIMIT, async () => {
    const { input, modes } = terminal();
    const { prompter } = prompterOn(input);

    const answer = prompter.ask('토큰:', { secret: true });
    const whileOpen = [...modes];
    input.write('secret\r');
    const modesAtAnswer = await answer.then(() => [...modes]);

    assert.deepEqual(whileOpen, [true]);
    assert.deepEqual(modesAtAnswer, [true, false]);
    assert.equal(input.isRaw, false);
  });

  it('leaves the mode alone for a question that is no secret', LIMIT, async () => {
    const { input, modes } = terminal();
    const { prompter } = prompterOn(input);

    const answer = prompter.ask('이름:');
    input.write('plain\n');

    assert.equal(await answer, 'plain');
    assert.deepEqual(modes, []);
  });

  it('writes nothing of what is typed: only the question and one line break', LIMIT, async () => {
    const { input } = terminal();
    const { prompter, shown } = prompterOn(input);

    const answer = prompter.ask('토큰:', { secret: true });
    await feed(input, ['s', 'e', 'c', `x${BACKSPACE}`, 'ret', '\r']);

    assert.equal(await answer, 'secret');
    assert.equal(shown(), '토큰: \n');
  });

  it(
    'removes the last character with Backspace or Delete, whole and never more than is there',
    LIMIT,
    async () => {
      const table: readonly { keys: string; answer: string }[] = [
        { keys: `abc${BACKSPACE}\r`, answer: 'ab' },
        { keys: `abc${DELETE}\r`, answer: 'ab' },
        { keys: `abc${DELETE}${DELETE}${DELETE}${DELETE}${DELETE}xy\r`, answer: 'xy' },
        { keys: `${BACKSPACE}${BACKSPACE}ab\r`, answer: 'ab' },
        { keys: `가나${BACKSPACE}다\r`, answer: '가다' },
        { keys: `a🙂${DELETE}b\r`, answer: 'ab' },
        { keys: `a🙂${DELETE}${DELETE}b\r`, answer: 'b' },
      ];
      for (const row of table) {
        const { input } = terminal();
        const { prompter } = prompterOn(input);

        const answer = prompter.ask('q', { secret: true });
        input.write(row.keys);

        assert.equal(await answer, row.answer, JSON.stringify(row.keys));
      }
    },
  );

  it('takes a pasted secret in one chunk or in pieces, with any line end', LIMIT, async () => {
    const secret = 'pasted-secret-값-🙂-0123456789';
    const bytes = Buffer.from(secret, 'utf8');
    const pieces = (end: string): readonly (string | Buffer)[][] => [
      [`${secret}${end}`],
      [secret, end],
      [bytes.subarray(0, 5), bytes.subarray(5, 16), Buffer.concat([bytes.subarray(16), Buffer.from(end)])],
      // Cut inside the character of four bytes.
      [bytes.subarray(0, 19), Buffer.concat([bytes.subarray(19), Buffer.from(end)])],
      [...[...secret].map((char) => char), end],
    ];
    for (const end of ['\r', '\n', '\r\n']) {
      for (const chunks of [...pieces(end), ...(end === '\r\n' ? [[secret, '\r', '\n']] : [])]) {
        const { input, modes } = terminal();
        const { prompter, shown } = prompterOn(input);

        const answer = prompter.ask('q', { secret: true });
        await feed(input, chunks);

        const label = `${JSON.stringify(end)} in ${chunks.length} chunk(s)`;
        assert.equal(await answer, secret, label);
        assert.equal(shown(), 'q \n', label);
        assert.deepEqual(modes, [true, false], label);
      }
    }
  });

  it('keeps a second line that came with the secret for the next question', LIMIT, async () => {
    const table: readonly { chunks: readonly string[]; next: string }[] = [
      { chunks: ['secret\rnext\r'], next: 'next' },
      { chunks: ['secret\nnext\n'], next: 'next' },
      { chunks: ['secret\r\nnext\r\n'], next: 'next' },
      { chunks: ['secret\r\n', 'next\r', '\n'], next: 'next' },
    ];
    for (const row of table) {
      for (const secretNext of [false, true]) {
        const { input } = terminal();
        const { prompter } = prompterOn(input);

        const first = prompter.ask('first', { secret: true });
        await feed(input, row.chunks);
        const second = prompter.ask('second', { secret: secretNext });

        const label = `${JSON.stringify(row.chunks)} then secret=${secretNext}`;
        assert.deepEqual([await first, await second], ['secret', row.next], label);
      }
    }
  });

  it('keeps that second line whole behind a secret with characters of two code units', LIMIT, async () => {
    for (const end of ['\r', '\n', '\r\n']) {
      const { input } = terminal();
      const { prompter } = prompterOn(input);

      const first = prompter.ask('first', { secret: true });
      await feed(input, [`se🙂cr🙂et${end}next${end}`]);
      const second = prompter.ask('second', { secret: true });

      assert.deepEqual([await first, await second], ['se🙂cr🙂et', 'next'], JSON.stringify(end));
    }
  });

  it('takes Enter after the Enter of a secret for the answer to the next plain question', LIMIT, async () => {
    // Enter is a carriage return while the terminal is raw and a line feed once it is cooked again.
    const { input } = terminal();
    const { prompter } = prompterOn(input);

    const secret = prompter.ask('토큰:', { secret: true });
    input.write('secret\r');
    await secret;
    const name = prompter.ask('이름:', { default: 'studio' });
    input.write('\n');
    const named = await name;
    const region = prompter.ask('리전:', { default: 'us-east-1' });
    input.write('\n');

    assert.equal(named, 'studio');
    assert.equal(await region, 'us-east-1');
  });

  it(
    'takes a line feed after the Enter of a secret for the rest of a pasted line end where keys are read again',
    LIMIT,
    async () => {
      const { input } = terminal();
      const { prompter } = prompterOn(input);

      const first = prompter.ask('first', { secret: true });
      input.write('secret\r');
      await first;
      const second = prompter.ask('second', { secret: true });
      const watched = watch(second);
      input.write('\n');
      await turn();
      const afterLineFeed = watched.state();
      input.write('real\r');

      assert.equal(afterLineFeed, 'pending');
      assert.equal(await second, 'real');
    },
  );

  it('takes a line feed that follows something else for a line end of its own', LIMIT, async () => {
    const { input } = terminal();
    const { prompter } = prompterOn(input);

    const first = prompter.ask('first', { secret: true });
    input.write('secret\r');
    await first;
    const second = prompter.ask('second', { secret: true });
    input.write('x\r');
    await second;
    const third = prompter.ask('third', { secret: true });
    input.write('y\n\n');
    await third;

    // The first of the two line feeds ended the third answer; the second is a line of its own.
    assert.equal(await prompter.ask('fourth', { secret: true }), '');
  });

  it('ends the input at Ctrl-C and Ctrl-D: the question and every later one reject', LIMIT, async () => {
    for (const key of [CTRL_C, CTRL_D]) {
      const { input, modes } = terminal();
      const { prompter, shown } = prompterOn(input);

      const answer = prompter.ask('토큰:', { secret: true });
      input.write(`half-a-secret${key}rest\r`);
      const modesAtRejection = await answer.then(
        () => assert.fail('the question was answered'),
        (error: unknown) => {
          assert.ok(error instanceof InputEnded);
          return [...modes];
        },
      );
      const shownAtEnd = shown();

      assert.deepEqual(modesAtRejection, [true, false]);
      await assert.rejects(prompter.ask('다음:'), InputEnded);
      await assert.rejects(prompter.ask('또:', { secret: true }), InputEnded);
      assert.equal(shownAtEnd, '토큰: \n');
      assert.equal(shown(), shownAtEnd, 'a question was written after the input had ended');
      assert.deepEqual(modes, [true, false]);
    }
  });

  it('puts the terminal back when the input ends in the middle of a secret', LIMIT, async () => {
    const { input, modes } = terminal();
    const { prompter, shown } = prompterOn(input);

    const answer = prompter.ask('토큰:', { secret: true });
    input.write('half-a-secret');
    await turn();
    input.end();
    const modesAtRejection = await answer.then(
      () => assert.fail('half a secret was taken for an answer'),
      (error: unknown) => {
        assert.ok(error instanceof InputEnded);
        return [...modes];
      },
    );

    assert.deepEqual(modesAtRejection, [true, false]);
    assert.equal(shown(), '토큰: \n');
  });

  it('puts the terminal back on close(), before the open question is settled', LIMIT, async () => {
    const { input, modes } = terminal();
    const { prompter } = prompterOn(input);

    const answer = prompter.ask('토큰:', { secret: true });
    input.write('half-a-secret');
    await turn();
    prompter.close();
    const modesRightAfterClose = [...modes];

    await assert.rejects(answer, InputEnded);
    assert.deepEqual(modesRightAfterClose, [true, false]);
  });

  it('puts the terminal back into raw mode when that is how the question found it', LIMIT, async () => {
    const { input, modes } = terminal({ raw: true });
    const { prompter } = prompterOn(input);

    const answer = prompter.ask('q', { secret: true });
    input.write('secret\r');

    assert.equal(await answer, 'secret');
    assert.deepEqual(modes, [true, true]);
    assert.equal(input.isRaw, true);
  });

  it(
    'rejects the question when the terminal cannot be switched, and reads nothing for it',
    LIMIT,
    async () => {
      const { input } = terminal();
      const failure = new Error('the terminal is gone');
      input.setRawMode = () => {
        throw failure;
      };
      const { prompter } = prompterOn(input);

      await assert.rejects(prompter.ask('토큰:', { secret: true }), (error: unknown) => error === failure);

      assert.equal(input.listenerCount('data'), 0);
      const plain = prompter.ask('이름:');
      input.write('still works\n');
      assert.equal(await plain, 'still works');
    },
  );

  it('answers a secret question from a line that had arrived before it was asked', LIMIT, async () => {
    const { input, modes } = terminal();
    const { prompter, shown } = prompterOn(input);

    const first = prompter.ask('first');
    input.write('one\nearly-secret\n');
    await first;
    const second = await prompter.ask('second', { secret: true });

    assert.equal(second, 'early-secret');
    assert.deepEqual(modes, [true, false]);
    assert.equal(shown(), 'first second \n');
  });
});

describe('the terminal prompter: a secret without a terminal', () => {
  it('reads the next line as it is and switches nothing', LIMIT, async () => {
    const input = pipe();
    let switched = 0;
    input.setRawMode = () => {
      switched += 1;
    };
    const { prompter, shown } = prompterOn(input);

    const answer = prompter.ask('토큰:', { secret: true });
    input.write(`  a${BACKSPACE}b${CTRL_C}c  \n`);

    assert.equal(await answer, `a${BACKSPACE}b${CTRL_C}c`);
    assert.equal(switched, 0);
    assert.equal(shown(), '토큰: ');
  });

  it('reads a line as well when the input says it is a terminal and cannot be switched', LIMIT, async () => {
    const input = pipe();
    input.isTTY = true;
    const { prompter, shown } = prompterOn(input);

    const answer = prompter.ask('토큰:', { secret: true });
    input.write(`a${BACKSPACE}b${CTRL_C}c\n`);

    // A line, not keys: where nothing can be hidden, nothing typed is a key either.
    assert.equal(await answer, `a${BACKSPACE}b${CTRL_C}c`);
    assert.equal(shown(), '토큰: ');
  });
});

describe('the terminal prompter: one question at a time', () => {
  it(
    'rejects a second question with a TypeError while one is open, and still answers the first',
    LIMIT,
    async () => {
      const input = pipe();
      const { prompter, shown } = prompterOn(input);

      const first = prompter.ask('first');
      await assert.rejects(prompter.ask('second'), TypeError);
      await assert.rejects(prompter.ask('third', { secret: true }), TypeError);
      input.write('one\n');

      assert.equal(await first, 'one');
      assert.equal(shown(), 'first ', 'a refused question was written');
      const next = prompter.ask('next');
      input.write('two\n');
      assert.equal(await next, 'two');
    },
  );
});

describe('the terminal prompter: the end of the input', () => {
  it(
    'rejects with InputEnded when the input ends before an answer, also for every later question',
    LIMIT,
    async () => {
      const input = pipe();
      const { prompter, shown } = prompterOn(input);

      const answer = prompter.ask('first');
      input.end();

      await assert.rejects(answer, InputEnded);
      await assert.rejects(prompter.ask('second'), InputEnded);
      await assert.rejects(prompter.ask('third', { secret: true }), InputEnded);
      assert.equal(shown(), 'first \n');
    },
  );

  it('takes the end of an input that ends without being closed', LIMIT, async () => {
    // Such a stream says that it ended and nothing after that.
    const input: FakeInput = new PassThrough({ autoDestroy: false, emitClose: false });
    const { prompter, shown } = prompterOn(input);

    const answer = prompter.ask('first');
    input.end();

    await assert.rejects(answer, InputEnded);
    await assert.rejects(prompter.ask('second'), InputEnded);
    assert.equal(shown(), 'first \n');
  });

  it('names the error InputEnded and says nothing of what was typed', LIMIT, async () => {
    const input = pipe();
    const { prompter } = prompterOn(input);

    const answer = prompter.ask('q');
    input.write('typed-and-cut-off');
    await turn();
    input.end();
    const error = await answer.then(
      () => assert.fail('half a line was taken for an answer'),
      (reason: unknown) => reason,
    );

    assert.ok(error instanceof InputEnded);
    assert.equal(error.name, 'InputEnded');
    assert.equal(error.message, 'the input ended');
  });

  it('takes no half line for an answer when the input ends in the middle of it', LIMIT, async () => {
    for (const secret of [false, true]) {
      const input = pipe();
      const { prompter } = prompterOn(input);

      const answer = prompter.ask('q', { secret });
      input.end('no line end');

      await assert.rejects(answer, InputEnded, `secret=${secret}`);
    }
  });

  it('still answers later questions with lines that had arrived whole before the end', LIMIT, async () => {
    const input = pipe();
    const { prompter, shown } = prompterOn(input);

    const first = prompter.ask('first');
    input.end('one\ntwo\nthree, cut off');

    assert.equal(await first, 'one');
    assert.equal(await prompter.ask('second'), 'two');
    await assert.rejects(prompter.ask('third'), InputEnded);
    await assert.rejects(prompter.ask('fourth'), InputEnded);
    // The third question found the end while it waited; the fourth knew of it and was not written.
    assert.equal(shown(), 'first second third \n');
  });

  it('drops what was cut off when the input is lost between two questions', LIMIT, async () => {
    const input = pipe();
    const { prompter, shown } = prompterOn(input);

    const first = prompter.ask('first');
    input.write('one\ntwo\r\nthree, cut off');
    await first;
    input.destroy();
    await turn();

    assert.equal(await prompter.ask('second'), 'two');
    await assert.rejects(prompter.ask('third'), InputEnded);
    assert.equal(shown(), 'first second ');
  });

  it('takes an input that fails for one that ended, without an uncaught error', LIMIT, async () => {
    const input = pipe();
    const { prompter } = prompterOn(input);

    const answer = prompter.ask('q');
    input.destroy(new Error('EIO'));

    await assert.rejects(answer, InputEnded);
    await assert.rejects(prompter.ask('later'), InputEnded);
  });

  it(
    'rejects the first question, unwritten, on an input that had ended before anybody listened',
    LIMIT,
    async () => {
      // No event tells of such an end again: a question that waited for one would wait for ever.
      const ended = pipe();
      ended.resume();
      ended.end();
      const closed = pipe();
      closed.destroy();
      const failed = pipe();
      failed.on('error', () => {});
      failed.destroy(new Error('EIO'));
      const terminalGone = terminal();
      terminalGone.input.destroy();
      await turn();

      const inputs: readonly (readonly [string, FakeInput])[] = [
        ['ended', ended],
        ['closed', closed],
        ['failed', failed],
        ['a terminal that is gone', terminalGone.input],
      ];
      for (const [what, input] of inputs) {
        const { prompter, shown } = prompterOn(input);

        await assert.rejects(prompter.ask('first'), InputEnded, what);
        await assert.rejects(prompter.ask('second', { secret: true }), InputEnded, what);
        assert.equal(shown(), '', what);
        assert.equal(input.listenerCount('data'), 0, what);
      }
      assert.deepEqual(terminalGone.modes, []);
    },
  );

  it('still answers from an input that has ended and holds a line nobody has read', LIMIT, async () => {
    const input = pipe();
    input.end('one\ncut off');
    await turn();
    const { prompter, shown } = prompterOn(input);

    assert.equal(await prompter.ask('first'), 'one');
    await assert.rejects(prompter.ask('second'), InputEnded);
    await assert.rejects(prompter.ask('third'), InputEnded);
    assert.equal(shown().startsWith('first '), true);
  });
});

describe('the terminal prompter: close()', () => {
  it('settles an open question as ended and makes every later question reject', LIMIT, async () => {
    const input = pipe();
    const { prompter, shown } = prompterOn(input);

    const answer = prompter.ask('first');
    const readingWhileOpen = !input.isPaused();
    prompter.close();
    const pausedAfterClose = input.isPaused();

    await assert.rejects(answer, InputEnded);
    await assert.rejects(prompter.ask('second'), InputEnded);
    assert.equal(shown(), 'first \n');
    assert.equal(readingWhileOpen, true);
    assert.equal(pausedAfterClose, true, 'the input was still being read after close()');
  });

  it('stops reading: no listener is left on the input and the stream is paused', LIMIT, async () => {
    const input = pipe();
    const { prompter } = prompterOn(input);
    const before = ['data', 'end', 'close', 'error'].map((event) => input.listenerCount(event));

    const answer = prompter.ask('first');
    input.write('one\n');
    await answer;
    prompter.close();
    input.write('after the close\n');
    await turn();

    assert.deepEqual(
      ['data', 'end', 'close', 'error'].map((event) => input.listenerCount(event)),
      before,
    );
    assert.equal(input.isPaused(), true);
    await assert.rejects(prompter.ask('later'), InputEnded);
  });

  it('drops what had arrived for later questions', LIMIT, async () => {
    const input = pipe();
    const { prompter } = prompterOn(input);

    const first = prompter.ask('first');
    input.write('one\ntwo\n');
    await first;
    prompter.close();

    await assert.rejects(prompter.ask('second'), InputEnded);
  });

  it('can be called before any question and more than once', LIMIT, async () => {
    const { input, modes } = terminal();
    const { prompter, shown } = prompterOn(input);

    prompter.close();
    prompter.close();

    await assert.rejects(prompter.ask('q', { secret: true }), InputEnded);
    assert.deepEqual(modes, []);
    assert.equal(shown(), '');
    assert.equal(input.listenerCount('data'), 0);
  });
});
