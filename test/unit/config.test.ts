import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import type { Config } from '../../src/config.ts';
import {
  AMBIGUOUS_ALIASES,
  bridgePaths,
  ConfigError,
  configSchema,
  DEFAULT_SECRET_NAMES,
  defaultMaxRunningTurns,
  fenceFor,
  loadSecrets,
  parseConfig,
  protectedPaths,
  RESERVED_ALIASES,
  readConfigFile,
} from '../../src/config.ts';

const HOME = '/Users/you';
const env = { home: HOME };

type Json = Record<string, unknown>;

/** The smallest configuration `parseConfig` accepts. */
function minimal(): Json {
  return {
    machine: { name: 'mbp' },
    slack: { teamId: 'T0000000001', ownerUserId: 'U0000000001', logChannelId: null },
    defaults: { agent: 'claude', project: 'scratch' },
    projects: { scratch: { path: '~/agent-scratch' } },
    agents: { claude: { model: 'test-model', region: 'us-east-1' } },
  };
}

/** A minimal configuration whose only project has the given settings. */
function withProject(project: Json, alias = 'scratch'): Json {
  return { ...minimal(), defaults: { agent: 'claude', project: alias }, projects: { [alias]: project } };
}

function issuesOf(json: unknown, home = HOME): { key: string; message: string }[] {
  try {
    parseConfig(json, { home });
  } catch (error) {
    assert.ok(error instanceof ConfigError, `expected a ConfigError, got ${String(error)}`);
    for (const issue of error.issues) {
      assert.ok(error.message.includes(`${issue.key}: ${issue.message}`), 'the message lists every issue');
    }
    return [...error.issues];
  }
  return [];
}

function assertRejected(json: unknown, key: string, message: RegExp, home = HOME): void {
  const issues = issuesOf(json, home);
  const hit = issues.find((issue) => issue.key === key);
  assert.ok(hit, `expected an issue at ${key}, got ${JSON.stringify(issues)}`);
  assert.match(hit.message, message);
}

// ----------------------------------------------------------------------------- directories

describe('bridgePaths', () => {
  it('places the three directories under the home directory', () => {
    assert.deepEqual(bridgePaths(HOME), {
      configDir: '/Users/you/.config/slack-agent-bridge',
      stateDir: '/Users/you/.local/state/slack-agent-bridge',
      installDir: '/Users/you/.local/share/slack-agent-bridge',
    });
  });

  it('tidies the home directory it is given', () => {
    assert.equal(bridgePaths('/Users/you/').configDir, '/Users/you/.config/slack-agent-bridge');
    assert.equal(bridgePaths('/').configDir, '/.config/slack-agent-bridge');
  });

  it('refuses a home directory that is not absolute', () => {
    for (const home of ['', 'Users/you', '~', './home', '/Users/you/..']) {
      assert.throws(() => bridgePaths(home), /home must be an absolute path/, JSON.stringify(home));
      assert.throws(() => protectedPaths(home), /home must be an absolute path/, JSON.stringify(home));
    }
  });
});

describe('protectedPaths', () => {
  it('lists the bridge directories, credential stores, shell history and browser profiles', () => {
    assert.deepEqual(protectedPaths(HOME), [
      '/Users/you/.config/slack-agent-bridge',
      '/Users/you/.local/state/slack-agent-bridge',
      '/Users/you/.local/share/slack-agent-bridge',
      '/Users/you/.aws',
      '/Users/you/.ssh',
      '/Users/you/.gnupg',
      '/Users/you/.netrc',
      '/Users/you/.npmrc',
      '/Users/you/.config/gh',
      '/Users/you/.claude',
      '/Users/you/.claude.json',
      '/Users/you/.claude.json.backup',
      '/Users/you/.codex',
      '/Users/you/Library/Keychains',
      '/Users/you/.zsh_history',
      '/Users/you/.bash_history',
      '/Users/you/Library/Application Support/Google/Chrome',
      '/Users/you/Library/Application Support/Chromium',
      '/Users/you/Library/Application Support/Microsoft Edge',
      '/Users/you/Library/Application Support/BraveSoftware',
      '/Users/you/Library/Application Support/Firefox',
      '/Users/you/Library/Safari',
      '/Users/you/Library/Cookies',
      '/Users/you/.config/google-chrome',
      '/Users/you/.config/chromium',
      '/Users/you/.config/microsoft-edge',
      '/Users/you/.config/BraveSoftware',
      '/Users/you/.mozilla',
    ]);
  });

  it('holds only plain absolute paths that every consumer can use as they are', () => {
    for (const path of protectedPaths(HOME)) {
      assert.match(path, /^\/Users\/you\/[^*?[\]{}()!\\\n\r]+$/, path);
      assert.equal(path.endsWith('/'), false, path);
      assert.equal(path.split('/').includes('..'), false, path);
    }
    assert.equal(new Set(protectedPaths(HOME)).size, protectedPaths(HOME).length, 'no entry twice');
  });

  it('follows the home directory', () => {
    assert.ok(protectedPaths('/home/you').includes('/home/you/.ssh'));
    assert.ok(protectedPaths('/home/you').every((path) => path.startsWith('/home/you/')));
  });

  it('names env files as secrets wherever they are', () => {
    assert.deepEqual(DEFAULT_SECRET_NAMES, ['.env', '.env.*']);
  });
});

// ----------------------------------------------------------------------------- parseConfig

