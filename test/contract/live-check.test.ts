import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { buildChildEnv } from '../../src/adapters/env.ts';
import type { Config } from '../../src/config.ts';
import { bridgePaths, parseConfig } from '../../src/config.ts';
import { LIVE_PROMPT, type LiveCheckDeps, LiveCheckError, liveTurn } from '../../src/live-check.ts';
import {
  Bench,
  type FakeAnthropic,
  fail,
  type LogEntry,
  recordingLogger,
  sandboxedNoOpRuns,
  say,
  skipUnless,
  strayProcesses,
  TEST_MODEL,
  type TestDirs,
  testBaseEnv,
} from '../fakes/fake-anthropic.ts';

// The live check with the real Claude Code binary against a local fake model. Nothing here
// reaches a real provider: the agent process gets an allowlisted environment that points at the
// fake, or at a port of this machine where nothing listens, and every test asserts what the
// fake received of the model traffic.

/** A value of `agent.env`. The fake model needs none, and nothing may repeat it. Assembled at run time. */
const SECRET = ['planted', 'bedrock', 'key', 'marker'].join('-');

/** What the fake model answers: nothing else on the machine says this. */
const ANSWER = 'OK, says the fake model 4711';

/**
 * The live check opens the agent as the daemon does, with the OS sandbox on, so it needs one.
 * Where the sandbox is required (CI) the tests run and fail instead of being skipped.
 */
const REAL = { timeout: 60_000, skip: skipUnless(sandboxedNoOpRuns(), 'the OS sandbox') } as const;

type Machine = {
  dirs: TestDirs;
  /** The TMPDIR of the agents: the configuration directory of a live turn is made here. */
  tmp: string;
  config: Config;
  deps: LiveCheckDeps;
  log: LogEntry[];
};

/** Every entry below a directory, by its path from there; a directory ends in a slash. */
function entriesBelow(root: string): string[] {
  const entries: string[] = [];
  const walk = (directory: string): void => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      const isDirectory = lstatSync(path).isDirectory();
      entries.push(`${path.slice(root.length)}${isDirectory ? '/' : ''}`);
      if (isDirectory) walk(path);
    }
  };
  walk(root);
  return entries;
}

