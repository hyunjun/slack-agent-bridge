import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import type {
  HookInput,
  Options,
  PermissionResult,
  SDKMessage,
  SDKUserMessage,
  SpawnedProcess,
} from '@anthropic-ai/claude-agent-sdk';
import type { BashInput } from '@anthropic-ai/claude-agent-sdk/sdk-tools';

import {
  CLAUDE_TOOLS,
  type ClaudeRuntime,
  type ClaudeSpawnInfo,
  COMMAND_TIMEOUTS,
  type CommandTimeouts,
  classifyError,
  createClaudeDriver,
  createNormalizer,
  createProcessTracker,
  describePermission,
  type ProcessRow,
  toolLabel,
  wholeProcessTable,
} from '../../src/adapters/claude.ts';
import { buildChildEnv } from '../../src/adapters/env.ts';
import type { AgentEvent, ErrorClass, PermissionDecision, PermissionRequest } from '../../src/core/types.ts';
import type { AgentSession, SessionSpec } from '../../src/ports.ts';
import {
  Bench,
  call,
  commandsRun,
  descendantsOf,
  eventually,
  FAKE_USAGE,
  FakeAnthropic,
  type FakeToolUse,
  fail,
  inSequence,
  type OpenOptions,
  processTable,
  type RequestView,
  type RunningSession,
  recordingLogger,
  sandboxedNoOpRuns,
  say,
  skipUnless,
  strayProcesses,
  TEST_INSTRUCTIONS,
  TEST_MODEL,
  type TestDecide,
  type TestDirs,
  testBaseEnv,
  uniqueSleep,
  withUsage,
} from '../fakes/fake-anthropic.ts';

// The real Claude Agent SDK and its bundled CLI against a local fake model. No test here reaches a
// real provider: the agent process gets an allowlisted environment that points at the fake, and
// every test asserts that the fake received the model traffic.

type StartOptions = Omit<OpenOptions, 'dirs' | 'env'> & {
  dirs?: TestDirs;
  sandbox?: boolean;
  /** Additions to the allowlisted environment, on purpose. */
  env?: Record<string, string>;
  interruptGraceMs?: number;
  /** How long commands may run; the defaults of the driver when absent. */
  commandTimeoutMs?: CommandTimeouts;
};

type Started = RunningSession & { dirs: TestDirs; spawned: ClaudeSpawnInfo[] };

async function start(bench: Bench, fake: FakeAnthropic, options: StartOptions = {}): Promise<Started> {
  const {
    dirs = bench.dirs(),
    sandbox = false,
    env = {},
    interruptGraceMs,
    commandTimeoutMs,
    ...rest
  } = options;
  const spawned: ClaudeSpawnInfo[] = [];
  const driver = createClaudeDriver({
    isProtected: () => false,
    logger: recordingLogger(),
    claudeConfigDir: dirs.config,
    sandbox,
    onSpawn: (info) => spawned.push(info),
    ...(interruptGraceMs === undefined ? {} : { interruptGraceMs }),
    ...(commandTimeoutMs === undefined ? {} : { commandTimeoutMs }),
  });
  const running = await bench.open(driver, {
    dirs,
    env: buildChildEnv(testBaseEnv(dirs), { ...fake.env(), ...env }),
    ...rest,
  });
  return { ...running, dirs, spawned };
}

const types = (events: readonly AgentEvent[]): string[] => events.map((event) => event.type);

/** Markers ("MARK-ONE") of the messages a request carries from the owner, in order. */
const marksOf = (view: RequestView): string[] =>
  view.inputTexts.flatMap((text) => text.match(/MARK-[A-Z]+/g) ?? []);

const LONG_COMMAND = "sh -c 'echo started > started.txt; sleep 30; echo finished > finished.txt'";

/**
 * The command lines of every living process that carry `mark`, wherever the process hangs in the
 * process table: a command the CLI runs shows up as the shell it was handed to and as whatever
 * that shell started.
 */
const runningWith = (mark: string): string[] =>
  processTable()
    .filter((row) => row.command.includes(mark))
    .map((row) => row.command);

/** The Bash tool as the newest request offered it to the model: its description and its parameters. */
function offeredBash(fake: FakeAnthropic): { description: string; parameters: string[] } {
  type Offered = { name?: unknown; description?: unknown; input_schema?: { properties?: object } };
  const tools = fake.lastModelRequest().body.tools as Offered[] | undefined;
  const bash = (tools ?? []).find((tool) => tool.name === 'Bash');
  assert.ok(bash !== undefined, 'the model was offered the Bash tool');
  return {
    description: String(bash.description),
    parameters: Object.keys(bash.input_schema?.properties ?? {}),
  };
}

/** How a turn ends that the bridge interrupted. */
const INTERRUPTED: AgentEvent = {
  type: 'turn_end',
  outcome: 'interrupted',
  error: { class: 'interrupted', message: 'The turn was stopped.' },
};

/**
 * What holds for every method of a session that has ended, by `close()` or by a fatal event, once
 * its events have ended too.
 */
async function assertEnded(session: AgentSession): Promise<void> {
  // Called in one go: a method that threw instead of returning a promise would fail right here.
  const calls = {
    send: session.send('Too late.', 'too-late'),
    interrupt: session.interrupt(),
    setMode: session.setMode('auto'),
    close: session.close(),
  };
  await assert.rejects(calls.send, /closed/);
  assert.equal(await calls.interrupt, undefined);
  assert.equal(await calls.setMode, 'now');
  assert.equal(await calls.close, undefined);
  assert.deepEqual(session.processGroups().groups, []);
}

/**
 * A host that leaves every request open and keeps it with its signal, to see what voids one. It
 * approves a request at the very moment it learns that the request is void, which is too late.
 */
function lateHost() {
  const asked: { request: PermissionRequest; signal: AbortSignal }[] = [];
  let announce = (): void => {};
  return {
    asked,
    decide: (request: PermissionRequest, signal: AbortSignal): Promise<PermissionDecision> => {
      asked.push({ request, signal });
      announce();
      return new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve({ allow: true }));
      });
    },
    /** Resolves once the host has been asked `count` times. */
    async until(count: number): Promise<void> {
      while (asked.length < count) {
        await new Promise<void>((resolve) => {
          announce = resolve;
        });
      }
    },
  };
}

const needsSandbox = skipUnless(sandboxedNoOpRuns(), 'the OS sandbox');

/** Each real-binary test finishes well within this; a stuck one fails instead of hanging. */
const REAL = { timeout: 60_000 } as const;
/** For a test in which the agent really runs a command, which not every machine can do. */
const SHELL = { ...REAL, skip: skipUnless(commandsRun(), 'running a command through the agent') } as const;
/**
 * For a test in which a sandboxed command reaches for a host: it needs the OS sandbox, which is
 * what asks about the host, and a program that opens the connection.
 */
const REACHING = {
  ...REAL,
  skip: needsSandbox || (existsSync('/usr/bin/curl') ? false : 'needs /usr/bin/curl'),
} as const;

