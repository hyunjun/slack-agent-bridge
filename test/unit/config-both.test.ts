/**
 * Every chat service a `config.json` holds a section for: `chatServicesOf` and
 * `chatServicesOfFile` name them all, in the order of `CHAT_SERVICES`, also where the
 * configuration breaks a rule. And the shape a configuration of both chat services has
 * (`BothConfig`), which is a configuration like the two of one chat service, and what a reader
 * makes of a configuration that holds both sections: a reader that takes both reads it, with
 * each section held to the rules it is held to alone, and a reader of one refuses it. What a
 * reader makes of a configuration of one chat service is held by `test/unit/config.test.ts` and
 * `test/unit/config-chat.test.ts`.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import type {
  BothConfig,
  ChatServiceName,
  Config,
  ConfigOf,
  DiscordConfig,
  SlackConfig,
} from '../../src/config.ts';
import {
  CHAT_SERVICES,
  ConfigError,
  chatServiceOf,
  chatServiceOfFile,
  chatServicesOf,
  chatServicesOfFile,
  fenceFor,
  parseConfig,
  readConfigFile,
} from '../../src/config.ts';

const HOME = '/Users/you';
const env = { home: HOME };

type Json = Record<string, unknown>;

/** The section of a machine of Slack, and the four ids of a machine of Discord. */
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

const NONE: readonly ChatServiceName[] = [];
const SLACK_ALONE: readonly ChatServiceName[] = ['slack'];
const DISCORD_ALONE: readonly ChatServiceName[] = ['discord'];
const BOTH: readonly ChatServiceName[] = ['slack', 'discord'];

/** Values of JSON as a `config.json` can hold them, each with the chat services it holds a section for. */
const HELD: readonly (readonly [what: string, json: unknown, services: readonly ChatServiceName[]])[] = [
  ['a configuration of Slack', { ...shared(), slack: SLACK }, SLACK_ALONE],
  ['a configuration of Discord', { ...shared(), discord: DISCORD }, DISCORD_ALONE],
  ['both sections, Slack written first', { ...shared(), slack: SLACK, discord: DISCORD }, BOTH],
  ['both sections, Discord written first', { discord: DISCORD, slack: SLACK, ...shared() }, BOTH],
  ['neither section', shared(), NONE],
  ['an empty object', {}, NONE],
  ['nothing but the section of Slack', { slack: {} }, SLACK_ALONE],
  ['nothing but the two sections', { discord: {}, slack: {} }, BOTH],
  ['an id of Slack that is none', { ...shared(), slack: { ...SLACK, teamId: 'x' } }, SLACK_ALONE],
  ['an id of Discord that is none', { ...shared(), discord: { ...DISCORD, guildId: 'x' } }, DISCORD_ALONE],
  [
    'both sections, each with an id that is none',
    { slack: { teamId: 'x' }, discord: { guildId: 'x' } },
    BOTH,
  ],
  ['a section of Slack that is null', { ...shared(), slack: null }, SLACK_ALONE],
  ['a section of Discord that is a text', { ...shared(), discord: 'discord' }, DISCORD_ALONE],
  ['both sections, neither an object', { ...shared(), slack: 7, discord: [DISCORD] }, BOTH],
  ['an unknown key beside both', { ...shared(), slack: SLACK, discord: DISCORD, extra: 1 }, BOTH],
  ['both sections and no project', { ...shared(), slack: SLACK, discord: DISCORD, projects: {} }, BOTH],
  ['the sections one level down', { machine: { slack: SLACK, discord: DISCORD } }, NONE],
  ['a section under another spelling', { ...shared(), Slack: SLACK, DISCORD }, NONE],
  ['a list', [{ ...shared(), slack: SLACK, discord: DISCORD }], NONE],
  ['a text', 'slack', NONE],
  ['a number', 7, NONE],
  ['true', true, NONE],
  ['null', null, NONE],
];