describe('parseConfig: accepted input', () => {
  it('applies the defaults for limits and notify', () => {
    const config = parseConfig(minimal(), env);
    assert.deepEqual(config.limits, {
      idleCloseSec: 300,
      approvalReminderSec: 600,
      approvalTtlSec: 7200,
      turnTimeoutMin: 60,
      dailyTokenCap: 20_000_000,
    });
    assert.equal(config.limits.maxRunningTurns, undefined);
    assert.deepEqual(config.notify, { mentionAfterSec: 60 });
  });

  it('fills in only the limits that are missing', () => {
    const config = parseConfig(
      { ...minimal(), limits: { maxRunningTurns: 2, idleCloseSec: 1 }, notify: {} },
      env,
    );
    assert.deepEqual(config.limits, {
      maxRunningTurns: 2,
      idleCloseSec: 1,
      approvalReminderSec: 600,
      approvalTtlSec: 7200,
      turnTimeoutMin: 60,
      dailyTokenCap: 20_000_000,
    });
    assert.deepEqual(config.notify, { mentionAfterSec: 60 });
  });

  it('accepts time limits from the smallest to the largest that is allowed', () => {
    const WEEK_SEC = 7 * 24 * 60 * 60;
    const WEEK_MIN = 7 * 24 * 60;
    const DAY_SEC = 24 * 60 * 60;
    const largest = parseConfig(
      {
        ...minimal(),
        limits: {
          idleCloseSec: WEEK_SEC,
          approvalReminderSec: WEEK_SEC,
          approvalTtlSec: WEEK_SEC,
          turnTimeoutMin: WEEK_MIN,
        },
        notify: { mentionAfterSec: DAY_SEC },
      },
      env,
    );
    // Each one is handed to a timer in milliseconds, which holds at most 2^31 - 1.
    const milliseconds = [
      largest.limits.idleCloseSec * 1000,
      largest.limits.approvalReminderSec * 1000,
      largest.limits.approvalTtlSec * 1000,
      largest.limits.turnTimeoutMin * 60 * 1000,
      largest.notify.mentionAfterSec * 1000,
    ];
    for (const ms of milliseconds) assert.ok(ms <= 2 ** 31 - 1, String(ms));
    assert.deepEqual(milliseconds, [604_800_000, 604_800_000, 604_800_000, 604_800_000, 86_400_000]);

    const smallest = parseConfig(
      {
        ...minimal(),
        limits: { idleCloseSec: 1, approvalReminderSec: 1, approvalTtlSec: 1, turnTimeoutMin: 1 },
        notify: { mentionAfterSec: 0 },
      },
      env,
    );
    assert.equal(smallest.limits.idleCloseSec, 1);
    assert.equal(smallest.notify.mentionAfterSec, 0);
  });

  it('adds the instruction file of a project unless the project says no', () => {
    const config = parseConfig(
      {
        ...minimal(),
        projects: {
          scratch: { path: '~/agent-scratch' },
          quiet: { path: '~/quiet', instructions: false },
          loud: { path: '~/loud', instructions: true },
        },
      },
      env,
    );
    assert.equal(config.projects.scratch?.instructions, true, 'the default');
    assert.equal(config.projects.quiet?.instructions, false);
    assert.equal(config.projects.loud?.instructions, true);
  });

  it('treats a missing log channel as none', () => {
    const json = minimal();
    json.slack = { teamId: 'T0000000001', ownerUserId: 'U0000000001' };
    assert.equal(parseConfig(json, env).slack.logChannelId, null);

    json.slack = { teamId: 'T0000000001', ownerUserId: 'W0000000001', logChannelId: 'C0000000002' };
    assert.equal(parseConfig(json, env).slack.logChannelId, 'C0000000002');
  });

  const expansions: { name: string; path: string; home?: string; expected: string }[] = [
    { name: 'a path under "~"', path: '~/agent-scratch', expected: '/Users/you/agent-scratch' },
    { name: 'an absolute path', path: '/srv/work/site', expected: '/srv/work/site' },
    { name: 'a trailing slash', path: '~/agent-scratch/', expected: '/Users/you/agent-scratch' },
    { name: 'repeated slashes and "." segments', path: '~//work/./site', expected: '/Users/you/work/site' },
    {
      name: 'a home directory with a trailing slash',
      path: '~/work',
      home: '/home/you/',
      expected: '/home/you/work',
    },
    { name: 'a name that only starts like a protected one', path: '~/.sshfs', expected: '/Users/you/.sshfs' },
    { name: 'a sibling of a protected path', path: '~/.config/other', expected: '/Users/you/.config/other' },
    {
      name: 'a directory beside the home directory',
      path: '/Users/example/work',
      expected: '/Users/example/work',
    },
  ];

  for (const { name, path, home, expected } of expansions) {
    it(`returns an absolute project path for ${name}`, () => {
      const config = parseConfig(withProject({ path }), { home: home ?? HOME });
      assert.equal(config.projects.scratch?.path, expected);
    });
  }

  it('returns absolute allowWrite entries and keeps the other project settings', () => {
    const config = parseConfig(
      withProject({
        path: '~/work/site',
        network: { allowedDomains: ['registry.npmjs.org', '*.github.com', 'a-b.example.co.uk', '10.0.0.1'] },
        allowWrite: ['~/.npm', '/var/cache/site/', '~/Library/Caches/pip'],
        instructions: false,
      }),
      env,
    );
    assert.deepEqual(config.projects.scratch, {
      path: '/Users/you/work/site',
      network: { allowedDomains: ['registry.npmjs.org', '*.github.com', 'a-b.example.co.uk', '10.0.0.1'] },
      allowWrite: ['/Users/you/.npm', '/var/cache/site', '/Users/you/Library/Caches/pip'],
      instructions: false,
    });
    assert.deepEqual(parseConfig(minimal(), env).projects.scratch, {
      path: '/Users/you/agent-scratch',
      instructions: true,
    });
  });

  it('accepts every well-formed alias', () => {
    const aliases = [
      'a',
      '9lives',
      'web-site',
      'web_site',
      'x-',
      'claude2',
      'autos',
      // Digits with anything else, and names that only contain a word ordinary text uses.
      '3d',
      '2024-site',
      '0x10',
      '1_000',
      'git2',
      'my-git',
      'github',
      'https-proxy',
      'files',
      'localhost-site',
      'websocket',
      'sshd',
    ];
    for (const alias of aliases) {
      assert.deepEqual(issuesOf(withProject({ path: '~/work' }, alias)), [], alias);
    }
  });

  it('keeps the secret names of a project as they are written', () => {
    const secretNames = ['.env', '.env.*', 'id_ed25519', 'secrets.*', 'key file.pem', '.npmrc*', '비밀.txt'];
    const config = parseConfig(withProject({ path: '~/work', secretNames }), env);
    assert.deepEqual(config.projects.scratch?.secretNames, secretNames);
    assert.equal(parseConfig(minimal(), env).projects.scratch?.secretNames, undefined, 'absent stays absent');
    assert.deepEqual(parseConfig(withProject({ path: '~/work', secretNames: [] }), env).projects.scratch, {
      path: '/Users/you/work',
      instructions: true,
      secretNames: [],
    });
  });

  it('accepts codex as the default agent once it is configured', () => {
    const json = minimal();
    json.defaults = { agent: 'codex', project: 'scratch' };
    json.agents = {
      claude: { model: 'test-model', region: 'us-east-1' },
      codex: { model: 'test-model', effort: 'high', region: 'ap-northeast-2' },
    };
    assert.equal(parseConfig(json, env).agents.codex?.region, 'ap-northeast-2');
  });

  it('leaves the rules that need a home directory out of the bare schema', () => {
    const shape = configSchema.parse(minimal());
    assert.equal(shape.projects.scratch?.path, '~/agent-scratch');
    assert.equal(shape.limits.idleCloseSec, 300);
  });

  it('does not modify its input', () => {
    const json = withProject({ path: '~/work', allowWrite: ['~/.npm'] });
    const before = structuredClone(json);
    parseConfig(json, env);
    assert.deepEqual(json, before);
  });

  it('accepts the example file with a fake home directory', () => {
    const example = JSON.parse(readFileSync(new URL('../../config.example.json', import.meta.url), 'utf8'));
    const config = parseConfig(example, env);

    assert.equal(config.defaults.project, 'scratch');
    assert.deepEqual(Object.keys(config.projects), ['scratch', 'website']);
    assert.equal(config.projects.website?.path, '/Users/you/projects/website');
    assert.deepEqual(config.projects.website?.allowWrite, ['/Users/you/.npm']);
    assert.ok(config.agents.codex, 'the example shows both agents');
    const limits = [
      'maxRunningTurns',
      'idleCloseSec',
      'approvalReminderSec',
      'approvalTtlSec',
      'turnTimeoutMin',
    ];
    for (const key of [...limits, 'dailyTokenCap']) {
      assert.ok(key in example.limits, `the example shows limits.${key}`);
    }
    assert.ok('mentionAfterSec' in example.notify, 'the example shows notify.mentionAfterSec');
    assert.deepEqual(config.projects.website?.secretNames, ['.env', '.env.*', 'credentials.json']);
    assert.equal(
      config.projects.scratch?.secretNames,
      undefined,
      'the example shows a project on the default',
    );
    assert.equal(config.projects.website?.instructions, true);
    assert.match(example.slack.teamId, /^T0+1$/);
    assert.match(example.slack.ownerUserId, /^U0+1$/);
    for (const project of Object.values(example.projects as Record<string, { path: string }>)) {
      assert.ok(project.path.startsWith('~/'), project.path);
    }
  });
});