describe('Claude driver against the real CLI and a fake model', () => {
  const bench = new Bench();
  afterEach(() => bench.teardown());

  it('reports a plain turn as session, turn_start, text, usage and turn_end', REAL, async () => {
    const fake = await bench.fake(() => say('Hello from the fake.'));
    const run = await start(bench, fake);

    await run.session.send('Say hello.', 'm1');
    const events = await run.turn();

    fake.assertReceivedModelRequest();
    assert.deepEqual(types(events), ['session', 'turn_start', 'text', 'usage', 'turn_end']);
    const [session, , text, usage, end] = events;
    assert.ok(session?.type === 'session' && /^[0-9a-f-]{36}$/.test(session.agentSessionId));
    assert.equal(session.model, TEST_MODEL);
    assert.deepEqual(text, { type: 'text', text: 'Hello from the fake.' });
    assert.ok(usage?.type === 'usage');
    assert.equal(usage.inputTokens, FAKE_USAGE.inputTokens);
    assert.equal(usage.outputTokens, FAKE_USAGE.outputTokens);
    assert.equal(usage.cachedInputTokens, 0, 'the fake reports no input read from a cache');
    assert.deepEqual(end, { type: 'turn_end', outcome: 'completed' });
    const view = fake.lastModelRequest().view;
    assert.ok(view.has('Say hello.'), 'the model received the prompt');
    assert.ok(view.system.includes(TEST_INSTRUCTIONS), 'the instructions are appended to the system prompt');
  });

  it('runs with the model and the effort of the session spec', REAL, async () => {
    const fake = await bench.fake(() => say('ok'));
    const run = await start(bench, fake, { model: 'claude-test-model-b', effort: 'low' });

    await run.session.send('Hello.', 'm1');
    const [session] = await run.turn();

    fake.assertReceivedModelRequest();
    const request = fake.lastModelRequest();
    assert.equal(request.model, 'claude-test-model-b');
    assert.deepEqual(request.body.output_config, { effort: 'low' });
    assert.ok(session?.type === 'session' && session.model === 'claude-test-model-b');
  });

  it("reports each turn's own tokens and cost, not the running totals of the CLI", REAL, async () => {
    const fake = await bench.fake(() => say('ok'));
    const run = await start(bench, fake);

    await run.session.send('One.', 'm1');
    const first = (await run.turn()).find((event) => event.type === 'usage');
    await run.session.send('Two.', 'm2');
    const second = (await run.turn()).find((event) => event.type === 'usage');

    fake.assertReceivedModelRequest();
    assert.ok(first?.type === 'usage' && second?.type === 'usage');
    assert.equal(second.inputTokens, first.inputTokens);
    assert.equal(second.outputTokens, first.outputTokens);
    assert.ok(typeof first.costUsd === 'number' && first.costUsd > 0);
    assert.ok(typeof second.costUsd === 'number' && Math.abs(second.costUsd - first.costUsd) < 1e-9);
  });

  it(
    'reports all input of a turn as input tokens and the part that was read from a cache as cached input',
    REAL,
    async () => {
      const bridge = bench.dirs();
      const write = call('Write', { file_path: join(bridge.project, 'notes.txt'), content: 'x\n' });
      // What the model service counts for the two requests of the first turn: input that was
      // written to a cache, input that was read from one, and input that was neither.
      const calling = { inputTokens: 13, cacheCreationTokens: 200, cacheReadTokens: 3_000, outputTokens: 9 };
      const answering = { inputTokens: 5, cacheReadTokens: 3_200, outputTokens: 4 };
      const fake = await bench.fake((view) => {
        if (view.has('MARK-PLAIN')) return withUsage(say('plain'), { inputTokens: 21, outputTokens: 3 });
        return view.resultOf(write) ? withUsage(say('Written.'), answering) : withUsage(write, calling);
      });
      const run = await start(bench, fake, { dirs: bridge });

      await run.session.send('Write the notes.', 'm1');
      const cached = (await run.turn()).find((event) => event.type === 'usage');
      await run.session.send('MARK-PLAIN answer without a cache.', 'm2');
      const plain = (await run.turn()).find((event) => event.type === 'usage');

      fake.assertReceivedModelRequest();
      assert.ok(cached?.type === 'usage' && plain?.type === 'usage');
      // [all input, the part of it that was read from a cache, output]
      const counts = (usage: typeof cached): unknown[] => [
        usage.inputTokens,
        usage.cachedInputTokens,
        usage.outputTokens,
      ];
      // All three parts are input the model processed; only what was read from a cache is cached.
      assert.deepEqual(counts(cached), [13 + 200 + 3_000 + 5 + 3_200, 3_000 + 3_200, 9 + 4]);
      assert.ok(
        (cached.cachedInputTokens ?? 0) <= cached.inputTokens,
        'the part is never more than the whole',
      );
      // The counts are those of each turn: nothing of the first turn is counted again.
      assert.deepEqual(counts(plain), [21, 0, 3]);
    },
  );

  it('asks the host before a Write, creates the file on approval and reports the step', REAL, async () => {
    const bridge = bench.dirs();
    const target = join(bridge.project, 'notes.txt');
    const write = call('Write', { file_path: target, content: 'first line\nsecond line\n' });
    const fake = await bench.fake((view) => (view.resultOf(write) ? say('Written.') : write));
    const run = await start(bench, fake, { dirs: bridge });

    await run.session.send('Write the notes.', 'm1');
    const events = await run.turn();

    fake.assertReceivedModelRequest();
    assert.deepEqual(run.requests, [
      {
        id: write.id,
        tool: 'Write',
        summary: 'Write: notes.txt',
        kind: 'edit',
        detail: `${target}\n+++ new content\nfirst line\nsecond line\n`,
        paths: [target],
        escalation: false,
      },
    ]);
    assert.equal(readFileSync(target, 'utf8'), 'first line\nsecond line\n');
    assert.deepEqual(
      events.filter((event) => event.type === 'step'),
      [
        { type: 'step', id: write.id, phase: 'start', label: 'Write: notes.txt' },
        { type: 'step', id: write.id, phase: 'end', label: 'Write: notes.txt', ok: true },
      ],
    );
    // The turn asked the model twice, for the call and for the answer: its usage covers both.
    assert.deepEqual(types(events).slice(-2), ['usage', 'turn_end']);
    const usage = events.at(-2);
    assert.ok(usage?.type === 'usage');
    assert.equal(usage.inputTokens, 2 * FAKE_USAGE.inputTokens);
    assert.equal(usage.outputTokens, 2 * FAKE_USAGE.outputTokens);
    assert.deepEqual(events.at(-1), { type: 'turn_end', outcome: 'completed' });
  });

  it('leaves no file when the host denies, and gives the model the reason', REAL, async () => {
    const bridge = bench.dirs();
    const target = join(bridge.project, 'notes.txt');
    const write = call('Write', { file_path: target, content: 'never written\n' });
    const fake = await bench.fake((view) => (view.resultOf(write) ? say('Understood.') : write));
    const run = await start(bench, fake, {
      dirs: bridge,
      decide: () => ({ allow: false, message: 'DENIAL-REASON: not in this directory' }),
    });

    await run.session.send('Write the notes.', 'm1');
    const events = await run.turn();

    fake.assertReceivedModelRequest();
    assert.equal(run.requests.length, 1);
    assert.equal(existsSync(target), false);
    const result = fake.lastModelRequest().view.resultOf(write);
    assert.equal(result?.isError, true);
    assert.ok(result?.text.includes('DENIAL-REASON: not in this directory'));
    const stepEnd = events.find((event) => event.type === 'step' && event.phase === 'end');
    assert.ok(stepEnd?.type === 'step' && stepEnd.ok === false);
    assert.deepEqual(events.at(-1), { type: 'turn_end', outcome: 'completed' });
  });

  it('does not ask the host about a Read inside the working directory', REAL, async () => {
    const bridge = bench.dirs();
    writeFileSync(join(bridge.project, 'readme.txt'), 'CONTENT-OF-THE-FILE\n');
    const read = call('Read', { file_path: join(bridge.project, 'readme.txt') });
    const fake = await bench.fake((view) => (view.resultOf(read) ? say('Read.') : read));
    const run = await start(bench, fake, { dirs: bridge });

    await run.session.send('Read the file.', 'm1');
    const events = await run.turn();

    fake.assertReceivedModelRequest();
    assert.deepEqual(run.requests, []);
    assert.ok(fake.lastModelRequest().view.resultOf(read)?.text.includes('CONTENT-OF-THE-FILE'));
    const stepEnd = events.find((event) => event.type === 'step' && event.phase === 'end');
    assert.deepEqual(stepEnd, {
      type: 'step',
      id: read.id,
      phase: 'end',
      label: 'Read: readme.txt',
      ok: true,
    });
  });

  it('tells the host where a command runs once the shell has changed directory', SHELL, async () => {
    const bridge = bench.dirs();
    mkdirSync(join(bridge.project, 'sub'));
    // "cd" inside the working directory needs no approval; the next command runs in "sub".
    const move = call('Bash', { command: 'cd sub', description: 'move' });
    const write = call('Bash', { command: 'echo here > written.txt', description: 'write' });
    const fake = await bench.fake(inSequence([move, write]));
    const run = await start(bench, fake, { dirs: bridge });

    await run.session.send('Run both commands.', 'm1');
    await run.turn();

    fake.assertReceivedModelRequest();
    assert.deepEqual(
      run.requests.map((request) => [request.id, request.kind, request.cwd, request.paths]),
      [[write.id, 'command', join(bridge.project, 'sub'), [join(bridge.project, 'sub', 'written.txt')]]],
    );
    assert.equal(readFileSync(join(bridge.project, 'sub', 'written.txt'), 'utf8'), 'here\n');
  });

  it(
    'names the directory a command runs in with symbolic links resolved, and the shell does not stay outside the working directory',
    SHELL,
    async () => {
      const bridge = bench.dirs();
      const sub = join(bridge.project, 'sub');
      mkdirSync(sub);
      // A link to a directory inside the working directory, a link that leads out of it, and out
      // there a link that leads back in.
      symlinkSync(sub, join(bridge.project, 'inner-link'));
      symlinkSync(bridge.outside, join(bridge.project, 'out-link'));
      symlinkSync(sub, join(bridge.outside, 'back'));
      const move = (to: string): FakeToolUse => call('Bash', { command: `cd ${to}`, description: 'move' });
      const write = (name: string): FakeToolUse =>
        call('Bash', { command: `echo here > ${name}.txt`, description: 'write' });
      const [one, two, three] = [write('one'), write('two'), write('three')];
      const leave = move('../out-link');
      const fake = await bench.fake(
        inSequence([
          move('inner-link'),
          one,
          leave,
          two,
          move(join(bridge.project, 'out-link', 'back')),
          three,
        ]),
      );
      const run = await start(bench, fake, { dirs: bridge });

      await run.session.send('Run every command.', 'm1');
      await run.turn();

      fake.assertReceivedModelRequest();
      assert.deepEqual(
        run.requests.map((request) => [request.id, request.cwd, request.paths]),
        [
          // Through the link the shell stands in the directory itself, and is reported there.
          [one.id, sub, [join(sub, 'one.txt')]],
          // The CLI asks before the shell follows a link out, and names where the link leads.
          [leave.id, sub, [bridge.outside]],
          // Approved, the shell still does not stay out there: the CLI puts it back.
          [two.id, bridge.project, [join(bridge.project, 'two.txt')]],
          // Out and back in through two links is the directory inside, under its own name.
          [three.id, sub, [join(sub, 'three.txt')]],
        ],
      );
      // Each command ran where the host was told.
      assert.equal(readFileSync(join(sub, 'one.txt'), 'utf8'), 'here\n');
      assert.equal(readFileSync(join(bridge.project, 'two.txt'), 'utf8'), 'here\n');
      assert.equal(readFileSync(join(sub, 'three.txt'), 'utf8'), 'here\n');
    },
  );

  it(
    'names the directory of a command canonically when the working directory was given through a symbolic link',
    SHELL,
    async () => {
      const bridge = bench.dirs();
      mkdirSync(join(bridge.project, 'sub'));
      const linked = join(bridge.root, 'project-link');
      symlinkSync(bridge.project, linked);
      const first = call('Bash', { command: 'echo here > first.txt', description: 'write' });
      const second = call('Bash', { command: 'echo here > second.txt', description: 'write' });
      const fake = await bench.fake(
        inSequence([first, call('Bash', { command: 'cd sub', description: 'move' }), second]),
      );
      const run = await start(bench, fake, { dirs: { ...bridge, project: linked } });

      await run.session.send('Run every command.', 'm1');
      await run.turn();

      fake.assertReceivedModelRequest();
      // Not under the name the session was given: under the one the directory has on disk.
      assert.deepEqual(
        run.requests.map((request) => [request.id, request.cwd]),
        [
          [first.id, bridge.project],
          [second.id, join(bridge.project, 'sub')],
        ],
      );
    },
  );

  it(
    'names the directory a command really runs in when a link has taken the place of the one the shell stood in',
    SHELL,
    async () => {
      const bridge = bench.dirs();
      const sub = join(bridge.project, 'sub');
      mkdirSync(sub);
      const move = call('Bash', { command: 'cd sub', description: 'move' });
      // The command writes down where it runs, into the working directory.
      const where = join(bridge.project, 'where.txt');
      const look = call('Bash', { command: `pwd -P > ${where}`, description: 'look' });
      let swapped = false;
      const fake = await bench.fake((view) => {
        if (!view.resultOf(move)) return move;
        if (!swapped) {
          // Between the two commands the name the shell stands in comes to lead somewhere else.
          renameSync(sub, join(bridge.project, 'sub-moved'));
          symlinkSync(bridge.outside, sub);
          swapped = true;
        }
        return view.resultOf(look) ? say('done') : look;
      });
      const run = await start(bench, fake, { dirs: bridge });

      await run.session.send('Run both commands.', 'm1');
      await run.turn();

      fake.assertReceivedModelRequest();
      // The CLI still says that its shell stands in "sub" (measured), which reads as a place
      // inside the working directory. The driver looks again when it is asked.
      assert.deepEqual(
        run.requests.map((request) => [request.id, request.cwd, request.paths]),
        [[look.id, bridge.outside, [where]]],
      );
      assert.equal(
        readFileSync(where, 'utf8'),
        `${bridge.outside}\n`,
        'the command ran where the host was told',
      );
    },
  );

  it('lets a message sent during a turn join that turn', REAL, async () => {
    const bridge = bench.dirs();
    const write = call('Write', { file_path: join(bridge.project, 'notes.txt'), content: 'x\n' });
    const fake = await bench.fake((view) =>
      view.resultOf(write) ? say(`seen: ${marksOf(view).join(',')}`) : write,
    );
    // The follow-up is sent while the turn waits for the approval, and the approval is given only
    // after the SDK has written the follow-up to the process: the order on the pipe is fixed.
    const sendFollowUp = (): Promise<void> => run.session.send('MARK-SECOND sent during the turn', 'm2');
    const run: Started = await start(bench, fake, {
      dirs: bridge,
      decide: async () => {
        await sendFollowUp();
        return { allow: true };
      },
    });

    await run.session.send('MARK-FIRST write the notes', 'm1');
    const events = await run.turn();

    fake.assertReceivedModelRequest();
    assert.deepEqual(types(events), ['session', 'turn_start', 'step', 'step', 'text', 'usage', 'turn_end']);
    assert.deepEqual(events[4], { type: 'text', text: 'seen: MARK-FIRST,MARK-SECOND' });
    assert.equal(fake.modelRequests().length, 2, 'the tool call and one answer: a single turn');
    // The turn took the follow-up in: nothing is left over that would start another.
    assert.deepEqual(events.at(-1), { type: 'turn_end', outcome: 'completed' });
  });

  it(
    'says that more follows when a message came too late to join the turn, and runs its turn unasked',
    REAL,
    async () => {
      let announce = (): void => {};
      const asked = new Promise<void>((resolve) => {
        announce = resolve;
      });
      let release = (): void => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const fake = await bench.fake(async (view) => {
        // The answer to the first message is held back until the process has the second one. The
        // turn calls no tool, so there is no place left where the second message could join it.
        if (!view.has('MARK-SECOND')) {
          announce();
          await held;
        }
        return say(`seen: ${marksOf(view).join(',')}`);
      });
      const run = await start(bench, fake);

      await run.session.send('MARK-FIRST answer this', 'm1');
      await asked;
      await run.session.send('MARK-SECOND sent while the answer is being written', 'm2');
      release();
      const first = await run.turn();
      // Nothing is sent from here on: the second turn starts by itself.
      const second = await run.turn();

      fake.assertReceivedModelRequest();
      assert.deepEqual(types(first), ['session', 'turn_start', 'text', 'usage', 'turn_end']);
      assert.deepEqual(first[2], { type: 'text', text: 'seen: MARK-FIRST' });
      assert.deepEqual(first.at(-1), { type: 'turn_end', outcome: 'completed', more: true });
      assert.deepEqual(types(second), ['turn_start', 'text', 'usage', 'turn_end']);
      assert.deepEqual(second[1], { type: 'text', text: 'seen: MARK-FIRST,MARK-SECOND' });
      assert.deepEqual(second.at(-1), { type: 'turn_end', outcome: 'completed' });
    },
  );

  it(
    'ends an interrupted turn as interrupted, drops the queued follow-up and stays usable',
    SHELL,
    async () => {
      const long = call('Bash', { command: LONG_COMMAND, description: 'a long command' });
      const fake = await bench.fake((view) =>
        marksOf(view).at(-1) === 'MARK-LONG' && !view.resultOf(long)
          ? long
          : say(`seen: ${marksOf(view).join(',')}`),
      );
      const run = await start(bench, fake);

      await run.session.send('MARK-LONG run the long command', 'm1');
      await eventually(() => existsSync(join(run.dirs.project, 'started.txt')), 'the long command to start');
      const command = await eventually(
        () => bench.observeProcesses().find((row) => row.command === 'sleep 30'),
        'the long command to run',
      );
      await run.session.send('MARK-QUEUED a follow-up while the command runs', 'm2');
      await run.session.interrupt();
      const interrupted = await run.turn();

      // The follow-up was dropped with the turn, so the end of the turn promises nothing more.
      assert.deepEqual(interrupted.at(-1), INTERRUPTED);
      assert.deepEqual(types(interrupted).slice(-2), ['usage', 'turn_end']);
      const stepEnd = interrupted.find((event) => event.type === 'step' && event.phase === 'end');
      assert.ok(stepEnd?.type === 'step' && stepEnd.ok === false);
      // The interrupt stops the command of the turn as well; the session itself is still open.
      await eventually(
        () => !processTable().some((row) => row.pid === command.pid && row.command === command.command),
        'the interrupted command to end',
      );

      await run.session.send('MARK-AFTER a new message', 'm3');
      const next = await run.turn();

      fake.assertReceivedModelRequest();
      assert.deepEqual(types(next), ['turn_start', 'text', 'usage', 'turn_end']);
      assert.deepEqual(next[1], { type: 'text', text: 'seen: MARK-LONG,MARK-AFTER' });
      assert.equal(types(run.events).filter((type) => type === 'turn_start').length, 2);
      const sawQueued = fake.requests.filter((request) =>
        JSON.stringify(request.messages).includes('MARK-QUEUED'),
      );
      assert.equal(sawQueued.length, 0, 'the queued follow-up never reached the model');
      assert.equal(existsSync(join(run.dirs.project, 'finished.txt')), false);
    },
  );

  it(
    'starts a message sent during an interrupt as the next turn, and the interrupt does not wait for it',
    SHELL,
    async () => {
      const long = call('Bash', { command: LONG_COMMAND, description: 'a long command' });
      let release = (): void => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const fake = await bench.fake(async (view) => {
        if (marksOf(view).at(-1) === 'MARK-LONG' && !view.resultOf(long)) return long;
        // The answer to the later message is held back until the interrupt has resolved: an
        // interrupt that waited for the turn of that message would never resolve.
        await held;
        return say(`seen: ${marksOf(view).join(',')}`);
      });
      const run = await start(bench, fake);

      await run.session.send('MARK-LONG run the long command', 'm1');
      await eventually(() => existsSync(join(run.dirs.project, 'started.txt')), 'the long command to start');
      bench.observeProcesses();
      const stopping = run.session.interrupt();
      const sending = run.session.send('MARK-AFTER sent while the interrupt runs', 'm2');
      await stopping;
      const interrupted = await run.turn();
      release();
      await sending;
      const next = await run.turn();

      fake.assertReceivedModelRequest();
      // The message that waited for the interrupt is input no turn has taken up: more follows.
      assert.deepEqual(interrupted.at(-1), { ...INTERRUPTED, more: true });
      assert.deepEqual(types(next), ['turn_start', 'text', 'usage', 'turn_end']);
      assert.deepEqual(next[1], { type: 'text', text: 'seen: MARK-LONG,MARK-AFTER' });
      assert.deepEqual(next.at(-1), { type: 'turn_end', outcome: 'completed' });
    },
  );

  it('voids an open permission request when its turn is interrupted and stays usable', REAL, async () => {
    const bridge = bench.dirs();
    const target = join(bridge.project, 'notes.txt');
    const write = call('Write', { file_path: target, content: 'never written\n' });
    const fake = await bench.fake((view) =>
      marksOf(view).at(-1) === 'MARK-WRITE' && !view.resultOf(write)
        ? write
        : say(`seen: ${marksOf(view).join(',')}`),
    );
    const host = lateHost();
    const run = await start(bench, fake, { dirs: bridge, decide: host.decide });

    await run.session.send('MARK-WRITE write the notes', 'm1');
    await host.until(1);
    const asked = host.asked[0];
    assert.ok(asked !== undefined && asked.request.id === write.id && !asked.signal.aborted);
    await run.session.interrupt();

    assert.equal(asked.signal.aborted, true, 'the request is void once the interrupt has resolved');
    assert.deepEqual((await run.turn()).at(-1), INTERRUPTED);

    // With no turn running an interrupt has nothing to stop. It resolves without the process,
    // which cannot answer while it is stopped, and nothing is reported.
    const pid = run.spawned[0]?.pid;
    assert.ok(pid !== undefined);
    process.kill(pid, 'SIGSTOP');
    await run.session.interrupt();
    process.kill(pid, 'SIGCONT');
    await run.session.send('MARK-AFTER a new message', 'm2');
    const next = await run.turn();

    fake.assertReceivedModelRequest();
    assert.deepEqual(types(next), ['turn_start', 'text', 'usage', 'turn_end']);
    assert.deepEqual(next[1], { type: 'text', text: 'seen: MARK-WRITE,MARK-AFTER' });
    assert.equal(host.asked.length, 1);
    assert.equal(existsSync(target), false, 'the approval that came with the interrupt ran nothing');
  });

  it(
    'gives up on a process that does not end its turn after an interrupt and leaves nothing running',
    SHELL,
    async () => {
      const long = call('Bash', { command: LONG_COMMAND, description: 'a long command' });
      const fake = await bench.fake((view) => (view.resultOf(long) ? say('done') : long));
      const run = await start(bench, fake, { interruptGraceMs: 300 });

      await run.session.send('Run the long command.', 'm1');
      await eventually(() => existsSync(join(run.dirs.project, 'started.txt')), 'the long command to start');
      bench.observeProcesses();
      const pid = run.spawned[0]?.pid;
      assert.ok(pid !== undefined);
      // A stopped process reads no request and answers none: it stands for a CLI that hangs.
      process.kill(pid, 'SIGSTOP');
      await run.session.interrupt();
      const events = await run.turn();
      await run.ended;

      fake.assertReceivedModelRequest();
      const fatal = events.at(-1);
      assert.ok(fatal?.type === 'fatal' && fatal.resumable === true);
      assert.match(fatal.message, /did not end its turn within 300 ms/);
      // Teardown proves that the stopped process and its command are gone.
      await assertEnded(run.session);
    },
  );

  it('continues the earlier conversation when a new session object resumes it', REAL, async () => {
    const bridge = bench.dirs();
    const fake = await bench.fake((view) => say(`answer ${marksOf(view).length}`));
    const first = await start(bench, fake, { dirs: bridge });
    await first.session.send('MARK-ONE remember this', 'm1');
    const [opened] = await first.turn();
    assert.ok(opened?.type === 'session');
    await first.session.close();

    const second = await start(bench, fake, { dirs: bridge, resume: opened.agentSessionId });
    // The same bridge message id as before the resume: the new session object must deliver it.
    await second.session.send('MARK-TWO continue', 'm1');
    const events = await second.turn();

    fake.assertReceivedModelRequest();
    assert.deepEqual(types(events), ['session', 'turn_start', 'text', 'usage', 'turn_end']);
    assert.deepEqual(events[0], {
      type: 'session',
      agentSessionId: opened.agentSessionId,
      model: TEST_MODEL,
    });
    assert.deepEqual(events[2], { type: 'text', text: 'answer 2' });
    const view = fake.lastModelRequest().view;
    assert.deepEqual(marksOf(view), ['MARK-ONE', 'MARK-TWO']);
    assert.deepEqual(view.assistantTexts, ['answer 1']);
    // The CLI's cost total now includes the turns before the resume; there is no baseline for it.
    const usage = events[3];
    assert.ok(usage?.type === 'usage' && usage.costUsd === undefined);
  });

  it('leaves no claude process and no command behind after close()', SHELL, async () => {
    const long = call('Bash', { command: LONG_COMMAND, description: 'a long command' });
    const fake = await bench.fake((view) => (view.resultOf(long) ? say('done') : long));
    const opened = Date.now();
    const run = await start(bench, fake);

    await run.session.send('Run the long command.', 'm1');
    await eventually(() => existsSync(join(run.dirs.project, 'started.txt')), 'the long command to start');
    const command = await eventually(
      () => bench.observeProcesses().find((row) => row.command === 'sleep 30'),
      'the long command to run',
    );
    const { groups, readAt } = await eventually(() => {
      const tracked = run.session.processGroups();
      return tracked.groups.includes(command.pgid) ? tracked : undefined;
    }, 'the group of the command to be tracked');
    // The list is as old as the reading it comes from, which lies between the open and now.
    assert.ok(readAt >= opened && readAt <= Date.now(), `read at ${readAt}`);
    fake.assertReceivedModelRequest();
    const cli = run.spawned[0]?.pid;
    assert.ok(cli !== undefined && groups.includes(cli), 'the group of the CLI is tracked');
    // Nothing else is tracked than groups of the CLI and of what runs below it. On Linux the CLI
    // starts a command inside bubblewrap, whose processes lead groups of their own.
    const below = new Set([cli, ...descendantsOf(cli).map((row) => row.pgid)]);
    assert.deepEqual(
      groups.filter((group) => !below.has(group)),
      [],
    );

    await run.session.close();
    await run.ended;

    const table = processTable();
    assert.deepEqual(
      table.filter((row) => groups.includes(row.pgid)),
      [],
    );
    assert.deepEqual(strayProcesses(table), []);
    assert.equal(types(run.events).includes('fatal'), false, 'a requested close is not a failure');
    await assertEnded(run.session);
  });

  it('reports the death of the process as a resumable fatal event and ends the events', SHELL, async () => {
    const long = call('Bash', { command: LONG_COMMAND, description: 'a long command' });
    const fake = await bench.fake((view) => (view.resultOf(long) ? say('done') : long));
    const run = await start(bench, fake);

    await run.session.send('Run the long command.', 'm1');
    await eventually(() => existsSync(join(run.dirs.project, 'started.txt')), 'the long command to start');
    const command = await eventually(
      () => bench.observeProcesses().find((row) => row.command === 'sleep 30'),
      'the long command to run',
    );
    await eventually(
      () => run.session.processGroups().groups.includes(command.pgid),
      'the group of the command to be tracked',
    );
    const pid = run.spawned[0]?.pid;
    assert.ok(pid !== undefined);
    process.kill(pid, 'SIGKILL');
    const events = await run.turn();
    await run.ended;

    fake.assertReceivedModelRequest();
    const fatal = events.at(-1);
    assert.ok(fatal?.type === 'fatal' && fatal.resumable === true);
    assert.match(fatal.message, /SIGKILL/);
    assert.equal(run.events.at(-1), fatal, 'no event follows the fatal one');
    // The command outlives the killed CLI (measured); the driver cleaned it up from its records
    // before it ended the events.
    assert.deepEqual(
      processTable().filter((row) => row.pgid === command.pgid),
      [],
    );
    await assertEnded(run.session);
  });

  it(
    'runs no command in the background: the CLI refuses a call that asks for it before either gate sees it',
    REAL,
    async () => {
      const background = call('Bash', {
        command: LONG_COMMAND,
        description: 'a long command',
        run_in_background: true,
      });
      const fake = await bench.fake((view) => (view.resultOf(background) ? say('understood') : background));
      const run = await start(bench, fake);

      await run.session.send('Start the long command.', 'm1');
      const events = await run.turn();

      fake.assertReceivedModelRequest();
      // The words are the CLI's own: with background commands switched off its Bash tool takes no
      // such parameter. The gates of the driver would refuse the call in other words.
      const told = fake.lastModelRequest().view.resultOf(background);
      assert.equal(told?.isError, true);
      assert.match(told?.text ?? '', /unexpected parameter `run_in_background`/);
      assert.deepEqual(run.requests, [], 'the host was not asked');
      assert.equal(existsSync(join(run.dirs.project, 'started.txt')), false, 'the command never started');
      // The model is not offered the parameter in the first place: a timeout is all it can name.
      const { parameters } = offeredBash(fake);
      assert.equal(parameters.includes('run_in_background'), false);
      assert.equal(parameters.includes('timeout'), true);
      const stepEnd = events.find((event) => event.type === 'step' && event.phase === 'end');
      assert.ok(stepEnd?.type === 'step' && stepEnd.ok === false);
      assert.deepEqual(events.at(-1), { type: 'turn_end', outcome: 'completed' });
    },
  );

  it(
    'tells the host that a command is stopped at its timeout, and it is: nothing of it runs on and no turn starts by itself',
    SHELL,
    async () => {
      // Left alone, the command would write its second file five seconds after its first.
      const { command: nap, ms: napMs } = uniqueSleep('5.1');
      const command = `sh -c 'echo started > started.txt; ${nap}; echo finished > finished.txt'`;
      const slow = call('Bash', { command, description: 'a slow command', timeout: 1_000 });
      const fake = await bench.fake((view) => (view.resultOf(slow) ? say('noted') : slow));
      const run = await start(bench, fake);

      await run.session.send('Run the slow command.', 'm1');
      const events = await run.turn();

      fake.assertReceivedModelRequest();
      assert.deepEqual(
        run.requests.map((request) => [request.command, request.detail]),
        [[command, `# Timeout: 1000 ms. The command is stopped when it has run that long.\n${command}`]],
      );
      // At its timeout the call fails, in these words of the CLI, and the turn goes on to its end.
      const told = fake.lastModelRequest().view.resultOf(slow);
      assert.equal(told?.isError, true);
      assert.match(told?.text ?? '', /^Command timed out after 1s$/m);
      const stepEnd = events.find((event) => event.type === 'step' && event.phase === 'end');
      assert.ok(stepEnd?.type === 'step' && stepEnd.ok === false);
      assert.deepEqual(events.at(-1), { type: 'turn_end', outcome: 'completed' });
      const startedFile = join(run.dirs.project, 'started.txt');
      assert.ok(existsSync(startedFile), 'the command had started');
      const started = statSync(startedFile).mtimeMs;

      // Nothing of the command runs on: neither its shell nor what the shell started. A command
      // that was left alone would still be asleep: the wait ends shortly before it would wake.
      const untilItWouldWake = started + napMs - 750 - Date.now();
      await eventually(
        () => runningWith(nap).length === 0,
        'the stopped command to be gone',
        Math.max(2_500, untilItWouldWake),
      );
      // No turn starts by itself. A process that moves a command to the background at its timeout
      // starts one when the command ends (measured): wait until this command would have ended.
      const reported = run.events.length;
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, started + napMs + 1_000 - Date.now())));
      assert.equal(existsSync(join(run.dirs.project, 'finished.txt')), false, 'the command never finished');
      assert.deepEqual(runningWith(nap), []);
      assert.equal(run.events.length, reported, 'nothing was reported after the turn had ended');
      assert.equal(fake.modelRequests().length, 2, 'the tool call and one answer: a single turn');
    },
  );

  it(
    'gives a command the time the driver was created with: its default when the call names no timeout or 0, never more than its maximum, and none for a timeout below zero',
    SHELL,
    async () => {
      // Left alone, each command would write its file after half a minute.
      const { command: nap } = uniqueSleep('30.5');
      const sleepy = (name: string): string => `sh -c '${nap}; echo finished > ${name}.txt'`;
      // [the name of the command, the timeout its call names, what the host is told about that
      // timeout, the time the CLI says it stopped the command after]
      const table: [string, number | undefined, string | undefined, string][] = [
        ['unnamed', undefined, undefined, '1s'],
        ['zero', 0, '# Timeout: 0 ms, which counts as none: the command is stopped after 1000 ms.', '1s'],
        [
          'greedy',
          600_000,
          '# Timeout: 600000 ms. That is more than a command gets here: it is stopped after 2000 ms.',
          '2s',
        ],
        ['negative', -1, '# Timeout: -1 ms. The command is stopped as soon as it has started.', '-1ms'],
      ];
      const rows = table.map(([name, timeout, note, after]) => ({
        name,
        detail: [...(note === undefined ? [] : [note]), sleepy(name)].join('\n'),
        after,
        call: call('Bash', {
          command: sleepy(name),
          description: name,
          ...(timeout === undefined ? {} : { timeout }),
        }),
      }));
      const fake = await bench.fake(inSequence(rows.map((row) => row.call)));
      const run = await start(bench, fake, { commandTimeoutMs: { default: 1_000, max: 2_000 } });

      await run.session.send('Run every command.', 'm1');
      const events = await run.turn();

      fake.assertReceivedModelRequest();
      // The host is told what becomes of the timeout each call names.
      assert.deepEqual(
        run.requests.map((request) => request.detail),
        rows.map((row) => row.detail),
      );
      // The CLI says which timeout it applied, and it is the one the host was told.
      const view = fake.lastModelRequest().view;
      for (const row of rows) {
        const told = view.resultOf(row.call);
        assert.equal(told?.isError, true, row.name);
        assert.match(told?.text ?? '', new RegExp(`^Command timed out after ${row.after}$`, 'm'), row.name);
      }
      // The model is told both numbers with the tool, so it can ask for the time a command needs.
      assert.match(offeredBash(fake).description, /default 1000, max 2000\b/);
      assert.deepEqual(events.at(-1), { type: 'turn_end', outcome: 'completed' });
      await eventually(() => runningWith(nap).length === 0, 'the stopped commands to be gone', 5_000);
      for (const row of rows) {
        assert.equal(existsSync(join(run.dirs.project, `${row.name}.txt`)), false, row.name);
      }
    },
  );

  it('reports a session that cannot be resumed as a fatal event that is not resumable', REAL, async () => {
    const fake = await bench.fake(() => say('never asked'));
    const run = await start(bench, fake, { resume: '00000000-0000-4000-8000-000000000000' });

    const events = await run.turn();
    await run.ended;

    // The CLI exits before any model request; its environment still pointed at the fake.
    assert.equal(run.spawned[0]?.env.ANTHROPIC_BASE_URL, fake.url);
    assert.equal(fake.modelRequests().length, 0);
    assert.deepEqual(types(events), ['fatal']);
    const [fatal] = events;
    assert.ok(fatal?.type === 'fatal' && fatal.resumable === false);
    assert.match(fatal.message, /No conversation found/);
  });

  it('fails a send that the process did not take', REAL, async () => {
    const fake = await bench.fake(() => say('never asked'));
    // This process exits while it starts: the message is written to it, but never taken.
    const run = await start(bench, fake, { resume: '00000000-0000-4000-8000-000000000000' });

    await assert.rejects(run.session.send('Hello.', 'm1'), /closed/);

    assert.equal(run.spawned[0]?.env.ANTHROPIC_BASE_URL, fake.url);
    assert.equal(fake.modelRequests().length, 0);
  });

  it(
    'ends a turn the model API refused or failed in as failed, with the class of the error',
    REAL,
    async () => {
      const failures: [ReturnType<typeof fail>, ErrorClass, RegExp][] = [
        [fail(401, 'authentication_error', 'invalid x-api-key'), 'credentials', /Invalid API key/],
        [fail(500, 'api_error', 'Internal server error'), 'server', /500 Internal server error/],
      ];
      for (const [failure, expected, wording] of failures) {
        const fake = await bench.fake(() => failure);
        // Without this the CLI retries ten times, for minutes (measured).
        const run = await start(bench, fake, { env: { CLAUDE_CODE_MAX_RETRIES: '0' } });

        await run.session.send('Hello.', 'm1');
        const events = await run.turn();

        fake.assertReceivedModelRequest();
        assert.deepEqual(types(events), ['session', 'turn_start', 'usage', 'turn_end'], expected);
        const end = events.at(-1);
        assert.ok(end?.type === 'turn_end' && end.outcome === 'failed', expected);
        assert.equal(end.error?.class, expected);
        assert.match(end.error?.message ?? '', wording);
      }
    },
  );

  it('ends a turn whose model API cannot be reached as failed, with the class network', REAL, async () => {
    const fake = await bench.fake(() => say('never asked'));
    // Port 0 of this machine: nothing listens there, and nothing leaves the machine.
    const unreachable = 'http://127.0.0.1:0';
    const run = await start(bench, fake, {
      env: { CLAUDE_CODE_MAX_RETRIES: '0', ANTHROPIC_BASE_URL: unreachable },
    });

    await run.session.send('Hello.', 'm1');
    const events = await run.turn();

    assert.equal(run.spawned[0]?.env.ANTHROPIC_BASE_URL, unreachable);
    assert.equal(fake.requests.length, 0);
    assert.deepEqual(types(events), ['session', 'turn_start', 'usage', 'turn_end']);
    const end = events.at(-1);
    assert.ok(end?.type === 'turn_end' && end.outcome === 'failed');
    // The CLI tags this failure server_error, like an answer with a 5xx status, and reports no status.
    assert.equal(end.error?.class, 'network');
    assert.match(end.error?.message ?? '', /^API Error: /);
  });

  it('marks a request to leave the sandbox as an escalation', { ...REAL, skip: needsSandbox }, async () => {
    const bridge = bench.dirs();
    const escaped = join(bridge.outside, 'escaped.txt');
    const inside = call('Bash', { command: 'echo inside > inside.txt', description: 'sandboxed' });
    const outside = call('Bash', {
      command: `echo outside > ${escaped}`,
      description: 'unsandboxed',
      dangerouslyDisableSandbox: true,
    });
    const fake = await bench.fake(inSequence([inside, outside]));
    const run = await start(bench, fake, {
      dirs: bridge,
      sandbox: true,
      decide: (request) =>
        request.escalation ? { allow: false, message: 'not outside the sandbox' } : { allow: true },
    });

    await run.session.send('Run both commands.', 'm1');
    await run.turn();

    fake.assertReceivedModelRequest();
    assert.deepEqual(
      run.requests.map((request) => [request.id, request.kind, request.command, request.escalation]),
      [
        [inside.id, 'command', 'echo inside > inside.txt', false],
        [outside.id, 'command', `echo outside > ${escaped}`, true],
      ],
    );
    assert.equal(readFileSync(join(bridge.project, 'inside.txt'), 'utf8'), 'inside\n');
    assert.equal(existsSync(escaped), false);
  });

  it('asks about a host outside the allowed domains as a network request', {
    ...REAL,
    skip: needsSandbox || (existsSync('/usr/bin/curl') ? false : 'needs /usr/bin/curl'),
  }, async () => {
    // A reserved name that never resolves; the sandbox proxy asks before any lookup.
    const fetch = call('Bash', {
      command: 'curl -sS -m 5 -o /dev/null http://blocked.invalid/',
      description: 'fetch',
    });
    const fake = await bench.fake(inSequence([fetch]));
    const run = await start(bench, fake, {
      sandbox: true,
      decide: (request) =>
        request.kind === 'network' ? { allow: false, message: 'host not allowed' } : { allow: true },
    });

    await run.session.send('Fetch the page.', 'm1');
    await run.turn();

    fake.assertReceivedModelRequest();
    const network = run.requests.filter((request) => request.kind === 'network');
    assert.deepEqual(
      network.map((request) => [request.tool, request.host, request.escalation]),
      [['SandboxNetworkAccess', 'blocked.invalid', false]],
    );
  });

  it(
    'keeps the request for a network host open when the command that reached for it was stopped at its timeout, until an interrupt voids it',
    REACHING,
    async () => {
      // The command waits for the answer about the host it reaches for, a reserved name that
      // never resolves, for longer than its timeout lets it run. Nobody approves the request, so
      // nothing is looked up.
      const fetch = call('Bash', {
        command: 'curl -sS -m 20 -o /dev/null http://blocked.invalid/',
        description: 'fetch',
        timeout: 1_000,
      });
      const fake = await bench.fake(inSequence([fetch]));
      const host = lateHost();
      const run = await start(bench, fake, {
        sandbox: true,
        decide: (request, signal) =>
          request.kind === 'network' ? host.decide(request, signal) : { allow: true },
      });

      await run.session.send('Fetch the page.', 'm1');
      const events = await run.turn();

      fake.assertReceivedModelRequest();
      // The command was stopped and its turn has ended.
      const told = fake.lastModelRequest().view.resultOf(fetch);
      assert.match(told?.text ?? '', /^Command timed out after 1s$/m);
      assert.deepEqual(events.at(-1), { type: 'turn_end', outcome: 'completed' });
      // The process withdraws no request for a network host, whatever became of the command that
      // reached for it (measured): this one is still open, and whoever was asked still holds it.
      assert.deepEqual(
        host.asked.map((asked) => [asked.request.kind, asked.request.host, asked.signal.aborted]),
        [['network', 'blocked.invalid', false]],
      );

      await run.session.interrupt();

      assert.equal(
        host.asked[0]?.signal.aborted,
        true,
        'the request is void once the interrupt has resolved',
      );
      assert.equal(run.events.at(-1), events.at(-1), 'an interrupt with no turn running reports nothing');
    },
  );

  it(
    'reaches a network host that was approved once from every later command of the process without a request, and asks again in a new process',
    REACHING,
    async () => {
      const bridge = bench.dirs();
      // This machine itself, at a port where nothing listens. The sandbox asks about it as about
      // any host it was not told to allow, and once it is approved the connection is refused at
      // once: nothing leaves the machine.
      const target = '0.0.0.0';
      const fetch = (page: string): FakeToolUse =>
        call('Bash', {
          command: `curl -sS -m 4 -o /dev/null http://${target}:9/${page}`,
          description: 'fetch',
        });
      const [one, two, three, four] = [fetch('one'), fetch('two'), fetch('three'), fetch('four')];
      const fake = await bench.fake((view) => {
        const turn = marksOf(view).at(-1);
        const calls = turn === 'MARK-FIRST' ? [one, two] : turn === 'MARK-SECOND' ? [three] : [four];
        return calls.find((fetching) => !view.resultOf(fetching)) ?? say('done');
      });
      /** What was put to the bridge, in order: a command by the id of its call, a network host by its name. */
      const asked = (run: Started): unknown[] =>
        run.requests.map((request) => [request.kind, request.kind === 'network' ? request.host : request.id]);

      const first = await start(bench, fake, { dirs: bridge, sandbox: true });
      await first.session.send('MARK-FIRST fetch two pages.', 'm1');
      const [opened] = await first.turn();
      await first.session.send('MARK-SECOND fetch one more.', 'm2');
      await first.turn();

      fake.assertReceivedModelRequest();
      assert.ok(opened?.type === 'session');
      // One approval: the next command of the turn and the command of the next turn reach the
      // network host without a request.
      assert.deepEqual(asked(first), [
        ['command', one.id],
        ['network', target],
        ['command', two.id],
        ['command', three.id],
      ]);
      // The request says how far an approval reaches.
      assert.equal(
        first.requests[1]?.detail,
        [
          `A sandboxed command wants to reach ${target}.`,
          `An approval lets every command of this agent process reach ${target}, until the process ends.`,
        ].join('\n'),
      );
      await first.session.close();

      // The approval ended with the process. The conversation goes on in a new one, which asks again.
      const second = await start(bench, fake, { dirs: bridge, sandbox: true, resume: opened.agentSessionId });
      await second.session.send('MARK-THIRD fetch another page.', 'm1');
      await second.turn();

      assert.deepEqual(asked(second), [
        ['command', four.id],
        ['network', target],
      ]);
    },
  );
});

