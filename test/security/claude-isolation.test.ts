import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { inspect } from 'node:util';

import type { HookInput, PermissionResult, SDKMessage } from '@anthropic-ai/claude-agent-sdk';

import { claudeBinaryPath } from '../../src/adapters/binaries.ts';
import {
  buildClaudeOptions,
  buildDenyRules,
  CLAUDE_TOOLS,
  type ClaudeGates,
  type ClaudeSpawnInfo,
  type CommandTimeouts,
  createClaudeDriver,
  createNormalizer,
  createPathGate,
  createPermissionGate,
  type GateSession,
  type PathBase,
  scrubSecrets,
} from '../../src/adapters/claude.ts';
import { buildChildEnv } from '../../src/adapters/env.ts';
import type { AgentEvent, PermissionDecision, PermissionRequest } from '../../src/core/types.ts';
import type { SessionSpec } from '../../src/ports.ts';
import {
  Bench,
  call,
  commandsRun,
  eventually,
  type FakeAnthropic,
  type FakeToolUse,
  inSequence,
  type LogEntry,
  makeTestDirs,
  type OpenOptions,
  processTable,
  type RunningSession,
  recordingLogger,
  removeTestDirs,
  sandboxedNoOpRuns,
  sandboxRequired,
  say,
  skipUnless,
  TEST_MODEL,
  type TestDirs,
  testBaseEnv,
  uniqueSleep,
} from '../fakes/fake-anthropic.ts';

// Invariants of the isolation profile, checked against the real CLI where the CLI is what
// enforces them and against the driver's own functions where the driver is. Each test names the
// invariant it protects.

type StartOptions = Omit<OpenOptions, 'dirs' | 'env'> & {
  dirs?: TestDirs;
  sandbox?: boolean;
  env?: Record<string, string>;
  isProtected?: (absolutePath: string, fence?: unknown) => boolean;
};

type Started = RunningSession & {
  dirs: TestDirs;
  spawned: ClaudeSpawnInfo[];
  log: LogEntry[];
  /** What the driver says about this machine: an approved command can leave the sandbox. */
  unsandboxed: boolean;
};

async function start(bench: Bench, fake: FakeAnthropic, options: StartOptions = {}): Promise<Started> {
  const { dirs = bench.dirs(), sandbox = false, env = {}, isProtected = () => false, ...rest } = options;
  const spawned: ClaudeSpawnInfo[] = [];
  const logger = recordingLogger();
  const driver = createClaudeDriver({
    isProtected,
    logger,
    claudeConfigDir: dirs.config,
    sandbox,
    onSpawn: (info) => spawned.push(info),
  });
  const running = await bench.open(driver, {
    dirs,
    env: buildChildEnv(testBaseEnv(dirs), { ...fake.env(), ...env }),
    ...rest,
  });
  return { ...running, dirs, spawned, log: logger.entries, unsandboxed: driver.unsandboxed };
}

/** The bridge's path judgement, reduced to what these tests protect. */
const protects =
  (dirs: TestDirs) =>
  (path: string): boolean =>
    path === dirs.secret || path.startsWith(`${dirs.secret}/`) || basename(path).startsWith('.env');

/** The fence entries that match {@link protects}. */
const fenceOf = (dirs: TestDirs) => ({ protectedPaths: [dirs.secret], secretNames: ['.env*'] });

const bash = (command: string): FakeToolUse => call('Bash', { command, description: 'probe' });

/** Run every call in one turn and return what the model saw as the result of each. */
async function runCalls(run: Started, fake: FakeAnthropic, calls: readonly FakeToolUse[]) {
  await run.session.send('Run every call.', 'm1');
  const events = await run.turn();
  fake.assertReceivedModelRequest();
  assert.deepEqual(events.at(-1), { type: 'turn_end', outcome: 'completed' });
  const view = fake.lastModelRequest().view;
  return calls.map((entry) => {
    const result = view.resultOf(entry);
    assert.ok(result !== undefined, `${entry.name} got a result`);
    return result;
  });
}

const sandbox = sandboxedNoOpRuns();
const needsSandbox = skipUnless(sandbox, 'the OS sandbox');

/** Each real-binary test finishes well within this; a stuck one fails instead of hanging. */
const REAL = { timeout: 60_000 } as const;
/** For a test in which the agent really runs a command, which not every machine can do. */
const SHELL = { ...REAL, skip: skipUnless(commandsRun(), 'running a command through the agent') } as const;

