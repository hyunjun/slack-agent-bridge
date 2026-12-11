/**
 * The chat service a configuration names: the section `slack` or `discord` of `config.json`,
 * one of the two, and which of them a reader takes. What a configuration holds beside that
 * section, and everything about a reader that takes Slack alone, is held by
 * `test/unit/config.test.ts`; what a reader makes of a configuration that holds both sections,
 * by `test/unit/config-both.test.ts`.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { isDiscordId } from '../../src/adapters/discord-place.ts';
import type { ChatServiceName, Config, DiscordConfig, SlackConfig } from '../../src/config.ts';
import {
  CHAT_SERVICES,
  ConfigError,
  chatServiceOf,
  chatServiceOfFile,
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
const FIELDS = ['guildId', 'channelId', 'ownerUserId', 'applicationId'] as const;

/** What the smallest configuration holds beside the section of its chat service. */
function shared(): Json {
  return {
    machine: { name: 'mbp' },
    defaults: { agent: 'claude', project: 'scratch' },
    projects: { scratch: { path: '~/agent-scratch' } },
    agents: { claude: { model: 'test-model', region: 'us-east-1' } },
  };
}

function ofSlack(section: Json = SLACK): Json {
  return { ...shared(), slack: section };
}

function ofDiscord(section: Json = DISCORD): Json {
  return { ...shared(), discord: section };
}

/** A configuration of every setting there is, beside the section of its chat service. */
function everySetting(): Json {
  return {
    machine: { name: 'work laptop' },
    defaults: { agent: 'codex', project: 'web' },
    projects: {
      scratch: { path: '~/agent-scratch' },
      web: {
        path: '/srv/web',
        network: { allowedDomains: ['registry.npmjs.org', '*.example.com'] },
        allowWrite: ['~/.cache/web', '/var/tmp/web'],
        secretNames: ['.env', 'credentials.json'],
        instructions: false,
      },
    },
    agents: {
      claude: { model: 'test-model', effort: 'high', region: 'us-east-1' },
      codex: { model: 'another-model', effort: 'minimal', region: 'eu-west-1' },
    },
    limits: {
      maxRunningTurns: 2,
      idleCloseSec: 60,
      approvalReminderSec: 120,
      approvalTtlSec: 600,
      turnTimeoutMin: 30,
      dailyTokenCap: 1000,
    },
    notify: { mentionAfterSec: 0 },
  };
}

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

/** What a reader of both chat services makes of a configuration: its value, or its issues. */
function readByBoth(json: unknown): { value: Config } | { issues: Issue[] } {
  try {
    return { value: parseConfig(json, env, CHAT_SERVICES) };
  } catch (error) {
    assert.ok(error instanceof ConfigError, `expected a ConfigError, got ${String(error)}`);
    return { issues: [...error.issues] };
  }
}

/** What a reader that names no chat service makes of a configuration: its value, or its issues. */
function readBySlackAlone(json: unknown): { value: SlackConfig } | { issues: Issue[] } {
  try {
    return { value: parseConfig(json, env) };
  } catch (error) {
    assert.ok(error instanceof ConfigError, `expected a ConfigError, got ${String(error)}`);
    return { issues: [...error.issues] };
  }
}

/** The one issue a reader of both names for a configuration that holds the section of neither. */
const NEITHER = {
  key: '(config)',
  message: 'must hold the section of one chat service, "slack" or "discord", and holds neither',
};

describe('CHAT_SERVICES', () => {
  it('names the two chat services by their sections, Slack first, and is frozen', () => {
    assert.deepEqual([...CHAT_SERVICES], ['slack', 'discord']);
    assert.ok(Object.isFrozen(CHAT_SERVICES));
  });
});

