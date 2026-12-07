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

import { createClaudeDriver } from '../../src/adapters/claude.ts';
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
import { agentInstructions } from '../../src/core/instructions.ts';
import type { PathIo } from '../../src/core/paths.ts';
import { inPlace } from '../../src/core/paths.ts';
import type { PermissionRequest, SessionRecord } from '../../src/core/types.ts';
import type { Logger } from '../../src/ports.ts';

const quiet: Logger = { info: () => {}, warn: () => {}, error: () => {} };

/** Assembled at run time: no token-shaped literal in this file. */
const FAKE_KEY = ['not', 'a', 'real', 'bedrock', 'key'].join('-');

/** What the owner is told about a working directory whose path goes through a link. */
const LINKED = /^프로젝트 디렉터리의 경로가 심볼릭 링크를 거칩니다\. 실제 경로를 적어 주세요\.$/;

/** What the owner is told about an extra writable directory whose path goes through a link. */
const LINKED_WRITE =
  /^프로젝트의 추가 쓰기 디렉터리의 경로가 심볼릭 링크를 거칩니다\. 실제 경로를 적어 주세요\.$/;

/** What the owner is told about an extra writable directory that lies in a protected path or around one. */
const OVERLAPS = /^프로젝트의 추가 쓰기 디렉터리가 보호된 경로와 겹칩니다\.$/;

/** The home directory of the volume in memory. */
const VOLUME_HOME = '/Users/you';

/** The same name in its composed and in its decomposed spelling. */
const COMPOSED = '사이트'.normalize('NFC');
const DECOMPOSED = COMPOSED.normalize('NFD');

/**
 * A volume in memory, for what the volume this test runs on may not show: directories in the
 * spelling the volume stores, and links by the place they lead to. Like a real volume it finds a
 * name in either Unicode spelling, and in any case when it ignores case, and answers in the
 * spelling it stored.
 */
function volume(options: {
  directories: readonly string[];
  links?: Readonly<Record<string, string>>;
  caseInsensitive: boolean;
}): { io: PathIo; isDirectory: (path: string) => boolean } {
  const key = (path: string): string => {
    const composed = path.normalize('NFC');
    return options.caseInsensitive ? composed.toLowerCase() : composed;
  };
  const stored = new Map<string, string>();
  for (const directory of [VOLUME_HOME, ...options.directories]) {
    const segments = directory.split('/').filter((segment) => segment !== '');
    for (let depth = 1; depth <= segments.length; depth += 1) {
      const ancestor = `/${segments.slice(0, depth).join('/')}`;
      stored.set(key(ancestor), ancestor);
    }
  }
  const targets = new Map(Object.entries(options.links ?? {}).map(([link, target]) => [key(link), target]));
  return {
    io: {
      home: VOLUME_HOME,
      caseInsensitive: options.caseInsensitive,
      realpath: (path) => targets.get(key(path)) ?? stored.get(key(path)),
    },
    isDirectory: (path) => stored.has(key(path)),
  };
}

/**
 * How a path of the configuration stands to a volume: what the volume holds, and what a
 * directory under that path is. It is `real` at the place the volume stores it under, it is
 * reached `through a link`, or the volume holds `nothing` under that name.
 */