// ----------------------------------------------------------------------------- fixtures, no process

const BASE = { cwd: '/work/project', home: '/work/agent-home' } as const;

const message = (fields: Record<string, unknown>): SDKMessage => fields as unknown as SDKMessage;

const init = (fields: Record<string, unknown> = {}): SDKMessage =>
  message({
    type: 'system',
    subtype: 'init',
    session_id: 'agent-session-0001',
    model: TEST_MODEL,
    tools: [...CLAUDE_TOOLS],
    mcp_servers: [],
    permissionMode: 'default',
    sandbox_enabled: false,
    ...fields,
  });

const assistant = (content: unknown[], fields: Record<string, unknown> = {}): SDKMessage =>
  message({
    type: 'assistant',
    parent_tool_use_id: null,
    message: { role: 'assistant', content },
    ...fields,
  });

const toolResult = (id: string, isError = false): SDKMessage =>
  message({
    type: 'user',
    parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: isError }] },
  });

const result = (fields: Record<string, unknown> = {}): SDKMessage =>
  message({
    type: 'result',
    subtype: 'success',
    is_error: false,
    usage: { input_tokens: 10, output_tokens: 5 },
    ...fields,
  });

/** What the usage of `result()` is reported as. */
const USAGE: AgentEvent = { type: 'usage', inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 };