describe('liveTurn against the real CLI and a fake model', () => {
  const bench = new Bench();
  afterEach(() => bench.teardown());

  /**
   * A machine whose default project is the test's project directory, and whose agents are
   * pointed at the fake model the way the other real-binary tests point them.
   */
  function machine(fake: FakeAnthropic, env: Record<string, string> = {}): Machine {
    const dirs = bench.dirs();
    const tmp = join(dirs.root, 'tmp');
    mkdirSync(tmp);
    const config = parseConfig(
      {
        machine: { name: 'testbox' },
        slack: { teamId: 'T0000000001', ownerUserId: 'U0000000001' },
        defaults: { agent: 'claude', project: 'scratch' },
        projects: { scratch: { path: dirs.project } },
        agents: { claude: { model: TEST_MODEL, region: 'us-east-1' } },
      },
      { home: dirs.home },
    );
    const logger = recordingLogger();
    const deps: LiveCheckDeps = {
      home: dirs.home,
      base: { ...testBaseEnv(dirs), tmpdir: tmp },
      agentSecrets: { AWS_BEARER_TOKEN_BEDROCK: SECRET },
      logger,
      overrides: { agentEnvironment: (base) => buildChildEnv(base, { ...fake.env(), ...env }) },
    };
    return { dirs, tmp, config, deps, log: logger.entries };
  }

  /** The configuration directories of live turns that are in the TMPDIR of the agents at this moment. */
  const configDirs = (run: Machine): string[] =>
    readdirSync(run.tmp).filter((name) => name.startsWith('slack-agent-bridge-live-'));

  /** What holds once a live turn has settled, however it went. */
  function assertNothingLeft(run: Machine, before: readonly string[]): void {
    assert.deepEqual(strayProcesses(), [], 'no process is left');
    assert.deepEqual(configDirs(run), [], 'the configuration directory of the turn is removed');
    for (const directory of Object.values(bridgePaths(run.dirs.home))) {
      assert.equal(existsSync(directory), false, 'nothing was put into the directories of the bridge');
    }
    // The CLI makes entries for itself where it runs: in the home directory of its process
    // (measured on macOS: a few empty directories), in its TMPDIR and, on some systems, in its
    // working directory. Nothing is new anywhere else, and no file anywhere holds the turn.
    const made = entriesBelow(run.dirs.root).filter((entry) => !before.includes(entry));
    assert.deepEqual(
      made.filter((entry) => !/^\/(?:home|project|tmp)\//.test(entry)),
      [],
    );
    for (const entry of entriesBelow(run.dirs.root)) {
      const path = join(run.dirs.root, entry);
      // What is no regular file (a directory, a socket) has no content to hold anything.
      if (!lstatSync(path).isFile()) continue;
      const content = readFileSync(path, 'utf8');
      for (const said of [LIVE_PROMPT, ANSWER, SECRET]) {
        assert.equal(content.includes(said), false, `${entry} holds something of the turn`);
      }
    }
  }

  /**
   * The files the Linux sandbox of Claude Code 2.1.336 leaves in a project that had none of
   * them: the names the bridge's deny rules close (`.env` and the common `.env.*`) and the
   * files the binary itself keeps commands from writing. A name that is not listed here fails
   * the test: that is the signal to measure again.
   */
  const SANDBOX_PLACEHOLDERS: readonly string[] = [
    '/.env',
    '/.env.development',
    '/.env.development.local',
    '/.env.local',
    '/.env.production',
    '/.env.production.local',
    '/.env.test',
    '/.env.test.local',
    '/.gitmodules',
    '/.npmrc',
    '/.yarnrc',
    '/.yarnrc.yml',
    '/bunfig.toml',
    '/package-lock.json',
    '/package.json',
    '/pnpm-lock.yaml',
    '/yarn.lock',
  ];

  it(
    'makes one turn with the configured model, reports its answer and leaves nothing of the turn',
    REAL,
    async () => {
      // What runs below this test at the moment the model is asked: the command lines, and the
      // configuration directories of live turns.
      const running: string[] = [];
      const inUse = new Set<string>();
      let asked: Machine | undefined;
      const fake = await bench.fake(() => {
        running.push(...strayProcesses().map((row) => row.command));
        for (const name of asked === undefined ? [] : configDirs(asked)) inUse.add(name);
        return say(ANSWER);
      });
      const run = machine(fake);
      asked = run;
      const before = entriesBelow(run.dirs.root);

      const result = await liveTurn('claude', run.config, run.deps);

      assert.deepEqual(result, { model: TEST_MODEL, answer: ANSWER });
      assert.equal(inUse.size, 1, 'the turn ran with a configuration directory of its own below TMPDIR');
      // The agent ran in the profile of a bridge session: no settings of its own, the OS sandbox
      // on and required, and the bridge's own directories closed to it. The agent process is
      // told all of that on its command line.
      const [agent = ''] = running.filter((command) => command.includes('--setting-sources'));
      // Each as a yes or no: a failure names the fact and does not print the whole command line.
      const told = (words: string): boolean => agent.includes(words);
      assert.ok(agent !== '', 'one agent process ran while the model was asked');
      assert.ok(told('--setting-sources= '), 'the agent loads no settings of its own');
      assert.ok(told('--permission-mode=default '), 'the agent asks before it acts');
      assert.ok(told('"sandbox":{"enabled":true'), 'the sandbox is on');
      assert.ok(told('"failIfUnavailable":true'), 'and no command runs without it');
      assert.ok(
        told(`Read(/${bridgePaths(run.dirs.home).configDir})`),
        'the configuration directory of the bridge is closed to the agent',
      );
      fake.assertReceivedModelRequest();
      assert.equal(fake.modelRequests().length, 1, 'one turn made one model request');
      const request = fake.lastModelRequest();
      assert.equal(request.model, TEST_MODEL);
      assert.ok(request.view.has(LIVE_PROMPT), 'the model received the prompt of the check');
      assert.ok(
        request.view.system.includes('This machine is called "testbox".'),
        'the agent ran with the instructions of a bridge session',
      );
      assertNothingLeft(run, before);
      const written = entriesBelow(run.dirs.project).filter((entry) => !entry.endsWith('/'));
      if (process.platform === 'linux') {
        // Measured on the Ubuntu runner: the Linux sandbox of Claude Code puts an empty file at
        // every path it closes that does not exist (a place to mount over) and leaves it there.
        // Nothing else appears in the project, and none of these holds anything.
        for (const entry of written) {
          assert.ok(SANDBOX_PLACEHOLDERS.includes(entry), `${entry} is no placeholder of the sandbox`);
          assert.equal(lstatSync(join(run.dirs.project, entry)).size, 0, `${entry} is not empty`);
        }
      } else {
        assert.deepEqual(written, [], 'a turn without a tool writes no file into the project');
      }
      assert.equal(JSON.stringify(run.log).includes(SECRET), false);
    },
  );

  it(
    'rejects with the kind of failure, and nothing of what the model service said, when the model service rejects the credential',
    REAL,
    async () => {
      const fake = await bench.fake(() =>
        fail(401, 'authentication_error', 'invalid x-api-key PLANTED-SERVICE-TEXT'),
      );
      // What an `agent.env` can ask for, and what the CLI does by itself: ten retries, which take
      // minutes for a credential that is rejected (measured). The check lets the agent retry once.
      const run = machine(fake, { CLAUDE_CODE_MAX_RETRIES: '10' });
      // Far less than ten retries take, and far more than one: a turn that is still retrying
      // when this is over is reported as one that did not end in time.
      run.deps.timeoutMs = 30_000;
      const before = entriesBelow(run.dirs.root);

      await assert.rejects(liveTurn('claude', run.config, run.deps), (error: unknown) => {
        assert.ok(error instanceof LiveCheckError);
        assert.match(error.message, /자격증명/);
        assert.equal(/api[ -]?key|PLANTED|401/i.test(error.message), false, error.message);
        return true;
      });

      fake.assertReceivedModelRequest();
      // Measured: the request, and the one retry the check allows.
      assert.equal(fake.modelRequests().length, 2);
      assertNothingLeft(run, before);
      assert.deepEqual(
        run.log
          .filter((entry) => entry.message === 'the live check did not succeed')
          .map((entry) => entry.fields),
        [{ reason: 'failed:credentials' }],
      );
      // What the check itself logs names the failure and never quotes it.
      const own = run.log.filter((entry) => entry.message.includes('live check'));
      assert.equal(/PLANTED|api[ -]?key/i.test(JSON.stringify(own)), false);
    },
  );

  it(
    'rejects with the kind of failure, and not as a turn that did not end in time, when the model service cannot be reached',
    REAL,
    async () => {
      const fake = await bench.fake(() => say('never asked'));
      // Port 0 of this machine: nothing listens there, and nothing leaves the machine.
      const run = machine(fake, { ANTHROPIC_BASE_URL: 'http://127.0.0.1:0' });
      // With the retries the CLI makes by itself the agent is still trying when this is over (measured).
      run.deps.timeoutMs = 30_000;
      const before = entriesBelow(run.dirs.root);

      await assert.rejects(liveTurn('claude', run.config, run.deps), (error: unknown) => {
        assert.ok(error instanceof LiveCheckError);
        assert.match(error.message, /연결하지 못해/);
        return true;
      });

      assert.equal(fake.requests.length, 0, 'the agent was pointed away from the fake, and asked it nothing');
      assertNothingLeft(run, before);
      assert.deepEqual(
        run.log
          .filter((entry) => entry.message === 'the live check did not succeed')
          .map((entry) => entry.fields),
        [{ reason: 'failed:network' }],
      );
    },
  );
});