describe('parseConfig: rejected input', () => {
  describe('aliases', () => {
    const badAliases = ['Scratch', 'my project', '-web', '_web', 'web.site', 'wéb', 'web/site', ''];

    for (const alias of badAliases) {
      it(`rejects the alias ${JSON.stringify(alias)}`, () => {
        assertRejected(withProject({ path: '~/work' }, alias), `projects.${alias}`, /alias must start with/);
      });
    }

    it('rejects the alias "__proto__" instead of dropping the project silently', () => {
      const json = JSON.parse(
        JSON.stringify(minimal()).replace('"projects":{', '"projects":{"__proto__":{"path":"~/work"},'),
      );
      assert.ok(Object.hasOwn(json.projects, '__proto__'), 'the fixture holds the key as written');
      assertRejected(json, 'projects.__proto__', /alias must start with/);
    });

    it('reports a badly named project once', () => {
      const issues = issuesOf(withProject({ path: '~/work' }, 'Bad'));
      assert.deepEqual(
        issues.map((issue) => issue.key),
        ['projects.Bad'],
      );
    });

    for (const alias of ['claude', 'codex', 'ask', 'auto']) {
      it(`rejects the reserved word ${alias}`, () => {
        assert.ok(RESERVED_ALIASES.includes(alias));
        assertRejected(withProject({ path: '~/work' }, alias), `projects.${alias}`, /reserved word/);
      });
    }

    // "12: 30" and "http: //..." are ordinary text; an alias of that name would turn them into directives.
    for (const alias of ['0', '7', '12', '007', '2024', '12345678901234567890']) {
      it(`rejects the all-digit alias ${alias}`, () => {
        assertRejected(withProject({ path: '~/work' }, alias), `projects.${alias}`, /only of digits/);
      });
    }

    const proseWords = ['http', 'https', 'ftp', 'file', 'mailto', 'ws', 'wss', 'ssh', 'git', 'localhost'];

    for (const alias of proseWords) {
      it(`rejects the alias ${alias}, which ordinary text puts before a colon`, () => {
        assertRejected(withProject({ path: '~/work' }, alias), `projects.${alias}`, /ordinary text/);
      });
    }

    it('lists the words it refuses, frozen', () => {
      assert.deepEqual([...AMBIGUOUS_ALIASES].sort(), [...proseWords].sort());
      assert.ok(Object.isFrozen(AMBIGUOUS_ALIASES));
      assert.ok(Object.isFrozen(RESERVED_ALIASES));
      assert.deepEqual(
        AMBIGUOUS_ALIASES.filter((word) => RESERVED_ALIASES.includes(word)),
        [],
      );
    });

    it('names each refused alias by its key, next to the ones that are fine', () => {
      const json = {
        ...minimal(),
        projects: {
          scratch: { path: '~/a' },
          42: { path: '~/b' },
          git: { path: '~/c' },
          web: { path: '~/d' },
        },
      };
      assert.deepEqual(
        issuesOf(json)
          .map((issue) => issue.key)
          .sort(),
        ['projects.42', 'projects.git'],
      );
    });
  });

  describe('references', () => {
    it('rejects a default project that is not defined', () => {
      const json = minimal();
      json.defaults = { agent: 'claude', project: 'missing' };
      assertRejected(json, 'defaults.project', /not defined under projects/);
    });

    it('rejects a default project that is only a property of every object', () => {
      const json = minimal();
      json.defaults = { agent: 'claude', project: 'constructor' };
      assertRejected(json, 'defaults.project', /not defined/);
    });

    it('rejects codex as the default agent when it is not configured', () => {
      const json = minimal();
      json.defaults = { agent: 'codex', project: 'scratch' };
      assertRejected(json, 'defaults.agent', /"codex" is not configured/);
    });
  });

  describe('project paths', () => {
    const cases: { name: string; path: string; message: RegExp; home?: string }[] = [
      { name: 'a relative path', path: 'work/site', message: /absolute path/ },
      { name: 'a path relative to the current directory', path: './site', message: /absolute path/ },
      { name: 'an empty path', path: '', message: /absolute path/ },
      { name: "another user's home shorthand", path: '~other/site', message: /absolute path/ },
      { name: 'a path that climbs with ".."', path: '~/work/../.ssh', message: /"\.\."/ },
      { name: 'a path with a control character', path: '~/work\n/site', message: /control characters/ },
      { name: 'the home directory as "~"', path: '~', message: /home directory/ },
      { name: 'the home directory as "~/"', path: '~/', message: /home directory/ },
      { name: 'the home directory spelled out', path: '/Users/you', message: /home directory/ },
      { name: 'the home directory in another case', path: '/users/YOU', message: /home directory/ },
      { name: 'the parent of the home directory', path: '/Users', message: /home directory/ },
      { name: 'the file system root', path: '/', message: /home directory/ },
      {
        name: 'the bridge config directory',
        path: '~/.config/slack-agent-bridge',
        message: /protected path/,
      },
      {
        name: 'inside the bridge config directory',
        path: '~/.config/slack-agent-bridge/x',
        message: /inside/,
      },
      {
        name: 'inside the bridge state directory',
        path: '~/.local/state/slack-agent-bridge/claude',
        message: /inside/,
      },
      {
        name: 'inside the bridge install directory',
        path: '~/.local/share/slack-agent-bridge/current',
        message: /inside/,
      },
      { name: 'an ancestor of the bridge directories', path: '~/.local', message: /must not contain/ },
      { name: 'an ancestor of a credential store', path: '~/.config', message: /must not contain/ },
      { name: 'the directory around the keychains', path: '~/Library', message: /must not contain/ },
      { name: 'a credential store', path: '~/.ssh', message: /protected path \/Users\/you\/\.ssh/ },
      { name: 'inside a credential store', path: '~/.aws/work', message: /inside the protected path/ },
      {
        name: 'inside the agent settings',
        path: '~/.claude/projects/site',
        message: /inside the protected path/,
      },
      { name: 'inside the keychains', path: '~/Library/Keychains/x', message: /inside the protected path/ },
      {
        name: 'inside a browser profile',
        path: '~/Library/Application Support/Firefox/Profiles',
        message: /inside the protected path/,
      },
      {
        name: 'the directory around the browser profiles',
        path: '~/Library/Application Support',
        message: /must not contain the protected path/,
      },
      {
        name: 'the backup of the agent settings',
        path: '~/.claude.json.backup',
        message: /protected path/,
      },
      { name: 'a protected path in another case', path: '~/.SSH/work', message: /inside the protected path/ },
      {
        name: 'a protected path reached through "."',
        path: '~/./.gnupg//keys',
        message: /inside the protected path/,
      },
      { name: 'a protected path on Linux', path: '/home/you/.codex/x', message: /inside/, home: '/home/you' },
      // The default macOS file system folds case fully: these names open the same directories.
      {
        name: 'a protected path spelled with a long s',
        path: '~/.\u017F\u017Fh/work',
        message: /inside the protected path \/Users\/you\/\.ssh/,
      },
      {
        name: 'a protected path spelled with a sharp s',
        path: '~/.\u00DFh/keys',
        message: /inside the protected path \/Users\/you\/\.ssh/,
      },
      {
        name: 'the home directory spelled with a long s',
        path: '/U\u017Fers/you',
        message: /home directory/,
      },
      { name: 'a pattern that matches every entry of the home directory', path: '~/*', message: /glob/ },
      { name: 'a pattern below a directory', path: '~/work/**', message: /glob/ },
      { name: 'a path with a "?" wildcard', path: '~/work/site?', message: /glob/ },
      { name: 'a path with a character class', path: '~/work/[ab]', message: /glob/ },
      { name: 'a path with alternatives in braces', path: '~/work/{a,b}', message: /glob/ },
    ];

    for (const { name, path, message, home } of cases) {
      it(`rejects ${name}`, () => {
        assertRejected(withProject({ path }), 'projects.scratch.path', message, home ?? HOME);
      });
    }

    it('rejects every protected path as a project, and anything below it', () => {
      for (const guarded of protectedPaths(HOME)) {
        assertRejected(withProject({ path: guarded }), 'projects.scratch.path', /protected path/);
        assertRejected(withProject({ path: `${guarded}/below` }), 'projects.scratch.path', /protected path/);
      }
    });
  });

  describe('allowWrite', () => {
    const cases: { name: string; entry: string; message: RegExp }[] = [
      { name: 'a relative entry', entry: 'cache', message: /absolute path/ },
      { name: 'an entry that climbs with ".."', entry: '~/.npm/../.ssh', message: /"\.\."/ },
      { name: 'a protected path', entry: '~/.ssh', message: /protected path/ },
      {
        name: 'an entry inside a protected path',
        entry: '~/.aws/cache',
        message: /inside the protected path/,
      },
      {
        name: 'an entry inside a bridge directory',
        entry: '~/.local/state/slack-agent-bridge/x',
        message: /inside/,
      },
      { name: 'the home directory', entry: '~', message: /must not contain the protected path/ },
      { name: 'the file system root', entry: '/', message: /must not contain the protected path/ },
      {
        name: 'an ancestor of a protected path',
        entry: '~/.config',
        message: /must not contain the protected path/,
      },
      {
        name: 'a protected path spelled with a long s',
        entry: '~/.\u017F\u017Fh',
        message: /protected path/,
      },
      // On macOS the command sandbox reads these as patterns, so they would cover protected paths.
      { name: 'a pattern that matches every entry of the home directory', entry: '~/*', message: /glob/ },
      { name: 'a pattern that matches a credential store', entry: '~/.s*', message: /glob/ },
      { name: 'a pattern that matches everything', entry: '/**', message: /glob/ },
      { name: 'an entry with a "?" wildcard', entry: '~/.ss?', message: /glob/ },
      { name: 'an entry with a character class', entry: '~/.[a-z]sh', message: /glob/ },
      { name: 'an entry with alternatives in braces', entry: '~/{.ssh,.npm}', message: /glob/ },
    ];

    for (const { name, entry, message } of cases) {
      it(`rejects ${name}`, () => {
        const project = { path: '~/work', allowWrite: ['~/.npm', entry] };
        assertRejected(withProject(project), 'projects.scratch.allowWrite[1]', message);
      });
    }
  });

  describe('secretNames', () => {
    const cases: { name: string; entry: string; message: RegExp }[] = [
      { name: 'an empty entry', entry: '', message: /must not be empty/ },
      { name: 'a "*" at the start', entry: '*.pem', message: /only at the end/ },
      { name: 'a "*" in the middle', entry: 'id_*_key', message: /only at the end/ },
      { name: 'two "*" at the end', entry: 'secret**', message: /only at the end/ },
      { name: 'a "*" in the middle and at the end', entry: '.env.*.*', message: /only at the end/ },
      { name: 'nothing but "*"', entry: '*', message: /every file/ },
      { name: 'a path', entry: 'config/.env', message: /path separator/ },
      { name: 'an absolute path', entry: '/etc/passwd', message: /path separator/ },
      { name: 'a name with a trailing slash', entry: 'secrets/', message: /path separator/ },
      { name: 'a home path', entry: '~/.netrc', message: /path separator/ },
      { name: 'a backslash', entry: 'config\\.env', message: /path separator/ },
      { name: 'the current directory', entry: '.', message: /file name/ },
      { name: 'the parent directory', entry: '..', message: /file name/ },
      { name: 'a "?" wildcard', entry: 'secret?.json', message: /pattern characters/ },
      { name: 'a character class', entry: '.env.[a-z]', message: /pattern characters/ },
      { name: 'alternatives in braces', entry: '{a,b}.key', message: /pattern characters/ },
      { name: 'a negation', entry: '!public.json', message: /pattern characters/ },
      { name: 'a group', entry: 'key(1).pem', message: /pattern characters/ },
      { name: 'a line break', entry: '.env\n.netrc', message: /control characters/ },
      { name: 'a NUL character', entry: '.env\0', message: /control characters/ },
      // A name that can never match the file it was meant for must not look like protection.
      { name: 'a space at the end', entry: '.env ', message: /white space/ },
      { name: 'a space at the start', entry: ' .env', message: /white space/ },
      { name: 'nothing but a space', entry: ' ', message: /white space/ },
      { name: 'a no-break space at the end', entry: '.env\u00A0', message: /white space/ },
    ];

    for (const { name, entry, message } of cases) {
      it(`rejects ${name}`, () => {
        const project = { path: '~/work', secretNames: ['.env', entry] };
        assertRejected(withProject(project), 'projects.scratch.secretNames[1]', message);
      });
    }

    it('reports every bad entry by its position', () => {
      const project = { path: '~/work', secretNames: ['*.pem', '.env', '', 'a/b'] };
      assert.deepEqual(
        issuesOf(withProject(project)).map((issue) => issue.key),
        [
          'projects.scratch.secretNames[0]',
          'projects.scratch.secretNames[2]',
          'projects.scratch.secretNames[3]',
        ],
      );
    });

    it('rejects a list that is not a list of strings', () => {
      assertRejected(
        withProject({ path: '~/w', secretNames: '.env' }),
        'projects.scratch.secretNames',
        /expected array/,
      );
      assertRejected(
        withProject({ path: '~/w', secretNames: ['.env', 7] }),
        'projects.scratch.secretNames[1]',
        /expected string/,
      );
      assertRejected(
        withProject({ path: '~/w', secretNames: null }),
        'projects.scratch.secretNames',
        /expected array/,
      );
    });
  });

  describe('shape', () => {
    const edit = (change: (json: Json) => void): Json => {
      const json = minimal();
      change(json);
      return json;
    };
    const slack = { teamId: 'T0000000001', ownerUserId: 'U0000000001', logChannelId: null };
    const agent = { model: 'test-model', region: 'us-east-1' };

    const cases: { name: string; json: unknown; key: string; message?: RegExp }[] = [
      { name: 'something that is not an object', json: 'config', key: '(config)' },
      { name: 'null', json: null, key: '(config)' },
      { name: 'a missing section', json: edit((json) => delete json.machine), key: 'machine' },
      {
        name: 'an unknown top-level key',
        json: { ...minimal(), extra: 1 },
        key: 'extra',
        message: /unknown key/,
      },
      {
        name: 'a misspelled limit',
        json: { ...minimal(), limits: { idleCloseSecs: 10 } },
        key: 'limits.idleCloseSecs',
        message: /unknown key/,
      },
      {
        name: 'a misspelled project setting',
        json: withProject({ path: '~/work', allowWrites: [] }),
        key: 'projects.scratch.allowWrites',
        message: /unknown key/,
      },
      { name: 'an empty machine name', json: { ...minimal(), machine: { name: '' } }, key: 'machine.name' },
      {
        name: 'a machine name of two lines',
        json: { ...minimal(), machine: { name: 'a\nb' } },
        key: 'machine.name',
      },
      {
        name: 'a team id of the wrong kind',
        json: { ...minimal(), slack: { ...slack, teamId: 'U0000000001' } },
        key: 'slack.teamId',
      },
      {
        name: 'an empty owner',
        json: { ...minimal(), slack: { ...slack, ownerUserId: '' } },
        key: 'slack.ownerUserId',
      },
      {
        name: 'a missing owner',
        json: { ...minimal(), slack: { teamId: 'T0000000001' } },
        key: 'slack.ownerUserId',
      },
      {
        name: 'an owner that is a channel',
        json: { ...minimal(), slack: { ...slack, ownerUserId: 'C0000000001' } },
        key: 'slack.ownerUserId',
      },
      {
        name: 'a log channel that is a user',
        json: { ...minimal(), slack: { ...slack, logChannelId: 'U0000000001' } },
        key: 'slack.logChannelId',
      },
      {
        name: 'an unknown default agent',
        json: { ...minimal(), defaults: { agent: 'gpt', project: 'scratch' } },
        key: 'defaults.agent',
      },
      { name: 'a missing claude agent', json: { ...minimal(), agents: {} }, key: 'agents.claude' },
      {
        name: 'an unknown agent',
        json: { ...minimal(), agents: { claude: agent, gemini: agent } },
        key: 'agents.gemini',
      },
      {
        name: 'a model with a space',
        json: { ...minimal(), agents: { claude: { ...agent, model: 'a b' } } },
        key: 'agents.claude.model',
      },
      {
        name: 'a model with a quote',
        json: { ...minimal(), agents: { claude: { ...agent, model: 'a"b' } } },
        key: 'agents.claude.model',
      },
      {
        name: 'an empty model',
        json: { ...minimal(), agents: { claude: { ...agent, model: '' } } },
        key: 'agents.claude.model',
      },
      {
        name: 'a region that is not one',
        json: { ...minimal(), agents: { claude: { ...agent, region: 'virginia' } } },
        key: 'agents.claude.region',
      },
      {
        name: 'an effort with a space',
        json: { ...minimal(), agents: { claude: { ...agent, effort: 'very high' } } },
        key: 'agents.claude.effort',
      },
      {
        name: 'a project path that is not a string',
        json: withProject({ path: 7 }),
        key: 'projects.scratch.path',
      },
      { name: 'a project without a path', json: withProject({}), key: 'projects.scratch.path' },
      {
        name: 'an instructions flag that is not a boolean',
        json: withProject({ path: '~/w', instructions: 'yes' }),
        key: 'projects.scratch.instructions',
      },
      {
        name: 'allowWrite that is not a list',
        json: withProject({ path: '~/w', allowWrite: '~/.npm' }),
        key: 'projects.scratch.allowWrite',
      },
      {
        name: 'zero running turns',
        json: { ...minimal(), limits: { maxRunningTurns: 0 } },
        key: 'limits.maxRunningTurns',
      },
      {
        name: 'a fractional limit',
        json: { ...minimal(), limits: { turnTimeoutMin: 1.5 } },
        key: 'limits.turnTimeoutMin',
      },
      {
        name: 'a negative idle time',
        json: { ...minimal(), limits: { idleCloseSec: -1 } },
        key: 'limits.idleCloseSec',
      },
      {
        name: 'an approval lifetime of zero',
        json: { ...minimal(), limits: { approvalTtlSec: 0 } },
        key: 'limits.approvalTtlSec',
      },
      {
        name: 'a token cap of zero',
        json: { ...minimal(), limits: { dailyTokenCap: 0 } },
        key: 'limits.dailyTokenCap',
      },
      {
        name: 'a limit in a string',
        json: { ...minimal(), limits: { approvalReminderSec: '600' } },
        key: 'limits.approvalReminderSec',
      },
      {
        name: 'a negative mention delay',
        json: { ...minimal(), notify: { mentionAfterSec: -5 } },
        key: 'notify.mentionAfterSec',
      },
      {
        name: 'an idle time of zero',
        json: { ...minimal(), limits: { idleCloseSec: 0 } },
        key: 'limits.idleCloseSec',
      },
      {
        name: 'a turn timeout of zero',
        json: { ...minimal(), limits: { turnTimeoutMin: 0 } },
        key: 'limits.turnTimeoutMin',
      },
      {
        name: 'a reminder delay of zero',
        json: { ...minimal(), limits: { approvalReminderSec: 0 } },
        key: 'limits.approvalReminderSec',
      },
      // One past the largest value: seven days, or one day for the mention delay.
      ...[
        { key: 'limits.idleCloseSec', section: 'limits', field: 'idleCloseSec', over: 604_801 },
        { key: 'limits.approvalReminderSec', section: 'limits', field: 'approvalReminderSec', over: 604_801 },
        { key: 'limits.approvalTtlSec', section: 'limits', field: 'approvalTtlSec', over: 604_801 },
        { key: 'limits.turnTimeoutMin', section: 'limits', field: 'turnTimeoutMin', over: 10_081 },
        { key: 'notify.mentionAfterSec', section: 'notify', field: 'mentionAfterSec', over: 86_401 },
      ].flatMap(({ key, section, field, over }) =>
        [over, 2 ** 31, Number.MAX_SAFE_INTEGER, 1e300].map((value) => ({
          name: `${key} of ${value}, which a timer cannot hold`,
          json: { ...minimal(), [section]: { [field]: value } },
          key,
          message: /at most|expected int|too big|<=/i,
        })),
      ),
      {
        name: 'a fractional mention delay',
        json: { ...minimal(), notify: { mentionAfterSec: 0.5 } },
        key: 'notify.mentionAfterSec',
      },
      {
        name: 'a fractional idle time',
        json: { ...minimal(), limits: { idleCloseSec: 1.5 } },
        key: 'limits.idleCloseSec',
      },
    ];

    for (const { name, json, key, message } of cases) {
      it(`rejects ${name}`, () => {
        assertRejected(json, key, message ?? /./);
      });
    }

    const badDomains = [
      'https://registry.npmjs.org',
      'registry.npmjs.org/path',
      'registry.npmjs.org:443',
      'Registry.npmjs.org',
      '*',
      '*.org',
      '*.*.npmjs.org',
      'registry.*.org',
      'npmjs.*',
      'org',
      'localhost',
      'npmjs..org',
      '-bad.example.com',
      'registry.npmjs.org ',
      '',
    ];

    for (const domain of badDomains) {
      it(`rejects the allowed domain ${JSON.stringify(domain)}`, () => {
        const project = { path: '~/work', network: { allowedDomains: ['github.com', domain] } };
        assertRejected(withProject(project), 'projects.scratch.network.allowedDomains[1]', /host name/);
      });
    }
  });

  it('reports every problem at once', () => {
    const json = {
      ...minimal(),
      defaults: { agent: 'codex', project: 'missing' },
      projects: {
        Bad: { path: 'relative' },
        ssh: { path: '~/.ssh', allowWrite: ['~/.aws'] },
      },
    };
    assert.deepEqual(
      issuesOf(json)
        .map((issue) => issue.key)
        .sort(),
      [
        'defaults.agent',
        'defaults.project',
        'projects.Bad',
        'projects.Bad.path',
        'projects.ssh',
        'projects.ssh.allowWrite[0]',
        'projects.ssh.path',
      ],
    );
  });

  it('refuses a home directory that is not absolute', () => {
    assert.throws(() => parseConfig(minimal(), { home: 'Users/you' }), /home must be an absolute path/);
  });
});