const normalizer = (resumed = false) => createNormalizer({ ...BASE, sandbox: false, resumed });

/** Feed messages to a fresh normalizer and return the last event it produced. */
function lastEventOf(messages: readonly SDKMessage[]): AgentEvent | undefined {
  const subject = normalizer();
  return messages.flatMap((entry) => subject.accept(entry)).at(-1);
}

describe('Claude driver: SDK messages to bridge events', () => {
  it('ends a turn that ran into the turn or budget limit of the CLI as limit', () => {
    for (const subtype of ['error_max_turns', 'error_max_budget_usd']) {
      const end = lastEventOf([init(), result({ subtype, is_error: true, errors: [] })]);
      assert.ok(end?.type === 'turn_end' && end.outcome === 'limit' && end.error?.class === 'limit', subtype);
    }
  });

  it('treats a result with subtype success and is_error true as a failure', () => {
    const end = lastEventOf([
      init(),
      assistant([{ type: 'text', text: 'API Error: Request rejected (429)' }], { error: 'rate_limit' }),
      result({ is_error: true, api_error_status: 429, result: 'API Error: Request rejected (429)' }),
    ]);
    assert.deepEqual(end, {
      type: 'turn_end',
      outcome: 'failed',
      error: { class: 'throttled', message: 'API Error: Request rejected (429)' },
    });
  });

  it('tells a model request that got no answer from one the service failed, though the CLI tags both alike', () => {
    // Measured: both come with the tag server_error, and only an answer of the service with a status.
    const failures: [string, number | null, ErrorClass][] = [
      ['API Error: Unable to connect to API (EADDRNOTAVAIL)', null, 'network'],
      ['API Error: 520 Unknown error. This is a server-side issue, usually temporary.', 520, 'server'],
    ];
    for (const [said, status, expected] of failures) {
      const end = lastEventOf([
        init(),
        assistant([{ type: 'text', text: said }], { error: 'server_error' }),
        result({ is_error: true, api_error_status: status, result: said }),
      ]);
      assert.deepEqual(end, {
        type: 'turn_end',
        outcome: 'failed',
        error: { class: expected, message: said },
      });
    }
  });

  it('does not report the text of an API failure as an answer', () => {
    const subject = normalizer();
    subject.accept(init());
    const events = subject.accept(
      assistant([{ type: 'text', text: 'Invalid API key' }], { error: 'authentication_failed' }),
    );
    assert.deepEqual(events, []);
  });

  it('passes on a text that came with an error tag when the turn completes after all', () => {
    const subject = normalizer();
    subject.accept(init());
    subject.accept(
      assistant([{ type: 'text', text: 'The answer was cut short.' }], { error: 'max_output_tokens' }),
    );
    assert.deepEqual(subject.accept(result()), [
      { type: 'text', text: 'The answer was cut short.' },
      USAGE,
      { type: 'turn_end', outcome: 'completed' },
    ]);
  });

  it('ends a failed turn as interrupted only while the bridge is interrupting', () => {
    const failure = { subtype: 'error_during_execution', is_error: true, errors: ['aborted'] };
    const subject = normalizer();
    subject.accept(init());
    subject.setInterrupting(true);
    assert.deepEqual(subject.accept(result(failure)).at(-1), INTERRUPTED);
    subject.setInterrupting(false);
    subject.accept(init());
    const end = subject.accept(result(failure)).at(-1);
    assert.ok(end?.type === 'turn_end' && end.outcome === 'failed' && end.error?.class === 'unknown');
  });

  it('ends every turn with one usage event and then turn_end, which names the error unless the turn completed', () => {
    const serverFailure = {
      is_error: true,
      api_error_status: 500,
      result: 'API Error: 500 Internal server error',
    };
    const endings: [string, Record<string, unknown>, boolean, ErrorClass | undefined][] = [
      ['completed', {}, false, undefined],
      ['failed', serverFailure, false, 'server'],
      ['limit', { subtype: 'error_max_turns', is_error: true }, false, 'limit'],
      ['interrupted', { subtype: 'error_during_execution', is_error: true }, true, 'interrupted'],
    ];
    for (const [outcome, fields, interrupting, errorClass] of endings) {
      const subject = normalizer();
      const events = [
        ...subject.accept(init()),
        ...subject.accept(
          assistant([{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'ls' } }]),
        ),
        ...subject.accept(toolResult('tool-1')),
        ...subject.accept(assistant([{ type: 'text', text: 'Done.' }])),
      ];
      subject.setInterrupting(interrupting);
      events.push(...subject.accept(result(fields)));

      const closing = types(events).filter((type) => type === 'usage' || type === 'turn_end');
      assert.deepEqual(closing, ['usage', 'turn_end'], outcome);
      assert.deepEqual(types(events).slice(-2), ['usage', 'turn_end'], outcome);
      const end = events.at(-1);
      assert.ok(end?.type === 'turn_end' && end.outcome === outcome, outcome);
      assert.equal(end.error?.class, errorClass, outcome);
      assert.equal(typeof end.error?.message, errorClass === undefined ? 'undefined' : 'string', outcome);
    }
  });

  it('reports no usage where no turn ends: a result outside a turn and a session that fails', () => {
    const outside = normalizer();
    assert.deepEqual(outside.accept(result()), []);
    const failing = normalizer();
    failing.accept(init());
    assert.deepEqual(types(failing.fail('gone')), ['fatal']);
    // The turn that was running is over with the session: its result would end nothing.
    assert.deepEqual(failing.accept(result()), []);
  });

  it('keeps a turn that finished before the interrupt arrived as completed', () => {
    const subject = normalizer();
    subject.accept(init());
    subject.setInterrupting(true);
    assert.deepEqual(subject.accept(result()).at(-1), { type: 'turn_end', outcome: 'completed' });
  });

  it('starts one turn per init message and closes steps that never reported a result', () => {
    const subject = normalizer();
    const events = [
      ...subject.accept(init()),
      ...subject.accept(
        assistant([{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'npm test' } }]),
      ),
      ...subject.accept(
        assistant([{ type: 'tool_use', id: 'tool-2', name: 'Read', input: { file_path: 'a.txt' } }]),
      ),
      ...subject.accept(toolResult('tool-1')),
      ...subject.accept(result()),
    ];
    assert.deepEqual(events, [
      { type: 'session', agentSessionId: 'agent-session-0001', model: TEST_MODEL },
      { type: 'turn_start' },
      { type: 'step', id: 'tool-1', phase: 'start', label: 'Bash: npm test' },
      { type: 'step', id: 'tool-2', phase: 'start', label: 'Read: a.txt' },
      { type: 'step', id: 'tool-1', phase: 'end', label: 'Bash: npm test', ok: true },
      { type: 'step', id: 'tool-2', phase: 'end', label: 'Read: a.txt', ok: false },
      USAGE,
      { type: 'turn_end', outcome: 'completed' },
    ]);
    assert.deepEqual(types(subject.accept(init())), ['turn_start'], 'the session is announced once');
  });

  it('counts all input the model processed, names the part read from a cache and reports cost per turn', () => {
    const subject = normalizer();
    subject.accept(init());
    const usage = {
      input_tokens: 10,
      cache_creation_input_tokens: 200,
      cache_read_input_tokens: 3000,
      output_tokens: 5,
    };
    const first = subject.accept(result({ usage, total_cost_usd: 0.5 }))[0];
    subject.accept(init());
    const second = subject.accept(result({ usage, total_cost_usd: 0.75 }))[0];
    // Input written to a cache is fresh input; only what was read from one is cached input.
    const counted = { type: 'usage', inputTokens: 3210, outputTokens: 5, cachedInputTokens: 3000 };
    assert.deepEqual(first, { ...counted, costUsd: 0.5 });
    assert.deepEqual(second, { ...counted, costUsd: 0.25 });
  });

  it('never reports more cached input than input, whatever the usage of a result holds', () => {
    // [the usage of the result, input, cached input, output]
    const table: [unknown, number, number, number][] = [
      [{ input_tokens: 10, output_tokens: 5 }, 10, 0, 5],
      [{ input_tokens: 0, cache_read_input_tokens: 3000, output_tokens: 5 }, 3000, 3000, 5],
      [{ cache_read_input_tokens: 3000 }, 3000, 3000, 0],
      [{ input_tokens: 10, cache_creation_input_tokens: 200, output_tokens: 5 }, 210, 0, 5],
      [{ input_tokens: 10, cache_creation_input_tokens: 200, cache_read_input_tokens: 3000 }, 3210, 3000, 0],
      // A count that is not a number above zero counts as nothing, in the part and in the whole.
      [{ input_tokens: -10, cache_read_input_tokens: 3000 }, 3000, 3000, 0],
      [{ input_tokens: 10, cache_read_input_tokens: -3000 }, 10, 0, 0],
      [{ input_tokens: 10, cache_read_input_tokens: '3000' }, 10, 0, 0],
      [{ input_tokens: 10, cache_read_input_tokens: Number.NaN }, 10, 0, 0],
      [{ input_tokens: 10, cache_read_input_tokens: Number.POSITIVE_INFINITY }, 10, 0, 0],
      [{ input_tokens: null, cache_read_input_tokens: null, output_tokens: null }, 0, 0, 0],
      [{}, 0, 0, 0],
      [undefined, 0, 0, 0],
      ['not an object', 0, 0, 0],
    ];
    for (const [usage, inputTokens, cachedInputTokens, outputTokens] of table) {
      const subject = normalizer();
      subject.accept(init());
      const event = subject.accept(result({ usage }))[0];
      const row = String(JSON.stringify(usage));
      assert.deepEqual(event, { type: 'usage', inputTokens, outputTokens, cachedInputTokens }, row);
      assert.ok(event?.type === 'usage' && (event.cachedInputTokens ?? 0) <= event.inputTokens, row);
    }
  });

  it('reports no cost for the first turn after a resume, whose total includes earlier turns', () => {
    const subject = normalizer(true);
    subject.accept(init());
    const first = subject.accept(result({ total_cost_usd: 3 }))[0];
    subject.accept(init());
    const second = subject.accept(result({ total_cost_usd: 3.5 }))[0];
    assert.deepEqual(first, USAGE);
    assert.deepEqual(second, { ...USAGE, costUsd: 0.5 });
  });

  it('ignores and counts what it does not know, and a result outside a turn', () => {
    const subject = normalizer();
    const events = [
      ...subject.accept(message({ type: 'command_lifecycle', state: 'queued' })),
      ...subject.accept(message({ type: 'system', subtype: 'api_retry' })),
      ...subject.accept(result({ subtype: 'error_during_execution', is_error: true })),
      ...subject.accept(assistant([{ type: 'text', text: 'cut o' }], { aborted: true })).slice(1),
    ];
    assert.deepEqual(events, []);
    assert.deepEqual(Object.fromEntries(subject.ignored), {
      command_lifecycle: 1,
      'system:api_retry': 1,
      'result:outside-turn': 1,
    });
  });

  it('makes a failure resumable only when the agent session id is known', () => {
    const unknown = normalizer();
    assert.deepEqual(unknown.fail('gone'), [{ type: 'fatal', message: 'gone', resumable: false }]);
    const known = normalizer();
    known.accept(init());
    known.accept(assistant([{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'ls' } }]));
    assert.deepEqual(known.fail('gone'), [
      { type: 'step', id: 'tool-1', phase: 'end', label: 'Bash: ls', ok: false },
      { type: 'fatal', message: 'gone', resumable: true },
    ]);
  });

  it('knows the agent session id of a resumed session before the process announces it', () => {
    // Killed or given up on before its first turn: the conversation is as it was.
    const silent = normalizer(true);
    assert.deepEqual(silent.fail('gone'), [{ type: 'fatal', message: 'gone', resumable: true }]);
    // The process ended its start with an error of its own: it cannot continue that conversation.
    const refused = normalizer(true);
    const startFailure = {
      subtype: 'error_during_execution',
      is_error: true,
      errors: ['No conversation found'],
    };
    assert.deepEqual(refused.accept(result(startFailure)), []);
    assert.deepEqual(refused.fail('gone'), [{ type: 'fatal', message: 'gone', resumable: false }]);
    // A new session that fails the same way has no conversation to continue either.
    const fresh = normalizer();
    fresh.accept(result(startFailure));
    assert.deepEqual(fresh.fail('gone'), [{ type: 'fatal', message: 'gone', resumable: false }]);
    // A result outside a turn that reports no error refuses nothing.
    const quiet = normalizer(true);
    assert.deepEqual(quiet.accept(result()), []);
    assert.deepEqual(quiet.fail('gone'), [{ type: 'fatal', message: 'gone', resumable: true }]);
  });

  // What the CLI adds to every failure of the 5xx kind, and the tag it gives them all (measured).
  const SERVER_SIDE = 'This is a server-side issue, usually temporary — try again in a moment.';
  const TAGGED = 'server_error';

  it('classifies errors by the HTTP status first and by their text otherwise', () => {
    const cases: [string, number | undefined, ErrorClass][] = [
      ['anything', 401, 'credentials'],
      [
        'Failed to authenticate. API Error: 403 The security token included in the request is expired',
        403,
        'credentials',
      ],
      ['Invalid API key · Fix external API key (authentication_failed)', undefined, 'credentials'],
      ['ExpiredTokenException: the token has expired', undefined, 'credentials'],
      ['anything', 429, 'throttled'],
      ['anything', 503, 'throttled'],
      ['API Error: 529 Overloaded', 529, 'throttled'],
      ['ThrottlingException: Too many requests', undefined, 'throttled'],
      ['API Error: Connection refused (ECONNREFUSED)', undefined, 'network'],
      ['anything', 408, 'network'],
      ['anything', 502, 'network'],
      ['anything', 504, 'network'],
      ['[ede_diagnostic] result_type=user', undefined, 'unknown'],
      // A status with a class decides against any wording.
      ['Internal server error', 401, 'credentials'],
      ['Invalid API key', 500, 'server'],
      [`API Error: 529 Overloaded. ${SERVER_SIDE} ${TAGGED}`, 529, 'throttled'],
      // A status without a class leaves the decision to the wording.
      ['anything', 400, 'unknown'],
      ['anything', 499, 'unknown'],
      ['anything', 404, 'unknown'],
      ['anything', 600, 'unknown'],
      ['ThrottlingException: Too many requests', 400, 'throttled'],
    ];
    for (const [text, status, expected] of cases) assert.equal(classifyError(text, status), expected, text);
  });

  it('classifies a failure on the side of the model service as server', () => {
    const cases: [string, number | undefined][] = [
      ['anything', 500],
      ['anything', 501],
      ['anything', 507],
      ['anything', 599],
      [`API Error: 500 Internal server error. ${SERVER_SIDE} ${TAGGED}`, 500],
      // The same without a reported status: the status the CLI wrote, or the usual wording.
      [`API Error: 500 Internal server error. ${SERVER_SIDE} ${TAGGED}`, undefined],
      ['API Error: 500 status code (no body)', undefined],
      ['API Error: 507 Insufficient storage', undefined],
      ['{"type":"error","error":{"type":"api_error","message":"Internal server error"}}', undefined],
      ['{"type":"error","error":{"type":"api_error","message":"Something went wrong"}}', undefined],
      ['500 Internal Server Error', undefined],
      [`API Error: API error (status unknown). ${SERVER_SIDE} ${TAGGED}`, undefined],
      [`API Error: Server error mid-response. The response above may be incomplete. ${TAGGED}`, undefined],
      ['InternalServerException: An internal server error occurred. Retry your request.', undefined],
      ['The stream ended with internalServerException', undefined],
      ['InternalFailure: The request processing has failed', undefined],
      ['ModelErrorException: The request failed due to an error while processing the model.', 424],
      ['ModelStreamErrorException: An error occurred while streaming the response.', undefined],
    ];
    for (const [text, status] of cases) assert.equal(classifyError(text, status), 'server', text);
  });

  it('keeps what belongs to another class out of server, whatever tag and wording the CLI adds', () => {
    const cases: [string, ErrorClass][] = [
      // The CLI tags all of these server_error and calls them a server-side issue (measured).
      [`API Error: 529 Overloaded. ${SERVER_SIDE} ${TAGGED}`, 'throttled'],
      [`API Error: 503 Service unavailable. ${SERVER_SIDE} ${TAGGED}`, 'throttled'],
      [`ServiceUnavailableException: the service is unable to process the request. ${TAGGED}`, 'throttled'],
      [`Overloaded. ${SERVER_SIDE} ${TAGGED}`, 'throttled'],
      [`API Error: Repeated 529 Overloaded errors. The API is at capacity. ${TAGGED}`, 'throttled'],
      [`API Error: 502 Bad gateway. ${SERVER_SIDE} ${TAGGED}`, 'network'],
      [`API Error: 504 Gateway timeout. ${SERVER_SIDE} ${TAGGED}`, 'network'],
      [`Bad gateway. ${SERVER_SIDE} ${TAGGED}`, 'network'],
      [`API Error: 408 Request timeout ${TAGGED}`, 'network'],
      [
        `API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED) ${TAGGED}`,
        'network',
      ],
      [`API Error: Connection dropped (ECONNRESET). Check the gateway, then try again. ${TAGGED}`, 'network'],
      ['API Error: Connection dropped (Malformed_HTTP_Response)', 'network'],
      // A request that got no answer carries the tag without a status. Measured for the first
      // text; the others are the CLI's wording of such failures.
      [`API Error: Unable to connect to API (EADDRNOTAVAIL) ${TAGGED}`, 'network'],
      [`API Error: No internet route — check your connection or VPN (ENETUNREACH) ${TAGGED}`, 'network'],
      [
        `API Error: Can't reach the API server — check your internet or DNS (FailedToOpenSocket) ${TAGGED}`,
        'network',
      ],
      [`API Error: Unable to connect to API: SSL certificate has expired ${TAGGED}`, 'network'],
      [`API Error: Connection lost before a response was produced. Try again. ${TAGGED}`, 'network'],
      [`The request got no answer. ${TAGGED}`, 'network'],
      // The tag is a word of its own: a longer name that contains it says nothing.
      ['The turn ended with server_error_count 3', 'unknown'],
      // Failures of other classes that mention a status or an API error.
      ['Failed to authenticate. API Error: 403 The API key does not have permission', 'credentials'],
      ['API Error: 401 Internal server error', 'credentials'],
      ['API Error: Request rejected (429) · the rate limit of requests per minute is exceeded', 'throttled'],
      // The request itself was wrong, or the failure is not one of the model service.
      ['API Error: 400 messages: text content blocks must be non-empty unknown', 'unknown'],
      ['Request too large (max 32MB). Remove older images. invalid_request', 'unknown'],
      ['The result carried no api_error_status', 'unknown'],
      ['The MCP server reported an error', 'unknown'],
      ['The development server failed with an internal error', 'unknown'],
      ['wrote 500 lines, then the turn ended with error_during_execution', 'unknown'],
      ['API Error: 5000 tokens were asked for, 4096 are allowed', 'unknown'],
    ];
    for (const [text, expected] of cases) assert.equal(classifyError(text), expected, text);
  });

  it('classifies a model the service refuses as credentials: a person has to repair the machine', () => {
    // Measured for a model the service does not know: status 404 and the tag model_not_found.
    const refused =
      "There's an issue with the selected model (claude-test-model). It may not exist or you may not have access to it.";
    assert.equal(classifyError(`${refused} model_not_found`, 404), 'credentials');
    assert.equal(classifyError(refused), 'credentials');
    assert.equal(classifyError('The request failed. model_not_found'), 'credentials');
    assert.equal(classifyError('The model answered with an empty message', 404), 'unknown');
  });
});

