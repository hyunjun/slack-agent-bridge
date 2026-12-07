import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { inspect } from 'node:util';

import type { ClaudeGates } from '../../src/adapters/claude.ts';
import { buildClaudeOptions } from '../../src/adapters/claude.ts';
import type { Config } from '../../src/config.ts';
import {
  AMBIGUOUS_ALIASES,
  aliasFromPath,
  aliasProblem,
  bridgePaths,
  CLAUDE_EFFORTS,
  ConfigError,
  configSchema,
  DEFAULT_SECRET_NAMES,
  defaultMaxRunningTurns,
  fenceFor,
  loadSecrets,
  NotRegularFileError,
  parseConfig,
  protectedPaths,
  RESERVED_ALIASES,
  readConfigFile,
  readRegularFile,
  secretValues,
} from '../../src/config.ts';

const HOME = '/Users/you';
const env = { home: HOME };

type Json = Record<string, unknown>;

/** A character by its number: most of those a name must not hold cannot be seen in a source file. */
const chr = (code: number): string => String.fromCodePoint(code);

/** What can stand in the place of a file and never gives its content, or never stops giving it. */
const ENDLESS: readonly (readonly [name: string, put: (path: string) => void])[] = [
  [
    'a named pipe',
    (path) => {
      execFileSync('mkfifo', [path], { env: { PATH: '/usr/bin:/bin' } });
    },
  ],
  ['a link to a device that never ends', (path) => symlinkSync('/dev/zero', path)],
];

/**
 * What a reader of the module does with a file, asked in a process of its own with a time limit.
 * A reader that waits for the file ends with that process, and the test fails instead of holding
 * the suite for ever.
 */
function readElsewhere(
  reader: 'loadSecrets' | 'readConfigFile' | 'readRegularFile',
  file: string,
): { threw: string } | { returned: unknown } {
  const script = [
    `import { loadSecrets, readConfigFile, readRegularFile } from ${JSON.stringify(new URL('../../src/config.ts', import.meta.url).href)};`,
    'const [reader, file, home] = process.argv.slice(1);',
    'const readers = {',
    '  loadSecrets: () => loadSecrets(file),',
    '  readConfigFile: () => readConfigFile(file, { home }),',
    '  readRegularFile: () => readRegularFile(file),',
    '};',
    'let outcome;',
    'try {',
    '  outcome = { returned: readers[reader]() };',
    '} catch (error) {',
    '  outcome = { threw: error.message };',
    '}',
    'process.stdout.write(JSON.stringify(outcome));',
  ].join('\n');
  const output = execFileSync(
    process.execPath,
    ['--input-type=module', '--eval', script, reader, file, HOME],
    { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 20_000, killSignal: 'SIGKILL' },
  );
  return JSON.parse(output);
}

/**
 * A socket under a name, for as long as `look` takes. It is no regular file either, and the one
 * such thing that cannot even be opened.
 */
async function withSocket(path: string, look: () => void): Promise<void> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, resolve);
  });
  try {
    look();
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
}

/** Whether this account opens every file, whatever its mode says. */
const SUPERUSER = process.getuid?.() === 0;