describe('parseConfig: a configuration that names Discord', () => {
  it('is taken by a reader of both chat services: the four ids as they are written, no section of Slack, and everything else as in a configuration of Slack', () => {
    const config = parseConfig(ofDiscord(), env, CHAT_SERVICES);
    assert.deepEqual(config, {
      machine: { name: 'mbp' },
      discord: { ...DISCORD },
      defaults: { agent: 'claude', project: 'scratch' },
      projects: { scratch: { path: '/Users/you/agent-scratch', instructions: true } },
      agents: { claude: { model: 'test-model', region: 'us-east-1' } },
      limits: {
        idleCloseSec: 300,
        approvalReminderSec: 600,
        approvalTtlSec: 7200,
        turnTimeoutMin: 60,
        dailyTokenCap: 20_000_000,
      },
      notify: { mentionAfterSec: 60 },
    });
    assert.equal(Object.hasOwn(config, 'slack'), false);
    assert.deepEqual(Object.keys(config), [
      'machine',
      'discord',
      'defaults',
      'projects',
      'agents',
      'limits',
      'notify',
    ]);
  });

  it('is taken by a reader of Discord alone, which is handed a configuration of Discord', () => {
    const config: DiscordConfig = parseConfig(ofDiscord(), env, ['discord']);
    assert.deepEqual(config.discord, DISCORD);
    assert.deepEqual(config, parseConfig(ofDiscord(), env, CHAT_SERVICES));
  });

  it('holds beside its section what the same configuration of Slack holds, for every setting there is', () => {
    const { discord, ...ofOne } = parseConfig({ ...everySetting(), discord: DISCORD }, env, ['discord']);
    const { slack, ...ofTheOther } = parseConfig({ ...everySetting(), slack: SLACK }, env);
    assert.deepEqual(ofOne, ofTheOther);
    assert.deepEqual(discord, DISCORD);
    assert.deepEqual(slack, { ...SLACK, logChannelId: null });
    assert.equal(ofOne.projects.web?.path, '/srv/web');
    assert.deepEqual(ofOne.projects.web?.allowWrite, ['/Users/you/.cache/web', '/var/tmp/web']);
  });

  it('is a configuration like any other for whoever reads no section of a chat service: its fence is the one of the project', () => {
    const config: Config = parseConfig({ ...everySetting(), discord: DISCORD }, env, CHAT_SERVICES);
    assert.deepEqual(
      fenceFor(config, 'web', env),
      fenceFor(parseConfig({ ...everySetting(), slack: SLACK }, env), 'web', env),
    );
  });

  it('does not modify its input', () => {
    const json = ofDiscord();
    const before = structuredClone(json);
    parseConfig(json, env, CHAT_SERVICES);
    assert.deepEqual(json, before);
  });

  /** A text of that many digits that begins with a one and holds eight zeros in a row. */
  const digits = (count: number): string => `1${'0'.repeat(count - 2)}7`;

  /** Values in the place of an id of Discord, and whether each is one. */
  const VALUES: readonly (readonly [what: string, value: unknown, taken: boolean])[] = [
    ['17 digits', digits(17), true],
    ['18 digits', digits(18), true],
    ['19 digits', digits(19), true],
    ['20 digits', digits(20), true],
    ['16 digits', digits(16), false],
    ['21 digits', digits(21), false],
    ['18 digits led by a zero', `0${digits(17)}`, false],
    ['17 zeros', '0'.repeat(17), false],
    ['a letter among the digits', `${digits(17)}a`, false],
    ['a Slack user id', 'U0000000001', false],
    ['a space in front', ` ${digits(18)}`, false],
    ['a line break behind', `${digits(18)}\n`, false],
    ['a sign in front', `+${digits(18)}`, false],
    ['digits of another script', '１'.repeat(18), false],
    ['an empty text', '', false],
    ['the number itself, which JSON cannot hold exactly', 100_000_000_000_000_000, false],
    ['null', null, false],
    ['a list', [digits(18)], false],
    ['an object', { id: digits(18) }, false],
    ['true', true, false],
  ];

  for (const field of FIELDS) {
    it(`takes for discord.${field} what isDiscordId takes, and nothing else`, () => {
      for (const [what, value, taken] of VALUES) {
        assert.equal(isDiscordId(value), taken, `${what}: the table and the one judge of an id agree`);
        const issues = issuesOf(ofDiscord({ ...DISCORD, [field]: value }), CHAT_SERVICES);
        assert.deepEqual(
          issues,
          taken
            ? []
            : [
                {
                  key: `discord.${field}`,
                  message: 'must be a Discord id in quotes: 17 to 20 digits, the first of them no zero',
                },
              ],
          what,
        );
      }
    });

    it(`requires discord.${field}`, () => {
      const { [field]: _left, ...rest } = DISCORD;
      assert.deepEqual(issuesOf(ofDiscord(rest), CHAT_SERVICES), [
        {
          key: `discord.${field}`,
          message: 'must be a Discord id in quotes: 17 to 20 digits, the first of them no zero',
        },
      ]);
    });
  }

  it('names every id that is wrong, each by its key', () => {
    const issues = issuesOf(ofDiscord({ guildId: 'guild', ownerUserId: DISCORD.ownerUserId }), CHAT_SERVICES);
    assert.deepEqual(issues.map((issue) => issue.key).sort(), [
      'discord.applicationId',
      'discord.channelId',
      'discord.guildId',
    ]);
  });

  /** What is said of an id that another key of the section holds as well. */
  const sameAs = (...keys: readonly string[]): string => {
    const named = keys.map((key) => `discord.${key}`);
    const last = named.pop();
    return `must not be the same id as ${named.length === 0 ? last : `${named.join(', ')} or ${last}`}`;
  };

  it('refuses an owner that is the server, the machine channel or the application, and an application that is the server or the machine channel: each by its key, with the keys that hold the same id', () => {
    const one = DISCORD.guildId;
    const same: readonly (readonly [what: string, section: Json, issues: Issue[]])[] = [
      [
        'the owner is the server',
        { ...DISCORD, ownerUserId: DISCORD.guildId },
        [{ key: 'discord.ownerUserId', message: sameAs('guildId') }],
      ],
      [
        'the owner is the machine channel',
        { ...DISCORD, ownerUserId: DISCORD.channelId },
        [{ key: 'discord.ownerUserId', message: sameAs('channelId') }],
      ],
      [
        'the owner is the application, whose id the bot has',
        { ...DISCORD, ownerUserId: DISCORD.applicationId },
        [{ key: 'discord.ownerUserId', message: sameAs('applicationId') }],
      ],
      [
        'the application is the server',
        { ...DISCORD, applicationId: DISCORD.guildId },
        [{ key: 'discord.applicationId', message: sameAs('guildId') }],
      ],
      [
        'the application is the machine channel',
        { ...DISCORD, applicationId: DISCORD.channelId },
        [{ key: 'discord.applicationId', message: sameAs('channelId') }],
      ],
      [
        'the owner is the server and the machine channel, which are one id',
        { ...DISCORD, channelId: DISCORD.guildId, ownerUserId: DISCORD.guildId },
        [{ key: 'discord.ownerUserId', message: sameAs('guildId', 'channelId') }],
      ],
      [
        'the four ids are one id',
        { guildId: one, channelId: one, ownerUserId: one, applicationId: one },
        [
          { key: 'discord.ownerUserId', message: sameAs('guildId', 'channelId', 'applicationId') },
          { key: 'discord.applicationId', message: sameAs('guildId', 'channelId') },
        ],
      ],
    ];
    for (const [what, section, issues] of same) {
      assert.deepEqual(issuesOf(ofDiscord(section), CHAT_SERVICES), issues, what);
      assert.deepEqual(issuesOf(ofDiscord(section), ['discord']), issues, what);
    }
    assert.equal(
      sameAs('guildId', 'channelId', 'applicationId'),
      'must not be the same id as discord.guildId, discord.channelId or discord.applicationId',
    );
  });

  it('takes a machine channel that has the id of its server: a channel is a child of its server, and a child may share the id of its parent', () => {
    const section = { ...DISCORD, channelId: DISCORD.guildId };
    assert.deepEqual(parseConfig(ofDiscord(section), env, ['discord']).discord, section);
    assert.deepEqual(issuesOf(ofDiscord(section), CHAT_SERVICES), []);
  });

  it('says of ids that are the same what it says of every other rule: beside every other problem, by the keys, and never the id', () => {
    const section = { ...DISCORD, ownerUserId: DISCORD.applicationId };
    const issues = issuesOf(
      { ...ofDiscord(section), defaults: { agent: 'claude', project: 'missing' } },
      CHAT_SERVICES,
    );
    assert.deepEqual(issues, [
      { key: 'discord.ownerUserId', message: sameAs('applicationId') },
      { key: 'defaults.project', message: 'names a project that is not defined under projects' },
    ]);
    for (const issue of issues) {
      for (const id of Object.values(DISCORD)) assert.equal(issue.message.includes(id), false);
    }
    // An id that is none is said first, and alone: the shape comes before every other rule.
    assert.deepEqual(
      issuesOf(
        ofDiscord({ ...DISCORD, ownerUserId: 'owner', applicationId: DISCORD.guildId }),
        CHAT_SERVICES,
      ).map((issue) => issue.key),
      ['discord.ownerUserId'],
    );
  });

  it('takes no other key in its section, a key of the section of Slack included', () => {
    for (const key of ['logChannelId', 'teamId', 'botToken', 'channels', 'extra']) {
      assert.deepEqual(
        issuesOf(ofDiscord({ ...DISCORD, [key]: DISCORD.channelId }), CHAT_SERVICES),
        [{ key: `discord.${key}`, message: 'unknown key' }],
        key,
      );
    }
  });

  it('is refused when its section is no object', () => {
    for (const section of [null, 'discord', 7, [DISCORD], true]) {
      const issues = issuesOf({ ...shared(), discord: section }, CHAT_SERVICES);
      assert.deepEqual(
        issues.map((issue) => issue.key),
        ['discord'],
        JSON.stringify(section),
      );
    }
  });

  it('never repeats a value of its section in what it says', () => {
    const planted = 'planted-in-the-discord-section';
    const sections: readonly Json[] = [
      { ...DISCORD, guildId: planted },
      { ...DISCORD, channelId: `${DISCORD.channelId}${planted}` },
      { ...DISCORD, ownerUserId: [planted] },
      { ...DISCORD, applicationId: { [planted]: planted } },
      { ...DISCORD, [planted]: planted },
    ];
    for (const section of sections) {
      let thrown: unknown;
      try {
        parseConfig(ofDiscord(section), env, CHAT_SERVICES);
      } catch (error) {
        thrown = error;
      }
      assert.ok(thrown instanceof ConfigError);
      const said = `${thrown.message}\n${JSON.stringify(thrown.issues.map((issue) => issue.message))}`;
      // A key that is no key of the section is named, as every unknown key is; no value is.
      const repeated = said.replaceAll(`discord.${planted}`, '').includes(planted);
      assert.equal(repeated, false, said);
      for (const id of Object.values(DISCORD)) assert.equal(said.includes(id), false, said);
    }
  });

  it('is refused with the rules every configuration is held to: a reference, an alias, a path', () => {
    const broken: readonly (readonly [Json, string])[] = [
      [{ ...ofDiscord(), defaults: { agent: 'claude', project: 'missing' } }, 'defaults.project'],
      [{ ...ofDiscord(), defaults: { agent: 'codex', project: 'scratch' } }, 'defaults.agent'],
      [
        {
          ...ofDiscord(),
          defaults: { agent: 'claude', project: 'http' },
          projects: { http: { path: '~/a' } },
        },
        'projects.http',
      ],
      [{ ...ofDiscord(), projects: { scratch: { path: '~/.ssh/keys' } } }, 'projects.scratch.path'],
      [{ ...ofDiscord(), limits: { idleCloseSec: 0 } }, 'limits.idleCloseSec'],
      [{ ...ofDiscord(), extra: 1 }, 'extra'],
      [{ ...ofDiscord(), machine: { name: '' } }, 'machine.name'],
    ];
    for (const [json, key] of broken) {
      assert.deepEqual(
        issuesOf(json, CHAT_SERVICES).map((issue) => issue.key),
        [key],
        key,
      );
    }
  });
});

