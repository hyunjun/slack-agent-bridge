/**
 * `configFound`: what stands where the `config.json` of a machine goes, as the commands that set
 * a machine up judge it. It is one of three things: nothing; something that cannot be read as a
 * configuration, with why; or a configuration, with the chat services it holds a section for.
 * The command line, the conversations of `init` and the removal ask this one function, and what
 * each makes of the answer is held by `test/unit/init-table.test.ts` and
 * `test/unit/cli-table.test.ts`. The function reads, and changes nothing.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import type { ChatServiceName, ConfigFound } from '../../src/config.ts';
import {
  CHAT_SERVICES,
  ConfigError,
  chatServicesOfFile,
  configFound,
  parseConfig,
  readConfigFile,
} from '../../src/config.ts';

type Json = Record<string, unknown>;

const SLACK = { teamId: 'T0000000001', ownerUserId: 'U0000000001' };
const DISCORD = {
  guildId: '100000000000000001',
  channelId: '100000000000000002',
  ownerUserId: '100000000000000003',
  applicationId: '100000000000000004',
};

/** What the smallest configuration holds beside the sections of its chat services. */
function shared(): Json {
  return {
    machine: { name: 'mbp' },
    defaults: { agent: 'claude', project: 'scratch' },
    projects: { scratch: { path: '~/agent-scratch' } },
    agents: { claude: { model: 'test-model', region: 'us-east-1' } },
  };
}

const BOM = String.fromCodePoint(0xfeff);

/** A text of `config.json` that is laid out by hand. */
const textOf = (json: unknown): string => `${JSON.stringify(json, null, 4)}\n`;

const OF_SLACK = textOf({ ...shared(), slack: SLACK });
const OF_DISCORD = textOf({ ...shared(), discord: DISCORD });
const OF_BOTH = textOf({ ...shared(), slack: SLACK, discord: DISCORD });

/** Whether this account opens every file: no file is closed to the superuser. */
const OPENS_EVERYTHING = process.getuid?.() === 0;