const SPELLINGS: readonly {
  name: string;
  written: string;
  directories: readonly string[];
  links?: Readonly<Record<string, string>>;
  caseInsensitive: boolean;
  is: { real: string } | 'through a link' | 'nothing';
}[] = [
  {
    name: 'a path in the spelling the volume stores',
    written: '/Users/you/Work/Site',
    directories: ['/Users/you/Work/Site'],
    caseInsensitive: false,
    is: { real: '/Users/you/Work/Site' },
  },
  {
    name: 'a path that differs from the stored name only in case, on a volume that ignores case',
    written: '/Users/you/Work/Site',
    directories: ['/Users/you/work/site'],
    caseInsensitive: true,
    is: { real: '/Users/you/work/site' },
  },
  {
    name: 'a path that differs from a stored name only in case, on a volume that does not ignore case',
    written: '/Users/you/Work/Site',
    directories: ['/Users/you/work/site'],
    caseInsensitive: false,
    is: 'nothing',
  },
  {
    name: 'a path that differs only in case from where a link leads, on a volume that does not ignore case',
    written: '/Users/you/Work/site',
    directories: ['/Users/you/work/site'],
    links: { '/Users/you/Work': '/Users/you/work' },
    caseInsensitive: false,
    is: 'through a link',
  },
  {
    name: 'a path through a link to a directory of another name, on a volume that ignores case',
    written: '/Users/you/Work/site',
    directories: ['/Users/you/elsewhere/site'],
    links: { '/Users/you/work': '/Users/you/elsewhere' },
    caseInsensitive: true,
    is: 'through a link',
  },
  {
    name: 'a decomposed path where the volume stores the composed name',
    written: `/Users/you/${DECOMPOSED}`,
    directories: [`/Users/you/${COMPOSED}`],
    caseInsensitive: false,
    is: { real: `/Users/you/${COMPOSED}` },
  },
  {
    name: 'a composed path where the volume stores the decomposed name',
    written: `/Users/you/${COMPOSED}`,
    directories: [`/Users/you/${DECOMPOSED}`],
    caseInsensitive: true,
    is: { real: `/Users/you/${COMPOSED}` },
  },
  {
    name: 'a path through a link whose name is the decomposed spelling of another directory',
    written: `/Users/you/${DECOMPOSED}/src`,
    directories: ['/Users/you/elsewhere/src'],
    links: { [`/Users/you/${COMPOSED}`]: '/Users/you/elsewhere' },
    caseInsensitive: false,
    is: 'through a link',
  },
];