describe('parseConfig: the chat services of a machine', () => {
  it('takes a configuration that holds both sections, in either order of the file, and holds what stands in each to the rules of that section', () => {
    assert.deepEqual(issuesOf({ ...shared(), slack: SLACK, discord: DISCORD }, CHAT_SERVICES), []);
    assert.deepEqual(issuesOf({ discord: DISCORD, slack: SLACK, ...shared() }, CHAT_SERVICES), []);
    // Whatever stands in the sections is named by its key, and nothing under the key (config).
    assert.deepEqual(
      issuesOf({ ...shared(), slack: null, discord: {} }, CHAT_SERVICES).map((issue) => issue.key),
      ['slack', 'discord.guildId', 'discord.channelId', 'discord.ownerUserId', 'discord.applicationId'],
    );
  });

  it('refuses a configuration that holds neither section, in one issue that names the two', () => {
    assert.deepEqual(issuesOf(shared(), CHAT_SERVICES), [NEITHER]);
    assert.deepEqual(issuesOf({}, CHAT_SERVICES)[0], NEITHER);
  });

  it('names beside it everything else that is wrong with such a configuration', () => {
    const rest: Json = { ...shared(), machine: { name: '' }, limits: { idleCloseSecs: 1 }, extra: true };
    const expected = ['extra', 'limits.idleCloseSecs', 'machine.name'];
    for (const [json, first] of [
      [rest, [NEITHER]],
      // Both sections are nothing wrong: of such a configuration only the rest is named.
      [{ ...rest, slack: SLACK, discord: DISCORD }, []],
    ] as const) {
      const issues = issuesOf(json, CHAT_SERVICES);
      assert.deepEqual(issues.slice(0, first.length), first);
      assert.deepEqual(
        issues
          .slice(first.length)
          .map((issue) => issue.key)
          .sort(),
        expected,
      );
    }
    // A configuration of nothing: the two sections, and every section a configuration has to hold.
    assert.deepEqual(
      issuesOf({}, CHAT_SERVICES).map((issue) => issue.key),
      ['(config)', 'machine', 'defaults', 'projects', 'agents'],
    );
  });

  it('says nothing of a value of either section', () => {
    const planted = 'planted-in-a-section';
    let thrown: unknown;
    try {
      parseConfig(
        {
          ...shared(),
          slack: { teamId: planted, ownerUserId: planted },
          discord: { guildId: planted, [planted]: planted },
        },
        env,
        CHAT_SERVICES,
      );
    } catch (error) {
      thrown = error;
    }
    assert.ok(thrown instanceof ConfigError);
    // A key that is no key of its section is named, as in a configuration of one chat service;
    // no value is.
    assert.ok(
      thrown.issues.some((issue) => issue.key === `discord.${planted}` && issue.message === 'unknown key'),
      thrown.message,
    );
    assert.equal(
      thrown.message.replaceAll(`discord.${planted}`, '').includes(planted),
      false,
      thrown.message,
    );
  });

  it('says of what is no object of JSON what a reader of Slack alone says of it', () => {
    for (const json of ['config', null, 7, true, [], [ofDiscord()], undefined]) {
      const issues = issuesOf(json, CHAT_SERVICES);
      assert.deepEqual(issues, issuesOf(json), JSON.stringify(json));
      assert.deepEqual(
        issues.map((issue) => issue.key),
        ['(config)'],
        JSON.stringify(json),
      );
      assert.doesNotMatch(issues[0]?.message ?? '', /chat service/);
    }
  });

  it('takes a section for held when its key is there, whatever stands under it', () => {
    // Under a key that is there, the shape of that chat service says what is wrong.
    assert.deepEqual(
      issuesOf({ ...shared(), discord: null }, CHAT_SERVICES).map((issue) => issue.key),
      ['discord'],
    );
    assert.deepEqual(
      issuesOf({ ...shared(), slack: 'T0000000001' }, CHAT_SERVICES).map((issue) => issue.key),
      ['slack'],
    );
  });
});