describe('configFound', () => {
  let home = '';
  let dir = '';
  let file = '';
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'bridge-config-found-'));
    dir = join(home, '.config', 'slack-agent-bridge');
    file = join(dir, 'config.json');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  });
  afterEach(() => {
    // A test may have closed the directory or the file: both are opened again before they are removed.
    try {
      chmodSync(dir, 0o700);
      chmodSync(file, 0o600);
    } catch {
      // Nothing stands there, or what stands there has no mode to change.
    }
    rmSync(home, { recursive: true, force: true });
  });

  const found = (): ConfigFound => configFound(file, { home });

  /** What is there, with its mode: what a look that changed something would have changed. */
  const snapshot = (): string[] =>
    readdirSync(dir).map((name) => {
      const stat = lstatSync(join(dir, name));
      const held = stat.isFile() ? readFileSync(join(dir, name), 'utf8') : '';
      return `${name} ${(stat.mode & 0o7777).toString(8)} ${stat.isSymbolicLink()} ${held}`;
    });

  describe('says that nothing is there', () => {
    it('where there is no file, and where there is no configuration directory', () => {
      assert.deepEqual(found(), { is: 'absent' });
      rmSync(dir, { recursive: true });
      assert.deepEqual(found(), { is: 'absent' });
    });

    it('where a file stands in the place of a directory of the path: nothing can stand below it', () => {
      rmSync(dir, { recursive: true });
      writeFileSync(dir, 'in the way');
      assert.deepEqual(found(), { is: 'absent' });
    });
  });

  describe('says that a configuration is there, with the chat services it holds a section for', () => {
    const CONFIGURATIONS: readonly (readonly [string, string, readonly ChatServiceName[]])[] = [
      ['a configuration of Slack', OF_SLACK, ['slack']],
      ['a configuration of Discord', OF_DISCORD, ['discord']],
      ['a configuration of both', OF_BOTH, ['slack', 'discord']],
      [
        'a configuration of both whose owner wrote Discord first',
        textOf({ discord: DISCORD, slack: SLACK, ...shared() }),
        ['slack', 'discord'],
      ],
      ['a configuration on one line', JSON.stringify({ ...shared(), slack: SLACK }), ['slack']],
      ['a configuration behind a byte order mark', `${BOM}${OF_DISCORD}`, ['discord']],
    ];

    for (const [what, text, services] of CONFIGURATIONS) {
      it(what, () => {
        writeFileSync(file, text, { mode: 0o644 });
        const before = snapshot();

        const judged = found();

        assert.equal(judged.is, 'configuration');
        assert.ok(judged.is === 'configuration');
        assert.deepEqual(judged.services, services);
        // The text is the one the file holds, the JSON what that text says, key for key in its
        // order, and the configuration what the daemon makes of it.
        assert.equal(judged.text, text);
        const json: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
        assert.deepEqual(judged.json, json);
        assert.deepEqual(Object.keys(judged.json), Object.keys(json as Json));
        assert.deepEqual(judged.config, readConfigFile(file, { home }, CHAT_SERVICES));
        assert.deepEqual(judged.config, parseConfig(json, { home }, CHAT_SERVICES));
        assert.deepEqual(snapshot(), before, 'the look changed nothing');
      });
    }

    it('reads a configuration through a link to a regular file, as every reader does', () => {
      const real = join(home, 'kept.json');
      writeFileSync(real, OF_BOTH);
      symlinkSync(real, file);

      const judged = found();

      assert.ok(judged.is === 'configuration');
      assert.deepEqual(judged.services, ['slack', 'discord']);
      assert.equal(judged.text, OF_BOTH);
    });

    it('hands out a list of chat services of its own each time', () => {
      writeFileSync(file, OF_BOTH);
      const first = found();
      assert.ok(first.is === 'configuration');
      first.services.length = 0;
      const second = found();
      assert.ok(second.is === 'configuration');
      assert.deepEqual(second.services, ['slack', 'discord']);
      assert.deepEqual([...CHAT_SERVICES], ['slack', 'discord']);
    });
  });

  describe('says that what is there cannot be read as a configuration, and why', () => {
    it('no JSON: an empty file, half a file, a slip of the hand', () => {
      const texts: readonly (readonly [string, string])[] = [
        ['an empty file', ''],
        ['half a configuration', OF_BOTH.slice(0, -20)],
        ['a missing comma', OF_SLACK.replace('},\n    "defaults"', '}\n    "defaults"')],
        ['a line behind two slashes', OF_SLACK.replace('{', '{\n    // by hand')],
        ['two values', '{} {}'],
        ['a text that is none of JSON', 'the configuration'],
      ];
      for (const [what, text] of texts) {
        writeFileSync(file, text);
        assert.deepEqual(found(), { is: 'unreadable', why: { is: 'not_json' } }, what);
      }
    });

    it('JSON that breaks a rule of the configuration as the daemon reads one for every chat service, with the keys the reader names', () => {
      const broken: readonly (readonly [string, unknown, readonly string[]])[] = [
        ['a key the bridge does not know', { ...shared(), slack: SLACK, colour: 'blue' }, ['colour']],
        [
          'a section that breaks a rule beside one that does not',
          { ...shared(), slack: SLACK, discord: { ...DISCORD, channelId: 'general' } },
          ['discord.channelId'],
        ],
        ['the section of neither chat service', shared(), ['(config)']],
        [
          'a default project that is not registered',
          { ...shared(), slack: SLACK, defaults: { agent: 'claude', project: 'gone' } },
          ['defaults.project'],
        ],
        [
          'a path that is written relative',
          { ...shared(), discord: DISCORD, projects: { scratch: { path: 'agent-scratch' } } },
          ['projects.scratch.path'],
        ],
        ['a list', [{ ...shared(), slack: SLACK }], ['(config)']],
        ['a number', 7, ['(config)']],
        ['null', null, ['(config)']],
      ];
      for (const [what, json, keys] of broken) {
        writeFileSync(file, JSON.stringify(json));

        const judged = found();

        assert.ok(judged.is === 'unreadable' && judged.why.is === 'breaks_rules', what);
        assert.deepEqual(
          judged.why.issues.map((issue) => issue.key),
          keys,
          what,
        );
        // They are the issues the daemon would name, and none repeats a value of the file.
        assert.throws(
          () => readConfigFile(file, { home }, CHAT_SERVICES),
          (error: unknown) =>
            error instanceof ConfigError &&
            JSON.stringify(error.issues) ===
              JSON.stringify(judged.why.is === 'breaks_rules' && judged.why.issues),
          what,
        );
      }
    });

    it('no regular file: a directory, a link to one, a link to a device, a link that leads to itself', () => {
      const others: readonly (readonly [string, () => void])[] = [
        ['a directory', () => mkdirSync(file)],
        [
          'a link to a directory',
          () => {
            mkdirSync(join(home, 'elsewhere'));
            symlinkSync(join(home, 'elsewhere'), file);
          },
        ],
        ['a link to a device', () => symlinkSync('/dev/null', file)],
        ['a link that leads to itself', () => symlinkSync(file, file)],
      ];
      for (const [what, put] of others) {
        put();
        assert.deepEqual(found(), { is: 'unreadable', why: { is: 'not_a_file' } }, what);
        rmSync(file, { recursive: true, force: true });
      }
    });

    it('no regular file: a link that leads nowhere, which stands there though a reader finds no file behind it', () => {
      const links: readonly (readonly [string, string])[] = [
        ['a link to a name beside it that is not there', join(dir, 'nowhere.json')],
        [
          'a link into a directory that is not there',
          join(home, 'a volume that is not mounted', 'config.json'),
        ],
        ['a link that is written relative', 'nowhere.json'],
      ];
      for (const [what, target] of links) {
        symlinkSync(target, file);
        const before = snapshot();

        assert.deepEqual(found(), { is: 'unreadable', why: { is: 'not_a_file' } }, what);

        // The daemon finds no file there, and the link is as it was.
        assert.throws(
          () => readConfigFile(file, { home }, CHAT_SERVICES),
          (error: unknown) => error instanceof ConfigError && /cannot be read \(ENOENT\)/.test(error.message),
          what,
        );
        assert.deepEqual(snapshot(), before, what);
        rmSync(file);
      }
      // A link behind a link that leads nowhere is one as well.
      symlinkSync(join(dir, 'nowhere.json'), join(dir, 'first.json'));
      symlinkSync(join(dir, 'first.json'), file);
      assert.deepEqual(found(), { is: 'unreadable', why: { is: 'not_a_file' } });
    });

    it('no regular file: a named pipe, which is never waited for', () => {
      execFileSync('mkfifo', [file], { env: { PATH: '/usr/bin:/bin' } });
      // Asked in a process of its own with a time limit: a reader that waited would end with it.
      const script = [
        `import { configFound } from ${JSON.stringify(new URL('../../src/config.ts', import.meta.url).href)};`,
        'process.stdout.write(JSON.stringify(configFound(process.argv[1], { home: process.argv[2] })));',
      ].join('\n');
      const output = execFileSync(process.execPath, ['--input-type=module', '--eval', script, file, home], {
        env: { PATH: '/usr/bin:/bin' },
        encoding: 'utf8',
        timeout: 20_000,
        killSignal: 'SIGKILL',
      });
      assert.deepEqual(JSON.parse(output), { is: 'unreadable', why: { is: 'not_a_file' } });
    });

    it('a file the account cannot open, with the code of the system', {
      skip: OPENS_EVERYTHING ? 'this account opens every file' : false,
    }, () => {
      writeFileSync(file, OF_BOTH);
      chmodSync(file, 0o000);

      assert.deepEqual(found(), { is: 'unreadable', why: { is: 'unopened', code: 'EACCES' } });

      assert.equal((lstatSync(file).mode & 0o777).toString(8), '0', 'the mode of the file is as it was');
    });

    it('a file the account cannot open behind a link, with the code of the system', {
      skip: OPENS_EVERYTHING ? 'this account opens every file' : false,
    }, () => {
      const real = join(home, 'kept.json');
      writeFileSync(real, OF_SLACK);
      chmodSync(real, 0o000);
      symlinkSync(real, file);

      assert.deepEqual(found(), { is: 'unreadable', why: { is: 'unopened', code: 'EACCES' } });

      chmodSync(real, 0o600);
    });

    it('a configuration directory that cannot be looked into: whether a file is there cannot be told', {
      skip: OPENS_EVERYTHING ? 'this account enters every directory' : false,
    }, () => {
      writeFileSync(file, OF_SLACK);
      for (const mode of [0o000, 0o600]) {
        chmodSync(dir, mode);
        const judged = found();
        chmodSync(dir, 0o700);
        assert.deepEqual(
          judged,
          { is: 'unreadable', why: { is: 'unseen', code: 'EACCES' } },
          mode.toString(8),
        );
      }
      // And where nothing stands in such a directory, the answer is the same: nobody can tell.
      rmSync(file);
      chmodSync(dir, 0o000);
      const judged = found();
      chmodSync(dir, 0o700);
      assert.deepEqual(judged, { is: 'unreadable', why: { is: 'unseen', code: 'EACCES' } });
    });
  });

  it('is a configuration exactly where the daemon starts with the file, and names the sections chatServicesOfFile names', () => {
    const texts: readonly string[] = [
      OF_SLACK,
      OF_DISCORD,
      OF_BOTH,
      `${BOM}${OF_BOTH}`,
      textOf({ ...shared(), slack: SLACK, colour: 'blue' }),
      textOf({ ...shared(), slack: {}, discord: DISCORD }),
      textOf(shared()),
      OF_BOTH.slice(0, -20),
      '',
      '[]',
    ];
    for (const text of texts) {
      writeFileSync(file, text);
      let starts = true;
      try {
        readConfigFile(file, { home }, CHAT_SERVICES);
      } catch {
        starts = false;
      }
      const judged = found();
      assert.equal(judged.is === 'configuration', starts, JSON.stringify(text.slice(0, 40)));
      if (judged.is === 'configuration') assert.deepEqual(judged.services, chatServicesOfFile(file));
    }
  });

  it('throws for a home that is no absolute path, as every reader of the configuration does, and has read nothing', () => {
    writeFileSync(file, OF_SLACK);
    for (const wrong of ['relative/home', '', `${home}/tmp/..`]) {
      assert.throws(
        () => configFound(file, { home: wrong }),
        (error: unknown) => error instanceof Error && !(error instanceof ConfigError),
        JSON.stringify(wrong),
      );
    }
  });

  it('never repeats a value of the file in what it says of one that breaks a rule', () => {
    const secret = 'a-value-nobody-may-repeat';
    writeFileSync(file, JSON.stringify({ ...shared(), slack: { ...SLACK, teamId: secret }, colour: secret }));

    const judged = found();

    assert.ok(judged.is === 'unreadable');
    assert.equal(JSON.stringify(judged).includes(secret), false);
  });
});