describe('chatServicesOf', () => {
  it('names every chat service whose section a configuration holds, Slack first whatever the order of the file, also where the configuration breaks a rule', () => {
    for (const [what, json, services] of HELD) {
      assert.deepEqual(chatServicesOf(json), services, what);
    }
    assert.deepEqual(chatServicesOf(undefined), [], 'nothing');
  });

  it('names them in the order of CHAT_SERVICES', () => {
    assert.deepEqual(chatServicesOf({ discord: DISCORD, slack: SLACK }), [...CHAT_SERVICES]);
  });

  it('names the one chat service chatServiceOf names where a configuration holds one section, and more or fewer where chatServiceOf names none', () => {
    for (const [what, json, services] of HELD) {
      const one = chatServiceOf(json);
      assert.deepEqual(one === undefined ? [] : [one], services.length === 1 ? services : [], what);
    }
  });

  it('hands out a list of its own each time, and does not change what it is handed', () => {
    const json = { ...shared(), slack: SLACK, discord: DISCORD };
    const before = structuredClone(json);
    const first = chatServicesOf(json);
    first.push('slack');
    first.length = 0;
    assert.deepEqual(chatServicesOf(json), BOTH);
    assert.deepEqual(json, before);
    assert.deepEqual([...CHAT_SERVICES], BOTH, 'the list of the chat services is not the one handed out');
  });
});