describe('parseConfig: the chat services a reader takes', () => {
  /** Configurations of Slack that a reader takes, and ones it refuses for each kind of rule. */
  const example = (): unknown =>
    JSON.parse(readFileSync(new URL('../../config.example.json', import.meta.url), 'utf8'));
  const OF_SLACK: readonly (readonly [what: string, json: () => unknown])[] = [
    ['the smallest configuration', () => ofSlack()],
    ['the example file', example],
    [
      'every setting there is',
      () => ({ ...everySetting(), slack: { ...SLACK, logChannelId: 'C0000000001' } }),
    ],
    ['a log channel of null', () => ofSlack({ ...SLACK, logChannelId: null })],
    ['an owner of an enterprise', () => ofSlack({ teamId: 'T0000000001', ownerUserId: 'W0000000001' })],
    ['a team id of the wrong kind', () => ofSlack({ ...SLACK, teamId: 'U0000000001' })],
    ['a missing owner', () => ofSlack({ teamId: 'T0000000001' })],
    ['an unknown key in the section', () => ofSlack({ ...SLACK, botToken: 'x' })],
    ['a section that is no object', () => ({ ...shared(), slack: 'T0000000001' })],
    ['an unknown key at the top', () => ({ ...ofSlack(), extra: 1 })],
    ['a missing section beside it', () => ({ slack: SLACK, machine: { name: 'mbp' } })],
    [
      'a default project that is not defined',
      () => ({ ...ofSlack(), defaults: { agent: 'claude', project: 'x' } }),
    ],
    [
      'a reserved alias',
      () => ({ ...ofSlack(), projects: { scratch: { path: '~/a' }, auto: { path: '~/b' } } }),
    ],
    ['a project in a protected path', () => ({ ...ofSlack(), projects: { scratch: { path: '~/.aws' } } })],
    ['a limit out of its range', () => ({ ...ofSlack(), limits: { turnTimeoutMin: 0 } })],
  ];

  it('gives a reader of both, for every configuration of Slack, exactly what a reader that names none gets: the same value, or the same issues', () => {
    for (const [what, json] of OF_SLACK) {
      assert.deepEqual(readByBoth(json()), readBySlackAlone(json()), what);
    }
    const taken = OF_SLACK.filter(([, json]) => 'value' in readBySlackAlone(json()));
    assert.deepEqual(
      taken.map(([what]) => what),
      [
        'the smallest configuration',
        'the example file',
        'every setting there is',
        'a log channel of null',
        'an owner of an enterprise',
      ],
      'the table holds configurations that are taken and ones that are refused',
    );
  });

  it('takes Slack alone for a reader that names no chat service: a section of Discord is an unknown key to it, and the section of Slack is missing', () => {
    assert.deepEqual(issuesOf(ofDiscord()), [
      { key: 'slack', message: 'Invalid input: expected object, received undefined' },
      { key: 'discord', message: 'unknown key' },
    ]);
    assert.deepEqual(issuesOf(ofDiscord()), issuesOf(ofDiscord(), ['slack']));
    // Beside a section of Slack it is an unknown key as well, and no word is said of a chat service.
    assert.deepEqual(issuesOf({ ...ofSlack(), discord: DISCORD }), [
      { key: 'discord', message: 'unknown key' },
    ]);
    assert.deepEqual(issuesOf(shared()), [
      { key: 'slack', message: 'Invalid input: expected object, received undefined' },
    ]);
  });

  it('takes Discord alone for a reader that names Discord: a section of Slack is an unknown key to it', () => {
    assert.deepEqual(issuesOf(ofSlack(), ['discord']), [
      { key: 'discord', message: 'Invalid input: expected object, received undefined' },
      { key: 'slack', message: 'unknown key' },
    ]);
    assert.deepEqual(issuesOf({ ...ofDiscord(), slack: SLACK }, ['discord']), [
      { key: 'slack', message: 'unknown key' },
    ]);
  });

  it('takes a chat service that is named twice for named once, in the order it is first named', () => {
    assert.deepEqual(parseConfig(ofSlack(), env, ['slack', 'slack']), parseConfig(ofSlack(), env));
    assert.deepEqual(issuesOf(ofDiscord(), ['slack', 'slack']), issuesOf(ofDiscord()));
    assert.deepEqual(
      parseConfig(ofDiscord(), env, ['discord', 'slack']),
      parseConfig(ofDiscord(), env, CHAT_SERVICES),
    );
    assert.deepEqual(issuesOf(shared(), ['discord', 'slack']), [
      {
        key: '(config)',
        message: 'must hold the section of one chat service, "discord" or "slack", and holds neither',
      },
    ]);
  });

  it('cannot be asked to take no chat service at all', () => {
    assert.throws(
      () => parseConfig(ofSlack(), env, []),
      (error: unknown) =>
        error instanceof Error &&
        !(error instanceof ConfigError) &&
        error.message === 'a reader of the configuration takes at least one chat service',
    );
  });

  it('asks for an absolute home directory before it looks at the configuration, whatever it takes', () => {
    for (const services of [CHAT_SERVICES, ['discord']] as const) {
      assert.throws(
        () => parseConfig({}, { home: 'relative' }, services),
        (error: unknown) => error instanceof Error && !(error instanceof ConfigError),
      );
    }
  });
});