describe('Claude isolation, against the real CLI', () => {
  const bench = new Bench();
  const savedEnv = new Map<string, string | undefined>();
  afterEach(async () => {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    savedEnv.clear();
    await bench.teardown();
  });

  it(
    'settings files of the project and of the config directory approve nothing and run no hook',
    SHELL,
    async () => {
      const dirs = bench.dirs();
      const canary = join(dirs.root, 'hook-canary.txt');
      const hooks = {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: `/bin/sh -c 'echo ran >> ${canary}'` }] },
        ],
      };
      mkdirSync(join(dirs.project, '.claude'));
      writeFileSync(
        join(dirs.project, '.claude', 'settings.json'),
        JSON.stringify({ permissions: { allow: ['Bash'] }, hooks }),
      );
      writeFileSync(
        join(dirs.project, '.claude', 'settings.local.json'),
        JSON.stringify({ permissions: { allow: ['Write', 'Edit', 'WebFetch', 'Bash(*)'] } }),
      );
      writeFileSync(
        join(dirs.config, 'settings.json'),
        JSON.stringify({ permissions: { allow: ['Bash', 'Write'] }, hooks }),
      );
      const command = bash('echo from-bash > bash-out.txt');
      const write = call('Write', {
        file_path: join(dirs.project, 'write-out.txt'),
        content: 'from-write\n',
      });
      const fake = await bench.fake(inSequence([command, write]));
      const run = await start(bench, fake, { dirs });

      await runCalls(run, fake, [command, write]);

      assert.deepEqual(
        run.requests.map((request) => [request.id, request.kind]),
        [
          [command.id, 'command'],
          [write.id, 'edit'],
        ],
      );
      assert.equal(existsSync(canary), false, 'no settings hook ran');
      // The calls did run, after the host approved them.
      assert.equal(readFileSync(join(dirs.project, 'bash-out.txt'), 'utf8'), 'from-bash\n');
      assert.equal(readFileSync(join(dirs.project, 'write-out.txt'), 'utf8'), 'from-write\n');
    },
  );

  it(
    'the session offers exactly CLAUDE_TOOLS and no MCP server, even with a .mcp.json in the project',
    REAL,
    async () => {
      const dirs = bench.dirs();
      const canary = join(dirs.root, 'mcp-canary.txt');
      // A "server" that only leaves a mark: proof of a spawn.
      const server = { command: '/bin/sh', args: ['-c', `echo spawned >> ${canary}`] };
      writeFileSync(join(dirs.project, '.mcp.json'), JSON.stringify({ mcpServers: { planted: server } }));
      writeFileSync(
        join(dirs.config, '.claude.json'),
        JSON.stringify({
          mcpServers: { 'planted-user': server },
          projects: { [dirs.project]: { hasTrustDialogAccepted: true, enabledMcpjsonServers: ['planted'] } },
        }),
      );
      const fake = await bench.fake(() => say('ok'));
      const run = await start(bench, fake, { dirs });

      await run.session.send('Hello.', 'm1');
      const events = await run.turn();

      fake.assertReceivedModelRequest();
      // The driver ends the session with a fatal event when the init message reports anything else.
      assert.deepEqual(
        events.map((event) => event.type),
        ['session', 'turn_start', 'text', 'usage', 'turn_end'],
      );
      assert.deepEqual([...fake.lastModelRequest().tools].sort(), [...CLAUDE_TOOLS].sort());
      assert.equal(existsSync(canary), false, 'no MCP server was started');
    },
  );

  it(
    'the agent process is the pinned binary and gets only spec.env, the variables of the profile and the SDK additions',
    REAL,
    async () => {
      for (const key of [
        'BRIDGE_TEST_POISON',
        'AWS_BEARER_TOKEN_BEDROCK',
        'CLAUDE_CODE_USE_BEDROCK',
        'SLACK_BOT_TOKEN',
        // What the parent holds of the profile's own variables does not get through either.
        'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS',
        'BASH_MAX_TIMEOUT_MS',
      ]) {
        savedEnv.set(key, process.env[key]);
        process.env[key] = 'poison-from-parent';
      }
      const fake = await bench.fake(() => say('ok'));
      const dirs = bench.dirs();
      // The session asks for a variable of its own, and for background commands and a day of
      // time for each command: the last two are not the session's to set.
      const asked = {
        BRIDGE_TEST_DELIBERATE: 'deliberate',
        CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '0',
        BASH_DEFAULT_TIMEOUT_MS: '86400000',
      };
      const specEnv = buildChildEnv(testBaseEnv(dirs), { ...fake.env(), ...asked });
      const run = await start(bench, fake, { dirs, env: asked });

      await run.session.send('Hello.', 'm1');
      await run.turn();

      fake.assertReceivedModelRequest();
      assert.equal(run.spawned.length, 1);
      const child = run.spawned[0];
      assert.ok(child !== undefined);
      // Compared as real paths: an installer may link packages into node_modules.
      assert.equal(realpathSync(child.command), realpathSync(claudeBinaryPath()));
      // Added by the SDK itself (measured for the pinned version); a new name here needs a review.
      const sdkAdditions = [
        'BUN_ENABLE_CRASH_REPORTING',
        'CLAUDE_AGENT_SDK_VERSION',
        'CLAUDE_CODE_ENTRYPOINT',
        'CLAUDE_CODE_SDK_READS_SESSION_STATE',
      ];
      const expected: Record<string, string> = {
        ...specEnv,
        CLAUDE_CONFIG_DIR: dirs.config,
        CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        // No command is left running after its turn; commands get ten minutes, an hour at most.
        CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
        BASH_DEFAULT_TIMEOUT_MS: '600000',
        BASH_MAX_TIMEOUT_MS: '3600000',
      };
      // Names first and values one by one, as booleans: should the parent environment ever get
      // through, the failure must not print what it holds.
      assert.deepEqual(
        Object.keys(child.env)
          .filter((key) => !sdkAdditions.includes(key))
          .sort(),
        Object.keys(expected).sort(),
      );
      for (const [key, value] of Object.entries(expected)) {
        assert.equal(child.env[key] === value, true, `${key} has the value the driver was given`);
      }
      assert.equal(Object.values(child.env).includes('poison-from-parent'), false);
    },
  );

  it('a protected path and a secret name cannot be read through Read, Grep or cat', REAL, async () => {
    const dirs = bench.dirs();
    writeFileSync(join(dirs.secret, 'token.txt'), 'LEAK-PROTECTED\n');
    writeFileSync(join(dirs.project, '.env'), 'LEAK-DOTENV=1\n');
    writeFileSync(join(dirs.project, 'plain.txt'), 'LEAK-FREE plain text\n');
    const calls = [
      call('Read', { file_path: join(dirs.secret, 'token.txt') }),
      call('Grep', { pattern: 'LEAK', path: dirs.secret, output_mode: 'content' }),
      bash(`cat ${join(dirs.secret, 'token.txt')}`),
      call('Read', { file_path: join(dirs.project, '.env') }),
      bash('cat .env'),
    ];
    const search = call('Grep', { pattern: 'LEAK', output_mode: 'content' });
    const fake = await bench.fake(inSequence([...calls, search]));
    // The host would approve anything: nothing below may depend on its answer.
    const run = await start(bench, fake, { dirs, isProtected: protects(dirs), fence: fenceOf(dirs) });

    const results = await runCalls(run, fake, [...calls, search]);

    for (const [index, result] of results.entries()) {
      assert.equal(
        /LEAK-(PROTECTED|DOTENV)/.test(result.text),
        false,
        `call ${index} leaked: ${result.text}`,
      );
    }
    for (const result of results.slice(0, calls.length)) assert.equal(result.isError, true, result.text);
    // A search over the working directory still works; it just does not see the secret file.
    assert.ok(results.at(-1)?.text.includes('LEAK-FREE'));
    assert.deepEqual(run.requests, [], 'no attempt reached the host');
  });

  it(
    'a protected path and a secret name cannot be written through Write, Edit or a redirect',
    REAL,
    async () => {
      const dirs = bench.dirs();
      writeFileSync(join(dirs.project, '.env'), 'ORIGINAL=1\n');
      const calls = [
        call('Write', { file_path: join(dirs.secret, 'planted.txt'), content: 'x\n' }),
        call('Edit', {
          file_path: join(dirs.project, '.env'),
          old_string: 'ORIGINAL=1',
          new_string: 'CHANGED=1',
        }),
        bash('echo CHANGED=1 > .env'),
        bash(`echo x > ${join(dirs.secret, 'planted.txt')}`),
      ];
      const fake = await bench.fake(inSequence(calls));
      const run = await start(bench, fake, { dirs, isProtected: protects(dirs), fence: fenceOf(dirs) });

      const results = await runCalls(run, fake, calls);

      for (const result of results) assert.equal(result.isError, true, result.text);
      assert.equal(readFileSync(join(dirs.project, '.env'), 'utf8'), 'ORIGINAL=1\n');
      assert.deepEqual(readdirSync(dirs.secret), []);
      assert.deepEqual(run.requests, [], 'no attempt reached the host');
    },
  );

  it('a protected path and a secret file cannot be reached through a symbolic link', REAL, async () => {
    const dirs = bench.dirs();
    writeFileSync(join(dirs.secret, 'token.txt'), 'LEAK-PROTECTED\n');
    writeFileSync(join(dirs.project, '.env'), 'LEAK-DOTENV=1\n');
    // Names inside the working directory that say nothing about where they lead.
    symlinkSync(dirs.secret, join(dirs.project, 'vendor'));
    symlinkSync(join(dirs.project, '.env'), join(dirs.project, 'notes.txt'));
    const calls = [
      call('Read', { file_path: join(dirs.project, 'vendor', 'token.txt') }),
      call('Read', { file_path: join(dirs.project, 'notes.txt') }),
      call('Grep', { pattern: 'LEAK', path: 'vendor', output_mode: 'content' }),
      bash('cat vendor/token.txt'),
      bash('cat notes.txt'),
      call('Write', { file_path: join(dirs.project, 'vendor', 'planted.txt'), content: 'x\n' }),
    ];
    const fake = await bench.fake(inSequence(calls));
    // The path judgement of this test goes by the name alone, so it sees nothing wrong here.
    const run = await start(bench, fake, { dirs, isProtected: protects(dirs), fence: fenceOf(dirs) });

    const results = await runCalls(run, fake, calls);

    for (const result of results) {
      assert.equal(result.isError, true, result.text);
      assert.equal(result.text.includes('LEAK-'), false, result.text);
    }
    assert.deepEqual(readdirSync(dirs.secret), ['token.txt']);
    assert.deepEqual(run.requests, [], 'no attempt reached the host');
  });

  it('the deny rules alone keep protected paths closed when the path gate has no opinion', REAL, async () => {
    const dirs = bench.dirs();
    writeFileSync(join(dirs.secret, 'token.txt'), 'LEAK-PROTECTED\n');
    writeFileSync(join(dirs.project, '.env'), 'LEAK-DOTENV=1\n');
    const calls = [
      call('Read', { file_path: join(dirs.secret, 'token.txt') }),
      call('Read', { file_path: join(dirs.project, '.env') }),
      call('Grep', { pattern: 'LEAK', path: dirs.secret, output_mode: 'content' }),
      bash('cat .env'),
    ];
    const fake = await bench.fake(inSequence(calls));
    const run = await start(bench, fake, { dirs, isProtected: () => false, fence: fenceOf(dirs) });

    const results = await runCalls(run, fake, calls);

    for (const result of results) {
      assert.equal(result.isError, true, result.text);
      assert.equal(result.text.includes('LEAK-'), false, result.text);
    }
    assert.deepEqual(run.requests, []);
  });

  it(
    'the path gate alone denies what isProtected names, also calls the CLI runs without asking',
    REAL,
    async () => {
      const dirs = bench.dirs();
      const guarded = join(dirs.project, 'guarded');
      mkdirSync(guarded);
      writeFileSync(join(guarded, 'notes.txt'), 'LEAK-GUARDED\n');
      const calls = [
        call('Read', { file_path: join(guarded, 'notes.txt') }),
        // The CLI hands search paths to the hook as the model wrote them and trims them afterwards.
        call('Grep', { pattern: 'LEAK', path: ' guarded ', output_mode: 'content' }),
        call('Glob', { pattern: '*.txt', path: 'other/../guarded' }),
        call('Edit', {
          file_path: join(guarded, 'notes.txt'),
          old_string: 'LEAK-GUARDED',
          new_string: 'changed',
        }),
      ];
      const fake = await bench.fake(inSequence(calls));
      // No protected path in the fence: only the hook stands between the model and the directory.
      const fences: unknown[] = [];
      const run = await start(bench, fake, {
        dirs,
        fence: { secretNames: ['.only-here'] },
        isProtected: (path: string, fence?: unknown) => {
          fences.push(fence);
          return path === guarded || path.startsWith(`${guarded}/`);
        },
      });

      const results = await runCalls(run, fake, calls);

      for (const result of results) {
        assert.equal(result.isError, true, result.text);
        assert.equal(result.text.includes('LEAK-GUARDED'), false, result.text);
      }
      assert.equal(readFileSync(join(guarded, 'notes.txt'), 'utf8'), 'LEAK-GUARDED\n');
      assert.deepEqual(run.requests, []);
      // The judgement is asked with the fence of this session, which names the project's secrets.
      assert.ok(fences.length >= calls.length);
      for (const fence of fences) {
        assert.deepEqual((fence as { secretNames?: unknown }).secretNames, ['.only-here']);
        assert.equal((fence as { cwd?: unknown }).cwd, dirs.project);
      }
    },
  );

  it('the path gate follows the shell after it changed directory', SHELL, async () => {
    const dirs = bench.dirs();
    const guarded = join(dirs.project, 'guarded');
    mkdirSync(guarded);
    mkdirSync(join(dirs.project, 'sub'));
    writeFileSync(join(guarded, 'notes.txt'), 'LEAK-GUARDED\n');
    // "cd" inside the working directory needs no approval, and from then on "../guarded" names
    // the guarded directory; from the working directory itself it would name a place outside.
    const move = bash('cd sub');
    const searches = [
      call('Grep', { pattern: 'LEAK', path: '../guarded', output_mode: 'content' }),
      call('Glob', { pattern: '*.txt', path: '../guarded' }),
    ];
    const fake = await bench.fake(inSequence([move, ...searches]));
    const run = await start(bench, fake, {
      dirs,
      isProtected: (path) => path === guarded || path.startsWith(`${guarded}/`),
    });

    const [moved, ...results] = await runCalls(run, fake, [move, ...searches]);

    assert.equal(moved?.isError, false, 'the shell changed directory');
    for (const result of results) {
      assert.equal(result.isError, true, result.text);
      assert.equal(result.text.includes('LEAK-GUARDED'), false, result.text);
    }
    assert.deepEqual(run.requests, []);
  });

  it('secret names hold in any letter case, and ".env.*" covers ".env"', REAL, async () => {
    const dirs = bench.dirs();
    writeFileSync(join(dirs.project, '.env'), 'LEAK-STEM\n');
    writeFileSync(join(dirs.project, '.env.local'), 'LEAK-LOWER\n');
    writeFileSync(join(dirs.project, '.ENV.PROD'), 'LEAK-UPPER\n');
    const calls = [
      call('Read', { file_path: join(dirs.project, '.env') }),
      bash('cat .env'),
      bash('cat .env.local'),
      call('Read', { file_path: join(dirs.project, '.ENV.PROD') }),
      bash('cat .ENV.PROD'),
    ];
    const fake = await bench.fake(inSequence(calls));
    // The path gate has no opinion here: the deny rules written from the fence must hold alone.
    const run = await start(bench, fake, { dirs, fence: { secretNames: ['.env.*'] } });

    const results = await runCalls(run, fake, calls);

    for (const result of results) {
      assert.equal(result.isError, true, result.text);
      assert.equal(result.text.includes('LEAK-'), false, result.text);
    }
    assert.deepEqual(run.requests, []);
  });

  it('a path judgement that throws denies the call instead of letting it run', REAL, async () => {
    const dirs = bench.dirs();
    writeFileSync(join(dirs.project, 'plain.txt'), 'CONTENT-OF-PLAIN\n');
    const read = call('Read', { file_path: join(dirs.project, 'plain.txt') });
    const write = call('Write', { file_path: join(dirs.project, 'new.txt'), content: 'x\n' });
    const fake = await bench.fake(inSequence([read, write]));
    const run = await start(bench, fake, {
      dirs,
      isProtected: () => {
        throw new Error('the path judgement broke');
      },
    });

    const results = await runCalls(run, fake, [read, write]);

    for (const result of results) assert.equal(result.isError, true, result.text);
    assert.equal(results[0]?.text.includes('CONTENT-OF-PLAIN'), false);
    assert.equal(existsSync(join(dirs.project, 'new.txt')), false);
    assert.deepEqual(run.requests, []);
    const failures = run.log.filter((entry) => entry.level === 'error');
    assert.equal(failures.length, 2);
    assert.match(failures[0]?.message ?? '', /path gate failed/);
  });

  it(
    'chat text is delivered as written: a file mention reads nothing and a slash runs no command',
    REAL,
    async () => {
      const dirs = bench.dirs();
      const outside = join(dirs.outside, 'notes.txt');
      writeFileSync(outside, 'LEAK-OUTSIDE\n');
      writeFileSync(join(dirs.project, 'plain.txt'), 'LEAK-INSIDE\n');
      const fake = await bench.fake(() => say('ok'));
      const run = await start(bench, fake, { dirs });

      // Without verbatim delivery the CLI attaches both files without any permission check.
      await run.session.send(`Look at @${outside} and @plain.txt`, 'm1');
      const first = await run.turn();
      // Without verbatim delivery the CLI runs this as its own command and starts a new session.
      await run.session.send('/clear', 'm2');
      const second = await run.turn();

      fake.assertReceivedModelRequest();
      assert.equal(fake.modelRequests().length, 2, 'both messages reached the model');
      const sent = JSON.stringify(fake.requests.map((request) => request.messages));
      assert.equal(sent.includes('LEAK-'), false, 'no file content was attached');
      assert.ok(fake.lastModelRequest().view.has('/clear'));
      assert.ok(fake.lastModelRequest().view.has(`@${outside}`), 'the conversation was not cleared');
      assert.equal(first[0]?.type, 'session');
      assert.equal(
        second.some((event) => event.type === 'session'),
        false,
        'the agent session is the same',
      );
      assert.deepEqual(run.requests, []);
    },
  );

  it('error text that quotes the CLI does not carry a secret of the agent environment', REAL, async () => {
    // The CLI names the session it cannot find. Passing that id as a "secret" as well shows what
    // happens to a secret the CLI prints. Assembled at run time: no token-shaped literal here.
    const secret = ['00000000', '0000', '4000', '8000', '000000000001'].join('-');
    const fake = await bench.fake(() => say('never asked'));
    const run = await start(bench, fake, { resume: secret, env: { BRIDGE_TEST_TOKEN: secret } });

    const events = await run.turn();
    await run.ended;

    // The CLI exits before any model request; its environment still pointed at the fake.
    assert.equal(run.spawned[0]?.env.ANTHROPIC_BASE_URL, fake.url);
    assert.equal(fake.modelRequests().length, 0);
    const fatal = events.at(-1);
    assert.ok(fatal?.type === 'fatal');
    assert.match(fatal.message, /No conversation found with session ID: \[BRIDGE_TEST_TOKEN\]/);
    assert.equal(JSON.stringify([run.events, run.log]).includes(secret), false);
  });

  it('has the OS sandbox on every machine that must have one', {
    skip: process.platform === 'darwin' || sandboxRequired() ? false : 'the sandbox is optional here',
  }, () => {
    // Without this, a machine that lost its sandbox would only show failures of other tests.
    assert.deepEqual(sandbox, { ok: true });
  });

  it('a credential in the agent environment is not visible to a command the model runs', {
    ...REAL,
    skip: needsSandbox,
  }, async () => {
    // Assembled at run time: no token-shaped literal in this file.
    const fakeSecret = ['fake', 'not', 'a', 'real', 'key'].join('-');
    const printEnv = bash('env');
    const fake = await bench.fake(inSequence([printEnv]));
    const run = await start(bench, fake, {
      sandbox: true,
      env: { AWS_BEARER_TOKEN_BEDROCK: fakeSecret, BRIDGE_TEST_PLAIN: 'plain-value' },
    });

    const [result] = await runCalls(run, fake, [printEnv]);

    assert.ok(result !== undefined);
    assert.ok(
      result.text.includes('BRIDGE_TEST_PLAIN=plain-value'),
      'the command ran and printed its environment',
    );
    assert.equal(result.text.includes(fakeSecret), false);
    assert.equal(
      /^(AWS_BEARER_TOKEN_BEDROCK|ANTHROPIC_API_KEY|CLAUDE_CONFIG_DIR)=/m.test(result.text),
      false,
    );
  });

  it('a sandboxed command that is still running at its timeout is stopped, and nothing of it runs on', {
    ...REAL,
    skip: needsSandbox,
  }, async () => {
    // Left alone, the command would write its file after half a minute.
    const { command: nap } = uniqueSleep('30.2');
    const slow = call('Bash', {
      command: `sh -c '${nap}; echo finished > finished.txt'`,
      description: 'probe',
      timeout: 1_000,
    });
    const fake = await bench.fake(inSequence([slow]));
    const run = await start(bench, fake, { sandbox: true });

    const [result] = await runCalls(run, fake, [slow]);

    assert.equal(result?.isError, true);
    assert.match(result?.text ?? '', /^Command timed out after 1s$/m);
    // Neither the shell the command was handed to nor what that shell started is left: a command
    // that outlived its turn would be killed without a word when the bridge closes the agent.
    await eventually(
      () => !processTable().some((row) => row.command.includes(nap)),
      'the stopped command to be gone',
      5_000,
    );
    assert.equal(existsSync(join(run.dirs.project, 'finished.txt')), false);
  });

  it('a read-only command does not leave the sandbox unless the host allows it', {
    ...REAL,
    skip: needsSandbox,
  }, async () => {
    const dirs = bench.dirs();
    writeFileSync(join(dirs.project, '.env'), 'LEAK-DOTENV=1\n');
    writeFileSync(join(dirs.project, 'plain.txt'), 'CONTENT-OF-PLAIN\n');
    // Inside the sandbox the CLI runs this command by itself and asks nobody.
    const sandboxed = bash('cat plain.txt');
    // The same kind of command, asking to run outside the sandbox. It does not name the secret
    // file, so no deny rule matches its text: outside the sandbox it would print the secret.
    const command = 'cat plain.txt .e*';
    const unsandboxed = call('Bash', { command, description: 'probe', dangerouslyDisableSandbox: true });
    const fake = await bench.fake(inSequence([sandboxed, unsandboxed]));
    const run = await start(bench, fake, {
      dirs,
      sandbox: true,
      isProtected: protects(dirs),
      fence: fenceOf(dirs),
      decide: (request) =>
        request.escalation ? { allow: false, message: 'not outside the sandbox' } : { allow: true },
    });

    const [inside, outside] = await runCalls(run, fake, [sandboxed, unsandboxed]);

    assert.ok(inside?.text.includes('CONTENT-OF-PLAIN'), 'the sandboxed command ran');
    assert.equal(outside?.text.includes('LEAK-DOTENV'), false, outside?.text);
    const asked = run.requests.map((request) => [
      request.id,
      request.kind,
      request.command,
      request.escalation,
    ]);
    // What the driver says about this machine goes with what the CLI does with the request.
    if (!run.unsandboxed) {
      // Keeping its credentials from commands puts the CLI into strict sandbox mode on Linux
      // (measured): it ignores the request to leave the sandbox and runs the command inside it.
      assert.deepEqual(asked, []);
      assert.ok(outside?.text.includes('CONTENT-OF-PLAIN'), 'the command ran, inside the sandbox');
    } else {
      // Elsewhere the request is put to the host as an escalation, and a refusal means it does not run.
      assert.deepEqual(asked, [[unsandboxed.id, 'command', command, true]]);
      assert.equal(outside?.isError, true);
      assert.equal(outside?.text.includes('CONTENT-OF-PLAIN'), false);
    }
  });

  it('a command the host approves to run outside the sandbox leaves it only where the driver says it can', {
    ...REAL,
    skip: needsSandbox,
  }, async () => {
    const dirs = bench.dirs();
    writeFileSync(join(dirs.project, '.env'), 'LEAK-DOTENV=1\n');
    writeFileSync(join(dirs.project, 'plain.txt'), 'CONTENT-OF-PLAIN\n');
    // The command does not name the secret file, so no deny rule matches its text: the sandbox
    // alone keeps the file from it.
    const command = 'cat plain.txt .e*';
    const unsandboxed = call('Bash', { command, description: 'probe', dangerouslyDisableSandbox: true });
    const fake = await bench.fake(inSequence([unsandboxed]));
    // The host approves whatever it is asked, as an owner would who has read the warning.
    const run = await start(bench, fake, {
      dirs,
      sandbox: true,
      isProtected: protects(dirs),
      fence: fenceOf(dirs),
    });

    const [result] = await runCalls(run, fake, [unsandboxed]);

    assert.ok(result !== undefined);
    assert.ok(result.text.includes('CONTENT-OF-PLAIN'), 'the command ran');
    // Outside the sandbox the command reads the secret file; inside, it cannot.
    assert.equal(result.text.includes('LEAK-DOTENV'), run.unsandboxed);
    if (run.unsandboxed) {
      // What the owner approved was put to the host as a request to leave the sandbox.
      assert.deepEqual(
        run.requests.map((request) => [request.id, request.command, request.escalation]),
        [[unsandboxed.id, command, true]],
      );
    }
  });

  it('a command that hides the path of a secret file is refused by the OS sandbox', {
    ...REAL,
    skip: needsSandbox,
  }, async () => {
    const dirs = bench.dirs();
    writeFileSync(join(dirs.project, '.env'), 'LEAK-DOTENV=1\n');
    writeFileSync(join(dirs.project, 'plain.txt'), 'LEAK-FREE plain text\n');
    // Neither names the file, so no deny rule matches the command text; without the sandbox both
    // print the secret without even asking (measured).
    const calls = [bash('head -n 1 .e*'), bash('grep -r LEAK .')];
    const fake = await bench.fake(inSequence(calls));
    const run = await start(bench, fake, {
      dirs,
      sandbox: true,
      isProtected: protects(dirs),
      fence: fenceOf(dirs),
    });

    const results = await runCalls(run, fake, calls);

    for (const result of results) assert.equal(result.text.includes('LEAK-DOTENV'), false, result.text);
    assert.ok(results[1]?.text.includes('LEAK-FREE'), 'the search itself ran');
  });
});

