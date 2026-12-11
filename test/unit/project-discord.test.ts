/**
 * The project command on a machine whose configuration names Discord: every form reads that
 * configuration as the daemon does, a form that writes keeps the section `discord` as it found
 * it, and of such a configuration that breaks a rule no form names `init --force`. Everything
 * else about the command is held by `test/unit/project.test.ts`.
 */

import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { CHAT_SERVICES, readConfigFile } from '../../src/config.ts';
import type { ProjectDeps, ProjectResult } from '../../src/project.ts';
import {
  addProject,
  listProjects,
  moveProject,
  removeProject,
  renameProject,
  setDefaultProject,
} from '../../src/project.ts';

/** Hard limit of one test: a form that waits for a file fails its test instead of hanging. */
const LIMIT = { timeout: 60_000 };

/** The owner's server, the machine channel, the owner and the application. No line may hold one. */
const SERVER = '100000000000000601';
const MACHINE_CHANNEL = '100000000000000602';
const OWNER = '100000000000000603';
const APPLICATION = '100000000000000604';
const IDS: readonly string[] = [SERVER, MACHINE_CHANNEL, OWNER, APPLICATION];

/**
 * The section as its owner wrote it by hand: the keys in an order of their own, on lines of
 * their own.
 */
const SECTION = `{
    "ownerUserId": "${OWNER}",
    "applicationId": "${APPLICATION}",
    "guildId": "${SERVER}",
    "channelId": "${MACHINE_CHANNEL}"
  }`;

/**
 * A configuration of a machine of Discord as an owner keeps it: the sections in an order of
 * their own, a project with settings, and lines laid out by hand.
 */
const CONFIG = `{
  "discord": ${SECTION},
  "agents": { "claude": { "region": "us-east-1", "model": "a-model" } },
  "projects": {
    "scratch": { "path": "~/agent-scratch" },
    "website": { "path": "~/projects/website", "instructions": false, "allowWrite": ["~/.npm"] }
  },
  "defaults": { "project": "scratch", "agent": "claude" },
  "machine": { "name": "테스트 머신" }
}
`;

const BACKED_UP = '이전 설정은 config.json.prev로 남겼습니다.';
/** What every form says of a configuration it cannot read, on a machine `init` can set up again. */
const unreadable = (why: string): string =>
  `config.json을 설정으로 읽을 수 없습니다 (${why}). doctor 명령으로 원인을 확인해 고치거나 init --force로 다시 설정해 주세요.`;
/** What it says where the file holds the section of Discord, alone or beside the one of Slack: `init --force` would start over for Slack alone. */
const unreadableOfDiscord = (why: string): string =>
  `config.json을 설정으로 읽을 수 없습니다 (${why}). doctor 명령으로 원인을 확인해 고쳐 주세요.`;

type Machine = { home: string; dir: string; file: string; backup: string; deps: ProjectDeps };

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** Puts a file in its place with its mode, whatever the mask of the process is. */
function place(file: string, text: string, mode = 0o600): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, text, { mode });
  chmodSync(file, mode);
}

/** A machine of Discord that is set up by hand: the configuration, the two secrets files, the directories of its projects. */
function machine(config: string = CONFIG): Machine {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-project-discord-')));
  homes.push(home);
  const dir = join(home, '.config', 'slack-agent-bridge');
  const file = join(dir, 'config.json');
  place(file, config, 0o644);
  place(join(dir, 'discord.env'), 'DISCORD_BOT_TOKEN=not-a-token\n');
  place(join(dir, 'agent.env'), 'AWS_BEARER_TOKEN_BEDROCK=not-a-key\n');
  mkdirSync(join(home, 'agent-scratch'));
  mkdirSync(join(home, 'projects', 'website'), { recursive: true });
  mkdirSync(join(home, 'bookmarks'));
  return { home, dir, file, backup: `${file}.prev`, deps: { home, cwd: () => home } };
}

/** The section `discord` of what a file holds, as JSON: its keys in the order of the file. */
function sectionOf(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, 'utf8')).discord;
}

/** What holds after a form that wrote: the section is what it was, key for key, and the daemon reads it. */
function assertSectionKept(m: Machine, result: ProjectResult, what: string): void {
  assert.equal(result.outcome, 'done', `${what}: ${result.lines.join(' ')}`);
  assert.ok(result.lines.includes(BACKED_UP), what);
  const before = JSON.parse(CONFIG);
  const after = JSON.parse(readFileSync(m.file, 'utf8'));
  assert.deepEqual(sectionOf(m.file), before.discord, `${what}: the section holds what it held`);
  assert.deepEqual(
    Object.keys(sectionOf(m.file)),
    ['ownerUserId', 'applicationId', 'guildId', 'channelId'],
    `${what}: its keys are in the order they were written in`,
  );
  assert.deepEqual(Object.keys(after), Object.keys(before), `${what}: the sections stand in their order`);
  assert.equal(
    Object.hasOwn(after, 'slack'),
    false,
    `${what}: no section of another chat service is written`,
  );
  assert.deepEqual(after.machine, before.machine, what);
  assert.deepEqual(after.agents, before.agents, what);
  // The daemon of this machine starts from what was written, with the same chat service.
  assert.deepEqual(readConfigFile(m.file, { home: m.home }, CHAT_SERVICES), {
    ...readConfigFile(m.file, { home: m.home }, ['discord']),
    discord: { guildId: SERVER, channelId: MACHINE_CHANNEL, ownerUserId: OWNER, applicationId: APPLICATION },
  });
  assert.equal(
    readFileSync(m.backup, 'utf8'),
    CONFIG,
    `${what}: the backup holds the file as it was, byte for byte`,
  );
  for (const id of IDS) {
    assert.equal(result.lines.join('\n').includes(id), false, `${what}: a line holds an id of the section`);
  }
}