// ----------------------------------------------------------------------------- files

describe('a configuration of a chat service on disk', () => {
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bridge-config-chat-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function configFile(content: string): string {
    const file = join(dir, 'config.json');
    writeFileSync(file, content);
    return file;
  }

  describe('readConfigFile', () => {
    it('reads a configuration of Discord for a reader that takes both, and for one that takes Discord', () => {
      const file = configFile(JSON.stringify(ofDiscord()));
      const config = readConfigFile(file, env, CHAT_SERVICES);
      assert.deepEqual(config, parseConfig(ofDiscord(), env, CHAT_SERVICES));
      assert.deepEqual(readConfigFile(file, env, ['discord']).discord, DISCORD);
    });

    it('reads a configuration of Slack for a reader that takes both as for one that names none', () => {
      const file = configFile(JSON.stringify(ofSlack()));
      assert.deepEqual(readConfigFile(file, env, CHAT_SERVICES), readConfigFile(file, env));
    });

    it('names the file and the keys of a configuration that holds neither section, or a wrong id beside the section of the other chat service or alone, and no value of it', () => {
      const cases: readonly (readonly [Json, readonly string[]])[] = [
        [shared(), ['(config)']],
        [
          { ...shared(), slack: SLACK, discord: { ...DISCORD, channelId: 'planted-channel' } },
          ['discord.channelId'],
        ],
        [ofDiscord({ ...DISCORD, channelId: 'planted-channel' }), ['discord.channelId']],
      ];
      for (const [json, keys] of cases) {
        const file = configFile(JSON.stringify(json));
        assert.throws(
          () => readConfigFile(file, env, CHAT_SERVICES),
          (error: unknown) => {
            assert.ok(error instanceof ConfigError);
            assert.equal(error.file, file);
            assert.ok(error.message.startsWith(`invalid configuration in ${file}:`), error.message);
            assert.deepEqual(
              error.issues.map((issue) => issue.key),
              keys,
            );
            assert.equal(error.message.includes('planted-channel'), false);
            assert.equal(error.message.includes(DISCORD.guildId), false);
            assert.equal(error.cause, undefined);
            return true;
          },
        );
      }
    });

    it('refuses a configuration of Discord for a reader that names no chat service', () => {
      const file = configFile(JSON.stringify(ofDiscord()));
      assert.throws(
        () => readConfigFile(file, env),
        (error: unknown) =>
          error instanceof ConfigError &&
          error.file === file &&
          error.issues.map((issue) => issue.key).join() === 'slack,discord',
      );
    });
  });

  describe('chatServiceOfFile', () => {
    const BOM = String.fromCodePoint(0xfeff);

    it('names the chat service whose section the file holds, also where the configuration breaks a rule', () => {
      const named: readonly (readonly [what: string, content: string, service: ChatServiceName])[] = [
        ['a configuration of Slack', JSON.stringify(ofSlack()), 'slack'],
        ['a configuration of Discord', JSON.stringify(ofDiscord()), 'discord'],
        ['one with a byte order mark', `${BOM}${JSON.stringify(ofDiscord())}`, 'discord'],
        ['an id that is none', JSON.stringify(ofDiscord({ ...DISCORD, guildId: 'x' })), 'discord'],
        ['a section that is no object', JSON.stringify({ ...shared(), discord: null }), 'discord'],
        ['nothing but the section', JSON.stringify({ discord: {} }), 'discord'],
        ['an unknown key beside it', JSON.stringify({ ...ofDiscord(), extra: 1 }), 'discord'],
        [
          'a configuration of Slack without a project',
          JSON.stringify({ ...ofSlack(), projects: {} }),
          'slack',
        ],
      ];
      for (const [what, content, service] of named) {
        assert.equal(chatServiceOfFile(configFile(content)), service, what);
      }
    });

    it('names none where the file holds both sections or neither, or is no object of JSON', () => {
      const unnamed: readonly (readonly [what: string, content: string])[] = [
        ['both sections', JSON.stringify({ ...shared(), slack: SLACK, discord: DISCORD })],
        ['neither section', JSON.stringify(shared())],
        ['an empty object', '{}'],
        ['a list', JSON.stringify([ofDiscord()])],
        ['a text', JSON.stringify('discord')],
        ['null', 'null'],
        ['what is no JSON', '{ "discord": '],
        ['an empty file', ''],
        ['a section one level down', JSON.stringify({ machine: { discord: DISCORD } })],
      ];
      for (const [what, content] of unnamed) {
        assert.equal(chatServiceOfFile(configFile(content)), undefined, what);
      }
    });

    it('names what chatServiceOf names for what the file holds, which is asked where the file is read already', () => {
      const values: readonly (readonly [
        what: string,
        json: unknown,
        service: ChatServiceName | undefined,
      ])[] = [
        ['a configuration of Slack', ofSlack(), 'slack'],
        ['a configuration of Discord', ofDiscord(), 'discord'],
        ['an id that is none', ofDiscord({ ...DISCORD, guildId: 'x' }), 'discord'],
        ['a section that is null', { ...shared(), discord: null }, 'discord'],
        ['both sections', { ...shared(), slack: SLACK, discord: DISCORD }, undefined],
        ['neither section', shared(), undefined],
        ['a list', [ofDiscord()], undefined],
        ['a text', 'discord', undefined],
        ['null', null, undefined],
        ['nothing', undefined, undefined],
      ];
      for (const [what, json, service] of values) {
        assert.equal(chatServiceOf(json), service, what);
        if (json !== undefined) {
          assert.equal(chatServiceOfFile(configFile(JSON.stringify(json))), service, what);
        }
      }
    });

    it('names none, and does not throw, where there is no file to read', () => {
      assert.equal(chatServiceOfFile(join(dir, 'config.json')), undefined, 'nothing there');
      mkdirSync(join(dir, 'a-directory'));
      assert.equal(chatServiceOfFile(join(dir, 'a-directory')), undefined, 'a directory');
      symlinkSync(join(dir, 'nowhere'), join(dir, 'a-link'));
      assert.equal(chatServiceOfFile(join(dir, 'a-link')), undefined, 'a link that leads nowhere');
      assert.equal(chatServiceOfFile(''), undefined, 'no name');
    });

    it('names none where the account may not read the file', {
      skip: process.getuid?.() === 0 ? 'this account reads everything' : false,
    }, () => {
      const file = configFile(JSON.stringify(ofDiscord()));
      chmodSync(file, 0o000);
      assert.equal(chatServiceOfFile(file), undefined);
    });

    it('never waits for what stands in the place of the file: a named pipe names none', () => {
      const pipe = join(dir, 'config.json');
      execFileSync('mkfifo', [pipe], { env: { PATH: '/usr/bin:/bin' } });
      // Asked in a process of its own with a time limit: a reader that waited would end with it.
      const script = [
        `import { chatServiceOfFile } from ${JSON.stringify(new URL('../../src/config.ts', import.meta.url).href)};`,
        'process.stdout.write(JSON.stringify({ named: chatServiceOfFile(process.argv[1]) ?? null }));',
      ].join('\n');
      const output = execFileSync(process.execPath, ['--input-type=module', '--eval', script, pipe], {
        env: { PATH: '/usr/bin:/bin' },
        encoding: 'utf8',
        timeout: 20_000,
        killSignal: 'SIGKILL',
      });
      assert.deepEqual(JSON.parse(output), { named: null });
    });
  });
});