// ----------------------------------------------------------------------------- fenceFor

describe('fenceFor', () => {
  const config: Config = parseConfig(
    {
      ...minimal(),
      projects: {
        scratch: { path: '~/agent-scratch' },
        website: {
          path: '~/projects/website',
          network: { allowedDomains: ['registry.npmjs.org'] },
          allowWrite: ['~/.npm'],
        },
      },
    },
    env,
  );

  it('describes a project with all its settings', () => {
    assert.deepEqual(fenceFor(config, 'website', env), {
      cwd: '/Users/you/projects/website',
      allowWrite: ['/Users/you/.npm'],
      allowedDomains: ['registry.npmjs.org'],
      protectedPaths: protectedPaths(HOME),
      secretNames: ['.env', '.env.*'],
    });
  });

  describe('secret names', () => {
    const custom: Config = parseConfig(
      {
        ...minimal(),
        projects: {
          scratch: { path: '~/agent-scratch' },
          keys: { path: '~/keys', secretNames: ['id_ed25519', '.env*', 'secrets.*'] },
          open: { path: '~/open', secretNames: [] },
        },
      },
      env,
    );

    it('uses the names of the project in place of the default', () => {
      assert.deepEqual(fenceFor(custom, 'keys', env).secretNames, ['id_ed25519', '.env*', 'secrets.*']);
    });

    it('uses an empty list as it is: the project has no secret names', () => {
      assert.deepEqual(fenceFor(custom, 'open', env).secretNames, []);
    });

    it('uses the default for a project that names none', () => {
      assert.deepEqual(fenceFor(custom, 'scratch', env).secretNames, ['.env', '.env.*']);
    });

    it('keeps the protected paths whatever the secret names are', () => {
      for (const alias of ['scratch', 'keys', 'open']) {
        assert.deepEqual(fenceFor(custom, alias, env).protectedPaths, protectedPaths(HOME), alias);
      }
    });

    it('returns a list the caller may change without affecting the configuration', () => {
      fenceFor(custom, 'keys', env).secretNames.length = 0;
      assert.deepEqual(custom.projects.keys?.secretNames, ['id_ed25519', '.env*', 'secrets.*']);
      assert.deepEqual(fenceFor(custom, 'keys', env).secretNames, ['id_ed25519', '.env*', 'secrets.*']);
    });
  });

  it('gives a project without settings no extra access', () => {
    assert.deepEqual(fenceFor(config, 'scratch', env), {
      cwd: '/Users/you/agent-scratch',
      allowWrite: [],
      allowedDomains: [],
      protectedPaths: protectedPaths(HOME),
      secretNames: ['.env', '.env.*'],
    });
  });

  it('throws for an alias that is not a project', () => {
    for (const alias of ['missing', '', 'constructor', 'toString', '__proto__']) {
      assert.throws(() => fenceFor(config, alias, env), /unknown project alias/, alias);
    }
  });

  it('returns arrays the caller may change without affecting anything else', () => {
    const fence = fenceFor(config, 'website', env);
    fence.allowWrite.push('/tmp/extra');
    fence.allowedDomains.push('example.com');
    fence.protectedPaths.length = 0;
    fence.secretNames.length = 0;

    assert.deepEqual(fenceFor(config, 'website', env).allowWrite, ['/Users/you/.npm']);
    assert.deepEqual(config.projects.website?.network?.allowedDomains, ['registry.npmjs.org']);
    assert.equal(fenceFor(config, 'website', env).protectedPaths.length, protectedPaths(HOME).length);
    assert.deepEqual(DEFAULT_SECRET_NAMES, ['.env', '.env.*']);
  });
});

