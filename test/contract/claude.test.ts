import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';

import {
  CLAUDE_TOOLS,
  type ClaudeSpawnInfo,
  classifyError,
  createClaudeDriver,
  createNormalizer,
  createProcessTracker,
  describePermission,
  type ProcessRow,
  toolLabel,
} from '../../src/adapters/claude.ts';
import { buildChildEnv } from '../../src/adapters/env.ts';
import type { AgentEvent } from '../../src/core/types.ts';
import {
  Bench,
  call,
  commandsRun,
  descendantsOf,
  eventually,
  FAKE_USAGE,
  FakeAnthropic,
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
  type TestDirs,
  testBaseEnv,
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
};

type Started = RunningSession & { dirs: TestDirs; spawned: ClaudeSpawnInfo[] };

async function start(bench: Bench, fake: FakeAnthropic, options: StartOptions = {}): Promise<Started> {
  const { dirs = bench.dirs(), sandbox = false, env = {}, interruptGraceMs, ...rest } = options;
  const spawned: ClaudeSpawnInfo[] = [];
  const driver = createClaudeDriver({
    isProtected: () => false,
    logger: recordingLogger(),
    claudeConfigDir: dirs.config,
    sandbox,
    onSpawn: (info) => spawned.push(info),
    ...(interruptGraceMs === undefined ? {} : { interruptGraceMs }),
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

const needsSandbox = skipUnless(sandboxedNoOpRuns(), 'the OS sandbox');

/** Each real-binary test finishes well within this; a stuck one fails instead of hanging. */
const REAL = { timeout: 60_000 } as const;
/** For a test in which the agent really runs a command, which not every machine can do. */
const SHELL = { ...REAL, skip: skipUnless(commandsRun(), 'running a command through the agent') } as const;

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
  });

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
      bench.observeProcesses();
      await run.session.send('MARK-QUEUED a follow-up while the command runs', 'm2');
      await run.session.interrupt();
      const interrupted = await run.turn();

      assert.deepEqual(interrupted.at(-1), { type: 'turn_end', outcome: 'interrupted' });
      const stepEnd = interrupted.find((event) => event.type === 'step' && event.phase === 'end');
      assert.ok(stepEnd?.type === 'step' && stepEnd.ok === false);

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
      assert.deepEqual(interrupted.at(-1), { type: 'turn_end', outcome: 'interrupted' });
      assert.deepEqual(types(next), ['turn_start', 'text', 'usage', 'turn_end']);
      assert.deepEqual(next[1], { type: 'text', text: 'seen: MARK-LONG,MARK-AFTER' });
    },
  );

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
      assert.deepEqual(run.session.processGroups(), []);
      await assert.rejects(run.session.send('Too late.', 'm2'), /closed/);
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
    const run = await start(bench, fake);

    await run.session.send('Run the long command.', 'm1');
    await eventually(() => existsSync(join(run.dirs.project, 'started.txt')), 'the long command to start');
    const command = await eventually(
      () => bench.observeProcesses().find((row) => row.command === 'sleep 30'),
      'the long command to run',
    );
    const groups = await eventually(() => {
      const tracked = run.session.processGroups();
      return tracked.includes(command.pgid) ? tracked : undefined;
    }, 'the group of the command to be tracked');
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
    assert.deepEqual(run.session.processGroups(), []);
    assert.equal(types(run.events).includes('fatal'), false, 'a requested close is not a failure');
    await run.session.close();
    await assert.rejects(run.session.send('Too late.', 'm2'), /closed/);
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
      () => run.session.processGroups().includes(command.pgid),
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
    // The command outlives the killed CLI (measured); the driver cleaned it up from its records.
    assert.deepEqual(run.session.processGroups(), []);
    await assert.rejects(run.session.send('Too late.', 'm2'), /closed/);
  });

  it(
    'tracks a command left running in the background and removes it when the process dies',
    SHELL,
    async () => {
      const background = call('Bash', {
        command: LONG_COMMAND,
        description: 'a long command',
        run_in_background: true,
      });
      const fake = await bench.fake((view) => (view.resultOf(background) ? say('started') : background));
      const run = await start(bench, fake);

      await run.session.send('Start the long command.', 'm1');
      const events = await run.turn();
      // The step and the turn are over; the command runs on.
      const command = await eventually(
        () => bench.observeProcesses().find((row) => row.command === 'sleep 30'),
        'the long command to run',
      );
      await eventually(
        () => run.session.processGroups().includes(command.pgid),
        'the group of the background command to be tracked',
      );
      const pid = run.spawned[0]?.pid;
      assert.ok(pid !== undefined);
      process.kill(pid, 'SIGKILL');
      await run.ended;

      fake.assertReceivedModelRequest();
      assert.deepEqual(events.at(-1), { type: 'turn_end', outcome: 'completed' });
      assert.deepEqual(
        processTable().filter((row) => row.pgid === command.pgid),
        [],
      );
      assert.deepEqual(run.session.processGroups(), []);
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

  it('ends a turn the model API refused as failed, with the class of the error', REAL, async () => {
    const fake = await bench.fake(() => fail(401, 'authentication_error', 'invalid x-api-key'));
    // Without this the CLI retries ten times, for minutes (measured).
    const run = await start(bench, fake, { env: { CLAUDE_CODE_MAX_RETRIES: '0' } });

    await run.session.send('Hello.', 'm1');
    const events = await run.turn();

    fake.assertReceivedModelRequest();
    assert.deepEqual(types(events), ['session', 'turn_start', 'usage', 'turn_end']);
    const end = events.at(-1);
    assert.ok(end?.type === 'turn_end' && end.outcome === 'failed');
    assert.equal(end.error?.class, 'credentials');
    assert.match(end.error?.message ?? '', /Invalid API key/);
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
      { type: 'usage', inputTokens: 10, outputTokens: 5 },
      { type: 'turn_end', outcome: 'completed' },
    ]);
  });

  it('ends a failed turn as interrupted only while the bridge is interrupting', () => {
    const failure = { subtype: 'error_during_execution', is_error: true, errors: ['aborted'] };
    const subject = normalizer();
    subject.accept(init());
    subject.setInterrupting(true);
    assert.deepEqual(subject.accept(result(failure)).at(-1), { type: 'turn_end', outcome: 'interrupted' });
    subject.setInterrupting(false);
    subject.accept(init());
    const end = subject.accept(result(failure)).at(-1);
    assert.ok(end?.type === 'turn_end' && end.outcome === 'failed' && end.error?.class === 'unknown');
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
      { type: 'usage', inputTokens: 10, outputTokens: 5 },
      { type: 'turn_end', outcome: 'completed' },
    ]);
    assert.deepEqual(types(subject.accept(init())), ['turn_start'], 'the session is announced once');
  });

  it('counts cached input as input and reports cost per turn', () => {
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
    assert.deepEqual(first, { type: 'usage', inputTokens: 3210, outputTokens: 5, costUsd: 0.5 });
    assert.deepEqual(second, { type: 'usage', inputTokens: 3210, outputTokens: 5, costUsd: 0.25 });
  });

  it('reports no cost for the first turn after a resume, whose total includes earlier turns', () => {
    const subject = normalizer(true);
    subject.accept(init());
    const first = subject.accept(result({ total_cost_usd: 3 }))[0];
    subject.accept(init());
    const second = subject.accept(result({ total_cost_usd: 3.5 }))[0];
    assert.deepEqual(first, { type: 'usage', inputTokens: 10, outputTokens: 5 });
    assert.deepEqual(second, { type: 'usage', inputTokens: 10, outputTokens: 5, costUsd: 0.5 });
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

  it('classifies errors by the HTTP status first and by their text otherwise', () => {
    const cases: [string, number | undefined, string][] = [
      ['anything', 401, 'credentials'],
      [
        'Failed to authenticate. API Error: 403 The security token included in the request is expired',
        403,
        'credentials',
      ],
      ['Invalid API key · Fix external API key (authentication_failed)', undefined, 'credentials'],
      ['ExpiredTokenException: the token has expired', undefined, 'credentials'],
      ['anything', 429, 'throttled'],
      ['API Error: 529 Overloaded', 529, 'throttled'],
      ['ThrottlingException: Too many requests', undefined, 'throttled'],
      ['API Error: Connection refused (ECONNREFUSED)', undefined, 'network'],
      ['anything', 504, 'network'],
      ['API Error: 500 Internal server error', 500, 'unknown'],
      ['[ede_diagnostic] result_type=user', undefined, 'unknown'],
    ];
    for (const [text, status, expected] of cases) assert.equal(classifyError(text, status), expected, text);
  });
});

