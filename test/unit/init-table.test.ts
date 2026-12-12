/**
 * The table of `init`: what each form does by what `config.json` holds (the header of
 * `src/init.ts`). The two conversations with `force` and without, and the removal, on a machine
 * without a configuration, on one of the conversation's own chat service, on one of the other
 * chat service, on one of both, and on one whose `config.json` is there and cannot be read as a
 * configuration. And the rules that follow from the table: a `config.json` that cannot be read
 * is never replaced, at the first step of a run and when the run comes to write; `force` never
 * replaces the other chat service; a machine that is started over says what the new
 * configuration does not hold of the old one; and the backup of an earlier run is not gone
 * before the new configuration is in its place. Slack, Discord, the pairings and the proof are
 * stand-ins here. What a conversation asks and writes on each machine is held, question by
 * question, by `test/unit/init.test.ts`, `test/unit/init-discord.test.ts` and
 * `test/unit/init-both.test.ts`, and what the command line looks at before a run by
 * `test/unit/cli-table.test.ts`.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, it, mock } from 'node:test';

import type { ApplicationAnswer, BotAnswer, GuildsAnswer } from '../../src/adapters/discord-check.ts';
import type { Paired } from '../../src/adapters/discord-pairing.ts';
import type { ChatServiceName } from '../../src/config.ts';
import { CHAT_SERVICES, configFound, readConfigFile } from '../../src/config.ts';
import type { DiscordInitDeps, InitDeps, InitResult, Prompter } from '../../src/init.ts';
import { CONFIRMATION_READ_MS, removeChatService, runDiscordInit, runInit } from '../../src/init.ts';

/** Hard limit of one test: a conversation that waits for ever fails instead of hanging. */
const LIMIT = { timeout: 30_000 };

/** Whether this account opens every file and enters every directory, as the superuser does. */
const OPENS_EVERYTHING = process.getuid?.() === 0;

// The secrets of these tests. Assembled at run time, so that no token-shaped literal stands in
// this file, and made of letters no line of `init` holds six of in a row.
const BOT = ['xoxb', 'kqzjxvbwpm', 'tfghycdnrs'].join('-');
const APP = ['xapp', 'wzqkjxhvgb', 'mlpnrtcsdf'].join('-');
const OLD_BOT = ['xoxb', 'vbnmqwxzjk', 'plhgfdcrts'].join('-');
const OLD_APP = ['xapp', 'jkqzxwvbnm', 'rtpsdfghcl'].join('-');
const KEY = ['zxqvjkwb', 'hgfpdmqq', 'zzxxjjkk+/='].join('.');
const TOKEN = ['QkZxVjdXcVpLbUpwUnRZ', 'GhJkLm', 'pWzXcVbNmQrStYvDfGhJkLzXcVbNmQw'].join('.');
const OLD_TOKEN = ['TnJ4WmtQd0x2Q2hCZkRn', 'XyZwVu', 'tSrQpOnMlKjIhGfEdCbAzYxWvUtSrQp'].join('.');
const SECRETS: readonly string[] = [BOT, APP, OLD_BOT, OLD_APP, KEY, TOKEN, OLD_TOKEN];

// What the chat services name: the ones a conversation of these tests finds, and the ones the
// machine held before. Synthetic: no real id of Discord holds eight zeros in a row.
const TEAM = 'T0000000001';
const SLACK_OWNER = 'U0000000001';
const OLD_TEAM = 'T0000000009';
const OLD_SLACK_OWNER = 'U0000000009';
const LOG_CHANNEL = 'C0000000009';
const GUILD = '100000000000000801';
const CHANNEL = '100000000000000802';
const OWNER = '100000000000000803';
const APPLICATION = '100000000000000804';
const BOT_USER = '100000000000000805';
const MESSAGE = '100000000000000806';
const OLD_GUILD = '100000000000000811';
const OLD_CHANNEL = '100000000000000812';
const OLD_OWNER = '100000000000000813';
const OLD_APPLICATION = '100000000000000814';
const IDS: readonly string[] = [
  TEAM,
  SLACK_OWNER,
  OLD_TEAM,
  OLD_SLACK_OWNER,
  LOG_CHANNEL,
  GUILD,
  CHANNEL,
  OWNER,
  APPLICATION,
  BOT_USER,
  MESSAGE,
  OLD_GUILD,
  OLD_CHANNEL,
  OLD_OWNER,
  OLD_APPLICATION,
];

const SCOPES: readonly string[] = ['chat:write', 'im:history'];
const SLACK_CODE = '12345678';
const CODE = '482913';
/** The code the source of pairing codes of Discord hands out next, and the number made of it. */
const NEXT_CODE = '507266';
const NUMBER = '507';

// ----------------------------------------------------------------------------- the lines

const NAMED: Readonly<Record<ChatServiceName, string>> = { slack: 'Slack', discord: 'Discord' };
const OTHER: Readonly<Record<ChatServiceName, ChatServiceName>> = { slack: 'discord', discord: 'slack' };

/** The lines of the table, as the owner reads them. */
const LINES = {
  configured: '이 머신은 이미 설정되어 있습니다.',
  useForce: {
    slack: '다시 설정하려면 init --force를 실행하세요.',
    discord: '다시 설정하려면 init --discord --force를 실행하세요.',
  },
  bothForms: {
    slack:
      'Slack과 Discord를 함께 쓰는 머신입니다. Slack 설정만 다시 하려면 init --force를, Slack을 빼려면 init --remove를 실행하세요.',
    discord:
      'Slack과 Discord를 함께 쓰는 머신입니다. Discord 설정만 다시 하려면 init --discord --force를, Discord를 빼려면 init --discord --remove를 실행하세요.',
  },
  adding: {
    slack: 'Discord로 설정된 머신에 Slack을 추가합니다. 머신 이름, 에이전트 설정, 프로젝트는 그대로 둡니다.',
    discord:
      'Slack으로 설정된 머신에 Discord를 추가합니다. 머신 이름, 에이전트 설정, 프로젝트는 그대로 둡니다.',
  },
  startingOne: {
    slack:
      'Slack과 Discord를 함께 쓰는 머신에서 Slack 설정만 다시 합니다. Discord 설정, 머신 이름, 에이전트 설정, 프로젝트는 그대로 둡니다.',
    discord:
      'Slack과 Discord를 함께 쓰는 머신에서 Discord 설정만 다시 합니다. Slack 설정, 머신 이름, 에이전트 설정, 프로젝트는 그대로 둡니다.',
  },

  /** What every form says of a `config.json` that is there and cannot be read as a configuration. */
  unreadable:
    'config.json을 설정으로 읽을 수 없어 아무것도 바꾸지 않았습니다. doctor 명령으로 원인을 확인해 고친 뒤 다시 실행해 주세요.',
  /** The same of a file the account cannot open, with the code of the system. */
  cannotOpen: (code: string): string =>
    `config.json 파일을 열 수 없어 아무것도 바꾸지 않았습니다 (${code}). 파일의 소유자와 권한을 고친 뒤 다시 실행해 주세요.`,
  /** How a machine is set up from the beginning all the same: by the command of the conversation, or by either for a removal. */
  fromTheBeginning: {
    slack:
      '설정을 버리고 처음부터 다시 하려면, 데몬을 멈추고 config.json을 config.json.broken으로 옮긴 뒤 init을 실행해 주세요.',
    discord:
      '설정을 버리고 처음부터 다시 하려면, 데몬을 멈추고 config.json을 config.json.broken으로 옮긴 뒤 init --discord를 실행해 주세요.',
    removal:
      '설정을 버리고 처음부터 다시 하려면, 데몬을 멈추고 config.json을 config.json.broken으로 옮긴 뒤 init 또는 init --discord를 실행해 주세요.',
  },
  noAccess: (code: string): string =>
    `설정 디렉터리(~/.config/slack-agent-bridge)에 접근할 수 없습니다 (${code}).`,

  /** What `force` says on a machine of the other chat service alone. */
  otherStays: {
    slack: [
      '이 머신은 Discord로 설정되어 있어 아무것도 바꾸지 않았습니다. Slack을 더하려면 --force 없이 init을 실행해 주세요.',
      'Discord 대신 Slack을 쓰려면 Slack을 더한 뒤 init --discord --remove로 Discord를 빼 주세요.',
    ],
    discord: [
      '이 머신은 Slack으로 설정되어 있어 아무것도 바꾸지 않았습니다. Discord를 더하려면 --force 없이 init --discord를 실행해 주세요.',
      'Slack 대신 Discord를 쓰려면 Discord를 더한 뒤 init --remove로 Slack을 빼 주세요.',
    ],
  },

  nothingWritten: '설정 파일은 쓰지 않았습니다.',
  changed: '그사이에 config.json이 바뀌었습니다. 다시 실행해 주세요.',
  notWritten: (code: string): string => `설정 파일을 쓰지 못했습니다 (${code}).`,
  halfWritten: '설정이 끝나지 않았습니다.',
  configAside: '이전 설정은 config.json.bak에 있고, config.json은 없습니다.',
  runAgain: { slack: 'init을 다시 실행하세요.', discord: 'init --discord를 다시 실행하세요.' },
  earlierAside: '그 전에 남겨 둔 백업은 config.json.bak.old에 있습니다.',
  written: (names: readonly string[]): string => `설정 파일을 썼습니다: ${names.join(', ')}`,
  backedUp: '이전 설정은 config.json.bak으로 남겼습니다.',
  /** What a run that starts over says of what the old configuration held and the new one does not hold. */
  dropped: (places: readonly string[]): string =>
    `새 설정에 없는 이전 설정의 항목은 config.json.bak에 남아 있습니다: ${places.join(', ')}`,
  nextDoctor: '다음 단계: doctor 명령으로 이 머신을 점검하세요.',
  nextDeploy: '그다음: deploy 명령으로 릴리스를 만드세요.',
  nextService: '마지막으로: service install 명령으로 서비스를 등록하고 시작하세요.',
  nextDev: '릴리스 없이 작업 사본의 코드로 시험해 보려면 service install --dev를 실행하세요.',
  nextStart: '그다음: service start 명령으로 서비스를 시작하세요.',

  notSetUp: '이 머신은 아직 설정되어 있지 않아 뺄 채팅 서비스가 없습니다.',
  notConfigured: (service: ChatServiceName): string =>
    `이 머신에는 ${service === 'slack' ? 'Slack이' : 'Discord가'} 설정되어 있지 않습니다.`,
  onlyService: (service: ChatServiceName): string =>
    `이 머신의 채팅 서비스는 ${NAMED[service]} 하나뿐이어서 뺄 수 없습니다.`,
  givenUp: (service: ChatServiceName): string =>
    `${NAMED[service]}에 아직 보내지 못한 메시지는 데몬이 다음에 시작할 때 어디에도 보내지 않고 버립니다.`,
  threadsKept: {
    slack:
      'Slack의 작업 스레드 기록은 각 스레드를 마지막으로 쓴 날부터 90일 동안 남고, 같은 앱으로 Slack을 다시 추가하면 그 스레드에서 이어갈 수 있습니다.',
    discord:
      'Discord의 작업 스레드 기록은 각 스레드를 마지막으로 쓴 날부터 90일 동안 남고, 같은 채널로 Discord를 다시 추가하면 그 스레드에서 이어갈 수 있습니다.',
  },
  removed: (service: ChatServiceName): string => `config.json에서 ${NAMED[service]} 항목을 뺐습니다.`,
  secretsLeft: (file: string): string =>
    `${file}는 그대로 두었습니다. 더 쓰지 않는다면 rm ~/.config/slack-agent-bridge/${file} 명령으로 지우세요.`,
} as const;