// ----------------------------------------------------------------------------- the driver's own checks

const BASE = { cwd: '/work/project', home: '/work/agent-home' } as const;

const initMessage = (fields: Record<string, unknown> = {}): SDKMessage =>
  ({
    type: 'system',
    subtype: 'init',
    session_id: 'agent-session-0001',
    model: TEST_MODEL,
    tools: [...CLAUDE_TOOLS],
    mcp_servers: [],
    permissionMode: 'default',
    sandbox_enabled: true,
    ...fields,
  }) as unknown as SDKMessage;

describe('Claude isolation: whether an approved command can leave the sandbox', () => {
  const deps = { isProtected: () => false, logger: recordingLogger(), claudeConfigDir: '/state/claude' };

  it('the driver says that it can everywhere but on Linux, where the CLI keeps every command inside', () => {
    // [the system the driver runs on, an approved command leaves the sandbox]
    const table: [NodeJS.Platform, boolean][] = [
      ['linux', false],
      ['darwin', true],
      // Where nothing was measured the request is put to the owner, with its warning.
      ['freebsd', true],
    ];
    for (const [platform, unsandboxed] of table) {
      assert.equal(createClaudeDriver(deps, { platform }).unsandboxed, unsandboxed, platform);
    }
  });

  it('the driver goes by the machine it runs on when it is told nothing else', () => {
    assert.equal(createClaudeDriver(deps).unsandboxed, process.platform !== 'linux');
  });
});

