/**
 * `init` on a machine whose configuration names Discord. `init` sets a machine up for Slack and
 * cannot set one up for Discord yet: it says so in one sentence, which names the files a person
 * edits by hand, and changes nothing, unless it is told to start over. Everything else about
 * `init` is held by `test/unit/init.test.ts`.
 */

import assert from 'node:assert/strict';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { loadSecrets, readConfigFile } from '../../src/config.ts';
import { type InitDeps, type Prompter, runInit } from '../../src/init.ts';

/** Hard limit of one test: a conversation that waits for ever fails instead of hanging. */
const LIMIT = { timeout: 20_000 };

// The secrets of these tests. Assembled at run time, so that no token-shaped literal stands in
// this file.
const BOT = ['xoxb', 'kqzjxvbwpm', 'tfghycdnrs'].join('-');
const APP = ['xapp', 'wzqkjxhvgb', 'mlpnrtcsdf'].join('-');
const KEY = ['zxqvjkwb', 'hgfpdmqq', 'zzxxjjkk+/='].join('.');
const DISCORD_TOKEN = ['a', 'token', 'of', 'the', 'bot', 'of', 'discord'].join('.');

const TEAM = 'T0000000001';
const OWNER = 'U0000000001';
const MODEL = 'test-model-v1';
const SCOPES: readonly string[] = ['chat:write', 'im:history'];

/** The one sentence `init` has for a machine whose configuration names Discord. */
const DISCORD_SENTENCE =
  '이 머신은 Discord로 설정되어 있는데, init은 아직 Discord를 설정하지 못해 아무것도 바꾸지 않았으니 설정을 바꾸려면 설정 디렉터리(~/.config/slack-agent-bridge)의 config.json, discord.env, agent.env를 직접 고쳐 주세요.';

/** The configuration of a machine of Discord, as its owner wrote it by hand. */
const DISCORD_SECTION = {
  guildId: '100000000000000501',
  channelId: '100000000000000502',
  ownerUserId: '100000000000000503',
  applicationId: '100000000000000504',
};

function discordConfig(changes: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    machine: { name: 'studio' },
    discord: DISCORD_SECTION,
    defaults: { agent: 'claude', project: 'notes' },
    projects: { notes: { path: '~/notes' }, site: { path: '~/site', instructions: false } },
    agents: { claude: { model: MODEL, region: 'us-east-1' } },
    ...changes,
  };
}

/** The text of a configuration as a person writes it: with their own indentation. */
const written = (json: unknown): string => `${JSON.stringify(json, null, 4)}\n`;

type Files = { dir: string; slack: string; agent: string; discord: string; config: string; backup: string };

type Machine = {
  home: string;
  files: Files;
  deps: InitDeps;
  /** Every line shown, in order: what was said, and every question. */
  shown: string[];
  /** The questions that were asked. */
  asked: string[];
  /** How often Slack was asked about a token, and how often a pairing was started. */
  calls: string[];
};

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** Puts a file of the configuration directory in place, with its mode. */
function place(file: string, text: string, mode = 0o600): void {
  mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
  writeFileSync(file, text, { mode });
  chmodSync(file, mode);
}

/**
 * A machine with a scripted person at the terminal and stand-ins for Slack that confirm both
 * tokens; the pairing listens at once and the owner sends the code as soon as it is shown.
 */