// ----------------------------------------------------------------------------- readConfigFile

describe('readConfigFile', () => {
  /** Stands for anything in the file that must not travel into an error message or a log. */
  const SECRET = 'do-not-repeat-me';
  let dir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bridge-config-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function configFile(content: string): string {
    const file = join(dir, 'config.json');
    writeFileSync(file, content);
    return file;
  }

  /** The error `readConfigFile` throws, with everything a logger could print of it. */
  function failure(file: string): { error: ConfigError; printed: string } {
    try {
      readConfigFile(file, env);
    } catch (error) {
      assert.ok(error instanceof ConfigError, `expected a ConfigError, got ${String(error)}`);
      assert.equal(error.cause, undefined, 'no underlying error travels along');
      const printed = [error.message, String(error), error.stack ?? '', JSON.stringify(error.issues)].join(
        '\n',
      );
      return { error, printed };
    }
    return assert.fail('expected readConfigFile to throw');
  }

  it('reads, parses and validates a file', () => {
    const file = configFile(JSON.stringify(minimal(), null, 2));
    assert.deepEqual(readConfigFile(file, env), parseConfig(minimal(), env));
  });

  it('reads the example file', () => {
    const example = new URL('../../config.example.json', import.meta.url);
    const content = readFileSync(example, 'utf8');
    assert.deepEqual(readConfigFile(configFile(content), env), parseConfig(JSON.parse(content), env));
  });

  it('reads a file that starts with a byte order mark', () => {
    const file = configFile(`\uFEFF${JSON.stringify(minimal())}\n`);
    assert.equal(readConfigFile(file, env).machine.name, 'mbp');
  });

  it('uses the home directory it is given', () => {
    const file = configFile(JSON.stringify(minimal()));
    assert.equal(
      readConfigFile(file, { home: '/home/you' }).projects.scratch?.path,
      '/home/you/agent-scratch',
    );
    assert.throws(() => readConfigFile(file, { home: 'relative' }), /home must be an absolute path/);
  });

  it('names a missing file', () => {
    const file = join(dir, 'absent.json');
    const { error } = failure(file);
    assert.equal(error.file, file);
    assert.ok(error.message.includes(file), error.message);
    assert.match(error.message, /cannot be read \(ENOENT\)/);
  });

  it('names a path that is a directory', () => {
    const { error } = failure(dir);
    assert.equal(error.file, dir);
    assert.match(error.message, /cannot be read \(EISDIR\)/);
  });

  const notJson: { name: string; content: string; where?: RegExp }[] = [
    { name: 'an empty file', content: '' },
    { name: 'a secrets file put in its place', content: `SLACK_BOT_TOKEN=${SECRET}\n` },
    { name: 'a value without quotes', content: `{\n  "machine": { "name": ${SECRET} }\n}` },
    {
      name: 'a missing comma',
      content: `{ "token": "${SECRET}" "machine": {} }`,
      where: /line 1 column \d+/,
    },
    {
      name: 'a trailing comma on the third line',
      content: `{\n  "token": "${SECRET}",\n}`,
      where: /line 3 column 1\b/,
    },
    { name: 'a string that never ends', content: `{ "token": "${SECRET}`, where: /line 1 column \d+/ },
    { name: 'a comment', content: `// ${SECRET}\n{}` },
  ];

  for (const { name, content, where } of notJson) {
    it(`refuses ${name} without repeating what the file holds`, () => {
      const file = configFile(content);
      const { error, printed } = failure(file);
      assert.equal(error.file, file);
      assert.ok(error.message.includes(file), 'names the file');
      assert.match(error.message, /not valid JSON/);
      if (where !== undefined) assert.match(error.message, where);
      assert.equal(printed.includes(SECRET), false, printed);
      assert.equal(printed.includes('SLACK_BOT_TOKEN'), false, printed);
    });
  }

  it('names the file and every offending key of a configuration that is not valid', () => {
    const json = { ...minimal(), defaults: { agent: 'codex', project: 'missing' }, extra: true };
    const file = configFile(JSON.stringify(json));
    const { error } = failure(file);
    assert.equal(error.file, file);
    assert.ok(error.message.startsWith(`invalid configuration in ${file}:`), error.message);
    assert.deepEqual(
      error.issues.map((issue) => issue.key),
      ['extra'],
    );

    const second = configFile(
      JSON.stringify({ ...minimal(), defaults: { agent: 'codex', project: 'missing' } }),
    );
    assert.deepEqual(
      failure(second)
        .error.issues.map((issue) => issue.key)
        .sort(),
      ['defaults.agent', 'defaults.project'],
    );
  });

  const misplaced: { name: string; change: (json: Json) => void; key: string }[] = [
    {
      name: 'the machine name',
      change: (json) => {
        json.machine = { name: `${SECRET}\n` };
      },
      key: 'machine.name',
    },
    {
      name: 'the workspace id',
      change: (json) => {
        json.slack = { teamId: SECRET, ownerUserId: 'U0000000001' };
      },
      key: 'slack.teamId',
    },
    {
      name: 'the default project',
      change: (json) => {
        json.defaults = { agent: 'claude', project: SECRET };
      },
      key: 'defaults.project',
    },
    {
      name: 'the default agent',
      change: (json) => {
        json.defaults = { agent: SECRET, project: 'scratch' };
      },
      key: 'defaults.agent',
    },
    {
      name: 'a project path',
      change: (json) => {
        json.projects = { scratch: { path: `relative/${SECRET}` } };
      },
      key: 'projects.scratch.path',
    },
    {
      name: 'a writable directory',
      change: (json) => {
        json.projects = { scratch: { path: '~/work', allowWrite: [`${SECRET}/*`] } };
      },
      key: 'projects.scratch.allowWrite[0]',
    },
    {
      name: 'an allowed domain',
      change: (json) => {
        json.projects = { scratch: { path: '~/work', network: { allowedDomains: [`https://${SECRET}`] } } };
      },
      key: 'projects.scratch.network.allowedDomains[0]',
    },
    {
      name: 'a secret name',
      change: (json) => {
        json.projects = { scratch: { path: '~/work', secretNames: [`dir/${SECRET}`] } };
      },
      key: 'projects.scratch.secretNames[0]',
    },
    {
      name: 'a model id',
      change: (json) => {
        json.agents = { claude: { model: `bad ${SECRET}`, region: 'us-east-1' } };
      },
      key: 'agents.claude.model',
    },
    {
      name: 'a region',
      change: (json) => {
        json.agents = { claude: { model: 'test-model', region: SECRET } };
      },
      key: 'agents.claude.region',
    },
    {
      name: 'a limit',
      change: (json) => {
        json.limits = { idleCloseSec: SECRET };
      },
      key: 'limits.idleCloseSec',
    },
    {
      name: 'the value of an unknown key',
      change: (json) => {
        json.slack = { teamId: 'T0000000001', ownerUserId: 'U0000000001', botToken: SECRET };
      },
      key: 'slack.botToken',
    },
  ];

  for (const { name, change, key } of misplaced) {
    it(`names the key and not the value when ${name} is wrong`, () => {
      const json = minimal();
      change(json);
      const file = configFile(JSON.stringify(json));
      const { error, printed } = failure(file);
      assert.ok(
        error.issues.some((issue) => issue.key === key),
        JSON.stringify(error.issues),
      );
      assert.ok(error.message.includes(file), 'names the file');
      assert.equal(printed.includes(SECRET), false, printed);
    });
  }

  it('changes nothing on disk', () => {
    const content = `${JSON.stringify(minimal())}\n`;
    const file = configFile(content);
    readConfigFile(file, env);
    assert.equal(readFileSync(file, 'utf8'), content);
  });
});