/** A process table that tests answer by hand, one reading at a time. */
function scriptedTable() {
  const asked: { resolve(rows: ProcessRow[]): void; reject(error: Error): void }[] = [];
  let announce = (): void => {};
  /** Resolves once a reading waits for its answer. */
  const waiting = async (): Promise<void> => {
    while (asked.length === 0) {
      await new Promise<void>((resolve) => {
        announce = resolve;
      });
    }
  };
  /** The oldest reading that was asked for, once there is one. */
  const oldest = async () => {
    await waiting();
    return asked.shift();
  };
  const takenIn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  return {
    read: (): Promise<ProcessRow[]> =>
      new Promise((resolve, reject) => {
        asked.push({ resolve, reject });
        announce();
      }),
    /** Resolves once the tracker has asked for a reading that is not answered yet. */
    asked: waiting,
    /** Answer the oldest reading, waiting until it is asked for, and let the tracker take it in. */
    async answer(rows: ProcessRow[]): Promise<void> {
      (await oldest())?.resolve(rows);
      await takenIn();
    },
    /** Let the oldest reading fail, waiting until it is asked for, and let the tracker take that in. */
    async fail(error: Error): Promise<void> {
      (await oldest())?.reject(error);
      await takenIn();
    },
  };
}

describe('Claude driver: process groups', () => {
  // Ids no real process can have: a signal the tracker sends to one of these groups reaches nobody.
  const claude: ProcessRow = { pid: 1_000_000_001, ppid: process.pid, pgid: 1_000_000_001 };
  const command: ProcessRow = { pid: 1_000_000_002, ppid: claude.pid, pgid: 1_000_000_002 };
  const FIXTURE = { timeout: 5_000 } as const;

  it('takes an answer of ps for a table only when it shows the process that asked', () => {
    const answer = [
      '    1     0     1 Ss',
      ' 4242     1  4242 S',
      ' 4300  4242  4300 R+',
      ' 4301  4300  4300 Z',
    ].join('\n');
    assert.deepEqual(wholeProcessTable(answer, 4242), [
      { pid: 1, ppid: 0, pgid: 1 },
      { pid: 4242, ppid: 1, pgid: 4242 },
      { pid: 4300, ppid: 4242, pgid: 4300 },
    ]);
    // Cut off before the row of the bridge, empty, no table at all, or the bridge only as a
    // process that has exited: none of these is a reading of what runs.
    for (const other of [
      '    1     0     1 Ss',
      '',
      'usage: ps [-AaCcEefhjlMmrSTvwXx] [-O fmt | -o fmt]',
      ' 4242     1  4242 Z',
      ' 14242     1  14242 S',
    ]) {
      assert.throws(() => wholeProcessTable(other, 4242), /does not show the process that asked/, other);
    }
    // The real table of this machine shows this process.
    assert.ok(wholeProcessTable(`${process.pid} 1 ${process.pid} S`).length === 1);
  });

  it('reads the table again when a step ends while a reading is still under way', FIXTURE, async () => {
    const table = scriptedTable();
    const tracker = createProcessTracker(recordingLogger(), { readTable: table.read });
    tracker.setRoot(claude.pid);

    tracker.setBusy(true);
    // The step ends before the first reading has come back, and its command is not gone yet: one
    // that ignores the signal it gets at its timeout lives on for a moment (measured).
    tracker.setBusy(false);
    await table.answer([claude]);
    await table.answer([claude, command]);

    assert.deepEqual(tracker.groups().groups, [claude.pgid, command.pgid]);
    const stopped = tracker.killAll();
    await table.answer([]);
    await table.answer([]);
    assert.deepEqual(await stopped, []);
    assert.deepEqual(tracker.groups().groups, [], 'nothing is listed once nothing is left');
  });

  it(
    'never tracks the group of the bridge itself and forgets a group nothing is left in',
    FIXTURE,
    async () => {
      const table = scriptedTable();
      const tracker = createProcessTracker(recordingLogger(), { readTable: table.read });
      const bridge: ProcessRow = { pid: process.pid, ppid: 1, pgid: 1_000_000_000 };
      const sharing: ProcessRow = { pid: 1_000_000_003, ppid: claude.pid, pgid: bridge.pgid };
      tracker.setRoot(claude.pid);

      tracker.setBusy(true);
      await table.answer([bridge, claude, command, sharing]);
      assert.deepEqual(tracker.groups().groups, [claude.pgid, command.pgid]);
      tracker.setBusy(false);
      await table.answer([bridge, claude, sharing]);
      assert.deepEqual(tracker.groups().groups, [claude.pgid]);

      const stopped = tracker.killAll();
      await table.answer([]);
      await table.answer([]);
      assert.deepEqual(await stopped, []);
      assert.deepEqual(tracker.groups().groups, []);
    },
  );

  it(
    'dates its list by the moment the reading began, not by its return and not by the question',
    FIXTURE,
    async () => {
      const table = scriptedTable();
      let time = 1_000;
      const tracker = createProcessTracker(recordingLogger(), { readTable: table.read, now: () => time });
      assert.deepEqual(tracker.groups(), { groups: [], readAt: 1_000 }, 'nothing ran when it was created');

      time = 2_000;
      tracker.setRoot(claude.pid);
      time = 2_500;
      const started = { groups: [claude.pgid], readAt: 2_000 };
      assert.deepEqual(tracker.groups(), started, 'the Claude process, as of the moment it was started');

      time = 3_000;
      tracker.setBusy(true);
      // The reading takes a second. A process that starts in it may be missing from the table.
      time = 4_000;
      assert.deepEqual(tracker.groups(), started, 'a reading under way has shown nothing yet');
      await table.answer([claude, command]);
      time = 5_000;
      // A later time would let a process pass for a tracked one that started after the table was read.
      const read = { groups: [claude.pgid, command.pgid], readAt: 3_000 };
      assert.deepEqual(tracker.groups(), read);
      assert.deepEqual(tracker.groups(), read, 'asking again does not make the list any newer');

      time = 6_000;
      tracker.setBusy(false);
      await table.fail(new Error('ps failed'));
      time = 6_500;
      assert.deepEqual(tracker.groups(), read, 'a reading that failed changes neither the list nor its time');

      const stopped = tracker.killAll();
      await table.answer([]);
      await table.answer([]);
      assert.deepEqual(await stopped, []);
      assert.deepEqual(tracker.groups(), { groups: [], readAt: 6_500 });
    },
  );

  it('keeps listing the groups while it removes them, as of each reading', FIXTURE, async () => {
    const table = scriptedTable();
    let time = 1_000;
    const tracker = createProcessTracker(recordingLogger(), { readTable: table.read, now: () => time });
    tracker.setRoot(claude.pid);
    tracker.setBusy(true);
    await table.answer([claude, command]);

    time = 7_000;
    const stopped = tracker.killAll();
    time = 8_000;
    await table.answer([claude, command]);
    assert.deepEqual(tracker.groups(), { groups: [claude.pgid, command.pgid], readAt: 7_000 });
    time = 9_000;
    // The Claude process is gone; its command takes one more signal.
    await table.answer([command]);
    assert.deepEqual(tracker.groups(), { groups: [command.pgid], readAt: 8_000 });
    await table.answer([]);
    await table.answer([]);

    assert.deepEqual(await stopped, []);
    assert.deepEqual(tracker.groups().groups, [], 'nothing is listed once the removal is over');
  });

  it('reports the groups it could not remove and lists nothing once it has stopped', FIXTURE, async () => {
    const table = scriptedTable();
    const tracker = createProcessTracker(recordingLogger(), { readTable: table.read });
    tracker.setRoot(claude.pid);

    const stopped = tracker.killAll();
    // Every reading still shows both: processes that a signal of the bridge does not end.
    for (let reading = 0; reading < 4; reading += 1) await table.answer([claude, command]);

    assert.deepEqual(await stopped, [claude.pgid, command.pgid]);
    assert.deepEqual(tracker.groups().groups, [], 'a session that has ended lists no group');
  });

  it(
    'goes on without a reading that does not come back, and reports what it cannot see gone',
    FIXTURE,
    async () => {
      const logger = recordingLogger();
      const never = (): Promise<ProcessRow[]> => new Promise(() => {});
      const tracker = createProcessTracker(logger, { readTable: never, readLimitMs: 10 });
      tracker.setRoot(claude.pid);

      // Without a limit of its own this would wait for a process table that never arrives.
      assert.deepEqual(await tracker.killAll(), [claude.pgid]);

      assert.deepEqual(tracker.groups().groups, []);
      assert.deepEqual(
        logger.entries.map((entry) => [entry.level, entry.message, entry.fields?.error]),
        [
          [
            'warn',
            'claude driver cannot read the process table',
            'reading the process table took longer than 10 ms',
          ],
        ],
      );
    },
  );
});

// ----------------------------------------------------------------------------- the session, no process

/**
 * A stand-in for the SDK's `query` in which the test plays the Claude process: it says what the
 * process reports and sees what the driver hands over. No process is started, unless the test
 * asks for `standIn`: then the driver starts, the way it starts the CLI for the SDK, a process
 * that does nothing but sleep, so that the session has a process group of its own to track.
 * With `lingers` the process ignores a close: it does not exit, and its messages never end.
 */
function scriptedClaude(play: { standIn?: boolean; lingers?: boolean } = {}) {
  const reports: SDKMessage[] = [];
  const handed: SDKUserMessage[] = [];
  const interrupts: unknown[] = [];
  let options: Options | undefined;
  let end: { error?: Error } | undefined;
  let taken = 0;
  let asks = 0;
  let closes = 0;
  let wakeReader = (): void => {};
  let wakeTaker = (): void => {};
  let whenRead: (() => void) | undefined;
  let standIn: SpawnedProcess | undefined;

  const next = async (): Promise<IteratorResult<SDKMessage>> => {
    for (;;) {
      const report = reports.shift();
      if (report !== undefined) return { value: report, done: false };
      if (end?.error !== undefined) throw end.error;
      if (end !== undefined) return { value: undefined, done: true };
      // The driver has dealt with everything said so far and comes back for more.
      const act = whenRead;
      whenRead = undefined;
      act?.();
      await new Promise<void>((resolve) => {
        wakeReader = resolve;
      });
    }
  };
  const say = (report: SDKMessage): void => {
    reports.push(report);
    wakeReader();
  };
  const finish = (error?: Error): void => {
    end ??= error === undefined ? {} : { error };
    wakeReader();
  };
  const startQuery: ClaudeRuntime['startQuery'] = (params) => {
    options = params.options;
    if (play.standIn === true) {
      standIn = params.options.spawnClaudeCodeProcess?.({
        command: '/bin/sleep',
        args: ['600'],
        env: { PATH: '/usr/bin:/bin' },
        signal: new AbortController().signal,
      });
    }
    void (async () => {
      for await (const sent of params.prompt) {
        handed.push(sent);
        wakeTaker();
      }
    })();
    return {
      [Symbol.asyncIterator]: () => ({ next }),
      interrupt: async (...request: unknown[]) => {
        interrupts.push(request[0]);
        return { still_queued: [], cancelled: [] };
      },
      close: () => {
        closes += 1;
        if (play.lingers === true) return;
        // The SDK ends its process when it is closed, and with that the messages of the process.
        standIn?.kill('SIGKILL');
        finish();
      },
    };
  };
  const askWith = async (
    tool: string,
    input: Record<string, unknown>,
    extra: unknown,
  ): Promise<PermissionResult | null> => {
    assert.ok(options?.canUseTool !== undefined, 'the driver handed over its permission callback');
    return options.canUseTool(tool, input, extra as never);
  };
  return {
    startQuery,
    /** The process reports a message. */
    say,
    /** The process dies: the stream of its messages fails. */
    die: (error: Error): void => finish(error),
    /**
     * Run `act` at the very moment the driver has dealt with everything the process said so far
     * and comes back for more: nothing else has run since it emitted what the last message led to.
     */
    onceRead(act: () => void): void {
      whenRead = act;
    },
    /** The process the driver started for this session, when the test asked for a stand-in. */
    standIn: (): SpawnedProcess | undefined => standIn,
    /**
     * The next message the driver handed over, acknowledged the way the CLI does: `started` when
     * the message starts a turn, `queued` when it has to wait for the turn that is running.
     */
    async take(state: 'started' | 'queued' = 'started'): Promise<SDKUserMessage> {
      while (handed.length <= taken) {
        await new Promise<void>((resolve) => {
          wakeTaker = resolve;
        });
      }
      const sent = handed[taken];
      taken += 1;
      assert.ok(sent !== undefined);
      say(message({ type: 'command_lifecycle', command_uuid: sent.uuid, state }));
      return sent;
    },
    /** The process says what became of a message it had: the turn that took it is over, or it was dropped. */
    settle(sent: SDKUserMessage, state: 'completed' | 'cancelled'): void {
      say(message({ type: 'command_lifecycle', command_uuid: sent.uuid, state }));
    },
    /** How many messages the driver has handed over so far, taken or not. */
    handedOver: (): number => handed.length,
    /** Put a permission request to the driver the way the SDK does, with the signal the SDK gives. */
    ask(
      tool: string,
      input: Record<string, unknown>,
      signal: AbortSignal = new AbortController().signal,
    ): Promise<PermissionResult | null> {
      asks += 1;
      return askWith(tool, input, { signal, toolUseID: `tool-${asks}` });
    },
    /** Put a permission request to the driver with whatever else the SDK might hand over. */
    askWith,
    /**
     * Put a tool call to the driver's hook the way the SDK does before it asks for permission,
     * with the directory the process says its shell stands in. Resolves with what the hook decided.
     */
    async hook(tool: string, input: Record<string, unknown>, cwd: string): Promise<unknown> {
      const hook = options?.hooks?.PreToolUse?.[0]?.hooks[0];
      assert.ok(hook !== undefined, 'the driver handed over its hook');
      const call = { hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, cwd };
      return hook(call as unknown as HookInput, undefined, { signal: new AbortController().signal });
    },
    /** What the driver passed with each interrupt it asked the process for. */
    interrupts,
    /** How often the driver closed the process. */
    closes: (): number => closes,
  };
}