function machine(
  options: { answers?: readonly string[]; force?: boolean; pair?: InitDeps['pair'] } = {},
): Machine {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-init-discord-')));
  homes.push(home);
  const dir = join(home, '.config', 'slack-agent-bridge');
  const files: Files = {
    dir,
    slack: join(dir, 'slack.env'),
    agent: join(dir, 'agent.env'),
    discord: join(dir, 'discord.env'),
    config: join(dir, 'config.json'),
    backup: join(dir, 'config.json.bak'),
  };
  const queue = [...(options.answers ?? [])];
  const shown: string[] = [];
  const asked: string[] = [];
  const calls: string[] = [];
  const prompter: Prompter = {
    say(line) {
      shown.push(line);
    },
    async ask(question, settings = {}) {
      asked.push(question);
      shown.push(question);
      const typed = queue.shift();
      if (typed === undefined) throw new Error('the input ended');
      const answer = typed.trim();
      return answer === '' && settings.default !== undefined ? settings.default : answer;
    },
  };
  const deps: InitDeps = {
    home,
    prompter,
    hostname: 'Studio.local',
    manifest: { oauth_config: { scopes: { bot: [...SCOPES] } } },
    force: options.force === true,
    slack: {
      async askBotToken() {
        calls.push('bot');
        return { ok: true, teamId: TEAM, botUserId: 'U0000000002', scopes: [...SCOPES] };
      },
      async askAppToken() {
        calls.push('app');
        return { ok: true };
      },
    },
    pairingCode: () => '12345678',
    pair:
      options.pair ??
      (async (_tokens, _expected, _signal, listening) => {
        calls.push('pair');
        listening();
        return { userId: OWNER };
      }),
    after: () => () => {},
  };
  return { home, files, deps, shown, asked, calls };
}

/** Every file and directory below a home directory, with its mode and what it holds. */
function snapshot(home: string): Record<string, string> {
  const found: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      const mode = (stat.mode & 0o7777).toString(8);
      if (stat.isDirectory()) {
        found[path.slice(home.length)] = `directory ${mode}`;
        walk(path);
      } else {
        found[path.slice(home.length)] = `file ${mode} ${readFileSync(path, 'utf8')}`;
      }
    }
  };
  walk(home);
  return found;
}

/** What a person types when `init` starts over: tokens, machine name, key, region, model, directory, alias. */
const FRESH: readonly string[] = [BOT, APP, '', KEY, '', MODEL, '', ''];

