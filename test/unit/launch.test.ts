import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import type { BaseEnv } from '../../src/adapters/env.ts';
import {
  agentEnvironment,
  createJudge,
  createLaunch,
  createProjects,
  type LaunchDeps,
  LaunchError,
} from '../../src/adapters/launch.ts';
import { createPathIo } from '../../src/adapters/path-io.ts';
import { parseConfig } from '../../src/config.ts';
import type { PermissionRequest, SessionRecord } from '../../src/core/types.ts';
import type { Logger } from '../../src/ports.ts';

const quiet: Logger = { info: () => {}, warn: () => {}, error: () => {} };

/** Assembled at run time: no token-shaped literal in this file. */
const FAKE_KEY = ['not', 'a', 'real', 'bedrock', 'key'].join('-');

describe('launch', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  /** A home directory with two projects, one of them reached through a symbolic link. */
  const machine = (projects: Record<string, unknown> = {}): { home: string; deps: LaunchDeps } => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-launch-')));
    roots.push(home);
    mkdirSync(join(home, 'work', 'site'), { recursive: true });
    mkdirSync(join(home, 'scratch'));
    symlinkSync(join(home, 'work', 'site'), join(home, 'site-link'));
    const config = parseConfig(
      {
        machine: { name: 'mbp' },
        slack: { teamId: 'T0000000001', ownerUserId: 'U0000000001' },
        defaults: { agent: 'claude', project: 'scratch' },
        projects: { scratch: { path: '~/scratch' }, site: { path: '~/site-link' }, ...projects },
        agents: { claude: { model: 'claude-test-model', effort: 'medium', region: 'us-east-1' } },
      },
      { home },
    );
    const base: BaseEnv = { path: '/usr/bin:/bin', home, tmpdir: join(home, 'tmp'), user: 'tester' };
    const deps: LaunchDeps = {
      config,
      env: { home },
      io: createPathIo({ home }),
      base,
      agentSecrets: { AWS_BEARER_TOKEN_BEDROCK: FAKE_KEY, AWS_REGION: 'eu-west-9' },
      logger: quiet,
    };
    return { home, deps };
  };

  const record = (fields: Partial<SessionRecord>): SessionRecord => ({
    id: 'ses_1',
    thread: { channel: 'D0000000006', threadTs: '1700000000.000100' },
    agent: 'claude',
    cwd: '/nowhere',
    mode: 'ask',
    phase: 'dormant',
    title: 'a task',
    waiting: [],
    createdAt: 0,
    activeAt: 0,
    processGroups: [],
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    ...fields,
  });

  const refuses = (fn: () => unknown, words: RegExp): void => {
    assert.throws(fn, (error: unknown) => error instanceof LaunchError && words.test(error.message));
  };

  describe('createProjects', () => {
    it('lists the configured projects and the default one', () => {
      const { deps } = machine();
      const projects = createProjects(deps);
      assert.deepEqual([...projects.aliases].sort(), ['scratch', 'site']);
      assert.equal(projects.defaultAlias, 'scratch');
    });

    it('opens a project at its canonical directory, also when the configuration names a link', () => {
      const { home, deps } = machine();
      const projects = createProjects(deps);
      assert.deepEqual(projects.open('scratch'), { cwd: join(home, 'scratch') });
      assert.deepEqual(projects.open('site'), { cwd: join(home, 'work', 'site') });
    });

    it('refuses a project that is not configured, also one named like a property of every object', () => {
      const { deps } = machine();
      const projects = createProjects(deps);
      for (const alias of ['missing', 'constructor', '__proto__', '']) {
        refuses(() => projects.open(alias), /설정에 없는 프로젝트/);
      }
    });

    it('refuses a directory that does not exist and a path that is a file', () => {
      const { home, deps } = machine({ gone: { path: '~/gone' }, notes: { path: '~/notes.txt' } });
      writeFileSync(join(home, 'notes.txt'), 'x');
      const projects = createProjects(deps);
      refuses(() => projects.open('gone'), /없거나 디렉터리가 아닙니다/);
      refuses(() => projects.open('notes'), /없거나 디렉터리가 아닙니다/);
    });

    it('refuses a link that leads to the home directory, above it, into a protected path or around the bridge', () => {
      const { home, deps } = machine({
        tohome: { path: '~/links/home' },
        above: { path: '~/links/above' },
        keys: { path: '~/links/keys' },
        conf: { path: '~/links/conf' },
      });
      mkdirSync(join(home, 'links'));
      mkdirSync(join(home, '.ssh'));
      mkdirSync(join(home, '.config', 'slack-agent-bridge'), { recursive: true });
      symlinkSync(home, join(home, 'links', 'home'));
      symlinkSync(join(home, '..'), join(home, 'links', 'above'));
      symlinkSync(join(home, '.ssh'), join(home, 'links', 'keys'));
      symlinkSync(join(home, '.config'), join(home, 'links', 'conf'));
      const projects = createProjects(deps);
      refuses(() => projects.open('tohome'), /홈 디렉터리/);
      refuses(() => projects.open('above'), /홈 디렉터리/);
      refuses(() => projects.open('keys'), /보호된 경로/);
      refuses(() => projects.open('conf'), /브리지의 설정·상태 디렉터리/);
    });

    it('never puts a path or a value of the configuration into what it tells the owner', () => {
      const { home, deps } = machine({ gone: { path: '~/gone' } });
      const projects = createProjects(deps);
      try {
        projects.open('gone');
        assert.fail('the project was opened');
      } catch (error) {
        assert.ok(error instanceof LaunchError);
        assert.equal(error.message.includes(home), false);
        assert.equal(error.message.includes('gone'), false);
      }
    });

    it('refuses a directory around the bridge also when the bridge is reached through a link', () => {
      // A home whose configuration lives in a repository of dotfiles, linked into place.
      const { home, deps } = machine({
        dotfiles: { path: '~/dotfiles' },
        inner: { path: '~/dotfiles/notes' },
      });
      mkdirSync(join(home, 'dotfiles', 'config'), { recursive: true });
      mkdirSync(join(home, 'dotfiles', 'notes'));
      symlinkSync(join(home, 'dotfiles', 'config'), join(home, '.config'));
      const projects = createProjects(deps);
      refuses(() => projects.open('dotfiles'), /브리지의 설정·상태 디렉터리/);
      assert.deepEqual(projects.open('inner'), { cwd: join(home, 'dotfiles', 'notes') });
    });

    it('refuses the home directory also when the home directory is reached through a link', () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-launch-')));
      roots.push(root);
      mkdirSync(join(root, 'real-home', 'scratch'), { recursive: true });
      symlinkSync(join(root, 'real-home'), join(root, 'home'));
      const home = join(root, 'home');
      const config = parseConfig(
        {
          machine: { name: 'mbp' },
          slack: { teamId: 'T0000000001', ownerUserId: 'U0000000001' },
          defaults: { agent: 'claude', project: 'scratch' },
          // Spelled without the link, the home directory is no part of the home the configuration knows.
          projects: { scratch: { path: '~/scratch' }, direct: { path: join(root, 'real-home') } },
          agents: { claude: { model: 'claude-test-model', region: 'us-east-1' } },
        },
        { home },
      );
      const projects = createProjects({
        config,
        env: { home },
        io: createPathIo({ home }),
        base: { path: '/usr/bin:/bin', home, tmpdir: join(home, 'tmp') },
        agentSecrets: {},
        logger: quiet,
      });
      refuses(() => projects.open('direct'), /홈 디렉터리/);
      assert.deepEqual(projects.open('scratch'), { cwd: join(root, 'real-home', 'scratch') });
    });

    it('refuses a project whose path, or a protected path it is compared with, cannot be resolved', () => {
      const { home, deps } = machine({ loop: { path: '~/loop' } });
      symlinkSync('loop', join(home, 'loop'));
      const projects = createProjects(deps);
      refuses(() => projects.open('loop'), /^프로젝트 디렉터리의 경로를 확인할 수 없습니다\.$/);
      assert.deepEqual(projects.open('scratch'), { cwd: join(home, 'scratch') });
      symlinkSync('.aws', join(home, '.aws'));
      refuses(() => projects.open('scratch'), /^프로젝트 디렉터리를 보호 경로와 비교할 수 없습니다\.$/);
    });

    it('tells the owner in short Korean, without a path, an alias or a value of the configuration', () => {
      const { home, deps } = machine({
        gone: { path: '~/gone' },
        loop: { path: '~/loop' },
        tohome: { path: '~/links/home' },
        keys: { path: '~/links/keys' },
        conf: { path: '~/links/conf' },
        wide: { path: '~/wide', allowWrite: ['~/links/home'] },
        lost: { path: '~/wide', allowWrite: ['~/loop'] },
      });
      mkdirSync(join(home, 'links'));
      mkdirSync(join(home, 'wide'));
      mkdirSync(join(home, '.ssh'));
      mkdirSync(join(home, '.config', 'slack-agent-bridge'), { recursive: true });
      symlinkSync('loop', join(home, 'loop'));
      symlinkSync(home, join(home, 'links', 'home'));
      symlinkSync(join(home, '.ssh'), join(home, 'links', 'keys'));
      symlinkSync(join(home, '.config'), join(home, 'links', 'conf'));
      const projects = createProjects(deps);
      const launch = createLaunch(deps);
      const refusals: (() => unknown)[] = [
        ...['missing', 'gone', 'loop', 'tohome', 'keys', 'conf'].map((alias) => () => projects.open(alias)),
        () => launch(record({ project: 'missing', cwd: join(home, 'scratch') })),
        () => launch(record({ project: 'site', cwd: join(home, 'scratch') })),
        () => launch(record({ project: 'scratch', cwd: join(home, 'scratch'), agent: 'codex' })),
        () => launch(record({ project: 'wide', cwd: join(home, 'wide') })),
        () => launch(record({ project: 'lost', cwd: join(home, 'wide') })),
        () => agentEnvironment(deps.base, 'codex', 'us-east-1', {}),
      ];
      const said = new Set<string>();
      for (const refusal of refusals) {
        try {
          refusal();
          assert.fail('nothing was refused');
        } catch (error) {
          assert.ok(error instanceof LaunchError);
          said.add(error.message);
        }
      }
      assert.equal(said.size, 11, 'every reason has a sentence of its own');
      for (const sentence of said) {
        assert.match(sentence, /^[가-힣][^\n/]{5,80}\.$/u);
        assert.equal(sentence.includes(home), false);
        for (const value of [
          'gone',
          'loop',
          'tohome',
          'wide',
          'lost',
          'scratch',
          'site',
          'mbp',
          'claude-test-model',
          'us-east-1',
        ]) {
          assert.equal(sentence.includes(value), false, `"${sentence}" names ${value}`);
        }
      }
    });
  });

  describe('agentEnvironment', () => {
    const base: BaseEnv = { path: '/usr/bin:/bin', home: '/home/user', tmpdir: '/tmp/tester' };

    it('holds the base variables, the secrets and the switches for Amazon Bedrock, with the configured region', () => {
      const env = agentEnvironment(base, 'claude', 'us-east-1', {
        AWS_BEARER_TOKEN_BEDROCK: FAKE_KEY,
        AWS_REGION: 'eu-west-9',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'small-model',
      });
      assert.deepEqual(env, {
        PATH: '/usr/bin:/bin',
        HOME: '/home/user',
        TMPDIR: '/tmp/tester',
        LANG: 'en_US.UTF-8',
        AWS_BEARER_TOKEN_BEDROCK: FAKE_KEY,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'small-model',
        CLAUDE_CODE_USE_BEDROCK: '1',
        AWS_REGION: 'us-east-1',
      });
    });

    it('lets the secrets file name no other region, also not for the small model of Claude Code', () => {
      const env = agentEnvironment(base, 'claude', 'us-east-1', {
        AWS_REGION: 'eu-west-9',
        ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION: 'eu-west-9',
      });
      assert.equal(env.AWS_REGION, 'us-east-1');
      assert.equal(Object.values(env).includes('eu-west-9'), false);
      assert.equal('ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION' in env, false);
    });

    it('lets the secrets file change neither where programs are found nor the home directory', () => {
      const env = agentEnvironment(base, 'claude', 'us-east-1', {
        PATH: '/somewhere/else',
        HOME: '/somewhere/else',
        TMPDIR: '/somewhere/else',
        CLAUDE_CODE_USE_BEDROCK: '0',
      });
      assert.equal(env.PATH, '/usr/bin:/bin');
      assert.equal(env.HOME, '/home/user');
      assert.equal(env.TMPDIR, '/tmp/tester');
      assert.equal(env.CLAUDE_CODE_USE_BEDROCK, '1');
    });

    it('leaves out of the secrets file what the profile of every session sets itself', () => {
      const env = agentEnvironment(base, 'claude', 'us-east-1', {
        AWS_BEARER_TOKEN_BEDROCK: FAKE_KEY,
        CLAUDE_CONFIG_DIR: '/somewhere/else',
        CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '0',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '0',
        CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '0',
        BASH_DEFAULT_TIMEOUT_MS: '1',
        BASH_MAX_TIMEOUT_MS: '99999999',
      });
      assert.deepEqual(Object.keys(env).sort(), [
        'AWS_BEARER_TOKEN_BEDROCK',
        'AWS_REGION',
        'CLAUDE_CODE_USE_BEDROCK',
        'HOME',
        'LANG',
        'PATH',
        'TMPDIR',
      ]);
    });

    it('takes nothing from the environment of the process that builds it', () => {
      process.env.BRIDGE_LAUNCH_TEST_MARKER = 'leak';
      try {
        const env = agentEnvironment(base, 'claude', 'us-east-1', {});
        assert.equal('BRIDGE_LAUNCH_TEST_MARKER' in env, false);
        assert.deepEqual(Object.keys(env).sort(), [
          'AWS_REGION',
          'CLAUDE_CODE_USE_BEDROCK',
          'HOME',
          'LANG',
          'PATH',
          'TMPDIR',
        ]);
      } finally {
        delete process.env.BRIDGE_LAUNCH_TEST_MARKER;
      }
    });

    it('refuses a secrets file that holds what must not reach an agent', () => {
      const refused: readonly (readonly [string, RegExp])[] = [
        ['SLACK_BOT_TOKEN', /refusing to pass SLACK_BOT_TOKEN/],
        ['GH_TOKEN', /refusing to pass GH_TOKEN/],
        ['ANTHROPIC_API_KEY', /non-Bedrock credentials: ANTHROPIC_API_KEY/],
        ['OPENAI_API_KEY', /non-Bedrock credentials: OPENAI_API_KEY/],
      ];
      for (const [name, words] of refused) {
        assert.throws(() => agentEnvironment(base, 'claude', 'us-east-1', { [name]: 'x' }), words);
      }
    });

    it('builds no environment for an agent this version does not run', () => {
      refuses(() => agentEnvironment(base, 'codex', 'us-east-1', {}), /Claude만/);
    });
  });

  describe('createLaunch', () => {
    it('gives the session the fence of its project at its own directory, the model, and the environment', () => {
      const { home, deps } = machine();
      const launch = createLaunch(deps)(record({ project: 'site', cwd: join(home, 'work', 'site') }));
      assert.equal(launch.fence.cwd, join(home, 'work', 'site'));
      assert.ok(launch.fence.protectedPaths.includes(join(home, '.ssh')));
      assert.deepEqual(launch.fence.secretNames, ['.env', '.env.*']);
      assert.equal(launch.model, 'claude-test-model');
      assert.equal(launch.effort, 'medium');
      assert.equal(launch.env.AWS_REGION, 'us-east-1');
      assert.equal(launch.env.AWS_BEARER_TOKEN_BEDROCK, FAKE_KEY);
      assert.equal(launch.env.CLAUDE_CODE_USE_BEDROCK, '1');
    });

    it('uses the default project for a session that names none', () => {
      const { home, deps } = machine();
      assert.equal(
        createLaunch(deps)(record({ cwd: join(home, 'scratch') })).fence.cwd,
        join(home, 'scratch'),
      );
    });

    it('appends the instruction file of the project, unless the project says not to', () => {
      const { home, deps } = machine({ plain: { path: '~/plain', instructions: false } });
      mkdirSync(join(home, 'plain'));
      writeFileSync(join(home, 'scratch', 'CLAUDE.md'), 'Run the tests first.\n');
      writeFileSync(join(home, 'plain', 'CLAUDE.md'), 'NEVER-APPENDED\n');
      const launch = createLaunch(deps);
      const withFile = launch(record({ project: 'scratch', cwd: join(home, 'scratch') })).instructions;
      assert.ok(withFile.includes('This machine is called "mbp".'));
      assert.ok(withFile.endsWith('## CLAUDE.md\n\nRun the tests first.'));
      const without = launch(record({ project: 'plain', cwd: join(home, 'plain') })).instructions;
      assert.equal(without.includes('NEVER-APPENDED'), false);
      assert.equal(without.includes('# Instructions of this project'), false);
    });

    it('does not append an instruction file that is a secret of the project', () => {
      const { home, deps } = machine();
      writeFileSync(join(home, 'scratch', '.env'), 'SECRET-IN-ENV\n');
      symlinkSync(join(home, 'scratch', '.env'), join(home, 'scratch', 'CLAUDE.md'));
      const text = createLaunch(deps)(
        record({ project: 'scratch', cwd: join(home, 'scratch') }),
      ).instructions;
      assert.equal(text.includes('SECRET-IN-ENV'), false);
    });

    it('builds nothing for a session when the secrets file holds what must not reach an agent', () => {
      const { home, deps } = machine();
      const launch = createLaunch({
        ...deps,
        agentSecrets: { ...deps.agentSecrets, SLACK_BOT_TOKEN: FAKE_KEY },
      });
      assert.throws(
        () => launch(record({ project: 'scratch', cwd: join(home, 'scratch') })),
        (error: unknown) =>
          error instanceof Error &&
          !(error instanceof LaunchError) &&
          error.message === 'refusing to pass SLACK_BOT_TOKEN to an agent process',
      );
    });

    it('refuses a session whose project is gone, moved or whose agent is not configured', () => {
      const { home, deps } = machine();
      const launch = createLaunch(deps);
      refuses(
        () => launch(record({ project: 'removed', cwd: join(home, 'scratch') })),
        /설정에 없는 프로젝트/,
      );
      refuses(() => launch(record({ project: 'site', cwd: join(home, 'scratch') })), /위치가 바뀌었습니다/);
      refuses(
        () => launch(record({ project: 'scratch', cwd: join(home, 'scratch'), agent: 'codex' })),
        /설정되지 않은 에이전트/,
      );
    });

    it('gives the session the extra writable directories of its project at their canonical places', () => {
      const { home, deps } = machine({
        cached: { path: '~/scratch', allowWrite: ['~/cache-link', '~/caches/later', '~/work'] },
      });
      mkdirSync(join(home, 'caches', 'npm'), { recursive: true });
      symlinkSync(join(home, 'caches', 'npm'), join(home, 'cache-link'));
      const launch = createLaunch(deps)(record({ project: 'cached', cwd: join(home, 'scratch') }));
      // A link is resolved, a directory that is still to be made is kept as it is written.
      assert.deepEqual(launch.fence.allowWrite, [
        join(home, 'caches', 'npm'),
        join(home, 'caches', 'later'),
        join(home, 'work'),
      ]);
      assert.deepEqual(
        createLaunch(deps)(record({ project: 'scratch', cwd: join(home, 'scratch') })).fence.allowWrite,
        [],
      );
    });

    it('refuses a session whose extra writable directory leads to the home directory, above it, into a protected path or around one', () => {
      const places: Readonly<Record<string, string>> = {
        tohome: '.',
        above: '..',
        keys: '.ssh',
        inkeys: '.ssh/deep',
        library: 'Library',
        state: '.local',
      };
      const { home, deps } = machine(
        Object.fromEntries(
          Object.keys(places).map((alias) => [
            alias,
            { path: '~/scratch', allowWrite: ['~/caches', `~/links/${alias}`] },
          ]),
        ),
      );
      mkdirSync(join(home, 'links'));
      for (const directory of ['.ssh/deep', 'Library', '.local']) {
        mkdirSync(join(home, directory), { recursive: true });
      }
      for (const [alias, place] of Object.entries(places)) {
        symlinkSync(join(home, place), join(home, 'links', alias));
      }
      const launch = createLaunch(deps);
      for (const alias of Object.keys(places)) {
        refuses(
          () => launch(record({ project: alias, cwd: join(home, 'scratch') })),
          /^프로젝트의 추가 쓰기 디렉터리가 보호된 경로와 겹칩니다\.$/,
        );
      }
    });

    it('refuses an extra writable directory around the bridge also when the bridge is reached through a link', () => {
      // The configuration of the account lives in a repository of dotfiles, linked into place.
      const { home, deps } = machine({
        dotted: { path: '~/scratch', allowWrite: ['~/dotfiles'] },
        beside: { path: '~/scratch', allowWrite: ['~/dotfiles/notes'] },
      });
      mkdirSync(join(home, 'dotfiles', 'config'), { recursive: true });
      symlinkSync(join(home, 'dotfiles', 'config'), join(home, '.config'));
      const launch = createLaunch(deps);
      refuses(
        () => launch(record({ project: 'dotted', cwd: join(home, 'scratch') })),
        /^프로젝트의 추가 쓰기 디렉터리가 보호된 경로와 겹칩니다\.$/,
      );
      assert.deepEqual(launch(record({ project: 'beside', cwd: join(home, 'scratch') })).fence.allowWrite, [
        join(home, 'dotfiles', 'notes'),
      ]);
    });

    it('refuses a session whose extra writable directory cannot be resolved', () => {
      const { home, deps } = machine({ lost: { path: '~/scratch', allowWrite: ['~/loop/cache'] } });
      symlinkSync('loop', join(home, 'loop'));
      refuses(
        () => createLaunch(deps)(record({ project: 'lost', cwd: join(home, 'scratch') })),
        /^프로젝트의 추가 쓰기 디렉터리의 경로를 확인할 수 없습니다\.$/,
      );
    });
  });

  describe('createJudge', () => {
    it('judges with the policy, the file system of this machine and what the machine can do', () => {
      const { home, deps } = machine();
      const fence = createLaunch(deps)(record({ project: 'scratch', cwd: join(home, 'scratch') })).fence;
      const judge = createJudge(deps.io);
      const command = (fields: Partial<PermissionRequest>): PermissionRequest => ({
        id: 'r1',
        kind: 'command',
        tool: 'Bash',
        summary: 'run',
        detail: 'npm test',
        command: 'npm test',
        escalation: false,
        ...fields,
      });
      assert.deepEqual(judge('ask', command({}), fence, true), { verdict: 'ask', rule: 'command' });
      assert.deepEqual(judge('auto', command({}), fence, true), { verdict: 'allow', rule: 'command-auto' });
      assert.deepEqual(judge('auto', command({ escalation: true }), fence, true), {
        verdict: 'ask',
        rule: 'escalation',
      });
      assert.deepEqual(judge('auto', command({ escalation: true }), fence, false), {
        verdict: 'deny',
        rule: 'escalation-unavailable',
      });
      const read: PermissionRequest = {
        id: 'r2',
        kind: 'read',
        tool: 'Read',
        summary: 'read',
        detail: 'read',
        paths: [join(home, '.ssh', 'id_ed25519')],
        escalation: false,
      };
      assert.deepEqual(judge('auto', read, fence, true), { verdict: 'deny', rule: 'protected-path' });
    });

    describe('once a directory of the session leads somewhere else', () => {
      /** A session of a project with an extra writable directory, and requests for a place that is no part of it. */
      const session = () => {
        const { home, deps } = machine({
          cached: { path: '~/work/site', allowWrite: ['~/cache', '~/later'] },
        });
        mkdirSync(join(home, 'cache'));
        mkdirSync(join(home, 'elsewhere'));
        writeFileSync(join(home, 'elsewhere', 'notes.txt'), 'no part of the project\n');
        const fence = createLaunch(deps)(
          record({ project: 'cached', cwd: join(home, 'work', 'site') }),
        ).fence;
        const judge = createJudge(deps.io);
        const outside = join(home, 'elsewhere', 'notes.txt');
        const request = (fields: Partial<PermissionRequest>): PermissionRequest => ({
          id: 'r1',
          kind: 'read',
          tool: 'Read',
          summary: 'a request',
          detail: 'a request',
          escalation: false,
          ...fields,
        });
        const read = request({ paths: [outside] });
        const edit = request({ kind: 'edit', tool: 'Write', paths: [outside] });
        return { home, fence, judge, request, read, edit };
      };
      const UNJUDGED = { verdict: 'deny', rule: 'path-unresolvable' };

      it('asks about a place outside the session while its directories are where they were', () => {
        const { home, fence, judge, request, read, edit } = session();
        assert.deepEqual(judge('ask', read, fence, true), { verdict: 'ask', rule: 'read-outside' });
        assert.deepEqual(judge('auto', edit, fence, true), { verdict: 'ask', rule: 'edit-outside' });
        // A directory that is made where the fence says, after the session was opened, changes nothing.
        mkdirSync(join(home, 'later'));
        const later = request({ kind: 'edit', tool: 'Write', paths: [join(home, 'later', 'a.txt')] });
        assert.deepEqual(judge('auto', later, fence, true), { verdict: 'allow', rule: 'edit-auto' });
        assert.deepEqual(judge('auto', edit, fence, true), { verdict: 'ask', rule: 'edit-outside' });
      });

      it('judges nothing once the working directory is a link to another place', () => {
        const { home, fence, judge, request, read, edit } = session();
        renameSync(join(home, 'work', 'site'), join(home, 'work', 'site-before'));
        symlinkSync(join(home, 'elsewhere'), join(home, 'work', 'site'));
        const all = [
          read,
          edit,
          request({ paths: [join(home, 'work', 'site', 'notes.txt')] }),
          request({ kind: 'command', tool: 'Bash', command: 'npm test' }),
          request({ kind: 'network', tool: 'SandboxNetworkAccess', host: 'example.com' }),
          request({ kind: 'other', tool: 'Unknown' }),
        ];
        for (const mode of ['ask', 'auto'] as const) {
          for (const each of all) assert.deepEqual(judge(mode, each, fence, true), UNJUDGED);
        }
        // Back in its place, the directory is the inside of the session again.
        rmSync(join(home, 'work', 'site'));
        renameSync(join(home, 'work', 'site-before'), join(home, 'work', 'site'));
        assert.deepEqual(judge('ask', read, fence, true), { verdict: 'ask', rule: 'read-outside' });
        assert.deepEqual(
          judge('ask', request({ paths: [join(home, 'work', 'site', 'notes.txt')] }), fence, true),
          { verdict: 'allow', rule: 'read-in-cwd' },
        );
      });

      it('judges nothing once an extra writable directory is a link to another place, also one that was made as a link', () => {
        const { home, fence, judge, read, edit } = session();
        rmSync(join(home, 'cache'), { recursive: true });
        symlinkSync(join(home, 'elsewhere'), join(home, 'cache'));
        assert.deepEqual(judge('auto', edit, fence, true), UNJUDGED);
        assert.deepEqual(judge('ask', read, fence, true), UNJUDGED);
        rmSync(join(home, 'cache'));
        assert.deepEqual(judge('auto', edit, fence, true), { verdict: 'ask', rule: 'edit-outside' });
        // The directory that did not exist when the session was opened comes into being as a link.
        symlinkSync(join(home, 'elsewhere'), join(home, 'later'));
        assert.deepEqual(judge('auto', edit, fence, true), UNJUDGED);
      });

      it('judges nothing once a directory of the session is a link to a directory above it', () => {
        const { home, fence, judge, request, edit } = session();
        // The place the link leads to holds the place of the link: everything in the home directory would be inside.
        rmSync(join(home, 'cache'), { recursive: true });
        symlinkSync(home, join(home, 'cache'));
        assert.deepEqual(judge('auto', edit, fence, true), UNJUDGED);
        rmSync(join(home, 'cache'));
        renameSync(join(home, 'work', 'site'), join(home, 'work', 'site-before'));
        symlinkSync(join(home, 'work'), join(home, 'work', 'site'));
        const beside = request({ paths: [join(home, 'work', 'site-before', 'notes.txt')] });
        assert.deepEqual(judge('ask', beside, fence, true), UNJUDGED);
      });

      it('judges nothing when a directory of the session cannot be resolved', () => {
        const { home, fence, judge, read } = session();
        rmSync(join(home, 'cache'), { recursive: true });
        symlinkSync('cache', join(home, 'cache'));
        assert.deepEqual(judge('ask', read, fence, true), UNJUDGED);
        assert.deepEqual(judge('ask', read, { ...fence, allowWrite: [] }, true), {
          verdict: 'ask',
          rule: 'read-outside',
        });
        assert.deepEqual(judge('ask', read, { ...fence, cwd: 'work/site', allowWrite: [] }, true), UNJUDGED);
      });
    });
  });
});
