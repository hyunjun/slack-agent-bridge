import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import type {
  HookInput,
  Options,
  PermissionResult,
  SDKMessage,
  SDKUserMessage,
  SpawnedProcess,
} from '@anthropic-ai/claude-agent-sdk';
import { query } from '@anthropic-ai/claude-agent-sdk';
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
import { createPathIo } from '../../src/adapters/path-io.ts';
import { canonicalize } from '../../src/core/paths.ts';
import type {
  AgentEvent,
  ErrorClass,
  Fence,
  PermissionDecision,
  PermissionRequest,
} from '../../src/core/types.ts';
import type { AgentSession, SessionSpec } from '../../src/ports.ts';
import {
  Bench,
  call,
  claudeScratchName,
  claudeScratchRoot,
  commandsRun,
  descendantsOf,
  eventually,
  FAKE_USAGE,
  FakeAnthropic,
  type FakeToolUse,
  fail,
  gitRuns,
  inSequence,
  type LogEntry,
  makeSandboxLeftovers,
  makeTestDirs,
  type OpenOptions,
  PROBE_ABANDONED_MS,
  processTable,
  type RequestView,
  type RunningSession,
  recordingLogger,
  removeAbandonedProbes,
  removeTestDirs,
  SANDBOX_LEFTOVERS,
  sandboxedNoOpRuns,
  sandboxLeftoversIn,
  say,
  skipUnless,
  strayProcesses,
  TEST_INSTRUCTIONS,
  TEST_MODEL,
  type TestDecide,
  type TestDirs,
  testBaseEnv,
  testGit,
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
  /** What starts the Claude process in place of the SDK's `query`. */
  startQuery?: ClaudeRuntime['startQuery'];
};

type Started = RunningSession & { dirs: TestDirs; spawned: ClaudeSpawnInfo[]; log: LogEntry[] };