describe('runInit on a machine whose configuration names Discord', () => {
  const configurations: readonly (readonly [what: string, text: string])[] = [
    ['a configuration the daemon starts with', written(discordConfig())],
    ['one written on one line', JSON.stringify(discordConfig())],
    ['one with a byte order mark', `${String.fromCodePoint(0xfeff)}${written(discordConfig())}`],
    [
      'one whose id is none yet',
      written(discordConfig({ discord: { ...DISCORD_SECTION, channelId: 'general' } })),
    ],
    ['one that breaks a rule elsewhere', written(discordConfig({ extra: true }))],
    ['one that holds nothing but the section', '{ "discord": {} }'],
  ];

  it(
    'says in one sentence that it cannot set Discord up yet and what to do, asks nothing and changes nothing',
    LIMIT,
    async () => {
      for (const [what, text] of configurations) {
        const m = machine({ answers: FRESH });
        place(m.files.config, text, 0o644);
        place(m.files.discord, `DISCORD_BOT_TOKEN=${DISCORD_TOKEN}\n`);
        const before = snapshot(m.home);

        const result = await runInit(m.deps);

        assert.deepEqual(result, { outcome: 'already_configured' }, what);
        assert.deepEqual(m.shown, [DISCORD_SENTENCE], what);
        assert.deepEqual(m.asked, [], what);
        assert.deepEqual(m.calls, [], `${what}: nothing was asked of Slack`);
        assert.deepEqual(snapshot(m.home), before, what);
      }
    },
  );

  it('says it in Korean, in one sentence on one line: that the machine is one of Discord, that nothing was changed, and what to do, which is to edit the three files of the configuration directory by hand; it does not send the owner to --force', () => {
    assert.match(DISCORD_SENTENCE, /[가-힣]/);
    assert.match(DISCORD_SENTENCE, /Discord/);
    assert.match(DISCORD_SENTENCE, /아무것도 바꾸지 않았/);
    for (const named of ['~/.config/slack-agent-bridge', 'config.json', 'discord.env', 'agent.env']) {
      assert.ok(DISCORD_SENTENCE.includes(named), named);
    }
    assert.match(DISCORD_SENTENCE, /직접 고쳐 주세요\.$/);
    assert.doesNotMatch(DISCORD_SENTENCE, /\n|--force|Slack|slack\.env/);
    assert.equal(DISCORD_SENTENCE.split(/[.!?](?:\s|$)/).filter((part) => part !== '').length, 1);
  });

  it(
    'with force starts over as on every machine: the configuration of Discord is kept as config.json.bak, and nothing else of Discord is touched',
    LIMIT,
    async () => {
      const m = machine({ answers: FRESH, force: true });
      const old = written(discordConfig());
      place(m.files.config, old);
      place(m.files.discord, `DISCORD_BOT_TOKEN=${DISCORD_TOKEN}\n`);

      const result = await runInit(m.deps);

      assert.deepEqual(result, {
        outcome: 'configured',
        files: [m.files.slack, m.files.agent, m.files.config],
      });
      assert.equal(readFileSync(m.files.backup, 'utf8'), old, 'the old configuration, byte for byte');
      assert.deepEqual(
        readConfigFile(m.files.backup, { home: m.home }, ['discord']).discord,
        DISCORD_SECTION,
      );
      const config = readConfigFile(m.files.config, { home: m.home });
      assert.deepEqual(config.slack, { teamId: TEAM, ownerUserId: OWNER, logChannelId: null });
      assert.equal(Object.hasOwn(config, 'discord'), false);
      assert.deepEqual(
        loadSecrets(m.files.discord),
        { DISCORD_BOT_TOKEN: DISCORD_TOKEN },
        'discord.env is left alone',
      );
      assert.deepEqual(readdirSync(m.files.dir).sort(), [
        'agent.env',
        'config.json',
        'config.json.bak',
        'discord.env',
        'slack.env',
      ]);
      assert.deepEqual(m.calls, ['bot', 'app', 'pair']);
      assert.equal(m.shown.includes(DISCORD_SENTENCE), false);
      // The old configuration held two projects, and the new one holds the one of the conversation.
      assert.ok(m.shown.includes('이전 설정은 config.json.bak으로 남겼습니다.'));
      assert.ok(
        m.shown.some((line) => line.startsWith('이전 설정에 있던 다른 프로젝트는 새 설정에 없습니다.')),
        'the line about the other projects of the old configuration',
      );
    },
  );

  it(
    'does not replace a configuration of Discord that appeared while the person was answering, and says the same sentence',
    LIMIT,
    async () => {
      const text = written(discordConfig());
      const m: Machine = machine({
        answers: FRESH,
        pair: async (_tokens, _expected, _signal, listening) => {
          place(m.files.config, text);
          listening();
          return { userId: OWNER };
        },
      });

      const result = await runInit(m.deps);

      assert.deepEqual(result, { outcome: 'already_configured' });
      assert.equal(m.shown.at(-1), DISCORD_SENTENCE);
      assert.equal(
        m.shown.some((line) => /--force/.test(line)),
        false,
      );
      assert.deepEqual(readdirSync(m.files.dir), ['config.json']);
      assert.equal(readFileSync(m.files.config, 'utf8'), text);
    },
  );
});

describe('runInit on a machine whose configuration does not say that it is one of Discord', () => {
  it('says what it says of every machine that is set up: the two lines, and --force', LIMIT, async () => {
    const slack = { teamId: TEAM, ownerUserId: OWNER };
    const { discord: _section, ...withoutSection } = discordConfig();
    const others: readonly (readonly [what: string, text: string])[] = [
      ['a configuration of Slack', written({ ...withoutSection, slack })],
      ['both sections', written({ ...discordConfig(), slack })],
      ['neither section', written(withoutSection)],
      ['what is no JSON', '{ "discord": '],
      ['a list', written([discordConfig()])],
      ['the word alone', 'discord'],
    ];
    for (const [what, text] of others) {
      const m = machine({ answers: FRESH });
      place(m.files.config, text);
      const before = snapshot(m.home);

      const result = await runInit(m.deps);

      assert.deepEqual(result, { outcome: 'already_configured' }, what);
      assert.deepEqual(
        m.shown,
        ['이 머신은 이미 설정되어 있습니다.', '다시 설정하려면 init --force를 실행하세요.'],
        what,
      );
      assert.deepEqual(m.asked, [], what);
      assert.deepEqual(snapshot(m.home), before, what);
    }
  });
});