/** Numbers from 0 up to 1 that are the same for the same seed, so a run that fails can be run again. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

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

  it('accepts a machine name of one line, in any script, with spaces and marks inside it', () => {
    const names = [
      'm',
      'mbp',
      'work laptop',
      'mac-mini.local',
      '작업용 맥북',
      // A letter with an accent of its own, a sign with the selector that makes it a picture, and
      // a space that does not break.
      `cafe${chr(0x301)}`,
      `studio ${chr(0x2601)}${chr(0xfe0f)}`,
      `a${chr(0xa0)}b`,
      'm'.repeat(40),
    ];
    for (const name of names) {
      const config = parseConfig({ ...minimal(), machine: { name } }, env);
      assert.equal(config.machine.name, name, JSON.stringify(name));
    }
  });

  it('accepts a model id of one visible word, with the signs an id is written with', () => {
    const models = [
      'm',
      'test-model',
      'provider.test-model-v1:0',
      'global.provider.test-model-5-2',
      'test-model[1m]',
      'arn:aws:bedrock:us-east-1:000000000000:inference-profile/us.provider.test-model-v1:0',
      'arn:aws:bedrock:us-east-1:000000000000:application-inference-profile/abc123xyz',
      'a_b+c=d@e,f;g(h)',
      // Every visible ASCII character but the two quotes and the backslash.
      '!#$%&()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[]^_`abcdefghijklmnopqrstuvwxyz{|}~',
    ];
    for (const model of models) {
      const json = {
        ...minimal(),
        agents: {
          claude: { model, region: 'us-east-1' },
          codex: { model, region: 'us-east-1' },
        },
      };
      const { agents } = parseConfig(json, env);
      assert.deepEqual([agents.claude.model, agents.codex?.model], [model, model], JSON.stringify(model));
    }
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

  describe('the effort of an agent', () => {
    const agent = { model: 'test-model', region: 'us-east-1' };

    /** The configuration as it is read when the Claude agent is given that effort, or none. */
    function withEffort(effort?: string): Config {
      const claude = effort === undefined ? agent : { ...agent, effort };
      return parseConfig({ ...minimal(), agents: { claude } }, env);
    }

    /**
     * The options the Claude driver builds for a session of that effort, as it builds them for
     * every session it opens. It throws for an effort it does not take.
     */
    function driverOptions(effort: string | undefined): ReturnType<typeof buildClaudeOptions> {
      const notCalled = (): never => {
        throw new Error('nothing is called and no process is started in this test');
      };
      const gates: ClaudeGates = { hook: notCalled, canUseTool: notCalled, prompt: notCalled };
      return buildClaudeOptions(
        { claudeConfigDir: join(bridgePaths(HOME).stateDir, 'claude-home') },
        {
          sessionId: 'session-0001',
          agent: 'claude',
          mode: 'ask',
          fence: fenceFor(withEffort(), 'scratch', env),
          model: agent.model,
          ...(effort === undefined ? {} : { effort }),
          instructions: '',
          env: {},
        },
        gates,
        notCalled,
      );
    }

    it('lists the efforts of the Claude agent, frozen', () => {
      assert.deepEqual(CLAUDE_EFFORTS, ['low', 'medium', 'high', 'xhigh', 'max']);
      assert.ok(Object.isFrozen(CLAUDE_EFFORTS));
    });

    it('accepts for the Claude agent every effort on its list, and none at all', () => {
      for (const effort of CLAUDE_EFFORTS) {
        assert.equal(withEffort(effort).agents.claude.effort, effort, effort);
      }
      assert.equal('effort' in withEffort().agents.claude, false, 'absent stays absent');
    });

    it('accepts for the Claude agent only what its driver takes: the driver takes every effort on the list', () => {
      for (const effort of CLAUDE_EFFORTS) {
        // Handed on as the daemon hands it on: what the configuration holds goes to the driver.
        const accepted = withEffort(effort).agents.claude.effort;
        assert.equal(driverOptions(accepted).effort, effort, effort);
      }
      assert.equal('effort' in driverOptions(withEffort().agents.claude.effort), false);
      // What the driver does with a word that is not on the list: it would end the first session.
      assert.throws(() => driverOptions('ultra'), /unsupported effort/);
    });

    it('keeps for the other agent the rule of a lower-case word', () => {
      for (const effort of ['high', 'minimal', 'ultra', 'x']) {
        const codex = { ...agent, effort };
        const config = parseConfig({ ...minimal(), agents: { claude: agent, codex } }, env);
        assert.equal(config.agents.codex?.effort, effort, effort);
      }
    });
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

    assert.equal(config.defaults.project, 'agent-scratch');
    assert.deepEqual(Object.keys(config.projects), ['agent-scratch', 'website']);
    // The practice project is named as `init` names it: by the alias of its directory.
    assert.equal(example.projects['agent-scratch'].path, '~/agent-scratch');
    assert.equal(aliasFromPath(example.projects['agent-scratch'].path), 'agent-scratch');
    assert.equal(config.projects.website?.path, '/Users/you/projects/website');
    assert.deepEqual(config.projects.website?.allowWrite, ['/Users/you/.npm']);
    // The example shows what this version uses: the one agent it starts, and no log channel.
    assert.deepEqual(Object.keys(example.agents), ['claude'], 'the example shows the one agent');
    assert.equal(example.defaults.agent, 'claude', 'the default agent of the example is that one');
    assert.deepEqual(Object.keys(example.agents.claude).sort(), ['effort', 'model', 'region']);
    assert.ok(CLAUDE_EFFORTS.includes(example.agents.claude.effort), 'the example shows an effort');
    assert.deepEqual(
      Object.keys(example.slack),
      ['teamId', 'ownerUserId'],
      'the example shows no log channel',
    );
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
      config.projects['agent-scratch']?.secretNames,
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
    for (const alias of ['0', '7', '12', '007', '2024', '10000000000000000001']) {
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
      // The name stands in every card and in the agents' instructions: nothing in it breaks the
      // line, goes unseen or reorders what is shown around it.
      ...(
        [
          ['a carriage return', 'a\rb'],
          ['a next-line control character', `a${chr(0x85)}b`],
          ['a line separator', `a${chr(0x2028)}b`],
          ['a paragraph separator', `a${chr(0x2029)}b`],
          ['a right-to-left override', `mbp${chr(0x202e)}gpj.exe`],
          ['a left-to-right override', `mbp${chr(0x202d)}x`],
          ['a bidirectional embedding at its start', `${chr(0x202b)}mbp`],
          ['a pop of the bidirectional formatting at its end', `mbp${chr(0x202c)}`],
          ['a bidirectional isolate', `a${chr(0x2066)}b${chr(0x2069)}c`],
          ['a right-to-left mark', `mbp${chr(0x200f)}`],
          ['an Arabic letter mark', `a${chr(0x061c)}b`],
          ['a zero-width space', `m${chr(0x200b)}bp`],
          ['a zero-width joiner', `m${chr(0x200d)}bp`],
          ['a word joiner', `m${chr(0x2060)}bp`],
          ['a byte order mark inside it', `m${chr(0xfeff)}bp`],
          ['a soft hyphen', `m${chr(0xad)}bp`],
          ['a tag character', `mbp${chr(0xe0061)}`],
          ['a space at its start', ' mbp'],
          ['a no-break space at its end', `mbp${chr(0xa0)}`],
        ] as const
      ).map(([what, name]) => ({
        name: `a machine name with ${what}`,
        json: { ...minimal(), machine: { name } },
        key: 'machine.name',
        message: /^must be a short single-line name$/,
      })),
      {
        name: 'a machine name of 41 characters',
        json: { ...minimal(), machine: { name: 'm'.repeat(41) } },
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
      // A model id is one visible word: what is not seen in it would be stored with it, and the
      // model service would then refuse every turn with nothing to see.
      ...(
        [
          ['a zero-width space left by a paste', `test${chr(0x200b)}-model`],
          ['a zero-width space at its end', `test-model${chr(0x200b)}`],
          ['a zero-width space at its start', `${chr(0x200b)}test-model`],
          ['a zero-width non-joiner', `test${chr(0x200c)}-model`],
          ['a zero-width joiner', `test${chr(0x200d)}-model`],
          ['a word joiner', `test${chr(0x2060)}-model`],
          ['a soft hyphen', `test${chr(0xad)}model`],
          ['a byte order mark at its start', `${chr(0xfeff)}test-model`],
          ['a left-to-right mark', `test-model${chr(0x200e)}`],
          ['a right-to-left override', `test${chr(0x202e)}-model`],
          ['a bidirectional isolate', `test${chr(0x2066)}-model${chr(0x2069)}`],
          ['an Arabic letter mark', `test${chr(0x061c)}-model`],
          ['a vowel separator that is not seen', `test${chr(0x180e)}-model`],
          ['a tag character', `test-model${chr(0xe0061)}`],
          ['a line separator', `test${chr(0x2028)}-model`],
          ['a paragraph separator', `test${chr(0x2029)}-model`],
          ['a next-line control character', `test${chr(0x85)}-model`],
          ['a NUL', `test${chr(0)}-model`],
          ['an escape character', `test${chr(0x1b)}-model`],
          ['a tab', 'test\t-model'],
          ['a line break at its end', 'test-model\n'],
          ['a no-break space', `test${chr(0xa0)}model`],
          ['an ideographic space', `test${chr(0x3000)}model`],
          ['a single quote', "test'model"],
          ['a backslash', 'test\\model'],
          // Ids are written in ASCII. Beyond it stand the characters nobody sees that no class of
          // Unicode names as such, and letters that look like the ASCII ones.
          ['a variation selector', `test-model${chr(0xfe0f)}`],
          ['a combining grapheme joiner', `test${chr(0x034f)}-model`],
          ['a Hangul filler', `test${chr(0x3164)}-model`],
          ['a blank braille pattern', `test${chr(0x2800)}-model`],
          ['a private-use character', `test${chr(0xe000)}-model`],
          ['half of a surrogate pair', `test${chr(0xd800)}-model`],
          ['an object replacement character', `test${chr(0xfffc)}-model`],
          ['a Cyrillic letter that looks like a Latin one', `test-m${chr(0x043e)}del`],
          ['a letter with an accent', `test-mod${chr(0xe9)}l`],
          ['Hangul', `${chr(0xbaa8)}${chr(0xb378)}`],
          ['a full-width letter', `test-${chr(0xff4d)}odel`],
          ['a delete character', `test${chr(0x7f)}-model`],
        ] as const
      ).map(([what, model]) => ({
        name: `a model with ${what}`,
        json: { ...minimal(), agents: { claude: { ...agent, model } } },
        key: 'agents.claude.model',
        message: /^must be a model id of visible ASCII characters, without spaces, quotes or backslashes$/,
      })),
      {
        name: 'a model of the other agent with a zero-width space',
        json: {
          ...minimal(),
          agents: { claude: agent, codex: { ...agent, model: `test${chr(0x200b)}-model` } },
        },
        key: 'agents.codex.model',
        message: /^must be a model id of visible ASCII characters, without spaces, quotes or backslashes$/,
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
        message: /^must be one of low, medium, high, xhigh, max$/,
      },
      // The Claude agent takes the efforts of its driver and no other word: a typing mistake is
      // found when the configuration is read, and not when the first session opens.
      ...(
        [
          ['a word its driver does not take', 'ultra'],
          ['a level that is misspelled', 'medum'],
          ['a level in capital letters', 'Medium'],
          ['a level with a space behind it', 'high '],
          ['a level with a line break behind it', 'high\n'],
          ['two levels', 'low,high'],
          ['a level of another agent', 'minimal'],
          ['the name of a property every object has', 'constructor'],
          ['an empty word', ''],
        ] as const
      ).map(([what, effort]) => ({
        name: `an effort of the Claude agent that is ${what}`,
        json: { ...minimal(), agents: { claude: { ...agent, effort } } },
        key: 'agents.claude.effort',
        message: /^must be one of low, medium, high, xhigh, max$/,
      })),
      {
        name: 'an effort of the Claude agent that is no text',
        json: { ...minimal(), agents: { claude: { ...agent, effort: 3 } } },
        key: 'agents.claude.effort',
      },
      {
        name: 'a misspelled setting of the Claude agent',
        json: { ...minimal(), agents: { claude: { ...agent, efort: 'medium' } } },
        key: 'agents.claude.efort',
        message: /unknown key/,
      },
      {
        name: 'a misspelled setting of the other agent',
        json: { ...minimal(), agents: { claude: agent, codex: { ...agent, efort: 'medium' } } },
        key: 'agents.codex.efort',
        message: /unknown key/,
      },
      {
        name: 'an effort of the other agent that is no lower-case word',
        json: { ...minimal(), agents: { claude: agent, codex: { ...agent, effort: 'very high' } } },
        key: 'agents.codex.effort',
        message: /^must be a lower-case word such as "medium"$/,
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

// ----------------------------------------------------------------------------- aliases

/** What `parseConfig` says about the alias of a project; undefined when it takes the alias. */
function aliasIssue(alias: string): string | undefined {
  return issuesOf(withProject({ path: '~/work' }, alias)).find((issue) => issue.key === `projects.${alias}`)
    ?.message;
}

describe('aliasProblem', () => {
  it('is the check parseConfig applies to the alias of a project: the same verdict in the same words', () => {
    const aliases = [
      ...['a', '9lives', 'web-site', 'web_site', 'x-', 'claude2', 'git2', '0x10', 'constructor'],
      ...['Scratch', 'my project', '-web', '_web', 'web.site', 'wéb', 'web/site', '', '__proto__'],
      ...['0', '12', '2024', ...RESERVED_ALIASES, ...AMBIGUOUS_ALIASES],
    ];
    for (const alias of aliases) {
      assert.equal(aliasProblem(alias), aliasIssue(alias), JSON.stringify(alias));
    }
    assert.equal(aliasProblem('web-site'), undefined);
    assert.match(aliasProblem('Web') ?? '', /alias must start with/);
    assert.match(aliasProblem('auto') ?? '', /reserved word/);
    assert.match(aliasProblem('12') ?? '', /only of digits/);
    assert.match(aliasProblem('git') ?? '', /ordinary text/);
  });
});

describe('aliasFromPath', () => {
  /** A directory as it is written, and the alias it gets when nobody names one. */
  const named: readonly (readonly [path: string, alias: string, why: string])[] = [
    ['bookmarks', 'bookmarks', 'a name that is an alias already'],
    ['~/bookmarks', 'bookmarks', 'the last name of a path below the home directory'],
    ['/srv/work/bookmarks', 'bookmarks', 'the last name of an absolute path'],
    ['work/bookmarks', 'bookmarks', 'the last name of a relative path'],
    ['~/agent-scratch', 'agent-scratch', 'the directory init offers'],
    ['~/bookmarks/', 'bookmarks', 'a separator at the end is ignored'],
    ['~/bookmarks///', 'bookmarks', 'and so are several'],
    ['~/bookmarks/.', 'bookmarks', 'a "." segment names nothing'],
    ['~//work//bookmarks', 'bookmarks', 'an empty segment names nothing'],
    ['My Repo', 'my-repo', 'lower case, and a space becomes "-"'],
    ['~/Projects/WebSite', 'website', 'lower case'],
    ['repo.git', 'repo-git', 'a dot becomes "-"'],
    ['v1.2.3', 'v1-2-3', 'every dot becomes one'],
    ['foo_bar', 'foo_bar', 'an underscore stays'],
    ['foo-bar', 'foo-bar', 'a "-" stays'],
    ['foo--bar', 'foo-bar', 'two of them are one'],
    ['foo----bar', 'foo-bar', 'and so is a longer run of them'],
    ['a  &  b', 'a-b', 'a run of characters an alias cannot hold becomes one "-"'],
    ['a - b', 'a-b', 'a "-" between two such runs is one run with them'],
    ['a.-.b', 'a-b', 'and so is one between two dots'],
    ['one--two - three', 'one-two-three', 'every run in a name becomes one "-"'],
    ['foo__bar', 'foo__bar', 'a run of underscores is left as written'],
    ['a_-_b', 'a_-_b', 'also beside a "-"'],
    ['a_--_b', 'a_-_b', 'where only the run of "-" becomes one'],
    ['.dotfiles', 'dotfiles', 'what an alias cannot begin with is cut from the start'],
    ['_private', 'private', 'an underscore at the start'],
    ['-dashed', 'dashed', 'a "-" at the start'],
    ['.._-x', 'x', 'all of it'],
    ['draft (copy)', 'draft-copy', 'no "-" stays at the end'],
    ['trailing-', 'trailing', 'also one that was written'],
    ['__init__', 'init__', 'an underscore at the end stays'],
    ['9lives', '9lives', 'a digit may begin an alias'],
    ['2024-site', '2024-site', 'digits with something else'],
    ['12.30', '12-30', 'digits with a sign between them are not digits only'],
    ['git2', 'git2', 'a name that only begins with a word ordinary text uses'],
    ['my-auto', 'my-auto', 'a name that only holds a reserved word'],
    ['constructor', 'constructor', 'a name every object has'],
    [`Caf${chr(0xe9)}`, 'cafe', 'a letter with an accent, written as one character'],
    [`Cafe${chr(0x301)}`, 'cafe', 'the same name written as a letter and an accent'],
    [`r${chr(0xe9)}sum${chr(0xe9)}`, 'resume', 'an accent inside is dropped, and its letter stays'],
    [`re${chr(0x301)}sume${chr(0x301)}`, 'resume', 'also where the accents are written apart'],
    [`${chr(0xc5)}ngstr${chr(0xf6)}m`, 'angstrom', 'a ring and two dots are such marks too'],
    [`Cr${chr(0xe8)}me Br${chr(0xfb)}l${chr(0xe9)}e`, 'creme-brulee', 'marks go, a space becomes "-"'],
    [`a${chr(0x301)}${chr(0x308)}b`, 'ab', 'two marks on one letter both go'],
    [`${chr(0x301)}notes`, 'notes', 'a mark in front of the name goes as well'],
    [`1${chr(0xfe0f)}${chr(0x20e3)}st`, '1st', 'the frame of a keycap and its selector are marks too'],
    [`a${chr(0x903)}b`, 'ab', 'and so is a mark that takes room of its own'],
    [`S${chr(0xf8)}ren`, 's-ren', 'a letter that is no letter with a mark becomes "-"'],
    ['북마크-bookmarks', 'bookmarks', 'letters of another script in front'],
    ['notes 메모', 'notes', 'letters of another script behind'],
    ['a'.repeat(40), 'a'.repeat(40), 'forty characters stay'],
    ['a'.repeat(41), 'a'.repeat(40), 'a longer alias is cut at forty'],
    [`${'a'.repeat(30)} ${'b'.repeat(30)}`, `${'a'.repeat(30)}-${'b'.repeat(9)}`, 'wherever the cut falls'],
    [`${'a'.repeat(39)}-b`, 'a'.repeat(39), 'a "-" the cut leaves at the end is dropped'],
    [`${'a'.repeat(39)} - b`, 'a'.repeat(39), 'also one that stands for a run'],
    [`${'a'.repeat(39)}_b`, `${'a'.repeat(39)}_`, 'an underscore the cut leaves at the end stays'],
    [`.${'a'.repeat(41)}`, 'a'.repeat(40), 'what is cut from the start does not count'],
    [`e${chr(0x301)}`.repeat(41), 'e'.repeat(40), 'and neither do the marks'],
    [`${'1'.repeat(39)}x${'2'.repeat(9)}`, `${'1'.repeat(39)}x`, 'digits with a letter among the forty'],
  ];

  /** A directory that has no alias unless somebody names one. */
  const unnamed: readonly (readonly [path: string, why: string])[] = [
    ['2024', 'a name of digits only'],
    ['~/007', 'a name of digits only, in a path'],
    ['auto', 'a reserved word'],
    ['~/Claude', 'a reserved word in another case'],
    ['CODEX', 'a reserved word in capitals'],
    ['.ask', 'a reserved word behind a dot'],
    ['git', 'a word ordinary text puts before a colon'],
    ['~/work/.git', 'such a word behind a dot'],
    ['HTTP', 'such a word in capitals'],
    ['localhost/', 'such a word before a separator'],
    ['북마크', 'a name in another script'],
    ['~/日本語', 'a name in another script, in a path'],
    ['---', 'a name of dashes'],
    ['...', 'a name of dots'],
    ['_-_', 'a name without a letter or a digit'],
    [`${chr(0x301)}${chr(0x308)}`, 'a name of marks'],
    [`a${chr(0x301)}uto`, 'a reserved word under an accent'],
    [`g${chr(0x308)}it`, 'a word ordinary text puts before a colon, under two dots'],
    [`20${chr(0x301)}24`, 'digits with nothing but a mark between them'],
    ['1'.repeat(41), 'more than forty digits'],
    [`${'1'.repeat(40)}x`, 'a name of which the cut leaves digits only'],
    [`${'1'.repeat(39)}-x`, 'a name of which the cut leaves digits and a "-"'],
    ['', 'no path at all'],
    ['/', 'the root, which has no last name'],
    ['~', 'the home directory by its sign'],
    ['~/', 'the home directory by its sign, with a separator'],
    ['.', 'the directory one stands in'],
    ['..', 'the directory above'],
    ['~/work/..', 'a path that ends in ".."'],
  ];

  for (const [path, alias, why] of named) {
    it(`gives ${JSON.stringify(path)} the alias ${JSON.stringify(alias)}: ${why}`, () => {
      assert.equal(aliasFromPath(path), alias);
    });
  }

  for (const [path, why] of unnamed) {
    it(`gives ${JSON.stringify(path)} no alias: ${why}`, () => {
      assert.equal(aliasFromPath(path), undefined);
    });
  }

  it('gives no alias for a word the configuration refuses, in whatever case and place it is written', () => {
    for (const word of [...RESERVED_ALIASES, ...AMBIGUOUS_ALIASES]) {
      const upper = word.toUpperCase();
      for (const path of [word, upper, `~/${word}`, `/srv/${upper}/`, `.${word}`, `${word}-`, `_${word}.`]) {
        assert.equal(aliasFromPath(path), undefined, path);
      }
      // A longer name that only holds the word is a name of its own.
      assert.equal(aliasFromPath(`~/${word}-notes`), `${word}-notes`);
    }
  });

  /**
   * Names made of what a directory can be called: letters of both cases and of other scripts,
   * digits, the signs an alias holds and those it does not, marks, separators and dots. They are
   * the same at every run: most of them short, and every sixth as long as sixty such pieces,
   * which is longer than an alias the function makes.
   */
  function generatedNames(): string[] {
    const pieces = [
      ...'abcxyzABCXYZ0123456789',
      ...['-', '_', '.', ' ', '/', '~', '+', '(', ')', '&', "'", ','],
      ...[chr(0xe9), chr(0x301), '한', '日', chr(0x200b), chr(0x1f600)],
      ...['auto', 'git', 'claude', 'http', '..'],
    ];
    const random = seeded(20261206);
    return Array.from({ length: 6000 }, (_, round) => {
      const length = 1 + Math.floor(random() * (round % 6 === 5 ? 60 : 12));
      return Array.from({ length }, () => pieces[Math.floor(random() * pieces.length)]).join('');
    });
  }

  it('returns only an alias that aliasProblem passes and parseConfig takes, in the table and for any name', () => {
    const taken = (alias: string | undefined, path: string): void => {
      if (alias === undefined) return;
      assert.equal(aliasProblem(alias), undefined, JSON.stringify(path));
      assert.deepEqual(issuesOf(withProject({ path: '~/work' }, alias)), [], JSON.stringify(path));
    };
    for (const [path] of named) taken(aliasFromPath(path), path);
    for (const [path] of unnamed) taken(aliasFromPath(path), path);

    let withAlias = 0;
    let longest = 0;
    for (const path of generatedNames()) {
      const alias = aliasFromPath(path);
      taken(alias, path);
      if (alias === undefined) continue;
      withAlias += 1;
      longest = Math.max(longest, alias.length);
      // It begins as an alias begins, and no "-" is left at its end.
      assert.match(alias, /^[a-z0-9](?:[a-z0-9_-]*[a-z0-9_])?$/, JSON.stringify(path));
      // No two "-" follow each other, and it is no longer than forty characters.
      assert.equal(alias.includes('--'), false, JSON.stringify(path));
      assert.ok(alias.length <= 40, JSON.stringify(path));
    }
    assert.ok(withAlias > 1000, 'the generated names are not all without an alias');
    assert.equal(longest, 40, 'some of the generated names are longer than an alias the function makes');
  });

  it('makes no alias of a name that has none by the plain rule: lower case, and one "-" for every run of what an alias cannot hold', () => {
    /** The alias of the last name of a path by that rule alone, where the configuration takes it. */
    const plain = (path: string): string | undefined => {
      const name =
        path
          .split('/')
          .filter((segment) => segment !== '' && segment !== '.')
          .at(-1) ?? '';
      const alias = name
        .normalize('NFD')
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^[^a-z0-9]+/, '')
        .replace(/-+$/, '');
      return aliasProblem(alias) === undefined ? alias : undefined;
    };
    assert.equal(plain('~/work/My Repo/'), 'my-repo', 'the rule of this test is one that makes aliases');

    // Marks that go, runs of "-" that become one and the cut reshape an alias or take it away.
    const paths = [...named.map(([path]) => path), ...unnamed.map(([path]) => path), ...generatedNames()];
    let without = 0;
    for (const path of paths) {
      if (plain(path) !== undefined) continue;
      without += 1;
      assert.equal(aliasFromPath(path), undefined, JSON.stringify(path));
    }
    assert.ok(without > 500, 'many of the names have no alias by the plain rule');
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

// ----------------------------------------------------------------------------- files

describe('readRegularFile', () => {
  let dir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bridge-file-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** The code of the system's own error that reading a path ends with. */
  function systemCode(path: string): string | undefined {
    try {
      readRegularFile(path);
    } catch (error) {
      assert.equal(error instanceof NotRegularFileError, false, 'the error of the system, as it is');
      return (error as NodeJS.ErrnoException).code;
    }
    return assert.fail('expected readRegularFile to throw');
  }

  it('gives the content of a file as it is, also through a link', () => {
    const file = join(dir, 'a.txt');
    const content = `${chr(0xfeff)}first line\r\nsecond line\n한글\n`;
    writeFileSync(file, content);
    assert.equal(readRegularFile(file), content);
    symlinkSync(file, join(dir, 'link'));
    assert.equal(readRegularFile(join(dir, 'link')), content);
    writeFileSync(join(dir, 'empty'), '');
    assert.equal(readRegularFile(join(dir, 'empty')), '');
  });

  it('throws the error of the system where there is nothing, and for a directory', () => {
    writeFileSync(join(dir, 'a.txt'), 'content');
    symlinkSync(join(dir, 'nowhere'), join(dir, 'dangling'));
    assert.equal(systemCode(join(dir, 'absent')), 'ENOENT');
    assert.equal(systemCode(join(dir, 'dangling')), 'ENOENT', 'a link that leads nowhere');
    assert.equal(systemCode(join(dir, 'a.txt', 'below')), 'ENOTDIR');
    assert.equal(systemCode(dir), 'EISDIR');
  });

  it('throws the error of the system for a file and for a directory the account may not open', {
    skip: SUPERUSER ? 'the superuser opens everything' : false,
  }, () => {
    const file = join(dir, 'a.txt');
    writeFileSync(file, 'content');
    const folder = join(dir, 'folder');
    mkdirSync(folder);
    for (const path of [file, folder]) {
      chmodSync(path, 0o000);
      try {
        assert.equal(systemCode(path), 'EACCES');
      } finally {
        chmodSync(path, 0o700);
      }
    }
  });

  it('refuses a device in the place of the file before anything is read from it', () => {
    assert.throws(
      () => readRegularFile('/dev/null'),
      (error: unknown) =>
        error instanceof NotRegularFileError &&
        error.name === 'NotRegularFileError' &&
        error.file === '/dev/null' &&
        error.message === '/dev/null is not a regular file',
    );
  });

  for (const [name, put] of ENDLESS) {
    it(`does not wait for ${name} in the place of the file, and refuses it as no regular file`, () => {
      const file = join(dir, 'a.txt');
      put(file);
      assert.deepEqual(readElsewhere('readRegularFile', file), { threw: `${file} is not a regular file` });
    });
  }

  it('refuses a socket in the place of the file as no regular file, although nothing can open it', async () => {
    const file = join(dir, 'a.txt');
    await withSocket(file, () => {
      assert.throws(
        () => readRegularFile(file),
        (error: unknown) => error instanceof NotRegularFileError && error.file === file,
      );
    });
  });

  it('shows a regular file to the inspection, and passes on what that throws', () => {
    const file = join(dir, 'a.txt');
    writeFileSync(file, 'content');
    chmodSync(file, 0o640);
    const seen: string[] = [];
    const text = readRegularFile(file, (stat) => {
      seen.push(
        `${stat.isFile() ? 'a file' : 'no file'} of ${stat.size} bytes, mode ${(stat.mode & 0o777).toString(8)}`,
      );
    });
    assert.equal(text, 'content');
    assert.deepEqual(seen, ['a file of 7 bytes, mode 640']);

    const refusal = new Error('not this file');
    assert.throws(
      () =>
        readRegularFile(file, () => {
          throw refusal;
        }),
      (error: unknown) => error === refusal,
    );
  });

  it('shows the file to the inspection before anything is read from it', () => {
    const file = join(dir, 'a.txt');
    writeFileSync(file, 'what the file held when it was opened');
    assert.equal(
      readRegularFile(file, () => writeFileSync(file, 'what was written into it during the inspection')),
      'what was written into it during the inspection',
    );
  });

  it('reads the file it showed to the inspection, also when another has taken its place by then', () => {
    const file = join(dir, 'a.txt');
    const other = join(dir, 'b.txt');
    writeFileSync(file, 'the file that was judged');
    writeFileSync(other, 'another file');
    assert.equal(
      readRegularFile(file, () => renameSync(other, file)),
      'the file that was judged',
    );
    assert.equal(readRegularFile(file), 'another file');
  });

  it('shows the inspection nothing that is no regular file', () => {
    let shown = 0;
    const count = (): void => {
      shown += 1;
    };
    assert.throws(() => readRegularFile(dir, count), { code: 'EISDIR' });
    assert.throws(() => readRegularFile('/dev/null', count), NotRegularFileError);
    assert.throws(() => readRegularFile(join(dir, 'absent'), count), { code: 'ENOENT' });
    assert.equal(shown, 0);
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

  it('refuses a device in the place of the file before anything is read from it', () => {
    const { error } = failure('/dev/null');
    assert.equal(error.file, '/dev/null');
    assert.deepEqual(error.issues, [{ key: '(file)', message: 'is not a regular file' }]);
  });

  for (const [name, put] of ENDLESS) {
    it(`does not wait for ${name} in the place of the file, and refuses it as no regular file`, () => {
      const file = join(dir, 'config.json');
      put(file);
      assert.deepEqual(readElsewhere('readConfigFile', file), {
        threw: `invalid configuration in ${file}:\n  (file): is not a regular file`,
      });
    });
  }

  it('refuses a socket in the place of the file as no regular file, although nothing can open it', async () => {
    const file = join(dir, 'config.json');
    await withSocket(file, () => {
      const { error } = failure(file);
      assert.equal(error.message, `invalid configuration in ${file}:\n  (file): is not a regular file`);
    });
  });

  it('names the code of the system for a file it may not open and for a directory it may not open', {
    skip: SUPERUSER ? 'the superuser opens everything' : false,
  }, () => {
    const file = configFile(JSON.stringify(minimal()));
    const folder = join(dir, 'folder');
    mkdirSync(folder);
    for (const path of [file, folder]) {
      chmodSync(path, 0o000);
      try {
        assert.deepEqual(failure(path).error.issues, [{ key: '(file)', message: 'cannot be read (EACCES)' }]);
      } finally {
        chmodSync(path, 0o700);
      }
    }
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

  for (const [name, put] of ENDLESS) {
    it(`does not wait for ${name} in the place of the file, and refuses it as no regular file`, () => {
      const file = join(dir, 'slack.env');
      put(file);
      assert.deepEqual(readElsewhere('loadSecrets', file), {
        threw: `secrets file ${file} is not a regular file`,
      });
    });
  }

  it('refuses a socket in the place of the file as no regular file, although nothing can open it', async () => {
    const file = join(dir, 'slack.env');
    await withSocket(file, () => {
      assert.throws(() => loadSecrets(file), { message: `secrets file ${file} is not a regular file` });
    });
  });

  it('names the code of the system for a file that is not there and for one it may not open', {
    skip: SUPERUSER ? 'the superuser opens everything' : false,
  }, () => {
    const absent = join(dir, 'absent.env');
    assert.throws(() => loadSecrets(absent), { message: `cannot open secrets file ${absent}: ENOENT` });
    const file = secretsFile('KEY=value\n', 0o000);
    assert.throws(() => loadSecrets(file), { message: `cannot open secrets file ${file}: EACCES` });
  });

  it('names the code for a file name that no call of the system takes, as for one the system refuses', () => {
    // A name with a NUL in it, and what is no name at all, are refused before the system is asked.
    const file = join(dir, `a${chr(0)}b.env`);
    assert.throws(
      () => loadSecrets(file),
      (error) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, `cannot open secrets file ${file}: ERR_INVALID_ARG_VALUE`);
        assert.equal((error.cause as NodeJS.ErrnoException).code, 'ERR_INVALID_ARG_VALUE');
        return true;
      },
    );
    assert.throws(() => loadSecrets(undefined as unknown as string), {
      message: 'cannot open secrets file undefined: ERR_INVALID_ARG_TYPE',
    });
  });

  describe('lines it cannot read', () => {
    const SECRET = 'do-not-repeat-me';
    /** A value as it is pasted on a line of its own: with "=" at its end it reads as a key. */
    const PASTED = 'doNotRepeatMeEither';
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
        message: /: the key of line 1 is set twice$/,
      },
      {
        name: 'a value pasted twice on lines of its own, where it reads as a key',
        lines: ['A=1', `${PASTED}=`, '', `${PASTED}=`],
        line: 4,
        message: /: the key of line 2 is set twice$/,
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
            for (const planted of [SECRET, PASTED]) {
              assert.equal(error.message.includes(planted), false, 'nothing of a line leaks into the error');
            }
            return true;
          },
        );
      });
    }

    it('names a key that is set twice by the file and the two lines, and by nothing else', () => {
      const file = secretsFile('A=1\nB=2\n\nexport A=3\n');
      assert.throws(() => loadSecrets(file), {
        message: `secrets file ${file} line 4: the key of line 1 is set twice`,
      });
    });
  });

  describe('a file it refuses, whatever stands in it', () => {
    /** Stands in every key, every value and every comment of a generated file. */
    const MARKER = 'PLANTED';
    /** Files generated for each way of breaking one. */
    const ROUNDS = 40;

    /**
     * The ways the reader refuses a line, each as the lines that break a file. `key` and `value`
     * hold the marker; a way of two lines is one that only the second line shows.
     */
    const BROKEN: readonly (readonly [name: string, lines: (key: string, value: string) => string[]])[] = [
      ['a line without "="', (key, value) => [`${key} ${value}`]],
      ['a value on a line of its own', (_key, value) => [value]],
      ['an export without a value', (key) => [`export ${key}`]],
      ['a key that starts with a digit', (key, value) => [`7${key}=${value}`]],
      ['a key with a dash', (key, value) => [`${key}-${key}=${value}`]],
      ['a key with a dot', (key, value) => [`${key}.${key}=${value}`]],
      ['a key of two words', (key, value) => [`${key} ${key}=${value}`]],
      ['a missing key', (_key, value) => [`=${value}`]],
      ['a double quote that is not closed', (key, value) => [`${key}="${value}`]],
      ['a single quote that is not closed', (key, value) => [`${key}='${value}`]],
      ['quotes that do not match', (key, value) => [`${key}="${value}'`]],
      ['text after the closing quote', (key, value) => [`${key}="${value}" ${value}`]],
      ['a comment after a quoted value', (key, value) => [`${key}='${value}' # ${value}`]],
      ['a quoted value that holds its own kind of quote', (key, value) => [`${key}="${value}"${value}"`]],
      ['a bare value with a space', (key, value) => [`${key}=${value} ${value}`]],
      ['a comment after a bare value', (key, value) => [`${key}=${value} # ${value}`]],
      ['a key that is set twice', (key, value) => [`${key}=${value}`, `${key}=${value}${value}`]],
      [
        'a key that is set twice, once with export',
        (key, value) => [`export ${key}=${value}`, `${key} = "${value}"`],
      ],
      [
        'a value pasted twice on lines of its own that ends in "="',
        (_key, value) => [`${value}=`, `${value}=`],
      ],
    ];

    /** Everything of an error that somebody could print or log. */
    const printed = (error: Error): string =>
      [error.message, String(error), error.stack ?? '', inspect(error, { depth: 8 })].join('\n');

    /** Lines the reader takes, in every form it takes them. Each key, value and comment holds the marker. */
    const readable = (random: () => number): string[] => {
      const pick = <T>(of: readonly T[]): T => of[Math.floor(random() * of.length)] as T;
      const lines: string[] = [];
      const count = 1 + Math.floor(random() * 5);
      for (let index = 0; index < count; index += 1) {
        const key = `${pick(['', '_', 'K'])}${MARKER}_${index}`;
        const value = `${MARKER}${Math.floor(random() * 1e6)}`;
        lines.push(
          pick([
            `${key}=${value}`,
            `export ${key}=${value}`,
            `${key} = ${value}`,
            `${key}="${value} ${value}"`,
            `${key}='${value}#${value}'`,
            `  ${key}=${value}=${value}  `,
            `${key}=`,
          ]),
        );
        if (random() < 0.4) lines.push(pick(['', '   ', `# ${MARKER}`, `  # ${key}=${value}`]));
      }
      return lines;
    };

    for (const [index, [name, breakWith]] of BROKEN.entries()) {
      it(`names the file and the line of ${name}, and repeats nothing that stands in the file`, () => {
        for (let round = 0; round < ROUNDS; round += 1) {
          const random = seeded(index * 1000 + round);
          const lines = readable(random);
          const broken = breakWith(`${MARKER}_broken`, `${MARKER}${Math.floor(random() * 1e6)}`);
          const first = Math.floor(random() * (lines.length + 1));
          lines.splice(first, 0, broken[0] ?? '');
          let last = first;
          if (broken[1] !== undefined) {
            last = first + 1 + Math.floor(random() * (lines.length - first));
            lines.splice(last, 0, broken[1]);
          }
          const text = `${random() < 0.2 ? chr(0xfeff) : ''}${lines.join(random() < 0.5 ? '\n' : '\r\n')}`;
          const file = secretsFile(random() < 0.5 ? `${text}\n` : text);
          const where = `seed ${index * 1000 + round}`;
          assert.throws(
            () => loadSecrets(file),
            (error) => {
              assert.ok(error instanceof Error, where);
              assert.equal(printed(error).includes(MARKER), false, `${where}: ${printed(error)}`);
              assert.ok(error.message.startsWith(`secrets file ${file} line ${last + 1}: `), where);
              if (last !== first) {
                assert.ok(error.message.endsWith(`: the key of line ${first + 1} is set twice`), where);
              }
              return true;
            },
          );
        }
      });
    }

    it('names the file and its mode, and repeats nothing that stands in a file others can access', () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const file = secretsFile(`${readable(seeded(round)).join('\n')}\n`, 0o644);
        assert.throws(
          () => loadSecrets(file),
          (error) => {
            assert.ok(error instanceof Error);
            assert.equal(printed(error).includes(MARKER), false, printed(error));
            return error.message.startsWith(`secrets file ${file} has mode 0644;`);
          },
        );
      }
    });

    it('reads every generated file that nothing broke', () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const secrets = loadSecrets(secretsFile(`${readable(seeded(round)).join('\n')}\n`));
        assert.ok(Object.keys(secrets).length > 0);
        for (const key of Object.keys(secrets)) assert.ok(key.includes(MARKER), key);
      }
    });
  });

  describe('example files', () => {
    const examples: { name: string; keys: Record<string, string> }[] = [
      { name: 'slack.example.env', keys: { SLACK_BOT_TOKEN: 'replace-me', SLACK_APP_TOKEN: 'replace-me' } },
      { name: 'agent.example.env', keys: { AWS_BEARER_TOKEN_BEDROCK: 'replace-me' } },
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

// ----------------------------------------------------------------------------- secretValues

describe('secretValues', () => {
  /** Whatever stands under the key must never be shown or logged. */
  const SECRET = 'secret';
  /** Nothing that stands under the key is a secret. */
  const HARMLESS = 'harmless';
  /** A key of the agent's own switches and numbers: a switch or a number is no secret, anything else is. */
  const BY_VALUE = 'by value';

  /** What a key of a secrets file says about the value under it. */
  const table: readonly (readonly [key: string, holds: 'secret' | 'harmless' | 'by value'])[] = [
    // What the bridge and its agents authenticate with.
    ['SLACK_BOT_TOKEN', SECRET],
    ['SLACK_APP_TOKEN', SECRET],
    ['AWS_BEARER_TOKEN_BEDROCK', SECRET],
    ['AWS_ACCESS_KEY_ID', SECRET],
    ['AWS_SECRET_ACCESS_KEY', SECRET],
    ['AWS_SESSION_TOKEN', SECRET],
    ['ANTHROPIC_API_KEY', SECRET],
    ['ANTHROPIC_AUTH_TOKEN', SECRET],
    ['OPENAI_API_KEY', SECRET],
    ['GH_TOKEN', SECRET],
    // Where the model service is, which model is asked, and as whom.
    ['AWS_REGION', HARMLESS],
    ['AWS_DEFAULT_REGION', HARMLESS],
    ['AWS_PROFILE', HARMLESS],
    ['ANTHROPIC_MODEL', HARMLESS],
    ['ANTHROPIC_SMALL_FAST_MODEL', HARMLESS],
    ['ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION', HARMLESS],
    ['ANTHROPIC_DEFAULT_HAIKU_MODEL', HARMLESS],
    ['ANTHROPIC_DEFAULT_SONNET_MODEL', HARMLESS],
    ['ANTHROPIC_DEFAULT_OPUS_MODEL', HARMLESS],
    ['ANTHROPIC_DEFAULT_OPUS_4_MODEL', HARMLESS],
    // Switches and numbers of the agent.
    ['CLAUDE_CODE_USE_BEDROCK', BY_VALUE],
    ['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', BY_VALUE],
    ['CLAUDE_CODE_MAX_RETRIES', BY_VALUE],
    ['CLAUDE_CODE_HTTPS_PROXY', BY_VALUE],
    ['CLAUDE_CODE_', BY_VALUE],
    ['BASH_DEFAULT_TIMEOUT_MS', BY_VALUE],
    ['BASH_MAX_OUTPUT_LENGTH', BY_VALUE],
    ['MCP_TIMEOUT', BY_VALUE],
    ['MCP_TOOL_TIMEOUT', BY_VALUE],
    ['DISABLE_TELEMETRY', BY_VALUE],
    ['DISABLE_AUTOUPDATER', BY_VALUE],
    ['API_TIMEOUT_MS', BY_VALUE],
    ['API_MAX_RETRIES', BY_VALUE],
    // The same keys with a credential word in the name: there too the value decides.
    ['CLAUDE_CODE_MAX_OUTPUT_TOKENS', BY_VALUE],
    ['CLAUDE_CODE_OAUTH_TOKEN', BY_VALUE],
    ['CLAUDE_CODE_CREDENTIALS_TIMEOUT_MS', BY_VALUE],
    ['MCP_API_KEY', BY_VALUE],
    ['MCP_BEARER', BY_VALUE],
    ['BASH_PASSWORD', BY_VALUE],
    ['DISABLE_SECRET_SCAN', BY_VALUE],
    ['TOKEN_TIMEOUT_MS', BY_VALUE],
    ['KEY_MAX_RETRIES', BY_VALUE],
    // A key nobody has heard of holds a secret.
    ['HTTPS_PROXY', SECRET],
    ['AWS_CONFIG_FILE', SECRET],
    ['ANTHROPIC_BEDROCK_BASE_URL', SECRET],
    ['MAX_THINKING_TOKENS', SECRET],
    ['SOMETHING_NEW', SECRET],
    ['X', SECRET],
    ['__proto__', SECRET],
    ['constructor', SECRET],
    // So does a key that only resembles a harmless one: a key is compared as it is written.
    ['aws_region', SECRET],
    ['Aws_Profile', SECRET],
    ['AWS_REGION_', SECRET],
    ['XAWS_REGION', SECRET],
    ['AWS_PROFILES', SECRET],
    ['ANTHROPIC_MODEL_ID', SECRET],
    ['ANTHROPIC_DEFAULT_MODEL', SECRET],
    ['ANTHROPIC_DEFAULT__MODEL', SECRET],
    ['ANTHROPIC_DEFAULT_HAIKU_MODELS', SECRET],
    ['anthropic_default_haiku_model', SECRET],
    ['CLAUDE_CODE', SECRET],
    ['claude_code_use_bedrock', SECRET],
    ['MY_CLAUDE_CODE_SWITCH', SECRET],
    ['BASH', SECRET],
    ['MCP', SECRET],
    ['XMCP_TIMEOUT', SECRET],
    ['DISABLED', SECRET],
    ['TIMEOUT_MS', SECRET],
    ['API_TIMEOUT_MS_X', SECRET],
    ['api_timeout_ms', SECRET],
    ['MAX_RETRIES', SECRET],
    ['Mcp_Token', SECRET],
    // And a model setting whose name holds a credential word: it is no model setting.
    ['ANTHROPIC_DEFAULT_TOKEN_MODEL', SECRET],
    ['ANTHROPIC_DEFAULT_API_KEY_MODEL', SECRET],
  ];

  /** What can stand under a key, and whether it is a switch or a number. */
  const values: readonly (readonly [value: string, switchOrNumber: boolean])[] = [
    // Whole and decimal numbers, also below zero.
    ['0', true],
    ['1', true],
    ['10', true],
    ['128000', true],
    ['600000', true],
    ['007', true],
    ['9'.repeat(40), true],
    ['0.5', true],
    ['3.14159', true],
    ['-1', true],
    ['-0.25', true],
    // Switches, in any case.
    ['true', true],
    ['false', true],
    ['yes', true],
    ['no', true],
    ['on', true],
    ['off', true],
    ['TRUE', true],
    ['False', true],
    ['YES', true],
    ['No', true],
    ['oN', true],
    ['OFF', true],
    // Words and addresses.
    ['the-value', false],
    ['http://user:password@example.com:8080', false],
    ['us-east-1', false],
    ['a-model-id', false],
    ['/usr/local/bin/tool', false],
    // What only looks like a number.
    ['1,000', false],
    ['1_000', false],
    ['1 000', false],
    ['1e3', false],
    ['0x10', false],
    ['+1', false],
    ['--1', false],
    ['1-', false],
    ['-', false],
    ['1.', false],
    ['.5', false],
    ['1.2.3', false],
    [' 1', false],
    ['1 ', false],
    ['1\n', false],
    ['1\n2', false],
    ['12ab', false],
    ['NaN', false],
    ['Infinity', false],
    // Digits of another script: full-width, and Arabic-Indic.
    [`${chr(0xff11)}${chr(0xff12)}${chr(0xff13)}`, false],
    [`${chr(0x661)}${chr(0x662)}${chr(0x663)}`, false],
    // What only looks like a switch.
    ['truee', false],
    ['untrue', false],
    ['true\n', false],
    ['true false', false],
    ['yes,no', false],
    ['y', false],
    ['n', false],
    ['t', false],
    ['enabled', false],
    ['disabled', false],
    ['null', false],
    ['none', false],
    // A letter that only reads like one of the word: the long s.
    [`ye${chr(0x17f)}`, false],
    [`fal${chr(0x17f)}e`, false],
  ];

  const NAMES = {
    [SECRET]: 'returns whatever stands under',
    [HARMLESS]: 'leaves out whatever stands under',
    [BY_VALUE]: 'leaves out a switch or a number, and returns anything else, under',
  } as const;

  for (const [key, holds] of table) {
    it(`${NAMES[holds]} ${key}`, () => {
      for (const [value, switchOrNumber] of values) {
        const secret = holds === SECRET || (holds === BY_VALUE && !switchOrNumber);
        assert.deepEqual(secretValues({ [key]: value }), secret ? [value] : [], JSON.stringify(value));
      }
    });
  }

  it('takes the address of a proxy with its password, and leaves a number of tokens in what is shown', () => {
    assert.deepEqual(
      secretValues({
        CLAUDE_CODE_HTTPS_PROXY: 'http://user:password@example.com:8080',
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: '128000',
        CLAUDE_CODE_USE_BEDROCK: '1',
        DISABLE_TELEMETRY: 'true',
      }),
      ['http://user:password@example.com:8080'],
    );
  });

  describe('a key that looks like a credential holds a secret, but for a switch or a number of the agent', () => {
    const WORDS: readonly string[] = ['KEY', 'TOKEN', 'SECRET', 'PASSWORD', 'BEARER', 'CREDENTIAL'];
    /** A word in capitals, in small letters, with a capital in front, and in a mix of both. */
    const casesOf = (word: string): string[] => [
      word,
      word.toLowerCase(),
      `${word[0]}${word.slice(1).toLowerCase()}`,
      [...word].map((letter, index) => (index % 2 === 0 ? letter.toLowerCase() : letter)).join(''),
    ];
    /** Whether a name starts or ends the way the keys of the agent's switches and numbers do. */
    const namesSwitch = (name: string): boolean =>
      ['CLAUDE_CODE_', 'BASH_', 'MCP_', 'DISABLE_'].some((start) => name.startsWith(start)) ||
      ['_TIMEOUT_MS', '_MAX_RETRIES'].some((end) => name.endsWith(end));

    it('wherever the word stands in a name that holds no secret without it', () => {
      const plain = table
        .filter(([key, holds]) => holds !== SECRET && !WORDS.some((word) => key.includes(word)))
        .map(([key]) => key);
      assert.ok(plain.length >= 20, 'the table names what holds no secret');
      let switches = 0;
      for (const key of plain) {
        for (const word of WORDS.flatMap(casesOf)) {
          for (let at = 0; at <= key.length; at += 1) {
            const name = `${key.slice(0, at)}${word}${key.slice(at)}`;
            assert.deepEqual(secretValues({ [name]: 'the-value' }), ['the-value'], name);
            // A number stays out of the secrets only under a key of the agent's switches.
            const kept = namesSwitch(name);
            assert.deepEqual(secretValues({ [name]: '128000' }), kept ? [] : ['128000'], name);
            assert.deepEqual(secretValues({ [name]: 'Off' }), kept ? [] : ['Off'], name);
            if (kept) switches += 1;
          }
        }
      }
      assert.ok(switches > 1000, 'many of the names are still keys of the agent');
    });

    it('whatever else its name is made of', () => {
      const random = seeded(20_261_206);
      const pick = <T>(of: readonly T[]): T => of[Math.floor(random() * of.length)] as T;
      const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_';
      const some = (): string =>
        Array.from({ length: Math.floor(random() * 12) }, () => pick([...LETTERS])).join('');
      const starts = ['', 'CLAUDE_CODE_', 'BASH_', 'MCP_', 'DISABLE_', 'ANTHROPIC_DEFAULT_', 'AWS_'];
      const ends = ['', '_TIMEOUT_MS', '_MAX_RETRIES', '_MODEL', '_REGION', '_AWS_REGION'];
      const seen = { kept: 0, taken: 0 };
      for (let round = 0; round < 5000; round += 1) {
        const word = [...pick(WORDS)]
          .map((letter) => (random() < 0.5 ? letter.toLowerCase() : letter))
          .join('');
        const name = `${pick(starts)}${some()}${word}${some()}${pick(ends)}`;
        const value = `value-${round}`;
        assert.deepEqual(secretValues({ AWS_REGION: 'us-east-1', [name]: value }), [value], name);
        const number = String(round);
        const kept = namesSwitch(name);
        assert.deepEqual(
          secretValues({ AWS_REGION: 'us-east-1', [name]: number }),
          kept ? [] : [number],
          name,
        );
        seen[kept ? 'kept' : 'taken'] += 1;
      }
      assert.ok(seen.kept > 500 && seen.taken > 500, 'both kinds of name were made');
    });
  });

  it('leaves out empty values, and returns every other value once, in the order of the file', () => {
    assert.deepEqual(
      secretValues({
        SLACK_BOT_TOKEN: 'second-in-the-alphabet',
        AWS_REGION: 'us-east-1',
        SLACK_APP_TOKEN: 'first-in-the-alphabet',
        EMPTY_TOKEN: '',
        SLACK_OTHER_TOKEN: 'second-in-the-alphabet',
      }),
      ['second-in-the-alphabet', 'first-in-the-alphabet'],
    );
    assert.deepEqual(secretValues({}), []);
    assert.deepEqual(secretValues({ AWS_REGION: 'us-east-1', AWS_PROFILE: 'bridge' }), []);
  });

  it('returns a value that stands under a secret key also when a harmless key holds the same', () => {
    assert.deepEqual(secretValues({ AWS_PROFILE: 'the-same', AWS_BEARER_TOKEN_BEDROCK: 'the-same' }), [
      'the-same',
    ]);
  });

  it('does not change what it is given', () => {
    const secrets = { AWS_REGION: 'us-east-1', AWS_BEARER_TOKEN_BEDROCK: 'not-a-key' };
    secretValues(secrets).length = 0;
    assert.deepEqual(secrets, { AWS_REGION: 'us-east-1', AWS_BEARER_TOKEN_BEDROCK: 'not-a-key' });
  });

  describe('of a file as loadSecrets reads it', () => {
    let dir = '';
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'bridge-secret-values-'));
    });
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    const read = (content: string): Record<string, string> => {
      const file = join(dir, 'agent.env');
      writeFileSync(file, content, { mode: 0o600 });
      return loadSecrets(file);
    };

    it('takes the credential and the address of a proxy, and leaves the region, the models, the profile, the switches and the numbers', () => {
      const content = [
        'AWS_BEARER_TOKEN_BEDROCK=not-a-real-key',
        'AWS_REGION=us-east-1',
        'AWS_PROFILE=bridge',
        'ANTHROPIC_MODEL="a-model-id"',
        'ANTHROPIC_DEFAULT_HAIKU_MODEL=a-small-model-id',
        'export CLAUDE_CODE_USE_BEDROCK=1',
        'CLAUDE_CODE_MAX_OUTPUT_TOKENS=128000',
        'CLAUDE_CODE_HTTPS_PROXY=http://user:password@example.com:8080',
        'DISABLE_TELEMETRY="True"',
        'API_TIMEOUT_MS=600000',
        '__proto__=an-unusual-key',
        '',
      ].join('\n');
      assert.deepEqual(secretValues(read(content)), [
        'not-a-real-key',
        'http://user:password@example.com:8080',
        'an-unusual-key',
      ]);
    });

    for (const name of ['slack.example.env', 'agent.example.env']) {
      it(`takes what ${name} asks to be filled in, and nothing else`, () => {
        const content = readFileSync(new URL(`../../${name}`, import.meta.url), 'utf8');
        assert.deepEqual(secretValues(read(content)), ['replace-me']);
      });
    }
  });
});