/** Lets everything that is ready to run in the driver run. */
const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Whether `promise` resolves within `ms`: a wait that would be for ever fails its test, not hangs it. */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([promise.then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

describe('Claude driver: the session, with a scripted process', () => {
  const FIXTURE = { timeout: 5_000 } as const;
  const SPEC: SessionSpec = {
    sessionId: 'session-0001',
    agent: 'claude',
    mode: 'ask',
    fence: { cwd: BASE.cwd, allowWrite: [], allowedDomains: [], protectedPaths: [], secretNames: [] },
    model: TEST_MODEL,
    instructions: TEST_INSTRUCTIONS,
    env: { PATH: '/usr/bin:/bin', HOME: BASE.home },
  };
  type Scripted = {
    decide?: TestDecide;
    resume?: string;
    interruptGraceMs?: number;
    readProcessTable?: () => Promise<ProcessRow[]>;
    /** The clock of the driver; the real one when absent. */
    now?: () => number;
    /** Let the driver start a process that only sleeps, so that the session has a group to track. */
    standIn?: boolean;
    /** The process ignores a close: it does not exit, and its messages never end. */
    lingers?: boolean;
    /** How long a close waits for the process to exit, and then to wind up; the default when absent. */
    exitGraceMs?: number;
    /** How long commands may run; the defaults of the driver when absent. */
    commandTimeoutMs?: CommandTimeouts;
    /** The bridge's spelling of a path; that of this machine's file system when absent. */
    canonicalize?: (absolutePath: string) => string;
  };
  const opened: AgentSession[] = [];
  afterEach(async () => {
    await Promise.all(opened.splice(0).map((session) => session.close()));
  });

  /** A driver whose process the test plays through `claude`. */
  function scriptedDriver(claude: ReturnType<typeof scriptedClaude>, scripted: Scripted = {}) {
    const logger = recordingLogger();
    const driver = createClaudeDriver(
      {
        isProtected: () => false,
        logger,
        claudeConfigDir: '/state/claude',
        sandbox: false,
        interruptGraceMs: scripted.interruptGraceMs,
        exitGraceMs: scripted.exitGraceMs,
        ...(scripted.commandTimeoutMs === undefined ? {} : { commandTimeoutMs: scripted.commandTimeoutMs }),
        ...(scripted.canonicalize === undefined ? {} : { canonicalize: scripted.canonicalize }),
      },
      {
        startQuery: claude.startQuery,
        readProcessTable: scripted.readProcessTable ?? (async () => []),
        ...(scripted.now === undefined ? {} : { now: scripted.now }),
      },
    );
    return { driver, log: logger.entries };
  }

  /** Open a session whose process the test plays, and start collecting its events. */
  async function open(scripted: Scripted = {}) {
    const claude = scriptedClaude({ standIn: scripted.standIn === true, lingers: scripted.lingers === true });
    const { driver, log } = scriptedDriver(claude, scripted);
    const decide = scripted.decide ?? (() => ({ allow: true }));
    const session = await driver.open(
      { ...SPEC, ...(scripted.resume === undefined ? {} : { resume: scripted.resume }) },
      { decide: async (request, signal) => decide(request, signal) },
    );
    opened.push(session);
    const events: AgentEvent[] = [];
    let over = false;
    const ended = (async () => {
      for await (const event of session.events) events.push(event);
      over = true;
    })();
    return { claude, session, events, ended, log, isOver: (): boolean => over };
  }

  /**
   * Send a message and let the process take it. Resolves with the message as the process got it.
   * @param state What the process says it does with the message: start a turn, or queue it.
   */
  async function deliver(
    run: Awaited<ReturnType<typeof open>>,
    text: string,
    id: string,
    state: 'started' | 'queued' = 'started',
  ) {
    const sent = run.session.send(text, id);
    const taken = await run.claude.take(state);
    await sent;
    return taken;
  }

  it('hands a message over as it was written and reports the turn it starts', FIXTURE, async () => {
    const run = await open();

    let received = false;
    const sent = run.session.send('Say hello.', 'm1').then(() => {
      received = true;
    });
    await settled();
    assert.equal(received, false, 'a send waits until the process says that it has the message');
    const taken = await run.claude.take();
    await sent;
    run.claude.say(init());
    run.claude.say(assistant([{ type: 'text', text: 'Hello.' }]));
    run.claude.say(result({ user_message_uuids: [taken.uuid] }));
    await settled();

    assert.deepEqual(taken.message, { role: 'user', content: 'Say hello.' });
    assert.deepEqual(run.events, [
      { type: 'session', agentSessionId: 'agent-session-0001', model: TEST_MODEL },
      { type: 'turn_start' },
      { type: 'text', text: 'Hello.' },
      USAGE,
      { type: 'turn_end', outcome: 'completed' },
    ]);
    // The bridge decides every request by the mode it holds: a change needs nothing from the process.
    assert.equal(await run.session.setMode('auto'), 'now');
    // The process would drop a second message with an id it has seen, without a word.
    await assert.rejects(run.session.send('Say it again.', 'm1'), /already sent/);
    assert.equal(run.isOver(), false);
  });

  it('rejects a send and resolves every other call once close() has ended the session', FIXTURE, async () => {
    const run = await open();
    await deliver(run, 'Hello.', 'm1');
    run.claude.say(init());
    await settled();

    await run.session.close();
    await run.ended;

    assert.equal(run.claude.closes(), 1);
    assert.deepEqual(types(run.events), ['session', 'turn_start'], 'a requested close reports nothing');
    await assertEnded(run.session);
    assert.equal(run.claude.closes(), 1, 'a second close does nothing');
  });

  it(
    'rejects a send and resolves every other call after a fatal event, and reports nothing after it',
    FIXTURE,
    async () => {
      const endings: [string, (claude: ReturnType<typeof scriptedClaude>) => void, AgentEvent][] = [
        [
          'the process is killed',
          (claude) => claude.die(new Error('Claude Code process terminated by signal SIGKILL')),
          {
            type: 'fatal',
            message: 'The Claude process failed: Claude Code process terminated by signal SIGKILL',
            resumable: true,
          },
        ],
        [
          'the process starts a turn outside the isolation profile',
          (claude) => {
            claude.say(init({ permissionMode: 'bypassPermissions' }));
            // What the process says after the session has failed is not reported.
            claude.say(assistant([{ type: 'text', text: 'Still here.' }]));
          },
          {
            type: 'fatal',
            message: 'Claude started outside the isolation profile: permission mode is bypassPermissions.',
            resumable: false,
          },
        ],
      ];
      for (const [name, end, fatal] of endings) {
        const run = await open();
        await deliver(run, 'Hello.', 'm1');
        run.claude.say(init());
        await settled();

        end(run.claude);
        await run.ended;

        assert.deepEqual(run.events.slice(2), [fatal], name);
        assert.equal(run.claude.closes(), 1, name);
        await assertEnded(run.session);
      }
    },
  );

  it('rejects a send that the process had not taken when the session ended', FIXTURE, async () => {
    for (const end of ['close()', 'the death of the process']) {
      const run = await open();
      const rejected = assert.rejects(run.session.send('Hello.', 'm1'), /closed/, end);
      // Handed over, but the process never says that it has the message.
      await settled();
      assert.equal(run.claude.handedOver(), 1, end);

      if (end === 'close()') await run.session.close();
      else run.claude.die(new Error('gone'));

      await rejected;
      await run.ended;
    }
  });

  it('ends the events only once it has looked for what the process left behind', FIXTURE, async () => {
    const endings: [string, (run: Awaited<ReturnType<typeof open>>) => Promise<void>][] = [
      ['close()', (run) => run.session.close()],
      [
        'a fatal event',
        async (run) => {
          run.claude.die(new Error('gone'));
          await run.ended;
        },
      ],
    ];
    for (const [name, end] of endings) {
      const table = scriptedTable();
      const run = await open({ readProcessTable: table.read });

      let ended = false;
      const ending = end(run).then(() => {
        ended = true;
      });
      await settled();
      // The session has ended for its caller and the fatal event is out; the stream goes on
      // until the driver has read the process table for what is left.
      await assert.rejects(run.session.send('Too late.', 'm1'), /closed/, name);
      assert.deepEqual(types(run.events), name === 'close()' ? [] : ['fatal'], name);
      assert.deepEqual([ended, run.isOver()], [false, false], name);
      await table.answer([]);
      await table.answer([]);
      await ending;
      await run.ended;

      assert.deepEqual(types(run.events), name === 'close()' ? [] : ['fatal'], name);
    }
  });

  it(
    'does not ask the process to stop when nothing runs: the interrupt resolves at once',
    FIXTURE,
    async () => {
      // No grace at all: an interrupt that waited for the process would give it up.
      const run = await open({ interruptGraceMs: 0 });

      await run.session.interrupt();
      const taken = await deliver(run, 'Hello.', 'm1');
      run.claude.say(init());
      run.claude.say(assistant([{ type: 'text', text: 'Hello.' }]));
      run.claude.say(result({ user_message_uuids: [taken.uuid] }));
      await settled();
      await run.session.interrupt();

      // A process that is slow or stuck between turns is never asked, so it holds nothing up.
      assert.deepEqual(run.claude.interrupts, []);
      assert.deepEqual(types(run.events), ['session', 'turn_start', 'text', 'usage', 'turn_end']);
      await deliver(run, 'Again.', 'm2');
      assert.equal(run.isOver(), false, 'the session stays open');
    },
  );

  it(
    'asks the process to stop a running turn and to drop queued input, and waits for the turn to end',
    FIXTURE,
    async () => {
      const run = await open();
      const taken = await deliver(run, 'Run it.', 'm1');
      run.claude.say(init());
      run.claude.say(
        assistant([{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'make' } }]),
      );
      await settled();

      let stopped = false;
      const stopping = run.session.interrupt().then(() => {
        stopped = true;
      });
      await settled();
      assert.deepEqual(run.claude.interrupts, [{ cancelQueued: true }]);
      assert.equal(stopped, false, 'the interrupt waits for the turn');
      run.claude.say(
        result({ subtype: 'error_during_execution', is_error: true, user_message_uuids: [taken.uuid] }),
      );
      await stopping;

      assert.deepEqual(run.events.slice(-3), [
        { type: 'step', id: 'tool-1', phase: 'end', label: 'Bash: make', ok: false },
        USAGE,
        INTERRUPTED,
      ]);
      assert.equal(run.isOver(), false, 'the session stays open');
    },
  );

  it('asks the process to stop a turn that the process started on its own', FIXTURE, async () => {
    const run = await open();
    // The process starts a turn no message asked for. A process does that when a command it left
    // in the background ends (measured). The profile leaves none there; the driver does not count on it.
    run.claude.say(init());
    await settled();

    let stopped = false;
    const stopping = run.session.interrupt().then(() => {
      stopped = true;
    });
    await settled();
    assert.deepEqual(run.claude.interrupts, [{ cancelQueued: true }]);
    assert.equal(stopped, false, 'the interrupt waits for the turn');
    // The result of such a turn names no message (measured).
    run.claude.say(result({ subtype: 'error_during_execution', is_error: true }));
    await stopping;

    assert.deepEqual(types(run.events), ['session', 'turn_start', 'usage', 'turn_end']);
    assert.deepEqual(run.events.at(-1), INTERRUPTED);
    assert.equal(run.isOver(), false, 'the session stays open');
  });

  it(
    'holds a message sent during an interrupt back and hands it over once the turn has ended',
    FIXTURE,
    async () => {
      const run = await open();
      const taken = await deliver(run, 'Run it.', 'm1');
      run.claude.say(init());
      await settled();

      const stopping = run.session.interrupt();
      const sending = run.session.send('Next.', 'm2');
      await settled();
      assert.equal(run.claude.handedOver(), 1, 'the process has the first message only');
      run.claude.say(
        result({ subtype: 'error_during_execution', is_error: true, user_message_uuids: [taken.uuid] }),
      );
      await stopping;
      const next = await run.claude.take();
      await sending;

      assert.deepEqual(next.message, { role: 'user', content: 'Next.' });
      // The message that waits is input no turn has taken up: its turn follows without another send.
      assert.deepEqual(run.events.at(-1), { ...INTERRUPTED, more: true });
      run.claude.say(init());
      run.claude.say(result({ user_message_uuids: [next.uuid] }));
      await settled();
      assert.deepEqual(run.events.slice(-3), [
        { type: 'turn_start' },
        USAGE,
        { type: 'turn_end', outcome: 'completed' },
      ]);
    },
  );

  it(
    'says that more follows exactly when the turn that ends leaves input no turn has taken up',
    FIXTURE,
    async () => {
      type Second =
        /** Nothing else was sent. */
        | 'none'
        /** Sent during the turn, and the turn took it in where a tool call ended. */
        | 'joined'
        /** Taken in like that, but not among the messages the result names: it names 64 at most. */
        | 'joined unnamed'
        /** Sent during the turn, which made no further tool call: the process holds it. */
        | 'queued'
        /** Sent during the turn; the process has not even said that it has it. */
        | 'on its way'
        /** Sent during the turn, and dropped by the process. */
        | 'dropped';
      const failure = {
        is_error: true,
        api_error_status: 500,
        result: 'API Error: 500 Internal server error',
      };
      // [the turn was started by a message, what became of a second message, how the turn ended, more]
      const table: [boolean, Second, Record<string, unknown>, boolean][] = [
        [true, 'none', {}, false],
        [true, 'joined', {}, false],
        [true, 'joined unnamed', {}, false],
        [true, 'queued', {}, true],
        [true, 'on its way', {}, true],
        [true, 'dropped', {}, false],
        // However the turn ended, what it left starts the next one.
        [true, 'none', failure, false],
        [true, 'queued', failure, true],
        [true, 'queued', { subtype: 'error_max_turns', is_error: true }, true],
        // A turn the process started on its own: its result names a message only when one joined.
        [false, 'none', {}, false],
        [false, 'joined', {}, false],
        [false, 'queued', {}, true],
        [false, 'on its way', {}, true],
        [false, 'dropped', {}, false],
      ];
      for (const [byMessage, second, ending, more] of table) {
        const row = `${byMessage ? 'a turn for a message' : 'a turn of its own'}, second message ${second}`;
        const run = await open();
        const first = byMessage ? await deliver(run, 'One.', 'm1') : undefined;
        run.claude.say(init());
        await settled();
        const sending = second === 'none' ? undefined : run.session.send('Two.', 'm2');
        const taken =
          second === 'none' || second === 'on its way' ? undefined : await run.claude.take('queued');
        // The process says so when a turn has taken a message in, before the turn ends (measured).
        if (taken !== undefined && second.startsWith('joined')) run.claude.settle(taken, 'completed');
        if (taken !== undefined && second === 'dropped') run.claude.settle(taken, 'cancelled');
        await settled();
        const named = [first, second === 'joined' ? taken : undefined].flatMap((sent) =>
          sent === undefined ? [] : [sent.uuid],
        );
        // The result of a turn that took no message in names none (measured).
        run.claude.say(result({ ...ending, ...(named.length === 0 ? {} : { user_message_uuids: named }) }));
        await settled();

        const end = run.events.at(-1);
        assert.ok(end?.type === 'turn_end', row);
        assert.equal('more' in end ? end.more : false, more, row);

        if (!more) continue;
        // The promised turn starts without another send, takes the message and leaves nothing behind.
        const waited = taken ?? (await run.claude.take());
        await sending;
        run.claude.say(init());
        run.claude.say(result({ user_message_uuids: [waited.uuid] }));
        await settled();
        assert.deepEqual(
          run.events.slice(-3),
          [{ type: 'turn_start' }, USAGE, { type: 'turn_end', outcome: 'completed' }],
          row,
        );
      }
    },
  );

  it('promises nothing more for input that an interrupt drops with the turn', FIXTURE, async () => {
    const run = await open();
    const first = await deliver(run, 'Run it.', 'm1');
    run.claude.say(init());
    await settled();
    const queued = await deliver(run, 'And then this.', 'm2', 'queued');

    const stopping = run.session.interrupt();
    await settled();
    // The process drops what it had queued before it ends the turn it was asked to stop (measured).
    run.claude.settle(queued, 'cancelled');
    run.claude.say(
      result({ subtype: 'error_during_execution', is_error: true, user_message_uuids: [first.uuid] }),
    );
    await stopping;

    assert.deepEqual(run.claude.interrupts, [{ cancelQueued: true }]);
    assert.deepEqual(run.events.at(-1), INTERRUPTED);
    assert.equal(run.isOver(), false, 'the session stays open');
  });

  it(
    'drops a message that the process was not handed yet when an interrupt comes, and accounts for it',
    FIXTURE,
    async () => {
      const run = await open();
      const first = await deliver(run, 'Run it.', 'm1');
      run.claude.say(init());
      await settled();

      // Sent and stopped in one breath: the driver still holds the message.
      const sending = run.session.send('And then this.', 'm2');
      const stopping = run.session.interrupt();
      // The message is gone, although its send resolves: the process never says a word about it.
      await sending;
      await settled();
      assert.equal(run.claude.handedOver(), 1, 'the process has the first message only');
      run.claude.say(
        result({ subtype: 'error_during_execution', is_error: true, user_message_uuids: [first.uuid] }),
      );
      await stopping;

      // Nothing is held that would start a turn: no more is promised, and nothing is left to stop.
      assert.deepEqual(run.events.at(-1), INTERRUPTED);
      await run.session.interrupt();
      assert.deepEqual(run.claude.interrupts, [{ cancelQueued: true }], 'the process was asked once');
      assert.equal(run.isOver(), false, 'the session stays open');
    },
  );

  it('still stops a message that waits behind a turn the process started on its own', FIXTURE, async () => {
    const run = await open();
    run.claude.say(init());
    await settled();
    const waiting = await deliver(run, 'Next.', 'm1', 'queued');
    run.claude.say(result());
    await settled();
    assert.deepEqual(run.events.at(-1), { type: 'turn_end', outcome: 'completed', more: true });

    // The turn of the message has not started yet. The interrupt must not take that for nothing
    // to stop: it asks the process, which drops the message.
    let stopped = false;
    const stopping = run.session.interrupt().then(() => {
      stopped = true;
    });
    await settled();
    assert.deepEqual(run.claude.interrupts, [{ cancelQueued: true }]);
    assert.equal(stopped, false, 'the interrupt waits until the message is accounted for');
    run.claude.settle(waiting, 'cancelled');
    await stopping;

    assert.deepEqual(types(run.events), ['session', 'turn_start', 'usage', 'turn_end']);
    assert.equal(run.isOver(), false, 'the session stays open');
  });

  it('has nothing to stop once the process has ended its start with an error', FIXTURE, async () => {
    // No grace at all: an interrupt that asked the process and waited would give it up.
    const run = await open({ resume: 'agent-session-0001', interruptGraceMs: 0 });
    await deliver(run, 'Continue.', 'm1');
    // No turn starts: the process says that it cannot continue, and names no message.
    run.claude.say(
      result({ subtype: 'error_during_execution', is_error: true, errors: ['No conversation found'] }),
    );
    await settled();

    await run.session.interrupt();

    // The message it has will never start a turn, so it is no input that waits to be stopped.
    assert.deepEqual(run.claude.interrupts, []);
    assert.deepEqual(run.events, []);
    assert.equal(run.isOver(), false);
  });

  it('voids a request that is open while no turn runs, without asking the process', FIXTURE, async () => {
    const host = lateHost();
    const run = await open({ decide: host.decide });
    // A request for a host is open while no turn runs. The process leaves one open when the
    // command that reached for the host is gone and its turn has ended, and a command in the
    // background raises one between turns (both measured; the profile leaves no command in the
    // background). The process does not withdraw such a request on an interrupt (measured): its
    // own signal stays as it is.
    const fromProcess = new AbortController();
    const answer = run.claude.ask(
      'SandboxNetworkAccess',
      { host: 'registry.example.com' },
      fromProcess.signal,
    );
    await host.until(1);
    const asked = host.asked[0];
    assert.ok(asked !== undefined && !asked.signal.aborted);

    await run.session.interrupt();

    // No turn runs: the interrupt resolves at once, whether or not the process could answer.
    assert.deepEqual(run.claude.interrupts, []);
    assert.equal(asked.signal.aborted, true, 'the bridge is told that the request is void');
    assert.equal(fromProcess.signal.aborted, false);
    assert.equal((await answer)?.behavior, 'deny');
    assert.equal(run.isOver(), false);
  });

  it('voids a request that the process leaves open when it stops a turn', FIXTURE, async () => {
    const host = lateHost();
    const run = await open({ decide: host.decide });
    const taken = await deliver(run, 'Run it.', 'm1');
    run.claude.say(init());
    await settled();
    // A request for a host: the process stops the turn and keeps this request open (measured).
    const fromProcess = new AbortController();
    const answer = run.claude.ask(
      'SandboxNetworkAccess',
      { host: 'registry.example.com' },
      fromProcess.signal,
    );
    await host.until(1);
    const asked = host.asked[0];
    assert.ok(asked !== undefined && !asked.signal.aborted);

    const stopping = run.session.interrupt();
    await settled();
    run.claude.say(
      result({ subtype: 'error_during_execution', is_error: true, user_message_uuids: [taken.uuid] }),
    );
    await stopping;

    assert.deepEqual(run.claude.interrupts, [{ cancelQueued: true }]);
    assert.equal(asked.signal.aborted, true, 'the request is void once the interrupt has resolved');
    assert.equal(fromProcess.signal.aborted, false);
    assert.equal((await answer)?.behavior, 'deny');
    assert.equal(run.isOver(), false);
  });

  it('tells the bridge when the process itself drops a request', FIXTURE, async () => {
    const host = lateHost();
    const run = await open({ decide: host.decide });
    const fromProcess = new AbortController();
    const answer = run.claude.ask('Bash', { command: 'make' }, fromProcess.signal);
    await host.until(1);
    const asked = host.asked[0];
    assert.ok(asked !== undefined && !asked.signal.aborted);

    fromProcess.abort();

    assert.equal(asked.signal.aborted, true, 'the signal of the bridge fires with that of the process');
    assert.equal((await answer)?.behavior, 'deny');
    assert.equal(run.isOver(), false);
  });

  it(
    'voids every open request when the session ends, and denies it whatever the bridge answers then',
    FIXTURE,
    async () => {
      for (const end of ['close()', 'the death of the process']) {
        const host = lateHost();
        const run = await open({ decide: host.decide });
        const answers = [
          run.claude.ask('Bash', { command: 'make' }),
          run.claude.ask('Write', { file_path: '/work/project/a.txt', content: 'x\n' }),
        ];
        await host.until(2);
        const voided = (): boolean[] => host.asked.map((asked) => asked.signal.aborted);
        assert.deepEqual(voided(), [false, false], end);

        if (end === 'close()') await run.session.close();
        else run.claude.die(new Error('gone'));
        await run.ended;

        assert.deepEqual(voided(), [true, true], end);
        for (const answer of await Promise.all(answers)) assert.equal(answer?.behavior, 'deny', end);
      }
    },
  );

  it('hands an approved input back untouched and denies a call it cannot follow', FIXTURE, async () => {
    const asked: PermissionRequest[] = [];
    const signals: AbortSignal[] = [];
    const run = await open({
      decide: (request, signal) => {
        asked.push(request);
        signals.push(signal);
        return { allow: true };
      },
    });
    const input = { command: 'make', dangerouslyDisableSandbox: true };

    const approved = await run.claude.ask('Bash', input);
    assert.ok(approved?.behavior === 'allow' && approved.updatedInput === input, 'the very same object');
    assert.deepEqual(
      asked.map((request) => [request.id, request.command, request.escalation]),
      [['tool-1', 'make', true]],
    );

    // Without a signal an interrupt could not be told from a late approval: nobody is asked.
    for (const extra of [undefined, null, {}, { signal: null }, { signal: { aborted: false } }]) {
      const answer = await run.claude.askWith('Bash', input, extra);
      assert.equal(answer?.behavior, 'deny', JSON.stringify(extra));
    }
    assert.equal(asked.length, 1);

    // A request that was answered is not open any more: what ends later does not make it void.
    await run.session.interrupt();
    await run.session.close();
    assert.deepEqual(
      signals.map((signal) => signal.aborted),
      [false],
    );
  });

  it(
    'tells the bridge where a command runs in the spelling of the bridge, and judges its timeout by the times of the driver',
    FIXTURE,
    async () => {
      const asked: PermissionRequest[] = [];
      const resolved: string[] = [];
      const run = await open({
        decide: (request) => {
          asked.push(request);
          return { allow: true };
        },
        // What the bridge answers where "/work/link" is a link to the working directory.
        canonicalize: (path) => {
          resolved.push(path);
          return path.replace(/^\/work\/link(?=\/|$)/, BASE.cwd);
        },
        commandTimeoutMs: { default: 1_000, max: 2_000 },
      });

      // The process says with each call where its shell stands, and then asks for permission.
      await run.claude.hook('Bash', { command: 'make' }, '/work/link/sub');
      await run.claude.ask('Bash', { command: 'make', timeout: 60_000 });
      await run.claude.hook('Bash', { command: 'make test' }, '/work/elsewhere');
      await run.claude.ask('Bash', { command: 'make test' });

      assert.deepEqual(
        asked.map((request) => [request.cwd, request.detail]),
        [
          [
            `${BASE.cwd}/sub`,
            '# Timeout: 60000 ms. That is more than a command gets here: it is stopped after 2000 ms.\nmake',
          ],
          ['/work/elsewhere', 'make test'],
        ],
      );
      // The directory is resolved at each request, and nothing else is.
      assert.deepEqual(resolved, ['/work/link/sub', '/work/elsewhere']);
    },
  );

  it(
    'refuses a call that asks for the background at both gates, without asking the bridge',
    FIXTURE,
    async () => {
      let asked = 0;
      const run = await open({
        decide: () => {
          asked += 1;
          return { allow: true };
        },
      });
      const input = { command: 'npm run dev', run_in_background: true };

      const hooked = (await run.claude.hook('Bash', input, BASE.cwd)) as {
        hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
      };
      const answer = await run.claude.ask('Bash', input);

      // The process refuses such a call before it reaches either gate (measured). One that
      // reached them would not run, whoever approved it.
      assert.equal(hooked.hookSpecificOutput?.permissionDecision, 'deny');
      assert.match(hooked.hookSpecificOutput?.permissionDecisionReason ?? '', /no command in the background/);
      assert.ok(answer?.behavior === 'deny' && /no command in the background/.test(answer.message));
      assert.equal(asked, 0);
      // The same command in the foreground is put to the bridge.
      assert.deepEqual(await run.claude.hook('Bash', { command: 'npm run dev' }, BASE.cwd), {});
      assert.equal((await run.claude.ask('Bash', { command: 'npm run dev' }))?.behavior, 'allow');
      assert.equal(asked, 1);
    },
  );

  it(
    'gives up on a turn that does not end, resumably when the session continued a known conversation',
    FIXTURE,
    async () => {
      const run = await open({ resume: 'agent-session-0001', interruptGraceMs: 20 });
      // The process has the message but never starts the turn, and never announces the session.
      await deliver(run, 'Continue.', 'm1');

      await run.session.interrupt();
      await run.ended;

      assert.deepEqual(run.events, [
        {
          type: 'fatal',
          message: 'The Claude process did not end its turn within 20 ms of an interrupt.',
          resumable: true,
        },
      ]);
      assert.deepEqual(run.claude.interrupts, [{ cancelQueued: true }]);
      await assertEnded(run.session);
    },
  );

  it(
    'lets a consumer that keeps reading see every event emitted before a request one turn of the event loop later',
    FIXTURE,
    async () => {
      const seen: { atTheCall: string[]; oneTurnLater: string[] }[] = [];
      const run: Awaited<ReturnType<typeof open>> = await open({
        decide: () =>
          new Promise((resolve) => {
            const atTheCall = types(run.events);
            // The way the bridge hands a request on: on the next turn of the event loop.
            setImmediate(() => {
              seen.push({ atTheCall, oneTurnLater: types(run.events) });
              resolve({ allow: true });
            });
          }),
      });
      await deliver(run, 'Run both.', 'm1');
      run.claude.say(init());
      run.claude.say(
        assistant([
          { type: 'text', text: 'Running both.' },
          { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'make' } },
          { type: 'tool_use', id: 'tool-2', name: 'Bash', input: { command: 'make test' } },
        ]),
      );
      // The process asks in the same breath in which the driver emits the text and both steps:
      // nothing has run in between, so the consumer cannot have read them when the bridge is asked.
      const answers: Promise<PermissionResult | null>[] = [];
      run.claude.onceRead(() => answers.push(run.claude.ask('Bash', { command: 'make' })));
      await settled();

      assert.equal(answers.length, 1, 'the process asked');
      assert.equal((await answers[0])?.behavior, 'allow');
      assert.equal(seen.length, 1);
      const [{ atTheCall, oneTurnLater } = { atTheCall: [], oneTurnLater: [] }] = seen;
      assert.equal(atTheCall.includes('step'), false, 'the request overtook the events of its own step');
      assert.deepEqual(oneTurnLater, ['session', 'turn_start', 'text', 'step', 'step']);
    },
  );

  it(
    'opens at once, whatever the process does, and refuses a spec it cannot run before anything starts',
    FIXTURE,
    async () => {
      const claude = scriptedClaude();
      let started = 0;
      const startQuery: ClaudeRuntime['startQuery'] = (params) => {
        started += 1;
        return claude.startQuery(params);
      };
      const { driver } = scriptedDriver({ ...claude, startQuery });
      const host = { decide: async (): Promise<PermissionDecision> => ({ allow: true }) };

      // The process says nothing, now or later: an open that waited for it would never settle.
      const sessions: AgentSession[] = [];
      void driver.open(SPEC, host).then((session) => sessions.push(session));
      await settled();
      opened.push(...sessions);
      assert.equal(sessions.length, 1, 'the open has settled one turn of the event loop later');
      assert.equal(started, 1);

      const unrunnable: [string, Partial<SessionSpec>, RegExp][] = [
        ['an effort the CLI does not know', { effort: 'ludicrous' }, /unsupported effort/],
        [
          'a protected path that no deny rule can express',
          { fence: { ...SPEC.fence, protectedPaths: ['relative/path'] } },
          /cannot be written as a deny rule/,
        ],
      ];
      for (const [name, fields, error] of unrunnable) {
        await assert.rejects(driver.open({ ...SPEC, ...fields }, host), error, name);
      }
      assert.equal(started, 1, 'nothing was started for a spec the driver refused');
    },
  );

  it(
    'closes within its bounds when a process cannot be removed: lists it until then, logs it, ends the events',
    FIXTURE,
    async () => {
      const table = scriptedTable();
      let time = 10_000;
      const run = await open({ standIn: true, readProcessTable: table.read, now: () => time });
      time = 15_000;
      // The process the driver started leads a group of its own, known from the moment of its start.
      const [group] = run.session.processGroups().groups;
      assert.ok(group !== undefined && group !== process.pid);
      assert.deepEqual(run.session.processGroups(), { groups: [group], readAt: 10_000 });
      const row: ProcessRow = { pid: group, ppid: process.pid, pgid: group };

      time = 20_000;
      let closed = false;
      const closing = run.session.close().then(() => {
        closed = true;
      });
      // Every reading of the table still shows the group, as if no signal could end its process.
      await table.asked();
      time = 21_000;
      await table.answer([row]);
      assert.deepEqual(
        run.session.processGroups(),
        { groups: [group], readAt: 20_000 },
        'still listed while the driver removes it, as of the reading that showed it',
      );
      assert.deepEqual([closed, run.isOver()], [false, false]);
      for (let reading = 0; reading < 3; reading += 1) await table.answer([row]);
      await closing;
      await run.ended;

      assert.deepEqual(
        run.log.filter((entry) => entry.level !== 'info'),
        [{ level: 'error', message: 'claude processes survived close', fields: { groups: [group] } }],
      );
      assert.deepEqual(
        run.session.processGroups().groups,
        [],
        'nothing is listed once the events have ended',
      );
      // Only the table of this test kept showing the group: its process is gone.
      assert.deepEqual(
        processTable().filter((entry) => entry.pgid === group),
        [],
      );
    },
  );

  it(
    'closes within its bounds when the process neither exits nor winds up: kills it and ends the events',
    FIXTURE,
    async () => {
      // The process the driver started ignores the close, and its messages never end. The table
      // is the real one, so the driver finds that process and can see it gone.
      const run = await open({
        standIn: true,
        lingers: true,
        exitGraceMs: 20,
        readProcessTable: async () => processTable(),
      });
      try {
        const [group] = run.session.processGroups().groups;
        assert.ok(group !== undefined && group !== process.pid);
        await deliver(run, 'Hello.', 'm1');
        run.claude.say(init());
        await settled();

        // A close that waited for the process to exit, or for its messages to end, would wait for ever.
        assert.equal(await settlesWithin(run.session.close(), 3_000), true, 'the close resolves');
        await run.ended;

        assert.equal(run.claude.closes(), 1, 'the process was told to close');
        assert.deepEqual(
          processTable().filter((entry) => entry.pgid === group),
          [],
          'the process that did not exit by itself was killed',
        );
        assert.deepEqual(
          run.log.filter((entry) => entry.level !== 'info'),
          [],
          'nothing survived',
        );
        assert.deepEqual(types(run.events), ['session', 'turn_start'], 'a requested close reports nothing');
        await assertEnded(run.session);
      } finally {
        // Whatever became of the close: the process and its messages end with the test.
        run.claude.standIn()?.kill('SIGKILL');
        run.claude.die(new Error('the test is over'));
      }
    },
  );
});

