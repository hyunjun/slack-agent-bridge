/**
 * The live turn tells its agent how chat shows what it writes in the words of the chat service
 * the configuration names, as the daemon of that machine does. Everything else about the live
 * turn is held by `test/unit/live-check.test.ts`.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { createLaunch, type LaunchDeps } from '../../src/adapters/launch.ts';
import { createPathIo } from '../../src/adapters/path-io.ts';
import { CHAT_SERVICES, type Config, parseConfig } from '../../src/config.ts';
import { slackProfile } from '../../src/core/profile.ts';
import { discordProfile } from '../../src/core/profile-discord.ts';
import type { SessionRecord } from '../../src/core/types.ts';
import { type LiveCheckDeps, liveTurn } from '../../src/live-check.ts';
import type { Logger } from '../../src/ports.ts';
import { FakeDriver, plainAnswer } from '../fakes/fake-driver.ts';

const MODEL = 'claude-test-model';

/** A value of `agent.env`. Assembled at run time: no token-shaped literal sits in this file. */
const KEY = ['planted', 'bedrock', 'key', 'marker'].join('-');

/** No test here may hang: a turn that never ends is given up by the check itself. */
const QUICK = { timeout: 20_000 } as const;

const QUIET: Logger = { info: () => {}, warn: () => {}, error: () => {} };

/** The section of each chat service, for one and the same machine. */
const SECTIONS = {
  slack: { slack: { teamId: 'T0000000001', ownerUserId: 'U0000000001' } },
  discord: {
    discord: {
      guildId: '100000000000000401',
      channelId: '100000000000000402',
      ownerUserId: '100000000000000403',
      applicationId: '100000000000000404',
    },
  },
} as const;

type Machine = { home: string; tmp: string; config: Config; deps: LiveCheckDeps; driver: FakeDriver };

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** A machine with one project, an `agent.env` that holds a key, a scripted driver, and the configuration of one chat service. */
function machine(service: keyof typeof SECTIONS): Machine {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-live-chat-')));
  homes.push(home);
  const tmp = join(home, 'tmp');
  for (const name of ['scratch', 'tmp']) mkdirSync(join(home, name));
  const config = parseConfig(
    {
      machine: { name: 'testbox' },
      ...SECTIONS[service],
      defaults: { agent: 'claude', project: 'scratch' },
      projects: { scratch: { path: '~/scratch' } },
      agents: { claude: { model: MODEL, region: 'us-east-1' } },
    },
    { home },
    CHAT_SERVICES,
  );
  const driver = new FakeDriver();
  driver.script(plainAnswer('OK'));
  const deps: LiveCheckDeps = {
    home,
    base: { path: '/usr/bin:/bin', home, tmpdir: tmp },
    agentSecrets: { AWS_BEARER_TOKEN_BEDROCK: KEY },
    logger: QUIET,
    overrides: { driver },
  };
  return { home, tmp, config, deps, driver };
}

/**
 * The instructions the daemon of a machine opens an agent of its default project with, when it
 * tells the agent this rule about formatting: what `createLaunch` builds.
 */
function instructionsOfTheDaemon(run: Machine, formattingRule: string): string {
  const { home, base, agentSecrets } = run.deps;
  const launchDeps: LaunchDeps = {
    config: run.config,
    env: { home },
    io: createPathIo({ home }),
    base,
    agentSecrets,
    logger: QUIET,
    formattingRule,
  };
  const record: SessionRecord = {
    id: 'a-session-of-the-daemon',
    thread: { channel: 'a-place', threadTs: '0' },
    agent: 'claude',
    project: 'scratch',
    cwd: join(home, 'scratch'),
    mode: 'ask',
    phase: 'starting',
    title: 'a task',
    waiting: [],
    createdAt: 0,
    activeAt: 0,
    processGroups: [],
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
  };
  return createLaunch(launchDeps)(record).instructions;
}

describe('what the agent of a live turn is told about formatting', () => {
  const PROFILES = { slack: slackProfile, discord: discordProfile } as const;

  for (const service of CHAT_SERVICES) {
    const other = service === 'slack' ? 'discord' : 'slack';

    it(
      `is the rule of the chat profile of ${service} on a machine whose configuration names ${service}, and no word of the other`,
      QUICK,
      async () => {
        const run = machine(service);
        assert.deepEqual(await liveTurn('claude', run.config, run.deps), { model: MODEL, answer: 'OK' });

        const [spec] = run.driver.opened;
        assert.ok(spec !== undefined && run.driver.opened.length === 1, 'one agent was opened');
        assert.ok(spec.instructions.includes(`\n- ${PROFILES[service].formattingRule}\n`));
        assert.ok(!spec.instructions.includes(PROFILES[other].formattingRule));
        assert.equal(
          spec.instructions,
          instructionsOfTheDaemon(run, PROFILES[service].formattingRule),
          'the instructions are the ones the daemon of this machine opens an agent with',
        );
        run.driver.assertClean();
        assert.deepEqual(readdirSync(run.tmp), [], 'the configuration directory of the turn is gone');
      },
    );
  }

  it('differs between the two chat services, so that these tests can tell which rule was told', () => {
    assert.notEqual(slackProfile.formattingRule, discordProfile.formattingRule);
    assert.ok(!slackProfile.formattingRule.includes(discordProfile.formattingRule));
    assert.ok(!discordProfile.formattingRule.includes(slackProfile.formattingRule));
  });
});
