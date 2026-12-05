import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { createClaudeDriver } from '../../src/adapters/claude.ts';
import { buildChildEnv } from '../../src/adapters/env.ts';
import {
  Bench,
  call,
  recordingLogger,
  sandboxedNoOpRuns,
  say,
  testBaseEnv,
} from '../fakes/fake-anthropic.ts';

// TEMPORARY: prints what a Bash call returns on this operating system, to find out why commands
// do not run on the Linux CI runner. Remove once that is understood.

function tryRun(command: string, args: string[]): string {
  try {
    return execFileSync(command, args, { encoding: 'utf8', timeout: 10_000 }).trim().split('\n')[0] ?? '';
  } catch (error) {
    return `failed: ${String((error as Error).message).split('\n')[0]}`;
  }
}

describe('diagnose: what a Bash call returns on this OS', () => {
  const bench = new Bench();
  afterEach(() => bench.teardown());

  const probe = sandboxedNoOpRuns();
  console.log(`DIAG sandbox probe: ${JSON.stringify(probe)}`);
  for (const [command, sandbox] of [
    ['echo hi > out.txt', false],
    ['echo hi > out.txt', true],
    ['ps -ax -o pid,command', false],
    ['env', true],
  ] as const) {
    it(`prints the tool result of: ${command} (sandbox ${sandbox})`, { timeout: 60_000 }, async () => {
      const bash = call('Bash', { command, description: 'diagnostic command' });
      const fake = await bench.fake((view) => (view.resultOf(bash) ? say('done') : bash));
      const logger = recordingLogger();
      const dirs = bench.dirs();
      const driver = createClaudeDriver({
        isProtected: () => false,
        logger,
        claudeConfigDir: dirs.config,
        sandbox,
      });
      const env = buildChildEnv(testBaseEnv(dirs), fake.env());
      const running = await bench.open(driver, { dirs, env });
      await running.session.send('MARK-ONE run it', 'm1');
      const events = await running.turn();
      const result = fake.lastModelRequest().view.resultOf(bash);
      console.log(`DIAG command: ${command}`);
      console.log(`DIAG platform: ${process.platform} ${process.arch}`);
      console.log(`DIAG env keys for the agent: ${Object.keys(env).sort().join(' ')}`);
      console.log(`DIAG PATH for the agent: ${env.PATH}`);
      console.log(`DIAG events: ${JSON.stringify(events)}`);
      console.log(
        `DIAG permission requests: ${JSON.stringify(running.requests.map((r) => ({ kind: r.kind, tool: r.tool, cwd: r.cwd, escalation: r.escalation })))}`,
      );
      console.log(`DIAG tool result: ${JSON.stringify(result)}`);
      console.log(`DIAG project files: ${readdirSync(dirs.project).join(' ')}`);
      console.log(`DIAG out.txt exists: ${existsSync(join(dirs.project, 'out.txt'))}`);
      console.log(`DIAG driver log: ${JSON.stringify(logger.entries.slice(-8))}`);
      await running.session.close();
      console.log(`DIAG project files after close: ${readdirSync(dirs.project).join(' ')}`);
    });
  }

  it('prints the shells and tools of this machine', () => {
    console.log(`DIAG which bash: ${tryRun('/usr/bin/which', ['bash'])}`);
    console.log(`DIAG which zsh: ${tryRun('/usr/bin/which', ['zsh'])}`);
    console.log(`DIAG which sh: ${tryRun('/usr/bin/which', ['sh'])}`);
    console.log(`DIAG sh is: ${tryRun('/bin/ls', ['-l', '/bin/sh'])}`);
    console.log(
      `DIAG bwrap: ${tryRun('/usr/bin/which', ['bwrap'])} socat: ${tryRun('/usr/bin/which', ['socat'])}`,
    );
    console.log(`DIAG uname: ${tryRun('/usr/bin/uname', ['-sr'])}`);
    console.log(`DIAG SHELL set in the test process: ${typeof process.env.SHELL === 'string'}`);
  });
});