describe('Claude driver: tool calls to permission requests', () => {
  const context = { ...BASE, id: 'request-1' };
  const describeCall = (tool: string, input: Record<string, unknown>, blockedPath?: string) =>
    describePermission(tool, input, blockedPath === undefined ? context : { ...context, blockedPath });

  it('describes a command with its text, its escalation flag and the path the CLI named', () => {
    assert.deepEqual(describeCall('Bash', { command: 'npm test\nnpm run lint' }), {
      id: 'request-1',
      tool: 'Bash',
      summary: 'Bash: npm test',
      kind: 'command',
      detail: 'npm test\nnpm run lint',
      command: 'npm test\nnpm run lint',
      cwd: '/work/project',
      escalation: false,
    });
    const escalated = describeCall('Bash', { command: 'make', dangerouslyDisableSandbox: true }, 'out/a.txt');
    assert.equal(escalated.escalation, true);
    assert.deepEqual(escalated.paths, ['/work/project/out/a.txt']);
    assert.equal(
      describeCall('Bash', { command: 'make', dangerouslyDisableSandbox: false }).escalation,
      false,
    );
  });

  it('says in the detail of a command when the timeout it names stops it', () => {
    const command = 'npm run dev\nnpm test';
    // Measured: a command that is still running at its timeout is stopped. The timeout is the one
    // the call names, cut to the maximum; 0 counts as none; below zero the command is stopped at once.
    const atThatTime = 'The command is stopped when it has run that long.';
    const atTheMaximum = (max: number): string =>
      `That is more than a command gets here: it is stopped after ${max} ms.`;
    const byDefault = (ms: number): string => `which counts as none: the command is stopped after ${ms} ms.`;
    const short: CommandTimeouts = { default: 1_000, max: 2_000 };
    // [the times commands get, what the call holds beside its command, the lines in front of the command]
    const table: [CommandTimeouts | undefined, Record<string, unknown>, string[]][] = [
      [undefined, {}, []],
      [undefined, { description: 'start the server' }, []],
      [undefined, { run_in_background: false }, []],
      [undefined, { timeout: 5_000 }, [`# Timeout: 5000 ms. ${atThatTime}`]],
      [undefined, { timeout: 1.5 }, [`# Timeout: 1.5 ms. ${atThatTime}`]],
      [undefined, { run_in_background: false, timeout: 5_000 }, [`# Timeout: 5000 ms. ${atThatTime}`]],
      [undefined, { timeout: 5_000, dangerouslyDisableSandbox: true }, [`# Timeout: 5000 ms. ${atThatTime}`]],
      [undefined, { timeout: 0 }, [`# Timeout: 0 ms, ${byDefault(COMMAND_TIMEOUTS.default)}`]],
      [undefined, { timeout: -1 }, ['# Timeout: -1 ms. The command is stopped as soon as it has started.']],
      // Unless the driver was created with other times, a command gets ten minutes, and an hour
      // when its call asks for it.
      [undefined, { timeout: 600_001 }, [`# Timeout: 600001 ms. ${atThatTime}`]],
      [undefined, { timeout: 3_600_000 }, [`# Timeout: 3600000 ms. ${atThatTime}`]],
      [undefined, { timeout: 3_600_001 }, [`# Timeout: 3600001 ms. ${atTheMaximum(3_600_000)}`]],
      // The times the driver was created with decide.
      [short, {}, []],
      [short, { timeout: 1_500 }, [`# Timeout: 1500 ms. ${atThatTime}`]],
      [short, { timeout: 2_000 }, [`# Timeout: 2000 ms. ${atThatTime}`]],
      [short, { timeout: 2_001 }, [`# Timeout: 2001 ms. ${atTheMaximum(2_000)}`]],
      [short, { timeout: 600_000 }, [`# Timeout: 600000 ms. ${atTheMaximum(2_000)}`]],
      [short, { timeout: 0 }, [`# Timeout: 0 ms, ${byDefault(1_000)}`]],
      [short, { timeout: -0.5 }, ['# Timeout: -0.5 ms. The command is stopped as soon as it has started.']],
    ];
    for (const [timeouts, beside, notes] of table) {
      const request = describePermission(
        'Bash',
        { command, ...beside },
        timeouts === undefined ? context : { ...context, timeouts },
      );
      const row = JSON.stringify([timeouts, beside]);
      assert.equal(request.kind, 'command', row);
      // The approval is bound to the detail, so it is bound to the timeout.
      assert.equal(request.detail, [...notes, command].join('\n'), row);
      assert.equal(request.command, command, 'the command stays the command alone');
      assert.equal(request.summary, 'Bash: npm run dev', row);
      assert.equal(request.escalation, beside.dangerouslyDisableSandbox === true, row);
    }
    assert.deepEqual(COMMAND_TIMEOUTS, { default: 600_000, max: 3_600_000 });
  });

  it('classifies a command that asks for the background, or whose timeout it cannot read, as other, escalation kept', () => {
    // Measured: the CLI hands a timeout over as a number, or refuses the call itself; a call
    // that carries a background flag it refuses before anybody is asked. Both gates refuse a call
    // that asks for the background, so none is described: one that is, is no command to wave through.
    const unreadable: Record<string, unknown>[] = [
      { run_in_background: true },
      { run_in_background: true, timeout: 5_000 },
      { run_in_background: 'true' },
      { run_in_background: 1 },
      { run_in_background: null },
      { timeout: '600000' },
      { timeout: Number.NaN },
      { timeout: Number.POSITIVE_INFINITY },
      { timeout: null },
      { timeout: [600_000] },
    ];
    for (const beside of unreadable) {
      for (const leavesSandbox of [false, true]) {
        const input = {
          command: 'make',
          ...beside,
          ...(leavesSandbox ? { dangerouslyDisableSandbox: true } : {}),
        };
        const request = describeCall('Bash', input);
        const row = JSON.stringify(input);
        assert.equal(request.kind, 'other', row);
        assert.equal('command' in request, false, row);
        // The owner is shown the whole call, and a call that asks to leave the sandbox stays one.
        assert.equal(request.detail, `Bash ${JSON.stringify(input, null, 2)}`, row);
        assert.equal(request.escalation, leavesSandbox, row);
      }
    }
    assert.equal(describeCall('Bash', { command: 42, dangerouslyDisableSandbox: true }).escalation, true);
  });

  it('takes a command whose sandbox flag it cannot read for one that asks to leave the sandbox', () => {
    // Measured: the CLI hands the flag over as a boolean, or refuses the call itself. Anything
    // else would be handed back as it is, and what the CLI would make of it is not known.
    // [the flag, the kind of the request, whether the request counts as leaving the sandbox]
    const table: [unknown, PermissionRequest['kind'], boolean][] = [
      [undefined, 'command', false],
      [false, 'command', false],
      [true, 'command', true],
      ['true', 'other', true],
      ['false', 'other', true],
      ['', 'other', true],
      [1, 'other', true],
      [0, 'other', true],
      [null, 'other', true],
      [{}, 'other', true],
      [[true], 'other', true],
    ];
    for (const [flag, kind, escalation] of table) {
      const input = { command: 'make', ...(flag === undefined ? {} : { dangerouslyDisableSandbox: flag }) };
      const request = describeCall('Bash', input);
      const row = JSON.stringify(input);
      assert.equal(request.kind, kind, row);
      assert.equal(request.escalation, escalation, row);
      if (kind !== 'other') continue;
      // The owner is shown the whole call, and the policy is not given a command to wave through.
      assert.equal('command' in request, false, row);
      assert.equal(request.detail, `Bash ${JSON.stringify(input, null, 2)}`, row);
    }
    // A call that is unreadable for another reason leaves the sandbox only if its flag may say so.
    assert.equal(describeCall('Bash', { command: 42, dangerouslyDisableSandbox: false }).escalation, false);
    assert.equal(describeCall('Bash', { command: 42, dangerouslyDisableSandbox: 'true' }).escalation, true);
    assert.equal(
      describeCall('Bash', { run_in_background: 1, dangerouslyDisableSandbox: 0 }).escalation,
      true,
    );
  });

  it('accounts for every field the SDK declares for a Bash call', () => {
    // Where each field of a call shows in the request. A field that a later SDK declares has no
    // row here, and this file does not compile until somebody has decided where it shows.
    const shows: Record<keyof BashInput, 'command' | 'detail' | 'escalation' | 'nowhere'> = {
      command: 'command',
      timeout: 'detail',
      // The SDK declares it; in a bridge session the CLI takes no such parameter (measured). A
      // call that carries it is shown whole, as a request of no known kind.
      run_in_background: 'detail',
      dangerouslyDisableSandbox: 'escalation',
      // What the model says the command is for. It is not what runs, and the owner is not shown it.
      description: 'nowhere',
    };
    const other: Required<BashInput> = {
      command: 'make test',
      timeout: 5_000,
      run_in_background: true,
      dangerouslyDisableSandbox: true,
      description: 'run the tests',
    };
    const plain = describeCall('Bash', { command: 'make' });
    for (const field of Object.keys(shows) as (keyof BashInput)[]) {
      const request = describeCall('Bash', { command: 'make', [field]: other[field] });
      const where = shows[field];
      if (where === 'nowhere') assert.deepEqual(request, plain, field);
      else assert.notEqual(request[where], plain[where], field);
    }
  });

  it('describes an edit with the absolute path and the old and new text', () => {
    const request = describeCall('Edit', {
      file_path: 'src/a.ts',
      old_string: 'let a',
      new_string: 'const a',
    });
    assert.equal(request.kind, 'edit');
    assert.deepEqual(request.paths, ['/work/project/src/a.ts']);
    assert.equal(request.detail, '/work/project/src/a.ts\n--- old\nlet a\n+++ new\nconst a');
    const everywhere = describeCall('Edit', {
      file_path: 'a',
      old_string: 'x',
      new_string: 'y',
      replace_all: true,
    });
    assert.ok(everywhere.detail.includes('--- old (every occurrence)'));
  });

  it('describes reads and searches with the paths the CLI will open', () => {
    assert.deepEqual(describeCall('Read', { file_path: ' ~/notes.txt ' }).paths, [
      '/work/agent-home/notes.txt',
    ]);
    assert.deepEqual(describeCall('Read', { file_path: '../other/a.txt' }).paths, ['/work/other/a.txt']);
    assert.deepEqual(describeCall('Grep', { pattern: 'x' }).paths, ['/work/project']);
    assert.deepEqual(describeCall('Grep', { pattern: 'x', path: '/etc' }).paths, ['/etc']);
    assert.deepEqual(describeCall('Glob', { pattern: '/etc/ssl/*.pem' }).paths, [
      '/work/project',
      '/etc/ssl',
    ]);
    // A wildcard in the first segment of an absolute pattern searches from the root.
    assert.deepEqual(describeCall('Glob', { pattern: '/*/ssl/*.pem' }).paths, ['/work/project', '/']);
    assert.deepEqual(describeCall('Glob', { pattern: '/**' }).paths, ['/work/project', '/']);
    for (const tool of ['Read', 'Grep', 'Glob']) {
      assert.equal(describeCall(tool, { file_path: 'a', pattern: 'a' }).kind, 'read', tool);
    }
  });

  it('describes network access by host, for a fetch and for a sandboxed command', () => {
    const fetch = describeCall('WebFetch', {
      url: 'https://Docs.Example.com:8443/page?q=1',
      prompt: 'Summarize.',
    });
    assert.equal(fetch.kind, 'network');
    assert.equal(fetch.host, 'docs.example.com');
    assert.equal(fetch.detail, 'https://Docs.Example.com:8443/page?q=1\n\nSummarize.');
    const sandboxed = describeCall('SandboxNetworkAccess', { host: 'Registry.Example.com' });
    assert.deepEqual([sandboxed.kind, sandboxed.host], ['network', 'registry.example.com']);
  });

  it('says in the detail of a request for a host how far an approval of it reaches', () => {
    // Measured: the process asks about a host, not about one command, and an approval opens the
    // host to every later command until the process ends.
    assert.deepEqual(describeCall('SandboxNetworkAccess', { host: 'Registry.Example.com' }), {
      id: 'request-1',
      tool: 'SandboxNetworkAccess',
      summary: 'SandboxNetworkAccess: Registry.Example.com',
      kind: 'network',
      detail: [
        'A sandboxed command wants to reach registry.example.com.',
        'An approval lets every command of this agent process reach registry.example.com, until the process ends.',
      ].join('\n'),
      host: 'registry.example.com',
      escalation: false,
    });
  });

  it('classifies everything it cannot read with certainty as other', () => {
    const unreadable: [string, Record<string, unknown>][] = [
      ['mcp__files__delete', { path: '/x' }],
      ['Bash', { command: 42 }],
      ['Write', { content: 'no path' }],
      ['Write', { file_path: 'a.txt', content: ['not', 'text'] }],
      ['Write', { file_path: 'a.txt' }],
      ['Edit', { file_path: 'a.txt', old_string: 'x', new_string: 7 }],
      ['Edit', { file_path: 'a.txt', new_string: 'y' }],
      ['Read', { file_path: 'a\0b' }],
      ['Glob', { path: 7, pattern: '*' }],
      ['Glob', { pattern: '*/../../secret/*' }],
      ['WebFetch', { url: 'not a url' }],
      ['SandboxNetworkAccess', {}],
    ];
    for (const [tool, input] of unreadable) {
      const request = describeCall(tool, input);
      assert.equal(request.kind, 'other', tool);
      assert.equal(request.escalation, false, tool);
      assert.ok(request.detail.startsWith(tool), tool);
    }
  });

  it('keeps labels to one bounded line', () => {
    const label = toolLabel('Bash', { command: `echo ${'x'.repeat(500)}\nsecond line` }, BASE);
    assert.ok(label.startsWith('Bash: echo xxx') && label.endsWith('…') && label.length <= 80);
    assert.equal(toolLabel('Read', { file_path: '/elsewhere/a.txt' }, BASE), 'Read: /elsewhere/a.txt');
    assert.equal(toolLabel('Mystery', undefined, BASE), 'Mystery');
  });
});