/** A process table that tests answer by hand, one reading at a time. */
function scriptedTable() {
  const asked: ((rows: ProcessRow[]) => void)[] = [];
  let announce = (): void => {};
  return {
    read: (): Promise<ProcessRow[]> =>
      new Promise((resolve) => {
        asked.push(resolve);
        announce();
      }),
    /** Answer the oldest reading, waiting until it is asked for, and let the tracker take it in. */
    async answer(rows: ProcessRow[]): Promise<void> {
      if (asked.length === 0) {
        await new Promise<void>((resolve) => {
          announce = resolve;
        });
      }
      asked.shift()?.(rows);
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

describe('Claude driver: process groups', () => {
  // Ids no real process can have, and nothing here is ever signalled: the groups are gone from the
  // table before the tracker is told to kill.
  const claude: ProcessRow = { pid: 1_000_000_001, ppid: process.pid, pgid: 1_000_000_001 };
  const command: ProcessRow = { pid: 1_000_000_002, ppid: claude.pid, pgid: 1_000_000_002 };
  const FIXTURE = { timeout: 5_000 } as const;

  it('reads the table again when a step ends while a reading is still under way', FIXTURE, async () => {
    const table = scriptedTable();
    const tracker = createProcessTracker(recordingLogger(), table.read);
    tracker.setRoot(claude.pid);

    tracker.setBusy(true);
    // The step ends before the first reading has come back: its command runs in the background.
    tracker.setBusy(false);
    await table.answer([claude]);
    await table.answer([claude, command]);

    assert.deepEqual(tracker.groups(), [claude.pgid, command.pgid]);
    const stopped = tracker.killAll();
    await table.answer([]);
    await table.answer([]);
    assert.deepEqual(await stopped, []);
  });

  it(
    'never tracks the group of the bridge itself and forgets a group nothing is left in',
    FIXTURE,
    async () => {
      const table = scriptedTable();
      const tracker = createProcessTracker(recordingLogger(), table.read);
      const bridge: ProcessRow = { pid: process.pid, ppid: 1, pgid: 1_000_000_000 };
      const sharing: ProcessRow = { pid: 1_000_000_003, ppid: claude.pid, pgid: bridge.pgid };
      tracker.setRoot(claude.pid);

      tracker.setBusy(true);
      await table.answer([bridge, claude, command, sharing]);
      assert.deepEqual(tracker.groups(), [claude.pgid, command.pgid]);
      tracker.setBusy(false);
      await table.answer([bridge, claude, sharing]);
      assert.deepEqual(tracker.groups(), [claude.pgid]);

      const stopped = tracker.killAll();
      await table.answer([]);
      await table.answer([]);
      assert.deepEqual(await stopped, []);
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
      describeCall('Bash', { command: 'make', dangerouslyDisableSandbox: 'true' }).escalation,
      false,
    );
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
});