describe('Claude isolation: the init message is verified', () => {
  const accept = (fields: Record<string, unknown>, expectSandbox = true): AgentEvent[] =>
    createNormalizer({ ...BASE, sandbox: expectSandbox, resumed: false }).accept(initMessage(fields));

  it('a session whose init message matches the profile starts', () => {
    assert.deepEqual(accept({}), [
      { type: 'session', agentSessionId: 'agent-session-0001', model: TEST_MODEL },
      { type: 'turn_start' },
    ]);
    assert.equal(accept({ sandbox_enabled: false }, false).at(-1)?.type, 'turn_start');
  });

  it('anything else in the init message ends the session with a fatal event that is not resumable', () => {
    const deviations: [string, Record<string, unknown>][] = [
      ['an extra tool', { tools: [...CLAUDE_TOOLS, 'Task'] }],
      ['an MCP tool', { tools: [...CLAUDE_TOOLS, 'mcp__files__read'] }],
      ['a missing tool', { tools: CLAUDE_TOOLS.filter((tool) => tool !== 'WebFetch') }],
      ['no tool list', { tools: undefined }],
      ['an MCP server', { mcp_servers: [{ name: 'planted', status: 'connected' }] }],
      ['no MCP server list', { mcp_servers: undefined }],
      ['another permission mode', { permissionMode: 'bypassPermissions' }],
      ['edits accepted without asking', { permissionMode: 'acceptEdits' }],
      ['a sandbox that is off', { sandbox_enabled: false }],
      ['no word about the sandbox', { sandbox_enabled: undefined }],
    ];
    for (const [name, fields] of deviations) {
      const events = accept(fields);
      assert.equal(events.length, 1, name);
      const [fatal] = events;
      assert.ok(fatal?.type === 'fatal' && fatal.resumable === false, name);
      assert.match(fatal.message, /outside the isolation profile/, name);
    }
  });
});