async function start(bench: Bench, fake: FakeAnthropic, options: StartOptions = {}): Promise<Started> {
  const {
    dirs = bench.dirs(),
    sandbox = false,
    env = {},
    interruptGraceMs,
    commandTimeoutMs,
    startQuery,
    ...rest
  } = options;
  const spawned: ClaudeSpawnInfo[] = [];
  const logger = recordingLogger();
  const driver = createClaudeDriver(
    {
      isProtected: () => false,
      logger,
      claudeConfigDir: dirs.config,
      sandbox,
      onSpawn: (info) => spawned.push(info),
      ...(interruptGraceMs === undefined ? {} : { interruptGraceMs }),
      ...(commandTimeoutMs === undefined ? {} : { commandTimeoutMs }),
    },
    startQuery === undefined ? {} : { startQuery },
  );
  const running = await bench.open(driver, {
    dirs,
    env: buildChildEnv(testBaseEnv(dirs), { ...fake.env(), ...env }),
    ...rest,
  });
  return { ...running, dirs, spawned, log: logger.entries };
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

/** What the driver says when it ends a session whose process did not start in its working directory. */
const STARTED_ELSEWHERE =
  'The working directory of the session is not where the session was opened for: the agent process started somewhere else, and the bridge ended it at once.';

/** What the driver says when it ends a session whose directories are no longer the places it was opened for. */
const NO_LONGER_IN_PLACE =
  'A directory of the session is no longer the directory the session was opened for: the working directory, or a directory its commands may write to, was moved, removed or replaced. The bridge ended the session at once.';

/** What the driver says when the process cannot be started and no directory stands where the session works. */
const NO_WORKING_DIRECTORY =
  'The working directory of the session is not there any more, so the Claude process could not be started.';

/** What the driver says when the process cannot be started for any other reason. */
const NOT_STARTED = 'The Claude process could not be started; the log of the bridge says why.';

/**
 * The SDK's `query` for a process that puts no prompt to a hook: the driver then first hears
 * where the process stands in the init message of its first turn.
 */
const withoutPromptHook: ClaudeRuntime['startQuery'] = (params) => {
  const hooks = { ...params.options.hooks };
  delete hooks.UserPromptSubmit;
  return query({ ...params, options: { ...params.options, hooks } });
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
/**
 * For a test of what the sandbox leaves in a working directory and of what the driver removes of
 * it when a session has ended: measured on Linux, and the driver removes it there alone.
 */
const LEFTOVERS = {
  ...REAL,
  skip:
    needsSandbox ||
    (process.platform === 'linux' ? false : 'the driver clears a working directory on Linux only'),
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
    'ends a session at its start whose working directory was given through a symbolic link: the process names the place the link leads to, to the hook on its first prompt and in its init message',
    REAL,
    async () => {
      // A process that is held at its first prompt, and one that puts no prompt to a hook.
      for (const startQuery of [undefined, withoutPromptHook]) {
        const row = startQuery === undefined ? 'held at its first prompt' : 'heard in its init message';
        const bridge = bench.dirs();
        const linked = join(bridge.root, 'project-link');
        symlinkSync(bridge.project, linked);
        const write = call('Write', { file_path: join(linked, 'written.txt'), content: 'x\n' });
        const fake = await bench.fake(inSequence([write]));
        // The host would approve anything.
        const run = await start(bench, fake, {
          dirs: { ...bridge, project: linked },
          ...(startQuery === undefined ? {} : { startQuery }),
        });

        // The send resolves when the process has the message and rejects when the session ends
        // first: which of the two comes first is not defined.
        await Promise.allSettled([run.session.send('Write the file.', 'm1')]);
        const events = await run.turn();
        await run.ended;

        // The process stands where the link leads and says so (measured), which is not the
        // path the session was opened for.
        assert.deepEqual(events, [{ type: 'fatal', message: STARTED_ELSEWHERE, resumable: false }], row);
        assert.equal(run.spawned[0]?.env.ANTHROPIC_BASE_URL, fake.url, row);
        assert.deepEqual(run.requests, [], row);
        assert.equal(existsSync(join(bridge.project, 'written.txt')), false, row);
        // A process that waits for the hook has asked no model. One that does not wait asks some
        // tens of milliseconds after its init message (measured); the driver has killed it by
        // then, but nothing makes the process wait for that.
        if (startQuery === undefined) assert.equal(fake.modelRequests().length, 0, row);
        await assertEnded(run.session);
      }
    },
  );

  it(
    'does not end a session whose process stands in its working directory: a new process, a later turn after the shell has changed directory, and a new process that continues that conversation',
    SHELL,
    async () => {
      const bridge = bench.dirs();
      const sub = join(bridge.project, 'sub');
      mkdirSync(sub);
      const move = call('Bash', { command: 'cd sub', description: 'move' });
      const write = (name: string): FakeToolUse =>
        call('Bash', { command: `echo here > ${name}.txt`, description: 'write' });
      const [second, third] = [write('second'), write('third')];
      const fake = await bench.fake((view) => {
        const turn = marksOf(view).at(-1);
        const calls = turn === 'MARK-FIRST' ? [move] : turn === 'MARK-SECOND' ? [second] : [third];
        return calls.find((entry) => !view.resultOf(entry)) ?? say('done');
      });

      const first = await start(bench, fake, { dirs: bridge });
      await first.session.send('MARK-FIRST move.', 'm1');
      const moved = await first.turn();
      // From here on the process names "sub" with its next prompt and in the init message of
      // its next turn (measured): where its shell stands, not where it started.
      await first.session.send('MARK-SECOND write.', 'm2');
      const later = await first.turn();
      await first.session.close();
      // A new process starts in the working directory again, wherever the shell of the one
      // before it stood (measured).
      const [opened] = moved;
      assert.ok(opened?.type === 'session');
      const resumed = await start(bench, fake, { dirs: bridge, resume: opened.agentSessionId });
      await resumed.session.send('MARK-THIRD write.', 'm1');
      const continued = await resumed.turn();

      fake.assertReceivedModelRequest();
      for (const events of [moved, later, continued]) {
        assert.deepEqual(events.at(-1), { type: 'turn_end', outcome: 'completed' });
      }
      assert.equal(types([...first.events, ...resumed.events]).includes('fatal'), false);
      // Each command ran where the host was told: in "sub", and in the working directory.
      assert.deepEqual(
        [...first.requests, ...resumed.requests].map((request) => [request.id, request.cwd]),
        [
          [second.id, sub],
          [third.id, bridge.project],
        ],
      );
      assert.equal(readFileSync(join(sub, 'second.txt'), 'utf8'), 'here\n');
      assert.equal(readFileSync(join(bridge.project, 'third.txt'), 'utf8'), 'here\n');
    },
  );

  it('does not end a session whose working directory is stored on disk in another spelling than the bridge gives it', {
    ...REAL,
    skip: process.platform === 'darwin' ? false : 'only macOS finds a name under another Unicode form of it',
  }, async () => {
    const bridge = bench.dirs();
    // Stored decomposed, as programs on macOS often write a Korean or an accented name. The
    // bridge spells every path composed, and that is the spelling a session is opened with.
    const stored = join(bridge.root, '\ud55c\uae00-\u00e9'.normalize('NFD'));
    mkdirSync(stored);
    const project = canonicalize(stored, createPathIo({ home: bridge.home }));
    assert.notEqual(project, stored);
    assert.equal(project, stored.normalize('NFC'));
    const fake = await bench.fake(() => say('ok'));
    const run = await start(bench, fake, { dirs: { ...bridge, project } });

    await run.session.send('Hello.', 'm1');
    const events = await run.turn();

    fake.assertReceivedModelRequest();
    assert.deepEqual(types(events), ['session', 'turn_start', 'text', 'usage', 'turn_end']);
  });

  it(
    'begins no turn and asks no model before the hook on a prompt has answered: the process waits for the answer',
    REAL,
    async () => {
      const fake = await bench.fake(() => say('ok'));
      let run: Started | undefined;
      /** What the session had reported and the model service had been asked when the hook answered. */
      const atTheAnswer: { events: number; requests: number }[] = [];
      // The SDK's `query` with the driver's hook on prompts holding its answer back for a while.
      const holding: ClaudeRuntime['startQuery'] = (params) => {
        const [matcher] = params.options.hooks?.UserPromptSubmit ?? [];
        const [decide] = matcher?.hooks ?? [];
        assert.ok(
          matcher !== undefined && decide !== undefined,
          'the driver handed over its hook on prompts',
        );
        const held: typeof decide = async (...call) => {
          const answer = await decide(...call);
          await new Promise((resolve) => setTimeout(resolve, 500));
          atTheAnswer.push({
            events: run?.events.length ?? -1,
            requests: fake.requests.filter((request) => request.kind !== 'other').length,
          });
          return answer;
        };
        const hooks = { ...params.options.hooks, UserPromptSubmit: [{ ...matcher, hooks: [held] }] };
        return query({ ...params, options: { ...params.options, hooks } });
      };
      run = await start(bench, fake, { startQuery: holding });

      await run.session.send('Hello.', 'm1');
      const events = await run.turn();

      fake.assertReceivedModelRequest();
      assert.deepEqual(types(events), ['session', 'turn_start', 'text', 'usage', 'turn_end']);
      // Half a second after it had put the prompt to the hook, the process had reported no turn
      // and asked nothing of the model service. Once it has the answer it does both within a
      // tenth of a second (measured).
      assert.deepEqual(atTheAnswer, [{ events: 0, requests: 0 }]);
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
    'on Linux leaves nothing of the sandbox in a working directory once the session there has ended, by a close or by the death of its process',
    LEFTOVERS,
    async () => {
      for (const ending of ['close()', 'the death of the process'] as const) {
        const dirs = bench.dirs();
        writeFileSync(join(dirs.project, 'notes.txt'), 'kept\n');
        const write = call('Bash', { command: 'echo written > by-command.txt', description: 'write' });
        const fake = await bench.fake(inSequence([write]));
        // With the sandbox on, as the daemon opens every session.
        const run = await start(bench, fake, { dirs, sandbox: true });

        await run.session.send('Run the command.', 'm1');
        const events = await run.turn();
        assert.deepEqual(events.at(-1), { type: 'turn_end', outcome: 'completed' }, ending);
        fake.assertReceivedModelRequest();
        // Measured: for its first command the process makes these two, and it leaves them there.
        assert.deepEqual(sandboxLeftoversIn(dirs.project), ['.claude/', '.claude/.cc-writes/'], ending);

        if (ending === 'close()') {
          await run.session.close();
        } else {
          const pid = run.spawned[0]?.pid;
          assert.ok(pid !== undefined);
          process.kill(pid, 'SIGKILL');
          assert.equal((await run.turn()).at(-1)?.type, 'fatal', ending);
        }
        await run.ended;

        // The project holds what it held and what the command wrote, and nothing else.
        assert.deepEqual(sandboxLeftoversIn(dirs.project), [], ending);
        assert.deepEqual(readdirSync(dirs.project).sort(), ['by-command.txt', 'notes.txt'], ending);
        assert.deepEqual(
          run.log.filter((entry) => entry.message.includes('could not remove')),
          [],
          ending,
        );
      }
    },
  );

  it('on Linux leaves in the git directory of a repository what was there before the session, and nothing of the sandbox', {
    ...LEFTOVERS,
    skip: LEFTOVERS.skip || skipUnless(gitRuns(), 'git'),
  }, async () => {
    // What the sandbox makes in a git directory as the process starts (measured): `branches`
    // where git has not made it, and the others in every repository.
    const inTheGitDirectory = [
      '.git/NOTES_MERGE_WORKTREE/',
      '.git/branches/',
      '.git/config.worktree (0)',
      '.git/glab-cli/',
      '.git/remotes/',
      '.git/worktrees/',
    ];
    // [the session, whether it runs a command, what is put into the repository before it]
    const rows: [string, boolean, (project: string) => void][] = [
      ['a session that ran a command', true, () => {}],
      ['a session that ran no command', false, () => {}],
      [
        'a session in a repository that held some of these entries before',
        true,
        (project) => {
          mkdirSync(join(project, '.claude', '.cc-writes'), { recursive: true });
          mkdirSync(join(project, '.git', 'remotes'), { recursive: true });
          writeFileSync(join(project, '.git', 'config.worktree'), '');
        },
      ],
    ];
    for (const [name, runsCommand, prepare] of rows) {
      const dirs = bench.dirs();
      writeFileSync(join(dirs.project, 'README.md'), 'read me\n');
      testGit(dirs, dirs.project, ['init', '-q']);
      testGit(dirs, dirs.project, ['add', '-A']);
      testGit(dirs, dirs.project, ['commit', '-q', '-m', 'first']);
      prepare(dirs.project);
      const before = sandboxLeftoversIn(dirs.project);
      const held = readdirSync(dirs.project).sort();
      const write = call('Bash', { command: 'echo written > by-command.txt', description: 'write' });
      const fake = await bench.fake(runsCommand ? inSequence([write]) : () => say('ok'));
      const run = await start(bench, fake, { dirs, sandbox: true });

      await run.session.send('Go on.', 'm1');
      const events = await run.turn();
      assert.deepEqual(events.at(-1), { type: 'turn_end', outcome: 'completed' }, name);
      fake.assertReceivedModelRequest();
      // While the session is open, the entries of the git directory are there, and `.claude`
      // with its `.cc-writes` once a command has run.
      const ofClaude = ['.claude/', '.claude/.cc-writes/'];
      assert.deepEqual(
        sandboxLeftoversIn(dirs.project),
        [
          ...(runsCommand ? ofClaude : before.filter((entry) => ofClaude.includes(entry))),
          ...inTheGitDirectory,
        ],
        name,
      );

      await run.session.close();
      await run.ended;

      // What stood there before the session stands there, and nothing else of the sandbox.
      assert.deepEqual(sandboxLeftoversIn(dirs.project), before, name);
      assert.deepEqual(
        readdirSync(dirs.project).sort(),
        [...held, ...(runsCommand ? ['by-command.txt'] : [])].sort(),
        name,
      );
      // Git finds the repository as the session left it: clean, but for what the command wrote.
      assert.equal(
        testGit(dirs, dirs.project, ['status', '--porcelain']),
        runsCommand ? '?? by-command.txt\n' : '',
        name,
      );
    }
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

  it('offers the model no parameter for a command that the driver does not know', {
    ...REAL,
    skip: needsSandbox,
  }, async () => {
    const fake = await bench.fake(() => say('ok'));
    // With the sandbox on, as the daemon opens every session.
    const run = await start(bench, fake, { sandbox: true });

    await run.session.send('Hello.', 'm1');
    await run.turn();

    fake.assertReceivedModelRequest();
    // What the CLI offers is what a call can carry: a field its tool does not declare it
    // refuses itself (measured). The driver reads these four, and refuses a call that carries
    // `allowed_domains`, which the CLI offers with the sandbox on (measured on macOS). Any
    // other name fails this test: somebody has to decide what the driver does with it.
    const { parameters } = offeredBash(fake);
    assert.deepEqual(parameters.filter((name) => name !== 'allowed_domains').sort(), [
      'command',
      'dangerouslyDisableSandbox',
      'description',
      'timeout',
    ]);
  });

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

  it(
    'says one of two fixed sentences when the process cannot be started, and nothing of what the SDK and the system say about it',
    REAL,
    async () => {
      // Assembled at run time: no token-shaped literal in this file. It names a directory, so
      // that what the system and the SDK say about a binary in it holds the secret.
      const secret = ['fake', 'not', 'a', 'real', 'key'].join('-');
      /** A file in a directory of that name, to be run in place of the pinned binary. */
      const binary = (dirs: TestDirs, content: string | undefined, mode: number): string => {
        mkdirSync(join(dirs.root, secret));
        const path = join(dirs.root, secret, 'claude');
        if (content !== undefined) writeFileSync(path, content, { mode });
        return path;
      };
      /**
       * What is in the way at the moment the process is started: what happens to the working
       * directory then, or the binary that is started in place of the pinned one.
       */
      const obstacles: [string, (dirs: TestDirs) => string | undefined, string][] = [
        [
          'the working directory is gone',
          (dirs) => {
            rmSync(dirs.project, { recursive: true });
            return undefined;
          },
          NO_WORKING_DIRECTORY,
        ],
        [
          'a link that leads nowhere stands where the working directory was',
          (dirs) => {
            rmSync(dirs.project, { recursive: true });
            symlinkSync(join(dirs.root, 'nowhere'), dirs.project);
            return undefined;
          },
          NO_WORKING_DIRECTORY,
        ],
        [
          'a file stands where the working directory was',
          (dirs) => {
            rmSync(dirs.project, { recursive: true });
            writeFileSync(dirs.project, 'a file, no directory\n');
            return undefined;
          },
          NO_WORKING_DIRECTORY,
        ],
        ['the binary is not there', (dirs) => binary(dirs, undefined, 0), NOT_STARTED],
        ['the binary may not be run', (dirs) => binary(dirs, '#!/bin/sh\nexit 0\n', 0o644), NOT_STARTED],
        // Where the system refuses to start what is no program. On Linux the C library hands such
        // a file to the shell, which runs it as a script: there the process starts.
        ...(process.platform === 'linux'
          ? []
          : ([
              ['the binary is no program', (dirs) => binary(dirs, 'no program at all\n', 0o755), NOT_STARTED],
            ] as typeof obstacles)),
      ];
      for (const [name, obstacle, sentence] of obstacles) {
        for (const resume of name === 'the working directory is gone'
          ? [undefined, 'agent-session-0001']
          : [undefined]) {
          const row = `${name}${resume === undefined ? '' : ', opened to continue a conversation'}`;
          const dirs = bench.dirs();
          const fake = await bench.fake(() => say('never asked'));
          // The moment between the launch of a session, which found everything in order, and
          // the start of its process.
          const startQuery: ClaudeRuntime['startQuery'] = (params) => {
            const instead = obstacle(dirs);
            const options =
              instead === undefined
                ? params.options
                : { ...params.options, pathToClaudeCodeExecutable: instead };
            return query({ ...params, options });
          };
          // The open settles, whether the system refuses the start at once or a moment later.
          const run = await start(bench, fake, {
            dirs,
            startQuery,
            env: { BRIDGE_TEST_TOKEN: secret },
            ...(resume === undefined ? {} : { resume }),
          });
          // The send resolves when the process has the message and rejects when the session ends
          // first: here there is no process to have it.
          await Promise.allSettled([run.session.send('Hello.', 'm1')]);
          const events = await run.turn();
          await run.ended;

          // The owner reads the sentence, and the session can go on exactly when it holds a conversation.
          assert.deepEqual(
            events,
            [{ type: 'fatal', message: sentence, resumable: resume !== undefined }],
            row,
          );
          assert.deepEqual(run.events, events, row);
          // Nothing of the machine, and nothing of what the SDK and the system said.
          const told = JSON.stringify(run.events);
          for (const word of [
            dirs.root,
            secret,
            'spawn',
            'ENO',
            'EACCES',
            'libc',
            'node_modules',
            'binary',
          ]) {
            assert.equal(told.includes(word), false, `${row}: the owner is not told "${word}"`);
          }
          // What they said is in the log, for whoever runs the bridge, with the secret struck out.
          const noted = run.log.filter((entry) => entry.message === 'claude process could not be started');
          assert.equal(noted.length, 1, row);
          assert.match(String(noted[0]?.fields?.reason), /\b(ENOENT|ENOTDIR|EACCES|ENOEXEC)\b/, row);
          assert.equal(JSON.stringify(run.log).includes(secret), false, row);
          // Where the system names the binary it could not start, the log names it without the secret.
          if (name === 'the binary is not there' || name === 'the binary may not be run') {
            assert.ok(
              JSON.stringify(noted).includes('[BRIDGE_TEST_TOKEN]'),
              `${row}: the log names the binary`,
            );
          }
          assert.equal(fake.requests.length, 0, `${row}: nothing was asked of the model service`);
          await assertEnded(run.session);
        }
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
    cwd: BASE.cwd,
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
 * that does nothing but sleep, so that the session has a process group of its own to track, or
 * the program `command` names in its place, with the arguments `args` and in the directory
 * `startsIn` names. Where starting that process throws, the stand-in keeps what was thrown to
 * itself, as an SDK does that catches it: the messages of the process then fail with words of
 * its own. With `lingers` the process ignores a close: it does not exit, and its messages never
 * end.
 */
function scriptedClaude(
  play: {
    standIn?: boolean;
    lingers?: boolean;
    command?: string;
    args?: readonly string[];
    startsIn?: string;
  } = {},
) {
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
      try {
        standIn = params.options.spawnClaudeCodeProcess?.({
          command: play.command ?? '/bin/sleep',
          args: [...(play.args ?? ['600'])],
          ...(play.startsIn === undefined ? {} : { cwd: play.startsIn }),
          env: { PATH: '/usr/bin:/bin' },
          signal: new AbortController().signal,
        });
      } catch (error) {
        finish(new Error(`Failed to spawn Claude Code process: ${String(error)}`));
      }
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
    /** The messages of the process end, and nothing says why. */
    end: (): void => finish(),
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
    /**
     * Put a prompt to the driver's hook the way the SDK does before the process takes the prompt
     * up, with the directory the process says it stands in. Resolves with what the hook decided.
     */
    async prompt(cwd: unknown): Promise<unknown> {
      const hook = options?.hooks?.UserPromptSubmit?.[0]?.hooks[0];
      assert.ok(hook !== undefined, 'the driver handed over its hook on prompts');
      const call = { hook_event_name: 'UserPromptSubmit', prompt: 'Hello.', cwd };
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
    /** The working directory of the session; one that is on no disk when absent. */
    cwd?: string;
    /**
     * Whether the directories of the session are still in their places: what the driver is
     * handed for that question, or `on disk` for its own judgement over the file system of this
     * machine. In their places when absent: a session that is on no disk is nowhere else either.
     */
    inPlace?: ((fence: Fence) => boolean) | 'on disk';
    /** The program the driver starts in place of the one that only sleeps. */
    command?: string;
    /** The arguments that program is started with; those of the one that only sleeps when absent. */
    args?: readonly string[];
    /** The directory the driver starts that program in; where the test runs when absent. */
    startsIn?: string;
    /** What starting the process throws, in place of a process the test plays. */
    startFails?: Error;
    /** Additions to the environment of the agent process. */
    env?: Record<string, string>;
    /** The system the driver takes itself to run on; the one of this test when absent. */
    platform?: NodeJS.Platform;
    /** What the process does at the moment it is started, before it says anything. */
    atStart?: () => void;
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
        ...(scripted.inPlace === 'on disk' ? {} : { inPlace: scripted.inPlace ?? (() => true) }),
      },
      {
        startQuery: claude.startQuery,
        readProcessTable: scripted.readProcessTable ?? (async () => []),
        ...(scripted.now === undefined ? {} : { now: scripted.now }),
        ...(scripted.platform === undefined ? {} : { platform: scripted.platform }),
      },
    );
    return { driver, log: logger.entries };
  }

  /** Open a session whose process the test plays, and start collecting its events. */
  async function open(scripted: Scripted = {}) {
    const claude = scriptedClaude({
      standIn: scripted.standIn === true,
      lingers: scripted.lingers === true,
      ...(scripted.command === undefined ? {} : { command: scripted.command }),
      ...(scripted.args === undefined ? {} : { args: scripted.args }),
      ...(scripted.startsIn === undefined ? {} : { startsIn: scripted.startsIn }),
    });
    const { startFails, atStart } = scripted;
    const starting: ClaudeRuntime['startQuery'] =
      startFails === undefined
        ? (params) => {
            atStart?.();
            return claude.startQuery(params);
          }
        : () => {
            throw startFails;
          };
    const { driver, log } = scriptedDriver({ ...claude, startQuery: starting }, scripted);
    const decide = scripted.decide ?? (() => ({ allow: true }));
    const session = await driver.open(
      {
        ...SPEC,
        ...(scripted.cwd === undefined ? {} : { fence: { ...SPEC.fence, cwd: scripted.cwd } }),
        ...(scripted.resume === undefined ? {} : { resume: scripted.resume }),
        ...(scripted.env === undefined ? {} : { env: { ...SPEC.env, ...scripted.env } }),
      },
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

  /** The two ways the process says where it stands at its start. */
  const REPORTS = ['the hook on a prompt', 'the init message'] as const;

  /**
   * The bridge's spelling of a path where "/work/link" is a link to the working directory and
   * nothing below "/work/loop" can be resolved.
   */
  const spelled = (path: string): string => {
    if (path.startsWith('/work/loop')) throw new Error('too many levels of symbolic links');
    return path.replace(/^\/work\/link(?=\/|$)/, BASE.cwd);
  };

  it(
    'ends a session whose process says at its start that it stands somewhere else than the session was opened for',
    FIXTURE,
    async () => {
      // [where the process says it stands, whether that is the working directory of the session]
      const table: [unknown, boolean][] = [
        [BASE.cwd, true],
        // Another name of the same place.
        ['/work/link', true],
        ['/work/elsewhere', false],
        // Neither a directory inside the working directory nor the one above it is that place.
        [`${BASE.cwd}/sub`, false],
        ['/work/link/sub', false],
        ['/work', false],
        // What cannot be resolved, is no absolute path or is no path at all counts as another place.
        ['/work/loop/project', false],
        ['project', false],
        ['', false],
        [undefined, false],
        [null, false],
        [42, false],
      ];
      for (const report of REPORTS) {
        for (const [reported, inPlace] of table) {
          const row = `${report}: ${String(JSON.stringify(reported))}`;
          const run = await open({ canonicalize: spelled });
          await deliver(run, 'Hello.', 'm1');

          let answer: unknown;
          if (report === 'the hook on a prompt') answer = await run.claude.prompt(reported);
          else run.claude.say(init({ cwd: reported }));
          await settled();

          if (inPlace) {
            // The hook has no opinion on the prompt, and the turn begins.
            if (report === 'the hook on a prompt') assert.deepEqual(answer, {}, row);
            else assert.deepEqual(types(run.events), ['session', 'turn_start'], row);
            assert.equal(run.isOver(), false, row);
            continue;
          }
          // All that is reported is the end of the session, in words that name no path: no id of
          // the conversation the process announced, and no turn.
          assert.deepEqual(
            run.events,
            [{ type: 'fatal', message: STARTED_ELSEWHERE, resumable: false }],
            row,
          );
          await run.ended;
          // The prompt the process asked about is not taken up, should the process still be there.
          if (report === 'the hook on a prompt') {
            assert.deepEqual(answer, { decision: 'block', reason: STARTED_ELSEWHERE }, row);
          }
          assert.equal(run.claude.closes(), 1, row);
          // No message is handed to the process any more, both gates deny, and so does the hook
          // on a prompt.
          await assertEnded(run.session);
          assert.equal(run.claude.handedOver(), 1, row);
          assert.equal((await run.claude.ask('Bash', { command: 'make' }))?.behavior, 'deny', row);
          const hooked = (await run.claude.hook('Read', { file_path: 'a.txt' }, BASE.cwd)) as {
            hookSpecificOutput?: { permissionDecision?: string };
          };
          assert.equal(hooked.hookSpecificOutput?.permissionDecision, 'deny', row);
          assert.deepEqual(
            await run.claude.prompt(BASE.cwd),
            { decision: 'block', reason: 'The session has ended.' },
            row,
          );
          // Whoever runs the bridge finds in the log what the process named.
          assert.deepEqual(
            run.log.filter((entry) => entry.level !== 'info'),
            [
              {
                level: 'warn',
                message: 'claude process did not start in the working directory of its session',
                fields: { reported: typeof reported === 'string' ? reported : `(${typeof reported})` },
              },
              {
                level: 'error',
                message: 'claude session failed',
                fields: { message: STARTED_ELSEWHERE, stderr: '' },
              },
            ],
            row,
          );
        }
      }
    },
  );

  it(
    'keeps the conversation of a session that was opened to continue one when its process started somewhere else, and passes no id on for a session that was opened afresh',
    FIXTURE,
    async () => {
      for (const report of REPORTS) {
        for (const resume of [undefined, 'agent-session-0001']) {
          const row = `${report}, ${resume === undefined ? 'opened afresh' : 'opened to continue'}`;
          const run = await open(resume === undefined ? {} : { resume });
          await deliver(run, 'Hello.', 'm1');

          if (report === 'the hook on a prompt') await run.claude.prompt('/work/elsewhere');
          // With the directory, the process announces the conversation it holds.
          else run.claude.say(init({ cwd: '/work/elsewhere', session_id: resume ?? 'agent-session-0002' }));
          await settled();

          // The conversation of an earlier run is as that run left it, and can go on. A session
          // that was opened afresh has none: what its process announced is not passed on.
          assert.deepEqual(
            run.events,
            [{ type: 'fatal', message: STARTED_ELSEWHERE, resumable: resume !== undefined }],
            row,
          );
          await run.ended;
        }
      }
    },
  );

  it(
    'compares where the process stands until its first turn has begun, and not afterwards, when it names where its shell stands',
    FIXTURE,
    async () => {
      const run = await open();
      const first = await deliver(run, 'Move.', 'm1');
      assert.deepEqual(await run.claude.prompt(BASE.cwd), {});
      run.claude.say(init());
      run.claude.say(result({ user_message_uuids: [first.uuid] }));
      await settled();

      // Measured: once a command of the first turn has moved the shell ("cd sub"), the process
      // puts its next prompt to the hook from there and names that directory in the init
      // message of the next turn.
      const sub = `${BASE.cwd}/sub`;
      const second = await deliver(run, 'Again.', 'm2');
      assert.deepEqual(await run.claude.prompt(sub), {});
      run.claude.say(init({ cwd: sub }));
      run.claude.say(result({ user_message_uuids: [second.uuid] }));
      await settled();

      assert.deepEqual(types(run.events), [
        'session',
        'turn_start',
        'usage',
        'turn_end',
        'turn_start',
        'usage',
        'turn_end',
      ]);
      assert.equal(run.isOver(), false, 'the session stays open');

      // Before the first turn has begun no command has run: every prompt comes from where the
      // process started, also one that follows a prompt whose turn never began.
      const early = await open();
      await deliver(early, 'Hello.', 'm1');
      assert.deepEqual(await early.claude.prompt(BASE.cwd), {});
      assert.deepEqual(await early.claude.prompt(sub), { decision: 'block', reason: STARTED_ELSEWHERE });
      await settled();
      assert.deepEqual(early.events, [{ type: 'fatal', message: STARTED_ELSEWHERE, resumable: false }]);
      await early.ended;
    },
  );

  it(
    'kills a process that started somewhere else on the spot, before it has looked at what else runs',
    FIXTURE,
    async () => {
      for (const report of REPORTS) {
        // The process the driver started ignores a close, and no reading of the process table
        // is answered yet: nothing but a kill on the spot ends that process now.
        const table = scriptedTable();
        const run = await open({
          standIn: true,
          lingers: true,
          exitGraceMs: 20,
          readProcessTable: table.read,
        });
        try {
          const standIn = run.claude.standIn();
          assert.ok(standIn !== undefined, report);
          const killed = new Promise<NodeJS.Signals | null>((resolve) => {
            standIn.once('exit', (_code, signal) => resolve(signal));
          });
          await deliver(run, 'Hello.', 'm1');

          if (report === 'the hook on a prompt') void run.claude.prompt('/work/elsewhere');
          else run.claude.say(init({ cwd: '/work/elsewhere' }));

          assert.equal(await settlesWithin(killed, 2_000), true, report);
          assert.equal(await killed, 'SIGKILL', report);
          // The session has ended for its caller; the driver still waits for the process table.
          assert.deepEqual(
            run.events,
            [{ type: 'fatal', message: STARTED_ELSEWHERE, resumable: false }],
            report,
          );
          assert.equal(run.isOver(), false, report);
          await table.answer([]);
          await table.answer([]);
          await run.ended;
        } finally {
          // Whatever became of the session: the process and its messages end with the test.
          run.claude.standIn()?.kill('SIGKILL');
          run.claude.die(new Error('the test is over'));
        }
      }
    },
  );

  /** What a prompt of a session is answered with whose directories are no longer in their places. */
  const DISPLACED = { decision: 'block', reason: NO_LONGER_IN_PLACE };

  /** What gate 1 answered about a tool call: the decision and the reason, or nothing for no opinion. */
  const gateAnswer = (answer: unknown): [string | undefined, string | undefined] => {
    const output = (answer as { hookSpecificOutput?: Record<string, string> }).hookSpecificOutput;
    return [output?.permissionDecision, output?.permissionDecisionReason];
  };

  it(
    'ends a session, once, whose working directory is no longer the directory it was opened for when its process puts a prompt to the hook or asks about a tool call',
    FIXTURE,
    async () => {
      /** What becomes of the working directory after the first turn, and whether it is then still itself. */
      const changes: [string, (dirs: TestDirs) => void, boolean][] = [
        ['the directory is still itself', () => {}, true],
        [
          'a link to another directory stands in its place',
          (dirs) => {
            renameSync(dirs.project, join(dirs.root, 'project-moved'));
            symlinkSync(dirs.outside, dirs.project);
          },
          false,
        ],
        [
          'the directory is gone',
          (dirs) => renameSync(dirs.project, join(dirs.root, 'project-moved')),
          false,
        ],
        [
          'a link that leads nowhere stands in its place',
          (dirs) => {
            renameSync(dirs.project, join(dirs.root, 'project-moved'));
            symlinkSync(join(dirs.root, 'nowhere'), dirs.project);
          },
          false,
        ],
        [
          'a link stands where a directory above it was',
          (dirs) => {
            renameSync(dirs.root, `${dirs.root}-moved`);
            symlinkSync(`${dirs.root}-moved`, dirs.root);
          },
          false,
        ],
      ];
      for (const noticed of ['a prompt', 'a tool call'] as const) {
        for (const [name, change, inPlace] of changes) {
          const row = `${noticed}, ${name}`;
          const dirs = makeTestDirs('bridge-scripted-');
          try {
            // The driver judges by itself, over the file system of this machine.
            const run = await open({ cwd: dirs.project, inPlace: 'on disk' });
            const first = await deliver(run, 'Hello.', 'm1');
            assert.deepEqual(await run.claude.prompt(dirs.project), {}, row);
            run.claude.say(init({ cwd: dirs.project }));
            run.claude.say(result({ user_message_uuids: [first.uuid] }));
            await settled();
            const before = [...run.events];
            assert.deepEqual(types(before), ['session', 'turn_start', 'usage', 'turn_end'], row);

            change(dirs);
            // The process names where its shell stands; what it names is not what is asked about.
            const ask = (): Promise<unknown> =>
              noticed === 'a prompt'
                ? run.claude.prompt(dirs.outside)
                : run.claude.hook('Read', { file_path: join(dirs.project, 'notes.txt') }, dirs.outside);
            const answer = await ask();
            await settled();

            if (inPlace) {
              // No opinion: the prompt is taken up, the call goes on to the bridge's judgement.
              assert.deepEqual(answer, {}, row);
              assert.deepEqual(run.events, before, row);
              assert.equal(run.isOver(), false, row);
              continue;
            }
            // The prompt is blocked, or the call denied, and the session ends: resumably, because
            // the conversation is known by now, and in words that name no path.
            if (noticed === 'a prompt') assert.deepEqual(answer, DISPLACED, row);
            else assert.deepEqual(gateAnswer(answer), ['deny', NO_LONGER_IN_PLACE], row);
            assert.deepEqual(
              run.events.slice(before.length),
              [{ type: 'fatal', message: NO_LONGER_IN_PLACE, resumable: true }],
              row,
            );
            await run.ended;
            assert.equal(run.claude.closes(), 1, row);
            // Whatever the process asks from here on: nothing more is said, and nothing runs.
            assert.deepEqual(
              await run.claude.prompt(dirs.project),
              { decision: 'block', reason: 'The session has ended.' },
              row,
            );
            assert.deepEqual(
              gateAnswer(await run.claude.hook('Read', { file_path: 'a.txt' }, dirs.project)),
              ['deny', 'The session has ended.'],
              row,
            );
            assert.equal((await run.claude.ask('Bash', { command: 'make' }))?.behavior, 'deny', row);
            await assertEnded(run.session);
            assert.equal(run.events.filter((event) => event.type === 'fatal').length, 1, row);
            assert.equal(run.claude.closes(), 1, row);
            assert.equal(JSON.stringify(run.events).includes(dirs.root), false, row);
            // Whoever runs the bridge finds in the log what was noticed.
            assert.deepEqual(
              run.log.filter((entry) => entry.level !== 'info'),
              [
                {
                  level: 'warn',
                  message: 'a directory of a claude session is no longer the place it was opened for',
                  fields: { noticed },
                },
                {
                  level: 'error',
                  message: 'claude session failed',
                  fields: { message: NO_LONGER_IN_PLACE, stderr: '' },
                },
              ],
              row,
            );
          } finally {
            rmSync(`${dirs.root}-moved`, { recursive: true, force: true });
            removeTestDirs(dirs);
          }
        }
      }
    },
  );

  it(
    'ends a session, once, when the judgement of its directories throws or says no to a prompt and a tool call at the same moment',
    FIXTURE,
    async () => {
      // [what the judgement does once the first turn is over, what the log says about it]
      const judgements: [string, () => boolean, string[]][] = [
        ['says no', () => false, []],
        [
          'throws',
          () => {
            throw new Error('the file system does not answer');
          },
          ['claude driver cannot tell whether its session is in place'],
        ],
      ];
      for (const [name, judge, logged] of judgements) {
        let changed = false;
        const fences: Fence[] = [];
        const run = await open({
          inPlace: (fence) => {
            fences.push(fence);
            return changed ? judge() : true;
          },
        });
        const first = await deliver(run, 'Hello.', 'm1');
        assert.deepEqual(await run.claude.prompt(BASE.cwd), {}, name);
        run.claude.say(init());
        assert.deepEqual(await run.claude.hook('Read', { file_path: 'a.txt' }, BASE.cwd), {}, name);
        run.claude.say(result({ user_message_uuids: [first.uuid] }));
        await settled();
        // The judgement is asked with every prompt and every call, about the fence of the session.
        assert.equal(fences.length, 2, name);
        for (const fence of fences) assert.deepEqual(fence, SPEC.fence, name);

        changed = true;
        const [prompted, called] = await Promise.all([
          run.claude.prompt(BASE.cwd),
          run.claude.hook('Bash', { command: 'cat notes.txt' }, BASE.cwd),
        ]);
        await run.ended;

        // Whichever was first has ended the session; the other finds it ended.
        assert.deepEqual(prompted, DISPLACED, name);
        assert.deepEqual(gateAnswer(called), ['deny', 'The session has ended.'], name);
        assert.deepEqual(
          run.events.slice(4),
          [{ type: 'fatal', message: NO_LONGER_IN_PLACE, resumable: true }],
          name,
        );
        assert.equal(run.claude.closes(), 1, name);
        assert.deepEqual(
          run.log.filter((entry) => entry.level !== 'info').map((entry) => entry.message),
          [
            ...logged,
            'a directory of a claude session is no longer the place it was opened for',
            'claude session failed',
          ],
          name,
        );
      }
    },
  );

  it(
    'ends a session whose working directory is gone before its first turn has begun as one that holds no conversation, unless it was opened to continue one',
    FIXTURE,
    async () => {
      for (const resume of [undefined, 'agent-session-0001']) {
        const row = resume === undefined ? 'opened afresh' : 'opened to continue';
        const dirs = makeTestDirs('bridge-scripted-');
        try {
          const run = await open({ cwd: dirs.project, inPlace: 'on disk', ...(resume ? { resume } : {}) });
          await deliver(run, 'Hello.', 'm1');
          // The process started in its working directory, which goes away before the first prompt.
          renameSync(dirs.project, join(dirs.root, 'project-moved'));
          assert.deepEqual(await run.claude.prompt(dirs.project), DISPLACED, row);
          await run.ended;
          assert.deepEqual(
            run.events,
            [{ type: 'fatal', message: NO_LONGER_IN_PLACE, resumable: resume !== undefined }],
            row,
          );
        } finally {
          removeTestDirs(dirs);
        }
      }
    },
  );

  it(
    'kills the process of a session whose directories are no longer in their places on the spot, before it has looked at what else runs',
    FIXTURE,
    async () => {
      for (const noticed of ['a prompt', 'a tool call'] as const) {
        // The process the driver started ignores a close, and no reading of the process table
        // is answered yet: nothing but a kill on the spot ends that process now.
        const table = scriptedTable();
        let kept = true;
        const run = await open({
          standIn: true,
          lingers: true,
          exitGraceMs: 20,
          readProcessTable: table.read,
          inPlace: () => kept,
        });
        try {
          const standIn = run.claude.standIn();
          assert.ok(standIn !== undefined, noticed);
          const killed = new Promise<NodeJS.Signals | null>((resolve) => {
            standIn.once('exit', (_code, signal) => resolve(signal));
          });
          await deliver(run, 'Hello.', 'm1');

          kept = false;
          if (noticed === 'a prompt') void run.claude.prompt(BASE.cwd);
          else void run.claude.hook('Bash', { command: 'cat notes.txt' }, BASE.cwd);

          assert.equal(await settlesWithin(killed, 2_000), true, noticed);
          assert.equal(await killed, 'SIGKILL', noticed);
          // The session has ended for its caller; the driver still waits for the process table.
          assert.deepEqual(
            run.events,
            [{ type: 'fatal', message: NO_LONGER_IN_PLACE, resumable: false }],
            noticed,
          );
          assert.equal(run.isOver(), false, noticed);
          await table.answer([]);
          await table.answer([]);
          await run.ended;
        } finally {
          // Whatever became of the session: the process and its messages end with the test.
          run.claude.standIn()?.kill('SIGKILL');
          run.claude.die(new Error('the test is over'));
        }
      }
    },
  );

  it(
    'says one of two fixed sentences when its process cannot be started, and puts what the system and the SDK said into the log alone',
    FIXTURE,
    async () => {
      // Assembled at run time: no token-shaped literal in this file. It stands in a path, so
      // that what the system and the SDK say holds it.
      const secret = ['fake', 'not', 'a', 'real', 'key'].join('-');
      const env = { BRIDGE_TEST_TOKEN: secret };
      const dirs = makeTestDirs('bridge-scripted-');
      try {
        const missing = join(dirs.root, secret, 'claude');
        const struck = join(dirs.root, '[BRIDGE_TEST_TOKEN]', 'claude');
        const aFile = join(dirs.root, 'a-file');
        writeFileSync(aFile, 'a file, no directory\n');
        // [what stands where the session works when its process is to start, the sentence]
        const places: [string, string, string][] = [
          ['a directory', dirs.project, NOT_STARTED],
          ['nothing', join(dirs.root, 'gone'), NO_WORKING_DIRECTORY],
          ['a link that leads nowhere', join(dirs.root, 'dangling'), NO_WORKING_DIRECTORY],
          ['a file', aFile, NO_WORKING_DIRECTORY],
          // A process starts where a link leads, so a link to a directory is not what kept it.
          ['a link to a directory', join(dirs.root, 'linked'), NOT_STARTED],
        ];
        symlinkSync(join(dirs.root, 'nowhere'), join(dirs.root, 'dangling'));
        symlinkSync(dirs.outside, join(dirs.root, 'linked'));

        // The system refuses the start at once: starting the process throws.
        for (const [name, cwd, sentence] of places) {
          const row = `the start throws, ${name} where the session works`;
          const run = await open({ cwd, env, startFails: new Error(`spawn ${missing} ENOTDIR`) });
          await run.ended;
          // The open resolved, and the session ended with the sentence and nothing else.
          assert.deepEqual(run.events, [{ type: 'fatal', message: sentence, resumable: false }], row);
          await assertEnded(run.session);
          assert.deepEqual(
            run.log.filter((entry) => entry.level !== 'info'),
            [
              {
                level: 'error',
                message: 'claude process could not be started',
                fields: { reason: `spawn ${struck} ENOTDIR` },
              },
              { level: 'error', message: 'claude session failed', fields: { message: sentence, stderr: '' } },
            ],
            row,
          );
        }

        // The system refuses the start at once, where a file stands in the place of the directory
        // the process is started in, and an SDK that catches what the start threw fails its
        // messages with words of its own: the owner reads the sentence all the same.
        const kept = await open({ standIn: true, startsIn: aFile, cwd: aFile, env });
        await kept.ended;
        assert.deepEqual(kept.events, [{ type: 'fatal', message: NO_WORKING_DIRECTORY, resumable: false }]);
        const [refused, ended] = kept.log.filter((entry) => entry.level !== 'info');
        assert.equal(refused?.message, 'claude process could not be started');
        assert.match(String(refused?.fields?.reason), /^spawn ENOTDIR$/);
        assert.match(String(refused?.fields?.said), /^Failed to spawn Claude Code process: /);
        assert.deepEqual(ended?.fields, { message: NO_WORKING_DIRECTORY, stderr: '' });
        await assertEnded(kept.session);

        // The system tells a moment later that the program is not there, and the messages of the
        // process fail with what the SDK makes of that.
        for (const resume of [undefined, 'agent-session-0001']) {
          const row = `the start fails a moment later, ${resume === undefined ? 'opened afresh' : 'opened to continue'}`;
          const run = await open({
            standIn: true,
            command: missing,
            cwd: dirs.project,
            env,
            ...(resume === undefined ? {} : { resume }),
          });
          await settled();
          run.claude.die(new ReferenceError(`Claude Code native binary not found at ${missing}.`));
          await run.ended;
          assert.deepEqual(
            run.events,
            [{ type: 'fatal', message: NOT_STARTED, resumable: resume !== undefined }],
            row,
          );
          const [noted, failed] = run.log.filter((entry) => entry.level !== 'info');
          assert.equal(noted?.message, 'claude process could not be started', row);
          assert.equal(noted?.fields?.reason, `spawn ${struck} ENOENT`, row);
          assert.equal(noted?.fields?.said, `Claude Code native binary not found at ${struck}.`, row);
          assert.deepEqual(failed?.fields, { message: NOT_STARTED, stderr: '' }, row);
          await assertEnded(run.session);
          // Neither what the owner reads nor the log holds the secret, and the owner reads no path.
          assert.equal(JSON.stringify([run.events, run.log]).includes(secret), false, row);
          assert.equal(JSON.stringify(run.events).includes(dirs.root), false, row);
        }

        // The messages of a process that never started can also just end. The owner reads the
        // same sentence, and the log holds what the system said.
        const silent = await open({ standIn: true, command: missing, cwd: dirs.project, env });
        await settled();
        silent.claude.end();
        await silent.ended;
        assert.deepEqual(silent.events, [{ type: 'fatal', message: NOT_STARTED, resumable: false }]);
        assert.deepEqual(
          silent.log.filter((entry) => entry.level !== 'info'),
          [
            {
              level: 'error',
              message: 'claude process could not be started',
              fields: { reason: `spawn ${struck} ENOENT` },
            },
            {
              level: 'error',
              message: 'claude session failed',
              fields: { message: NOT_STARTED, stderr: '' },
            },
          ],
        );
        await assertEnded(silent.session);

        // A process that did start and then failed is another matter: what it failed with is
        // passed on, also where the system reports an error of the running process before that.
        for (const reports of [false, true]) {
          const row = reports ? 'a running process the system reports an error of' : 'a running process';
          const died = await open({ standIn: true, cwd: dirs.project });
          await deliver(died, 'Hello.', 'm1');
          died.claude.say(init({ cwd: dirs.project }));
          await settled();
          if (reports) {
            (died.claude.standIn() as unknown as NodeJS.EventEmitter).emit('error', new Error('kill EPERM'));
          }
          died.claude.die(new Error('Claude Code process exited with code 1'));
          await died.ended;
          assert.deepEqual(
            died.events.at(-1),
            {
              type: 'fatal',
              message: 'The Claude process failed: Claude Code process exited with code 1',
              resumable: true,
            },
            row,
          );
        }
      } finally {
        removeTestDirs(dirs);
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

  /**
   * The directories of a session whose process a test plays, with a project that is a
   * repository as far as the driver looks at one, and holds a file of its own.
   */
  function scriptedProject(): TestDirs {
    const dirs = makeTestDirs('bridge-scripted-');
    mkdirSync(join(dirs.project, '.git'));
    writeFileSync(join(dirs.project, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(dirs.project, 'notes.txt'), 'kept\n');
    return dirs;
  }

  /** Every entry below a directory, by its path in it. */
  const everythingIn = (directory: string): string[] =>
    readdirSync(directory, { recursive: true, encoding: 'utf8' }).sort();

  /** What `makeSandboxLeftovers` makes in a repository that holds none of it, as `sandboxLeftoversIn` names it. */
  const MADE_BY_THE_SANDBOX: readonly string[] = [
    '.claude/',
    '.claude/.cc-writes/',
    '.git/NOTES_MERGE_WORKTREE/',
    '.git/branches/',
    '.git/config.worktree (0)',
    '.git/glab-cli/',
    '.git/remotes/',
    '.git/worktrees/',
  ];

  it(
    'on Linux removes what the sandbox of its process left in the working directory by the time its events have ended, however the process ended, and leaves what stood there before the process',
    FIXTURE,
    async () => {
      type Run = Awaited<ReturnType<typeof open>>;
      // [how the session ends, what it is opened with for that, what ends it]
      const endings: [string, Scripted, (run: Run) => unknown][] = [
        ['close()', {}, (run) => run.session.close()],
        [
          'the death of the process',
          {},
          (run) => run.claude.die(new Error('Claude Code process terminated by signal SIGKILL')),
        ],
        ['messages of the process that end', {}, (run) => run.claude.end()],
        [
          'a process that says it stands elsewhere, and is killed for it',
          {},
          (run) => run.claude.prompt('/work/elsewhere'),
        ],
        [
          'a close that has to kill the process',
          { standIn: true, lingers: true, exitGraceMs: 20, readProcessTable: async () => processTable() },
          (run) => run.session.close(),
        ],
      ];
      for (const [name, scripted, end] of endings) {
        const dirs = scriptedProject();
        // One entry of the sandbox's list stood there before: an older git makes this one itself.
        mkdirSync(join(dirs.project, '.git', 'branches'));
        const before = everythingIn(dirs.project);
        // At the moment it is started, the process makes what the sandbox makes on Linux. Only
        // a note that was taken before that moment tells it from what the project held.
        const run = await open({
          ...scripted,
          platform: 'linux',
          cwd: dirs.project,
          atStart: () => makeSandboxLeftovers(dirs.project),
        });
        try {
          assert.deepEqual(sandboxLeftoversIn(dirs.project), MADE_BY_THE_SANDBOX, name);

          await end(run);
          await run.ended;

          assert.deepEqual(sandboxLeftoversIn(dirs.project), ['.git/branches/'], name);
          assert.deepEqual(everythingIn(dirs.project), before, name);
          assert.deepEqual(
            run.log.filter((entry) => entry.level === 'warn' && entry.message.includes('sandbox')),
            [],
            name,
          );
        } finally {
          // Whatever became of the session: the process and its messages end with the test.
          run.claude.standIn()?.kill('SIGKILL');
          run.claude.die(new Error('the test is over'));
          removeTestDirs(dirs);
        }
      }
    },
  );

  it(
    'on Linux removes what the sandbox left only when the process is gone: what a process makes again and again for as long as it lives is not there afterwards',
    FIXTURE,
    async () => {
      const dirs = scriptedProject();
      // A process that makes an entry of the sandbox's list over and over until it is killed,
      // and ignores a close: an entry that was removed while it still ran would be back.
      const run = await open({
        platform: 'linux',
        cwd: dirs.project,
        standIn: true,
        command: '/bin/sh',
        args: ['-c', 'while :; do mkdir -p .claude/.cc-writes; done'],
        startsIn: dirs.project,
        lingers: true,
        exitGraceMs: 20,
        readProcessTable: async () => processTable(),
      });
      try {
        await eventually(
          () => existsSync(join(dirs.project, '.claude', '.cc-writes')),
          'the process to make the entry',
        );

        await run.session.close();
        await run.ended;

        assert.deepEqual(sandboxLeftoversIn(dirs.project), []);
        // Nothing makes it any more: it is still gone a moment later.
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.deepEqual(sandboxLeftoversIn(dirs.project), []);
      } finally {
        // Whatever became of the session: the process and its messages end with the test.
        run.claude.standIn()?.kill('SIGKILL');
        run.claude.die(new Error('the test is over'));
        removeTestDirs(dirs);
      }
    },
  );

  it(
    'on Linux, where several sessions of one driver run in one working directory, removes nothing before the last of them has ended, and goes by what was missing when the first of them started',
    FIXTURE,
    async () => {
      const dirs = scriptedProject();
      try {
        const before = everythingIn(dirs.project);
        const played = [scriptedClaude(), scriptedClaude(), scriptedClaude()];
        let started = 0;
        const startQuery: ClaudeRuntime['startQuery'] = (params) => {
          const claude = played[started];
          started += 1;
          assert.ok(claude !== undefined, 'a process for every session');
          // Each process makes what the sandbox makes, as far as it is not there yet.
          makeSandboxLeftovers(dirs.project);
          return claude.startQuery(params);
        };
        const { driver, log } = scriptedDriver({ ...scriptedClaude(), startQuery }, { platform: 'linux' });
        const host = { decide: async (): Promise<PermissionDecision> => ({ allow: true }) };
        /** Open a session of the driver in the project. Resolves with it, and with the end of its events. */
        const openHere = async (sessionId: string): Promise<[AgentSession, Promise<void>]> => {
          const session = await driver.open(
            { ...SPEC, sessionId, fence: { ...SPEC.fence, cwd: dirs.project } },
            host,
          );
          opened.push(session);
          const events: AgentEvent[] = [];
          const ended = (async () => {
            for await (const event of session.events) events.push(event);
          })();
          return [session, ended];
        };

        const [first, firstEnded] = await openHere('session-0001');
        // The second one starts where the sandbox of the first has made its entries.
        const [second, secondEnded] = await openHere('session-0002');
        assert.deepEqual(sandboxLeftoversIn(dirs.project), MADE_BY_THE_SANDBOX);

        await first.close();
        await firstEnded;
        assert.deepEqual(
          sandboxLeftoversIn(dirs.project),
          MADE_BY_THE_SANDBOX,
          'nothing goes while a session runs there',
        );

        await second.close();
        await secondEnded;
        assert.deepEqual(
          everythingIn(dirs.project),
          before,
          'what was missing before the first is gone after the last',
        );

        // A session that starts when none runs there any more notes anew: what somebody has
        // made in the meantime is the project's own.
        mkdirSync(join(dirs.project, '.claude'));
        const [third, thirdEnded] = await openHere('session-0003');
        assert.deepEqual(sandboxLeftoversIn(dirs.project), MADE_BY_THE_SANDBOX);
        await third.close();
        await thirdEnded;
        assert.deepEqual(sandboxLeftoversIn(dirs.project), ['.claude/']);
        assert.deepEqual(
          log.filter((entry) => entry.level !== 'info'),
          [],
        );
      } finally {
        removeTestDirs(dirs);
      }
    },
  );

  it(
    'on Linux counts no session in a working directory whose process was never started: neither one whose spec was refused nor one whose start failed keeps the next one from clearing up',
    FIXTURE,
    async () => {
      const dirs = scriptedProject();
      try {
        const before = everythingIn(dirs.project);
        const claude = scriptedClaude();
        let starts = 0;
        const startQuery: ClaudeRuntime['startQuery'] = (params) => {
          starts += 1;
          if (starts === 1) throw new Error('spawn ENOENT');
          makeSandboxLeftovers(dirs.project);
          return claude.startQuery(params);
        };
        const { driver, log } = scriptedDriver({ ...claude, startQuery }, { platform: 'linux' });
        const host = { decide: async (): Promise<PermissionDecision> => ({ allow: true }) };
        const spec: SessionSpec = { ...SPEC, fence: { ...SPEC.fence, cwd: dirs.project } };
        /** The events of a session, once they have ended. */
        const eventsOf = async (session: AgentSession): Promise<AgentEvent[]> => {
          const events: AgentEvent[] = [];
          for await (const event of session.events) events.push(event);
          return events;
        };

        // A spec that cannot be run is refused before a process is started for it.
        await assert.rejects(driver.open({ ...spec, effort: 'ludicrous' }, host), /unsupported effort/);
        assert.equal(starts, 0);
        // A process that cannot be started ends its session, and nothing was made for it.
        const unstarted = await driver.open(spec, host);
        opened.push(unstarted);
        assert.deepEqual(await eventsOf(unstarted), [
          { type: 'fatal', message: NOT_STARTED, resumable: false },
        ]);
        assert.deepEqual(everythingIn(dirs.project), before);

        // The session that follows is the only one there: what its sandbox made goes with it.
        const session = await driver.open({ ...spec, sessionId: 'session-0002' }, host);
        opened.push(session);
        assert.deepEqual(sandboxLeftoversIn(dirs.project), MADE_BY_THE_SANDBOX);
        const ended = eventsOf(session);
        await session.close();
        assert.deepEqual(await ended, []);
        assert.deepEqual(everythingIn(dirs.project), before);
        assert.deepEqual(
          log.filter((entry) => entry.level === 'warn'),
          [],
        );
      } finally {
        removeTestDirs(dirs);
      }
    },
  );

  it(
    'on Linux removes nothing from a working directory that is no longer in its place when the process has ended',
    FIXTURE,
    async () => {
      // The judgement the driver is handed says so. It is asked once, about the fence of the session.
      const told = scriptedProject();
      try {
        let kept = true;
        const fences: Fence[] = [];
        const run = await open({
          platform: 'linux',
          cwd: told.project,
          atStart: () => makeSandboxLeftovers(told.project),
          inPlace: (fence) => {
            fences.push(fence);
            return kept;
          },
        });
        kept = false;
        await run.session.close();
        await run.ended;
        assert.deepEqual(sandboxLeftoversIn(told.project), MADE_BY_THE_SANDBOX);
        assert.deepEqual(fences, [{ ...SPEC.fence, cwd: told.project }]);
      } finally {
        removeTestDirs(told);
      }

      // The driver judges by itself, over the file system of this machine.
      for (const displaced of [true, false]) {
        const row = displaced ? 'a link stands where the directory was' : 'the directory is where it was';
        const dirs = scriptedProject();
        try {
          const run = await open({
            platform: 'linux',
            cwd: dirs.project,
            inPlace: 'on disk',
            atStart: () => makeSandboxLeftovers(dirs.project),
          });
          const moved = join(dirs.root, 'project-moved');
          // Where the link leads, a repository holds entries like the ones of the sandbox.
          mkdirSync(join(dirs.outside, '.git'));
          makeSandboxLeftovers(dirs.outside);
          if (displaced) {
            renameSync(dirs.project, moved);
            symlinkSync(dirs.outside, dirs.project);
          }

          await run.session.close();
          await run.ended;

          assert.deepEqual(
            sandboxLeftoversIn(displaced ? moved : dirs.project),
            displaced ? MADE_BY_THE_SANDBOX : [],
            `${row}: what the sandbox made`,
          );
          assert.deepEqual(sandboxLeftoversIn(dirs.outside), MADE_BY_THE_SANDBOX, `${row}: outside`);
        } finally {
          removeTestDirs(dirs);
        }
      }
    },
  );

  it(
    'on macOS, and on every system but Linux, leaves the working directory as the process left it, and asks nobody whether it is in its place',
    FIXTURE,
    async () => {
      for (const platform of ['darwin', 'freebsd'] as const) {
        const dirs = scriptedProject();
        try {
          let asked = 0;
          const run = await open({
            platform,
            cwd: dirs.project,
            atStart: () => makeSandboxLeftovers(dirs.project),
            inPlace: () => {
              asked += 1;
              return true;
            },
          });
          await run.session.close();
          await run.ended;

          assert.deepEqual(sandboxLeftoversIn(dirs.project), MADE_BY_THE_SANDBOX, platform);
          assert.equal(asked, 0, platform);
        } finally {
          removeTestDirs(dirs);
        }
      }
    },
  );

  it('on Linux ends the events of a session also where it cannot remove what the sandbox left, and says so in one line of the log that names no path', {
    ...FIXTURE,
    skip: process.getuid?.() === 0 ? 'the superuser removes whatever the modes say' : false,
  }, async () => {
    const dirs = scriptedProject();
    try {
      const run = await open({
        platform: 'linux',
        cwd: dirs.project,
        atStart: () => makeSandboxLeftovers(dirs.project),
      });
      // Nothing can be removed from the git directory.
      chmodSync(join(dirs.project, '.git'), 0o500);

      await run.session.close();
      await run.ended;

      assert.deepEqual(
        sandboxLeftoversIn(dirs.project),
        MADE_BY_THE_SANDBOX.filter((entry) => entry.startsWith('.git/')),
      );
      assert.deepEqual(
        run.log.filter((entry) => entry.level !== 'info'),
        [
          {
            level: 'warn',
            message: 'claude driver could not remove what the sandbox left in a working directory',
            fields: { entries: 6, errors: ['EACCES'] },
          },
        ],
      );
      assert.equal(JSON.stringify(run.log).includes(dirs.root), false);
      await assertEnded(run.session);
    } finally {
      // Opened again, so that the directories can be removed.
      chmodSync(join(dirs.project, '.git'), 0o700);
      removeTestDirs(dirs);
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
    'refuses a call that names network hosts for its command at both gates, without asking the bridge',
    FIXTURE,
    async () => {
      let asked = 0;
      const run = await open({
        decide: () => {
          asked += 1;
          return { allow: true };
        },
      });
      // Measured: with the sandbox on the process hands such a call to both gates, with a list of
      // hosts or an empty one. Whatever the field holds, the call does not run, whoever approves it.
      const lists: unknown[] = [['registry.example.com'], ['*.example.com', '192.0.2.1:443'], [], null, ''];
      for (const hosts of lists) {
        const input = { command: 'npm install', allowed_domains: hosts };
        const row = JSON.stringify(input);

        const hooked = (await run.claude.hook('Bash', input, BASE.cwd)) as {
          hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
        };
        const answer = await run.claude.ask('Bash', input);

        assert.equal(hooked.hookSpecificOutput?.permissionDecision, 'deny', row);
        assert.match(
          hooked.hookSpecificOutput?.permissionDecisionReason ?? '',
          /without allowed_domains/,
          row,
        );
        assert.ok(answer?.behavior === 'deny' && /without allowed_domains/.test(answer.message), row);
      }
      assert.equal(asked, 0);
      // Each gate says in the log that it refused such a call, and nothing of the call itself.
      const refused = {
        level: 'warn',
        message:
          'claude process handed over a command that names network hosts of its own; the driver refused it',
        fields: { tool: 'Bash' },
      };
      assert.deepEqual(
        run.log,
        lists.flatMap(() => [refused, refused]),
      );
      // The same command without the field is put to the bridge.
      assert.deepEqual(await run.claude.hook('Bash', { command: 'npm install' }, BASE.cwd), {});
      assert.equal((await run.claude.ask('Bash', { command: 'npm install' }))?.behavior, 'allow');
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

  it('classifies a call that names network hosts for its command as other, whatever the field holds, escalation kept', () => {
    // Measured: with the sandbox on the CLI asks about such a call with its list of hosts, or
    // with an empty one, and refuses any other value itself. Both gates refuse a call that
    // carries the field, so none is described: one that is, is no command to wave through.
    const lists: unknown[] = [
      ['registry.example.com'],
      ['*.example.com', '192.0.2.1:443'],
      [],
      'registry.example.com',
      '',
      null,
      false,
      0,
      {},
    ];
    for (const hosts of lists) {
      for (const leavesSandbox of [false, true]) {
        const input = {
          command: 'npm install',
          allowed_domains: hosts,
          ...(leavesSandbox ? { dangerouslyDisableSandbox: true } : {}),
        };
        const request = describeCall('Bash', input);
        const row = JSON.stringify(input);
        assert.equal(request.kind, 'other', row);
        assert.equal('command' in request, false, row);
        // The owner is shown the whole call, hosts and all, and a call that asks to leave the
        // sandbox stays one.
        assert.equal(request.detail, `Bash ${JSON.stringify(input, null, 2)}`, row);
        assert.equal(request.escalation, leavesSandbox, row);
      }
    }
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

  it('classifies a call that carries a field the driver does not read as other, and shows the whole call', () => {
    // Measured: the CLI refuses a field that its Bash tool does not declare before anybody is
    // asked. Should a later CLI declare one more, nobody has decided yet what that field does
    // to how the command runs: a call that carries it is no command to wave through.
    const read = ['command', 'timeout', 'description', 'run_in_background', 'dangerouslyDisableSandbox'];
    // Names that say what a field might do, names close to the ones the driver reads and names
    // that every object answers to.
    const chosen = [
      ...['env', 'cwd', 'shell', 'stdin', 'input', 'sandbox', 'network', 'user', 'isolation', 'restart'],
      ...['allowedDomains', 'denied_domains', 'allowed_hosts', 'allowed_paths', 'allow_network'],
      ...['Command', 'COMMAND', 'command ', ' command', 'commands', 'timeoutMs', 'time_out', 'Timeout'],
      ...['runInBackground', 'run_in_foreground', 'disableSandbox', 'dangerously_disable_sandbox'],
      ...['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty', 'toJSON'],
      ...['', ' ', '0', '-1', 'length'],
    ];
    // Names made up from a fixed seed: the same ones in every run.
    let seed = 20_261_206;
    const next = (): number => {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
      return seed >>> 8;
    };
    const letters = [...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-. $\u00e9\ud55c'];
    const madeUp = Array.from({ length: 400 }, () =>
      Array.from({ length: 1 + (next() % 24) }, () => letters[next() % letters.length]).join(''),
    );
    const fields = [...new Set([...chosen, ...madeUp])].filter(
      (field) => !read.includes(field) && field !== 'allowed_domains',
    );
    assert.ok(fields.length > 400, `${fields.length} names`);
    const values: unknown[] = [true, false, null, 0, 1, '', 'x', [], ['x'], {}];

    for (const [index, field] of fields.entries()) {
      for (const leavesSandbox of [false, true]) {
        // Everything else about the call is what a command may carry.
        const input = {
          command: 'make',
          description: 'build',
          timeout: 5_000,
          run_in_background: false,
          ...(leavesSandbox ? { dangerouslyDisableSandbox: true } : {}),
          [field]: values[index % values.length],
        };
        const request = describeCall('Bash', input);
        const row = JSON.stringify(input);
        assert.equal(request.kind, 'other', row);
        assert.equal('command' in request, false, row);
        // The owner is shown the whole call, the field with what it holds, and a call that asks
        // to leave the sandbox stays one.
        assert.equal(request.detail, `Bash ${JSON.stringify(input, null, 2)}`, row);
        assert.ok(request.detail.includes(JSON.stringify(field)), row);
        assert.equal(request.escalation, leavesSandbox, row);
      }
    }
    // Without such a field the same call is a command.
    const known = { command: 'make', description: 'build', timeout: 5_000, run_in_background: false };
    assert.equal(describeCall('Bash', known).kind, 'command');
    assert.equal(describeCall('Bash', { ...known, dangerouslyDisableSandbox: true }).kind, 'command');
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

describe('The directories of a real-binary test', () => {
  const bench = new Bench();
  afterEach(() => bench.teardown());

  it('names the directory the CLI keeps for a working directory the way the CLI was measured to name it', () => {
    // Measured with Claude Code 2.1.336.
    // [the working directory, the name of the directory the CLI kept for it below its scratch root]
    const table: [string, string][] = [
      ['/private/tmp/bridge-probe-aeYOlL/project', '-private-tmp-bridge-probe-aeYOlL-project'],
      // Whatever is neither an ASCII letter nor a digit becomes a dash.
      [
        '/private/tmp/bridge.probe_v1 two~+,=@#-sw50f7/project',
        '-private-tmp-bridge-probe-v1-two-------sw50f7-project',
      ],
      // A character outside the basic plane becomes two dashes, one for each half of it.
      [
        '/private/tmp/bridge-probe-\ud55c\uae00-\u00e9-\u{1f600}-dQx32I/project',
        '-private-tmp-bridge-probe---------dQx32I-project',
      ],
      // A name of 200 characters is kept whole.
      [
        `/private/tmp/bridge-probe-Tfo2kh/project/${'c'.repeat(159)}`,
        `-private-tmp-bridge-probe-Tfo2kh-project-${'c'.repeat(159)}`,
      ],
      // A longer one is cut there, and a hash of the whole path follows.
      [
        `/private/tmp/bridge-probe-4Z9YRf/project/${'c'.repeat(160)}`,
        `-private-tmp-bridge-probe-4Z9YRf-project-${'c'.repeat(159)}-4igwfx`,
      ],
      [
        `/private/tmp/bridge-probe-CGnarC/project/${'a'.repeat(100)}/${'b'.repeat(100)}`,
        `-private-tmp-bridge-probe-CGnarC-project-${'a'.repeat(100)}-${'b'.repeat(58)}-trc9vk`,
      ],
      // The hash of this path is below zero: it is written without its sign.
      [
        `/private/tmp/bridge-probe-sign/project/${'e'.repeat(170)}`,
        `-private-tmp-bridge-probe-sign-project-${'e'.repeat(161)}-i83dmu`,
      ],
    ];
    for (const [directory, name] of table) assert.equal(claudeScratchName(directory), name, directory);
  });

  it('removes the directory the CLI kept for the working directory of a test, and nothing beside it', () => {
    // A place of this test's own stands for the scratch root of the CLI, which every Claude
    // session of the user shares.
    const place = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-scratch-')));
    const keep = (name: string): string => {
      const directory = join(place, name);
      mkdirSync(join(directory, 'session-0001', 'tasks'), { recursive: true });
      return directory;
    };
    const roots: string[] = [];
    const layout = (): TestDirs => {
      const dirs = makeTestDirs();
      roots.push(dirs.root);
      return dirs;
    };
    try {
      const plain = layout();
      const own = keep(claudeScratchName(plain.project));
      // What other sessions keep there: under a name that begins like the one of the test, under
      // the name of the directory this process stands in, and under names of their own.
      const others = [
        keep(`${claudeScratchName(plain.project)}-sub`),
        keep(claudeScratchName(process.cwd())),
        keep('-work-another-project'),
        keep('project'),
      ];
      const stillThere = (): boolean[] => others.map((other) => existsSync(other));

      removeTestDirs(plain, place);
      assert.deepEqual([existsSync(plain.root), existsSync(own)], [false, false]);
      assert.deepEqual(stillThere(), [true, true, true, true]);

      // The CLI names its directory after the real path of the working directory (measured): one
      // that was given through a link is looked up before anything is removed.
      const linked = layout();
      symlinkSync(linked.project, join(linked.root, 'project-link'));
      const real = keep(claudeScratchName(linked.project));
      removeTestDirs({ ...linked, project: join(linked.root, 'project-link') }, place);
      assert.deepEqual([existsSync(linked.root), existsSync(real)], [false, false]);
      assert.deepEqual(stillThere(), [true, true, true, true]);

      // A path that is not absolute names no directory there, and never the place itself.
      for (const project of ['', '.', 'project']) {
        const loose = layout();
        removeTestDirs({ ...loose, project }, place);
        assert.equal(existsSync(loose.root), false, project);
        assert.deepEqual(stillThere(), [true, true, true, true], project);
      }
    } finally {
      for (const root of [place, ...roots]) rmSync(root, { recursive: true, force: true });
    }
  });

  /** Set the time a file or a directory was last written to `agoMs` before `now`. */
  const lastWritten = (path: string, now: number, agoMs: number): void => {
    const when = new Date(now - agoMs);
    utimesSync(path, when, when);
  };

  /**
   * A probe directory as a process of the CLI leaves it: `fswatch-probe-` and `digits`, holding
   * the file `probe`, which was last written `agoMs` before `now`.
   */
  const probeDirectory = (place: string, digits: string, now: number, agoMs: number): string => {
    const directory = join(place, `fswatch-probe-${digits}`);
    mkdirSync(directory);
    writeFileSync(join(directory, 'probe'), '1');
    lastWritten(join(directory, 'probe'), now, agoMs);
    return directory;
  };

  it('removes the probe directories that were left alone for a minute from the scratch directory of the CLI, and nothing else', () => {
    // A place of this test's own stands for the scratch root of the CLI, which every Claude
    // session of the user shares.
    const place = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-scratch-')));
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-elsewhere-')));
    try {
      // A whole second, so that a time a whole minute before it is stored as exactly that.
      const now = Math.floor(Date.now() / 1_000) * 1_000;
      const [minute, day] = [PROBE_ABANDONED_MS, 24 * 60 * 60_000];
      assert.equal(minute, 60_000);
      const probe = (digits: string, agoMs: number): string => probeDirectory(place, digits, now, agoMs);
      /** A probe directory that holds nothing, last changed `agoMs` ago. */
      const hollow = (digits: string, agoMs: number): string => {
        const directory = join(place, `fswatch-probe-${digits}`);
        mkdirSync(directory);
        lastWritten(directory, now, agoMs);
        return directory;
      };
      /** A probe directory whose file is a day old, with `more` made in it. */
      const probeWith = (digits: string, more: (directory: string) => void): string => {
        const directory = probe(digits, day);
        more(directory);
        lastWritten(directory, now, day);
        return directory;
      };

      // Abandoned: the file was not written for a minute or longer. A process that ended before
      // it had made the file leaves a directory that holds nothing.
      const abandoned = [
        probe('000000000001', day),
        probe('000000000002', minute + 1_000),
        probe('000000000003', minute),
        hollow('000000000004', day),
        hollow('000000000005', minute),
      ];
      // Young: a process may be writing the file every 100 ms. The age of the file counts, not
      // that of the directory, which no rewrite of the file changes.
      const inAnOldDirectory = probe('00000000000a', 0);
      lastWritten(inAnOldDirectory, now, day);
      const young = [
        inAnOldDirectory,
        probe('00000000000b', minute - 1),
        probe('00000000000c', 1_000),
        // Written at a time that this clock has not reached yet.
        probe('00000000000d', -5 * minute),
        hollow('00000000000e', minute - 1),
      ];
      // No probe directory, whatever the name and the age.
      mkdirSync(join(elsewhere, 'target'));
      writeFileSync(join(elsewhere, 'target', 'probe'), '1');
      writeFileSync(join(elsewhere, 'file'), '1');
      for (const path of ['target/probe', 'target', 'file']) lastWritten(join(elsewhere, path), now, day);
      const linkedDirectory = join(place, 'fswatch-probe-0000000000f4');
      symlinkSync(join(elsewhere, 'target'), linkedDirectory);
      const plainFile = join(place, 'fswatch-probe-0000000000f5');
      writeFileSync(plainFile, '1');
      lastWritten(plainFile, now, day);
      const other = [
        probeWith('0000000000f0', (directory) => writeFileSync(join(directory, 'notes.txt'), 'x')),
        probeWith('0000000000f1', (directory) =>
          renameSync(join(directory, 'probe'), join(directory, 'prob')),
        ),
        probeWith('0000000000f2', (directory) => {
          rmSync(join(directory, 'probe'));
          mkdirSync(join(directory, 'probe'));
          lastWritten(join(directory, 'probe'), now, day);
        }),
        probeWith('0000000000f3', (directory) => {
          rmSync(join(directory, 'probe'));
          symlinkSync(join(elsewhere, 'file'), join(directory, 'probe'));
          lutimesSync(join(directory, 'probe'), new Date(now - day), new Date(now - day));
        }),
        linkedDirectory,
        plainFile,
        // Names that are not `fswatch-probe-` and twelve hexadecimal digits.
        probe('00000000001', day),
        probe('0000000000012', day),
        probe('ABCDEF012345', day),
        probe('00000000000g', day),
        probe('000000000001.bak', day),
        // What another session keeps for its working directory.
        join(place, '-work-another-project'),
      ];
      mkdirSync(join(place, '-work-another-project', 'session-0001'), { recursive: true });
      lastWritten(join(place, '-work-another-project'), now, day);

      // Counted from a time that is no number, nothing has an age: nothing goes, however old.
      assert.deepEqual(removeAbandonedProbes(place, Number.NaN), []);

      const removed = removeAbandonedProbes(place, now);

      assert.deepEqual(
        removed.sort(),
        abandoned.map((directory) => basename(directory)),
      );
      // Everything else is still there, under its own name.
      assert.deepEqual(readdirSync(place).sort(), [...young, ...other].map((path) => basename(path)).sort());
      // What the links lead to is where it was, and what the kept directories hold is still in them.
      assert.deepEqual(readdirSync(elsewhere).sort(), ['file', 'target']);
      assert.deepEqual(readdirSync(join(elsewhere, 'target')), ['probe']);
      assert.deepEqual(readdirSync(young[1] ?? ''), ['probe']);
      assert.deepEqual(readdirSync(other[0] ?? '').sort(), ['notes.txt', 'probe']);

      // A minute later the young ones have been left alone for long enough, all but the one
      // that was written after this clock's time, and still nothing else goes.
      assert.equal(removeAbandonedProbes(place, now + minute).length, 4);
      assert.deepEqual(
        readdirSync(place).sort(),
        [young[3] ?? '', ...other].map((path) => basename(path)).sort(),
      );
      // Where no scratch root can be read there is nothing to remove, and nothing is thrown.
      assert.deepEqual(removeAbandonedProbes(join(place, 'missing'), now), []);
      assert.deepEqual(removeAbandonedProbes(plainFile, now), []);
    } finally {
      for (const root of [place, elsewhere]) rmSync(root, { recursive: true, force: true });
    }
  });

  it('leaves a probe directory that it cannot read or cannot empty where it is, throws nothing and removes the others', {
    skip: process.getuid?.() === 0 ? 'the superuser reads and removes whatever the modes say' : false,
  }, () => {
    const place = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-scratch-')));
    try {
      const now = Date.now();
      const day = 24 * 60 * 60_000;
      // All three were left alone for a day. The first cannot be listed, and nothing can be
      // removed from the second.
      const closed = probeDirectory(place, '000000000001', now, day);
      const fixed = probeDirectory(place, '000000000002', now, day);
      const abandoned = probeDirectory(place, '000000000003', now, day);
      chmodSync(closed, 0o000);
      chmodSync(fixed, 0o500);

      assert.deepEqual(removeAbandonedProbes(place, now), [basename(abandoned)]);

      assert.deepEqual(readdirSync(place).sort(), [basename(closed), basename(fixed)]);
      assert.deepEqual(readdirSync(fixed), ['probe']);
    } finally {
      // Opened again, so that the place can be removed.
      for (const entry of readdirSync(place)) chmodSync(join(place, entry), 0o700);
      rmSync(place, { recursive: true, force: true });
    }
  });

  it('removes abandoned probe directories from the scratch directory of the CLI when a bench is torn down, and leaves young ones', async () => {
    const place = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-scratch-')));
    try {
      const now = Date.now();
      const abandoned = probeDirectory(place, '000000000001', now, 60 * 60_000);
      const young = probeDirectory(place, '000000000002', now, 0);
      const own = new Bench(place);
      const dirs = own.dirs();
      // What the CLI keeps for the working directory of a test goes with the directories of the test.
      const kept = join(place, claudeScratchName(dirs.project));
      mkdirSync(kept);

      await own.teardown();

      assert.deepEqual(
        [existsSync(abandoned), existsSync(kept), existsSync(dirs.root)],
        [false, false, false],
      );
      assert.deepEqual(readdirSync(place), [basename(young)]);
    } finally {
      rmSync(place, { recursive: true, force: true });
    }
  });

  it('names what the sandbox leaves in a working directory on Linux, entry by entry, and nothing else that stands there', () => {
    const dirs = makeTestDirs();
    try {
      const { project } = dirs;
      const all = [
        '.claude/',
        '.claude/.cc-writes/',
        '.git/NOTES_MERGE_WORKTREE/',
        '.git/branches/',
        '.git/config.worktree (0)',
        '.git/glab-cli/',
        '.git/remotes/',
        '.git/worktrees/',
      ];
      assert.equal(SANDBOX_LEFTOVERS.length, all.length);
      assert.deepEqual(sandboxLeftoversIn(project), []);
      // In a project that is no repository the sandbox makes two of them, in a repository all.
      makeSandboxLeftovers(project);
      assert.deepEqual(sandboxLeftoversIn(project), ['.claude/', '.claude/.cc-writes/']);
      mkdirSync(join(project, '.git'));
      makeSandboxLeftovers(project);
      assert.deepEqual(sandboxLeftoversIn(project), all);

      // Nothing else counts as left by the sandbox, however empty it is: a file of no bytes at
      // the top of a project or in its git directory, an empty directory under another name.
      for (const file of ['package.json', '.env', '.mcp.json', '.git/config.lock', 'config.worktree']) {
        writeFileSync(join(project, file), '');
      }
      for (const directory of ['node_modules', '.codex', '.git/hooks', '.git/objects/info/commit-graphs']) {
        mkdirSync(join(project, directory), { recursive: true });
      }
      assert.deepEqual(sandboxLeftoversIn(project), all);

      // An entry that somebody uses is named with what it is, and is not made again.
      writeFileSync(join(project, '.git', 'config.worktree'), '[core]\n');
      rmSync(join(project, '.git', 'remotes'), { recursive: true });
      symlinkSync(dirs.outside, join(project, '.git', 'remotes'));
      makeSandboxLeftovers(project);
      assert.deepEqual(
        sandboxLeftoversIn(project),
        all.map((entry) => {
          if (entry === '.git/config.worktree (0)') return '.git/config.worktree (7)';
          return entry === '.git/remotes/' ? '.git/remotes@' : entry;
        }),
      );
      assert.deepEqual(readdirSync(dirs.outside), []);
    } finally {
      removeTestDirs(dirs);
    }
  });

  it(
    'leaves nothing under the name of its working directory in the scratch directory of the CLI, whatever that path holds',
    SHELL,
    async () => {
      // The place the CLI keeps a directory per working directory in, outside every directory of
      // a test. Other Claude sessions of the same user keep theirs there too. (What a process
      // leaves there under a name that tells nothing of it is not looked for: see `removeTestDirs`.)
      const scratch = claudeScratchRoot();
      assert.ok(scratch !== undefined, 'these tests run where a process has a user id');
      const entries = (): string[] => (existsSync(scratch) ? readdirSync(scratch) : []);
      // [what the name of the test's root begins with, where below the project the session works]
      const places: [string, string][] = [
        // Characters that are neither ASCII letters nor digits, one of them outside the basic plane.
        ['bridge.agent_v1 +\ud55c\u{1f600}-', ''],
        // A working directory whose name the CLI cuts.
        ['bridge-agent-', join('deep.'.repeat(30), 'er_'.repeat(30))],
      ];
      for (const [prefix, below] of places) {
        const before = new Set(entries());
        const made = makeTestDirs(prefix);
        const dirs = { ...made, project: join(made.project, below) };
        mkdirSync(dirs.project, { recursive: true });
        // What mkdtemp added to the prefix: six letters and digits, which every name the CLI
        // makes of a path below the root keeps.
        const unique = basename(made.root).slice(-6);
        const kept = (): string[] =>
          entries().filter((entry) => entry.includes(unique) && !before.has(entry));
        let run: Started | undefined;
        let during: string[] = [];
        let left: string[] = [];
        let rootLeft = true;
        try {
          const write = call('Bash', { command: 'echo here > here.txt', description: 'write' });
          const fake = await bench.fake(inSequence([write]));
          run = await start(bench, fake, { dirs });
          await run.session.send('Run the command.', 'm1');
          await run.turn();
          await run.session.close();
          fake.assertReceivedModelRequest();
          during = kept();
        } finally {
          // Nothing of the session runs any more when its directories go.
          await run?.session.close();
          try {
            removeTestDirs(dirs);
          } finally {
            left = kept();
            rootLeft = existsSync(made.root);
            // Whatever the helper missed is removed by the name it was found under.
            for (const entry of left) rmSync(join(scratch, entry), { recursive: true, force: true });
            rmSync(made.root, { recursive: true, force: true });
          }
        }
        // The CLI kept one directory for the session, under the name the helper derives.
        assert.deepEqual(during, [claudeScratchName(dirs.project)], prefix);
        assert.deepEqual(left, [], prefix);
        assert.equal(rootLeft, false, prefix);
      }
    },
  );
});