describe('chatServicesOfFile', () => {
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bridge-config-both-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function configFile(content: string): string {
    const file = join(dir, 'config.json');
    writeFileSync(file, content);
    return file;
  }

  const BOM = String.fromCodePoint(0xfeff);

  it('names what chatServicesOf names for what the file holds, with or without a byte order mark', () => {
    for (const [what, json, services] of HELD) {
      const text = JSON.stringify(json);
      assert.deepEqual(chatServicesOfFile(configFile(text)), services, what);
      assert.deepEqual(chatServicesOfFile(configFile(`${BOM}${text}`)), services, `${what}, with the mark`);
    }
  });

  it('names the one chat service chatServiceOfFile names where the file holds one section', () => {
    for (const [what, json] of HELD) {
      const file = configFile(JSON.stringify(json));
      const one = chatServiceOfFile(file);
      const all = chatServicesOfFile(file);
      assert.deepEqual(one === undefined ? [] : [one], all.length === 1 ? all : [], what);
    }
  });

  it('names none where the file is no JSON', () => {
    for (const [what, content] of [
      ['what is no JSON', '{ "slack": {}, "discord": '],
      ['an empty file', ''],
      ['two values', '{"slack":{}} {"discord":{}}'],
    ] as const) {
      assert.deepEqual(chatServicesOfFile(configFile(content)), [], what);
    }
  });

  it('names none, and does not throw, where there is no file to read', () => {
    assert.deepEqual(chatServicesOfFile(join(dir, 'config.json')), [], 'nothing there');
    mkdirSync(join(dir, 'a-directory'));
    assert.deepEqual(chatServicesOfFile(join(dir, 'a-directory')), [], 'a directory');
    symlinkSync(join(dir, 'nowhere'), join(dir, 'a-link'));
    assert.deepEqual(chatServicesOfFile(join(dir, 'a-link')), [], 'a link that leads nowhere');
    assert.deepEqual(chatServicesOfFile(''), [], 'no name');
  });

  it('names none where the account may not read the file', {
    skip: process.getuid?.() === 0 ? 'this account reads everything' : false,
  }, () => {
    const file = configFile(JSON.stringify({ ...shared(), slack: SLACK, discord: DISCORD }));
    chmodSync(file, 0o000);
    assert.deepEqual(chatServicesOfFile(file), []);
  });

  it('never waits for what stands in the place of the file: a named pipe names none', () => {
    const pipe = join(dir, 'config.json');
    execFileSync('mkfifo', [pipe], { env: { PATH: '/usr/bin:/bin' } });
    // Asked in a process of its own with a time limit: a reader that waited would end with it.
    const script = [
      `import { chatServicesOfFile } from ${JSON.stringify(new URL('../../src/config.ts', import.meta.url).href)};`,
      'process.stdout.write(JSON.stringify({ named: chatServicesOfFile(process.argv[1]) }));',
    ].join('\n');
    const output = execFileSync(process.execPath, ['--input-type=module', '--eval', script, pipe], {
      env: { PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
      timeout: 20_000,
      killSignal: 'SIGKILL',
    });
    assert.deepEqual(JSON.parse(output), { named: [] });
  });
});

/** `true` only for two types that are one and the same type. */
type Same<One, Other> =
  (<T>() => T extends One ? 1 : 2) extends <T>() => T extends Other ? 1 : 2 ? true : false;

type Assert<Proof extends true> = Proof;

/**
 * Compile-time guard: a reader that takes one chat service is handed a configuration of that
 * one, and a reader that takes both is handed any configuration there is, one of both chat
 * services included.
 */
type _WhatAReaderIsHanded = [
  Assert<Same<ConfigOf<'slack'>, SlackConfig>>,
  Assert<Same<ConfigOf<'discord'>, DiscordConfig>>,
  Assert<Same<ConfigOf<ChatServiceName>, SlackConfig | DiscordConfig | BothConfig>>,
  Assert<Same<Config, SlackConfig | DiscordConfig | BothConfig>>,
];

describe('a configuration of both chat services', () => {
  const ofSlack: SlackConfig = parseConfig({ ...shared(), slack: SLACK }, env);
  const ofDiscord: DiscordConfig = parseConfig({ ...shared(), discord: DISCORD }, env, ['discord']);
  /** Put together from the two that are read: the section of Discord beside a configuration of Slack. */
  const both: BothConfig = { ...ofSlack, discord: ofDiscord.discord };

  it('holds the section of each chat service as a configuration of that one holds it, beside what every configuration holds', () => {
    assert.deepEqual(both.slack, ofSlack.slack);
    assert.deepEqual(both.discord, ofDiscord.discord);
    const { slack: _slack, discord: _discord, ...rest } = both;
    const { slack: _alone, ...ofOne } = ofSlack;
    const { discord: _other, ...ofTheOther } = ofDiscord;
    assert.deepEqual(rest, ofOne);
    assert.deepEqual(rest, ofTheOther);
  });

  it('is a configuration: whoever reads no section of a chat service reads it like any other', () => {
    const config: Config = both;
    const taken: ConfigOf<ChatServiceName> = both;
    assert.equal(taken, config);
    assert.deepEqual(fenceFor(config, 'scratch', env), fenceFor(ofSlack, 'scratch', env));
    assert.deepEqual(fenceFor(config, 'scratch', env), fenceFor(ofDiscord, 'scratch', env));
    assert.deepEqual(chatServicesOf(config), BOTH);
    assert.equal(chatServiceOf(config), undefined, 'it names no one chat service');
  });

  it('is told from a configuration of one chat service by the sections it holds', () => {
    const sections = (config: Config): string[] => [
      ...('slack' in config ? [config.slack.teamId] : []),
      ...('discord' in config ? [config.discord.channelId] : []),
    ];
    assert.deepEqual(sections(ofSlack), [SLACK.teamId]);
    assert.deepEqual(sections(ofDiscord), [DISCORD.channelId]);
    assert.deepEqual(sections(both), [SLACK.teamId, DISCORD.channelId]);
  });
});

// ----------------------------------------------------------------------------- what a reader makes of both sections

type Issue = { key: string; message: string };

/** The issues a reader of the given chat services names; none for a configuration it takes. */
function issuesOf(json: unknown, services?: readonly ChatServiceName[]): Issue[] {
  try {
    if (services === undefined) parseConfig(json, env);
    else parseConfig(json, env, services);
  } catch (error) {
    assert.ok(error instanceof ConfigError, `expected a ConfigError, got ${String(error)}`);
    for (const issue of error.issues) {
      assert.ok(error.message.includes(`${issue.key}: ${issue.message}`), 'the message lists every issue');
    }
    return [...error.issues];
  }
  return [];
}

/** A configuration of both chat services as a file holds it, with what a test changes of it. */
function ofBoth(changes: Json = {}): Json {
  return { ...shared(), slack: SLACK, discord: DISCORD, ...changes };
}

describe('parseConfig: a configuration that holds both sections', () => {
  const ofSlack: SlackConfig = parseConfig({ ...shared(), slack: SLACK }, env);
  const ofDiscord: DiscordConfig = parseConfig({ ...shared(), discord: DISCORD }, env, ['discord']);

  it('is taken by a reader of both chat services, in either order of the file: each section as the configuration of that chat service alone holds it, and everything else as in either', () => {
    const expected: BothConfig = { ...ofSlack, discord: ofDiscord.discord };
    for (const [what, json] of [
      ['Slack written first', { ...shared(), slack: SLACK, discord: DISCORD }],
      ['Discord written first', { discord: DISCORD, slack: SLACK, ...shared() }],
      [
        'the sections between the others',
        { machine: { name: 'mbp' }, discord: DISCORD, ...shared(), slack: SLACK },
      ],
    ] as const) {
      const config = parseConfig(json, env, CHAT_SERVICES);
      assert.deepEqual(config, expected, what);
      assert.deepEqual(chatServicesOf(config), BOTH, what);
    }
    assert.deepEqual(expected.slack, { ...SLACK, logChannelId: null });
    assert.deepEqual(expected.discord, DISCORD);
    assert.equal(expected.projects.scratch?.path, `${HOME}/agent-scratch`);
    assert.equal(expected.limits.idleCloseSec, 300);
  });

  it('is taken by a reader that names the two chat services in the other order, or one of them twice beside the other', () => {
    const expected = parseConfig(ofBoth(), env, CHAT_SERVICES);
    assert.deepEqual(parseConfig(ofBoth(), env, ['discord', 'slack']), expected);
    assert.deepEqual(parseConfig(ofBoth(), env, ['slack', 'discord', 'slack']), expected);
  });

  it('is read by the same reader as a configuration of one chat service where it holds one section: to the value a reader of that one alone reads', () => {
    assert.deepEqual(parseConfig({ ...shared(), slack: SLACK }, env, CHAT_SERVICES), ofSlack);
    assert.deepEqual(parseConfig({ ...shared(), discord: DISCORD }, env, CHAT_SERVICES), ofDiscord);
  });

  it('is refused by a reader of one chat service, which calls the section of the other an unknown key', () => {
    assert.deepEqual(issuesOf(ofBoth()), [{ key: 'discord', message: 'unknown key' }]);
    assert.deepEqual(issuesOf(ofBoth(), ['slack']), [{ key: 'discord', message: 'unknown key' }]);
    assert.deepEqual(issuesOf(ofBoth(), ['discord']), [{ key: 'slack', message: 'unknown key' }]);
    assert.deepEqual(issuesOf(ofBoth(), ['discord', 'discord']), [{ key: 'slack', message: 'unknown key' }]);
  });

  it('holds each section to every rule it is held to alone, and names what is wrong by its key', () => {
    /** What is wrong with a section, with the key each issue names. */
    const broken: readonly (readonly [what: string, json: Json, keys: readonly string[]])[] = [
      ['a workspace that is none', ofBoth({ slack: { ...SLACK, teamId: 'x' } }), ['slack.teamId']],
      [
        'an owner of Slack that is none',
        ofBoth({ slack: { ...SLACK, ownerUserId: 7 } }),
        ['slack.ownerUserId'],
      ],
      ['no owner of Slack', ofBoth({ slack: { teamId: SLACK.teamId } }), ['slack.ownerUserId']],
      [
        'a log channel that is none',
        ofBoth({ slack: { ...SLACK, logChannelId: 'general' } }),
        ['slack.logChannelId'],
      ],
      ['an unknown key in the section of Slack', ofBoth({ slack: { ...SLACK, extra: 1 } }), ['slack.extra']],
      ['a section of Slack that is no object', ofBoth({ slack: null }), ['slack']],
      ['a server that is none', ofBoth({ discord: { ...DISCORD, guildId: 'x' } }), ['discord.guildId']],
      [
        'a machine channel written as a number',
        ofBoth({ discord: { ...DISCORD, channelId: 1000000000002 } }),
        ['discord.channelId'],
      ],
      [
        'no application',
        ofBoth({
          discord: {
            guildId: DISCORD.guildId,
            channelId: DISCORD.channelId,
            ownerUserId: DISCORD.ownerUserId,
          },
        }),
        ['discord.applicationId'],
      ],
      [
        'an unknown key in the section of Discord',
        ofBoth({ discord: { ...DISCORD, logChannelId: null } }),
        ['discord.logChannelId'],
      ],
      ['a section of Discord that is no object', ofBoth({ discord: 'discord' }), ['discord']],
      [
        'an owner of Discord that has the id of the application',
        ofBoth({ discord: { ...DISCORD, ownerUserId: DISCORD.applicationId } }),
        ['discord.ownerUserId'],
      ],
      [
        'an application that has the id of the server',
        ofBoth({ discord: { ...DISCORD, applicationId: DISCORD.guildId } }),
        ['discord.applicationId'],
      ],
      [
        'something wrong in each section',
        ofBoth({ slack: { ...SLACK, teamId: 'x' }, discord: { ...DISCORD, guildId: 'x' } }),
        ['slack.teamId', 'discord.guildId'],
      ],
      [
        'two sections that hold nothing',
        { ...shared(), slack: {}, discord: {} },
        [
          'slack.teamId',
          'slack.ownerUserId',
          'discord.guildId',
          'discord.channelId',
          'discord.ownerUserId',
          'discord.applicationId',
        ],
      ],
    ];
    for (const [what, json, keys] of broken) {
      assert.deepEqual(
        issuesOf(json, CHAT_SERVICES).map((issue) => issue.key),
        keys,
        what,
      );
    }
    // The machine channel may have the id of its server, as on a machine of Discord alone.
    assert.deepEqual(
      issuesOf(ofBoth({ discord: { ...DISCORD, channelId: DISCORD.guildId } }), CHAT_SERVICES),
      [],
    );
  });

  it('says of each section what a reader of that chat service alone says of it', () => {
    const sections: readonly (readonly [name: ChatServiceName, section: unknown])[] = [
      ['slack', { ...SLACK, teamId: 'x' }],
      ['slack', { ...SLACK, extra: 1 }],
      ['slack', null],
      ['slack', {}],
      ['discord', { ...DISCORD, guildId: 'x' }],
      ['discord', { ...DISCORD, ownerUserId: DISCORD.guildId }],
      ['discord', { ...DISCORD, extra: 1 }],
      ['discord', []],
      ['discord', {}],
    ];
    for (const [name, section] of sections) {
      const alone = issuesOf({ ...shared(), [name]: section }, [name]);
      assert.ok(alone.length > 0, JSON.stringify(section));
      assert.deepEqual(issuesOf(ofBoth({ [name]: section }), CHAT_SERVICES), alone, JSON.stringify(section));
    }
  });

  it('relates nothing in one section to anything in the other', () => {
    // An id of Discord under a key of Slack is no id of Slack, and the other way round: each
    // section is read by its own rules, and no rule compares the two.
    assert.deepEqual(
      issuesOf(
        ofBoth({ slack: { teamId: DISCORD.guildId, ownerUserId: DISCORD.ownerUserId } }),
        CHAT_SERVICES,
      ).map((issue) => issue.key),
      ['slack.teamId', 'slack.ownerUserId'],
    );
    assert.deepEqual(
      issuesOf(ofBoth({ discord: { ...DISCORD, ownerUserId: SLACK.ownerUserId } }), CHAT_SERVICES).map(
        (issue) => issue.key,
      ),
      ['discord.ownerUserId'],
    );
  });

  it('is held to the rules every configuration is held to: a reference, an alias, a path, a limit, an unknown key', () => {
    const broken: readonly (readonly [Json, string])[] = [
      [ofBoth({ defaults: { agent: 'claude', project: 'missing' } }), 'defaults.project'],
      [ofBoth({ defaults: { agent: 'codex', project: 'scratch' } }), 'defaults.agent'],
      [
        ofBoth({ defaults: { agent: 'claude', project: 'http' }, projects: { http: { path: '~/a' } } }),
        'projects.http',
      ],
      [ofBoth({ projects: { scratch: { path: '~/.ssh/keys' } } }), 'projects.scratch.path'],
      [ofBoth({ limits: { idleCloseSec: 0 } }), 'limits.idleCloseSec'],
      [ofBoth({ extra: 1 }), 'extra'],
      [ofBoth({ machine: { name: '' } }), 'machine.name'],
    ];
    for (const [json, key] of broken) {
      assert.deepEqual(
        issuesOf(json, CHAT_SERVICES).map((issue) => issue.key),
        [key],
        key,
      );
    }
  });

  it('never repeats a value of either section in what it says', () => {
    const planted = 'planted-in-a-section';
    const sections: readonly Json[] = [
      { slack: { teamId: planted, ownerUserId: planted } },
      { slack: { ...SLACK, logChannelId: planted } },
      { discord: { ...DISCORD, guildId: planted } },
      { discord: { ...DISCORD, ownerUserId: [planted] } },
      { slack: { ...SLACK, [planted]: planted }, discord: { ...DISCORD, [planted]: planted } },
    ];
    for (const changes of sections) {
      let thrown: unknown;
      try {
        parseConfig(ofBoth(changes), env, CHAT_SERVICES);
      } catch (error) {
        thrown = error;
      }
      assert.ok(thrown instanceof ConfigError, JSON.stringify(changes));
      const said = `${thrown.message}\n${JSON.stringify(thrown.issues.map((issue) => issue.message))}`;
      // A key that is no key of its section is named, as every unknown key is; no value is.
      const withoutKeys = said.replaceAll(`slack.${planted}`, '').replaceAll(`discord.${planted}`, '');
      assert.equal(withoutKeys.includes(planted), false, said);
      for (const id of Object.values(DISCORD)) assert.equal(said.includes(id), false, said);
    }
  });

  it('is not changed by the reader, and is handed out as a value of its own', () => {
    const json = ofBoth();
    const before = structuredClone(json);
    const config = parseConfig(json, env, CHAT_SERVICES);
    assert.deepEqual(json, before);
    assert.notEqual(config.projects, json.projects);
  });
});

describe('readConfigFile: a configuration that holds both sections', () => {
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bridge-config-both-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function configFile(content: string): string {
    const file = join(dir, 'config.json');
    writeFileSync(file, content);
    return file;
  }

  it('reads it for a reader that takes both, to what parseConfig makes of what the file holds', () => {
    const file = configFile(`${JSON.stringify(ofBoth(), null, 2)}\n`);
    const config = readConfigFile(file, env, CHAT_SERVICES);
    assert.deepEqual(config, parseConfig(ofBoth(), env, CHAT_SERVICES));
    assert.deepEqual(chatServicesOf(config), BOTH);
    assert.deepEqual(chatServicesOfFile(file), BOTH);
  });

  it('refuses it for a reader that names no chat service, and for one of Discord alone, with the file and the key of the other section', () => {
    const file = configFile(JSON.stringify(ofBoth()));
    for (const [services, key] of [
      [undefined, 'discord'],
      [['discord'], 'slack'],
    ] as const) {
      assert.throws(
        () => (services === undefined ? readConfigFile(file, env) : readConfigFile(file, env, services)),
        (error: unknown) => {
          assert.ok(error instanceof ConfigError);
          assert.equal(error.file, file);
          assert.deepEqual(error.issues, [{ key, message: 'unknown key' }]);
          return true;
        },
      );
    }
  });

  it('names the file and the keys of one that breaks a rule, and no value of it', () => {
    const file = configFile(
      JSON.stringify(
        ofBoth({
          slack: { ...SLACK, teamId: 'planted-team' },
          discord: { ...DISCORD, channelId: 'planted-channel' },
        }),
      ),
    );
    assert.throws(
      () => readConfigFile(file, env, CHAT_SERVICES),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.equal(error.file, file);
        assert.ok(error.message.startsWith(`invalid configuration in ${file}:`), error.message);
        assert.deepEqual(
          error.issues.map((issue) => issue.key),
          ['slack.teamId', 'discord.channelId'],
        );
        assert.equal(error.message.includes('planted'), false);
        assert.equal(error.message.includes(DISCORD.guildId), false);
        assert.equal(error.cause, undefined);
        return true;
      },
    );
  });
});

describe('parseConfig: a configuration that holds neither section', () => {
  /** The words a reader of both has for it, as they were before a machine could have both. */
  const NEITHER = {
    key: '(config)',
    message: 'must hold the section of one chat service, "slack" or "discord", and holds neither',
  };

  it('is refused by a reader of both in the words it always had, with everything else that is wrong behind them', () => {
    assert.deepEqual(issuesOf(shared(), CHAT_SERVICES), [NEITHER]);
    assert.deepEqual(issuesOf(shared(), ['discord', 'slack']), [
      { key: '(config)', message: NEITHER.message.replace('"slack" or "discord"', '"discord" or "slack"') },
    ]);
    const issues = issuesOf({ ...shared(), machine: { name: '' }, extra: true }, CHAT_SERVICES);
    assert.deepEqual(issues[0], NEITHER);
    assert.deepEqual(
      issues
        .slice(1)
        .map((issue) => issue.key)
        .sort(),
      ['extra', 'machine.name'],
    );
  });
});