// ----------------------------------------------------------------------------- capacity

describe('defaultMaxRunningTurns', () => {
  const GIB = 2 ** 30;
  const table: [gib: number, turns: number][] = [
    [0, 1],
    [2, 1],
    [4, 1],
    [6, 1],
    [7.9, 1],
    [8, 2],
    [9.9, 2],
    [10, 3],
    [12, 4],
    [16, 4],
    [64, 4],
    [512, 4],
    [-8, 1],
    [Number.NaN, 1],
    [Number.POSITIVE_INFINITY, 1],
  ];

  for (const [gib, turns] of table) {
    it(`allows ${turns} with ${gib} GiB`, () => {
      assert.equal(defaultMaxRunningTurns(gib * GIB), turns);
    });
  }
});

// ----------------------------------------------------------------------------- loadSecrets

describe('loadSecrets', () => {
  let dir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bridge-secrets-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function secretsFile(content: string, mode = 0o600): string {
    const file = join(dir, 'test.env');
    writeFileSync(file, content);
    chmodSync(file, mode);
    return file;
  }

  it('parses KEY=VALUE lines', () => {
    const file = secretsFile(
      [
        '# Slack credentials',
        '',
        'SLACK_BOT_TOKEN=bot-value',
        '   # an indented comment',
        'export SLACK_APP_TOKEN=app-value',
        'DOUBLE="two words"',
        "SINGLE='it is # not a comment'",
        'SPACED = padded ',
        'EMPTY=',
        'EMPTY_QUOTED=""',
        'WITH_EQUALS=a=b=c',
        'HASH=abc#def',
        `INNER_QUOTE='say "hi"'`,
        `OTHER_INNER_QUOTE="it's"`,
        'BARE_QUOTE=ab"c',
        '_under_score1=x',
        '',
      ].join('\n'),
    );

    assert.deepEqual(loadSecrets(file), {
      SLACK_BOT_TOKEN: 'bot-value',
      SLACK_APP_TOKEN: 'app-value',
      DOUBLE: 'two words',
      SINGLE: 'it is # not a comment',
      SPACED: 'padded',
      EMPTY: '',
      EMPTY_QUOTED: '',
      WITH_EQUALS: 'a=b=c',
      HASH: 'abc#def',
      INNER_QUOTE: 'say "hi"',
      OTHER_INNER_QUOTE: "it's",
      BARE_QUOTE: 'ab"c',
      _under_score1: 'x',
    });
  });

  it('reads Windows line endings and a byte order mark', () => {
    assert.deepEqual(loadSecrets(secretsFile('\uFEFFA=1\r\nB="2"\r\n')), { A: '1', B: '2' });
  });

  it('returns an empty object for a file of comments', () => {
    assert.deepEqual(loadSecrets(secretsFile('# nothing here\n\n')), {});
  });

  it('returns a plain object that keeps unusual keys as its own', () => {
    const secrets = loadSecrets(secretsFile('__proto__=x\nconstructor=y\n'));
    assert.equal(Object.getPrototypeOf(secrets), Object.prototype);
    assert.deepEqual(Object.keys(secrets), ['__proto__', 'constructor']);
    assert.equal(Object.getOwnPropertyDescriptor(secrets, '__proto__')?.value, 'x');
  });

  it('never writes to process.env', () => {
    const before = { ...process.env };
    const secrets = loadSecrets(
      secretsFile('BRIDGE_TEST_ONLY_SECRET=value\nexport BRIDGE_TEST_ONLY_OTHER=value\n'),
    );
    assert.deepEqual(Object.keys(secrets), ['BRIDGE_TEST_ONLY_SECRET', 'BRIDGE_TEST_ONLY_OTHER']);
    assert.equal(process.env.BRIDGE_TEST_ONLY_SECRET, undefined);
    assert.equal(process.env.BRIDGE_TEST_ONLY_OTHER, undefined);
    assert.deepEqual({ ...process.env }, before);
  });

  describe('file mode', () => {
    const modes: [mode: number, accepted: boolean][] = [
      [0o600, true],
      [0o400, true],
      [0o640, false],
      [0o604, false],
      [0o644, false],
      [0o660, false],
      [0o606, false],
      [0o610, false],
      [0o601, false],
      [0o700, false],
      [0o777, false],
    ];

    for (const [mode, accepted] of modes) {
      const label = mode.toString(8).padStart(4, '0');
      it(`${accepted ? 'reads' : 'refuses'} a file with mode ${label}`, () => {
        const file = secretsFile('KEY=value\n', mode);
        if (accepted) {
          assert.deepEqual(loadSecrets(file), { KEY: 'value' });
          return;
        }
        assert.throws(
          () => loadSecrets(file),
          (error) => {
            assert.ok(error instanceof Error);
            assert.ok(error.message.includes(file), 'names the file');
            assert.ok(error.message.includes(label), 'names the mode');
            assert.match(error.message, /chmod 600/);
            return true;
          },
        );
      });
    }
  });

  it('refuses a missing file and names it', () => {
    const file = join(dir, 'absent.env');
    assert.throws(
      () => loadSecrets(file),
      (error) => error instanceof Error && error.message.includes(file),
    );
  });

  it('refuses a directory', () => {
    const path = join(dir, 'folder');
    mkdirSync(path);
    assert.throws(() => loadSecrets(path), /not a regular file/);
  });

  describe('lines it cannot read', () => {
    const SECRET = 'do-not-repeat-me';
    const cases: { name: string; lines: string[]; line: number; message: RegExp }[] = [
      { name: 'a line without "="', lines: ['A=1', SECRET], line: 2, message: /expected KEY=VALUE/ },
      {
        name: 'a key that starts with a digit',
        lines: [`1KEY=${SECRET}`],
        line: 1,
        message: /expected KEY=VALUE/,
      },
      { name: 'a key with a dash', lines: [`MY-KEY=${SECRET}`], line: 1, message: /expected KEY=VALUE/ },
      { name: 'a missing key', lines: ['', `=${SECRET}`], line: 2, message: /expected KEY=VALUE/ },
      {
        name: 'a quote that is not closed',
        lines: ['A=1', 'B=2', `C="${SECRET}`],
        line: 3,
        message: /not closed/,
      },
      { name: 'quotes that do not match', lines: [`C="${SECRET}'`], line: 1, message: /not closed/ },
      { name: 'a lone quote', lines: ['C="'], line: 1, message: /not closed/ },
      {
        name: 'a comment after a quoted value',
        lines: [`C="${SECRET}" # note`],
        line: 1,
        message: /after the closing quote/,
      },
      {
        name: 'a comment with a quote after a quoted value',
        lines: [`C="${SECRET}" # the "token"`],
        line: 1,
        message: /after the closing quote/,
      },
      {
        name: 'text right after the closing quote',
        lines: [`C='${SECRET}'tail'`],
        line: 1,
        message: /after the closing quote/,
      },
      {
        name: 'a quoted value that holds its own kind of quote',
        lines: [`C="${SECRET} "x""`],
        line: 1,
        message: /after the closing quote/,
      },
      { name: 'a bare value with a space', lines: [`C=${SECRET} tail`], line: 1, message: /must be quoted/ },
      {
        name: 'a comment after a value',
        lines: [`C=${SECRET} # note`],
        line: 1,
        message: /comment needs its own line/,
      },
      {
        name: 'a key set twice',
        lines: [`C=${SECRET}`, '# again', `export C=${SECRET}`],
        line: 3,
        message: /C is set twice/,
      },
    ];

    for (const { name, lines, line, message } of cases) {
      it(`refuses ${name} without repeating the line`, () => {
        const file = secretsFile(`${lines.join('\n')}\n`);
        assert.throws(
          () => loadSecrets(file),
          (error) => {
            assert.ok(error instanceof Error);
            assert.ok(error.message.includes(`${file} line ${line}:`), error.message);
            assert.match(error.message, message);
            assert.equal(error.message.includes(SECRET), false, 'the value must not leak into the error');
            return true;
          },
        );
      });
    }
  });

  describe('example files', () => {
    const examples: { name: string; keys: Record<string, string> }[] = [
      { name: 'slack.example.env', keys: { SLACK_BOT_TOKEN: 'replace-me', SLACK_APP_TOKEN: 'replace-me' } },
      {
        name: 'agent.example.env',
        keys: { AWS_BEARER_TOKEN_BEDROCK: 'replace-me', AWS_REGION: 'us-east-1' },
      },
    ];

    for (const { name, keys } of examples) {
      it(`${name} parses once it is copied with mode 0600`, () => {
        const content = readFileSync(new URL(`../../${name}`, import.meta.url), 'utf8');
        assert.deepEqual(loadSecrets(secretsFile(content)), keys);
        for (const key of Object.keys(keys)) {
          assert.match(
            content,
            new RegExp(`^#.*\\n(#.*\\n)*${key}=`, 'm'),
            `${key} is explained by a comment`,
          );
        }
      });
    }
  });
});
