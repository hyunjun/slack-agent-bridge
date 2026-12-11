/**
 * The project command on a machine whose configuration names both chat services: every form
 * reads that configuration as the daemon does, a form that writes keeps both sections as it
 * found them, and of such a configuration that breaks a rule no form names `init --force`,
 * which would start the machine over for one chat service alone. Everything else about the
 * command is held by `test/unit/project.test.ts`, and a machine of Discord alone by
 * `test/unit/project-discord.test.ts`.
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

import { CHAT_SERVICES, chatServicesOfFile, readConfigFile } from '../../src/config.ts';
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

/** What the two sections name. No line may hold one of them. */
const WORKSPACE = 'T0000000071';
const SLACK_OWNER = 'U0000000072';
const LOG_CHANNEL = 'C0000000073';
const SERVER = '100000000000000701';
const MACHINE_CHANNEL = '100000000000000702';
const OWNER = '100000000000000703';
const APPLICATION = '100000000000000704';
const IDS: readonly string[] = [
  WORKSPACE,
  SLACK_OWNER,
  LOG_CHANNEL,
  SERVER,
  MACHINE_CHANNEL,
  OWNER,
  APPLICATION,
];

/**
 * A configuration of a machine of both as an owner keeps it, who put the section of the second
 * chat service into the file by hand: the sections in an order of their own, the keys of each
 * in an order of their own, and lines laid out by hand.
 */
const CONFIG = `{
  "discord": {
    "ownerUserId": "${OWNER}",
    "applicationId": "${APPLICATION}",
    "guildId": "${SERVER}",
    "channelId": "${MACHINE_CHANNEL}"
  },
  "agents": { "claude": { "region": "us-east-1", "model": "a-model" } },
  "projects": {
    "scratch": { "path": "~/agent-scratch" },
    "website": { "path": "~/projects/website", "instructions": false, "allowWrite": ["~/.npm"] }
  },
  "slack": { "ownerUserId": "${SLACK_OWNER}", "logChannelId": "${LOG_CHANNEL}", "teamId": "${WORKSPACE}" },
  "defaults": { "project": "scratch", "agent": "claude" },
  "machine": { "name": "테스트 머신" }
}
`;

const BACKED_UP = '이전 설정은 config.json.prev로 남겼습니다.';
/** What every form says of a configuration of both that it cannot read: no word of `init`. */
const unreadableByHand = (why: string): string =>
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

/** A machine of both: the configuration, the three secrets files, the directories of its projects. */
function machine(config: string = CONFIG): Machine {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-project-both-')));
  homes.push(home);
  const dir = join(home, '.config', 'slack-agent-bridge');
  const file = join(dir, 'config.json');
  place(file, config, 0o644);
  place(join(dir, 'slack.env'), 'SLACK_BOT_TOKEN=not-a-token\nSLACK_APP_TOKEN=not-a-token\n');
  place(join(dir, 'discord.env'), 'DISCORD_BOT_TOKEN=not-a-token\n');
  place(join(dir, 'agent.env'), 'AWS_BEARER_TOKEN_BEDROCK=not-a-key\n');
  mkdirSync(join(home, 'agent-scratch'));
  mkdirSync(join(home, 'projects', 'website'), { recursive: true });
  mkdirSync(join(home, 'bookmarks'));
  return { home, dir, file, backup: `${file}.prev`, deps: { home, cwd: () => home } };
}

const FILES = ['agent.env', 'config.json', 'discord.env', 'slack.env'];

/** What holds after a form that wrote: both sections are what they were, key for key, and the daemon reads both. */
function assertSectionsKept(m: Machine, result: ProjectResult, what: string): void {
  assert.equal(result.outcome, 'done', `${what}: ${result.lines.join(' ')}`);
  assert.ok(result.lines.includes(BACKED_UP), what);
  const before = JSON.parse(CONFIG);
  const after = JSON.parse(readFileSync(m.file, 'utf8'));
  for (const section of ['slack', 'discord'] as const) {
    assert.deepEqual(after[section], before[section], `${what}: the section ${section} holds what it held`);
    assert.deepEqual(
      Object.keys(after[section]),
      Object.keys(before[section]),
      `${what}: the keys of ${section} are in the order they were written in`,
    );
  }
  assert.deepEqual(Object.keys(after), Object.keys(before), `${what}: the sections stand in their order`);
  assert.deepEqual(after.machine, before.machine, what);
  assert.deepEqual(after.agents, before.agents, what);
  // The daemon of this machine starts from what was written, with both chat services.
  assert.deepEqual(chatServicesOfFile(m.file), [...CHAT_SERVICES], what);
  const config = readConfigFile(m.file, { home: m.home }, CHAT_SERVICES);
  assert.ok('slack' in config && 'discord' in config, what);
  assert.deepEqual(config.slack, { teamId: WORKSPACE, ownerUserId: SLACK_OWNER, logChannelId: LOG_CHANNEL });
  assert.deepEqual(config.discord, {
    guildId: SERVER,
    channelId: MACHINE_CHANNEL,
    ownerUserId: OWNER,
    applicationId: APPLICATION,
  });
  assert.equal(readFileSync(m.backup, 'utf8'), CONFIG, `${what}: the backup holds the file as it was`);
  for (const id of IDS) {
    assert.equal(result.lines.join('\n').includes(id), false, `${what}: a line holds an id of a section`);
  }
  assert.deepEqual(readdirSync(m.dir).sort(), [...FILES, 'config.json.prev'].sort(), what);
}

