/**
 * `init` and a machine that is set up for the other chat service, or for both. The conversation
 * of one chat service on a machine of the other adds its chat service beside the one that is
 * there; with `force` on a machine of both it starts its own chat service over and leaves the
 * other; and `removeChatService` takes one of the two away. What each asks and says, what it
 * writes and what it leaves byte for byte, what it does when a file cannot take its place, and
 * what it refuses: among that, that none of the three changes a configuration that names both
 * chat services, as JSON or in a text that is no JSON, and cannot be read, with `force` as
 * without, at the start of a run and when the run comes to write. Slack, Discord, the pairings
 * and the proof are stand-ins here; the real ones
 * are held by `test/contract/init-pairing.test.ts` and
 * `test/contract/discord-init-pairing.test.ts`. A machine without a configuration and a machine
 * of the conversation's own chat service are held by `test/unit/init.test.ts` and
 * `test/unit/init-discord.test.ts`, and the command line by `test/unit/cli-both.test.ts`.
 */

import assert from 'node:assert/strict';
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
import { inertText } from '../../src/adapters/discord-pairing.ts';
import type { AppTokenAnswer, BotTokenAnswer } from '../../src/adapters/slack-check.ts';
import type { ChatServiceName } from '../../src/config.ts';
import {
  CHAT_SERVICES,
  ConfigError,
  chatServicesOfFile,
  loadSecrets,
  readConfigFile,
} from '../../src/config.ts';
import { SESSION_RETENTION_MS } from '../../src/core/sessions.ts';
import type { DiscordInitDeps, InitDeps, InitResult, Prompter, RemoveResult } from '../../src/init.ts';
import {
  ASK_LIMIT,
  CONFIRMATION_READ_MS,
  removeChatService,
  runDiscordInit,
  runInit,
} from '../../src/init.ts';

/** Hard limit of one test: a conversation that waits for ever fails instead of hanging. */
const LIMIT = { timeout: 20_000 };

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

// What the chat services name. The ones a conversation of these tests finds, and the ones the
// machine held before. Synthetic: no real id of Discord holds eight zeros in a row.
const TEAM = 'T0000000001';
const SLACK_OWNER = 'U0000000001';
const OLD_TEAM = 'T0000000009';
const OLD_SLACK_OWNER = 'U0000000009';
const LOG_CHANNEL = 'C0000000009';
const GUILD = '100000000000000901';
const CHANNEL = '100000000000000902';
const OWNER = '100000000000000903';
const APPLICATION = '100000000000000904';
const BOT_USER = '100000000000000905';
const MESSAGE = '100000000000000906';
const OLD_GUILD = '100000000000000911';
const OLD_CHANNEL = '100000000000000912';
const OLD_OWNER = '100000000000000913';
const OLD_APPLICATION = '100000000000000914';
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

/** The lines of these conversations, as the owner reads them. */
const LINES = {
  configured: '이 머신은 이미 설정되어 있습니다.',
  nothingWritten: '설정 파일은 쓰지 않았습니다.',
  inputEnded: '입력이 끝나 설정을 중단합니다.',
  askedTooOften: '같은 질문을 3번 넘게 물을 수 없어 설정을 중단합니다.',
  secretInConfig: '설정에 토큰이나 키와 같은 값이 있어 쓰지 않았습니다.',

  addingSlack:
    'Discord로 설정된 머신에 Slack을 추가합니다. 머신 이름, 에이전트 설정, 프로젝트는 그대로 둡니다.',
  addingDiscord:
    'Slack으로 설정된 머신에 Discord를 추가합니다. 머신 이름, 에이전트 설정, 프로젝트는 그대로 둡니다.',
  slackOver:
    'Slack과 Discord를 함께 쓰는 머신에서 Slack 설정만 다시 합니다. Discord 설정, 머신 이름, 에이전트 설정, 프로젝트는 그대로 둡니다.',
  discordOver:
    'Slack과 Discord를 함께 쓰는 머신에서 Discord 설정만 다시 합니다. Slack 설정, 머신 이름, 에이전트 설정, 프로젝트는 그대로 둡니다.',
  bothForSlack:
    'Slack과 Discord를 함께 쓰는 머신입니다. Slack 설정만 다시 하려면 init --force를, Slack을 빼려면 init --remove를 실행하세요.',
  bothForDiscord:
    'Slack과 Discord를 함께 쓰는 머신입니다. Discord 설정만 다시 하려면 init --discord --force를, Discord를 빼려면 init --discord --remove를 실행하세요.',
  bothUnreadable:
    'Slack과 Discord 항목이 함께 있는 이 머신의 config.json을 설정으로 읽을 수 없어 아무것도 바꾸지 않았습니다. doctor 명령으로 원인을 확인해 고친 뒤 다시 실행해 주세요.',

  keepTokens: 'slack.env에 있는 Slack 토큰을 그대로 쓸까요? (y/n)',
  botToken: '봇 토큰 (xoxb-로 시작, 입력은 화면에 보이지 않습니다):',
  appToken: '앱 토큰 (xapp-로 시작, 입력은 화면에 보이지 않습니다):',
  askingSlack: 'Slack에 토큰을 확인합니다.',
  slackConfirmed: 'Slack이 두 토큰을 확인했습니다.',
  slackPairing: '이 머신의 소유자를 정합니다.',
  slackConnecting: 'Slack에 연결합니다.',
  waiting: '지금부터 5분 동안 페어링 코드를 기다립니다.',
  sendCode: `Slack에서 이 봇에게 DM으로 이 코드를 보내세요: ${SLACK_CODE}`,
  slackPaired: '코드를 보낸 사람이 이 머신의 소유자입니다.',

  token: '봇 토큰 (Developer Portal의 Bot 페이지에서 받은 것, 입력은 화면에 보이지 않습니다):',
  tokenForm: '토큰에 공백이나 보이지 않는 문자, 또는 토큰에 쓰이지 않는 문자가 섞여 있습니다.',
  askingDiscord: 'Discord에 토큰을 확인합니다.',
  tokenRefused: 'Discord가 봇 토큰을 거부했습니다.',
  tokenRepair: 'Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Reset Token으로 새 토큰을 받아 주세요.',
  discordConfirmed: 'Discord가 봇 토큰을 확인했습니다.',
  server: '봇이 들어가 있는 서버: machines',
  discordPairing: '이 머신의 소유자와 채널을 정합니다.',
  discordConnecting: 'Discord에 연결합니다.',
  writeCode: `이 머신의 채널로 쓸 텍스트 채널에 이 코드를 써 주세요 (스레드나 DM이 아니라 채널에 바로): ${CODE}`,
  writer: '코드를 쓴 계정: Owner (owner)',
  isOwner: `이 계정이 이 머신의 소유자입니까? 맞으면 확인 번호 ${NUMBER}, 아니면 n을 입력하세요:`,
  typedAhead: '확인 번호가 화면에 나온 뒤에 입력한 줄만 받습니다.',
  notOwner: '소유자가 아니라고 답해 설정을 중단합니다.',
  pairAgain: 'init --discord를 다시 실행하고, 새로 나오는 코드를 소유자가 될 계정으로 써 주세요.',
  pairAgainWithForce:
    'init --discord --force를 다시 실행하고, 새로 나오는 코드를 소유자가 될 계정으로 써 주세요.',
  discordPaired: '이 계정이 이 머신의 소유자이고, 코드를 쓴 채널이 이 머신의 채널입니다.',
  proving: '봇이 그 채널에서 일할 수 있는지 확인합니다.',
  proved: '봇이 코드를 쓴 메시지에 반응을 달고, 스레드를 시작하고, 그 스레드에 글을 썼습니다.',

  written: (names: readonly string[]): string => `설정 파일을 썼습니다: ${names.join(', ')}`,
  backedUp: '이전 설정은 config.json.bak으로 남겼습니다.',
  nextDoctor: '다음 단계: doctor 명령으로 이 머신을 점검하세요.',
  nextStart: '그다음: service start 명령으로 서비스를 시작하세요.',

  changed: '그사이에 config.json이 바뀌었습니다. 다시 실행해 주세요.',
  notWritten: (code: string): string => `설정 파일을 쓰지 못했습니다 (${code}).`,
  keptAsItWas: (name: string): string => `${name}는 새로 썼고, config.json은 이전 그대로입니다.`,
  secretsPlaced: (name: string): string => `${name}는 새로 썼습니다.`,
  configAside: '이전 설정은 config.json.bak에 있고, config.json은 없습니다.',
  earlierAside: '그 전에 남겨 둔 백업은 config.json.bak.old에 있습니다.',
  runAgain: (command: string): string => `${command}${command === 'init' ? '을' : '를'} 다시 실행하세요.`,
  putBack: (command: string): string =>
    `config.json.bak의 이름을 config.json으로 바꾼 뒤 ${command}${command === 'init' ? '을' : '를'} 다시 실행하세요.`,

  notSetUp: '이 머신은 아직 설정되어 있지 않아 뺄 채팅 서비스가 없습니다.',
  unreadable:
    'config.json을 설정으로 읽을 수 없어 아무것도 바꾸지 않았습니다. doctor 명령으로 원인을 확인해 고쳐 주세요.',
  notConfigured: (service: ChatServiceName): string =>
    `이 머신에는 ${service === 'slack' ? 'Slack이' : 'Discord가'} 설정되어 있지 않습니다.`,
  onlyService: (service: ChatServiceName): string =>
    `이 머신의 채팅 서비스는 ${NAMED[service]} 하나뿐이어서 뺄 수 없습니다.`,
  givenUp: (service: ChatServiceName): string =>
    `${NAMED[service]}에 아직 보내지 못한 메시지는 데몬이 다음에 시작할 때 어디에도 보내지 않고 버립니다.`,
  threadsKept: (service: ChatServiceName): string =>
    service === 'slack'
      ? 'Slack의 작업 스레드 기록은 90일 동안 남고, 같은 앱으로 Slack을 다시 추가하면 그 스레드에서 이어갈 수 있습니다.'
      : 'Discord의 작업 스레드 기록은 90일 동안 남고, 같은 채널로 Discord를 다시 추가하면 그 스레드에서 이어갈 수 있습니다.',
  removed: (service: ChatServiceName): string => `config.json에서 ${NAMED[service]} 항목을 뺐습니다.`,
  secretsLeft: (file: string): string =>
    `${file}는 그대로 두었습니다. 더 쓰지 않는다면 rm ~/.config/slack-agent-bridge/${file} 명령으로 지우세요.`,
} as const;

/** The questions a machine has answered already: its name, the agent, the project. */
const OF_THE_MACHINE: readonly RegExp[] = [
  /머신의 이름/,
  /agent\.env/,
  /Claude Code/,
  /API 키/,
  /리전/,
  /모델 ID/,
  /프로젝트/,
];

/** What the proof sends to chat for a machine of that name. */
const THREAD_NAME = '머신 연결';
const channelLine = (machine: string): string => `이 채널은 이제 머신 ${inertText(machine)}의 채널입니다.`;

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

/** The keys of the part every one of these machines holds, with what stands under each. */
const REST_JSON = JSON.parse(`{${REST}}`) as Record<string, unknown>;