/** The four lines a run that set a machine up ends with. */
const NEXT_STEPS: readonly string[] = [LINES.nextDoctor, LINES.nextDeploy, LINES.nextService, LINES.nextDev];

// ----------------------------------------------------------------------------- the machine of a test

/**
 * What a machine holds beside its name and the sections of its chat services, as an owner keeps
 * it after a while: two projects with settings of their own, an effort, limits, laid out by hand.
 */
const REST = `    "defaults": { "agent": "claude", "project": "notes" },
    "projects": {
        "notes": { "path": "~/notes" },
        "site": {
            "path": "~/site",
            "instructions": false,
            "allowWrite": ["~/.npm"],
            "network": { "allowedDomains": ["registry.npmjs.org"] }
        }
    },
    "agents": { "claude": { "model": "test-model-v1", "region": "us-east-1", "effort": "high" } },
    "limits": { "maxRunningTurns": 2, "dailyTokenCap": 5000000 },
    "notify": { "mentionAfterSec": 30 }`;

const OLD_SLACK = { teamId: OLD_TEAM, ownerUserId: OLD_SLACK_OWNER, logChannelId: LOG_CHANNEL };
const OLD_DISCORD = {
  guildId: OLD_GUILD,
  channelId: OLD_CHANNEL,
  ownerUserId: OLD_OWNER,
  applicationId: OLD_APPLICATION,
};
const OLD: Readonly<Record<ChatServiceName, Readonly<Record<string, string>>>> = {
  slack: OLD_SLACK,
  discord: OLD_DISCORD,
};
const NEW_SLACK = { teamId: TEAM, ownerUserId: SLACK_OWNER };
const NEW_DISCORD = { guildId: GUILD, channelId: CHANNEL, ownerUserId: OWNER, applicationId: APPLICATION };

/** The text of `config.json` of a machine of that name with these sections, in their order. */
function configOf(sections: Readonly<Record<string, unknown>>, machine = 'studio'): string {
  const lines = Object.entries(sections).map(
    ([name, section]) => `    "${name}": ${JSON.stringify(section)},`,
  );
  return `{\n    "machine": { "name": ${JSON.stringify(machine)} },\n${lines.join('\n')}\n${REST}\n}\n`;
}

const OF_SLACK = configOf({ slack: OLD_SLACK });
const OF_DISCORD = configOf({ discord: OLD_DISCORD });
const OF_BOTH = configOf({ slack: OLD_SLACK, discord: OLD_DISCORD });
/** The configuration of a machine of one chat service alone. */
const OF: Readonly<Record<ChatServiceName, string>> = { slack: OF_SLACK, discord: OF_DISCORD };

/** The keys of the part every one of these machines holds, with what stands under each. */
const REST_JSON = JSON.parse(`{${REST}}`) as Record<string, unknown>;

/** `config.json` as `init` leaves it for a machine that it kept, with these sections. */
function kept(sections: Readonly<Record<string, unknown>>): string {
  return `${JSON.stringify({ machine: { name: 'studio' }, ...sections, ...REST_JSON }, null, 2)}\n`;
}

/**
 * `config.json` as a conversation of these tests writes it for a machine it set up from its
 * first question: the name the host name gives, the project the conversation offers, and the
 * section of its chat service.
 */
function fresh(service: ChatServiceName): string {
  return `${JSON.stringify(
    {
      machine: { name: 'other' },
      [service]: service === 'slack' ? NEW_SLACK : NEW_DISCORD,
      defaults: { agent: 'claude', project: 'agent-scratch' },
      projects: { 'agent-scratch': { path: '~/agent-scratch' } },
      agents: { claude: { model: 'a-model', region: 'us-east-1' } },
    },
    null,
    2,
  )}\n`;
}

/** What `config.json.bak` holds where an earlier run of `init` left a backup. */
const EARLIER = 'what an earlier run kept\n';

const SLACK_ENV = `SLACK_BOT_TOKEN=${OLD_BOT}\nSLACK_APP_TOKEN=${OLD_APP}\n# kept by hand\n`;
const DISCORD_ENV = `# the bot of this machine\nDISCORD_BOT_TOKEN=${OLD_TOKEN}\n`;
const AGENT_ENV = `AWS_BEARER_TOKEN_BEDROCK=${KEY}\nAWS_REGION=us-east-1\n`;

type Files = {
  dir: string;
  slack: string;
  discord: string;
  agent: string;
  config: string;
  backup: string;
  aside: string;
};

function filesOf(home: string): Files {
  const dir = join(home, '.config', 'slack-agent-bridge');
  return {
    dir,
    slack: join(dir, 'slack.env'),
    discord: join(dir, 'discord.env'),
    agent: join(dir, 'agent.env'),
    config: join(dir, 'config.json'),
    backup: join(dir, 'config.json.bak'),
    aside: join(dir, 'config.json.bak.old'),
  };
}

/** Puts a file in its place with its mode, whatever the mask of the process is. */
function place(file: string, text: string, mode = 0o600): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, text, { mode });
  chmodSync(file, mode);
}

/**
 * Put back the functions of `node:fs` that a test replaced. `init` imports them by name, so a
 * replacement and its removal reach it only once the names are bound again.
 */
function restoreFs(): void {
  mock.restoreAll();
  syncBuiltinESMExports();
}

/**
 * Opens what a test closed below a home, so that it can be removed: the configuration directory
 * and the file in it that the account could not open.
 */
function unlock(home: string): void {
  const files = filesOf(home);
  for (const [path, mode] of [
    [files.dir, 0o700],
    [files.config, 0o600],
  ] as const) {
    try {
      if (!lstatSync(path).isSymbolicLink()) chmodSync(path, mode);
    } catch {
      // Nothing stands there, or the directory above it is still closed.
    }
  }
}

const homes: string[] = [];
afterEach(() => {
  restoreFs();
  for (const home of homes.splice(0)) {
    unlock(home);
    rmSync(home, { recursive: true, force: true });
  }
});

/**
 * A home with a machine that is set up: its configuration as its owner keeps it, readable by
 * others as a file written by hand is, the secrets file of each chat service it names, kept by
 * hand as well, `agent.env`, and the directories of its projects. Without a configuration, an
 * empty home.
 */
function machineOf(config: string | undefined, services: readonly ChatServiceName[] = []): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-init-table-')));
  homes.push(home);
  if (config === undefined) return home;
  const files = filesOf(home);
  place(files.config, config, 0o644);
  place(files.agent, AGENT_ENV);
  if (services.includes('slack')) place(files.slack, SLACK_ENV, 0o400);
  if (services.includes('discord')) place(files.discord, DISCORD_ENV, 0o400);
  mkdirSync(join(home, 'notes'), { mode: 0o700 });
  mkdirSync(join(home, 'site'), { mode: 0o700 });
  return home;
}

/** A machine of one chat service alone. */
const machineOfOne = (service: ChatServiceName): string => machineOf(OF[service], [service]);
const machineOfBoth = (config: string = OF_BOTH): string => machineOf(config, CHAT_SERVICES);

/**
 * Every file and directory below a home, with its mode and what it holds. What the account
 * cannot look into or open is named as closed, and what is no regular file by its kind: nothing
 * is waited for.
 */
function snapshot(home: string): Record<string, string> {
  const found: Record<string, string> = {};
  const walk = (dir: string): void => {
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      found[`${dir.slice(home.length)}/`] = 'closed';
      return;
    }
    for (const name of names) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      const mode = (stat.mode & 0o7777).toString(8);
      const key = path.slice(home.length);
      if (stat.isSymbolicLink()) {
        found[key] = `link to ${readlinkSync(path)}`;
      } else if (stat.isDirectory()) {
        found[key] = `directory ${mode}`;
        walk(path);
      } else if (stat.isFile()) {
        let held = 'closed';
        try {
          held = readFileSync(path, 'utf8');
        } catch {
          // A file the account cannot open: its mode says so.
        }
        found[key] = `file ${mode} ${held}`;
      } else {
        found[key] = `no regular file ${mode}`;
      }
    }
  };
  walk(home);
  return found;
}