describe('The fake Anthropic server', () => {
  it('keeps multi-byte text intact when a request body arrives in several chunks', async () => {
    const fake = await FakeAnthropic.start();
    try {
      // Far larger than one read of the socket, so that chunk borders fall inside characters.
      const text = `MARK-START ${'\uD55C\uAE00 \u2713'.repeat(100_000)} MARK-END`;
      const body = JSON.stringify({
        model: TEST_MODEL,
        tools: [{ name: 'Read' }],
        messages: [{ role: 'user', content: text }],
      });
      const status = await new Promise<number | undefined>((resolve, reject) => {
        const request = http.request(
          `${fake.url}/v1/messages`,
          { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'test' } },
          (response) => {
            response.resume();
            response.on('end', () => resolve(response.statusCode));
          },
        );
        request.on('error', reject);
        request.end(body);
      });

      assert.equal(status, 200);
      assert.deepEqual(fake.lastModelRequest().view.inputTexts, [text]);
    } finally {
      await fake.close();
    }
  });

  it('reports the token counts a scripted reply sets, and its usual ones where a reply sets none', async () => {
    const counted = { inputTokens: 13, outputTokens: 9, cacheReadTokens: 3_000, cacheCreationTokens: 200 };
    const fake = await FakeAnthropic.start((view) =>
      view.has('MARK-COUNTED') ? withUsage(say('counted'), counted) : say('usual'),
    );
    /** Ask the fake as a model request with `text`, and resolve with the body of its answer. */
    const ask = (text: string, stream: boolean): Promise<string> =>
      new Promise((resolve, reject) => {
        const request = http.request(
          `${fake.url}/v1/messages`,
          { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'test' } },
          (response) => {
            const chunks: Buffer[] = [];
            response.on('data', (chunk: Buffer) => chunks.push(chunk));
            response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
          },
        );
        request.on('error', reject);
        const messages = [{ role: 'user', content: text }];
        request.end(JSON.stringify({ model: TEST_MODEL, stream, tools: [{ name: 'Read' }], messages }));
      });
    /** The usage objects of a streamed answer, by the type of the event that carries them. */
    const streamed = (body: string): Record<string, unknown> => {
      const usages: Record<string, unknown> = {};
      for (const line of body.split('\n')) {
        if (!line.startsWith('data: ')) continue;
        const event = JSON.parse(line.slice('data: '.length)) as {
          type: string;
          usage?: unknown;
          message?: { usage?: unknown };
        };
        const usage = event.usage ?? event.message?.usage;
        if (usage !== undefined) usages[event.type] = usage;
      }
      return usages;
    };
    try {
      const asApi = {
        input_tokens: 13,
        cache_creation_input_tokens: 200,
        cache_read_input_tokens: 3_000,
        output_tokens: 9,
      };
      // Whole answers carry all counts at once. A part the reply does not set is not reported.
      assert.deepEqual(JSON.parse(await ask('MARK-USUAL', false)).usage, {
        input_tokens: 11,
        output_tokens: 7,
      });
      assert.deepEqual(JSON.parse(await ask('MARK-COUNTED', false)).usage, asApi);
      // A streamed answer counts the input when it starts and the output when it ends.
      assert.deepEqual(streamed(await ask('MARK-USUAL', true)), {
        message_start: { input_tokens: 11, output_tokens: 1 },
        message_delta: { output_tokens: 7 },
      });
      assert.deepEqual(streamed(await ask('MARK-COUNTED', true)), {
        message_start: { ...asApi, output_tokens: 1 },
        message_delta: { output_tokens: 9 },
      });
      assert.deepEqual(
        fake.requests.map((request) => request.usage),
        [FAKE_USAGE, counted, FAKE_USAGE, counted],
      );
    } finally {
      await fake.close();
    }
  });
});