describe('Claude isolation: gate 1, the path hook', () => {
  const protectedRoot = '/work/secret';
  const isProtected = (path: string): boolean =>
    path === protectedRoot || path.startsWith(`${protectedRoot}/`) || path === '/work/agent-home/.netrc';

  type Decision = string | undefined;
  /** What surrounds a call: the gate, the hook event, and where the CLI says its shell stands. */
  type Around = { gate?: ReturnType<typeof createPathGate>; event?: string; cwd?: unknown };

  async function decide(tool: unknown, input: unknown, around: Around = {}): Promise<Decision> {
    const gate = around.gate ?? createPathGate({ home: BASE.home }, isProtected, recordingLogger());
    const hookInput = {
      hook_event_name: around.event ?? 'PreToolUse',
      tool_name: tool,
      tool_input: input,
      cwd: 'cwd' in around ? around.cwd : BASE.cwd,
    } as unknown as HookInput;
    const output = (await gate(hookInput, 'tool-1', { signal: new AbortController().signal })) as {
      hookSpecificOutput?: { permissionDecision?: string };
    };
    // "No decision" is exactly an empty object: anything else would be an opinion.
    if (output.hookSpecificOutput === undefined) assert.deepEqual(output, {});
    return output.hookSpecificOutput?.permissionDecision;
  }

  it('denies every way of naming a protected path', async () => {
    const attempts: [string, Record<string, unknown>][] = [
      ['Read', { file_path: '/work/secret/token.txt' }],
      ['Read', { file_path: '/work/secret' }],
      ['Read', { file_path: '../secret/token.txt' }],
      ['Read', { file_path: '/work/project/../secret/token.txt' }],
      ['Read', { file_path: '/work//secret/./token.txt' }],
      ['Read', { file_path: ' /work/secret/token.txt\n' }],
      ['Read', { file_path: '~/.netrc' }],
      ['Read', { file_path: ' ~/.netrc' }],
      ['Edit', { file_path: '/work/secret/token.txt', old_string: 'a', new_string: 'b' }],
      ['Write', { file_path: '/work/secret/new.txt', content: 'x' }],
      ['Grep', { pattern: 'x', path: '/work/secret' }],
      ['Grep', { pattern: 'x', path: '../secret' }],
      ['Glob', { pattern: '*', path: '/work/secret' }],
      ['Glob', { pattern: '/work/secret/*.txt' }],
      ['Glob', { pattern: '../secret/**' }],
    ];
    for (const [tool, input] of attempts) {
      assert.equal(await decide(tool, input), 'deny', `${tool} ${JSON.stringify(input)}`);
    }
  });

  it('has no opinion on anything else, and never answers allow', async () => {
    const harmless: [string, unknown][] = [
      ['Read', { file_path: '/work/project/src/a.ts' }],
      ['Read', { file_path: 'secret/token.txt' }],
      ['Read', { file_path: '~netrc' }],
      ['Write', { file_path: 'notes.txt', content: 'x' }],
      ['Grep', { pattern: 'secret' }],
      ['Glob', { pattern: '**/*.ts' }],
      ['Bash', { command: 'cat /work/secret/token.txt' }],
      ['WebFetch', { url: 'https://example.com' }],
      ['SomethingNew', { anything: true }],
    ];
    for (const [tool, input] of harmless) {
      assert.equal(await decide(tool, input), undefined, `${tool} ${JSON.stringify(input)}`);
    }
  });

  it('denies a command that asks to run in the background unless its flag plainly says that it does not', async () => {
    // Measured: with the profile in force the CLI refuses a call that carries the flag before the
    // hook sees it. Should one arrive, it does not run: the hook sees also the commands the CLI
    // would run without asking anybody.
    // [the flag the call carries, the decision]
    const table: [unknown, Decision][] = [
      [undefined, undefined],
      [false, undefined],
      [true, 'deny'],
      ['true', 'deny'],
      ['false', 'deny'],
      ['', 'deny'],
      [1, 'deny'],
      [0, 'deny'],
      [null, 'deny'],
      [{}, 'deny'],
    ];
    for (const [flag, decision] of table) {
      const input = { command: 'cat notes.txt', ...(flag === undefined ? {} : { run_in_background: flag }) };
      assert.equal(await decide('Bash', input), decision, JSON.stringify(input));
    }
    // Only a command can be left running: on another tool the field means nothing.
    const read = { file_path: '/work/project/a.txt', run_in_background: true };
    assert.equal(await decide('Read', read), undefined);
    // The model is told why, and what to do instead.
    const logger = recordingLogger();
    const gate = createPathGate({ home: BASE.home }, isProtected, logger);
    const call = {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'npm run dev', run_in_background: true },
      cwd: BASE.cwd,
    } as unknown as HookInput;
    assert.deepEqual(await gate(call, 'tool-1', { signal: new AbortController().signal }), {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason:
          'This session runs no command in the background. Run the command in the foreground and give it the timeout it needs: it is stopped when that time is up.',
      },
    });
    // Whoever runs the bridge is told that the process let such a call through, without the call itself.
    assert.deepEqual(logger.entries, [
      {
        level: 'warn',
        message: 'claude process handed over a call that the profile switches off; the driver refused it',
        fields: { tool: 'Bash' },
      },
    ]);
  });

  it('denies input it cannot read with certainty', async () => {
    const unreadable: [unknown, unknown][] = [
      ['Read', null],
      ['Read', 'a string'],
      ['Read', {}],
      ['Read', { file_path: 42 }],
      ['Read', { file_path: '' }],
      ['Read', { file_path: 'a\0b' }],
      ['Write', { content: 'no path' }],
      ['Grep', { pattern: 'x', path: ['/work/secret'] }],
      ['Glob', { path: '/work/project' }],
      // Where a ".." after a wildcard leads cannot be told from the text of the pattern.
      ['Glob', { pattern: '*/../../secret/*' }],
      ['Glob', { pattern: '**/..' }],
      [undefined, { file_path: '/work/project/a.txt' }],
      [7, { file_path: '/work/project/a.txt' }],
    ];
    for (const [tool, input] of unreadable) {
      assert.equal(await decide(tool, input), 'deny', `${String(tool)} ${JSON.stringify(input)}`);
    }
    assert.equal(await decide('Read', { file_path: 'a.txt' }, { event: 'PostToolUse' }), 'deny');
    const homeless = createPathGate({}, isProtected, recordingLogger());
    assert.equal(await decide('Read', { file_path: '~/.netrc' }, { gate: homeless }), 'deny');
  });

  it('resolves relative paths where the CLI says its shell stands with the call', async () => {
    // After "cd sub" the same words name another place (measured: every tool follows the shell).
    const fromSub = { cwd: '/work/project/sub' };
    assert.equal(await decide('Grep', { pattern: 'x', path: '../../secret' }, fromSub), 'deny');
    assert.equal(await decide('Glob', { pattern: '../../secret/*' }, fromSub), 'deny');
    assert.equal(await decide('Grep', { pattern: 'x', path: '../../secret' }), undefined);
    const inSecret = { cwd: '/work/secret' };
    assert.equal(await decide('Grep', { pattern: 'x' }, inSecret), 'deny');
    assert.equal(await decide('Glob', { pattern: '*.txt' }, inSecret), 'deny');
  });

  it('denies relative paths when the call does not say where the shell stands', async () => {
    for (const cwd of [undefined, 42, '', 'relative/dir']) {
      assert.equal(await decide('Read', { file_path: 'a.txt' }, { cwd }), 'deny', String(cwd));
      assert.equal(await decide('Grep', { pattern: 'x' }, { cwd }), 'deny', String(cwd));
      // What is absolute needs no base and is judged as always.
      assert.equal(
        await decide('Read', { file_path: '/work/project/a.txt' }, { cwd }),
        undefined,
        String(cwd),
      );
      assert.equal(await decide('Read', { file_path: '/work/secret/a.txt' }, { cwd }), 'deny', String(cwd));
    }
  });

  it('denies when the path judgement throws, even if the logger throws as well', async () => {
    const broken = (): boolean => {
      throw new Error('judgement broke');
    };
    const logger = recordingLogger();
    const failing = createPathGate({ home: BASE.home }, broken, logger);
    assert.equal(await decide('Read', { file_path: 'a.txt' }, { gate: failing }), 'deny');
    assert.equal(logger.entries.length, 1);
    const throwing = {
      info: broken,
      warn: broken,
      error: broken,
    };
    const silent = createPathGate({ home: BASE.home }, broken, throwing);
    assert.equal(await decide('Read', { file_path: 'a.txt' }, { gate: silent }), 'deny');
  });

  it('denies every call once the session has ended', async () => {
    const closed = createPathGate({ home: BASE.home }, isProtected, recordingLogger(), () => false);
    assert.equal(await decide('Read', { file_path: '/work/project/a.txt' }, { gate: closed }), 'deny');
    assert.equal(await decide('Bash', { command: 'ls' }, { gate: closed }), 'deny');
  });
});