describe('launch', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  /** A home directory with two projects, and a symbolic link that leads to one of them. */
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
        projects: { scratch: { path: '~/scratch' }, site: { path: '~/work/site' }, ...projects },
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

  /**
   * A machine whose home directory is reached through a symbolic link. What the configuration
   * calls the home directory, and with it every protected path, is one name; `real` is where the
   * home directory is, and `above` the directory that holds it. A path below `above` goes
   * through no link, and nothing in what the configuration reads tells that it is the home directory.
   */
  const linkedHome = (
    projects: (real: string, above: string) => Record<string, unknown>,
  ): { real: string; above: string; home: string; deps: LaunchDeps } => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-launch-')));
    roots.push(root);
    const above = join(root, 'disk');
    const real = join(above, 'home');
    mkdirSync(join(real, 'scratch'), { recursive: true });
    mkdirSync(join(root, 'named'));
    const home = join(root, 'named', 'home');
    symlinkSync(real, home);
    const config = parseConfig(
      {
        machine: { name: 'mbp' },
        slack: { teamId: 'T0000000001', ownerUserId: 'U0000000001' },
        defaults: { agent: 'claude', project: 'scratch' },
        projects: { scratch: { path: join(real, 'scratch') }, ...projects(real, above) },
        agents: { claude: { model: 'claude-test-model', region: 'us-east-1' } },
      },
      { home },
    );
    const deps: LaunchDeps = {
      config,
      env: { home },
      io: createPathIo({ home }),
      base: { path: '/usr/bin:/bin', home, tmpdir: join(home, 'tmp') },
      agentSecrets: {},
      logger: quiet,
    };
    return { real, above, home, deps };
  };

  /** A machine on the volume in memory, with one project and what that project is configured with. */
  const onVolume = (
    row: (typeof SPELLINGS)[number],
    project: Record<string, unknown>,
    directories: readonly string[] = [],
  ): LaunchDeps => {
    const { io, isDirectory } = volume({
      directories: [...row.directories, ...directories],
      ...(row.links === undefined ? {} : { links: row.links }),
      caseInsensitive: row.caseInsensitive,
    });
    const config = parseConfig(
      {
        machine: { name: 'mbp' },
        slack: { teamId: 'T0000000001', ownerUserId: 'U0000000001' },
        defaults: { agent: 'claude', project: 'project' },
        // No instruction file is looked for: the project is on no disk.
        projects: { project: { instructions: false, ...project } },
        agents: { claude: { model: 'claude-test-model', region: 'us-east-1' } },
      },
      { home: VOLUME_HOME },
    );
    return {
      config,
      env: { home: VOLUME_HOME },
      io,
      base: { path: '/usr/bin:/bin', home: VOLUME_HOME, tmpdir: '/tmp/tester' },
      agentSecrets: {},
      logger: quiet,
      isDirectory,
    };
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

    it('opens a project at the directory the configuration names', () => {
      const { home, deps } = machine();
      const projects = createProjects(deps);
      assert.deepEqual(projects.open('scratch'), { cwd: join(home, 'scratch') });
      assert.deepEqual(projects.open('site'), { cwd: join(home, 'work', 'site') });
    });

    describe('takes a project directory only where the configuration says it is', () => {
      it('refuses a path that is a symbolic link, wherever the link leads', () => {
        const { home, deps } = machine({
          linked: { path: '~/site-link' },
          tohome: { path: '~/links/home' },
          above: { path: '~/links/above' },
          keys: { path: '~/links/keys' },
          conf: { path: '~/links/conf' },
          nowhere: { path: '~/links/nowhere' },
          notes: { path: '~/links/notes' },
        });
        mkdirSync(join(home, 'links'));
        mkdirSync(join(home, '.ssh'));
        mkdirSync(join(home, '.config', 'slack-agent-bridge'), { recursive: true });
        writeFileSync(join(home, 'notes.txt'), 'x');
        symlinkSync(home, join(home, 'links', 'home'));
        symlinkSync(join(home, '..'), join(home, 'links', 'above'));
        symlinkSync(join(home, '.ssh'), join(home, 'links', 'keys'));
        symlinkSync(join(home, '.config'), join(home, 'links', 'conf'));
        symlinkSync(join(home, 'not-there'), join(home, 'links', 'nowhere'));
        symlinkSync(join(home, 'notes.txt'), join(home, 'links', 'notes'));
        const projects = createProjects(deps);
        // A link to a directory that would make a fine project is refused like every other one.
        for (const alias of ['linked', 'tohome', 'above', 'keys', 'conf', 'nowhere', 'notes']) {
          refuses(() => projects.open(alias), LINKED);
        }
        assert.deepEqual(projects.open('site'), { cwd: join(home, 'work', 'site') });
      });

      it('refuses a path that goes through a link in a directory above it', () => {
        const { home, deps } = machine({
          below: { path: '~/site-link/src' },
          deep: { path: '~/links/work/site/src' },
          later: { path: '~/site-link/not-made-yet' },
          direct: { path: '~/work/site/src' },
        });
        mkdirSync(join(home, 'work', 'site', 'src'));
        mkdirSync(join(home, 'links'));
        symlinkSync(join(home, 'work'), join(home, 'links', 'work'));
        const projects = createProjects(deps);
        for (const alias of ['below', 'deep', 'later']) refuses(() => projects.open(alias), LINKED);
        assert.deepEqual(projects.open('direct'), { cwd: join(home, 'work', 'site', 'src') });
      });

      it('takes a path as a configuration may write it: with "~", a "." segment or a slash at its end', () => {
        const { home, deps } = machine();
        // Not as parseConfig returns it, which has made every path absolute and tidy.
        const written = { path: '~/work/./site/', allowWrite: ['~/./scratch//'], instructions: true };
        const config = { ...deps.config, projects: { ...deps.config.projects, written } };
        const cwd = join(home, 'work', 'site');
        assert.deepEqual(createProjects({ ...deps, config }).open('written'), { cwd });
        assert.deepEqual(
          createLaunch({ ...deps, config })(record({ project: 'written', cwd })).fence.allowWrite,
          [join(home, 'scratch')],
        );
      });

      it('refuses a path under "~" when the home directory itself is reached through a link', () => {
        const { real, deps } = linkedHome(() => ({ tilde: { path: '~/scratch' } }));
        const projects = createProjects(deps);
        refuses(() => projects.open('tilde'), LINKED);
        // The same directory by its real path is the place the configuration names.
        assert.deepEqual(projects.open('scratch'), { cwd: join(real, 'scratch') });
      });

      for (const row of SPELLINGS) {
        it(`${typeof row.is === 'string' ? 'refuses' : 'opens'} ${row.name}`, () => {
          const projects = createProjects(onVolume(row, { path: row.written }));
          if (row.is === 'through a link') refuses(() => projects.open('project'), LINKED);
          // On such a volume the name is that of another directory, which is not there.
          else if (row.is === 'nothing')
            refuses(() => projects.open('project'), /없거나 디렉터리가 아닙니다/);
          else assert.deepEqual(projects.open('project'), { cwd: row.is.real });
        });
      }

      it('refuses a directory that was replaced by a link after a session was opened in it', () => {
        const { home, deps } = machine();
        mkdirSync(join(home, 'elsewhere'));
        const projects = createProjects(deps);
        const launch = createLaunch(deps);
        const { cwd } = projects.open('site');
        const session = record({ project: 'site', cwd });
        assert.equal(launch(session).fence.cwd, join(home, 'work', 'site'));

        // What a sandboxed command can do to the directory it may write: remove it, and put a
        // link to another directory in its place.
        rmSync(join(home, 'work', 'site'), { recursive: true });
        symlinkSync(join(home, 'elsewhere'), join(home, 'work', 'site'));
        refuses(() => projects.open('site'), LINKED);
        refuses(() => launch(session), LINKED);
        refuses(() => launch(record({ project: 'site', cwd: join(home, 'elsewhere') })), LINKED);

        // A directory in its place again is the project again.
        rmSync(join(home, 'work', 'site'));
        mkdirSync(join(home, 'work', 'site'));
        assert.deepEqual(projects.open('site'), { cwd });
        assert.equal(launch(session).fence.cwd, cwd);
      });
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

    it('refuses the home directory, a directory above it, a protected path and a directory around the bridge, where they really are', () => {
      // The configuration knows the home directory by a name that is a link: by their real
      // paths, these directories are nothing it refuses as it is written.
      const { real, deps } = linkedHome((realHome, above) => ({
        direct: { path: realHome },
        above: { path: above },
        keys: { path: join(realHome, '.ssh', 'keys') },
        conf: { path: join(realHome, '.config') },
      }));
      mkdirSync(join(real, '.ssh', 'keys'), { recursive: true });
      mkdirSync(join(real, '.config', 'slack-agent-bridge'), { recursive: true });
      const projects = createProjects(deps);
      refuses(() => projects.open('direct'), /홈 디렉터리/);
      refuses(() => projects.open('above'), /홈 디렉터리/);
      refuses(() => projects.open('keys'), /보호된 경로/);
      refuses(() => projects.open('conf'), /브리지의 설정·상태 디렉터리/);
      assert.deepEqual(projects.open('scratch'), { cwd: join(real, 'scratch') });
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

    it('refuses a project where it is named when a session could not be opened for one of its extra writable directories', () => {
      const { home, deps } = machine({
        linked: { path: '~/scratch', allowWrite: ['~/site-link'] },
        dotted: { path: '~/scratch', allowWrite: ['~/dotfiles'] },
        lost: { path: '~/scratch', allowWrite: ['~/loop/cache'] },
        fine: { path: '~/scratch', allowWrite: ['~/work', '~/not-made-yet'] },
      });
      mkdirSync(join(home, 'dotfiles', 'config'), { recursive: true });
      symlinkSync(join(home, 'dotfiles', 'config'), join(home, '.config'));
      symlinkSync('loop', join(home, 'loop'));
      const projects = createProjects(deps);
      const launch = createLaunch(deps);
      const sentences: readonly (readonly [string, RegExp])[] = [
        ['linked', LINKED_WRITE],
        ['dotted', OVERLAPS],
        ['lost', /^프로젝트의 추가 쓰기 디렉터리의 경로를 확인할 수 없습니다\.$/],
      ];
      for (const [alias, sentence] of sentences) {
        refuses(() => projects.open(alias), sentence);
        // The sentence is the one a session of the project would be refused with.
        refuses(() => launch(record({ project: alias, cwd: join(home, 'scratch') })), sentence);
      }
      assert.deepEqual(projects.open('fine'), { cwd: join(home, 'scratch') });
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
        linked: { path: '~/site-link' },
        wide: { path: '~/wide', allowWrite: ['~/dotfiles'] },
        lost: { path: '~/wide', allowWrite: ['~/loop'] },
        through: { path: '~/wide', allowWrite: ['~/site-link'] },
      });
      mkdirSync(join(home, 'wide'));
      mkdirSync(join(home, 'dotfiles', 'config'), { recursive: true });
      symlinkSync(join(home, 'dotfiles', 'config'), join(home, '.config'));
      symlinkSync('loop', join(home, 'loop'));
      // Where the home directory is known by a link, the places no project may be are reached
      // by their real paths.
      const other = linkedHome((real, above) => ({
        direct: { path: real },
        above: { path: above },
        keys: { path: join(real, '.ssh') },
        conf: { path: join(real, '.config') },
      }));
      mkdirSync(join(other.real, '.ssh'));
      mkdirSync(join(other.real, '.config', 'slack-agent-bridge'), { recursive: true });
      const projects = createProjects(deps);
      const elsewhere = createProjects(other.deps);
      const launch = createLaunch(deps);
      const refusals: (() => unknown)[] = [
        ...['missing', 'gone', 'loop', 'linked'].map((alias) => () => projects.open(alias)),
        ...['direct', 'above', 'keys', 'conf'].map((alias) => () => elsewhere.open(alias)),
        () => launch(record({ project: 'missing', cwd: join(home, 'scratch') })),
        () => launch(record({ project: 'site', cwd: join(home, 'scratch') })),
        () => launch(record({ project: 'scratch', cwd: join(home, 'scratch'), agent: 'codex' })),
        () => launch(record({ project: 'wide', cwd: join(home, 'wide') })),
        () => launch(record({ project: 'lost', cwd: join(home, 'wide') })),
        () => launch(record({ project: 'through', cwd: join(home, 'wide') })),
        () => agentEnvironment(deps.base, 'codex', 'us-east-1', {}),
        // Last: from here on no protected path of this home directory can be resolved.
        () => {
          symlinkSync('.aws', join(home, '.aws'));
          return projects.open('scratch');
        },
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
      assert.equal(said.size, 14, 'every reason has a sentence of its own');
      for (const sentence of said) {
        assert.match(sentence, /^[가-힣][^\n/]{5,80}\.$/u);
        for (const place of [home, other.home, other.real]) assert.equal(sentence.includes(place), false);
        for (const value of [
          'gone',
          'loop',
          'linked',
          'direct',
          'above',
          'keys',
          'conf',
          'wide',
          'lost',
          'through',
          'dotfiles',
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
        ['DISCORD_BOT_TOKEN', /refusing to pass DISCORD_BOT_TOKEN/],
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

    it('tells the agent what the commands of the operating system it runs on can do', () => {
      const { home, deps } = machine();
      const session = record({ project: 'scratch', cwd: join(home, 'scratch') });
      const instructionsOn = (platform?: NodeJS.Platform): string =>
        createLaunch(platform === undefined ? deps : { ...deps, platform })(session).instructions;
      // [the operating system, whether it is the one on which no command leaves the sandbox
      // and commands see names that the sandbox covers]
      const systems: [NodeJS.Platform, boolean][] = [
        ['darwin', false],
        ['linux', true],
        // Where nothing was measured the agent is told what it is told on macOS.
        ['freebsd', false],
      ];
      for (const [platform, linux] of systems) {
        const text = instructionsOn(platform);
        assert.equal(
          text,
          agentInstructions({
            machine: 'mbp',
            commandsLeaveSandbox: !linux,
            commandsSeeCoveredNames: linux,
          }),
          platform,
        );
        // The agent is told to ask for a run outside the sandbox exactly where one can be had:
        // where the driver of the agent says that an approved command leaves the sandbox.
        const driver = createClaudeDriver(
          { isProtected: () => false, logger: quiet, claudeConfigDir: join(home, 'claude-config') },
          { platform },
        );
        assert.equal(driver.unsandboxed, !linux, platform);
        assert.equal(
          text.includes('ask to run that command outside the sandbox'),
          driver.unsandboxed,
          platform,
        );
        assert.equal(text.includes('outside the sandbox'), driver.unsandboxed, platform);
        assert.equal(text.includes('the owner, who has to run that command themselves'), linux, platform);
        assert.equal(text.includes('"git add -A" and "git add ." fail in a command'), linux, platform);
      }
      assert.notEqual(instructionsOn('linux'), instructionsOn('darwin'));
      // The operating system of this process decides when nothing else is said.
      assert.equal(instructionsOn(), instructionsOn(process.platform));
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

    it('refuses a session as one whose project is not in the configuration exactly when `createProjects` does not list its alias, whatever else its record says', () => {
      const { home, deps } = machine();
      const { aliases } = createProjects(deps);
      const launch = createLaunch(deps);
      const notConfigured = /^설정에 없는 프로젝트입니다\.$/;
      /** The sentence a session is refused with; nothing for one that is opened. */
      const refusal = (fields: Partial<SessionRecord>): string => {
        try {
          launch(record(fields));
        } catch (error) {
          assert.ok(error instanceof LaunchError, String(error));
          return error.message;
        }
        return '';
      };
      /** What else can be wrong with a record: a directory that is no longer the project's, and an agent that is not configured. */
      const records: readonly Partial<SessionRecord>[] = [
        { cwd: join(home, 'work', 'site') },
        { cwd: join(home, 'scratch') },
        { cwd: '/nowhere' },
        { cwd: join(home, 'scratch'), agent: 'codex' },
      ];

      assert.deepEqual([...aliases].sort(), ['scratch', 'site']);
      // An alias on the list is never refused for that, also where the session cannot be opened.
      for (const project of aliases) {
        for (const fields of records) {
          assert.doesNotMatch(refusal({ project, ...fields }), notConfigured, project);
        }
      }
      assert.equal(refusal({ project: 'site', cwd: join(home, 'work', 'site') }), '');
      // A session that names no project runs in the default one, which the configuration holds.
      for (const fields of records) assert.doesNotMatch(refusal(fields), notConfigured);

      // An alias that is not on the list is refused for that, before anything else is looked at:
      // one that was removed, the earlier alias of a project that was renamed, and one that
      // differs from a listed alias in nothing a person would notice.
      for (const project of ['removed', 'website', 'Site', 'site ', 'SCRATCH', 'constructor', 'length']) {
        assert.equal(aliases.includes(project), false, project);
        for (const fields of records) {
          assert.match(refusal({ project, ...fields }), notConfigured, project);
        }
      }
    });

    it('gives the session the extra writable directories of its project at the places the configuration names', () => {
      const { home, deps } = machine({
        cached: { path: '~/scratch', allowWrite: ['~/caches/npm/', '~/caches/later', '~/work'] },
      });
      mkdirSync(join(home, 'caches', 'npm'), { recursive: true });
      const launch = createLaunch(deps)(record({ project: 'cached', cwd: join(home, 'scratch') }));
      // A directory that is still to be made is kept as it is written.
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

    it('refuses a session whose extra writable directory is reached through a link, wherever the link leads', () => {
      const places: Readonly<Record<string, string>> = {
        cache: 'caches/npm',
        tohome: '.',
        above: '..',
        keys: '.ssh',
        inkeys: '.ssh/deep',
        library: 'Library',
        state: '.local',
        nowhere: 'not-there',
      };
      const { home, deps } = machine({
        ...Object.fromEntries(
          Object.keys(places).map((alias) => [
            alias,
            { path: '~/scratch', allowWrite: ['~/caches', `~/links/${alias}`] },
          ]),
        ),
        // A link in a directory above the entry, also above an entry that is still to be made.
        below: { path: '~/scratch', allowWrite: ['~/links/cache/modules'] },
        later: { path: '~/scratch', allowWrite: ['~/links/cache/not-made-yet'] },
        // Every entry is looked at: the link is the first of them, or stands between two others.
        first: { path: '~/scratch', allowWrite: ['~/links/cache', '~/caches'] },
        between: { path: '~/scratch', allowWrite: ['~/caches', '~/links/cache', '~/work'] },
        direct: { path: '~/scratch', allowWrite: ['~/caches/npm/modules', '~/caches/npm/not-made-yet'] },
      });
      mkdirSync(join(home, 'links'));
      for (const directory of ['caches/npm/modules', '.ssh/deep', 'Library', '.local']) {
        mkdirSync(join(home, directory), { recursive: true });
      }
      for (const [alias, place] of Object.entries(places)) {
        symlinkSync(join(home, place), join(home, 'links', alias));
      }
      const launch = createLaunch(deps);
      const projects = createProjects(deps);
      // A link to a directory that would make a fine cache is refused like every other one.
      for (const alias of [...Object.keys(places), 'below', 'later', 'first', 'between']) {
        refuses(() => launch(record({ project: alias, cwd: join(home, 'scratch') })), LINKED_WRITE);
        refuses(() => projects.open(alias), LINKED_WRITE);
      }
      assert.deepEqual(launch(record({ project: 'direct', cwd: join(home, 'scratch') })).fence.allowWrite, [
        join(home, 'caches', 'npm', 'modules'),
        join(home, 'caches', 'npm', 'not-made-yet'),
      ]);
    });

    it('refuses a session whose extra writable directory is the home directory, lies above it, in a protected path or around one, where they really are', () => {
      const places: Readonly<Record<string, string>> = {
        tohome: '.',
        above: '..',
        keys: '.ssh',
        inkeys: '.ssh/deep',
        library: 'Library',
        state: '.local',
      };
      // The configuration knows the home directory by a name that is a link: by their real
      // paths, these directories are nothing it refuses as it is written.
      const { real, deps } = linkedHome((realHome) =>
        Object.fromEntries(
          Object.entries(places).map(([alias, place]) => [
            alias,
            {
              path: join(realHome, 'scratch'),
              allowWrite: [join(realHome, 'caches'), join(realHome, place)],
            },
          ]),
        ),
      );
      for (const directory of ['.ssh/deep', 'Library', '.local']) {
        mkdirSync(join(real, directory), { recursive: true });
      }
      const launch = createLaunch(deps);
      for (const alias of Object.keys(places)) {
        refuses(() => launch(record({ project: alias, cwd: join(real, 'scratch') })), OVERLAPS);
      }
      assert.deepEqual(
        launch(record({ project: 'scratch', cwd: join(real, 'scratch') })).fence.allowWrite,
        [],
      );
    });

    for (const row of SPELLINGS) {
      const takes = row.is !== 'through a link';
      it(`${takes ? 'takes' : 'refuses'} an extra writable directory under ${row.name}`, () => {
        const cwd = '/Users/you/project';
        const deps = onVolume(row, { path: cwd, allowWrite: [row.written] }, [cwd]);
        const open = (): string[] => createLaunch(deps)(record({ project: 'project', cwd })).fence.allowWrite;
        if (row.is === 'through a link') refuses(open, LINKED_WRITE);
        // On such a volume the name is that of another directory, which is still to be made.
        else if (row.is === 'nothing') assert.deepEqual(open(), [row.written]);
        else assert.deepEqual(open(), [row.is.real]);
      });
    }

    it('refuses a session once an extra writable directory of its project was replaced by a link', () => {
      const { home, deps } = machine({ cached: { path: '~/work/site', allowWrite: ['~/cache'] } });
      mkdirSync(join(home, 'cache'));
      mkdirSync(join(home, 'elsewhere'));
      const projects = createProjects(deps);
      const launch = createLaunch(deps);
      const session = record({ project: 'cached', cwd: projects.open('cached').cwd });
      assert.deepEqual(launch(session).fence.allowWrite, [join(home, 'cache')]);

      // What a sandboxed command can do to a directory it may write: remove it, and put a link
      // to another directory in its place.
      rmSync(join(home, 'cache'), { recursive: true });
      symlinkSync(join(home, 'elsewhere'), join(home, 'cache'));
      refuses(() => launch(session), LINKED_WRITE);
      refuses(() => projects.open('cached'), LINKED_WRITE);

      rmSync(join(home, 'cache'));
      assert.deepEqual(launch(session).fence.allowWrite, [join(home, 'cache')]);
      assert.deepEqual(projects.open('cached'), { cwd: join(home, 'work', 'site') });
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
        return { home, fence, judge, request, read, edit, io: deps.io };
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

      it('judges nothing once the working directory is gone, and judges again when it is back', () => {
        const { home, fence, judge, request, read, edit, io } = session();
        const inside = request({ paths: [join(home, 'work', 'site', 'notes.txt')] });
        assert.deepEqual(judge('ask', inside, fence, true), { verdict: 'allow', rule: 'read-in-cwd' });
        renameSync(join(home, 'work', 'site'), join(home, 'work', 'site-before'));
        const all = [
          read,
          edit,
          inside,
          request({ kind: 'edit', tool: 'Write', paths: [join(home, 'work', 'site', 'new.txt')] }),
          request({ kind: 'command', tool: 'Bash', command: 'npm test' }),
          request({ kind: 'command', tool: 'Bash', command: 'ls' }),
          request({ kind: 'network', tool: 'SandboxNetworkAccess', host: 'example.com' }),
          request({ kind: 'other', tool: 'Unknown' }),
        ];
        for (const mode of ['ask', 'auto'] as const) {
          for (const each of all) assert.deepEqual(judge(mode, each, fence, true), UNJUDGED);
        }
        // Back in its place, the directory is the inside of the session again.
        renameSync(join(home, 'work', 'site-before'), join(home, 'work', 'site'));
        assert.deepEqual(judge('ask', inside, fence, true), { verdict: 'allow', rule: 'read-in-cwd' });
        assert.deepEqual(judge('ask', read, fence, true), { verdict: 'ask', rule: 'read-outside' });
        assert.equal(inPlace(fence, io), true);
      });

      it('judges exactly while the one judgement of the core says that the directories are in place', () => {
        const { home, fence, judge, read, io } = session();
        const site = join(home, 'work', 'site');
        const cache = join(home, 'cache');
        /** Ways the directories of the session change, each undone before the next. */
        const changes: [string, () => void, () => void][] = [
          ['nothing changed', () => {}, () => {}],
          [
            'the working directory is gone',
            () => renameSync(site, `${site}-before`),
            () => renameSync(`${site}-before`, site),
          ],
          [
            'a link stands where the working directory was',
            () => {
              renameSync(site, `${site}-before`);
              symlinkSync(join(home, 'elsewhere'), site);
            },
            () => {
              rmSync(site);
              renameSync(`${site}-before`, site);
            },
          ],
          [
            'a link stands where an extra writable directory was',
            () => {
              rmSync(cache, { recursive: true });
              symlinkSync(join(home, 'elsewhere'), cache);
            },
            () => {
              rmSync(cache);
              mkdirSync(cache);
            },
          ],
          [
            'an extra writable directory is gone',
            () => rmSync(cache, { recursive: true }),
            () => mkdirSync(cache),
          ],
        ];
        const judged: [string, boolean, boolean][] = [];
        for (const [name, change, undo] of changes) {
          change();
          const verdict = judge('ask', read, fence, true);
          judged.push([name, inPlace(fence, io), verdict.rule !== 'path-unresolvable']);
          undo();
        }
        assert.deepEqual(judged, [
          ['nothing changed', true, true],
          ['the working directory is gone', false, false],
          ['a link stands where the working directory was', false, false],
          ['a link stands where an extra writable directory was', false, false],
          ['an extra writable directory is gone', true, true],
        ]);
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