/** `config.json` as `init` leaves it for a machine with these sections: the same machine, laid out by `init`. */
function written(sections: Readonly<Record<string, unknown>>, machine = 'studio'): string {
  return `${JSON.stringify({ machine: { name: machine }, ...sections, ...REST_JSON }, null, 2)}\n`;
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

const homes: string[] = [];
afterEach(() => {
  restoreFs();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/**
 * A home with a machine that is set up: its configuration as its owner keeps it, readable by
 * others as a file written by hand is, the secrets file of each chat service it names, kept by
 * hand as well, `agent.env`, and the directories of its projects. Without a configuration, an
 * empty home.
 */
function machineOf(config: string | undefined, services: readonly ChatServiceName[] = []): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-init-both-')));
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

const slackMachine = (): string => machineOf(OF_SLACK, ['slack']);
const discordMachine = (): string => machineOf(OF_DISCORD, ['discord']);
const machineOfBoth = (config: string = OF_BOTH): string => machineOf(config, CHAT_SERVICES);

/** Every file and directory below a home, with its mode and what it holds. */
function snapshot(home: string): Record<string, string> {
  const found: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      const mode = (stat.mode & 0o7777).toString(8);
      const key = path.slice(home.length);
      if (stat.isSymbolicLink()) {
        found[key] = `link to ${readlinkSync(path)}`;
      } else if (stat.isDirectory()) {
        found[key] = `directory ${mode}`;
        walk(path);
      } else {
        found[key] = `file ${mode} ${readFileSync(path, 'utf8')}`;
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
  asked: Asked[];
  timers: Timer[];
  /** How many scripted lines were not asked for. */
  unasked(): number;
};

/**
 * A person who types `answers`, question by question, each once they have read the question:
 * what counts how long something has been on the screen has run out by then. A line of
 * `typedAhead` was typed while the pairing waited: it answers what is asked once `waited` says
 * that the pairing has started, at once, before any of that time has passed.
 */
function person(
  answers: readonly string[],
  typedAhead: readonly string[] = [],
  waited: () => boolean = () => false,
): Person {
  const queue = [...answers];
  const ahead = [...typedAhead];
  const shown: string[] = [];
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
    asked,
    timers,
    unasked: () => queue.length + ahead.length,
    prompter: {
      say(line) {
        shown.push(line);
      },
      async ask(question, settings = {}) {
        asked.push({ question, secret: settings.secret === true, fallback: settings.default });
        shown.push(settings.default === undefined ? question : `${question} [${settings.default}]`);
        const early = waited() ? ahead.shift() : undefined;
        if (early === undefined) read();
        const typed = early ?? queue.shift();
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

type SlackOptions = {
  answers: readonly string[];
  force?: boolean;
  /** What Slack says about the bot token, call by call. Then it confirms. */
  bot?: readonly BotTokenAnswer[];
  app?: readonly AppTokenAnswer[];
  pair?: InitDeps['pair'];
};

type SlackRun = Person & {
  home: string;
  files: Files;
  deps: InitDeps;
  /** What was asked of Slack and done there, in order: each call by its name, with its tokens. */
  calls: string[];
};

/**
 * The conversation for Slack on a machine, with a scripted person and stand-ins for Slack: by
 * default Slack confirms both tokens for the workspace `TEAM`, the pairing listens at once and
 * `SLACK_OWNER` sends the code as soon as it is shown.
 */
function slackRun(home: string, options: SlackOptions): SlackRun {
  const at = person(options.answers);
  const calls: string[] = [];
  const bot = [...(options.bot ?? [])];
  const app = [...(options.app ?? [])];
  const deps: InitDeps = {
    home,
    prompter: at.prompter,
    hostname: 'Other.local',
    manifest: { oauth_config: { scopes: { bot: [...SCOPES] } } },
    force: options.force === true,
    slack: {
      async askBotToken(token) {
        calls.push(`bot ${token}`);
        return bot.shift() ?? { ok: true, teamId: TEAM, botUserId: 'U0000000002', scopes: [...SCOPES] };
      },
      async askAppToken(token) {
        calls.push(`app ${token}`);
        return app.shift() ?? { ok: true };
      },
    },
    pairingCode: () => SLACK_CODE,
    pair: async (tokens, expected, signal, listening) => {
      calls.push(`pair ${tokens.botToken} ${tokens.appToken} ${expected.code} ${expected.teamId}`);
      if (options.pair !== undefined) return options.pair(tokens, expected, signal, listening);
      listening();
      return { userId: SLACK_OWNER };
    },
    after: at.after,
    importClaude: () => assert.fail('the Claude Code setup of the person is not looked at'),
  };
  return { ...at, home, files: filesOf(home), deps, calls };
}

type DiscordOptions = {
  answers: readonly string[];
  /** The lines the person typed while the pairing waited. */
  typedAhead?: readonly string[];
  force?: boolean;
  /** What Discord says of the bot, call by call. Then it names the bot. */
  bot?: readonly BotAnswer[];
  pair?: DiscordInitDeps['pair'];
  prove?: DiscordInitDeps['prove'];
};

type DiscordRun = Person & {
  home: string;
  files: Files;
  deps: DiscordInitDeps;
  /** What was asked of Discord and done there, in order: each call by its name. */
  calls: string[];
  /** The token each call was made with. */
  tokens: string[];
  proved: { place: { channelId: string; messageId: string }; said: { threadName: string; text: string } }[];
};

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

/**
 * The conversation for Discord on a machine, with a scripted person and stand-ins for Discord:
 * by default Discord confirms the token, the bot is in the one server `GUILD`, the pairing
 * listens at once and `OWNER` writes the code in `CHANNEL` as soon as it is shown, the number
 * that confirms the owner is `NUMBER`, and the proof passes.
 */
function discordRun(home: string, options: DiscordOptions): DiscordRun {
  const calls: string[] = [];
  const tokens: string[] = [];
  const proved: DiscordRun['proved'] = [];
  const at = person(options.answers, options.typedAhead, () => calls.includes('pair'));
  const bot = [...(options.bot ?? [])];
  let drawn = 0;
  const deps: DiscordInitDeps = {
    home,
    prompter: at.prompter,
    hostname: 'Other.local',
    force: options.force === true,
    discord: {
      async askBot(token) {
        calls.push('askBot');
        tokens.push(token);
        return bot.shift() ?? namedBot;
      },
      async askApplication(token) {
        calls.push('askApplication');
        tokens.push(token);
        return asItHasToBe;
      },
      async askGuilds(token) {
        calls.push('askGuilds');
        tokens.push(token);
        return inOneServer;
      },
    },
    pairingCode: () => {
      drawn += 1;
      return drawn === 1 ? CODE : NEXT_CODE;
    },
    pair: async (token, expected, signal, listening, note) => {
      calls.push('pair');
      tokens.push(token);
      if (options.pair !== undefined) return options.pair(token, expected, signal, listening, note);
      listening();
      return theOwner;
    },
    prove: async (token, where, said) => {
      calls.push('prove');
      tokens.push(token);
      proved.push({ place: where, said });
      if (options.prove !== undefined) return options.prove(token, where, said);
      return { ok: true };
    },
    after: at.after,
    importClaude: () => assert.fail('the Claude Code setup of the person is not looked at'),
  };
  return { ...at, home, files: filesOf(home), deps, calls, tokens, proved };
}

/** What a person types to add Slack, or to start it over where `slack.env` holds no tokens to keep. */
const FOR_SLACK: readonly string[] = [BOT, APP];
/** What a person types to add Discord, or to start it over: the token, and the number that confirms the owner. */
const FOR_DISCORD: readonly string[] = [TOKEN, NUMBER];

/** What both conversations ask on a machine without a configuration, question by question. */
async function askedOnAFreshMachine(): Promise<Record<ChatServiceName, Asked[]>> {
  const slack = slackRun(machineOf(undefined), { answers: [BOT, APP, '', KEY, '', 'a-model', '', ''] });
  // On a machine without a credential the conversation offers the import: here there is none to take.
  delete slack.deps.importClaude;
  assert.equal((await runInit(slack.deps)).outcome, 'configured');
  const discord = discordRun(machineOf(undefined), {
    answers: ['', TOKEN, NUMBER, KEY, '', 'a-model', '', ''],
  });
  delete discord.deps.importClaude;
  assert.equal((await runDiscordInit(discord.deps)).outcome, 'configured');
  return { slack: slack.asked, discord: discord.asked };
}

/** The questions of a conversation that are about its chat service, and not about the machine. */
function ofTheService(asked: readonly Asked[]): Asked[] {
  return asked.filter(({ question }) => !OF_THE_MACHINE.some((words) => words.test(question)));
}

/** No line holds a token, a key or an id. */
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

// ----------------------------------------------------------------------------- adding Discord

describe('runDiscordInit on a machine of Slack: adds Discord beside it', () => {
  it(
    'asks what Discord needs and nothing the machine has answered: the questions of a fresh machine about Discord, word for word',
    LIMIT,
    async () => {
      const fresh = await askedOnAFreshMachine();
      const m = discordRun(slackMachine(), { answers: FOR_DISCORD });

      assert.equal((await runDiscordInit(m.deps)).outcome, 'configured');

      assert.deepEqual(m.asked, ofTheService(fresh.discord));
      assert.deepEqual(
        m.asked.map(({ question, secret, fallback }) => [question, secret, fallback]),
        [
          [LINES.token, true, undefined],
          [LINES.isOwner, false, undefined],
        ],
      );
      assert.equal(m.unasked(), 0);
    },
  );

  it(
    'says what it does first, then what the conversation for Discord says, and ends with doctor and service start',
    LIMIT,
    async () => {
      const m = discordRun(slackMachine(), { answers: FOR_DISCORD });

      await runDiscordInit(m.deps);

      assert.deepEqual(m.shown, [
        LINES.addingDiscord,
        LINES.token,
        LINES.askingDiscord,
        LINES.discordConfirmed,
        LINES.server,
        LINES.discordPairing,
        LINES.discordConnecting,
        LINES.waiting,
        LINES.writeCode,
        LINES.writer,
        LINES.isOwner,
        LINES.discordPaired,
        LINES.proving,
        LINES.proved,
        LINES.written(['discord.env', 'config.json']),
        LINES.backedUp,
        LINES.nextDoctor,
        LINES.nextStart,
      ]);
      assertNothingSecret(m.shown);
      // The steps of a machine that has no release and no service yet are not named: this one has both.
      assert.equal(
        m.shown.some((line) => /deploy|service install/.test(line)),
        false,
      );
    },
  );

  it(
    'writes discord.env for its owner alone and the section into config.json, keeps the configuration as it was as config.json.bak, and touches no other file',
    LIMIT,
    async () => {
      const m = discordRun(slackMachine(), { answers: FOR_DISCORD });
      const before = snapshot(m.home);

      const result = await runDiscordInit(m.deps);

      assert.deepEqual(result, { outcome: 'configured', files: [m.files.discord, m.files.config] });
      assert.deepEqual(snapshot(m.home), {
        ...before,
        '/.config/slack-agent-bridge/discord.env': `file 600 DISCORD_BOT_TOKEN=${TOKEN}\n`,
        '/.config/slack-agent-bridge/config.json': `file 600 ${written({ slack: OLD_SLACK, discord: NEW_DISCORD })}`,
        // The file the owner kept, as it was: its text, and its mode.
        '/.config/slack-agent-bridge/config.json.bak': `file 644 ${OF_SLACK}`,
      });
      assert.equal(before['/.config/slack-agent-bridge/slack.env'], `file 400 ${SLACK_ENV}`);
      assert.equal(before['/.config/slack-agent-bridge/agent.env'], `file 600 ${AGENT_ENV}`);
    },
  );

  it(
    'leaves a configuration the daemon reads as one of both: Slack, the name, the agent, the projects and the limits as they were, and Discord beside them',
    LIMIT,
    async () => {
      const m = discordRun(slackMachine(), { answers: FOR_DISCORD });
      const was = readConfigFile(m.files.config, { home: m.home }, CHAT_SERVICES);

      await runDiscordInit(m.deps);

      const now = readConfigFile(m.files.config, { home: m.home }, CHAT_SERVICES);
      assert.deepEqual(now, { ...was, discord: NEW_DISCORD });
      assert.deepEqual(Object.keys(JSON.parse(readFileSync(m.files.config, 'utf8'))), [
        'machine',
        'slack',
        'discord',
        'defaults',
        'projects',
        'agents',
        'limits',
        'notify',
      ]);
      assert.deepEqual(loadSecrets(m.files.discord), { DISCORD_BOT_TOKEN: TOKEN });
      // No secret and nothing of the old tokens stands in the configuration.
      const text = readFileSync(m.files.config, 'utf8');
      for (const secret of SECRETS) assert.equal(text.includes(secret), false);
    },
  );

  it(
    'asks Discord, pairs in the server and proves in the channel with the token that was typed, and names the machine in the channel by the name the configuration holds, as inert text',
    LIMIT,
    async () => {
      const name = 'studio *2* <@&1>';
      const m = discordRun(machineOf(configOf({ slack: OLD_SLACK }, name), ['slack']), {
        answers: FOR_DISCORD,
      });
      const seen: string[][] = [];
      m.deps.prove = async (_token, where, said) => {
        seen.push(readdirSync(m.files.dir).sort());
        m.proved.push({ place: where, said });
        return { ok: true };
      };

      assert.equal((await runDiscordInit(m.deps)).outcome, 'configured');

      assert.deepEqual(m.calls, ['askBot', 'askApplication', 'askGuilds', 'pair']);
      assert.deepEqual(m.tokens, [TOKEN, TOKEN, TOKEN, TOKEN]);
      assert.deepEqual(m.proved, [
        {
          place: { channelId: CHANNEL, messageId: MESSAGE },
          said: { threadName: THREAD_NAME, text: channelLine(name) },
        },
      ]);
      assert.notEqual(inertText(name), name, 'the name of this test is one a chat would act on');
      // Nothing of the setup was written before the proof: the machine was as it had been.
      assert.deepEqual(seen, [['agent.env', 'config.json', 'slack.env']]);
      assert.equal(
        readFileSync(m.files.config, 'utf8'),
        written({ slack: OLD_SLACK, discord: NEW_DISCORD }, name),
      );
    },
  );

  it(
    'makes the account that wrote the code the owner only for the number that is shown: a line typed while the pairing waited confirms nobody',
    LIMIT,
    async () => {
      for (const ahead of [NUMBER, 'y', '']) {
        const m = discordRun(slackMachine(), { answers: FOR_DISCORD, typedAhead: [ahead] });

        assert.equal((await runDiscordInit(m.deps)).outcome, 'configured', JSON.stringify(ahead));

        const asked = m.shown.indexOf(LINES.isOwner);
        assert.deepEqual(m.shown.slice(asked, asked + 4), [
          LINES.isOwner,
          LINES.typedAhead,
          LINES.isOwner,
          LINES.discordPaired,
        ]);
      }
    },
  );

  it(
    'ends as failed with the machine as it was when the person says that the account is not the owner, and names the command as it was run',
    LIMIT,
    async () => {
      const m = discordRun(slackMachine(), { answers: [TOKEN, 'n'] });
      const before = snapshot(m.home);

      const result = await runDiscordInit(m.deps);

      assert.deepEqual(result, { outcome: 'failed' });
      assert.deepEqual(m.shown.slice(-3), [LINES.notOwner, LINES.pairAgain, LINES.nothingWritten]);
      assert.deepEqual(m.calls, ['askBot', 'askApplication', 'askGuilds', 'pair'], 'nothing was proved');
      assert.deepEqual(snapshot(m.home), before);
    },
  );

  it('cancels with the machine as it was when the input ends, at whichever question', LIMIT, async () => {
    for (let given = 0; given < FOR_DISCORD.length; given += 1) {
      const m = discordRun(slackMachine(), { answers: FOR_DISCORD.slice(0, given) });
      const before = snapshot(m.home);

      const result = await runDiscordInit(m.deps);

      assert.deepEqual(result, { outcome: 'cancelled' }, `after ${given} answers`);
      assert.deepEqual(m.shown.slice(-2), [LINES.inputEnded, LINES.nothingWritten]);
      assert.deepEqual(snapshot(m.home), before, `after ${given} answers`);
    }
  });

  it(
    'holds the token to what it is held to on a fresh machine: one no request could carry is asked for again and never sent, and one Discord refuses is asked for again',
    LIMIT,
    async () => {
      const unsendable = discordRun(slackMachine(), {
        answers: [`${TOKEN.slice(0, 20)} ${TOKEN.slice(20)}`, TOKEN, NUMBER],
      });
      assert.equal((await runDiscordInit(unsendable.deps)).outcome, 'configured');
      assert.deepEqual(unsendable.shown.slice(1, 4), [LINES.token, LINES.tokenForm, LINES.token]);
      assert.deepEqual([...new Set(unsendable.tokens)], [TOKEN], 'only the token that can be sent was sent');

      const refused = discordRun(slackMachine(), {
        answers: [OLD_TOKEN, TOKEN, NUMBER],
        bot: [{ ok: false, problem: 'token_refused' }],
      });
      assert.equal((await runDiscordInit(refused.deps)).outcome, 'configured');
      assert.deepEqual(refused.shown.slice(1, 6), [
        LINES.token,
        LINES.askingDiscord,
        LINES.tokenRefused,
        LINES.tokenRepair,
        LINES.token,
      ]);
      assert.deepEqual(loadSecrets(refused.files.discord), { DISCORD_BOT_TOKEN: TOKEN });
      assertNothingSecret(refused.shown);
    },
  );

  it(
    'asks a question at most ASK_LIMIT times, then ends as failed with the machine as it was',
    LIMIT,
    async () => {
      assert.equal(ASK_LIMIT, 3);
      const rows: readonly (readonly [what: string, answers: readonly string[]])[] = [
        ['the token', ['', 'not a token', '']],
        ['the owner', [TOKEN, 'yes', 'y', '000']],
      ];
      for (const [what, answers] of rows) {
        const m = discordRun(slackMachine(), { answers });
        const before = snapshot(m.home);

        const result = await runDiscordInit(m.deps);

        assert.deepEqual(result, { outcome: 'failed' }, what);
        assert.deepEqual(m.shown.slice(-2), [LINES.askedTooOften, LINES.nothingWritten], what);
        assert.equal(m.unasked(), 0, what);
        assert.deepEqual(snapshot(m.home), before, what);
      }
    },
  );

  it(
    'ends as failed at once, with nothing asked and nothing sent, where the name the configuration holds is a secret init knows: it would go to chat',
    LIMIT,
    async () => {
      const rows: readonly (readonly [what: string, name: string, prepare: (files: Files) => void])[] = [
        [
          'the key of agent.env',
          KEY.slice(0, 40),
          (files) => place(files.agent, `AWS_BEARER_TOKEN_BEDROCK=${KEY.slice(0, 40)}\n`),
        ],
        [
          'a token discord.env holds',
          'a-token-of-an-earlier-try',
          (files) => place(files.discord, 'DISCORD_BOT_TOKEN=a-token-of-an-earlier-try\n'),
        ],
        ['a text shaped like a token of Slack', ['xoxb', 'not', 'a', 'name'].join('-'), () => {}],
      ];
      for (const [what, name, prepare] of rows) {
        const m = discordRun(machineOf(configOf({ slack: OLD_SLACK }, name), ['slack']), {
          answers: FOR_DISCORD,
        });
        prepare(m.files);
        const before = snapshot(m.home);

        const result = await runDiscordInit(m.deps);

        assert.deepEqual(result, { outcome: 'failed' }, what);
        assert.deepEqual(m.shown, [LINES.addingDiscord, LINES.secretInConfig, LINES.nothingWritten], what);
        assert.deepEqual(m.asked, [], what);
        assert.deepEqual(m.calls, [], what);
        assert.deepEqual(snapshot(m.home), before, what);
      }
    },
  );

  it(
    'ends as failed with the machine as it was when the name turns out to be the token that was typed',
    LIMIT,
    async () => {
      // A token is a name the configuration takes when it is short enough.
      const name = 'a.token-of.a-test';
      const m = discordRun(machineOf(configOf({ slack: OLD_SLACK }, name), ['slack']), {
        answers: [name, NUMBER],
      });
      const before = snapshot(m.home);

      const result = await runDiscordInit(m.deps);

      assert.deepEqual(result, { outcome: 'failed' });
      assert.deepEqual(m.shown.slice(-2), [LINES.secretInConfig, LINES.nothingWritten]);
      assert.deepEqual(m.calls, [], 'the name was sent nowhere, and neither was the token');
      assert.deepEqual(snapshot(m.home), before);
    },
  );

  it(
    'does not write discord.env where it holds the token of the conversation already: the file stays as it is',
    LIMIT,
    async () => {
      const m = discordRun(slackMachine(), { answers: FOR_DISCORD });
      const kept = `# left by an earlier try\nDISCORD_BOT_TOKEN="${TOKEN}"\n`;
      place(m.files.discord, kept, 0o400);

      const result = await runDiscordInit(m.deps);

      assert.deepEqual(result, { outcome: 'configured', files: [m.files.config] });
      assert.equal(readFileSync(m.files.discord, 'utf8'), kept);
      assert.equal(modeOf(m.files.discord), '400');
      assert.ok(m.shown.includes(LINES.written(['config.json'])));
    },
  );

  it(
    'asks nothing where discord.env or config.json could not be written, and is not kept from adding by what stands where agent.env goes',
    LIMIT,
    async () => {
      const inTheWay = discordRun(slackMachine(), { answers: FOR_DISCORD });
      mkdirSync(join(inTheWay.files.discord, 'in the way'), { recursive: true });
      assert.deepEqual(await runDiscordInit(inTheWay.deps), { outcome: 'failed' });
      assert.deepEqual(inTheWay.shown, [
        '설정 디렉터리(~/.config/slack-agent-bridge)의 discord.env 자리에 일반 파일이 아닌 것이 있습니다.',
        LINES.nothingWritten,
      ]);
      assert.deepEqual(inTheWay.calls, []);

      // A run that adds does not write agent.env: what stands in its place is nothing to it.
      const beside = discordRun(slackMachine(), { answers: FOR_DISCORD });
      rmSync(beside.files.agent);
      mkdirSync(join(beside.files.agent, 'in the way'), { recursive: true });
      assert.equal((await runDiscordInit(beside.deps)).outcome, 'configured');
    },
  );

  it(
    'closes a configuration directory that is open to others before it writes a token into it, also one that was opened while the person was answering',
    LIMIT,
    async () => {
      const m = discordRun(slackMachine(), { answers: FOR_DISCORD });
      chmodSync(m.files.dir, 0o755);

      assert.equal((await runDiscordInit(m.deps)).outcome, 'configured');

      assert.equal(modeOf(m.files.dir), '700');
      assert.equal(modeOf(m.files.discord), '600');
      assert.equal(modeOf(m.files.config), '600');

      // What step 1 made sure of is minutes old when the files are written.
      const later: DiscordRun = discordRun(slackMachine(), {
        answers: FOR_DISCORD,
        pair: async (_token, _expected, _signal, listening) => {
          listening();
          chmodSync(later.files.dir, 0o755);
          return theOwner;
        },
      });
      assert.equal((await runDiscordInit(later.deps)).outcome, 'configured');
      assert.equal(modeOf(later.files.dir), '700');
    },
  );

  it(
    'writes nothing when the section it made breaks a rule of the configuration: an owner that has the id of the application',
    LIMIT,
    async () => {
      const m = discordRun(slackMachine(), {
        answers: FOR_DISCORD,
        pair: async (_token, _expected, _signal, listening) => {
          listening();
          return { ...theOwner, userId: APPLICATION };
        },
      });
      const before = snapshot(m.home);

      const result = await runDiscordInit(m.deps);

      assert.deepEqual(result, { outcome: 'failed' });
      assert.deepEqual(m.shown.slice(-2), [
        '만든 설정이 규칙에 맞지 않습니다 (discord.ownerUserId).',
        LINES.nothingWritten,
      ]);
      assert.deepEqual(snapshot(m.home), before);
    },
  );

  it(
    'writes nothing when a value of the section is a secret of the conversation: an id that was typed where the token belongs',
    LIMIT,
    async () => {
      // The person pasted the id of their account for the token first, and Discord refused it.
      const m = discordRun(slackMachine(), {
        answers: [OWNER, TOKEN, NUMBER],
        bot: [{ ok: false, problem: 'token_refused' }],
      });
      const before = snapshot(m.home);

      const result = await runDiscordInit(m.deps);

      assert.deepEqual(result, { outcome: 'failed' });
      assert.deepEqual(m.shown.slice(-2), [LINES.secretInConfig, LINES.nothingWritten]);
      assert.deepEqual(snapshot(m.home), before);
    },
  );

  it(
    'replaces the backup of an earlier run with the configuration it found, and leaves nothing of it aside',
    LIMIT,
    async () => {
      const m = discordRun(slackMachine(), { answers: FOR_DISCORD });
      place(m.files.backup, EARLIER);
      // A run that died left a backup aside: it is not taken for one that is still wanted.
      place(`${m.files.backup}.old`, 'what a run that died left aside');

      assert.equal((await runDiscordInit(m.deps)).outcome, 'configured');

      assert.equal(readFileSync(m.files.backup, 'utf8'), OF_SLACK);
      assert.deepEqual(readdirSync(m.files.dir).sort(), [
        'agent.env',
        'config.json',
        'config.json.bak',
        'discord.env',
        'slack.env',
      ]);
    },
  );
});

// ----------------------------------------------------------------------------- adding Slack

describe('runInit on a machine of Discord: adds Slack beside it', () => {
  it(
    'asks what Slack needs and nothing the machine has answered: the questions of a fresh machine about Slack, word for word',
    LIMIT,
    async () => {
      const fresh = await askedOnAFreshMachine();
      const m = slackRun(discordMachine(), { answers: FOR_SLACK });

      assert.equal((await runInit(m.deps)).outcome, 'configured');

      assert.deepEqual(m.asked, ofTheService(fresh.slack));
      assert.deepEqual(
        m.asked.map(({ question, secret, fallback }) => [question, secret, fallback]),
        [
          [LINES.botToken, true, undefined],
          [LINES.appToken, true, undefined],
        ],
      );
      assert.equal(m.unasked(), 0);
    },
  );

  it(
    'says what it does first, then what the conversation for Slack says, and ends with doctor and service start',
    LIMIT,
    async () => {
      const m = slackRun(discordMachine(), { answers: FOR_SLACK });

      await runInit(m.deps);

      assert.deepEqual(m.shown, [
        LINES.addingSlack,
        LINES.botToken,
        LINES.appToken,
        LINES.askingSlack,
        LINES.slackConfirmed,
        LINES.slackPairing,
        LINES.slackConnecting,
        LINES.waiting,
        LINES.sendCode,
        LINES.slackPaired,
        LINES.written(['slack.env', 'config.json']),
        LINES.backedUp,
        LINES.nextDoctor,
        LINES.nextStart,
      ]);
      assertNothingSecret(m.shown);
      assert.equal(
        m.shown.some((line) => /deploy|service install/.test(line)),
        false,
      );
    },
  );

  it(
    'writes slack.env for its owner alone and the section into config.json, keeps the configuration as it was as config.json.bak, and touches no other file',
    LIMIT,
    async () => {
      const m = slackRun(discordMachine(), { answers: FOR_SLACK });
      const before = snapshot(m.home);

      const result = await runInit(m.deps);

      assert.deepEqual(result, { outcome: 'configured', files: [m.files.slack, m.files.config] });
      assert.deepEqual(snapshot(m.home), {
        ...before,
        '/.config/slack-agent-bridge/slack.env': `file 600 SLACK_BOT_TOKEN=${BOT}\nSLACK_APP_TOKEN=${APP}\n`,
        // The two sections stand in the order a machine of both names its chat services in.
        '/.config/slack-agent-bridge/config.json': `file 600 ${written({ slack: NEW_SLACK, discord: OLD_DISCORD })}`,
        '/.config/slack-agent-bridge/config.json.bak': `file 644 ${OF_DISCORD}`,
      });
      assert.equal(before['/.config/slack-agent-bridge/discord.env'], `file 400 ${DISCORD_ENV}`);
      assert.equal(before['/.config/slack-agent-bridge/agent.env'], `file 600 ${AGENT_ENV}`);
    },
  );

  it(
    'leaves a configuration the daemon reads as one of both: Discord, the name, the agent, the projects and the limits as they were, and Slack beside them',
    LIMIT,
    async () => {
      const m = slackRun(discordMachine(), { answers: FOR_SLACK });
      const was = readConfigFile(m.files.config, { home: m.home }, CHAT_SERVICES);

      await runInit(m.deps);

      const now = readConfigFile(m.files.config, { home: m.home }, CHAT_SERVICES);
      assert.deepEqual(now, { ...was, slack: { ...NEW_SLACK, logChannelId: null } });
      assert.deepEqual(loadSecrets(m.files.slack), { SLACK_BOT_TOKEN: BOT, SLACK_APP_TOKEN: APP });
      const text = readFileSync(m.files.config, 'utf8');
      for (const secret of SECRETS) assert.equal(text.includes(secret), false);
    },
  );

  it(
    'asks Slack about both tokens and pairs with them in the workspace of the bot token, and with nothing else',
    LIMIT,
    async () => {
      const m = slackRun(discordMachine(), { answers: FOR_SLACK });

      await runInit(m.deps);

      assert.deepEqual(m.calls, [`bot ${BOT}`, `app ${APP}`, `pair ${BOT} ${APP} ${SLACK_CODE} ${TEAM}`]);
    },
  );

  it(
    'offers to keep the tokens slack.env holds, as on every machine: kept, the file stays as it is and config.json alone is written',
    LIMIT,
    async () => {
      const m = slackRun(discordMachine(), { answers: [''] });
      place(m.files.slack, SLACK_ENV, 0o400);

      const result = await runInit(m.deps);

      assert.deepEqual(result, { outcome: 'configured', files: [m.files.config] });
      assert.deepEqual(
        m.asked.map(({ question, fallback }) => [question, fallback]),
        [[LINES.keepTokens, 'y']],
      );
      assert.equal(readFileSync(m.files.slack, 'utf8'), SLACK_ENV);
      assert.equal(modeOf(m.files.slack), '400');
      assert.deepEqual(m.calls, [
        `bot ${OLD_BOT}`,
        `app ${OLD_APP}`,
        `pair ${OLD_BOT} ${OLD_APP} ${SLACK_CODE} ${TEAM}`,
      ]);
      assert.ok(m.shown.includes(LINES.written(['config.json'])));
    },
  );

  it('cancels with the machine as it was when the input ends, at whichever question', LIMIT, async () => {
    for (let given = 0; given < FOR_SLACK.length; given += 1) {
      const m = slackRun(discordMachine(), { answers: FOR_SLACK.slice(0, given) });
      const before = snapshot(m.home);

      const result = await runInit(m.deps);

      assert.deepEqual(result, { outcome: 'cancelled' }, `after ${given} answers`);
      assert.deepEqual(m.shown.slice(-2), [LINES.inputEnded, LINES.nothingWritten]);
      assert.deepEqual(snapshot(m.home), before, `after ${given} answers`);
    }
  });

  it(
    'holds the tokens to what they are held to on a fresh machine: a wrong shape is asked for again and never sent, a token Slack refuses is asked for again, and a missing scope ends the run',
    LIMIT,
    async () => {
      const shaped = slackRun(discordMachine(), { answers: [APP, BOT, APP] });
      assert.equal((await runInit(shaped.deps)).outcome, 'configured');
      assert.deepEqual(shaped.shown.slice(1, 4), [
        LINES.botToken,
        '봇 토큰은 xoxb-로 시작해야 합니다.',
        LINES.botToken,
      ]);
      assert.deepEqual(shaped.calls.slice(0, 2), [`bot ${BOT}`, `app ${APP}`]);

      const refused = slackRun(discordMachine(), {
        answers: [OLD_BOT, APP, BOT],
        bot: [{ ok: false, problem: 'refused', code: 'invalid_auth' }],
      });
      assert.equal((await runInit(refused.deps)).outcome, 'configured');
      assert.ok(refused.shown.includes('Slack이 봇 토큰을 받아들이지 않았습니다 (invalid_auth).'));
      assert.deepEqual(loadSecrets(refused.files.slack), { SLACK_BOT_TOKEN: BOT, SLACK_APP_TOKEN: APP });

      const lacking = slackRun(discordMachine(), {
        answers: FOR_SLACK,
        bot: [{ ok: true, teamId: TEAM, botUserId: 'U0000000002', scopes: ['chat:write'] }],
      });
      const before = snapshot(lacking.home);
      assert.deepEqual(await runInit(lacking.deps), { outcome: 'failed' });
      assert.deepEqual(lacking.shown.slice(-2), [
        '봇 토큰에 권한(im:history)이 없습니다. 매니페스트로 앱을 다시 설치해 주세요.',
        LINES.nothingWritten,
      ]);
      assert.deepEqual(snapshot(lacking.home), before);
    },
  );

  it(
    'asks a question at most ASK_LIMIT times, then ends as failed with the machine as it was',
    LIMIT,
    async () => {
      const m = slackRun(discordMachine(), { answers: [BOT, 'nope', BOT, ''] });
      const before = snapshot(m.home);

      const result = await runInit(m.deps);

      assert.deepEqual(result, { outcome: 'failed' });
      assert.deepEqual(m.shown.slice(-2), [LINES.askedTooOften, LINES.nothingWritten]);
      assert.deepEqual(snapshot(m.home), before);
    },
  );

  it('ends as failed with the machine as it was when the code does not come', LIMIT, async () => {
    const m = slackRun(discordMachine(), {
      answers: FOR_SLACK,
      pair: async () => {
        throw new Error('no connection');
      },
    });
    const before = snapshot(m.home);

    const result = await runInit(m.deps);

    assert.deepEqual(result, { outcome: 'failed' });
    assert.deepEqual(m.shown.slice(-2), ['Slack에 연결해 코드를 받지 못했습니다.', LINES.nothingWritten]);
    assert.deepEqual(snapshot(m.home), before);
  });
});

// ----------------------------------------------------------------------------- what cannot be added to

describe('a machine nothing is added to', () => {
  /** A configuration of one chat service that breaks a rule, in the ways an owner breaks one by hand. */
  const broken = (section: Record<string, unknown>): readonly (readonly [what: string, text: string])[] => [
    ['a key the bridge does not know', configOf({ ...section, colour: 'blue' })],
    [
      'a default project that is not registered',
      configOf(section).replace('"project": "notes"', '"project": "gone"'),
    ],
    [
      'a section that names nothing',
      configOf(Object.fromEntries(Object.keys(section).map((name) => [name, {}]))),
    ],
    ['half a file', configOf(section).slice(0, -30)],
  ];

  it(
    'the conversation for Discord leaves a configuration of Slack that breaks a rule alone, as it leaves every machine that is set up',
    LIMIT,
    async () => {
      for (const [what, text] of broken({ slack: OLD_SLACK })) {
        const m = discordRun(machineOf(text, ['slack']), { answers: FOR_DISCORD });
        const before = snapshot(m.home);

        const result = await runDiscordInit(m.deps);

        assert.deepEqual(result, { outcome: 'already_configured' }, what);
        assert.deepEqual(
          m.shown,
          [LINES.configured, '다시 설정하려면 init --discord --force를 실행하세요.'],
          what,
        );
        assert.deepEqual([m.asked, m.calls], [[], []], what);
        assert.deepEqual(snapshot(m.home), before, what);
      }
    },
  );

  it(
    'the conversation for Slack leaves a configuration of Discord that breaks a rule alone, as it leaves every machine that is set up',
    LIMIT,
    async () => {
      const [, , , half] = broken({ discord: OLD_DISCORD });
      for (const [what, text] of broken({ discord: OLD_DISCORD })) {
        const m = slackRun(machineOf(text, ['discord']), { answers: FOR_SLACK });
        const before = snapshot(m.home);

        const result = await runInit(m.deps);

        assert.deepEqual(result, { outcome: 'already_configured' }, what);
        // What is no JSON names no chat service: the line is the one of every machine that is set up.
        const second =
          text === half?.[1]
            ? '다시 설정하려면 init --force를 실행하세요.'
            : 'Discord로 설정된 머신이니, 다시 설정하려면 init --discord --force를 실행하세요.';
        assert.deepEqual(m.shown, [LINES.configured, second], what);
        assert.deepEqual([m.asked, m.calls], [[], []], what);
        assert.deepEqual(snapshot(m.home), before, what);
      }
    },
  );

  it(
    'a machine of the conversation’s own chat service is set up, and nothing is added to it',
    LIMIT,
    async () => {
      const slack = slackRun(slackMachine(), { answers: FOR_SLACK });
      const discord = discordRun(discordMachine(), { answers: FOR_DISCORD });
      const before = [snapshot(slack.home), snapshot(discord.home)];

      assert.deepEqual(await runInit(slack.deps), { outcome: 'already_configured' });
      assert.deepEqual(await runDiscordInit(discord.deps), { outcome: 'already_configured' });

      assert.deepEqual(slack.shown, [LINES.configured, '다시 설정하려면 init --force를 실행하세요.']);
      assert.deepEqual(discord.shown, [
        LINES.configured,
        '다시 설정하려면 init --discord --force를 실행하세요.',
      ]);
      assert.deepEqual([snapshot(slack.home), snapshot(discord.home)], before);
    },
  );

  it(
    'with force a machine of the other chat service alone is started over for the conversation’s own, as on every machine: every question is asked, and the other section is in config.json.bak alone',
    LIMIT,
    async () => {
      // Enter for the name, the token, the number, Enter to keep the credential of agent.env, Enter
      // for the region, the model, and Enter for the directory of the project and for its alias.
      const m = discordRun(slackMachine(), {
        answers: ['', TOKEN, NUMBER, '', '', 'a-model', '', ''],
        force: true,
      });

      const result = await runDiscordInit(m.deps);

      assert.deepEqual(result, { outcome: 'configured', files: [m.files.discord, m.files.config] });
      assert.equal(m.shown.includes(LINES.addingDiscord), false);
      assert.match(m.shown[0] ?? '', /^이 머신의 이름:/);
      const now = JSON.parse(readFileSync(m.files.config, 'utf8'));
      assert.deepEqual(Object.keys(now), ['machine', 'discord', 'defaults', 'projects', 'agents']);
      assert.equal(readFileSync(m.files.backup, 'utf8'), OF_SLACK);
    },
  );
});

// ----------------------------------------------------------------------------- a machine of both

describe('a machine of both, without force: either conversation says that it is set up and names its own two commands', () => {
  const layouts: readonly (readonly [what: string, text: string])[] = [
    ['the configuration as init leaves it', written({ slack: OLD_SLACK, discord: OLD_DISCORD })],
    [
      'the sections in an order of their own, laid out by hand',
      configOf({ discord: OLD_DISCORD, slack: OLD_SLACK }),
    ],
    ['a byte order mark before it', `${String.fromCodePoint(0xfeff)}${OF_BOTH}`],
  ];

  it('asks nothing and changes nothing', LIMIT, async () => {
    for (const [what, text] of layouts) {
      const slack = slackRun(machineOfBoth(text), { answers: FOR_SLACK });
      const discord = discordRun(machineOfBoth(text), { answers: FOR_DISCORD });
      const before = [snapshot(slack.home), snapshot(discord.home)];

      assert.deepEqual(await runInit(slack.deps), { outcome: 'already_configured' }, what);
      assert.deepEqual(await runDiscordInit(discord.deps), { outcome: 'already_configured' }, what);

      assert.deepEqual(slack.shown, [LINES.configured, LINES.bothForSlack], what);
      assert.deepEqual(discord.shown, [LINES.configured, LINES.bothForDiscord], what);
      assert.deepEqual([slack.asked, slack.calls, discord.asked, discord.calls], [[], [], [], []], what);
      assert.deepEqual([snapshot(slack.home), snapshot(discord.home)], before, what);
    }
  });

  it('names the command that starts its own chat service over and the one that takes it away, and no command of the other chat service', () => {
    assert.match(LINES.bothForSlack, /init --force를/);
    assert.match(LINES.bothForSlack, /init --remove를/);
    assert.doesNotMatch(LINES.bothForSlack, /--discord|\n/);
    assert.match(LINES.bothForDiscord, /init --discord --force를/);
    assert.match(LINES.bothForDiscord, /init --discord --remove를/);
    assert.doesNotMatch(LINES.bothForDiscord.replaceAll('init --discord', ''), /init|\n/);
  });
});

// ----------------------------------------------------------------------------- a configuration of both that cannot be read

describe('a configuration that names both chat services and cannot be read as one: no form of init changes it', () => {
  /** Such a file that is JSON, broken in the ways an owner breaks one by hand: its object holds both sections. */
  const BROKEN: readonly (readonly [what: string, text: string])[] = [
    ['a slip in the path of one project', OF_BOTH.replace('"path": "~/site"', '"path": "site"')],
    ['a key the bridge does not know', configOf({ slack: OLD_SLACK, discord: OLD_DISCORD, colour: 'blue' })],
    [
      'a section that breaks a rule',
      configOf({ slack: OLD_SLACK, discord: { ...OLD_DISCORD, channelId: 'general' } }),
    ],
    ['a default project that is not registered', OF_BOTH.replace('"project": "notes"', '"project": "gone"')],
    [
      'the sections in an order of their own, one of which names nothing',
      configOf({ discord: OLD_DISCORD, slack: {} }),
    ],
    ['nothing but the two sections', '{ "slack": {}, "discord": {} }\n'],
    [
      'a byte order mark before it',
      `${String.fromCodePoint(0xfeff)}${configOf({ slack: OLD_SLACK, discord: OLD_DISCORD, colour: 'blue' })}`,
    ],
  ];

  /**
   * Such a file that is no JSON, after the slips a hand makes in one: its text holds the names
   * of both sections, each as the name of a member.
   */
  const NO_JSON: readonly (readonly [what: string, text: string])[] = [
    [
      'a comma missing between two projects',
      OF_BOTH.replace('{ "path": "~/notes" },', '{ "path": "~/notes" }'),
    ],
    [
      'a comma too many behind the last key',
      OF_BOTH.replace('"mentionAfterSec": 30 }', '"mentionAfterSec": 30 },'),
    ],
    ['half a file, cut behind the two sections', OF_BOTH.slice(0, -30)],
    ['a line behind two slashes', OF_BOTH.replace('    "defaults"', '    // the projects\n    "defaults"')],
    [
      'a brace missing behind the section of Slack',
      OF_BOTH.replace(`"logChannelId":"${LOG_CHANNEL}"},`, `"logChannelId":"${LOG_CHANNEL}",`),
    ],
    ['a quote missing behind the name of the machine', OF_BOTH.replace('"studio"', '"studio')],
    [
      'a word without quotes in the place of a value',
      OF_BOTH.replace('"instructions": false', '"instructions": no'),
    ],
    [
      'a byte order mark before it and a comma missing between its two sections',
      `${String.fromCodePoint(0xfeff)}${OF_BOTH.replace(/\},\n {4}"discord"/, '}\n    "discord"')}`,
    ],
    ['the two sections alone, one written behind the other', '{ "slack": {} "discord": {} }\n'],
    ['a space between the name of a section and its colon', '{ "slack" : {}, "discord"\n: {}, }\n'],
  ];

  /** Every such file. */
  const UNREADABLE: readonly (readonly [what: string, text: string])[] = [...BROKEN, ...NO_JSON];

  /** What keeps the credential of `agent.env`, and takes the region, the directory and the alias that are offered. */
  const THE_REST: readonly string[] = ['', '', 'a-model', '', ''];

  /**
   * What a person types to set a machine up from the first question to the last. `kept` says
   * which files of an earlier setup are there: Enter keeps the tokens of `slack.env` and the
   * credential of `agent.env`, and where there is no such file the person types what it would hold.
   */
  function typed(service: ChatServiceName, kept: { tokens: boolean; credential: boolean }): string[] {
    const rest = kept.credential ? THE_REST : [KEY, ...THE_REST.slice(1)];
    // Slack is asked first and the name after it; the conversation for Discord begins with the name.
    if (service === 'discord') return ['', TOKEN, NUMBER, ...rest];
    return [...(kept.tokens ? [''] : [BOT, APP]), '', ...rest];
  }

  /** The conversation of one chat service on a machine, still to be held. */
  type Run = {
    /** The command of that conversation, as a person runs it. */
    command: string;
    /** The machine, the person at its terminal, and what the conversation asks of its chat service. */
    m: SlackRun | DiscordRun;
    /** Holds the conversation. `meanwhile` happens while the pairing waits: step 1 has looked at the machine by then. */
    start(meanwhile?: () => void): Promise<InitResult>;
  };

  /**
   * The conversation of a chat service on a home, with a person who answers every question it
   * could ask there.
   */
  function conversation(service: ChatServiceName, home: string, force: boolean): Run {
    const files = filesOf(home);
    const answers = typed(service, { tokens: existsSync(files.slack), credential: existsSync(files.agent) });
    const command = `${service === 'slack' ? 'init' : 'init --discord'}${force ? ' --force' : ''}`;
    if (service === 'slack') {
      const m = slackRun(home, { answers, force });
      // Where `agent.env` holds no credential the conversation offers the import: here there is none to take.
      delete m.deps.importClaude;
      return {
        command,
        m,
        start(meanwhile = () => {}) {
          m.deps.pair = async (_tokens, _expected, _signal, listening) => {
            listening();
            meanwhile();
            return { userId: SLACK_OWNER };
          };
          return runInit(m.deps);
        },
      };
    }
    const m = discordRun(home, { answers, force });
    delete m.deps.importClaude;
    return {
      command,
      m,
      start(meanwhile = () => {}) {
        m.deps.pair = async (_token, _expected, _signal, listening) => {
          listening();
          meanwhile();
          return theOwner;
        };
        return runDiscordInit(m.deps);
      },
    };
  }

  it('the files of these tests name the sections of both, as JSON or in a text that is no JSON, and the daemon starts with none of them', () => {
    assert.equal(new Set(UNREADABLE.map(([, text]) => text)).size, UNREADABLE.length);
    for (const [what, text] of BROKEN) {
      const home = machineOfBoth(text);
      const { config } = filesOf(home);
      assert.deepEqual(chatServicesOfFile(config), ['slack', 'discord'], what);
      assert.throws(() => readConfigFile(config, { home }, CHAT_SERVICES), ConfigError, what);
    }
    for (const [what, text] of NO_JSON) {
      const home = machineOfBoth(text);
      const { config } = filesOf(home);
      // What is no JSON holds no section a reader of JSON could tell: its text names them.
      assert.deepEqual(chatServicesOfFile(config), [], what);
      assert.throws(() => JSON.parse(text.replace(/^\uFEFF/, '')), SyntaxError, what);
      assert.match(text, /"slack"\s*:/, what);
      assert.match(text, /"discord"\s*:/, what);
      assert.throws(
        () => readConfigFile(config, { home }, CHAT_SERVICES),
        (error: unknown) => error instanceof ConfigError && /is not valid JSON/.test(error.message),
        what,
      );
    }
  });

  it(
    'either conversation, with force as without, says the one line, asks nothing of the person and nothing of its chat service, changes nothing, not even the mode of the configuration directory, and ends as failed',
    LIMIT,
    async () => {
      for (const [what, text] of UNREADABLE) {
        for (const service of CHAT_SERVICES) {
          for (const force of [false, true]) {
            const { command, m, start } = conversation(service, machineOfBoth(text), force);
            // A directory others can enter, as a hand left it: a run that goes on closes it.
            chmodSync(m.files.dir, 0o755);
            const before = snapshot(m.home);

            const result = await start();

            assert.deepEqual(result, { outcome: 'failed' }, `${what}: ${command}`);
            assert.deepEqual(m.shown, [LINES.bothUnreadable], `${what}: ${command}`);
            assert.deepEqual([m.asked, m.calls, m.timers], [[], [], []], `${what}: ${command}`);
            assert.deepEqual(snapshot(m.home), before, `${what}: ${command}`);
            assert.equal(before['/.config/slack-agent-bridge'], 'directory 755', `${what}: ${command}`);
          }
        }
      }
    },
  );

  it(
    'removeChatService refuses with the same line, whichever chat service it is to take away, and changes nothing',
    LIMIT,
    () => {
      for (const [what, text] of UNREADABLE) {
        for (const service of CHAT_SERVICES) {
          const home = machineOfBoth(text);
          const before = snapshot(home);

          const result = removeChatService(home, service);

          assert.deepEqual(
            result,
            { outcome: 'refused', lines: [LINES.bothUnreadable] },
            `${what}: ${service}`,
          );
          assert.deepEqual(snapshot(home), before, `${what}: ${service}`);
        }
      }
    },
  );

  it('the line says that the config.json of this machine holds the entries of both and cannot be read as a configuration, and that nothing was changed, names doctor for what is wrong, and says to run again once that is repaired: one line, and no command of init in it', () => {
    const line = LINES.bothUnreadable;
    assertNothingSecret([line]);
    // It speaks of what the file holds, which is so of every such file, and not of what the
    // machine is used for, which a file that is no JSON lets nobody know.
    assert.match(line, /^Slack과 Discord 항목이 함께 있는 이 머신의 config\.json을 설정으로 읽을 수 없어 /);
    assert.doesNotMatch(line, /함께 쓰는/);
    assert.match(line, /아무것도 바꾸지 않았습니다\. /);
    assert.match(line, /doctor 명령으로 원인을 확인해 고친 뒤 다시 실행해 주세요\.$/);
    // It names no command that would start the machine over, and none of either conversation:
    // the command to run again is the one that was run.
    assert.doesNotMatch(line, /init|--force|--remove|--discord/);
  });

  it(
    'such a file that came to stand there while the person was answering is not replaced, with force as without: the same line, said once, and no file is written',
    LIMIT,
    async () => {
      const [, broken = ''] = BROKEN[0] ?? [];
      const [, noJson = ''] = NO_JSON[0] ?? [];
      for (const text of [broken, noJson]) {
        for (const service of CHAT_SERVICES) {
          for (const force of [false, true]) {
            const { command, m, start } = conversation(service, machineOf(undefined), force);

            const result = await start(() => place(m.files.config, text, 0o644));

            assert.deepEqual(result, { outcome: 'failed' }, command);
            assert.equal(m.unasked(), 0, `${command}: the whole conversation was held`);
            assert.equal(m.shown.at(-1), LINES.bothUnreadable, command);
            assert.equal(m.shown.filter((line) => line === LINES.bothUnreadable).length, 1, command);
            assert.deepEqual(readdirSync(m.files.dir), ['config.json'], command);
            assert.equal(readFileSync(m.files.config, 'utf8'), text, command);
            assert.equal(modeOf(m.files.config), '644', command);
          }
        }
      }
    },
  );

  it(
    'with force, a configuration of both that the daemon starts with and that came to stand there while the person was answering is not replaced either: the run says that the configuration has changed, and writes no file',
    LIMIT,
    async () => {
      for (const service of CHAT_SERVICES) {
        // What the run found at its start: no configuration, and one of its own chat service alone.
        const found: readonly (() => string)[] = [
          () => machineOf(undefined),
          service === 'slack' ? slackMachine : discordMachine,
        ];
        for (const home of found) {
          const { command, m, start } = conversation(service, home(), true);
          let before: Record<string, string> = {};

          const result = await start(() => {
            place(m.files.config, OF_BOTH, 0o644);
            before = snapshot(m.home);
          });

          assert.deepEqual(result, { outcome: 'failed' }, command);
          assert.equal(m.unasked(), 0, `${command}: the whole conversation was held`);
          assert.deepEqual(m.shown.slice(-2), [LINES.changed, LINES.nothingWritten], command);
          // But for the directory of the project, which the conversation makes when it is named,
          // the machine is as it was when the configuration came to stand there.
          const { '/agent-scratch': made, ...after } = snapshot(m.home);
          assert.equal(made, 'directory 700', command);
          assert.deepEqual(after, before, command);
          assert.equal(readFileSync(m.files.config, 'utf8'), OF_BOTH, command);
        }
      }
    },
  );

  it(
    'a configuration that names one chat service and cannot be read is no such file, also where it names the other inside a text and where it is no JSON: without force the machine is set up, with force it is started over as on every machine, and the removal refuses in its own words',
    LIMIT,
    async () => {
      /** Takes a comma out of a configuration, behind its first project: what is left is no JSON. */
      const withoutAComma = (text: string): string =>
        text.replace('{ "path": "~/notes" },', '{ "path": "~/notes" }');
      const ONE: readonly (readonly [what: string, text: string, services: readonly ChatServiceName[]])[] = [
        [
          'Slack and a key the bridge does not know',
          configOf({ slack: OLD_SLACK, colour: 'blue' }),
          ['slack'],
        ],
        [
          'Discord and a slip in the path of one project',
          OF_DISCORD.replace('"path": "~/site"', '"path": "site"'),
          ['discord'],
        ],
        [
          'Slack, and a key the bridge does not know whose text holds a section of Discord',
          configOf({ slack: OLD_SLACK, note: `"discord": ${JSON.stringify(OLD_DISCORD)}` }),
          ['slack'],
        ],
        [
          'Discord, a project under the alias slack, and a key the bridge does not know',
          configOf({ discord: OLD_DISCORD, colour: 'blue' }).replaceAll('"notes"', '"slack"'),
          ['discord'],
        ],
        ['Slack and a missing comma', withoutAComma(OF_SLACK), ['slack']],
        [
          'half a file of both, cut before it names Discord',
          OF_BOTH.slice(0, OF_BOTH.indexOf('"discord"')),
          CHAT_SERVICES,
        ],
        [
          'Slack, a missing comma, and a machine that is named discord',
          withoutAComma(configOf({ slack: OLD_SLACK }, 'discord')),
          ['slack'],
        ],
        [
          'Discord, a missing comma, and a key whose text holds a section of Slack',
          withoutAComma(configOf({ discord: OLD_DISCORD, note: `"slack": ${JSON.stringify(OLD_SLACK)}` })),
          ['discord'],
        ],
        [
          'Slack, a missing comma, and a line behind two slashes that speaks of Discord',
          withoutAComma(OF_SLACK).replace('    "defaults"', '    // discord: later\n    "defaults"'),
          ['slack'],
        ],
      ];
      for (const [what, text, services] of ONE) {
        const looked = machineOf(text, services);
        assert.ok(chatServicesOfFile(filesOf(looked).config).length < 2, what);
        assert.throws(
          () => readConfigFile(filesOf(looked).config, { home: looked }, CHAT_SERVICES),
          ConfigError,
          what,
        );
        for (const service of CHAT_SERVICES) {
          const without = conversation(service, machineOf(text, services), false);
          const before = snapshot(without.m.home);
          assert.deepEqual(
            await without.start(),
            { outcome: 'already_configured' },
            `${what}: ${without.command}`,
          );
          assert.equal(without.m.shown.length, 2, `${what}: ${without.command}`);
          assert.equal(without.m.shown[0], LINES.configured, `${what}: ${without.command}`);
          assert.match(without.m.shown[1] ?? '', /--force를 실행하세요\.$/, `${what}: ${without.command}`);
          assert.deepEqual(snapshot(without.m.home), before, `${what}: ${without.command}`);

          const forced = conversation(service, machineOf(text, services), true);
          const result = await forced.start();
          assert.equal(result.outcome, 'configured', `${what}: ${forced.command}`);
          assert.equal(forced.m.unasked(), 0, `${what}: ${forced.command}`);
          assert.equal(forced.m.shown.includes(LINES.bothUnreadable), false, `${what}: ${forced.command}`);
          assert.equal(readFileSync(forced.m.files.backup, 'utf8'), text, `${what}: ${forced.command}`);
          assert.deepEqual(
            Object.keys(JSON.parse(readFileSync(forced.m.files.config, 'utf8'))),
            ['machine', service, 'defaults', 'projects', 'agents'],
            `${what}: ${forced.command}`,
          );

          assert.deepEqual(
            removeChatService(machineOf(text, services), service),
            { outcome: 'refused', lines: [LINES.unreadable] },
            `${what}: the removal of ${service}`,
          );
        }
      }
    },
  );

  it(
    'a file that is no JSON names a section wherever its text holds the name of that section as the name of a member: a configuration of Slack alone that holds a project under the alias discord and lost a comma is left as it is as well, and is started over as every machine of one once it is JSON again',
    LIMIT,
    async () => {
      const ofSlack = OF_SLACK.replaceAll('"notes"', '"discord"');
      const withoutItsComma = ofSlack.replace('{ "path": "~/notes" },', '{ "path": "~/notes" }');
      {
        const home = machineOf(ofSlack, ['slack']);
        const read = readConfigFile(filesOf(home).config, { home }, CHAT_SERVICES);
        assert.deepEqual(
          [Object.hasOwn(read, 'discord'), Object.keys(read.projects)],
          [false, ['discord', 'site']],
        );
        assert.throws(() => JSON.parse(withoutItsComma), SyntaxError);
      }
      for (const service of CHAT_SERVICES) {
        for (const force of [false, true]) {
          const { command, m, start } = conversation(service, machineOf(withoutItsComma, ['slack']), force);
          const before = snapshot(m.home);

          assert.deepEqual(await start(), { outcome: 'failed' }, command);

          assert.deepEqual(m.shown, [LINES.bothUnreadable], command);
          assert.deepEqual([m.asked, m.calls], [[], []], command);
          assert.deepEqual(snapshot(m.home), before, command);
        }
        assert.deepEqual(
          removeChatService(machineOf(withoutItsComma, ['slack']), service),
          { outcome: 'refused', lines: [LINES.bothUnreadable] },
          `the removal of ${service}`,
        );
      }

      // With its comma the file is JSON, and names what its object holds: Slack alone.
      const forced = conversation('slack', machineOf(ofSlack, ['slack']), true);
      assert.equal((await forced.start()).outcome, 'configured');
      assert.equal(readFileSync(forced.m.files.backup, 'utf8'), ofSlack);
      assert.equal(forced.m.shown.includes(LINES.bothUnreadable), false);
    },
  );
});

// ----------------------------------------------------------------------------- starting one over

describe('runInit with force on a machine of both: starts Slack over and leaves Discord', () => {
  it(
    'asks what Slack needs, the tokens of slack.env to keep among it, and nothing the machine has answered',
    LIMIT,
    async () => {
      const kept = slackRun(machineOfBoth(), { answers: [''], force: true });
      assert.equal((await runInit(kept.deps)).outcome, 'configured');
      assert.deepEqual(
        kept.asked.map(({ question, fallback }) => [question, fallback]),
        [[LINES.keepTokens, 'y']],
      );

      const typed = slackRun(machineOfBoth(), { answers: ['n', ...FOR_SLACK], force: true });
      assert.equal((await runInit(typed.deps)).outcome, 'configured');
      assert.deepEqual(
        typed.asked.map(({ question }) => question),
        [LINES.keepTokens, LINES.botToken, LINES.appToken],
      );
    },
  );

  it('says what it does first, and ends with doctor and service start', LIMIT, async () => {
    const m = slackRun(machineOfBoth(), { answers: ['n', ...FOR_SLACK], force: true });

    await runInit(m.deps);

    assert.deepEqual(m.shown, [
      LINES.slackOver,
      `${LINES.keepTokens} [y]`,
      LINES.botToken,
      LINES.appToken,
      LINES.askingSlack,
      LINES.slackConfirmed,
      LINES.slackPairing,
      LINES.slackConnecting,
      LINES.waiting,
      LINES.sendCode,
      LINES.slackPaired,
      LINES.written(['slack.env', 'config.json']),
      LINES.backedUp,
      LINES.nextDoctor,
      LINES.nextStart,
    ]);
    assertNothingSecret(m.shown);
  });

  it(
    'replaces slack.env and the section of Slack where it stands, keeps the configuration as it was as config.json.bak, and touches nothing of Discord nor any other file',
    LIMIT,
    async () => {
      // The owner keeps the section of Discord first: it stays first.
      const text = configOf({ discord: OLD_DISCORD, slack: OLD_SLACK });
      const m = slackRun(machineOfBoth(text), { answers: ['n', ...FOR_SLACK], force: true });
      const before = snapshot(m.home);

      const result = await runInit(m.deps);

      assert.deepEqual(result, { outcome: 'configured', files: [m.files.slack, m.files.config] });
      assert.deepEqual(snapshot(m.home), {
        ...before,
        '/.config/slack-agent-bridge/slack.env': `file 600 SLACK_BOT_TOKEN=${BOT}\nSLACK_APP_TOKEN=${APP}\n`,
        '/.config/slack-agent-bridge/config.json': `file 600 ${written({ discord: OLD_DISCORD, slack: NEW_SLACK })}`,
        '/.config/slack-agent-bridge/config.json.bak': `file 644 ${text}`,
      });
      const now = readConfigFile(m.files.config, { home: m.home }, CHAT_SERVICES);
      const was = readConfigFile(m.files.backup, { home: m.home }, CHAT_SERVICES);
      // The section is the one of this conversation: what the old one held beyond it is in the backup.
      assert.deepEqual(now, { ...was, slack: { ...NEW_SLACK, logChannelId: null } });
    },
  );

  it('cancels with the machine as it was when the input ends, at whichever question', LIMIT, async () => {
    const answers = ['n', ...FOR_SLACK];
    for (let given = 0; given < answers.length; given += 1) {
      const m = slackRun(machineOfBoth(), { answers: answers.slice(0, given), force: true });
      const before = snapshot(m.home);

      assert.deepEqual(await runInit(m.deps), { outcome: 'cancelled' }, `after ${given} answers`);
      assert.deepEqual(snapshot(m.home), before, `after ${given} answers`);
    }
  });
});

describe('runDiscordInit with force on a machine of both: starts Discord over and leaves Slack', () => {
  it(
    'asks what Discord needs and nothing the machine has answered, says what it does first, and ends with doctor and service start',
    LIMIT,
    async () => {
      const m = discordRun(machineOfBoth(), { answers: FOR_DISCORD, force: true });

      assert.equal((await runDiscordInit(m.deps)).outcome, 'configured');

      assert.deepEqual(m.shown, [
        LINES.discordOver,
        LINES.token,
        LINES.askingDiscord,
        LINES.discordConfirmed,
        LINES.server,
        LINES.discordPairing,
        LINES.discordConnecting,
        LINES.waiting,
        LINES.writeCode,
        LINES.writer,
        LINES.isOwner,
        LINES.discordPaired,
        LINES.proving,
        LINES.proved,
        LINES.written(['discord.env', 'config.json']),
        LINES.backedUp,
        LINES.nextDoctor,
        LINES.nextStart,
      ]);
      assertNothingSecret(m.shown);
    },
  );

  it(
    'replaces discord.env and the section of Discord where it stands, keeps the configuration as it was as config.json.bak, and touches nothing of Slack nor any other file',
    LIMIT,
    async () => {
      const m = discordRun(machineOfBoth(), { answers: FOR_DISCORD, force: true });
      const before = snapshot(m.home);

      const result = await runDiscordInit(m.deps);

      assert.deepEqual(result, { outcome: 'configured', files: [m.files.discord, m.files.config] });
      assert.deepEqual(snapshot(m.home), {
        ...before,
        '/.config/slack-agent-bridge/discord.env': `file 600 DISCORD_BOT_TOKEN=${TOKEN}\n`,
        '/.config/slack-agent-bridge/config.json': `file 600 ${written({ slack: OLD_SLACK, discord: NEW_DISCORD })}`,
        '/.config/slack-agent-bridge/config.json.bak': `file 644 ${OF_BOTH}`,
      });
      assert.deepEqual(m.proved[0]?.said, { threadName: THREAD_NAME, text: channelLine('studio') });
    },
  );

  it(
    'names the command with --force where the person says that the account is not the owner, and leaves the machine as it was',
    LIMIT,
    async () => {
      const m = discordRun(machineOfBoth(), { answers: [TOKEN, 'n'], force: true });
      const before = snapshot(m.home);

      assert.deepEqual(await runDiscordInit(m.deps), { outcome: 'failed' });

      assert.deepEqual(m.shown.slice(-3), [LINES.notOwner, LINES.pairAgainWithForce, LINES.nothingWritten]);
      assert.deepEqual(snapshot(m.home), before);
    },
  );

  it(
    'with force a configuration of both that breaks a rule is not started over for the one chat service of the conversation: no question is asked, and the section of Slack, the name, the projects and the limits stay in config.json, which no backup stands beside',
    LIMIT,
    async () => {
      const text = configOf({ slack: OLD_SLACK, discord: OLD_DISCORD, colour: 'blue' });
      // A person who would answer every question of a machine that is started over.
      const m = discordRun(machineOfBoth(text), {
        answers: ['', TOKEN, NUMBER, '', '', 'a-model', '', ''],
        force: true,
      });
      const before = snapshot(m.home);

      assert.deepEqual(await runDiscordInit(m.deps), { outcome: 'failed' });

      assert.deepEqual(m.shown, [LINES.bothUnreadable]);
      assert.deepEqual([m.asked, m.calls], [[], []]);
      assert.equal(readFileSync(m.files.config, 'utf8'), text);
      assert.equal(existsSync(m.files.backup), false);
      assert.deepEqual(snapshot(m.home), before);
    },
  );
});

// ----------------------------------------------------------------------------- a write that fails

describe('a run that adds or starts one chat service over, when a file cannot take its place', () => {
  /** A directory with something in it: nothing can be renamed over it. */
  function block(path: string): void {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'in the way'), 'x');
  }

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

  /** A pairing of Discord during which something happens to the machine: step 1 has looked at it by then. */
  const meanwhile =
    (change: () => void): DiscordInitDeps['pair'] =>
    async (_token, _expected, _signal, listening) => {
      listening();
      change();
      return theOwner;
    };

  it(
    'prepares every file before the first takes its place: one that cannot be prepared changes nothing',
    LIMIT,
    async () => {
      for (const name of ['discord.env', 'config.json']) {
        const m = discordRun(slackMachine(), { answers: FOR_DISCORD });
        block(join(m.files.dir, `${name}.tmp`));
        const before = snapshot(m.home);

        const result = await runDiscordInit(m.deps);

        assert.deepEqual(result, { outcome: 'failed' }, name);
        assert.match(m.shown.at(-2) ?? '', /^설정 파일을 쓰지 못했습니다 \([A-Z_]+\)\.$/, name);
        assert.equal(m.shown.at(-1), LINES.nothingWritten, name);
        assert.deepEqual(snapshot(m.home), before, name);
      }
    },
  );

  it('writes nothing when the configuration as it was cannot be kept as config.json.bak', LIMIT, async () => {
    const m = discordRun(slackMachine(), { answers: FOR_DISCORD });
    block(m.files.backup);
    const before = snapshot(m.home);

    const result = await runDiscordInit(m.deps);

    assert.deepEqual(result, { outcome: 'failed' });
    assert.equal(m.shown.at(-1), LINES.nothingWritten);
    assert.deepEqual(snapshot(m.home), before);
  });

  it(
    'puts the configuration back where it was when the secrets file cannot take its place: the machine is as it was',
    LIMIT,
    async () => {
      const m: DiscordRun = discordRun(slackMachine(), {
        answers: FOR_DISCORD,
        pair: meanwhile(() => block(m.files.discord)),
      });
      place(m.files.backup, EARLIER);
      const before = snapshot(m.home);

      const result = await runDiscordInit(m.deps);

      assert.deepEqual(result, { outcome: 'failed' });
      assert.match(m.shown.at(-2) ?? '', /^설정 파일을 쓰지 못했습니다/);
      assert.equal(m.shown.at(-1), LINES.nothingWritten);
      // But for what came to stand in the way, the machine is as it was: its configuration under
      // its name, and the backup of the earlier run under its own.
      rmSync(m.files.discord, { recursive: true });
      assert.deepEqual(snapshot(m.home), before);
      assert.equal(readFileSync(m.files.backup, 'utf8'), EARLIER);
    },
  );

  it(
    'puts the configuration back where it was when config.json cannot take its place, and says what is where: the new secrets file, the configuration as it was, and the command to run again',
    LIMIT,
    async () => {
      const rows: readonly (readonly [command: string, force: boolean, home: () => string, was: string])[] = [
        ['init --discord', false, slackMachine, OF_SLACK],
        ['init --discord --force', true, machineOfBoth, OF_BOTH],
      ];
      for (const [command, force, home, was] of rows) {
        const m = discordRun(home(), { answers: FOR_DISCORD, force });
        place(m.files.backup, EARLIER);
        const before = snapshot(m.home);
        failRenames((from, to) => from.endsWith('config.json.tmp') && to.endsWith('config.json'));

        const result = await runDiscordInit(m.deps);
        restoreFs();

        assert.deepEqual(result, { outcome: 'failed' }, command);
        assert.deepEqual(m.shown.slice(-3), [
          LINES.notWritten('EACCES'),
          LINES.keptAsItWas('discord.env'),
          LINES.runAgain(command),
        ]);
        assert.deepEqual(
          snapshot(m.home),
          { ...before, '/.config/slack-agent-bridge/discord.env': `file 600 DISCORD_BOT_TOKEN=${TOKEN}\n` },
          command,
        );
        assert.equal(readFileSync(m.files.config, 'utf8'), was, command);
        assert.equal(
          m.shown.some((line) => /doctor/.test(line)),
          false,
          command,
        );
      }
    },
  );

  it(
    'says exactly what is where when the configuration cannot be put back either: config.json.bak holds it, there is no config.json, and the line says how to put it back',
    LIMIT,
    async () => {
      const m = discordRun(slackMachine(), { answers: FOR_DISCORD });
      const before = snapshot(m.home);
      failRenames((_from, to) => to.endsWith('config.json'));

      const result = await runDiscordInit(m.deps);
      restoreFs();

      assert.deepEqual(result, { outcome: 'failed' });
      assert.deepEqual(m.shown.slice(-4), [
        LINES.notWritten('EACCES'),
        LINES.secretsPlaced('discord.env'),
        LINES.configAside,
        LINES.putBack('init --discord'),
      ]);
      const { '/.config/slack-agent-bridge/config.json': config, ...rest } = before;
      assert.deepEqual(snapshot(m.home), {
        ...rest,
        '/.config/slack-agent-bridge/config.json.bak': config,
        '/.config/slack-agent-bridge/discord.env': `file 600 DISCORD_BOT_TOKEN=${TOKEN}\n`,
      });
    },
  );

  it(
    'says where the backup of an earlier run is when it could not go back under its name: beside the configuration that could not be put back, and beside the one that could',
    LIMIT,
    async () => {
      // The configuration cannot be put back: it keeps the name of the backup, and the earlier one stays aside.
      const aside = discordRun(slackMachine(), { answers: FOR_DISCORD });
      place(aside.files.backup, EARLIER);
      failRenames((_from, to) => to.endsWith('config.json'));
      assert.deepEqual(await runDiscordInit(aside.deps), { outcome: 'failed' });
      restoreFs();
      assert.deepEqual(aside.shown.slice(-5), [
        LINES.notWritten('EACCES'),
        LINES.secretsPlaced('discord.env'),
        LINES.configAside,
        LINES.earlierAside,
        LINES.putBack('init --discord'),
      ]);
      assert.equal(readFileSync(aside.files.backup, 'utf8'), OF_SLACK);
      assert.equal(readFileSync(`${aside.files.backup}.old`, 'utf8'), EARLIER);
      assert.equal(existsSync(aside.files.config), false);

      // The configuration is put back, and the earlier backup cannot follow it.
      const back = discordRun(slackMachine(), { answers: FOR_DISCORD });
      place(back.files.backup, EARLIER);
      failRenames(
        (from, to) =>
          (from.endsWith('config.json.tmp') && to.endsWith('config.json')) ||
          (from.endsWith('config.json.bak.old') && to.endsWith('config.json.bak')),
      );
      assert.deepEqual(await runDiscordInit(back.deps), { outcome: 'failed' });
      restoreFs();
      assert.deepEqual(back.shown.slice(-4), [
        LINES.notWritten('EACCES'),
        LINES.keptAsItWas('discord.env'),
        LINES.earlierAside,
        LINES.runAgain('init --discord'),
      ]);
      assert.equal(readFileSync(back.files.config, 'utf8'), OF_SLACK);
      assert.equal(readFileSync(`${back.files.backup}.old`, 'utf8'), EARLIER);
      assert.equal(existsSync(back.files.backup), false);
    },
  );

  it(
    'where the tokens were kept and config.json alone is written, a write that fails leaves the machine as it was, or says where the configuration is',
    LIMIT,
    async () => {
      const restored = slackRun(machineOfBoth(), { answers: [''], force: true });
      const before = snapshot(restored.home);
      failRenames((from, to) => from.endsWith('config.json.tmp') && to.endsWith('config.json'));
      assert.deepEqual(await runInit(restored.deps), { outcome: 'failed' });
      restoreFs();
      assert.deepEqual(restored.shown.slice(-2), [LINES.notWritten('EACCES'), LINES.nothingWritten]);
      assert.deepEqual(snapshot(restored.home), before);

      const aside = slackRun(machineOfBoth(), { answers: [''], force: true });
      failRenames((_from, to) => to.endsWith('config.json'));
      assert.deepEqual(await runInit(aside.deps), { outcome: 'failed' });
      restoreFs();
      assert.deepEqual(aside.shown.slice(-3), [
        LINES.notWritten('EACCES'),
        LINES.configAside,
        LINES.putBack('init --force'),
      ]);
      assert.equal(readFileSync(aside.files.backup, 'utf8'), OF_BOTH);
      assert.equal(existsSync(aside.files.config), false);
    },
  );

  it(
    'writes nothing over a configuration that changed while the person was answering: what the run decided, it decided for the one it read',
    LIMIT,
    async () => {
      const changes: readonly (readonly [what: string, change: (files: Files) => void])[] = [
        [
          'a project was registered meanwhile',
          (files) => place(files.config, OF_SLACK.replace('"~/notes"', '"~/notes-2"'), 0o644),
        ],
        [
          'the same configuration was laid out anew',
          (files) => place(files.config, written({ slack: OLD_SLACK }), 0o644),
        ],
        ['the other chat service was added meanwhile', (files) => place(files.config, OF_BOTH, 0o644)],
        ['the configuration is gone', (files) => rmSync(files.config)],
        [
          'a directory stands in its place',
          (files) => {
            rmSync(files.config);
            mkdirSync(files.config);
          },
        ],
      ];
      for (const [what, change] of changes) {
        const m: DiscordRun = discordRun(slackMachine(), {
          answers: FOR_DISCORD,
          pair: meanwhile(() => change(m.files)),
        });
        let after: Record<string, string> = {};
        m.deps.prove = async () => {
          after = snapshot(m.home);
          return { ok: true };
        };

        const result = await runDiscordInit(m.deps);

        assert.deepEqual(result, { outcome: 'failed' }, what);
        assert.deepEqual(m.shown.slice(-2), [LINES.changed, LINES.nothingWritten], what);
        assert.deepEqual(snapshot(m.home), after, what);
      }
    },
  );

  it('never rejects, whatever fails around it', LIMIT, async () => {
    const boom = (): never => {
      throw new Error(`it broke, and the token was ${TOKEN}`);
    };
    const broken: readonly (readonly [what: string, change: (m: DiscordRun) => void])[] = [
      ['a terminal that cannot be written to', (m) => (m.deps.prompter.say = boom)],
      ['no pairing code', (m) => (m.deps.pairingCode = boom)],
      ['no timer', (m) => (m.deps.after = boom)],
      ['a pairing that throws at once', (m) => (m.deps.pair = boom)],
      ['a proof that throws', (m) => (m.deps.prove = boom)],
    ];
    for (const [what, change] of broken) {
      const m = discordRun(slackMachine(), { answers: FOR_DISCORD });
      change(m);
      const before = snapshot(m.home);

      const result: InitResult = await runDiscordInit(m.deps);

      assert.deepEqual(result, { outcome: 'failed' }, what);
      assert.deepEqual(snapshot(m.home), before, what);
      assertNothingSecret(m.shown);
    }
  });
});

// ----------------------------------------------------------------------------- taking one away

describe('removeChatService: takes one chat service away from a machine of both', () => {
  const others: Readonly<Record<ChatServiceName, ChatServiceName>> = { slack: 'discord', discord: 'slack' };
  const sections = { slack: OLD_SLACK, discord: OLD_DISCORD };
  const secretsFile = (service: ChatServiceName): string => `${service}.env`;

  for (const service of CHAT_SERVICES) {
    const other = others[service];

    it(
      `${service}: takes the section out of config.json, keeps the configuration as it was as config.json.bak, and touches no other file: the secrets file stays where it is`,
      LIMIT,
      () => {
        const home = machineOfBoth();
        const files = filesOf(home);
        const before = snapshot(home);

        const result = removeChatService(home, service);

        assert.equal(result.outcome, 'removed');
        assert.deepEqual(snapshot(home), {
          ...before,
          '/.config/slack-agent-bridge/config.json': `file 600 ${written({ [other]: sections[other] })}`,
          '/.config/slack-agent-bridge/config.json.bak': `file 644 ${OF_BOTH}`,
        });
        // What is left is a machine of the other chat service, with everything else as it was.
        const was = readConfigFile(files.backup, { home }, CHAT_SERVICES);
        const now: Record<string, unknown> = readConfigFile(files.config, { home }, CHAT_SERVICES);
        const { [service]: taken, ...rest } = was as Record<string, unknown>;
        assert.ok(taken !== undefined);
        assert.deepEqual(now, rest);
        assert.deepEqual(readConfigFile(files.config, { home }, [other]), now);
      },
    );

    it(
      `${service}: says first what becomes of what the chat service left, then what was done, that the secrets file stays and how to delete it, and what to run next`,
      LIMIT,
      () => {
        const result = removeChatService(machineOfBoth(), service);

        assert.deepEqual(result, {
          outcome: 'removed',
          lines: [
            LINES.givenUp(service),
            LINES.threadsKept(service),
            LINES.removed(service),
            LINES.backedUp,
            LINES.secretsLeft(secretsFile(service)),
            LINES.nextDoctor,
            LINES.nextStart,
          ],
        });
        assertNothingSecret(result.lines);
        assert.match(
          result.lines[4] ?? '',
          new RegExp(`rm ~/\\.config/slack-agent-bridge/${service}\\.env `),
        );
      },
    );

    it(`${service}: says nothing of a secrets file that is not there`, LIMIT, () => {
      const home = machineOfBoth();
      rmSync(join(filesOf(home).dir, secretsFile(service)));

      const result = removeChatService(home, service);

      assert.deepEqual(result.lines, [
        LINES.givenUp(service),
        LINES.threadsKept(service),
        LINES.removed(service),
        LINES.backedUp,
        LINES.nextDoctor,
        LINES.nextStart,
      ]);
    });

    it(
      `${service}: keeps every other key as the file has it, in its order, where the owner laid the file out by hand`,
      LIMIT,
      () => {
        const home = machineOfBoth(configOf({ discord: OLD_DISCORD, slack: OLD_SLACK }));
        const files = filesOf(home);
        const was = JSON.parse(readFileSync(files.config, 'utf8')) as Record<string, unknown>;

        assert.equal(removeChatService(home, service).outcome, 'removed');

        const now = JSON.parse(readFileSync(files.config, 'utf8')) as Record<string, unknown>;
        assert.deepEqual(
          Object.keys(now),
          Object.keys(was).filter((key) => key !== service),
        );
        for (const key of Object.keys(now)) assert.deepEqual(now[key], was[key], key);
      },
    );

    it(
      `${service}: refuses to take the only chat service of a machine away, and changes nothing`,
      LIMIT,
      () => {
        const home = service === 'slack' ? slackMachine() : discordMachine();
        const before = snapshot(home);

        const result = removeChatService(home, service);

        assert.deepEqual(result, { outcome: 'refused', lines: [LINES.onlyService(service)] });
        assert.deepEqual(snapshot(home), before);
      },
    );

    it(`${service}: refuses on a machine that is not set up for it, and changes nothing`, LIMIT, () => {
      const home = service === 'slack' ? discordMachine() : slackMachine();
      const before = snapshot(home);

      const result = removeChatService(home, service);

      assert.deepEqual(result, { outcome: 'refused', lines: [LINES.notConfigured(service)] });
      assert.deepEqual(snapshot(home), before);
    });

    it(`${service}: refuses on a machine without a configuration, and makes nothing there`, LIMIT, () => {
      const home = machineOf(undefined);

      const result = removeChatService(home, service);

      assert.deepEqual(result, { outcome: 'refused', lines: [LINES.notSetUp] });
      assert.deepEqual(readdirSync(home), []);
    });

    it(
      `${service}: refuses where config.json cannot be read as a configuration, names doctor, and changes nothing: in the line every form of init has for such a file where it names the sections of both, and in a line of its own where it does not`,
      LIMIT,
      () => {
        const unreadable: readonly (readonly [what: string, make: (files: Files) => void, says: string])[] = [
          [
            'what is no JSON, and names both sections in its text',
            (files) => place(files.config, OF_BOTH.slice(0, -30)),
            LINES.bothUnreadable,
          ],
          [
            'what is no JSON, and names the section of this chat service alone in its text',
            (files) => place(files.config, configOf({ [service]: sections[service] }).slice(0, -30)),
            LINES.unreadable,
          ],
          ['a file that holds nothing', (files) => place(files.config, ''), LINES.unreadable],
          [
            'both sections and a key the bridge does not know',
            (files) => place(files.config, configOf({ ...sections, colour: 'blue' })),
            LINES.bothUnreadable,
          ],
          [
            'both sections, one of which names nothing',
            (files) => place(files.config, configOf({ ...sections, [service]: {} })),
            LINES.bothUnreadable,
          ],
          [
            'the section of this chat service alone, and a key the bridge does not know',
            (files) => place(files.config, configOf({ [service]: sections[service], colour: 'blue' })),
            LINES.unreadable,
          ],
          ['neither section', (files) => place(files.config, configOf({})), LINES.unreadable],
          [
            'a directory',
            (files) => {
              rmSync(files.config);
              mkdirSync(files.config);
            },
            LINES.unreadable,
          ],
          [
            'a link that leads nowhere',
            (files) => {
              rmSync(files.config);
              symlinkSync(join(files.dir, 'nowhere'), files.config);
            },
            LINES.unreadable,
          ],
        ];
        for (const [what, make, says] of unreadable) {
          const home = machineOfBoth();
          make(filesOf(home));
          const before = snapshot(home);

          const result = removeChatService(home, service);

          assert.deepEqual(result, { outcome: 'refused', lines: [says] }, what);
          assert.match(says, /doctor 명령으로 원인을 확인해 /, what);
          assert.deepEqual(snapshot(home), before, what);
        }
      },
    );
  }

  it('names the time a thread stays on record as the runner keeps it', LIMIT, () => {
    const days = SESSION_RETENTION_MS / (24 * 60 * 60 * 1000);
    for (const service of CHAT_SERVICES) {
      const { lines } = removeChatService(machineOfBoth(), service);
      assert.equal(lines[1]?.includes(`기록은 ${days}일 동안 남고`), true, lines[1]);
    }
  });

  it(
    'leaves the machine as it was when the new configuration cannot be prepared or the old one cannot be kept',
    LIMIT,
    () => {
      for (const name of ['config.json.tmp', 'config.json.bak']) {
        const home = machineOfBoth();
        const blocked = join(filesOf(home).dir, name);
        mkdirSync(blocked);
        writeFileSync(join(blocked, 'in the way'), 'x');
        const before = snapshot(home);

        const result = removeChatService(home, 'discord');

        assert.equal(result.outcome, 'refused', name);
        assert.match(result.lines[0] ?? '', /^설정 파일을 쓰지 못했습니다 \([A-Z_]+\)\.$/, name);
        assert.deepEqual(result.lines.slice(1), [LINES.nothingWritten], name);
        assert.deepEqual(snapshot(home), before, name);
      }
    },
  );

  it(
    'puts the configuration back when the new one cannot take its place, or says where it is and how to put it back',
    LIMIT,
    () => {
      const rename = fs.renameSync;
      const failing = (refuses: (from: string, to: string) => boolean): void => {
        mock.method(fs, 'renameSync', (from: string, to: string) => {
          if (refuses(from, to)) throw Object.assign(new Error('the rename is refused'), { code: 'EACCES' });
          rename(from, to);
        });
        syncBuiltinESMExports();
      };

      const restored = machineOfBoth();
      place(filesOf(restored).backup, EARLIER);
      const before = snapshot(restored);
      failing((from, to) => from.endsWith('config.json.tmp') && to.endsWith('config.json'));
      const back: RemoveResult = removeChatService(restored, 'slack');
      restoreFs();
      assert.deepEqual(back, {
        outcome: 'refused',
        lines: [LINES.notWritten('EACCES'), LINES.nothingWritten],
      });
      assert.deepEqual(snapshot(restored), before);

      const aside = machineOfBoth();
      failing((_from, to) => to.endsWith('config.json'));
      const left = removeChatService(aside, 'slack');
      restoreFs();
      assert.deepEqual(left, {
        outcome: 'failed',
        lines: [LINES.notWritten('EACCES'), LINES.configAside, LINES.putBack('init --remove')],
      });
      assert.equal(readFileSync(filesOf(aside).backup, 'utf8'), OF_BOTH);
      assert.equal(existsSync(filesOf(aside).config), false);

      const discord = machineOfBoth();
      failing((_from, to) => to.endsWith('config.json'));
      const named = removeChatService(discord, 'discord');
      restoreFs();
      assert.equal(named.lines.at(-1), LINES.putBack('init --discord --remove'));
    },
  );

  it(
    'says that the configuration directory cannot be entered where it cannot tell whether the machine is set up, and touches nothing',
    LIMIT,
    (t) => {
      if (process.getuid?.() === 0) {
        t.skip('the superuser can enter any directory');
        return;
      }
      const home = machineOfBoth();
      const { dir } = filesOf(home);
      chmodSync(dir, 0o000);

      const result = removeChatService(home, 'slack');

      chmodSync(dir, 0o700);
      assert.deepEqual(result, {
        outcome: 'refused',
        lines: ['설정 디렉터리(~/.config/slack-agent-bridge)에 접근할 수 없습니다 (EACCES).'],
      });
      assert.equal(readFileSync(filesOf(home).config, 'utf8'), OF_BOTH);
    },
  );

  it('never throws, whatever it is given for a home, and shows nothing of what failed', () => {
    for (const home of ['relative/home', '', '/'] as const) {
      const result = removeChatService(home, 'slack');
      assert.notEqual(result.outcome, 'removed', JSON.stringify(home));
      assert.equal(result.lines.length > 0, true);
      for (const line of result.lines) assert.match(line, /[가-힣]/);
    }
    const unknown = removeChatService(machineOfBoth(), 'matrix' as ChatServiceName);
    assert.notEqual(unknown.outcome, 'removed');
  });
});