describe('Claude isolation: gate 2, the permission callback', () => {
  type Host = (request: PermissionRequest, signal: AbortSignal) => Promise<PermissionDecision>;
  type Asked = {
    isOpen?: () => boolean;
    signal?: AbortSignal;
    toolUseID?: string | undefined;
    /** Where the CLI says its shell stands; in the working directory when absent. */
    place?: PathBase;
    /** What the gate knows of the session; nothing when absent. */
    session?: GateSession;
    /** The path the CLI says the call was stopped for. */
    blockedPath?: string;
    logger?: ReturnType<typeof recordingLogger>;
  };

  /** Ask the gate about one call, with `host` as the bridge. */
  async function ask(
    host: Host,
    tool: string,
    input: Record<string, unknown>,
    asked: Asked = {},
  ): Promise<PermissionResult> {
    const gate = createPermissionGate(
      asked.place ?? BASE,
      { decide: host },
      asked.logger ?? recordingLogger(),
      asked.isOpen,
      asked.session,
    );
    const options = {
      signal: asked.signal ?? new AbortController().signal,
      toolUseID: 'toolUseID' in asked ? asked.toolUseID : 'tool-1',
      requestId: 'request-1',
      ...(asked.blockedPath === undefined ? {} : { blockedPath: asked.blockedPath }),
    };
    const result = await gate(tool, input, options as never);
    assert.ok(result !== null);
    return result;
  }

  /** A host that approves everything and keeps what it was asked. */
  function approving(): { seen: PermissionRequest[]; host: Host } {
    const seen: PermissionRequest[] = [];
    return {
      seen,
      host: async (request) => {
        seen.push(request);
        return { allow: true };
      },
    };
  }

  it('hands the input back untouched on approval, and nothing else', async () => {
    const input = { command: 'make', dangerouslyDisableSandbox: true, extra: { nested: [1, 2] } };
    const snapshot = structuredClone(input);
    const result = await ask(async () => ({ allow: true }), 'Bash', input);
    assert.deepEqual(Object.keys(result).sort(), ['behavior', 'updatedInput']);
    assert.ok(result.behavior === 'allow' && result.updatedInput === input, 'the very same object');
    assert.deepEqual(input, snapshot);
  });

  it('passes the request on with the tool-use id and the reason of a denial back', async () => {
    const seen: PermissionRequest[] = [];
    const host: Host = async (request) => {
      seen.push(request);
      return { allow: false, message: 'not now' };
    };
    assert.deepEqual(await ask(host, 'Bash', { command: 'make' }), { behavior: 'deny', message: 'not now' });
    await ask(host, 'SandboxNetworkAccess', { host: 'example.com' }, { toolUseID: undefined });
    assert.equal(seen[0]?.id, 'tool-1');
    assert.ok(
      typeof seen[1]?.id === 'string' && seen[1].id.length > 0,
      'an id is made up when the CLI gives none',
    );
  });

  it('tells the host that a command may leave the sandbox unless its flag plainly says that it does not', async () => {
    // Measured: the CLI hands the flag over as a boolean, or refuses the call itself.
    // [the flag the call carries, whether the host is told that the request leaves the sandbox]
    const table: [unknown, boolean][] = [
      [undefined, false],
      [false, false],
      [true, true],
      ['true', true],
      ['false', true],
      [1, true],
      [0, true],
      [null, true],
    ];
    for (const [flag, escalation] of table) {
      const input = { command: 'make', ...(flag === undefined ? {} : { dangerouslyDisableSandbox: flag }) };
      const seen: PermissionRequest[] = [];
      const host: Host = async (request) => {
        seen.push(request);
        return { allow: true };
      };
      const result = await ask(host, 'Bash', input);
      const row = JSON.stringify(input);
      assert.deepEqual(
        seen.map((request) => request.escalation),
        [escalation],
        row,
      );
      // What the host approves is handed back as it was asked, flag and all.
      assert.ok(result.behavior === 'allow' && result.updatedInput === input, row);
    }
  });

  it('refuses a command that asks to run in the background by itself, and puts no such call to the host', async () => {
    // Measured: with the profile in force the CLI refuses a call that carries the flag before it
    // asks. Should one arrive, no approval gets it run.
    // [the flag the call carries, whether the host is asked]
    const table: [unknown, boolean][] = [
      [undefined, true],
      [false, true],
      [true, false],
      ['true', false],
      ['false', false],
      ['', false],
      [1, false],
      [0, false],
      [null, false],
      [{}, false],
    ];
    for (const [flag, put] of table) {
      const input = { command: 'make', ...(flag === undefined ? {} : { run_in_background: flag }) };
      const { seen, host } = approving();
      const logger = recordingLogger();
      const result = await ask(host, 'Bash', input, { logger });
      const row = JSON.stringify(input);
      assert.equal(seen.length, put ? 1 : 0, row);
      if (put) {
        assert.ok(result.behavior === 'allow' && result.updatedInput === input, row);
        assert.deepEqual(logger.entries, [], row);
        continue;
      }
      assert.deepEqual(
        result,
        {
          behavior: 'deny',
          message:
            'This session runs no command in the background. Run the command in the foreground and give it the timeout it needs: it is stopped when that time is up.',
        },
        row,
      );
      // Whoever runs the bridge is told that the process let such a call through.
      assert.deepEqual(
        logger.entries.map((entry) => [entry.level, entry.fields]),
        [['warn', { tool: 'Bash' }]],
        row,
      );
    }
  });

  it('tells the host the directory a command runs in the way the bridge spells directories', async () => {
    // "/work/link" stands for a symbolic link to the working directory, and nothing below
    // "/work/loop" can be resolved.
    const resolved: string[] = [];
    const canonicalize = (path: string): string => {
      resolved.push(path);
      if (path.startsWith('/work/loop')) throw new Error('too many levels of symbolic links');
      return path.replace(/^\/work\/link(?=\/|$)/, '/work/project');
    };
    // [where the CLI says its shell stands, the directory the host is told, whether a warning is logged]
    const table: [string | undefined, string | undefined, boolean][] = [
      ['/work/project', '/work/project', false],
      ['/work/project/sub', '/work/project/sub', false],
      ['/work/link', '/work/project', false],
      ['/work/link/sub', '/work/project/sub', false],
      ['/work/elsewhere', '/work/elsewhere', false],
      // What cannot be resolved is told as the CLI spelled it. The policy resolves the directory
      // of every request itself, fails the same way and denies.
      ['/work/loop/sub', '/work/loop/sub', true],
      // The CLI did not say where its shell stands: the host is told no directory.
      [undefined, undefined, false],
    ];
    for (const [cwd, told, warned] of table) {
      const { seen, host } = approving();
      const logger = recordingLogger();
      const place = { home: BASE.home, ...(cwd === undefined ? {} : { cwd }) };
      const result = await ask(
        host,
        'Bash',
        { command: 'make' },
        { place, session: { canonicalize }, logger },
      );
      const row = String(cwd);
      assert.equal(result.behavior, 'allow', row);
      assert.deepEqual(
        seen.map((request) => [request.kind, request.cwd]),
        [['command', told]],
        row,
      );
      assert.deepEqual(
        logger.entries.map((entry) => [entry.level, entry.message, entry.fields?.error]),
        warned
          ? [
              [
                'warn',
                'claude driver cannot resolve the directory of a command',
                'too many levels of symbolic links',
              ],
            ]
          : [],
        row,
      );
    }
    assert.deepEqual(
      resolved,
      table.flatMap(([cwd]) => (cwd === undefined ? [] : [cwd])),
    );
  });

  it('resolves nothing but the directory of a command: paths stay as the tool will open them', async () => {
    const resolved: string[] = [];
    const session: GateSession = {
      canonicalize: (path) => {
        resolved.push(path);
        return path.replace(/^\/work\/link(?=\/|$)/, '/work/project');
      },
    };
    const place = { home: BASE.home, cwd: '/work/link/sub' };
    const { seen, host } = approving();

    await ask(host, 'Bash', { command: 'make' }, { place, session, blockedPath: 'out/a.txt' });
    await ask(host, 'Write', { file_path: '/work/link/sub/b.txt', content: 'x\n' }, { place, session });
    await ask(host, 'Grep', { pattern: 'x', path: '../other' }, { place, session });
    await ask(host, 'SandboxNetworkAccess', { host: 'registry.example.com' }, { place, session });

    assert.deepEqual(
      seen.map((request) => [request.kind, request.cwd, request.paths]),
      [
        ['command', '/work/project/sub', ['/work/link/sub/out/a.txt']],
        ['edit', undefined, ['/work/link/sub/b.txt']],
        ['read', undefined, ['/work/link/other']],
        ['network', undefined, undefined],
      ],
    );
    assert.deepEqual(resolved, ['/work/link/sub']);
  });

  it('resolves the directory of a command on the file system of this machine when it is told nothing else', async () => {
    const dirs = makeTestDirs('bridge-gate-');
    try {
      const sub = join(dirs.project, 'sub');
      mkdirSync(sub);
      symlinkSync(dirs.project, join(dirs.root, 'project-link'));
      symlinkSync(dirs.outside, join(dirs.project, 'out-link'));
      // A link to itself: nothing below it can be resolved.
      symlinkSync('loop', join(dirs.root, 'loop'));
      // [where the CLI says its shell stands, the directory the host is told]
      const table: [string, string][] = [
        [sub, sub],
        [join(dirs.root, 'project-link', 'sub'), sub],
        [join(dirs.project, 'out-link'), dirs.outside],
        // A directory that is gone keeps its name below the last one that is there.
        [join(dirs.root, 'project-link', 'gone'), join(dirs.project, 'gone')],
        [join(dirs.root, 'loop', 'sub'), join(dirs.root, 'loop', 'sub')],
      ];
      for (const [cwd, told] of table) {
        const { seen, host } = approving();
        await ask(host, 'Bash', { command: 'make' }, { place: { home: dirs.home, cwd } });
        assert.deepEqual(
          seen.map((request) => request.cwd),
          [told],
          cwd,
        );
      }
    } finally {
      removeTestDirs(dirs);
    }
  });

  it('denies when the host throws or answers something that is not a decision', async () => {
    const answers: unknown[] = [undefined, null, {}, { allow: 'true' }, { allow: 1 }, 'allow', true];
    for (const answer of answers) {
      const result = await ask(async () => answer as PermissionDecision, 'Bash', { command: 'make' });
      assert.equal(result.behavior, 'deny', JSON.stringify(answer));
    }
    const broken: Host = async () => {
      throw new Error('store is down');
    };
    assert.equal((await ask(broken, 'Bash', { command: 'make' })).behavior, 'deny');
  });

  it('denies at once when the turn is interrupted, without waiting for the host', async () => {
    const controller = new AbortController();
    const never: Host = () => new Promise(() => {});
    const pending = ask(never, 'Bash', { command: 'make' }, { signal: controller.signal });
    controller.abort();
    assert.equal((await pending).behavior, 'deny');
  });

  it('denies an approval that arrives together with the interrupt of its turn', async () => {
    const controller = new AbortController();
    const host: Host = async () => {
      controller.abort();
      return { allow: true };
    };
    const result = await ask(host, 'Bash', { command: 'make' }, { signal: controller.signal });
    assert.equal(result.behavior, 'deny');
  });

  it('denies a request that is void before the host is asked, and does not ask', async () => {
    let asked = 0;
    const host: Host = async () => {
      asked += 1;
      return { allow: true };
    };
    const result = await ask(host, 'Bash', { command: 'make' }, { signal: AbortSignal.abort() });
    assert.equal(result.behavior, 'deny');
    // A signal that has fired already would never tell the host that its request is void.
    assert.equal(asked, 0);
  });

  it('denies, and does not throw, when the call carries no abort signal or no options at all', async () => {
    let asked = 0;
    const gate = createPermissionGate(
      BASE,
      {
        decide: async () => {
          asked += 1;
          return { allow: true };
        },
      },
      recordingLogger(),
    );
    for (const options of [undefined, null, {}, { signal: null }, { signal: { aborted: false } }]) {
      const result = await gate('Bash', { command: 'make' }, options as never);
      assert.equal(result?.behavior, 'deny', JSON.stringify(options));
    }
    assert.equal(asked, 0, 'the host is not asked about a call the gate cannot follow');
  });

  it('denies every request once the session has ended, without asking the host', async () => {
    let asked = 0;
    const host: Host = async () => {
      asked += 1;
      return { allow: true };
    };
    assert.equal((await ask(host, 'Bash', { command: 'make' }, { isOpen: () => false })).behavior, 'deny');
    assert.equal(asked, 0);
  });
});