describe('the project command on a machine of both chat services', () => {
  it(
    'lists the projects of the configuration, says no id of either section, and writes nothing',
    LIMIT,
    () => {
      const m = machine();
      const result = listProjects(m.deps);
      assert.deepEqual(result, {
        outcome: 'done',
        lines: ['scratch: ~/agent-scratch (기본)', 'website: ~/projects/website'],
      });
      assert.equal(readFileSync(m.file, 'utf8'), CONFIG);
      assert.deepEqual(readdirSync(m.dir).sort(), FILES);
    },
  );

  it('add keeps both sections as it found them', LIMIT, () => {
    const m = machine();
    assertSectionsKept(m, addProject(m.deps, 'bookmarks'), 'add');
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(m.file, 'utf8')).projects), [
      'scratch',
      'website',
      'bookmarks',
    ]);
  });

  it('remove keeps both sections as it found them', LIMIT, () => {
    const m = machine();
    assertSectionsKept(m, removeProject(m.deps, 'website'), 'remove');
    assert.deepEqual(Object.keys(readConfigFile(m.file, { home: m.home }, CHAT_SERVICES).projects), [
      'scratch',
    ]);
  });

  it('rename keeps both sections as it found them', LIMIT, () => {
    const m = machine();
    assertSectionsKept(m, renameProject(m.deps, 'scratch', 'notes'), 'rename');
    const config = readConfigFile(m.file, { home: m.home }, CHAT_SERVICES);
    assert.deepEqual(Object.keys(config.projects), ['notes', 'website']);
    assert.equal(config.defaults.project, 'notes');
  });

  it('move keeps both sections as it found them', LIMIT, () => {
    const m = machine();
    assertSectionsKept(m, moveProject(m.deps, 'website', 'bookmarks'), 'move');
    assert.equal(
      readConfigFile(m.file, { home: m.home }, CHAT_SERVICES).projects.website?.path,
      join(m.home, 'bookmarks'),
    );
  });

  it('default keeps both sections as it found them', LIMIT, () => {
    const m = machine();
    assertSectionsKept(m, setDefaultProject(m.deps, 'website'), 'default');
    assert.equal(readConfigFile(m.file, { home: m.home }, CHAT_SERVICES).defaults.project, 'website');
  });

  it(
    'works on no configuration of both that breaks a rule of either section, and names no init --force: it would start the machine over for one chat service alone',
    LIMIT,
    () => {
      const withSections = (change: (config: Record<string, Record<string, unknown>>) => void): string => {
        const config = JSON.parse(CONFIG);
        change(config);
        return `${JSON.stringify(config, null, 2)}\n`;
      };
      const broken: readonly (readonly [what: string, text: string, problems: number])[] = [
        [
          'a workspace that is none',
          withSections((config) => {
            (config.slack as Record<string, unknown>).teamId = 'workspace';
          }),
          1,
        ],
        [
          'a machine channel that is none',
          withSections((config) => {
            (config.discord as Record<string, unknown>).channelId = 'general';
          }),
          1,
        ],
        [
          'another key in each section',
          withSections((config) => {
            (config.slack as Record<string, unknown>).extra = true;
            (config.discord as Record<string, unknown>).logChannelId = LOG_CHANNEL;
          }),
          2,
        ],
        [
          'a section that is no object',
          withSections((config) => {
            (config as Record<string, unknown>).slack = null;
          }),
          1,
        ],
      ];
      for (const [what, text, problems] of broken) {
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
            { outcome: 'refused', lines: [unreadableByHand(`규칙에 맞지 않는 항목 ${problems}건`)] },
            what,
          );
          assert.doesNotMatch(result.lines.join('\n'), /init/, what);
        }
        assert.equal(readFileSync(m.file, 'utf8'), text, what);
        assert.deepEqual(readdirSync(m.dir).sort(), FILES, what);
      }
    },
  );
});