function modeOf(path: string): string {
  return (statSync(path).mode & 0o777).toString(8);
}

type Asked = { question: string; secret: boolean; fallback: string | undefined };

type Timer = { ms: number; fire(): void; cancelled: boolean; fired: boolean };

/** A person at the terminal, and the timers of the conversation they sit at. */
type Person = {
  prompter: Prompter;
  after: InitDeps['after'];
  /** Every line shown, in order: what was said, and every question with its default. */
  shown: string[];
  /** Only what was said: the lines that are no question. */
  said: string[];
  asked: Asked[];
  timers: Timer[];
  /** How many scripted lines were not asked for. */
  unasked(): number;
};

/**
 * A person who types `answers`, question by question, each once they have read the question:
 * what counts how long something has been on the screen has run out by then.
 */
function person(answers: readonly string[]): Person {
  const queue = [...answers];
  const shown: string[] = [];
  const said: string[] = [];
  const asked: Asked[] = [];
  const timers: Timer[] = [];
  const read = (): void => {
    // A timer that fires may set the next one, which is read through as well.
    for (let next = 0; next < timers.length; next += 1) {
      const timer = timers[next];
      if (timer === undefined || timer.ms > CONFIRMATION_READ_MS || timer.fired || timer.cancelled) continue;
      timer.fire();
    }
  };
  return {
    shown,
    said,
    asked,
    timers,
    unasked: () => queue.length,
    prompter: {
      say(line) {
        shown.push(line);
        said.push(line);
      },
      async ask(question, settings = {}) {
        asked.push({ question, secret: settings.secret === true, fallback: settings.default });
        shown.push(settings.default === undefined ? question : `${question} [${settings.default}]`);
        read();
        const typed = queue.shift();
        if (typed === undefined) throw new Error('the input ended');
        const answer = typed.trim();
        return answer === '' && settings.default !== undefined ? settings.default : answer;
      },
    },
    after(ms, fn) {
      const timer: Timer = {
        ms,
        fire: () => {
          timer.fired = true;
          fn();
        },
        cancelled: false,
        fired: false,
      };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
  };
}

const namedBot: BotAnswer = { ok: true, botUserId: BOT_USER };
const asItHasToBe: ApplicationAnswer = {
  ok: true,
  applicationId: APPLICATION,
  messageContent: true,
  interactionsEndpoint: false,
  publicBot: false,
  requiresCodeGrant: false,
  ownedByTeam: false,
  ownerUserId: OWNER,
};
const inOneServer: GuildsAnswer = { ok: true, guilds: [{ id: GUILD, name: 'machines' }] };
const theOwner: Paired = {
  userId: OWNER,
  channelId: CHANNEL,
  messageId: MESSAGE,
  name: 'Owner',
  username: 'owner',
};

/** One conversation of a chat service on a machine, still to be held. */
type Run = Person & {
  service: ChatServiceName;
  /** The command of that conversation, as a person runs it. */
  command: string;
  home: string;
  files: Files;
  /** What was asked of the chat service and done there, in order: each call by its name. */
  calls: string[];
  /**
   * Holds the conversation. `meanwhile` happens while the pairing waits: the first step has
   * looked at the machine by then, and nothing has been written.
   */
  start(meanwhile?: () => void): Promise<InitResult>;
};

/**
 * What a person types to set a machine up from the first question to the last. `held` says
 * which files of an earlier setup are there: Enter keeps the tokens of `slack.env` and the
 * credential of `agent.env`, and where there is no such file the person types what it would
 * hold. Enter takes the name, the region, the directory and the alias that are offered.
 */
function typed(service: ChatServiceName, held: { tokens: boolean; credential: boolean }): string[] {
  const rest = [held.credential ? '' : KEY, '', 'a-model', '', ''];
  // Slack is asked first and the name after it; the conversation for Discord begins with the name.
  if (service === 'discord') return ['', TOKEN, NUMBER, ...rest];
  return [...(held.tokens ? [''] : [BOT, APP]), '', ...rest];
}

/**
 * What a person types where a run keeps the machine and asks about its own chat service alone:
 * Enter keeps the tokens of `slack.env` where that file is there.
 */
function typedForTheService(service: ChatServiceName, held: { tokens: boolean }): string[] {
  if (service === 'discord') return [TOKEN, NUMBER];
  return held.tokens ? [''] : [BOT, APP];
}

/**
 * The conversation of a chat service on a home, with a person who answers every question it
 * asks there and stand-ins for the chat service: Slack confirms both tokens for the workspace
 * `TEAM`, Discord confirms the token and names the one server `GUILD`, the pairing listens at
 * once and the owner sends the code as soon as it is shown, and the proof passes.
 *
 * @param keeps Whether the run is one that keeps the machine and asks about its chat service
 *   alone: the person then types the answers to those questions and no others.
 */
function conversation(service: ChatServiceName, home: string, force: boolean, keeps = false): Run {
  const files = filesOf(home);
  const held = { tokens: existsSync(files.slack), credential: existsSync(files.agent) };
  const at = person(keeps ? typedForTheService(service, held) : typed(service, held));
  const calls: string[] = [];
  const command = `${service === 'slack' ? 'init' : 'init --discord'}${force ? ' --force' : ''}`;
  const common = { ...at, service, command, home, files, calls };
  if (service === 'slack') {
    const deps: InitDeps = {
      home,
      prompter: at.prompter,
      hostname: 'Other.local',
      manifest: { oauth_config: { scopes: { bot: [...SCOPES] } } },
      force,
      slack: {
        async askBotToken() {
          calls.push('askBotToken');
          return { ok: true, teamId: TEAM, botUserId: 'U0000000002', scopes: [...SCOPES] };
        },
        async askAppToken() {
          calls.push('askAppToken');
          return { ok: true };
        },
      },
      pairingCode: () => SLACK_CODE,
      pair: async () => assert.fail('the pairing of this test is set when the conversation is held'),
      after: at.after,
    };
    return {
      ...common,
      start(meanwhile = () => {}) {
        deps.pair = async (_tokens, _expected, _signal, listening) => {
          calls.push('pair');
          listening();
          meanwhile();
          return { userId: SLACK_OWNER };
        };
        return runInit(deps);
      },
    };
  }
  let drawn = 0;
  const deps: DiscordInitDeps = {
    home,
    prompter: at.prompter,
    hostname: 'Other.local',
    force,
    discord: {
      async askBot() {
        calls.push('askBot');
        return namedBot;
      },
      async askApplication() {
        calls.push('askApplication');
        return asItHasToBe;
      },
      async askGuilds() {
        calls.push('askGuilds');
        return inOneServer;
      },
    },
    pairingCode: () => {
      drawn += 1;
      return drawn === 1 ? CODE : NEXT_CODE;
    },
    pair: async () => assert.fail('the pairing of this test is set when the conversation is held'),
    prove: async () => {
      calls.push('prove');
      return { ok: true };
    },
    after: at.after,
  };
  return {
    ...common,
    start(meanwhile = () => {}) {
      deps.pair = async (_token, _expected, _signal, listening) => {
        calls.push('pair');
        listening();
        meanwhile();
        return theOwner;
      };
      return runDiscordInit(deps);
    },
  };
}

/** Every conversation there is: each chat service, with `force` and without. */
const CONVERSATIONS: readonly (readonly [ChatServiceName, boolean])[] = CHAT_SERVICES.flatMap((service) => [
  [service, false] as const,
  [service, true] as const,
]);

/** No line holds a token, a key or an id, and each is one line of Korean. */
function assertNothingSecret(lines: readonly string[]): void {
  for (const line of lines) {
    for (const secret of SECRETS) {
      assert.equal(line.includes(secret.slice(0, 6)), false, `a part of a secret is shown: ${line}`);
    }
    for (const id of IDS) assert.equal(line.includes(id), false, `an id is shown: ${line}`);
    assert.equal(/[\r\n]/.test(line), false, 'a line holds a line break');
    assert.match(line, /[가-힣]/, `not Korean: ${line}`);
  }
}

// ----------------------------------------------------------------------------- a config.json that cannot be read

/**
 * What can stand where `config.json` goes and cannot be read as a configuration, whatever
 * sections it names: `put` puts it there, on a machine that had a configuration of both.
 * `says` is how the lines of a run name it: as a file that cannot be read as a configuration,
 * as one the account cannot open, or as a directory that cannot be looked into.
 */
type Unreadable = {
  what: string;
  put(files: Files): void;
  says: 'unreadable' | 'unopened' | 'unseen';
};

/** Takes the comma behind the first project out of a configuration: what is left is no JSON. */
const withoutAComma = (text: string): string =>
  text.replace('{ "path": "~/notes" },', '{ "path": "~/notes" }');

const text = (content: string) => (files: Files) => place(files.config, content, 0o644);

const instead = (put: (files: Files) => void) => (files: Files) => {
  rmSync(files.config);
  put(files);
};

const UNREADABLE: readonly Unreadable[] = [
  {
    what: 'a configuration of Slack with a key the bridge does not know',
    put: text(configOf({ slack: OLD_SLACK, colour: 'blue' })),
    says: 'unreadable',
  },
  {
    what: 'a configuration of Discord with a slip in the path of a project',
    put: text(OF_DISCORD.replace('"path": "~/site"', '"path": "site"')),
    says: 'unreadable',
  },
  {
    what: 'a configuration of both with a section that breaks a rule',
    put: text(configOf({ slack: OLD_SLACK, discord: { ...OLD_DISCORD, channelId: 'general' } })),
    says: 'unreadable',
  },
  {
    what: 'a configuration with the section of neither chat service',
    put: text(configOf({})),
    says: 'unreadable',
  },
  {
    what: 'a configuration whose default project is not registered',
    put: text(OF_SLACK.replace('"project": "notes"', '"project": "gone"')),
    says: 'unreadable',
  },
  {
    what: 'a configuration of Slack that lost a comma',
    put: text(withoutAComma(OF_SLACK)),
    says: 'unreadable',
  },
  {
    what: 'a configuration of Discord that lost a comma',
    put: text(withoutAComma(OF_DISCORD)),
    says: 'unreadable',
  },
  {
    what: 'a configuration of both that lost a comma',
    put: text(withoutAComma(OF_BOTH)),
    says: 'unreadable',
  },
  { what: 'half a configuration of both', put: text(OF_BOTH.slice(0, -30)), says: 'unreadable' },
  { what: 'a file that holds nothing', put: text(''), says: 'unreadable' },
  { what: 'a list around a configuration', put: text(`[${OF_SLACK}]`), says: 'unreadable' },
  { what: 'a directory', put: instead((files) => mkdirSync(files.config)), says: 'unreadable' },
  {
    what: 'a link to a directory',
    put: instead((files) => symlinkSync(files.dir, files.config)),
    says: 'unreadable',
  },
  {
    what: 'a link to a device',
    put: instead((files) => symlinkSync('/dev/null', files.config)),
    says: 'unreadable',
  },
  {
    what: 'a link that leads to itself',
    put: instead((files) => symlinkSync(files.config, files.config)),
    says: 'unreadable',
  },
  {
    what: 'a link that leads nowhere',
    put: instead((files) => symlinkSync(join(files.dir, 'nowhere.json'), files.config)),
    says: 'unreadable',
  },
  {
    what: 'a named pipe',
    put: instead((files) => {
      execFileSync('mkfifo', [files.config], { env: { PATH: '/usr/bin:/bin' } });
    }),
    says: 'unreadable',
  },
  {
    what: 'a configuration of Slack the account cannot open',
    put: (files) => {
      place(files.config, OF_SLACK, 0o644);
      chmodSync(files.config, 0o000);
    },
    says: 'unopened',
  },
  {
    what: 'a configuration of both the account cannot open',
    put: (files) => chmodSync(files.config, 0o000),
    says: 'unopened',
  },
  {
    what: 'a configuration directory the account cannot look into',
    put: (files) => chmodSync(files.dir, 0o000),
    says: 'unseen',
  },
];

/** The rows the superuser cannot be shown: no file and no directory is closed to it. */
const closedTo = (row: Unreadable): boolean => row.says !== 'unreadable';

/** What a conversation says of such a file, in order. */
function conversationSays(row: Unreadable, service: ChatServiceName): string[] {
  if (row.says === 'unseen') return [LINES.noAccess('EACCES'), LINES.nothingWritten];
  const first = row.says === 'unopened' ? LINES.cannotOpen('EACCES') : LINES.unreadable;
  return [first, LINES.fromTheBeginning[service]];
}

/** What the removal says of such a file, in order. */
function removalSays(row: Unreadable): string[] {
  if (row.says === 'unseen') return [LINES.noAccess('EACCES')];
  const first = row.says === 'unopened' ? LINES.cannotOpen('EACCES') : LINES.unreadable;
  return [first, LINES.fromTheBeginning.removal];
}

describe('a config.json that is there and cannot be read as a configuration is never replaced', () => {
  it('the files of these tests are files the daemon does not start with, and configFound says of each that it cannot be read', (t) => {
    for (const row of UNREADABLE) {
      if (closedTo(row) && OPENS_EVERYTHING) {
        t.diagnostic(`not checked as the superuser: ${row.what}`);
        continue;
      }
      const home = machineOfBoth();
      const files = filesOf(home);
      row.put(files);
      const found = configFound(files.config, { home });
      unlock(home);
      assert.equal(found.is, 'unreadable', row.what);
      assert.ok(found.is === 'unreadable');
      assert.equal(found.why.is === 'unopened' || found.why.is === 'unseen', closedTo(row), row.what);
    }
  });

  for (const [service, force] of CONVERSATIONS) {
    const command = `${service === 'slack' ? 'init' : 'init --discord'}${force ? ' --force' : ''}`;

    it(
      `${command}: says that the file cannot be read and how a machine is set up from the beginning all the same, asks nothing of the person and nothing of its chat service, changes nothing, not even the mode of the configuration directory, and ends as failed`,
      LIMIT,
      async (t) => {
        for (const row of UNREADABLE) {
          if (closedTo(row) && OPENS_EVERYTHING) {
            t.diagnostic(`not checked as the superuser: ${row.what}`);
            continue;
          }
          const home = machineOfBoth();
          const files = filesOf(home);
          place(files.backup, EARLIER);
          // A directory others can enter, as a hand left it: a run that goes on closes it.
          chmodSync(files.dir, 0o755);
          row.put(files);
          const before = snapshot(home);
          const run = conversation(service, home, force);

          const result = await run.start();

          const after = snapshot(home);
          assert.deepEqual(result, { outcome: 'failed' }, row.what);
          assert.deepEqual(run.shown, conversationSays(row, service), row.what);
          assert.deepEqual([run.asked, run.calls, run.timers], [[], [], []], row.what);
          assert.deepEqual(after, before, row.what);
          if (row.says !== 'unseen') {
            assert.equal(before['/.config/slack-agent-bridge'], 'directory 755', row.what);
          }
          assertNothingSecret(run.shown);
        }
      },
    );
  }

  for (const service of CHAT_SERVICES) {
    it(
      `the removal of ${NAMED[service]}: refuses in the same words, names both commands that set a machine up, and changes nothing`,
      LIMIT,
      (t) => {
        for (const row of UNREADABLE) {
          if (closedTo(row) && OPENS_EVERYTHING) {
            t.diagnostic(`not checked as the superuser: ${row.what}`);
            continue;
          }
          const home = machineOfBoth();
          const files = filesOf(home);
          chmodSync(files.dir, 0o755);
          row.put(files);
          const before = snapshot(home);

          const result = removeChatService(home, service);

          const after = snapshot(home);
          assert.deepEqual(result, { outcome: 'refused', lines: removalSays(row) }, row.what);
          assert.deepEqual(after, before, row.what);
          assertNothingSecret(result.lines);
        }
      },
    );
  }

  it('the first line names doctor for what is wrong and says to run the command again, and of a file the account cannot open it names the code of the system, the owner and the permissions in the place of doctor; the second names the daemon to stop, the file to move away and the command that sets a machine up', () => {
    assert.match(LINES.unreadable, /^config\.json을 설정으로 읽을 수 없어 아무것도 바꾸지 않았습니다\. /);
    assert.match(LINES.unreadable, /doctor 명령으로 원인을 확인해 고친 뒤 다시 실행해 주세요\.$/);
    const closed = LINES.cannotOpen('EACCES');
    assert.match(closed, /^config\.json 파일을 열 수 없어 아무것도 바꾸지 않았습니다 \(EACCES\)\. /);
    assert.match(closed, /파일의 소유자와 권한을 고친 뒤 다시 실행해 주세요\.$/);
    assert.doesNotMatch(closed, /doctor/);
    // Neither names a form of init: none starts such a machine over.
    for (const line of [LINES.unreadable, closed]) assert.doesNotMatch(line, /init|--force|--remove/);
    for (const line of Object.values(LINES.fromTheBeginning)) {
      assert.match(
        line,
        /^설정을 버리고 처음부터 다시 하려면, 데몬을 멈추고 config\.json을 config\.json\.broken으로 옮긴 뒤 /,
      );
      assert.doesNotMatch(line, /--force|--remove/);
    }
    assert.match(LINES.fromTheBeginning.slack, /옮긴 뒤 init을 실행해 주세요\.$/);
    assert.match(LINES.fromTheBeginning.discord, /옮긴 뒤 init --discord를 실행해 주세요\.$/);
    assert.match(LINES.fromTheBeginning.removal, /옮긴 뒤 init 또는 init --discord를 실행해 주세요\.$/);
  });

  it(
    'what the second line says is so: with config.json moved away under another name, the command it names sets the machine up from its first question, and the file that was moved is as it was',
    LIMIT,
    async () => {
      for (const service of CHAT_SERVICES) {
        const broken = configOf({ slack: OLD_SLACK, discord: OLD_DISCORD, colour: 'blue' });
        const home = machineOfBoth(broken);
        const files = filesOf(home);
        assert.deepEqual((await conversation(service, home, false).start()).outcome, 'failed');
        const aside = join(files.dir, 'config.json.broken');
        fs.renameSync(files.config, aside);

        const run = conversation(service, home, false);
        const result = await run.start();

        assert.equal(result.outcome, 'configured', service);
        assert.equal(run.unasked(), 0, service);
        assert.equal(readFileSync(files.config, 'utf8'), fresh(service), service);
        assert.equal(readFileSync(aside, 'utf8'), broken, service);
        assert.equal(existsSync(files.backup), false, 'nothing was replaced, so nothing was backed up');
      }
    },
  );

  describe('when a run comes to write: a file that became unreadable, or appeared, while the person answered is not written over', () => {
    /** What a conversation that sets a machine up found at its first step: nothing, or with force its own chat service alone. */
    const FOUND: readonly (readonly [
      what: string,
      force: boolean,
      home: (service: ChatServiceName) => string,
    ])[] = [
      ['no configuration, without force', false, () => machineOf(undefined)],
      ['no configuration, with force', true, () => machineOf(undefined)],
      ['a configuration of its own chat service alone, with force', true, machineOfOne],
    ];
    const APPEARED: readonly (readonly [what: string, content: string])[] = [
      ['a file with a key the bridge does not know', configOf({ slack: OLD_SLACK, colour: 'blue' })],
      ['a file of the other kind that lost a comma', withoutAComma(OF_DISCORD)],
      ['a file of both that breaks a rule', configOf({ slack: {}, discord: OLD_DISCORD })],
      ['a file that holds nothing', ''],
    ];

    for (const [found, force, homeOf] of FOUND) {
      it(
        `a conversation that found ${found}: says the two lines once, at its end, and writes no file`,
        LIMIT,
        async () => {
          for (const service of CHAT_SERVICES) {
            for (const [what, content] of APPEARED) {
              const run = conversation(service, homeOf(service), force);
              let before: Record<string, string> = {};

              const result = await run.start(() => {
                place(run.files.config, content, 0o644);
                before = snapshot(run.home);
              });

              const label = `${run.command}: ${what}`;
              assert.deepEqual(result, { outcome: 'failed' }, label);
              assert.equal(run.unasked(), 0, `${label}: the whole conversation was held`);
              assert.deepEqual(
                run.said.slice(-2),
                [LINES.unreadable, LINES.fromTheBeginning[service]],
                label,
              );
              assert.equal(run.said.filter((line) => line === LINES.unreadable).length, 1, label);
              // But for the directory of the project, which the conversation makes when it is
              // named, the machine is as it was when the file came to stand there.
              const { '/agent-scratch': made, ...after } = snapshot(run.home);
              assert.equal(made, 'directory 700', label);
              assert.deepEqual(after, before, label);
            }
          }
        },
      );
    }

    it(
      'with force, a configuration of this chat service alone that came to stand there while the person answered is started over as the first step would have started it over, and one that is gone by then leaves nothing to back up',
      LIMIT,
      async () => {
        for (const service of CHAT_SERVICES) {
          // Nothing at the first step, and a machine of this chat service when the run comes to write.
          const appeared = conversation(service, machineOf(undefined), true);
          assert.equal(
            (await appeared.start(() => place(appeared.files.config, OF[service], 0o644))).outcome,
            'configured',
            service,
          );
          assert.equal(readFileSync(appeared.files.backup, 'utf8'), OF[service], service);
          assert.equal(readFileSync(appeared.files.config, 'utf8'), fresh(service), service);
          assert.equal(appeared.said.includes(LINES.backedUp), true, service);
          assert.equal(
            appeared.said.some((line) => line.startsWith('새 설정에 없는 이전 설정의 항목은 ')),
            true,
            service,
          );

          // A machine of this chat service at the first step, and nothing when the run comes to write.
          const gone = conversation(service, machineOfOne(service), true);
          assert.equal((await gone.start(() => rmSync(gone.files.config))).outcome, 'configured', service);
          assert.equal(readFileSync(gone.files.config, 'utf8'), fresh(service), service);
          assert.equal(existsSync(gone.files.backup), false, service);
          assert.equal(
            gone.said.some((line) => line.includes('config.json.bak')),
            false,
            service,
          );
        }
      },
    );

    it('a file the account cannot open by the time the run comes to write is not written over either', {
      ...LIMIT,
      skip: OPENS_EVERYTHING ? 'this account opens every file' : false,
    }, async () => {
      for (const service of CHAT_SERVICES) {
        const run = conversation(service, machineOfOne(service), true);

        const result = await run.start(() => chmodSync(run.files.config, 0o000));

        assert.deepEqual(result, { outcome: 'failed' }, service);
        assert.deepEqual(
          run.said.slice(-2),
          [LINES.cannotOpen('EACCES'), LINES.fromTheBeginning[service]],
          service,
        );
        assert.equal(modeOf(run.files.config), '0', service);
        chmodSync(run.files.config, 0o644);
        assert.equal(readFileSync(run.files.config, 'utf8'), OF[service], service);
        assert.equal(existsSync(run.files.backup), false, service);
      }
    });

    it(
      'a run that keeps the machine says that the configuration has changed, as it says of every change, and writes no file',
      LIMIT,
      async () => {
        const rows: readonly (readonly [force: boolean, home: (service: ChatServiceName) => string])[] = [
          [false, (service) => machineOfOne(OTHER[service])],
          [true, () => machineOfBoth()],
        ];
        for (const service of CHAT_SERVICES) {
          for (const [force, homeOf] of rows) {
            const run = conversation(service, homeOf(service), force, true);
            let before: Record<string, string> = {};

            const result = await run.start(() => {
              place(run.files.config, withoutAComma(OF_BOTH), 0o644);
              before = snapshot(run.home);
            });

            assert.deepEqual(result, { outcome: 'failed' }, run.command);
            assert.deepEqual(run.said.slice(-2), [LINES.changed, LINES.nothingWritten], run.command);
            assert.deepEqual(snapshot(run.home), before, run.command);
          }
        }
      },
    );
  });
});

// ----------------------------------------------------------------------------- the table

describe('the table of init: what each form does by what config.json holds', () => {
  /** Every kind of machine whose `config.json` is not there or can be read, by what it holds. */
  const HOLDS: readonly (readonly [what: string, home: (service: ChatServiceName) => string])[] = [
    ['is not there', () => machineOf(undefined)],
    ['holds this chat service alone', machineOfOne],
    ['holds the other chat service alone', (service) => machineOfOne(OTHER[service])],
    ['holds both', () => machineOfBoth()],
  ];

  /** What the first thing is that a run shows, by the cell of the table it stands in. */
  type Cell =
    /** The run sets the machine up or starts it over: every question is asked, the first of them first. */
    | { does: 'sets up'; backup: boolean }
    /** The run keeps the machine and works on its own section: it says so first. */
    | { does: 'keeps'; first: (service: ChatServiceName) => string }
    /** The run changes nothing, and says these lines. */
    | {
        does: 'nothing';
        says: (service: ChatServiceName) => readonly string[];
        outcome: InitResult['outcome'];
      };

  const setUp: Cell = {
    does: 'nothing',
    says: (s) => [LINES.configured, LINES.useForce[s]],
    outcome: 'already_configured',
  };
  const ofBoth: Cell = {
    does: 'nothing',
    says: (s) => [LINES.configured, LINES.bothForms[s]],
    outcome: 'already_configured',
  };
  const refused: Cell = { does: 'nothing', says: (s) => LINES.otherStays[s], outcome: 'failed' };

  /** The table, row by row: without `force`, and with it. */
  const TABLE: readonly (readonly [without: Cell, withForce: Cell])[] = [
    [
      { does: 'sets up', backup: false },
      { does: 'sets up', backup: false },
    ],
    [setUp, { does: 'sets up', backup: true }],
    [{ does: 'keeps', first: (s) => LINES.adding[s] }, refused],
    [ofBoth, { does: 'keeps', first: (s) => LINES.startingOne[s] }],
  ];

  /** The first question of a conversation that sets a machine up, by its chat service and what `slack.env` holds. */
  const firstQuestion = (service: ChatServiceName, tokens: boolean): RegExp => {
    if (service === 'discord') return /^이 머신의 이름: /;
    return tokens ? /^slack\.env에 있는 Slack 토큰을 그대로 쓸까요\? / : /^봇 토큰 /;
  };

  for (const [row, [what, homeOf]] of HOLDS.entries()) {
    for (const [service, force] of CONVERSATIONS) {
      const command = `${service === 'slack' ? 'init' : 'init --discord'}${force ? ' --force' : ''}`;
      const cell = TABLE[row]?.[force ? 1 : 0];
      assert.ok(cell !== undefined);

      it(`${command} where config.json ${what}`, LIMIT, async () => {
        const run = conversation(service, homeOf(service), force, cell.does === 'keeps');
        const before = snapshot(run.home);
        const was = existsSync(run.files.config) ? readFileSync(run.files.config, 'utf8') : undefined;

        const result = await run.start();

        if (cell.does === 'nothing') {
          assert.deepEqual(result, { outcome: cell.outcome });
          assert.deepEqual(run.shown, cell.says(service));
          assert.deepEqual([run.asked, run.calls, run.timers], [[], [], []]);
          assert.deepEqual(snapshot(run.home), before);
          assertNothingSecret(run.shown);
          return;
        }
        assert.equal(result.outcome, 'configured', run.shown.join('\n'));
        assert.equal(run.unasked(), 0, 'every answer of the person was asked for');
        const now = readConfigFile(run.files.config, { home: run.home }, CHAT_SERVICES);
        if (cell.does === 'sets up') {
          // Every question of a machine that is set up is asked, and the machine is the one
          // the answers name, for this chat service alone.
          assert.match(
            run.shown[0] ?? '',
            firstQuestion(service, before['/.config/slack-agent-bridge/slack.env'] !== undefined),
          );
          assert.equal(readFileSync(run.files.config, 'utf8'), fresh(service));
          assert.deepEqual(Object.keys(now).includes(OTHER[service]), false);
          assert.equal(existsSync(run.files.backup), cell.backup);
          if (cell.backup) assert.equal(readFileSync(run.files.backup, 'utf8'), was);
          assert.deepEqual(run.said.slice(-4), NEXT_STEPS);
          return;
        }
        // The machine is kept: the first line says what the run does, nothing of the machine
        // is asked, and every key but the section of this chat service is as it was.
        assert.equal(run.shown[0], cell.first(service));
        assert.equal(
          run.asked.some(({ question }) => /머신의 이름|API 키|리전|모델 ID|프로젝트/.test(question)),
          false,
        );
        const section = service === 'slack' ? NEW_SLACK : NEW_DISCORD;
        assert.equal(
          readFileSync(run.files.config, 'utf8'),
          kept(
            service === 'slack'
              ? { slack: section, discord: OLD_DISCORD }
              : { slack: OLD_SLACK, discord: section },
          ),
        );
        assert.equal(readFileSync(run.files.backup, 'utf8'), was);
        assert.deepEqual(run.said.slice(-2), [LINES.nextDoctor, LINES.nextStart]);
      });
    }
  }

  for (const service of CHAT_SERVICES) {
    const other = OTHER[service];
    const rows: readonly (readonly [what: string, home: () => string, says: string | undefined])[] = [
      ['is not there', () => machineOf(undefined), LINES.notSetUp],
      ['holds this chat service alone', () => machineOfOne(service), LINES.onlyService(service)],
      ['holds the other chat service alone', () => machineOfOne(other), LINES.notConfigured(service)],
      ['holds both', () => machineOfBoth(), undefined],
    ];
    for (const [what, homeOf, says] of rows) {
      it(`the removal of ${NAMED[service]} where config.json ${what}`, LIMIT, () => {
        const home = homeOf();
        const files = filesOf(home);
        const before = snapshot(home);

        const result = removeChatService(home, service);

        if (says !== undefined) {
          assert.deepEqual(result, { outcome: 'refused', lines: [says] });
          assert.deepEqual(snapshot(home), before);
          return;
        }
        assert.deepEqual(result, {
          outcome: 'removed',
          lines: [
            LINES.givenUp(service),
            LINES.threadsKept[service],
            LINES.removed(service),
            LINES.backedUp,
            LINES.secretsLeft(`${service}.env`),
            LINES.nextDoctor,
            LINES.nextStart,
          ],
        });
        assert.equal(readFileSync(files.config, 'utf8'), kept({ [other]: OLD[other] }));
        assert.equal(readFileSync(files.backup, 'utf8'), OF_BOTH);
      });
    }
  }

  it(
    'a link that leads nowhere in the place of config.json is not nothing: no form sets a machine up over it, and once what it leads to is back, the machine is the one it was',
    LIMIT,
    async () => {
      for (const [service, force] of CONVERSATIONS) {
        const run = conversation(service, machineOf(undefined), force);
        const kept = join(run.home, 'a volume that was not mounted', 'config.json');
        mkdirSync(run.files.dir, { recursive: true, mode: 0o700 });
        symlinkSync(kept, run.files.config);
        const before = snapshot(run.home);

        const result = await run.start();

        assert.deepEqual(result, { outcome: 'failed' }, run.command);
        assert.deepEqual(run.shown, [LINES.unreadable, LINES.fromTheBeginning[service]], run.command);
        assert.deepEqual([run.asked, run.calls], [[], []], run.command);
        assert.deepEqual(
          removeChatService(run.home, service),
          { outcome: 'refused', lines: [LINES.unreadable, LINES.fromTheBeginning.removal] },
          run.command,
        );
        assert.deepEqual(snapshot(run.home), before, run.command);

        // What the link leads to is back: the configuration behind it is read again.
        place(kept, OF_BOTH, 0o644);
        const found = configFound(run.files.config, { home: run.home });
        assert.ok(found.is === 'configuration', run.command);
        assert.deepEqual(found.services, [...CHAT_SERVICES], run.command);
        assert.equal(lstatSync(run.files.config).isSymbolicLink(), true, run.command);
      }
    },
  );
});

// ----------------------------------------------------------------------------- force and the other chat service

describe('force never replaces the other chat service', () => {
  for (const service of CHAT_SERVICES) {
    const other = OTHER[service];
    const command = service === 'slack' ? 'init --force' : 'init --discord --force';

    it(
      `${command} on a machine of ${NAMED[other]} alone: says that the machine is set up for ${NAMED[other]} and that nothing was changed, names the command without --force that adds, and the way to ${NAMED[service]} in the place of ${NAMED[other]}`,
      LIMIT,
      async () => {
        const layouts: readonly (readonly [string, string])[] = [
          ['as its owner keeps it', OF[other]],
          ['as init writes it', kept({ [other]: OLD[other] })],
          ['behind a byte order mark', `${String.fromCodePoint(0xfeff)}${OF[other]}`],
        ];
        for (const [what, content] of layouts) {
          const run = conversation(service, machineOf(content, [other]), true);
          place(run.files.backup, EARLIER);
          chmodSync(run.files.dir, 0o755);
          const before = snapshot(run.home);

          const result = await run.start();

          assert.deepEqual(result, { outcome: 'failed' }, what);
          assert.deepEqual(run.shown, LINES.otherStays[service], what);
          assert.deepEqual([run.asked, run.calls, run.timers], [[], [], []], what);
          assert.deepEqual(snapshot(run.home), before, what);
        }
        const [first = '', second = ''] = LINES.otherStays[service];
        const adds = service === 'slack' ? 'init' : 'init --discord';
        const removes = other === 'slack' ? 'init --remove' : 'init --discord --remove';
        assert.equal(
          first.includes(`--force 없이 ${adds}${adds === 'init' ? '을' : '를'} 실행해 주세요.`),
          true,
        );
        assert.equal(first.includes('아무것도 바꾸지 않았습니다.'), true);
        assert.equal(second.includes(`${removes}로 `), true);
        assertNothingSecret([first, second]);
      },
    );

    it(
      `what the two lines of ${command} say is so: the command without --force adds ${NAMED[service]}, and the removal the second line names leaves a machine of ${NAMED[service]} alone with the projects and the limits it had`,
      LIMIT,
      async () => {
        const home = machineOfOne(other);
        const files = filesOf(home);

        const added = conversation(service, home, false, true);
        assert.equal((await added.start()).outcome, 'configured');
        assert.equal(removeChatService(home, other).outcome, 'removed');

        const section = service === 'slack' ? NEW_SLACK : NEW_DISCORD;
        assert.equal(readFileSync(files.config, 'utf8'), kept({ [service]: section }));
        const now = readConfigFile(files.config, { home }, CHAT_SERVICES);
        assert.deepEqual(Object.keys(now.projects), ['notes', 'site']);
        assert.equal(now.limits.dailyTokenCap, 5_000_000);
      },
    );

    it(
      `${command}: a configuration of ${NAMED[other]} that came to stand there while the person answered is not replaced, whatever the run found at its start: it says that the configuration has changed and writes no file`,
      LIMIT,
      async () => {
        const found: readonly (() => string)[] = [() => machineOf(undefined), () => machineOfOne(service)];
        for (const homeOf of found) {
          const run = conversation(service, homeOf(), true);
          let before: Record<string, string> = {};

          const result = await run.start(() => {
            place(run.files.config, OF[other], 0o644);
            before = snapshot(run.home);
          });

          assert.deepEqual(result, { outcome: 'failed' });
          assert.equal(run.unasked(), 0, 'the whole conversation was held');
          assert.deepEqual(run.said.slice(-2), [LINES.changed, LINES.nothingWritten]);
          const { '/agent-scratch': made, ...after } = snapshot(run.home);
          assert.equal(made, 'directory 700');
          assert.deepEqual(after, before);
        }
      },
    );

    it(
      `${service === 'slack' ? 'init' : 'init --discord'}: a configuration of ${NAMED[other]} that came to stand there while the person answered the questions of a machine without one is not written over: the run says that the configuration has changed, and run again it adds`,
      LIMIT,
      async () => {
        const run = conversation(service, machineOf(undefined), false);

        const result = await run.start(() => place(run.files.config, OF[other], 0o644));

        assert.deepEqual(result, { outcome: 'failed' });
        assert.deepEqual(run.said.slice(-2), [LINES.changed, LINES.nothingWritten]);
        assert.equal(readFileSync(run.files.config, 'utf8'), OF[other]);

        const again = conversation(service, run.home, false, true);
        assert.equal((await again.start()).outcome, 'configured');
        assert.equal(again.shown[0], LINES.adding[service]);
      },
    );
  }
});

// ----------------------------------------------------------------------------- what a start-over drops

describe('a run that starts over says what the old configuration held and the new one does not hold', () => {
  /** The places of these machines that a machine started over does not hold, in the order of the file. */
  const OF_THE_REST: readonly string[] = [
    'projects.notes',
    'projects.site',
    'agents.claude.effort',
    'limits',
    'notify',
  ];

  it(
    'a machine of the conversation’s own chat service that is started over: one line after the one about the backup names every such place as the file has it, and says that it is in config.json.bak',
    LIMIT,
    async () => {
      const expected: Readonly<Record<ChatServiceName, readonly string[]>> = {
        slack: ['slack.logChannelId', ...OF_THE_REST],
        discord: OF_THE_REST,
      };
      for (const service of CHAT_SERVICES) {
        const run = conversation(service, machineOfOne(service), true);

        const result = await run.start();

        assert.equal(result.outcome, 'configured', service);
        assert.deepEqual(
          run.said.slice(run.said.indexOf(LINES.backedUp)),
          [LINES.backedUp, LINES.dropped(expected[service]), ...NEXT_STEPS],
          service,
        );
        // What the line names is in the backup, under the place it names, and not in the new file.
        const was = JSON.parse(readFileSync(run.files.backup, 'utf8')) as Record<string, unknown>;
        const now = JSON.parse(readFileSync(run.files.config, 'utf8')) as Record<string, unknown>;
        const at = (json: unknown, place: string): unknown =>
          place
            .split('.')
            .reduce<unknown>((value, key) => (value as Record<string, unknown> | undefined)?.[key], json);
        for (const place of expected[service]) {
          assert.notEqual(at(was, place), undefined, `${service}: ${place} is in the backup`);
          assert.equal(at(now, place), undefined, `${service}: ${place} is not in the new configuration`);
        }
        assertNothingSecret(run.said);
      }
    },
  );

  it(
    'names a place and never a value: not the cap the owner lowered, not a host, not a directory, not an id',
    LIMIT,
    async () => {
      const run = conversation('slack', machineOfOne('slack'), true);
      await run.start();
      const line = run.said.find((said) => said.startsWith('새 설정에 없는 이전 설정의 항목은 ')) ?? '';
      assert.notEqual(line, '');
      for (const value of [
        '5000000',
        'registry.npmjs.org',
        '~/notes',
        '~/site',
        '.npm',
        'high',
        '30',
        LOG_CHANNEL,
      ]) {
        assert.equal(line.includes(value), false, value);
      }
      assert.match(
        line,
        /^새 설정에 없는 이전 설정의 항목은 config\.json\.bak에 남아 있습니다: [A-Za-z0-9._, -]+$/,
      );
    },
  );

  it(
    'names the settings of a project the new configuration holds, each by its place, and a project it does not hold as a whole',
    LIMIT,
    async () => {
      const old = `${JSON.stringify(
        {
          machine: { name: 'other' },
          slack: NEW_SLACK,
          defaults: { agent: 'claude', project: 'agent-scratch' },
          projects: {
            'agent-scratch': {
              path: '~/elsewhere',
              network: { allowedDomains: ['registry.npmjs.org'] },
              secretNames: ['.env'],
            },
            website: { path: '~/site', instructions: false },
          },
          agents: {
            claude: { model: 'a-model', region: 'us-east-1' },
            codex: { model: 'another-model', region: 'us-east-1' },
          },
          limits: { dailyTokenCap: 20_000_000 },
        },
        null,
        2,
      )}\n`;
      const run = conversation('slack', machineOf(old, ['slack']), true);

      assert.equal((await run.start()).outcome, 'configured');

      assert.equal(
        run.said[run.said.indexOf(LINES.backedUp) + 1],
        LINES.dropped([
          'projects.agent-scratch.network',
          'projects.agent-scratch.secretNames',
          'projects.website',
          'agents.codex',
          'limits',
        ]),
      );
    },
  );

  it(
    'says no such line where the new configuration holds every place the old one held, and where no configuration was replaced',
    LIMIT,
    async () => {
      for (const service of CHAT_SERVICES) {
        // The old configuration is one the conversation itself wrote, with other values in the same places.
        const old = fresh(service).replace('"other"', '"earlier"').replace('a-model', 'an-older-model');
        const over = conversation(service, machineOf(old, [service]), true);
        assert.equal((await over.start()).outcome, 'configured', service);
        assert.deepEqual(
          over.said.slice(over.said.indexOf(LINES.backedUp)),
          [LINES.backedUp, ...NEXT_STEPS],
          service,
        );

        for (const force of [false, true]) {
          const first = conversation(service, machineOf(undefined), force);
          assert.equal((await first.start()).outcome, 'configured', service);
          assert.equal(
            first.said.some((line) => line.includes('config.json.bak')),
            false,
            service,
          );
        }
      }
    },
  );

  it(
    'a chat service that is started over on a machine of both: the line names what its old section held and the new one does not hold, and nothing of the machine, which stays',
    LIMIT,
    async () => {
      const slack = conversation('slack', machineOfBoth(), true, true);
      assert.equal((await slack.start()).outcome, 'configured');
      assert.deepEqual(slack.said.slice(slack.said.indexOf(LINES.backedUp)), [
        LINES.backedUp,
        LINES.dropped(['slack.logChannelId']),
        LINES.nextDoctor,
        LINES.nextStart,
      ]);

      // The section of Discord holds the same four places before and after: nothing was dropped.
      const discord = conversation('discord', machineOfBoth(), true, true);
      assert.equal((await discord.start()).outcome, 'configured');
      assert.deepEqual(discord.said.slice(discord.said.indexOf(LINES.backedUp)), [
        LINES.backedUp,
        LINES.nextDoctor,
        LINES.nextStart,
      ]);
    },
  );

  it('a run that adds a chat service drops nothing, and says no such line', LIMIT, async () => {
    for (const service of CHAT_SERVICES) {
      const run = conversation(service, machineOfOne(OTHER[service]), false, true);
      assert.equal((await run.start()).outcome, 'configured');
      assert.deepEqual(run.said.slice(run.said.indexOf(LINES.backedUp)), [
        LINES.backedUp,
        LINES.nextDoctor,
        LINES.nextStart,
      ]);
    }
  });

  it(
    'shows a name as a terminal shows it safely: an alias that is shaped like a token is not shown, and a long one is cut',
    LIMIT,
    async () => {
      const shaped = ['xoxb', '1234567890', 'abcdefghij'].join('-');
      const long = `p${'a'.repeat(200)}`;
      const old = fresh('slack').replace(
        '"agent-scratch": {',
        `"${shaped}": { "path": "~/notes" },\n    "${long}": { "path": "~/site" },\n    "agent-scratch": {`,
      );
      const home = machineOf(old, ['slack']);
      assert.deepEqual(Object.keys(readConfigFile(filesOf(home).config, { home }).projects), [
        shaped,
        long,
        'agent-scratch',
      ]);
      const run = conversation('slack', home, true);

      assert.equal((await run.start()).outcome, 'configured');

      const line = run.said[run.said.indexOf(LINES.backedUp) + 1] ?? '';
      assert.equal(line, LINES.dropped(['projects.?', `projects.${long.slice(0, 79)}…`]));
      assert.equal(line.includes(shaped.slice(0, 10)), false);
    },
  );

  /** mulberry32: the same on every machine, so a failing seed can be replayed. */
  function seeded(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let mixed = state;
      mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
      mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
      return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
    };
  }

  /** Every place of a value of JSON: each key from the top, with a dot between the keys. */
  function placesOf(json: unknown, above = ''): string[] {
    if (typeof json !== 'object' || json === null || Array.isArray(json)) return [];
    return Object.entries(json).flatMap(([key, value]) => [
      `${above}${key}`,
      ...placesOf(value, `${above}${key}.`),
    ]);
  }

  /** What a line must never show of these machines: every value is written with this word in it. */
  const MARK = 'marked';

  /**
   * A configuration of one chat service with a choice of everything the configuration can hold:
   * projects with their settings, the effort of an agent, a second agent, limits, the delay of a
   * mention, the log channel of Slack, and its top keys in any order.
   */
  function generated(service: ChatServiceName, next: () => number): Record<string, unknown> {
    const chance = (probability: number): boolean => next() < probability;
    const some = <T>(items: readonly T[]): T[] => items.filter(() => chance(0.5));
    const aliases = ['agent-scratch', 'notes', 'site', 'web_2', 'x9'].filter(() => chance(0.5));
    if (aliases.length === 0) aliases.push('notes');
    const projects = Object.fromEntries(
      aliases.map((alias) => [
        alias,
        {
          path: `~/${MARK}-${alias}`,
          ...(chance(0.4) ? { network: { allowedDomains: [`${MARK}.example.com`] } } : {}),
          ...(chance(0.3) ? { allowWrite: [`~/${MARK}-cache`] } : {}),
          ...(chance(0.3) ? { secretNames: [`${MARK}.env`] } : {}),
          ...(chance(0.3) ? { instructions: false } : {}),
        },
      ]),
    );
    const codex = chance(0.3);
    const limits = Object.fromEntries(
      some([
        'maxRunningTurns',
        'idleCloseSec',
        'approvalReminderSec',
        'approvalTtlSec',
        'turnTimeoutMin',
        'dailyTokenCap',
      ]).map((key, index) => [key, 4242 + index]),
    );
    const section =
      service === 'slack'
        ? {
            teamId: OLD_TEAM,
            ownerUserId: OLD_SLACK_OWNER,
            ...(chance(0.6) ? { logChannelId: chance(0.5) ? LOG_CHANNEL : null } : {}),
          }
        : OLD_DISCORD;
    const top: [string, unknown][] = [
      ['machine', { name: `${MARK} machine` }],
      [service, section],
      ['defaults', { agent: codex && chance(0.5) ? 'codex' : 'claude', project: aliases[0] }],
      ['projects', projects],
      [
        'agents',
        {
          claude: {
            model: `${MARK}-model`,
            region: 'eu-west-1',
            ...(chance(0.5) ? { effort: 'xhigh' } : {}),
          },
          ...(codex
            ? {
                codex: {
                  model: `${MARK}-codex`,
                  region: 'eu-west-1',
                  ...(chance(0.5) ? { effort: 'low' } : {}),
                },
              }
            : {}),
        },
      ],
      ...(chance(0.6) ? ([['limits', limits]] as [string, unknown][]) : []),
      ...(chance(0.5)
        ? ([['notify', chance(0.8) ? { mentionAfterSec: 4242 } : {}]] as [string, unknown][])
        : []),
    ];
    // The order of the keys is the owner's: any.
    for (let index = top.length - 1; index > 0; index -= 1) {
      const other = Math.floor(next() * (index + 1));
      const [a, b] = [top[index], top[other]];
      if (a !== undefined && b !== undefined) [top[index], top[other]] = [b, a];
    }
    return Object.fromEntries(top);
  }

  it('over generated configurations of everything a configuration can hold: every place of the old file is in the new one or is named in the line, in the order of the old file, nothing else is named, and no value is shown', {
    timeout: 120_000,
  }, async () => {
    let named = 0;
    for (let seed = 1; seed <= 120; seed += 1) {
      const service = CHAT_SERVICES[seed % 2] ?? 'slack';
      const old = generated(service, seeded(seed));
      const run = conversation(service, machineOf(`${JSON.stringify(old, null, 2)}\n`, [service]), true);
      const label = `seed ${seed}`;

      assert.equal((await run.start()).outcome, 'configured', `${label}: ${run.shown.join(' / ')}`);

      // The places of the old file the new one does not hold: the highest key that is missing
      // stands for all below it.
      const held = new Set(placesOf(JSON.parse(readFileSync(run.files.config, 'utf8'))));
      const gone = placesOf(old).filter((place) => !held.has(place));
      const expected = gone.filter((place) => !gone.some((above) => place.startsWith(`${above}.`)));
      const after = run.said.slice(run.said.indexOf(LINES.backedUp) + 1);
      assert.deepEqual(
        after,
        expected.length === 0 ? NEXT_STEPS : [LINES.dropped(expected), ...NEXT_STEPS],
        label,
      );
      assert.deepEqual(JSON.parse(readFileSync(run.files.backup, 'utf8')), old, label);
      for (const line of run.said) {
        assert.equal(line.includes(MARK) || line.includes('4242'), false, `${label}: ${line}`);
      }
      assertNothingSecret(run.said);
      if (expected.length > 0) named += 1;
    }
    assert.ok(named > 100, 'most of these machines held something the new configuration does not hold');
  });
});