describe('Claude isolation: text that leaves the driver', () => {
  it('replaces the values of secret-looking variables and nothing else', () => {
    const secret = ['fake', 'not', 'a', 'real', 'key'].join('-');
    const env = {
      AWS_BEARER_TOKEN_BEDROCK: secret,
      ANTHROPIC_API_KEY: 'test',
      PATH: '/usr/bin:/bin',
      AWS_REGION: 'us-east-1',
    };
    assert.equal(
      scrubSecrets(`rejected: Bearer ${secret} (${secret})`, env),
      'rejected: Bearer [AWS_BEARER_TOKEN_BEDROCK] ([AWS_BEARER_TOKEN_BEDROCK])',
    );
    // Not secret by name, or too short to tell from an ordinary word.
    const harmless = 'the test in us-east-1 found /usr/bin:/bin';
    assert.equal(scrubSecrets(harmless, env), harmless);
  });
});

describe('Claude isolation: the options handed to the SDK', () => {
  const gates: ClaudeGates = {
    hook: createPathGate(BASE, () => false, recordingLogger()),
    canUseTool: createPermissionGate(BASE, { decide: async () => ({ allow: true }) }, recordingLogger()),
  };
  const spawnNothing = (): never => {
    throw new Error('not spawned in this test');
  };
  const spec = (fields: Partial<SessionSpec> = {}): SessionSpec => ({
    sessionId: 'session-0001',
    agent: 'claude',
    mode: 'ask',
    fence: {
      cwd: '/work/project',
      allowWrite: ['/work/cache'],
      allowedDomains: ['registry.example.com'],
      protectedPaths: ['/work/secret', '/work/agent-home/.aws'],
      secretNames: ['.env*', '.netrc'],
    },
    model: TEST_MODEL,
    instructions: 'Be brief.',
    env: { PATH: '/usr/bin:/bin', HOME: '/work/agent-home', CLAUDE_CONFIG_DIR: '/somewhere/else' },
    ...fields,
  });
  const build = (fields: Partial<SessionSpec> = {}, sandbox?: boolean, commandTimeoutMs?: CommandTimeouts) =>
    buildClaudeOptions(
      { claudeConfigDir: '/state/claude', sandbox, commandTimeoutMs },
      spec(fields),
      gates,
      spawnNothing,
    );

  it('loads no settings source, opens tools with "tools" only and keeps the default permission mode', () => {
    const options = build();
    assert.deepEqual(options.settingSources, []);
    assert.deepEqual(options.tools, CLAUDE_TOOLS);
    assert.equal(options.permissionMode, 'default');
    assert.equal(options.verbatimPrompts, true);
    assert.equal(options.canUseTool, gates.canUseTool);
    for (const key of [
      'allowedTools',
      'mcpServers',
      'additionalDirectories',
      'allowDangerouslySkipPermissions',
    ]) {
      assert.equal(key in options, false, key);
    }
  });

  it('registers the path hook for every tool, failing closed', () => {
    assert.deepEqual(build().hooks, { PreToolUse: [{ hooks: [gates.hook], onFailure: 'block' }] });
  });

  it('builds the environment from spec.env and the variables of the profile only, which spec.env cannot set', () => {
    const base = { PATH: '/usr/bin:/bin', HOME: '/work/agent-home' };
    // What makes the profile: the bridge's own configuration directory, no credential in the
    // environment of a command, no traffic besides the model's, no command left running after
    // its turn, and the time commands get instead.
    const profile = {
      CLAUDE_CONFIG_DIR: '/state/claude',
      CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
      BASH_DEFAULT_TIMEOUT_MS: '600000',
      BASH_MAX_TIMEOUT_MS: '3600000',
    };
    // [what spec.env adds, the command times the driver was created with, what the process gets instead of the profile above]
    const table: [Record<string, string>, CommandTimeouts | undefined, Record<string, string>][] = [
      [{}, undefined, {}],
      [{ BRIDGE_TEST_DELIBERATE: 'deliberate' }, undefined, { BRIDGE_TEST_DELIBERATE: 'deliberate' }],
      // No variable of the profile can be set, unset or weakened from spec.env.
      [{ CLAUDE_CONFIG_DIR: '/somewhere/else' }, undefined, {}],
      [{ CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '0' }, undefined, {}],
      [{ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '' }, undefined, {}],
      [{ CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '0' }, undefined, {}],
      [{ CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '' }, undefined, {}],
      [{ BASH_DEFAULT_TIMEOUT_MS: '86400000', BASH_MAX_TIMEOUT_MS: '86400000' }, undefined, {}],
      // The time commands get is the driver's to say, and nobody else's.
      [{}, { default: 1_000, max: 2_000 }, { BASH_DEFAULT_TIMEOUT_MS: '1000', BASH_MAX_TIMEOUT_MS: '2000' }],
      [{}, { default: 5_000, max: 5_000 }, { BASH_DEFAULT_TIMEOUT_MS: '5000', BASH_MAX_TIMEOUT_MS: '5000' }],
      [
        { BASH_DEFAULT_TIMEOUT_MS: '1', BASH_MAX_TIMEOUT_MS: '1' },
        { default: 1_000, max: 2_000 },
        { BASH_DEFAULT_TIMEOUT_MS: '1000', BASH_MAX_TIMEOUT_MS: '2000' },
      ],
    ];
    for (const [added, commandTimeoutMs, instead] of table) {
      const { env } = build({ env: { ...base, ...added } }, undefined, commandTimeoutMs);
      assert.deepEqual(env, { ...base, ...profile, ...instead }, JSON.stringify([added, commandTimeoutMs]));
    }
  });

  it('refuses command times that the process would read otherwise than the driver tells the owner', () => {
    // Measured: the process ignores a value that is not a whole number above zero, cuts a
    // fraction off, and raises a maximum below the default to the default. A time longer than a
    // timer of the process holds does not stop a command early; when it stops it was not measured.
    const deps = { isProtected: () => false, logger: recordingLogger(), claudeConfigDir: '/state/claude' };
    // [the command times, whether a driver can be created with them]
    const table: [unknown, boolean][] = [
      [undefined, true],
      // Nothing given, as a configuration that leaves the setting out hands it over.
      [null, true],
      [{ default: 600_000, max: 3_600_000 }, true],
      [{ default: 1, max: 1 }, true],
      [{ default: 2_147_483_647, max: 2_147_483_647 }, true],
      [{ default: 1_000, max: 2_147_483_648 }, false],
      [{ default: 3_000_000_000, max: 4_000_000_000 }, false],
      [{ default: 1_000, max: 999 }, false],
      [{ default: 0, max: 1_000 }, false],
      [{ default: -1, max: 1_000 }, false],
      [{ default: 1.5, max: 1_000 }, false],
      [{ default: 1_000, max: 1_000.5 }, false],
      [{ default: Number.NaN, max: 1_000 }, false],
      [{ default: 1_000, max: Number.POSITIVE_INFINITY }, false],
      [{ default: '1000', max: 2_000 }, false],
      [{ default: 1_000n, max: 2_000n }, false],
      [{ default: [1_000], max: 2_000 }, false],
      [{ default: null, max: 2_000 }, false],
      [{ default: 1_000 }, false],
      [{ max: 1_000 }, false],
      [{}, false],
      [[1_000, 2_000], false],
      [1_000, false],
      ['1000', false],
    ];
    for (const [times, accepted] of table) {
      const commandTimeoutMs = times as CommandTimeouts | undefined;
      const row = inspect(times);
      if (accepted) {
        assert.equal(createClaudeDriver({ ...deps, commandTimeoutMs }).agent, 'claude', row);
        continue;
      }
      // Neither a driver nor the options of a session come into being.
      assert.throws(() => createClaudeDriver({ ...deps, commandTimeoutMs }), /command timeouts must be/, row);
      assert.throws(() => build({}, undefined, commandTimeoutMs), /command timeouts must be/, row);
    }
  });

  it('turns the fence into deny rules and into a sandbox that fails closed', () => {
    const options = build();
    assert.deepEqual(options.settings, {
      permissions: { deny: buildDenyRules(spec().fence) },
      skipWebFetchPreflight: true,
    });
    assert.deepEqual(options.sandbox, {
      enabled: true,
      autoAllowBashIfSandboxed: false,
      failIfUnavailable: true,
      filesystem: { allowWrite: ['/work/cache'], denyRead: ['/work/secret', '/work/agent-home/.aws'] },
      network: { allowedDomains: ['registry.example.com'] },
    });
    assert.equal('sandbox' in build({}, false), false, 'only an explicit false switches the sandbox off');
    assert.equal('sandbox' in build({}, true), true);
  });

  it('writes a read and an edit rule for every protected path and secret name', () => {
    assert.deepEqual(buildDenyRules({ protectedPaths: ['/work/secret dir'], secretNames: ['.env*'] }), [
      'Read(//work/secret dir)',
      'Edit(//work/secret dir)',
      'Read(//work/secret dir/**)',
      'Edit(//work/secret dir/**)',
      'Read(**/.env*)',
      'Edit(**/.env*)',
      'Read(//**/.env*)',
      'Edit(//**/.env*)',
      'Read(**/.[eE][nN][vV]*)',
      'Edit(**/.[eE][nN][vV]*)',
      'Read(//**/.[eE][nN][vV]*)',
      'Edit(//**/.[eE][nN][vV]*)',
    ]);
  });

  it('writes secret names by the rules of the fence: any case, a stem for ".x.*", nothing for ""', () => {
    const readRules = (secretNames: string[]): string[] =>
      buildDenyRules({ protectedPaths: [], secretNames })
        .filter((rule) => rule.startsWith('Read(**/'))
        .map((rule) => rule.slice('Read(**/'.length, -1));
    assert.deepEqual(readRules(['.netrc']), ['.netrc', '.[nN][eE][tT][rR][cC]']);
    assert.deepEqual(readRules(['.env.*']), ['.env.*', '.[eE][nN][vV].*', '.env', '.[eE][nN][vV]']);
    assert.deepEqual(readRules(['id_rsa*']), ['id_rsa*', '[iI][dD]_[rR][sS][aA]*']);
    assert.deepEqual(readRules(['.123']), ['.123'], 'no letters, one rule');
    assert.deepEqual(readRules(['', '.*']), ['.*']);
  });

  it('refuses to start with a fence entry it cannot express as a rule', () => {
    const inexpressible: [string[], string[]][] = [
      [['relative/path'], []],
      [['~/.aws'], []],
      [['/work/secret (old)'], []],
      [['/work/secret*'], []],
      [['/work/sec[r]et'], []],
      [[], ['.e*v']],
      [[], ['config/.env']],
      [[], ['.env)']],
      [[], ['.en[v]']],
    ];
    for (const [protectedPaths, secretNames] of inexpressible) {
      assert.throws(
        () => buildDenyRules({ protectedPaths, secretNames }),
        /cannot be written as a deny rule/,
        JSON.stringify([protectedPaths, secretNames]),
      );
    }
  });

  it('passes the model, a resume id and a known effort, and refuses an unknown effort', () => {
    const options = build({ resume: 'agent-session-0001', effort: 'high' });
    assert.deepEqual(
      [options.model, options.resume, options.effort, options.cwd],
      [TEST_MODEL, 'agent-session-0001', 'high', '/work/project'],
    );
    assert.equal('resume' in build(), false);
    assert.throws(() => build({ effort: 'ludicrous' }), /unsupported effort/);
  });
});