describe('the project command on a machine of Discord', () => {
  it('lists the projects of the configuration, and says no id of its section', LIMIT, () => {
    const m = machine();
    const result = listProjects(m.deps);
    assert.deepEqual(result, {
      outcome: 'done',
      lines: ['scratch: ~/agent-scratch (기본)', 'website: ~/projects/website'],
    });
    assert.deepEqual(readdirSync(m.dir).sort(), ['agent.env', 'config.json', 'discord.env']);
  });

  it('add keeps the section as it found it', LIMIT, () => {
    const m = machine();
    const result = addProject(m.deps, 'bookmarks');
    assertSectionKept(m, result, 'add');
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(m.file, 'utf8')).projects), [
      'scratch',
      'website',
      'bookmarks',
    ]);
    assert.deepEqual(readConfigFile(m.file, { home: m.home }, CHAT_SERVICES).projects.bookmarks, {
      path: join(m.home, 'bookmarks'),
      instructions: true,
    });
  });

  it('remove keeps the section as it found it', LIMIT, () => {
    const m = machine();
    assertSectionKept(m, removeProject(m.deps, 'website'), 'remove');
    assert.deepEqual(Object.keys(readConfigFile(m.file, { home: m.home }, CHAT_SERVICES).projects), [
      'scratch',
    ]);
  });

  it('rename keeps the section as it found it', LIMIT, () => {
    const m = machine();
    assertSectionKept(m, renameProject(m.deps, 'scratch', 'notes'), 'rename');
    const config = readConfigFile(m.file, { home: m.home }, CHAT_SERVICES);
    assert.deepEqual(Object.keys(config.projects), ['notes', 'website']);
    assert.equal(config.defaults.project, 'notes');
  });

  it('move keeps the section as it found it', LIMIT, () => {
    const m = machine();
    assertSectionKept(m, moveProject(m.deps, 'website', 'bookmarks'), 'move');
    const moved = readConfigFile(m.file, { home: m.home }, CHAT_SERVICES).projects.website;
    assert.deepEqual(moved, {
      path: join(m.home, 'bookmarks'),
      instructions: false,
      allowWrite: [join(m.home, '.npm')],
    });
  });

  it('default keeps the section as it found it', LIMIT, () => {
    const m = machine();
    assertSectionKept(m, setDefaultProject(m.deps, 'website'), 'default');
    assert.equal(readConfigFile(m.file, { home: m.home }, CHAT_SERVICES).defaults.project, 'website');
  });

  it('refuses what the configuration refuses, as on every machine, and changes nothing', LIMIT, () => {
    const m = machine();
    mkdirSync(join(m.home, 'http'));
    const refused = [
      addProject(m.deps, 'http'),
      addProject(m.deps, 'bookmarks', 'auto'),
      renameProject(m.deps, 'website', '12'),
      removeProject(m.deps, 'scratch'),
    ];
    for (const result of refused) {
      assert.equal(result.outcome, 'refused', result.lines.join(' '));
      assert.equal(result.lines.length, 1);
    }
    assert.equal(readFileSync(m.file, 'utf8'), CONFIG);
    assert.deepEqual(readdirSync(m.dir).sort(), ['agent.env', 'config.json', 'discord.env']);
  });

  it(
    'works on no configuration that breaks a rule of its chat service: a wrong id, another key in the section, two keys with one id, a section of Slack beside it that breaks a rule, neither section; and names init --force only where the file holds no section of Discord',
    LIMIT,
    () => {
      const json = (): Record<string, Record<string, unknown>> => JSON.parse(CONFIG);
      const withSection = (change: (section: Record<string, unknown>) => void): string => {
        const config = json();
        change(config.discord as Record<string, unknown>);
        return `${JSON.stringify(config, null, 2)}\n`;
      };
      type Line = (why: string) => string;
      const broken: readonly (readonly [what: string, text: string, problems: number, line: Line])[] = [
        [
          'a wrong id',
          withSection((section) => {
            section.channelId = 'general';
          }),
          1,
          unreadableOfDiscord,
        ],
        [
          'a missing id',
          withSection((section) => {
            delete section.applicationId;
          }),
          1,
          unreadableOfDiscord,
        ],
        [
          'another key in the section',
          withSection((section) => {
            section.logChannelId = MACHINE_CHANNEL;
          }),
          1,
          unreadableOfDiscord,
        ],
        [
          'an owner that has the id of the application',
          withSection((section) => {
            section.ownerUserId = APPLICATION;
          }),
          1,
          unreadableOfDiscord,
        ],
        [
          'both sections, the one of Slack without its owner',
          `${JSON.stringify({ ...json(), slack: { teamId: 'T0000000001' } })}\n`,
          1,
          unreadableOfDiscord,
        ],
        ['neither section', `${JSON.stringify({ ...json(), discord: undefined })}\n`, 1, unreadable],
      ];
      for (const [what, text, problems, line] of broken) {
        const m = machine(text);
        for (const result of [
          listProjects(m.deps),
          addProject(m.deps, 'bookmarks'),
          removeProject(m.deps, 'website'),
          renameProject(m.deps, 'scratch', 'notes'),
          moveProject(m.deps, 'website', 'bookmarks'),
          setDefaultProject(m.deps, 'website'),
        ]) {
          assert.deepEqual(
            result,
            { outcome: 'refused', lines: [line(`규칙에 맞지 않는 항목 ${problems}건`)] },
            what,
          );
        }
        assert.equal(readFileSync(m.file, 'utf8'), text, what);
        assert.deepEqual(readdirSync(m.dir).sort(), ['agent.env', 'config.json', 'discord.env'], what);
      }
    },
  );
});