// ----------------------------------------------------------------------------- the backup of an earlier run

describe('a machine that is started over: the backup of an earlier run is not gone before the new configuration is in its place', () => {
  /**
   * Makes the renames that `refuses` names fail as the system fails one, from now until the
   * functions of `node:fs` are put back.
   */
  function failRenames(refuses: (from: string, to: string) => boolean): void {
    const rename = fs.renameSync;
    mock.method(fs, 'renameSync', (from: string, to: string) => {
      if (refuses(from, to)) throw Object.assign(new Error('the rename is refused'), { code: 'EACCES' });
      rename(from, to);
    });
    syncBuiltinESMExports();
  }

  /** The secrets file a conversation that types its token writes first. */
  const secretsFile: Readonly<Record<ChatServiceName, string>> = {
    slack: 'slack.env',
    discord: 'discord.env',
  };

  /** A machine of one chat service whose owner declines the tokens that are kept: the run writes its secrets file. */
  function startOver(service: ChatServiceName): Run {
    const home = machineOfOne(service);
    // Without `slack.env` the tokens are typed, and written: the conversation for Discord always writes its token.
    if (service === 'slack') rmSync(filesOf(home).slack);
    place(filesOf(home).backup, EARLIER);
    return conversation(service, home, true);
  }

  it(
    'replaces the backup of an earlier run with the configuration it found, and leaves nothing aside, also where a run that died left a backup aside',
    LIMIT,
    async () => {
      for (const service of CHAT_SERVICES) {
        const run = startOver(service);
        place(run.files.aside, 'what a run that died left aside');

        assert.equal((await run.start()).outcome, 'configured', service);

        assert.equal(readFileSync(run.files.backup, 'utf8'), OF[service], service);
        assert.equal(existsSync(run.files.aside), false, service);
        assert.equal(readFileSync(run.files.config, 'utf8'), fresh(service), service);
      }
    },
  );

  it(
    'puts the configuration and the backup of the earlier run back under their names when the first file cannot take its place: the machine is as it was',
    LIMIT,
    async () => {
      for (const service of CHAT_SERVICES) {
        const run = startOver(service);
        const name = secretsFile[service];
        let before: Record<string, string> = {};
        failRenames((from, to) => from.endsWith(`${name}.tmp`) && to.endsWith(name));

        const result = await run.start(() => {
          before = snapshot(run.home);
        });
        restoreFs();

        assert.deepEqual(result, { outcome: 'failed' }, service);
        assert.deepEqual(run.said.slice(-2), [LINES.notWritten('EACCES'), LINES.nothingWritten], service);
        const { '/agent-scratch': made, ...after } = snapshot(run.home);
        assert.equal(made, 'directory 700', service);
        assert.deepEqual(after, before, service);
        assert.equal(readFileSync(run.files.backup, 'utf8'), EARLIER, service);
        assert.equal(readFileSync(run.files.config, 'utf8'), OF[service], service);
      }
    },
  );

  it(
    'where a secrets file took its place and config.json cannot, the setup is half-written, and the lines say what is where: the configuration as it was is config.json.bak, there is no config.json, and the backup of the earlier run is in config.json.bak.old',
    LIMIT,
    async () => {
      for (const service of CHAT_SERVICES) {
        const run = startOver(service);
        failRenames((from, to) => from.endsWith('config.json.tmp') && to.endsWith('config.json'));

        const result = await run.start();
        restoreFs();

        assert.deepEqual(result, { outcome: 'failed' }, service);
        assert.deepEqual(
          run.said.slice(-5),
          [
            LINES.notWritten('EACCES'),
            LINES.halfWritten,
            LINES.configAside,
            LINES.earlierAside,
            LINES.runAgain[service],
          ],
          service,
        );
        assert.equal(existsSync(run.files.config), false, service);
        assert.equal(readFileSync(run.files.backup, 'utf8'), OF[service], service);
        assert.equal(readFileSync(run.files.aside, 'utf8'), EARLIER, service);
        assert.equal(existsSync(`${run.files.config}.tmp`), false, service);
      }
    },
  );

  it('says nothing of an earlier backup where there was none', LIMIT, async () => {
    const run = startOver('discord');
    rmSync(run.files.backup);
    failRenames((from, to) => from.endsWith('config.json.tmp') && to.endsWith('config.json'));

    const result = await run.start();
    restoreFs();

    assert.deepEqual(result, { outcome: 'failed' });
    assert.deepEqual(run.said.slice(-4), [
      LINES.notWritten('EACCES'),
      LINES.halfWritten,
      LINES.configAside,
      LINES.runAgain.discord,
    ]);
    assert.equal(readFileSync(run.files.backup, 'utf8'), OF_DISCORD);
    assert.equal(existsSync(run.files.aside), false);
  });

  it(
    'says where the configuration is when no file took its place and the configuration cannot go back under its name either: it is config.json.bak, and there is no config.json',
    LIMIT,
    async () => {
      for (const service of CHAT_SERVICES) {
        const run = startOver(service);
        const name = secretsFile[service];
        failRenames(
          (from, to) =>
            (from.endsWith(`${name}.tmp`) && to.endsWith(name)) ||
            (from.endsWith('config.json.bak') && to.endsWith('config.json')),
        );

        const result = await run.start();
        restoreFs();

        assert.deepEqual(result, { outcome: 'failed' }, service);
        assert.deepEqual(
          run.said.slice(-5),
          [
            LINES.notWritten('EACCES'),
            LINES.halfWritten,
            LINES.configAside,
            LINES.earlierAside,
            LINES.runAgain[service],
          ],
          service,
        );
        assert.equal(existsSync(run.files.config), false, service);
        assert.equal(readFileSync(run.files.backup, 'utf8'), OF[service], service);
        assert.equal(readFileSync(run.files.aside, 'utf8'), EARLIER, service);
      }
    },
  );

  it(
    'a machine that is set up for the first time has no configuration to speak of: where a secrets file took its place and config.json cannot, the lines name no backup',
    LIMIT,
    async () => {
      for (const service of CHAT_SERVICES) {
        const run = conversation(service, machineOf(undefined), false);
        failRenames((from, to) => from.endsWith('config.json.tmp') && to.endsWith('config.json'));

        const result = await run.start();
        restoreFs();

        assert.deepEqual(result, { outcome: 'failed' }, service);
        assert.deepEqual(
          run.said.slice(-3),
          [LINES.notWritten('EACCES'), LINES.halfWritten, LINES.runAgain[service]],
          service,
        );
        assert.equal(existsSync(run.files.config), false, service);
        assert.equal(existsSync(run.files.backup), false, service);
      }
    },
  );

  it(
    'says where the backup of the earlier run is when it cannot go back under its name, beside the configuration that could',
    LIMIT,
    async () => {
      const run = startOver('slack');
      failRenames(
        (from, to) =>
          (from.endsWith('slack.env.tmp') && to.endsWith('slack.env')) ||
          (from.endsWith('config.json.bak.old') && to.endsWith('config.json.bak')),
      );

      const result = await run.start();
      restoreFs();

      assert.deepEqual(result, { outcome: 'failed' });
      assert.deepEqual(run.said.slice(-3), [
        LINES.notWritten('EACCES'),
        LINES.nothingWritten,
        LINES.earlierAside,
      ]);
      assert.equal(readFileSync(run.files.config, 'utf8'), OF_SLACK);
      assert.equal(readFileSync(run.files.aside, 'utf8'), EARLIER);
      assert.equal(existsSync(run.files.backup), false);
    },
  );

  it(
    'a directory where the backup goes is no backup: it stays where it is, and nothing is written',
    LIMIT,
    async () => {
      const run = startOver('discord');
      rmSync(run.files.backup);
      mkdirSync(join(run.files.backup, 'in the way'), { recursive: true });
      let before: Record<string, string> = {};

      const result = await run.start(() => {
        before = snapshot(run.home);
      });

      assert.deepEqual(result, { outcome: 'failed' });
      assert.match(run.said.at(-2) ?? '', /^설정 파일을 쓰지 못했습니다 \([A-Z_]+\)\.$/);
      assert.equal(run.said.at(-1), LINES.nothingWritten);
      const { '/agent-scratch': made, ...after } = snapshot(run.home);
      assert.equal(made, 'directory 700');
      assert.deepEqual(after, before);
    },
  );
});

// ----------------------------------------------------------------------------- the line of a removal

describe('the removal says from when the days of a thread on record count', () => {
  it('from the last use of each thread, and not from the removal', LIMIT, () => {
    for (const service of CHAT_SERVICES) {
      const { lines } = removeChatService(machineOfBoth(), service);
      assert.equal(lines[1], LINES.threadsKept[service]);
      assert.match(lines[1] ?? '', /기록은 각 스레드를 마지막으로 쓴 날부터 90일 동안 남고, /);
    }
  });
});
