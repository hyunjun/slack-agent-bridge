/**
 * `init` and Discord. The conversation that sets a machine up for Discord (`runDiscordInit`):
 * what it asks and says in which order, what it makes of every answer of Discord, who becomes
 * the owner, what is proved before anything is written, what is written, and where the bot
 * token may never stand. And the conversation for Slack (`runInit`) on a machine whose
 * configuration names Discord: it adds Slack where the daemon starts with that configuration,
 * and with `force` it changes nothing and names the run that adds. A configuration that breaks
 * a rule, whichever chat services it names, is changed by neither conversation, with `force` as
 * without: both say that it cannot be read. Discord, the pairing and the proof
 * are stand-ins here; the real ones are held by `test/contract/discord-init-pairing.test.ts`.
 * What a conversation that adds asks, writes and keeps is held by
 * `test/unit/init-both.test.ts`, and everything else about `init` by `test/unit/init.test.ts`.
 */

import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, it } from 'node:test';

import type { ApplicationAnswer, BotAnswer, GuildsAnswer } from '../../src/adapters/discord-check.ts';
import type { Paired, PairingNote, Proof } from '../../src/adapters/discord-pairing.ts';
import {
  BRIDGE_PERMISSION_NUMBER,
  PAIRING_TRY_LIMIT,
  PairingError,
  SESSION_STARTS_KEPT,
} from '../../src/adapters/discord-pairing.ts';
import { createTerminalPrompter } from '../../src/adapters/terminal.ts';
import { chatOf } from '../../src/chat.ts';
import { CHAT_SERVICES, loadSecrets, readConfigFile } from '../../src/config.ts';
import {
  ASK_LIMIT,
  CONFIRMATION_DIGITS,
  CONFIRMATION_DRAWS,
  CONFIRMATION_READ_MS,
  type DiscordInitDeps,
  type InitDeps,
  type InitResult,
  PAIRING_TIMEOUT_MS,
  PAIRING_WRONG_LIMIT,
  type Prompter,
  runDiscordInit,
  runInit,
} from '../../src/init.ts';

/** Hard limit of one test: a conversation that waits for ever fails instead of hanging. */
const LIMIT = { timeout: 20_000 };

// The secrets of these tests. Assembled at run time, so that no token-shaped literal stands in
// this file, and made of letters no line of `init` holds six of in a row.
const BOT = ['xoxb', 'kqzjxvbwpm', 'tfghycdnrs'].join('-');
const APP = ['xapp', 'wzqkjxhvgb', 'mlpnrtcsdf'].join('-');
const KEY = ['zxqvjkwb', 'hgfpdmqq', 'zzxxjjkk+/='].join('.');
const TOKEN = ['QkZxVjdXcVpLbUpwUnRZ', 'GhJkLm', 'pWzXcVbNmQrStYvDfGhJkLzXcVbNmQw'].join('.');
const OTHER_TOKEN = ['TnJ4WmtQd0x2Q2hCZkRn', 'XyZwVu', 'tSrQpOnMlKjIhGfEdCbAzYxWvUtSrQp'].join('.');
const THIRD_TOKEN = ['VmxLcFJ6VHdYcU5iSGdE', 'MnBvCx', 'zLkJhGfDsApOiUyTrEwQmNbVcXzLkJh'].join('.');

const TEAM = 'T0000000001';
const SLACK_OWNER = 'U0000000001';
const MODEL = 'test-model-v1';
const SCOPES: readonly string[] = ['chat:write', 'im:history'];

// Synthetic ids of Discord: no real id holds eight zeros in a row.
const GUILD = '100000000000000501';
const CHANNEL = '100000000000000502';
const OWNER = '100000000000000503';
const APPLICATION = '100000000000000504';
const BOT_USER = '100000000000000505';
const MESSAGE = '100000000000000506';
const OTHER_GUILD = '100000000000000507';
const STRANGER = '100000000000000508';

const CODE = '482913';
/**
 * The code the source of pairing codes hands out after the pairing code, and the number that
 * confirms the owner, which is made of it: its first three digits.
 */
const NEXT_CODE = '507266';
const NUMBER = '507';

const ZERO_WIDTH_SPACE = String.fromCharCode(0x200b);
const ESCAPE = String.fromCharCode(27);

/** One turn of the event loop: every promise that could settle by now has settled. */
function turn(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

// ----------------------------------------------------------------------------- the lines of the conversation

/** The lines and questions of the conversation for Discord, as the owner reads them. */
const LINES = {
  configured: '이 머신은 이미 설정되어 있습니다.',
  useForce: '다시 설정하려면 init --force를 실행하세요.',
  useDiscordForce: '다시 설정하려면 init --discord --force를 실행하세요.',
  unreadable:
    'config.json을 설정으로 읽을 수 없어 아무것도 바꾸지 않았습니다. doctor 명령으로 원인을 확인해 고친 뒤 다시 실행해 주세요.',
  fromTheBeginning:
    '설정을 버리고 처음부터 다시 하려면, 데몬을 멈추고 config.json을 config.json.broken으로 옮긴 뒤 init을 실행해 주세요.',
  fromTheBeginningForDiscord:
    '설정을 버리고 처음부터 다시 하려면, 데몬을 멈추고 config.json을 config.json.broken으로 옮긴 뒤 init --discord를 실행해 주세요.',
  discordStays: [
    '이 머신은 Discord로 설정되어 있어 아무것도 바꾸지 않았습니다. Slack을 더하려면 --force 없이 init을 실행해 주세요.',
    'Discord 대신 Slack을 쓰려면 Slack을 더한 뒤 init --discord --remove로 Discord를 빼 주세요.',
  ],
  slackStays: [
    '이 머신은 Slack으로 설정되어 있어 아무것도 바꾸지 않았습니다. Discord를 더하려면 --force 없이 init --discord를 실행해 주세요.',
    'Slack 대신 Discord를 쓰려면 Discord를 더한 뒤 init --remove로 Slack을 빼 주세요.',
  ],
  changed: '그사이에 config.json이 바뀌었습니다. 다시 실행해 주세요.',
  bothForSlack:
    'Slack과 Discord를 함께 쓰는 머신입니다. Slack 설정만 다시 하려면 init --force를, Slack을 빼려면 init --remove를 실행하세요.',
  bothForDiscord:
    'Slack과 Discord를 함께 쓰는 머신입니다. Discord 설정만 다시 하려면 init --discord --force를, Discord를 빼려면 init --discord --remove를 실행하세요.',
  addingSlack:
    'Discord로 설정된 머신에 Slack을 추가합니다. 머신 이름, 에이전트 설정, 프로젝트는 그대로 둡니다.',
  addingDiscord:
    'Slack으로 설정된 머신에 Discord를 추가합니다. 머신 이름, 에이전트 설정, 프로젝트는 그대로 둡니다.',
  nothingWritten: '설정 파일은 쓰지 않았습니다.',
  machine: '이 머신의 이름:',
  token: '봇 토큰 (Developer Portal의 Bot 페이지에서 받은 것, 입력은 화면에 보이지 않습니다):',
  tokenForm: '토큰에 공백이나 보이지 않는 문자, 또는 토큰에 쓰이지 않는 문자가 섞여 있습니다.',
  asking: 'Discord에 토큰을 확인합니다.',
  tokenRefused: 'Discord가 봇 토큰을 거부했습니다.',
  tokenRepair: 'Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Reset Token으로 새 토큰을 받아 주세요.',
  contentOff: '애플리케이션의 Message Content Intent가 꺼져 있어 봇이 메시지 내용을 읽을 수 없습니다.',
  contentRepair: 'Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Message Content Intent를 켜 주세요.',
  endpointSet:
    '애플리케이션에 Interactions Endpoint URL이 설정되어 있어 버튼을 눌러도 브리지에 전해지지 않습니다.',
  endpointRepair:
    'Developer Portal에서 애플리케이션의 General Information 페이지에 있는 Interactions Endpoint URL을 비워 주세요.',
  tokenAgain: '고친 뒤 토큰을 다시 입력해 주세요.',
  publicBot: '누구나 이 봇을 자기 서버에 추가할 수 있습니다.',
  publicRepair: 'Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Public Bot을 꺼 주세요.',
  unreachable: 'Discord에서 답을 받지 못했습니다.',
  retry: '다시 시도할까요? (y/n)',
  gaveUp: 'Discord에 확인하지 못해 설정을 중단합니다.',
  confirmed: 'Discord가 봇 토큰을 확인했습니다.',
  server: '봇이 들어가 있는 서버: machines',
  noServer: '봇이 아직 어느 서버에도 들어가 있지 않습니다.',
  invite: `소유자 혼자 쓰는 서버를 정하고, 브라우저에서 이 주소를 열어 봇을 그 서버에 추가해 주세요: https://discord.com/oauth2/authorize?client_id=${APPLICATION}&scope=bot&permissions=309237746752`,
  invited: '봇을 서버에 추가한 뒤 Enter를 누르세요:',
  codeGrantOn:
    '애플리케이션의 Requires OAuth2 Code Grant가 켜져 있어 봇을 서버에 추가하는 주소로는 봇을 추가할 수 없습니다.',
  codeGrantRepair:
    'Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Requires OAuth2 Code Grant를 꺼 주세요.',
  codeGrantOff: 'Requires OAuth2 Code Grant를 끈 뒤 Enter를 누르세요:',
  ownServerAlone: '봇은 소유자 혼자 쓰는 서버 한 곳에만 들어가 있어야 합니다.',
  whichServer: '이 머신이 쓸 서버의 번호:',
  serverTypedAhead: '서버 목록이 화면에 나온 뒤에 입력한 줄만 받습니다.',
  chosenServer: '이 머신이 쓸 서버: machines',
  pairing: '이 머신의 소유자와 채널을 정합니다.',
  connecting: 'Discord에 연결합니다.',
  waiting: '지금부터 5분 동안 페어링 코드를 기다립니다.',
  writeCode: `이 머신의 채널로 쓸 텍스트 채널에 이 코드를 써 주세요 (스레드나 DM이 아니라 채널에 바로): ${CODE}`,
  inOtherServer: '다른 서버에 쓴 코드는 받지 않습니다. 이 서버의 텍스트 채널에 써 주세요: machines',
  inOtherServerThanTheUnnamed:
    '다른 서버에 쓴 코드는 받지 않습니다. 이 머신이 쓸 서버의 텍스트 채널에 써 주세요.',
  noCode: '페어링 코드를 만들지 못했습니다.',
  noMessage: '시간 안에 코드가 오지 않았습니다.',
  notSeen:
    'DM으로 보낸 코드와 봇이 볼 수 없는 채널에 쓴 코드는 오지 않습니다. 서버의 텍스트 채널에 쓰고, 그 채널에서 봇에게 View Channels 권한이 있는지 확인해 주세요.',
  tries: '받을 수 없는 코드가 5번 와서 페어링을 중단했습니다.',
  fewStarts: 'Discord가 하루에 허용하는 세션 시작 횟수가 100번 아래로 남아 연결하지 않았습니다.',
  intentsRefused: 'Discord가 봇이 요청한 인텐트를 허용하지 않았습니다.',
  notPaired: 'Discord에 연결해 코드를 받지 못했습니다.',
  writerUnreadable: '코드를 쓴 계정을 Discord의 답에서 읽지 못했습니다.',
  writer: '코드를 쓴 계정: Owner (owner)',
  notTheMaker: '이 계정은 Developer Portal에서 봇 애플리케이션을 가진 계정이 아닙니다.',
  noNumber: '확인 번호를 만들지 못했습니다.',
  isOwner: `이 계정이 이 머신의 소유자입니까? 맞으면 확인 번호 ${NUMBER}, 아니면 n을 입력하세요:`,
  numberOrNo: '확인 번호 3자리 또는 n으로 답해 주세요.',
  typedAhead: '확인 번호가 화면에 나온 뒤에 입력한 줄만 받습니다.',
  askedTooOften: '같은 질문을 3번 넘게 물을 수 없어 설정을 중단합니다.',
  notOwner: '소유자가 아니라고 답해 설정을 중단합니다.',
  pairAgain: 'init --discord를 다시 실행하고, 새로 나오는 코드를 소유자가 될 계정으로 써 주세요.',
  pairAgainWithForce:
    'init --discord --force를 다시 실행하고, 새로 나오는 코드를 소유자가 될 계정으로 써 주세요.',
  paired: '이 계정이 이 머신의 소유자이고, 코드를 쓴 채널이 이 머신의 채널입니다.',
  proving: '봇이 그 채널에서 일할 수 있는지 확인합니다.',
  proved: '봇이 코드를 쓴 메시지에 반응을 달고, 스레드를 시작하고, 그 스레드에 글을 썼습니다.',
  grant:
    'Discord의 서버 설정 > 역할에서 봇의 역할에 그 권한을 주거나, 그 채널의 채널 편집 > 권한에서 봇에게 허용한 뒤 다시 실행해 주세요.',
  key: 'Bedrock API 키 (입력은 화면에 보이지 않습니다):',
  region: 'AWS 리전:',
  model: 'Bedrock 모델 ID:',
  project: '첫 프로젝트의 디렉터리:',
  created: '프로젝트 디렉터리를 만들었습니다.',
  alias: '첫 프로젝트의 별칭 (Discord에서 이 프로젝트를 부르는 이름):',
  secretHere: '토큰이나 키는 여기에 쓸 수 없습니다.',
  secretInConfig: '설정에 토큰이나 키와 같은 값이 있어 쓰지 않았습니다.',
  written: '설정 파일을 썼습니다: discord.env, agent.env, config.json',
  backedUp: '이전 설정은 config.json.bak으로 남겼습니다.',
  next: [
    '다음 단계: doctor 명령으로 이 머신을 점검하세요.',
    '그다음: deploy 명령으로 릴리스를 만드세요.',
    '마지막으로: service install 명령으로 서비스를 등록하고 시작하세요.',
    '릴리스 없이 작업 사본의 코드로 시험해 보려면 service install --dev를 실행하세요.',
  ],
} as const;

/** What the proof sends to chat for the machine these tests set up. */
const THREAD_NAME = '머신 연결';
const CHANNEL_LINE = '이 채널은 이제 머신 studio의 채널입니다.';

// ----------------------------------------------------------------------------- the machine of a test

/**
 * Opens every directory below `dir` to its owner. A run under an unusual mask may have left one
 * that cannot be listed, and it could not be removed otherwise.
 */
function unlock(dir: string): void {
  try {
    chmodSync(dir, 0o700);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) unlock(join(dir, entry.name));
    }
  } catch {
    // What cannot be opened is left to the removal, which then says what is wrong.
  }
}

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) {
    unlock(home);
    rmSync(home, { recursive: true, force: true });
  }
});

type Files = {
  dir: string;
  slack: string;
  discord: string;
  agent: string;
  config: string;
  backup: string;
  project: string;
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
    project: join(home, 'agent-scratch'),
  };
}

/** Puts a file of the configuration directory in place, with its mode. */
function place(file: string, text: string, mode = 0o600): void {
  mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
  writeFileSync(file, text, { mode });
  chmodSync(file, mode);
}

function modeOf(path: string): string {
  return (statSync(path).mode & 0o777).toString(8);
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

/**
 * What `snapshot` gives of a home once `init` has made sure of its configuration directory: what
 * was there before, and that directory, closed to everybody but the owner.
 */
function withConfigDir(before: Record<string, string>): Record<string, string> {
  return {
    ...before,
    '/.config': before['/.config'] ?? 'directory 700',
    '/.config/slack-agent-bridge': 'directory 700',
  };
}

type Asked = { question: string; secret: boolean; fallback: string | undefined };

type Timer = { ms: number; fire(): void; cancelled: boolean; fired: boolean };

type PairCall = {
  token: string;
  expected: { code: string; guildId: string };
  signal: AbortSignal;
  listening: () => void;
  note: (note: PairingNote) => void;
};

type ProveCall = {
  token: string;
  place: { channelId: string; messageId: string };
  said: { threadName: string; text: string };
};

/** What a stand-in for Discord answers, call by call: an `Error` makes the call reject, anything else is the answer. */
type Scripted<Answer> = readonly (Answer | Error | unknown)[];

type Options = {
  /**
   * What the person types, question by question, each once they have read the question. When it
   * runs out, the input has ended.
   */
  answers: readonly string[];
  /**
   * The lines the person typed while the pairing waited. They answer what is asked once the
   * pairing has started, before `answers` go on, and each at once: no time passes before it.
   */
  typedAhead?: readonly string[];
  /**
   * The lines the person typed while Discord was asked which servers the bot is in. They answer
   * the question for the number of the server, before `answers` go on, and each at once: no time
   * passes before it.
   */
  typedAheadOfServers?: readonly string[];
  force?: boolean;
  hostname?: string;
  /** What Discord says of the bot, call by call. Then it names the bot. */
  bot?: Scripted<BotAnswer>;
  /** What it says of the application. Then the application is as it has to be. */
  application?: Scripted<ApplicationAnswer>;
  /** Which servers it lists. Then the bot is in the one server. */
  guilds?: Scripted<GuildsAnswer>;
  pair?: DiscordInitDeps['pair'];
  prove?: DiscordInitDeps['prove'];
  /** The source of pairing codes. Otherwise it hands out `CODE`, and `NEXT_CODE` from then on. */
  pairingCode?: () => string;
  importClaude?: DiscordInitDeps['importClaude'];
};

/**
 * A source of pairing codes that hands out `codes` in their order, and the last of them from
 * then on. `drawn` says how many it has handed out.
 */
function sourceOf(codes: readonly unknown[]): { next(): string; drawn(): number } {
  let drawn = 0;
  return {
    next: () => {
      drawn += 1;
      return codes[Math.min(drawn, codes.length) - 1] as string;
    },
    drawn: () => drawn,
  };
}

type Machine = {
  home: string;
  files: Files;
  deps: DiscordInitDeps;
  /** Every line shown, in order: what was said, and every question with its default. */
  shown: string[];
  asked: Asked[];
  /** How many scripted answers were not asked for. */
  unasked(): number;
  /** What was asked of Discord and done there, in order: each call by its name. */
  calls: string[];
  /** The token each question to Discord was asked with. */
  tokens: string[];
  pairCalls: PairCall[];
  proveCalls: ProveCall[];
  timers: Timer[];
  /**
   * Lets the time pass that a person takes to read a question: every timer that counts how
   * long the list of servers or the number that confirms the owner has been on the screen
   * fires, in the order they were set.
   */
  read(): void;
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
 * A machine with a scripted person at the terminal and stand-ins for Discord: by default Discord
 * confirms the token, the bot is in one server, the pairing listens at once and the owner writes
 * the code as soon as it is shown, the number that confirms the owner is `NUMBER`, and the proof
 * passes. The person reads a question before they answer it, so the list of servers and the
 * number that confirms the owner have been on the screen for their time when their answer
 * comes; a line of `typedAhead` or of `typedAheadOfServers` comes before any of that time has
 * passed.
 */
function machine(options: Options): Machine {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-init-discord-')));
  homes.push(home);
  const queue = [...options.answers];
  const ahead = [...(options.typedAhead ?? [])];
  const aheadOfServers = [...(options.typedAheadOfServers ?? [])];
  const shown: string[] = [];
  const asked: Asked[] = [];
  const calls: string[] = [];
  const tokens: string[] = [];
  const pairCalls: PairCall[] = [];
  const proveCalls: ProveCall[] = [];
  const timers: Timer[] = [];
  const scripts = {
    askBot: [...(options.bot ?? [])],
    askApplication: [...(options.application ?? [])],
    askGuilds: [...(options.guilds ?? [])],
  };

  const read = (): void => {
    // A timer that fires may set the next one, which is read through as well.
    for (let next = 0; next < timers.length; next += 1) {
      const timer = timers[next];
      if (timer === undefined || timer.ms > CONFIRMATION_READ_MS || timer.fired || timer.cancelled) continue;
      timer.fire();
    }
  };

  const prompter: Prompter = {
    say(line) {
      shown.push(line);
    },
    async ask(question, settings = {}) {
      asked.push({ question, secret: settings.secret === true, fallback: settings.default });
      shown.push(settings.default === undefined ? question : `${question} [${settings.default}]`);
      // A line that was typed while Discord was asked for the servers is there at once when the
      // number of the server is asked for, and so is one that was typed while the pairing waited
      // once the pairing has started; any other is typed by a person who has read the question.
      const early = question === LINES.whichServer ? aheadOfServers.shift() : undefined;
      const waiting = early ?? (pairCalls.length > 0 ? ahead.shift() : undefined);
      if (waiting === undefined) read();
      const typed = waiting ?? queue.shift();
      if (typed === undefined) throw new Error('the input ended');
      const answer = typed.trim();
      return answer === '' && settings.default !== undefined ? settings.default : answer;
    },
  };

  /** One question to Discord: the scripted answer of its turn, or the answer that lets the conversation go on. */
  const asking =
    <Answer>(name: keyof typeof scripts, otherwise: Answer) =>
    async (token: string): Promise<Answer> => {
      calls.push(name);
      tokens.push(token);
      const script = scripts[name];
      if (script.length === 0) return otherwise;
      // A scripted answer is used as it stands, also one that is no answer at all.
      const answer = script.shift();
      if (answer instanceof Error) throw answer;
      return answer as Answer;
    };

  const deps: DiscordInitDeps = {
    home,
    prompter,
    hostname: options.hostname ?? 'Studio.local',
    force: options.force === true,
    discord: {
      askBot: asking('askBot', namedBot),
      askApplication: asking('askApplication', asItHasToBe),
      askGuilds: asking('askGuilds', inOneServer),
    },
    pairingCode: options.pairingCode ?? sourceOf([CODE, NEXT_CODE]).next,
    pair: async (token, expected, signal, listening, note) => {
      calls.push('pair');
      pairCalls.push({ token, expected, signal, listening, note });
      if (options.pair !== undefined) return options.pair(token, expected, signal, listening, note);
      listening();
      return theOwner;
    },
    prove: async (token, at, said) => {
      calls.push('prove');
      proveCalls.push({ token, place: at, said });
      if (options.prove !== undefined) return options.prove(token, at, said);
      return { ok: true };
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
    ...(options.importClaude === undefined ? {} : { importClaude: options.importClaude }),
  };

  return {
    home,
    files: filesOf(home),
    deps,
    shown,
    asked,
    unasked: () => queue.length + ahead.length + aheadOfServers.length,
    calls,
    tokens,
    pairCalls,
    proveCalls,
    timers,
    read,
  };
}

/**
 * What a person types on a fresh machine: Enter for the machine name, the token, the number
 * that confirms the account that wrote the code, the key, Enter for the region, the model, and
 * Enter for the directory of the project and for its alias.
 */
const FRESH: readonly string[] = ['', TOKEN, NUMBER, KEY, '', MODEL, '', ''];

/** The same, up to the question about the account that wrote the code. */
const UP_TO_THE_OWNER: readonly string[] = ['', TOKEN];

/** `config.json` exactly as `init` writes it for Discord. */
function configText(
  values: {
    machine?: string;
    guildId?: string;
    channelId?: string;
    owner?: string;
    alias?: string;
    region?: string;
  } = {},
): string {
  return `{
  "machine": {
    "name": "${values.machine ?? 'studio'}"
  },
  "discord": {
    "guildId": "${values.guildId ?? GUILD}",
    "channelId": "${values.channelId ?? CHANNEL}",
    "ownerUserId": "${values.owner ?? OWNER}",
    "applicationId": "${APPLICATION}"
  },
  "defaults": {
    "agent": "claude",
    "project": "${values.alias ?? 'agent-scratch'}"
  },
  "projects": {
    "${values.alias ?? 'agent-scratch'}": {
      "path": "~/agent-scratch"
    }
  },
  "agents": {
    "claude": {
      "model": "${MODEL}",
      "region": "${values.region ?? 'us-east-1'}"
    }
  }
}
`;
}

/** The questions that were asked, each named by the word that tells it from the others. */
function questions(asked: readonly Asked[]): string[] {
  const names: readonly (readonly [string, RegExp])[] = [
    ['machine', /머신의 이름/],
    ['token', /봇 토큰/],
    ['retry', /다시 시도/],
    ['code-grant', /Code Grant/],
    ['invited', /Enter/],
    ['server', /서버의 번호/],
    ['owner', /소유자입니까/],
    ['keep-credential', /agent\.env/],
    ['import', /Claude Code/],
    ['key', /API 키/],
    ['region', /리전/],
    ['model', /모델 ID/],
    ['alias', /별칭/],
    ['project', /프로젝트/],
  ];
  return asked.map(({ question }) => names.find(([, words]) => words.test(question))?.[0] ?? question);
}

function count(asked: readonly Asked[], name: string): number {
  return questions(asked).filter((question) => question === name).length;
}

/** The lines between two lines of a conversation, without the two. */
function between(shown: readonly string[], from: string, to: string): string[] {
  const start = shown.indexOf(from);
  const end = shown.indexOf(to, start + 1);
  assert.ok(start >= 0, `the conversation never said: ${from}`);
  assert.ok(end > start, `the conversation never said, after that: ${to}`);
  return shown.slice(start + 1, end);
}

// ----------------------------------------------------------------------------- a machine that is set up

/** The configuration of a machine of Discord, as its owner wrote it by hand. */
const DISCORD_SECTION = {
  guildId: GUILD,
  channelId: CHANNEL,
  ownerUserId: OWNER,
  applicationId: APPLICATION,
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

/** Configurations that name Discord and that the daemon starts with: another chat service can be added to them. */
const OF_DISCORD_AS_THE_DAEMON_READS_IT: readonly (readonly [what: string, text: string])[] = [
  ['a configuration the daemon starts with', written(discordConfig())],
  ['one written on one line', JSON.stringify(discordConfig())],
  ['one with a byte order mark', `${String.fromCodePoint(0xfeff)}${written(discordConfig())}`],
];

/** Configurations that name Discord and break a rule: they cannot be read, and no run changes them. */
const OF_DISCORD_BREAKING_A_RULE: readonly (readonly [what: string, text: string])[] = [
  [
    'one whose id is none yet',
    written(discordConfig({ discord: { ...DISCORD_SECTION, channelId: 'general' } })),
  ],
  ['one that breaks a rule elsewhere', written(discordConfig({ extra: true }))],
  ['one that holds nothing but the section', '{ "discord": {} }'],
];

/**
 * Configurations that do not say that the machine is one of Discord, nor that it is one of
 * both: the first is one of Slack, which the daemon starts with, and no other can be read.
 */
const NOT_OF_DISCORD: readonly (readonly [what: string, text: string])[] = (() => {
  const slack = { teamId: TEAM, ownerUserId: SLACK_OWNER };
  const { discord: _section, ...withoutSection } = discordConfig();
  return [
    ['a configuration of Slack', written({ ...withoutSection, slack })],
    ['neither section', written(withoutSection)],
    ['what is no JSON', '{ "discord": '],
    ['a list', written([discordConfig()])],
    ['the word alone', 'discord'],
  ] as const;
})();

/** Configurations of both chat services that the daemon starts with: a machine of both. */
const OF_BOTH: readonly (readonly [what: string, text: string])[] = (() => {
  const slack = { teamId: TEAM, ownerUserId: SLACK_OWNER };
  return [
    ['both sections', written({ ...discordConfig(), slack })],
    ['both sections on one line, the one of Slack first', JSON.stringify({ slack, ...discordConfig() })],
    [
      'both sections with a byte order mark',
      `${String.fromCodePoint(0xfeff)}${written({ ...discordConfig(), slack })}`,
    ],
  ] as const;
})();

/** Configurations that hold the sections of both chat services and break a rule. */
const OF_BOTH_BREAKING_A_RULE: readonly (readonly [what: string, text: string])[] = [
  [
    'both sections, one of which breaks a rule',
    written({ ...discordConfig(), slack: { teamId: 'workspace' } }),
  ],
  ['nothing but the two sections', '{ "slack": {}, "discord": {} }'],
];

describe('runInit, the conversation for Slack, on a machine whose configuration names Discord', () => {
  /** A machine for the conversation of Slack, with stand-ins that confirm both tokens and pair at once. */
  function slackMachine(
    options: { answers?: readonly string[]; force?: boolean; pair?: InitDeps['pair'] } = {},
  ): {
    home: string;
    files: Files;
    deps: InitDeps;
    shown: string[];
    asked: string[];
    calls: string[];
  } {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-init-discord-')));
    homes.push(home);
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
          return { userId: SLACK_OWNER };
        }),
      after: () => () => {},
    };
    return { home, files: filesOf(home), deps, shown, asked, calls };
  }

  /** What a person types when the conversation for Slack starts over. */
  const SLACK_FRESH: readonly string[] = [BOT, APP, '', KEY, '', MODEL, '', ''];

  it(
    'adds Slack beside Discord where the daemon starts with the configuration: it says so first, asks for the tokens of Slack alone, and keeps the configuration as it was as config.json.bak',
    LIMIT,
    async () => {
      for (const [what, text] of OF_DISCORD_AS_THE_DAEMON_READS_IT) {
        const m = slackMachine({ answers: [BOT, APP] });
        place(m.files.config, text, 0o644);
        place(m.files.discord, `DISCORD_BOT_TOKEN=${TOKEN}\n`);

        const result = await runInit(m.deps);

        assert.deepEqual(result, { outcome: 'configured', files: [m.files.slack, m.files.config] }, what);
        assert.equal(m.shown[0], LINES.addingSlack, what);
        assert.equal(m.asked.length, 2, `${what}: the two tokens, and nothing the machine has answered`);
        assert.deepEqual(m.calls, ['bot', 'app', 'pair'], what);
        assert.equal(readFileSync(m.files.backup, 'utf8'), text, what);
        const was = readConfigFile(m.files.backup, { home: m.home }, ['discord']);
        const now: Record<string, unknown> = readConfigFile(m.files.config, { home: m.home }, CHAT_SERVICES);
        assert.deepEqual(
          now,
          { ...was, slack: { teamId: TEAM, ownerUserId: SLACK_OWNER, logChannelId: null } },
          what,
        );
        assert.deepEqual(
          loadSecrets(m.files.discord),
          { DISCORD_BOT_TOKEN: TOKEN },
          `${what}: discord.env is left alone`,
        );
      }
    },
  );

  it(
    'says that the file cannot be read and how a machine is set up from the beginning, asks nothing and changes nothing, where the configuration of Discord breaks a rule, with force as without',
    LIMIT,
    async () => {
      for (const [what, text] of OF_DISCORD_BREAKING_A_RULE) {
        for (const force of [false, true]) {
          const m = slackMachine({ answers: SLACK_FRESH, force });
          place(m.files.config, text, 0o644);
          place(m.files.discord, `DISCORD_BOT_TOKEN=${TOKEN}\n`);
          const before = snapshot(m.home);

          const result = await runInit(m.deps);

          assert.deepEqual(result, { outcome: 'failed' }, `${what}, force=${force}`);
          assert.deepEqual(m.shown, [LINES.unreadable, LINES.fromTheBeginning], `${what}, force=${force}`);
          assert.deepEqual(m.asked, [], what);
          assert.deepEqual(m.calls, [], `${what}: nothing was asked of Slack`);
          assert.deepEqual(snapshot(m.home), before, what);
        }
      }
    },
  );

  it(
    'with force changes nothing on a machine of Discord: it says that the machine is set up for Discord, names the command without --force that adds Slack, and the way to Slack in the place of Discord',
    LIMIT,
    async () => {
      for (const [what, text] of OF_DISCORD_AS_THE_DAEMON_READS_IT) {
        const m = slackMachine({ answers: SLACK_FRESH, force: true });
        place(m.files.config, text);
        place(m.files.discord, `DISCORD_BOT_TOKEN=${TOKEN}\n`);
        const before = snapshot(m.home);

        const result = await runInit(m.deps);

        assert.deepEqual(result, { outcome: 'failed' }, what);
        assert.deepEqual(m.shown, LINES.discordStays, what);
        assert.deepEqual([m.asked, m.calls], [[], []], what);
        assert.deepEqual(snapshot(m.home), before, what);
      }
    },
  );

  it(
    'does not replace a configuration of Discord that appeared while the person was answering: it says that the configuration has changed, and writes no file',
    LIMIT,
    async () => {
      const text = written(discordConfig());
      for (const force of [false, true]) {
        const m = slackMachine({
          answers: SLACK_FRESH,
          force,
          pair: async (_tokens, _expected, _signal, listening) => {
            place(m.files.config, text);
            listening();
            return { userId: SLACK_OWNER };
          },
        });

        const result = await runInit(m.deps);

        assert.deepEqual(result, { outcome: 'failed' }, `force=${force}`);
        assert.deepEqual(m.shown.slice(-2), [LINES.changed, LINES.nothingWritten], `force=${force}`);
        assert.deepEqual(readdirSync(m.files.dir), ['config.json'], `force=${force}`);
        assert.equal(readFileSync(m.files.config, 'utf8'), text, `force=${force}`);
      }
    },
  );

  it(
    'says what it says of every machine of Slack that is set up, the two lines and --force, and of a file that names neither chat service or is no JSON that it cannot be read',
    LIMIT,
    async () => {
      for (const [index, [what, text]] of NOT_OF_DISCORD.entries()) {
        const m = slackMachine({ answers: SLACK_FRESH });
        place(m.files.config, text);
        const before = snapshot(m.home);

        const result = await runInit(m.deps);

        // The first of them is a configuration of Slack, and no other is a configuration at all.
        const readable = index === 0;
        assert.deepEqual(result, { outcome: readable ? 'already_configured' : 'failed' }, what);
        assert.deepEqual(
          m.shown,
          readable ? [LINES.configured, LINES.useForce] : [LINES.unreadable, LINES.fromTheBeginning],
          what,
        );
        assert.deepEqual(m.asked, [], what);
        assert.deepEqual(snapshot(m.home), before, what);
      }
    },
  );

  it(
    'says of a machine of both that it has both chat services, names the command that starts Slack over there and the one that takes Slack away, asks nothing and changes nothing',
    LIMIT,
    async () => {
      for (const [what, text] of OF_BOTH) {
        const m = slackMachine({ answers: SLACK_FRESH });
        place(m.files.config, text, 0o644);
        place(m.files.discord, `DISCORD_BOT_TOKEN=${TOKEN}\n`);
        const before = snapshot(m.home);

        const result = await runInit(m.deps);

        assert.deepEqual(result, { outcome: 'already_configured' }, what);
        assert.deepEqual(m.shown, [LINES.configured, LINES.bothForSlack], what);
        assert.deepEqual(m.asked, [], what);
        assert.deepEqual(m.calls, [], `${what}: nothing was asked of Slack`);
        assert.deepEqual(snapshot(m.home), before, what);
      }
    },
  );

  it(
    'says of a configuration that holds both sections and breaks a rule, with force as without, that config.json cannot be read as a configuration and that doctor says what is wrong with it, and how a machine is set up from the beginning; it ends as failed, asks nothing and changes nothing',
    LIMIT,
    async () => {
      for (const [what, text] of OF_BOTH_BREAKING_A_RULE) {
        for (const force of [false, true]) {
          const m = slackMachine({ answers: SLACK_FRESH, force });
          place(m.files.config, text, 0o644);
          place(m.files.discord, `DISCORD_BOT_TOKEN=${TOKEN}\n`);
          const before = snapshot(m.home);

          const result = await runInit(m.deps);

          assert.deepEqual(result, { outcome: 'failed' }, `${what}, force=${force}`);
          assert.deepEqual(m.shown, [LINES.unreadable, LINES.fromTheBeginning], `${what}, force=${force}`);
          assert.deepEqual(m.asked, [], `${what}, force=${force}`);
          assert.deepEqual(m.calls, [], `${what}, force=${force}: nothing was asked of Slack`);
          assert.deepEqual(snapshot(m.home), before, `${what}, force=${force}`);
        }
      }
    },
  );

  it('names doctor there, and no form with --force: none starts that machine over', () => {
    assert.match(LINES.unreadable, /[가-힣]/);
    assert.match(LINES.unreadable, /config\.json/);
    assert.match(LINES.unreadable, /doctor/);
    assert.doesNotMatch(LINES.unreadable, /--force|init|\n/);
    assert.doesNotMatch(LINES.fromTheBeginning, /--force|--discord|\n/);
    assert.doesNotMatch(LINES.fromTheBeginningForDiscord, /--force|\n/);
  });

  it(
    'does not replace a configuration of both that appeared while the person was answering, and says the same two lines',
    LIMIT,
    async () => {
      const text = OF_BOTH[0]?.[1] ?? '';
      const m = slackMachine({
        answers: SLACK_FRESH,
        pair: async (_tokens, _expected, _signal, listening) => {
          place(m.files.config, text);
          listening();
          return { userId: SLACK_OWNER };
        },
      });

      const result = await runInit(m.deps);

      assert.deepEqual(result, { outcome: 'already_configured' });
      assert.deepEqual(m.shown.slice(-2), [LINES.configured, LINES.bothForSlack]);
      assert.deepEqual(readdirSync(m.files.dir), ['config.json']);
      assert.equal(readFileSync(m.files.config, 'utf8'), text);
    },
  );
});

describe('runDiscordInit: step D1, already set up, and whether it can be written', () => {
  it(
    'adds Discord beside Slack on a machine whose configuration is one of Slack: it says so first, asks for the token and the number that confirms the owner alone, and keeps the configuration as it was as config.json.bak',
    LIMIT,
    async () => {
      const [what, text] = NOT_OF_DISCORD[0] ?? ['', ''];
      assert.equal(what, 'a configuration of Slack');
      const m = machine({ answers: [TOKEN, NUMBER] });
      place(m.files.config, text, 0o644);
      place(m.files.discord, `DISCORD_BOT_TOKEN=${OTHER_TOKEN}\n`);

      const result = await runDiscordInit(m.deps);

      assert.deepEqual(result, { outcome: 'configured', files: [m.files.discord, m.files.config] });
      assert.equal(m.shown[0], LINES.addingDiscord);
      assert.deepEqual(questions(m.asked), ['token', 'owner']);
      assert.deepEqual(m.calls, ['askBot', 'askApplication', 'askGuilds', 'pair', 'prove']);
      assert.equal(readFileSync(m.files.backup, 'utf8'), text);
      const was = readConfigFile(m.files.backup, { home: m.home });
      const now: Record<string, unknown> = readConfigFile(m.files.config, { home: m.home }, CHAT_SERVICES);
      assert.deepEqual(now, { ...was, discord: DISCORD_SECTION });
      assert.deepEqual(loadSecrets(m.files.discord), { DISCORD_BOT_TOKEN: TOKEN });
    },
  );

  it(
    'says that the machine is set up and names init --discord --force, asks nothing and changes nothing, on a machine of Discord',
    LIMIT,
    async () => {
      for (const [what, text] of OF_DISCORD_AS_THE_DAEMON_READS_IT) {
        const m = machine({ answers: FRESH });
        place(m.files.config, text, 0o644);
        place(m.files.discord, `DISCORD_BOT_TOKEN=${OTHER_TOKEN}\n`);
        const before = snapshot(m.home);

        const result = await runDiscordInit(m.deps);

        assert.deepEqual(result, { outcome: 'already_configured' }, what);
        assert.deepEqual(m.shown, [LINES.configured, LINES.useDiscordForce], what);
        assert.deepEqual(m.asked, [], what);
        assert.deepEqual(m.calls, [], `${what}: nothing was asked of Discord`);
        assert.deepEqual(snapshot(m.home), before, what);
      }
    },
  );

  it(
    'says that the file cannot be read and how a machine is set up from the beginning with init --discord, asks nothing and changes nothing, where the configuration breaks a rule, names no chat service or is no JSON, with force as without',
    LIMIT,
    async () => {
      // All but the configuration of Slack, to which Discord is added.
      for (const [what, text] of [...OF_DISCORD_BREAKING_A_RULE, ...NOT_OF_DISCORD.slice(1)]) {
        for (const force of [false, true]) {
          const m = machine({ answers: FRESH, force });
          place(m.files.config, text, 0o644);
          place(m.files.discord, `DISCORD_BOT_TOKEN=${OTHER_TOKEN}\n`);
          const before = snapshot(m.home);

          const result = await runDiscordInit(m.deps);

          assert.deepEqual(result, { outcome: 'failed' }, `${what}, force=${force}`);
          assert.deepEqual(
            m.shown,
            [LINES.unreadable, LINES.fromTheBeginningForDiscord],
            `${what}, force=${force}`,
          );
          assert.deepEqual(m.asked, [], what);
          assert.deepEqual(m.calls, [], `${what}: nothing was asked of Discord`);
          assert.deepEqual(snapshot(m.home), before, what);
        }
      }
    },
  );

  it(
    'says of a machine of both that it has both chat services, names the command that starts Discord over there and the one that takes Discord away, asks nothing and changes nothing',
    LIMIT,
    async () => {
      for (const [what, text] of OF_BOTH) {
        const m = machine({ answers: FRESH });
        place(m.files.config, text, 0o644);
        place(m.files.discord, `DISCORD_BOT_TOKEN=${OTHER_TOKEN}\n`);
        const before = snapshot(m.home);

        const result = await runDiscordInit(m.deps);

        assert.deepEqual(result, { outcome: 'already_configured' }, what);
        assert.deepEqual(m.shown, [LINES.configured, LINES.bothForDiscord], what);
        assert.deepEqual(m.asked, [], what);
        assert.deepEqual(m.calls, [], `${what}: nothing was asked of Discord`);
        assert.deepEqual(snapshot(m.home), before, what);
      }
    },
  );

  it(
    'says of a configuration that holds both sections and breaks a rule what the conversation for Slack says of it, with force as without, with its own command in the second line; it ends as failed, asks nothing and changes nothing',
    LIMIT,
    async () => {
      for (const [what, text] of OF_BOTH_BREAKING_A_RULE) {
        for (const force of [false, true]) {
          const m = machine({ answers: FRESH, force });
          place(m.files.config, text, 0o644);
          place(m.files.discord, `DISCORD_BOT_TOKEN=${OTHER_TOKEN}\n`);
          const before = snapshot(m.home);

          const result = await runDiscordInit(m.deps);

          assert.deepEqual(result, { outcome: 'failed' }, `${what}, force=${force}`);
          assert.deepEqual(
            m.shown,
            [LINES.unreadable, LINES.fromTheBeginningForDiscord],
            `${what}, force=${force}`,
          );
          assert.deepEqual(m.asked, [], `${what}, force=${force}`);
          assert.deepEqual(m.calls, [], `${what}, force=${force}: nothing was asked of Discord`);
          assert.deepEqual(snapshot(m.home), before, `${what}, force=${force}`);
        }
      }
    },
  );

  it(
    'with force changes nothing on a machine of Slack: it says that the machine is set up for Slack, names the command without --force that adds Discord, and the way to Discord in the place of Slack',
    LIMIT,
    async () => {
      const m = machine({ answers: FRESH, force: true });
      const old = NOT_OF_DISCORD[0]?.[1] ?? '';
      place(m.files.config, old, 0o644);
      place(m.files.slack, `SLACK_BOT_TOKEN=${BOT}\nSLACK_APP_TOKEN=${APP}\n# kept by hand\n`, 0o400);
      const before = snapshot(m.home);

      const result = await runDiscordInit(m.deps);

      assert.deepEqual(result, { outcome: 'failed' });
      assert.deepEqual(m.shown, LINES.slackStays);
      assert.deepEqual([m.asked, m.calls], [[], []]);
      assert.deepEqual(snapshot(m.home), before);
      assert.equal(readFileSync(m.files.config, 'utf8'), old);
    },
  );

  it(
    'with force starts a machine of Discord over and keeps the old configuration as config.json.bak, byte for byte: a line names the projects the new one does not hold',
    LIMIT,
    async () => {
      const m = machine({ answers: FRESH, force: true });
      const old = written(discordConfig());
      place(m.files.config, old, 0o644);

      const result = await runDiscordInit(m.deps);

      assert.deepEqual(result, {
        outcome: 'configured',
        files: [m.files.discord, m.files.agent, m.files.config],
      });
      assert.equal(readFileSync(m.files.backup, 'utf8'), old);
      assert.equal(readFileSync(m.files.config, 'utf8'), configText());
      // The old configuration held two projects, and the new one holds the one of the conversation.
      assert.deepEqual(m.shown.slice(-7, -4), [
        LINES.written,
        LINES.backedUp,
        '새 설정에 없는 이전 설정의 항목은 config.json.bak에 남아 있습니다: projects.notes, projects.site',
      ]);
    },
  );

  it(
    'with force says no line about what the new configuration does not hold where the old one held nothing more',
    LIMIT,
    async () => {
      const m = machine({ answers: FRESH, force: true });
      const old = written(
        discordConfig({
          defaults: { agent: 'claude', project: 'agent-scratch' },
          projects: { 'agent-scratch': { path: '~/agent-scratch' } },
        }),
      );
      place(m.files.config, old);

      const result = await runDiscordInit(m.deps);

      assert.equal(result.outcome, 'configured');
      assert.equal(readFileSync(m.files.backup, 'utf8'), old);
      assert.deepEqual(m.shown.slice(-6, -4), [LINES.written, LINES.backedUp]);
    },
  );

  it(
    'does not replace a configuration that appeared while the person was answering, and writes nothing beside it',
    LIMIT,
    async () => {
      const text = written(discordConfig());
      const m: Machine = machine({
        answers: FRESH,
        prove: async () => {
          place(m.files.config, text);
          return { ok: true };
        },
      });

      const result = await runDiscordInit(m.deps);

      assert.deepEqual(result, { outcome: 'already_configured' });
      assert.deepEqual(m.shown.slice(-2), [LINES.configured, LINES.useDiscordForce]);
      assert.deepEqual(readdirSync(m.files.dir), ['config.json']);
      assert.equal(readFileSync(m.files.config, 'utf8'), text);
    },
  );

  it(
    'asks nothing where discord.env, agent.env or config.json could not be written: it names what stands in the way, and slack.env is nothing to it',
    LIMIT,
    async () => {
      const inTheWay = machine({ answers: FRESH });
      mkdirSync(join(inTheWay.files.discord, 'in the way'), { recursive: true });
      assert.deepEqual(await runDiscordInit(inTheWay.deps), { outcome: 'failed' });
      assert.deepEqual(inTheWay.shown, [
        '설정 디렉터리(~/.config/slack-agent-bridge)의 discord.env 자리에 일반 파일이 아닌 것이 있습니다.',
        LINES.nothingWritten,
      ]);
      assert.deepEqual(inTheWay.calls, []);

      // A directory where slack.env would go keeps the conversation for Slack from writing, and not this one.
      const beside = machine({ answers: FRESH });
      mkdirSync(join(beside.files.slack, 'in the way'), { recursive: true });
      assert.equal((await runDiscordInit(beside.deps)).outcome, 'configured');
    },
  );
});

// ----------------------------------------------------------------------------- a fresh machine

describe('runDiscordInit: a fresh machine', () => {
  it('writes the three files of a setup and names them in the order it wrote them', LIMIT, async () => {
    const m = machine({ answers: FRESH });

    const result = await runDiscordInit(m.deps);

    assert.deepEqual(result, {
      outcome: 'configured',
      files: [m.files.discord, m.files.agent, m.files.config],
    });
    assert.equal(readFileSync(m.files.discord, 'utf8'), `DISCORD_BOT_TOKEN=${TOKEN}\n`);
    assert.equal(readFileSync(m.files.agent, 'utf8'), `AWS_BEARER_TOKEN_BEDROCK=${KEY}\n`);
    assert.equal(readFileSync(m.files.config, 'utf8'), configText());
    assert.deepEqual(readdirSync(m.files.dir).sort(), ['agent.env', 'config.json', 'discord.env']);
    assert.equal(m.unasked(), 0);
  });

  it(
    'makes every file readable by its owner alone, in a directory only the owner can enter',
    LIMIT,
    async () => {
      // The modes must not depend on what the shell of the person happens to mask.
      for (const mask of [0o022, 0o000, 0o077, 0o400]) {
        const m = machine({ answers: FRESH });
        const before = process.umask(mask);
        try {
          await runDiscordInit(m.deps);
        } finally {
          process.umask(before);
        }

        const label = `umask ${mask.toString(8)}`;
        assert.equal(modeOf(m.files.dir), '700', label);
        assert.equal(modeOf(m.files.discord), '600', label);
        assert.equal(modeOf(m.files.agent), '600', label);
        assert.equal(modeOf(m.files.config), '600', label);
        assert.equal(modeOf(m.files.project), '700', label);
      }
    },
  );

  it(
    'writes what the daemon reads back: a configuration of Discord, and the token the connection is made with',
    LIMIT,
    async () => {
      const m = machine({ answers: FRESH });

      await runDiscordInit(m.deps);

      const config = readConfigFile(m.files.config, { home: m.home }, ['discord']);
      assert.deepEqual(config.machine, { name: 'studio' });
      assert.deepEqual(config.discord, {
        guildId: GUILD,
        channelId: CHANNEL,
        ownerUserId: OWNER,
        applicationId: APPLICATION,
      });
      assert.equal(Object.hasOwn(config, 'slack'), false);
      assert.deepEqual(config.defaults, { agent: 'claude', project: 'agent-scratch' });
      assert.deepEqual(config.projects, { 'agent-scratch': { path: m.files.project, instructions: true } });
      assert.deepEqual(config.agents, { claude: { model: MODEL, region: 'us-east-1' } });
      assert.deepEqual(loadSecrets(m.files.discord), { DISCORD_BOT_TOKEN: TOKEN });
      assert.deepEqual(loadSecrets(m.files.agent), { AWS_BEARER_TOKEN_BEDROCK: KEY });
      // The daemon takes the chat service, the secrets file and the owner from that configuration.
      const chat = chatOf(config);
      assert.deepEqual(
        [chat.name, chat.secretsFile, chat.ownerUserId, chat.ownerChannel],
        ['discord', 'discord.env', OWNER, CHANNEL],
      );
      assert.equal(typeof chat.connector(loadSecrets(m.files.discord), m.files.discord), 'function');
    },
  );

  it('says and asks what the header says, in its order, each line as it is written here', LIMIT, async () => {
    const m = machine({ answers: FRESH });

    await runDiscordInit(m.deps);

    assert.deepEqual(m.shown, [
      `${LINES.machine} [studio]`,
      LINES.token,
      LINES.asking,
      LINES.confirmed,
      LINES.server,
      LINES.pairing,
      LINES.connecting,
      LINES.waiting,
      LINES.writeCode,
      LINES.writer,
      LINES.isOwner,
      LINES.paired,
      LINES.proving,
      LINES.proved,
      LINES.key,
      `${LINES.region} [us-east-1]`,
      LINES.model,
      `${LINES.project} [~/agent-scratch]`,
      LINES.created,
      `${LINES.alias} [agent-scratch]`,
      LINES.written,
      ...LINES.next,
    ]);
  });

  it(
    'asks the token and the key without echo, and offers a default for the name, the region, the directory and the alias alone',
    LIMIT,
    async () => {
      const m = machine({ answers: FRESH });

      await runDiscordInit(m.deps);

      assert.deepEqual(
        m.asked.map(({ secret, fallback }, index) => [questions(m.asked)[index], secret, fallback]),
        [
          ['machine', false, 'studio'],
          ['token', true, undefined],
          ['owner', false, undefined],
          ['key', true, undefined],
          ['region', false, 'us-east-1'],
          ['model', false, undefined],
          ['project', false, '~/agent-scratch'],
          ['alias', false, 'agent-scratch'],
        ],
      );
    },
  );

  it('shows Korean, one line at a time', LIMIT, async () => {
    const m = machine({ answers: FRESH });

    await runDiscordInit(m.deps);

    for (const line of m.shown) {
      assert.equal(/[\r\n]/.test(line), false, 'a line holds a line break');
      assert.match(line, /[가-힣]/, `not Korean: ${line}`);
    }
  });

  it(
    'asks Discord, pairs and proves in that order, with the token that was typed, and writes no file of the setup before the end',
    LIMIT,
    async () => {
      const seen: string[][] = [];
      const m: Machine = machine({
        answers: FRESH,
        prove: async () => {
          seen.push(readdirSync(m.files.dir));
          return { ok: true };
        },
      });

      await runDiscordInit(m.deps);

      assert.deepEqual(m.calls, ['askBot', 'askApplication', 'askGuilds', 'pair', 'prove']);
      assert.deepEqual(m.tokens, [TOKEN, TOKEN, TOKEN]);
      assert.deepEqual(
        m.pairCalls.map(({ token, expected }) => [token, expected]),
        [[TOKEN, { code: CODE, guildId: GUILD }]],
      );
      assert.deepEqual(m.proveCalls, [
        {
          token: TOKEN,
          place: { channelId: CHANNEL, messageId: MESSAGE },
          said: { threadName: THREAD_NAME, text: CHANNEL_LINE },
        },
      ]);
      assert.deepEqual(
        seen,
        [[]],
        'a file of the setup stood in the configuration directory before the proof',
      );
    },
  );
});

// ----------------------------------------------------------------------------- step D3

describe('runDiscordInit: step D3, the bot token, and Discord confirms', () => {
  it(
    'asks again for a token no request could carry or no file could hold, and never sends it to Discord',
    LIMIT,
    async () => {
      const unusable = [
        `${TOKEN.slice(0, 20)} ${TOKEN.slice(20)}`,
        `${TOKEN}${ZERO_WIDTH_SPACE}`,
        `${TOKEN}${ESCAPE}[D`,
        '토큰',
      ];
      for (const typed of unusable) {
        const m = machine({ answers: ['', typed, ...FRESH.slice(1)] });

        const result = await runDiscordInit(m.deps);

        assert.equal(result.outcome, 'configured', JSON.stringify(typed));
        assert.equal(count(m.asked, 'token'), 2);
        assert.deepEqual(between(m.shown, LINES.token, LINES.token), [LINES.tokenForm]);
        assert.deepEqual(m.tokens, [TOKEN, TOKEN, TOKEN], 'only the token that can be sent was sent');
      }

      const empty = machine({ answers: ['', '', ...FRESH.slice(1)] });
      await runDiscordInit(empty.deps);
      assert.deepEqual(between(empty.shown, LINES.token, LINES.token), ['값이 비어 있습니다.']);

      const quoted = machine({ answers: ['', `"${TOKEN}'`, ...FRESH.slice(1)] });
      await runDiscordInit(quoted.deps);
      assert.deepEqual(between(quoted.shown, LINES.token, LINES.token), [
        '이 값에는 파일에 저장할 수 없는 문자가 있습니다.',
      ]);
      assert.deepEqual(quoted.tokens, [TOKEN, TOKEN, TOKEN]);
    },
  );

  it(
    'says where a new token comes from when Discord refuses the token, and takes the next one that is typed',
    LIMIT,
    async () => {
      const refusals: readonly BotAnswer[] = [
        { ok: false, problem: 'token_refused', status: 401 },
        { ok: false, problem: 'no_token' },
      ];
      for (const refusal of refusals) {
        const m = machine({ answers: ['', OTHER_TOKEN, ...FRESH.slice(1)], bot: [refusal] });

        const result = await runDiscordInit(m.deps);

        assert.equal(result.outcome, 'configured');
        assert.deepEqual(between(m.shown, LINES.token, LINES.token), [
          LINES.asking,
          LINES.tokenRefused,
          LINES.tokenRepair,
        ]);
        assert.deepEqual(m.tokens, [OTHER_TOKEN, TOKEN, TOKEN, TOKEN]);
        assert.deepEqual(m.calls.slice(0, 3), ['askBot', 'askBot', 'askApplication']);
        assert.deepEqual(loadSecrets(m.files.discord), { DISCORD_BOT_TOKEN: TOKEN });
      }
    },
  );

  it(
    'takes the next token as well when Discord refuses it only when asked for the application',
    LIMIT,
    async () => {
      const m = machine({
        answers: ['', OTHER_TOKEN, ...FRESH.slice(1)],
        application: [{ ok: false, problem: 'token_refused', status: 401 }],
      });

      const result = await runDiscordInit(m.deps);

      assert.equal(result.outcome, 'configured');
      assert.deepEqual(between(m.shown, LINES.token, LINES.token), [
        LINES.asking,
        LINES.tokenRefused,
        LINES.tokenRepair,
      ]);
      assert.deepEqual(m.calls.slice(0, 4), ['askBot', 'askApplication', 'askBot', 'askApplication']);
    },
  );

  const switches: readonly (readonly [
    what: string,
    application: Partial<ApplicationAnswer>,
    lines: string[],
  ])[] = [
    [
      'the Message Content Intent is off',
      { messageContent: false },
      [LINES.contentOff, LINES.contentRepair, LINES.tokenAgain],
    ],
    [
      'an Interactions Endpoint URL is set',
      { interactionsEndpoint: true },
      [LINES.endpointSet, LINES.endpointRepair, LINES.tokenAgain],
    ],
    [
      'both',
      { messageContent: false, interactionsEndpoint: true, publicBot: true },
      [LINES.contentOff, LINES.contentRepair, LINES.endpointSet, LINES.endpointRepair, LINES.tokenAgain],
    ],
  ];
  for (const [what, application, lines] of switches) {
    it(
      `says where in the Developer Portal the application is repaired, and asks for the token again: ${what}`,
      LIMIT,
      async () => {
        const m = machine({
          answers: ['', TOKEN, ...FRESH.slice(1)],
          application: [{ ...asItHasToBe, ...application } as ApplicationAnswer],
        });

        const result = await runDiscordInit(m.deps);

        assert.equal(result.outcome, 'configured');
        assert.deepEqual(between(m.shown, LINES.token, LINES.token), [LINES.asking, ...lines]);
        assert.equal(count(m.asked, 'token'), 2);
        // Asked again from the start: who the bot is, and how its application is set up now.
        assert.deepEqual(m.calls.slice(0, 4), ['askBot', 'askApplication', 'askBot', 'askApplication']);
      },
    );
  }

  it('warns of a bot anybody may add to a server, and goes on', LIMIT, async () => {
    const m = machine({
      answers: FRESH,
      application: [{ ...asItHasToBe, publicBot: true } as ApplicationAnswer],
    });

    const result = await runDiscordInit(m.deps);

    assert.equal(result.outcome, 'configured');
    assert.deepEqual(between(m.shown, LINES.asking, LINES.server), [
      LINES.publicBot,
      LINES.publicRepair,
      LINES.confirmed,
    ]);
    assert.equal(count(m.asked, 'token'), 1);

    // An answer that does not say whether anybody may add the bot warns of nothing.
    const { publicBot: _unsaid, ...unsaid } = asItHasToBe as ApplicationAnswer & { publicBot?: boolean };
    const silent = machine({ answers: FRESH, application: [unsaid] });
    await runDiscordInit(silent.deps);
    assert.deepEqual(between(silent.shown, LINES.asking, LINES.server), [LINES.confirmed]);
  });

  it('lets the person try again while Discord gives no answer, with the same token', LIMIT, async () => {
    const noAnswers: Scripted<BotAnswer> = [
      { ok: false, problem: 'unreachable' },
      { ok: false, problem: 'unreachable', status: 429 },
    ];
    const m = machine({ answers: ['', TOKEN, '', 'y', ...FRESH.slice(2)], bot: noAnswers });

    const result = await runDiscordInit(m.deps);

    assert.equal(result.outcome, 'configured');
    assert.deepEqual(between(m.shown, LINES.asking, LINES.confirmed), [
      LINES.unreachable,
      `${LINES.retry} [y]`,
      LINES.unreachable,
      `${LINES.retry} [y]`,
    ]);
    assert.equal(count(m.asked, 'token'), 1);
    assert.deepEqual(m.tokens, [TOKEN, TOKEN, TOKEN, TOKEN, TOKEN]);
  });

  it(
    'reads what is no answer of Discord as no answer: a call that fails, an answer of another shape, a yes that names nothing',
    LIMIT,
    async () => {
      const noAnswers: readonly (readonly [
        what: string,
        bot: Scripted<BotAnswer>,
        application: Scripted<ApplicationAnswer>,
      ])[] = [
        ['a call that rejects', [new Error(`loud: ${TOKEN}`)], []],
        ['null', [null], []],
        ['a text', ['ok'], []],
        ['a yes without a bot', [{ ok: true }], []],
        ['a yes whose bot is no id', [{ ok: true, botUserId: 'bridge-bot' }], []],
        ['neither a yes nor a no', [{ ok: 'true', botUserId: BOT_USER }], []],
        ['a refusal for another reason', [{ ok: false, problem: 'refused', status: 403, code: 50001 }], []],
        ['a refusal that names no reason', [{ ok: false }], []],
        ['an application that rejects', [], [new Error(`loud: ${TOKEN}`)]],
        ['an application without an id', [], [{ ...asItHasToBe, applicationId: undefined }]],
        ['an application whose id is none', [], [{ ...asItHasToBe, applicationId: 'bridge' }]],
        ['an application that does not say its switch', [], [{ ...asItHasToBe, messageContent: undefined }]],
        ['an application whose switch is a word', [], [{ ...asItHasToBe, messageContent: 'on' }]],
        [
          'an application that does not say its endpoint',
          [],
          [{ ...asItHasToBe, interactionsEndpoint: null }],
        ],
        ['an application refused for another reason', [], [{ ok: false, problem: 'refused', status: 500 }]],
      ];
      for (const [what, bot, application] of noAnswers) {
        const m = machine({ answers: ['', TOKEN, 'y', ...FRESH.slice(2)], bot, application });

        const result = await runDiscordInit(m.deps);

        assert.equal(result.outcome, 'configured', what);
        assert.deepEqual(between(m.shown, LINES.asking, LINES.confirmed), [
          LINES.unreachable,
          `${LINES.retry} [y]`,
        ]);
        assert.equal(count(m.asked, 'token'), 1, what);
      }
    },
  );

  it('ends as failed, with nothing written, when the person gives up on Discord', LIMIT, async () => {
    const m = machine({ answers: ['', TOKEN, 'n'], bot: [{ ok: false, problem: 'unreachable' }] });
    const before = snapshot(m.home);

    const result = await runDiscordInit(m.deps);

    assert.deepEqual(result, { outcome: 'failed' });
    assert.deepEqual(m.shown.slice(-4), [
      LINES.unreachable,
      `${LINES.retry} [y]`,
      LINES.gaveUp,
      LINES.nothingWritten,
    ]);
    assert.deepEqual(snapshot(m.home), withConfigDir(before));
    assert.deepEqual(m.calls, ['askBot']);
  });

  it(
    'asks for the token at most ASK_LIMIT times, whatever is wrong with each, then ends as failed with no file written',
    LIMIT,
    async () => {
      assert.equal(ASK_LIMIT, 3);
      const m = machine({
        answers: ['', 'not a token', OTHER_TOKEN, THIRD_TOKEN, TOKEN],
        bot: [{ ok: false, problem: 'token_refused' }],
        application: [{ ...asItHasToBe, messageContent: false } as ApplicationAnswer],
      });
      const before = snapshot(m.home);

      const result = await runDiscordInit(m.deps);

      assert.deepEqual(result, { outcome: 'failed' });
      assert.equal(count(m.asked, 'token'), ASK_LIMIT);
      assert.deepEqual(m.shown.slice(-2), [
        '같은 질문을 3번 넘게 물을 수 없어 설정을 중단합니다.',
        LINES.nothingWritten,
      ]);
      assert.equal(m.unasked(), 1, 'the fourth token was never asked for');
      assert.deepEqual(snapshot(m.home), withConfigDir(before));
    },
  );
});

// ----------------------------------------------------------------------------- step D4

describe('runDiscordInit: step D4, the server', () => {
  it('takes the one server the bot is in, and names it', LIMIT, async () => {
    const m = machine({ answers: FRESH });

    await runDiscordInit(m.deps);

    assert.deepEqual(between(m.shown, LINES.confirmed, LINES.pairing), [LINES.server]);
    assert.equal(m.pairCalls[0]?.expected.guildId, GUILD);
    assert.equal(count(m.asked, 'server') + count(m.asked, 'invited'), 0);
  });

  it(
    'shows the address that adds the bot to a server with the permissions of the bridge when the bot is in none, waits for Enter and asks Discord again',
    LIMIT,
    async () => {
      const m = machine({
        answers: ['', TOKEN, '', '', ...FRESH.slice(2)],
        guilds: [
          { ok: true, guilds: [] },
          { ok: true, guilds: [] },
        ],
      });

      const result = await runDiscordInit(m.deps);

      assert.equal(result.outcome, 'configured');
      assert.deepEqual(between(m.shown, LINES.confirmed, LINES.pairing), [
        LINES.noServer,
        LINES.invite,
        LINES.invited,
        LINES.noServer,
        LINES.invite,
        LINES.invited,
        LINES.server,
      ]);
      assert.match(LINES.invite, new RegExp(`permissions=${BRIDGE_PERMISSION_NUMBER}$`));
      assert.deepEqual(
        m.calls.filter((call) => call === 'askGuilds'),
        ['askGuilds', 'askGuilds', 'askGuilds'],
      );
      assert.equal(readFileSync(m.files.config, 'utf8'), configText());
    },
  );

  it(
    'waits for the bot to be added at most ASK_LIMIT times, then ends as failed with no file written',
    LIMIT,
    async () => {
      const none: GuildsAnswer = { ok: true, guilds: [] };
      const m = machine({ answers: ['', TOKEN, '', 'done', '', ''], guilds: [none, none, none, none] });

      const result = await runDiscordInit(m.deps);

      assert.deepEqual(result, { outcome: 'failed' });
      assert.equal(count(m.asked, 'invited'), ASK_LIMIT);
      assert.equal(m.calls.includes('pair'), false);
      assert.equal(existsSync(m.files.config), false);
    },
  );

  /** An application whose bot joins a server only through the full OAuth2 code grant. */
  const requiring = { ...asItHasToBe, requiresCodeGrant: true } as ApplicationAnswer;
  const inNoServer: GuildsAnswer = { ok: true, guilds: [] };
  /** Whether a line holds the address that adds a bot to a server. */
  const holdsAddress = (line: string): boolean => line.includes('oauth2/authorize');

  it(
    'shows no address while the application requires the full OAuth2 code grant and the bot is in no server: it says that the switch is on and where it is turned off, waits for Enter, asks Discord again how the application is set up, and shows the address once the switch is off',
    LIMIT,
    async () => {
      const m = machine({
        answers: ['', TOKEN, '', '', '', ...FRESH.slice(2)],
        // In step D3 and after the first Enter the switch is on; after the second it is off.
        application: [requiring, requiring],
        guilds: [inNoServer, inNoServer, inNoServer],
      });

      const result = await runDiscordInit(m.deps);

      assert.equal(result.outcome, 'configured');
      assert.deepEqual(between(m.shown, LINES.confirmed, LINES.pairing), [
        LINES.noServer,
        LINES.codeGrantOn,
        LINES.codeGrantRepair,
        LINES.codeGrantOff,
        LINES.noServer,
        LINES.codeGrantOn,
        LINES.codeGrantRepair,
        LINES.codeGrantOff,
        LINES.noServer,
        LINES.invite,
        LINES.invited,
        LINES.server,
      ]);
      // The application is asked for again after each Enter, and then the servers; all with the token.
      assert.deepEqual(m.calls, [
        'askBot',
        'askApplication',
        'askGuilds',
        'askApplication',
        'askGuilds',
        'askApplication',
        'askGuilds',
        'askGuilds',
        'pair',
        'prove',
      ]);
      assert.deepEqual([...new Set(m.tokens)], [TOKEN]);
      // The address stands in one line, which was shown when the switch was off.
      assert.deepEqual(m.shown.filter(holdsAddress), [LINES.invite]);
      assert.deepEqual(
        m.asked
          .filter(({ question }) => question === LINES.codeGrantOff)
          .map(({ secret, fallback }) => [secret, fallback]),
        [
          [false, undefined],
          [false, undefined],
        ],
      );
      for (const line of [LINES.codeGrantOn, LINES.codeGrantRepair, LINES.codeGrantOff]) {
        assert.match(line, /[가-힣]/);
        assert.match(line, /Requires OAuth2 Code Grant/);
        assert.doesNotMatch(line, /\n/);
      }
      assert.match(LINES.codeGrantRepair, /Developer Portal.*Bot 페이지/);
      assert.equal(readFileSync(m.files.config, 'utf8'), configText());
    },
  );

  it(
    'waits for the switch to be turned off at most ASK_LIMIT times, then ends as failed: no address was shown and no file written',
    LIMIT,
    async () => {
      const m = machine({
        answers: ['', TOKEN, '', 'done', '', ''],
        application: [requiring, requiring, requiring, requiring],
        guilds: [inNoServer, inNoServer, inNoServer, inNoServer],
      });
      const before = snapshot(m.home);

      const result = await runDiscordInit(m.deps);

      assert.deepEqual(result, { outcome: 'failed' });
      assert.equal(count(m.asked, 'code-grant'), ASK_LIMIT);
      assert.equal(count(m.asked, 'invited'), 0);
      assert.deepEqual(m.shown.slice(-5), [
        LINES.noServer,
        LINES.codeGrantOn,
        LINES.codeGrantRepair,
        '같은 질문을 3번 넘게 물을 수 없어 설정을 중단합니다.',
        LINES.nothingWritten,
      ]);
      assert.deepEqual(m.shown.filter(holdsAddress), []);
      assert.equal(m.unasked(), 1, 'nothing was asked after the third Enter');
      assert.equal(m.calls.includes('pair'), false);
      assert.deepEqual(snapshot(m.home), withConfigDir(before));
    },
  );

  it(
    'says nothing of the code grant where the bot is in a server already, and takes only a plain yes for the switch being on',
    LIMIT,
    async () => {
      // The address is needed by nobody: the bot is in its server.
      const inAServer = machine({ answers: FRESH, application: [requiring] });
      assert.equal((await runDiscordInit(inAServer.deps)).outcome, 'configured');
      assert.deepEqual(between(inAServer.shown, LINES.confirmed, LINES.pairing), [LINES.server]);
      assert.deepEqual(
        inAServer.shown.filter((line) => line.includes('Code Grant')),
        [],
      );
      assert.deepEqual(inAServer.calls, ['askBot', 'askApplication', 'askGuilds', 'pair', 'prove']);

      // An answer that does not say whether the grant is required, or says it otherwise, shows the address.
      const { requiresCodeGrant: _unsaid, ...unsaid } = asItHasToBe as ApplicationAnswer & {
        requiresCodeGrant?: boolean;
      };
      const notPlainlyOn: readonly unknown[] = [
        unsaid,
        { ...unsaid, requiresCodeGrant: 'true' },
        { ...unsaid, requiresCodeGrant: 1 },
        { ...unsaid, requiresCodeGrant: null },
        { ...unsaid, requiresCodeGrant: false },
      ];
      for (const application of notPlainlyOn) {
        const m = machine({
          answers: ['', TOKEN, '', ...FRESH.slice(2)],
          application: [application],
          guilds: [inNoServer],
        });
        assert.equal((await runDiscordInit(m.deps)).outcome, 'configured', JSON.stringify(application));
        assert.deepEqual(between(m.shown, LINES.confirmed, LINES.pairing), [
          LINES.noServer,
          LINES.invite,
          LINES.invited,
          LINES.server,
        ]);
        assert.equal(count(m.asked, 'code-grant'), 0);
      }
    },
  );

  it(
    'goes on when the bot is in a server by the time the person presses Enter, although the switch is still on: it shows no address and says nothing more of the switch',
    LIMIT,
    async () => {
      const m = machine({
        answers: ['', TOKEN, '', ...FRESH.slice(2)],
        // The switch is on in step D3 and after the Enter; the bot was added to a server meanwhile.
        application: [requiring, requiring],
        guilds: [inNoServer],
      });

      const result = await runDiscordInit(m.deps);

      assert.equal(result.outcome, 'configured');
      assert.deepEqual(between(m.shown, LINES.confirmed, LINES.pairing), [
        LINES.noServer,
        LINES.codeGrantOn,
        LINES.codeGrantRepair,
        LINES.codeGrantOff,
        LINES.server,
      ]);
      assert.deepEqual(m.shown.filter(holdsAddress), []);
      assert.deepEqual(m.calls, [
        'askBot',
        'askApplication',
        'askGuilds',
        'askApplication',
        'askGuilds',
        'pair',
        'prove',
      ]);
      assert.equal(readFileSync(m.files.config, 'utf8'), configText());
    },
  );

  it(
    'lets the person try again while Discord does not say how the application is set up now, and ends as failed when Discord refuses the token there',
    LIMIT,
    async () => {
      const noAnswers: Scripted<ApplicationAnswer> = [
        { ok: false, problem: 'unreachable' },
        new Error(`loud: ${TOKEN}`),
        { ...asItHasToBe, applicationId: 'bridge' },
        { ok: true },
      ];
      for (const noAnswer of noAnswers) {
        const m = machine({
          answers: ['', TOKEN, '', 'y', '', ...FRESH.slice(2)],
          application: [requiring, noAnswer],
          guilds: [inNoServer, inNoServer],
        });
        assert.equal((await runDiscordInit(m.deps)).outcome, 'configured');
        assert.deepEqual(between(m.shown, LINES.confirmed, LINES.pairing), [
          LINES.noServer,
          LINES.codeGrantOn,
          LINES.codeGrantRepair,
          LINES.codeGrantOff,
          LINES.unreachable,
          `${LINES.retry} [y]`,
          LINES.noServer,
          LINES.invite,
          LINES.invited,
          LINES.server,
        ]);
      }

      const refused = machine({
        answers: ['', TOKEN, '', ...FRESH.slice(2)],
        application: [requiring, { ok: false, problem: 'token_refused', status: 401 }],
        guilds: [inNoServer],
      });
      assert.deepEqual(await runDiscordInit(refused.deps), { outcome: 'failed' });
      assert.deepEqual(refused.shown.slice(-4), [
        LINES.codeGrantOff,
        LINES.tokenRefused,
        LINES.tokenRepair,
        LINES.nothingWritten,
      ]);
      assert.deepEqual(refused.shown.filter(holdsAddress), []);
      assert.equal(refused.calls.includes('pair'), false);
    },
  );

  it(
    'lists the servers by name when the bot is in several, says that it belongs in the owner’s own server alone, and takes the one the person names by its number',
    LIMIT,
    async () => {
      const several: GuildsAnswer = {
        ok: true,
        guilds: [
          { id: OTHER_GUILD, name: 'friends' },
          { id: GUILD, name: 'machines' },
          { id: STRANGER, name: '' },
        ],
      };
      const m = machine({
        answers: ['', TOKEN, '', '0', '4', 'machines', '2', ...FRESH.slice(2)],
        guilds: [several],
      });

      const result = await runDiscordInit(m.deps);

      // The question is asked at most ASK_LIMIT times as well: the fourth answer was never read.
      assert.deepEqual(result, { outcome: 'failed' });
      assert.deepEqual(between(m.shown, LINES.confirmed, LINES.nothingWritten), [
        '봇이 서버 3곳에 들어가 있습니다.',
        LINES.ownServerAlone,
        '1번: friends',
        '2번: machines',
        '3번: (이름 없음)',
        LINES.whichServer,
        '1부터 3까지의 번호로 답해 주세요.',
        LINES.whichServer,
        '1부터 3까지의 번호로 답해 주세요.',
        LINES.whichServer,
        '1부터 3까지의 번호로 답해 주세요.',
        '같은 질문을 3번 넘게 물을 수 없어 설정을 중단합니다.',
      ]);

      const chosen = machine({ answers: ['', TOKEN, '2', ...FRESH.slice(2)], guilds: [several] });
      assert.equal((await runDiscordInit(chosen.deps)).outcome, 'configured');
      assert.equal(chosen.pairCalls[0]?.expected.guildId, GUILD);
      assert.equal(readFileSync(chosen.files.config, 'utf8'), configText());
      const first = machine({ answers: ['', TOKEN, ' 1 ', ...FRESH.slice(2)], guilds: [several] });
      assert.equal((await runDiscordInit(first.deps)).outcome, 'configured');
      assert.equal(first.pairCalls[0]?.expected.guildId, OTHER_GUILD);
      // A number written otherwise than in plain digits names no server.
      for (const otherwise of ['2.0', '0x2', '2e0', '+2', '-0']) {
        const again = machine({ answers: ['', TOKEN, otherwise, '2', ...FRESH.slice(2)], guilds: [several] });
        assert.equal((await runDiscordInit(again.deps)).outcome, 'configured', otherwise);
        assert.equal(count(again.asked, 'server'), 2, otherwise);
        assert.equal(again.pairCalls[0]?.expected.guildId, GUILD, otherwise);
      }
    },
  );

  it(
    'shows the name of a server on one line and without a character a terminal acts on, and never trusts the list to be well-formed',
    LIMIT,
    async () => {
      const listed = {
        ok: true,
        guilds: [
          { id: OTHER_GUILD, name: `fri${ESCAPE}[2Jends\nand ${ZERO_WIDTH_SPACE}more` },
          { id: 'general', name: 'no id' },
          { name: 'no id either' },
          null,
          { id: OTHER_GUILD, name: 'listed twice' },
          { id: GUILD, name: 42 },
        ],
      };
      const m = machine({ answers: ['', TOKEN, '2', ...FRESH.slice(2)], guilds: [listed] });

      const result = await runDiscordInit(m.deps);

      assert.equal(result.outcome, 'configured');
      assert.deepEqual(between(m.shown, LINES.ownServerAlone, LINES.whichServer), [
        '1번: fri [2Jends and more',
        '2번: (이름 없음)',
      ]);
      assert.equal(m.pairCalls[0]?.expected.guildId, GUILD);

      // One server without a name it could show is the server all the same.
      const unnamed = machine({ answers: FRESH, guilds: [{ ok: true, guilds: [{ id: GUILD, name: '' }] }] });
      await runDiscordInit(unnamed.deps);
      assert.deepEqual(between(unnamed.shown, LINES.confirmed, LINES.pairing), [
        '봇이 서버 한 곳에 들어가 있습니다.',
      ]);
    },
  );

  /** A bot that is in three servers: the second is the server of these tests, and the third has no name to show. */
  const SEVERAL: GuildsAnswer = {
    ok: true,
    guilds: [
      { id: OTHER_GUILD, name: 'friends' },
      { id: GUILD, name: 'machines' },
      { id: STRANGER, name: '' },
    ],
  };
  /** The last line of the list of those servers: the question for the number follows it. */
  const LAST_LISTED = '3번: (이름 없음)';
  /** What a person types on a fresh machine whose bot is in those servers, behind the number of the server. */
  const BEHIND_THE_SERVER: readonly string[] = FRESH.slice(2);

  it(
    'names the server the person chose on a line of its own before the pairing begins: by its name, and by its number where it has no name to show',
    LIMIT,
    async () => {
      const chosen = machine({ answers: ['', TOKEN, '2', ...BEHIND_THE_SERVER], guilds: [SEVERAL] });
      assert.equal((await runDiscordInit(chosen.deps)).outcome, 'configured');
      assert.deepEqual(between(chosen.shown, LAST_LISTED, LINES.pairing), [
        LINES.whichServer,
        LINES.chosenServer,
      ]);
      assert.equal(chosen.pairCalls[0]?.expected.guildId, GUILD);

      const first = machine({ answers: ['', TOKEN, '1', ...BEHIND_THE_SERVER], guilds: [SEVERAL] });
      assert.equal((await runDiscordInit(first.deps)).outcome, 'configured');
      assert.deepEqual(between(first.shown, LAST_LISTED, LINES.pairing), [
        LINES.whichServer,
        '이 머신이 쓸 서버: friends',
      ]);
      assert.equal(first.pairCalls[0]?.expected.guildId, OTHER_GUILD);

      const unnamed = machine({ answers: ['', TOKEN, '3', ...BEHIND_THE_SERVER], guilds: [SEVERAL] });
      assert.equal((await runDiscordInit(unnamed.deps)).outcome, 'configured');
      assert.deepEqual(between(unnamed.shown, LAST_LISTED, LINES.pairing), [
        LINES.whichServer,
        '이 머신이 쓸 서버: 3번 (이름 없음)',
      ]);
      assert.equal(unnamed.pairCalls[0]?.expected.guildId, STRANGER);

      // The line follows the answer that named a server, and no other: one that named none is
      // asked for again first, and where no server was chosen the line is never said.
      const again = machine({ answers: ['', TOKEN, '7', '2', ...BEHIND_THE_SERVER], guilds: [SEVERAL] });
      assert.equal((await runDiscordInit(again.deps)).outcome, 'configured');
      assert.deepEqual(between(again.shown, LAST_LISTED, LINES.pairing), [
        LINES.whichServer,
        '1부터 3까지의 번호로 답해 주세요.',
        LINES.whichServer,
        LINES.chosenServer,
      ]);
      const never = machine({ answers: ['', TOKEN, '7', '8', '9'], guilds: [SEVERAL] });
      assert.deepEqual(await runDiscordInit(never.deps), { outcome: 'failed' });
      assert.deepEqual(
        never.shown.filter((line) => line.startsWith('이 머신이 쓸 서버:')),
        [],
      );
      // A bot that is in one server has that server named by the line of its own, as before.
      const one = machine({ answers: FRESH });
      assert.equal((await runDiscordInit(one.deps)).outcome, 'configured');
      assert.deepEqual(between(one.shown, LINES.confirmed, LINES.pairing), [LINES.server]);
    },
  );

  it(
    'takes no line that was typed before the list of servers was shown, whatever it says: the number of a server is not looked at, a line says which lines are taken, and the question is asked again',
    LIMIT,
    async () => {
      for (const typed of ['1', '2', '3', ' 1 ', '', 'machines', 'y']) {
        const m = machine({
          answers: ['', TOKEN, '2', ...BEHIND_THE_SERVER],
          guilds: [SEVERAL],
          typedAheadOfServers: [typed],
        });

        const result = await runDiscordInit(m.deps);

        assert.equal(result.outcome, 'configured', JSON.stringify(typed));
        assert.deepEqual(
          between(m.shown, LAST_LISTED, LINES.pairing),
          [LINES.whichServer, LINES.serverTypedAhead, LINES.whichServer, LINES.chosenServer],
          JSON.stringify(typed),
        );
        assert.equal(count(m.asked, 'server'), 2, JSON.stringify(typed));
        // The server is the one whose number was typed once the list could be read.
        assert.equal(m.pairCalls[0]?.expected.guildId, GUILD, JSON.stringify(typed));
        assert.equal(m.unasked(), 0, JSON.stringify(typed));
      }
      assert.match(LINES.serverTypedAhead, /[가-힣]/);
      assert.doesNotMatch(LINES.serverTypedAhead, /\n|[0-9]/);
    },
  );

  it(
    'counts a line that was typed ahead of the list as an asking: a number typed ahead ASK_LIMIT times chooses no server, no pairing begins, and nothing is written',
    LIMIT,
    async () => {
      const m = machine({
        answers: ['', TOKEN, '2', ...BEHIND_THE_SERVER],
        guilds: [SEVERAL],
        typedAheadOfServers: ['1', '1', '1'],
      });
      const before = snapshot(m.home);

      const result = await runDiscordInit(m.deps);

      assert.deepEqual(result, { outcome: 'failed' });
      assert.deepEqual(m.shown.slice(-8), [
        LINES.whichServer,
        LINES.serverTypedAhead,
        LINES.whichServer,
        LINES.serverTypedAhead,
        LINES.whichServer,
        LINES.serverTypedAhead,
        LINES.askedTooOften,
        LINES.nothingWritten,
      ]);
      assert.equal(count(m.asked, 'server'), ASK_LIMIT);
      assert.equal(
        m.unasked(),
        1 + BEHIND_THE_SERVER.length,
        'the number that was typed once the list could be read was still asked for',
      );
      assert.equal(m.calls.includes('pair'), false);
      assert.deepEqual(snapshot(m.home), withConfigDir(before));
      // No timer is left behind: each has fired or was cancelled.
      assert.deepEqual(
        m.timers.filter(({ fired, cancelled }) => !fired && !cancelled),
        [],
      );

      // Two lines typed ahead leave one asking: the number that is typed then is taken.
      const two = machine({
        answers: ['', TOKEN, '2', ...BEHIND_THE_SERVER],
        guilds: [SEVERAL],
        typedAheadOfServers: ['1', '3'],
      });
      assert.equal((await runDiscordInit(two.deps)).outcome, 'configured');
      assert.deepEqual(between(two.shown, LAST_LISTED, LINES.pairing), [
        LINES.whichServer,
        LINES.serverTypedAhead,
        LINES.whichServer,
        LINES.serverTypedAhead,
        LINES.whichServer,
        LINES.chosenServer,
      ]);
      assert.equal(two.pairCalls[0]?.expected.guildId, GUILD);
    },
  );

  /**
   * A machine whose bot is in several servers and whose person answers the question for the
   * number of the server when the test says so, and no sooner: `asked(n)` resolves with what
   * types the answer to its n-th asking.
   */
  function serverAnsweredByHand(options: Options): {
    m: Machine;
    asked(times: number): Promise<(line: string) => void>;
    /** The timers that count how long something has been shown and have neither fired nor been cancelled. */
    counting(): Timer[];
  } {
    const m = machine(options);
    const typing: ((line: string) => void)[] = [];
    const ask = m.deps.prompter.ask.bind(m.deps.prompter);
    m.deps.prompter.ask = (question, settings) => {
      if (question !== LINES.whichServer) return ask(question, settings);
      m.shown.push(question);
      return new Promise((resolve) => {
        typing.push(resolve);
      });
    };
    return {
      m,
      asked: async (times) => {
        for (let turns = 0; typing.length < times; turns += 1) {
          assert.ok(turns < 1000, `the number of the server was not asked for ${times} times`);
          await turn();
        }
        return typing[times - 1] as (line: string) => void;
      },
      counting: () =>
        m.timers.filter(({ ms, fired, cancelled }) => ms <= CONFIRMATION_READ_MS && !fired && !cancelled),
    };
  }

  it(
    'takes a line for the number of the server once the list has been on the screen for CONFIRMATION_READ_MS, counted from the first asking in two halves, one timer after the other: a timer that is found due opens nothing by itself, and the count ends with the question',
    LIMIT,
    async () => {
      const half = CONFIRMATION_READ_MS / 2;
      const { m, asked, counting } = serverAnsweredByHand({
        answers: ['', TOKEN, ...BEHIND_THE_SERVER],
        guilds: [SEVERAL],
      });
      const result = runDiscordInit(m.deps);

      // No time has passed: the line was there before the list was.
      const first = await asked(1);
      const atFirst = counting().map(({ ms }) => ms);
      first('1');

      // Half the time has passed, as for a program that stood still and finds its timer due.
      const second = await asked(2);
      const askedAgain = counting().map(({ ms }) => ms);
      counting()[0]?.fire();
      const afterTheFirstHalf = counting().map(({ ms }) => ms);
      second('1');

      // The whole time has passed.
      const third = await asked(3);
      counting()[0]?.fire();
      const afterBothHalves = counting();
      const before = [...m.calls];
      third('2');

      assert.equal((await result).outcome, 'configured');
      // One timer counts at a time, and the second half is set when the first is over.
      assert.deepEqual(
        [atFirst, askedAgain, afterTheFirstHalf, afterBothHalves],
        [[half], [half], [half], []],
      );
      assert.deepEqual(between(m.shown, LAST_LISTED, LINES.pairing), [
        LINES.whichServer,
        LINES.serverTypedAhead,
        LINES.whichServer,
        LINES.serverTypedAhead,
        LINES.whichServer,
        LINES.chosenServer,
      ]);
      // Neither line that came too early chose the first server: the pairing waits in the second.
      assert.equal(before.includes('pair'), false);
      assert.equal(m.pairCalls[0]?.expected.guildId, GUILD);
      // The list had its two halves, and so had the number that confirms the owner behind it.
      assert.deepEqual(
        m.timers.map(({ ms }) => ms).filter((ms) => ms <= CONFIRMATION_READ_MS),
        [half, half, half, half],
      );
      assert.deepEqual(
        m.timers.filter(({ fired, cancelled }) => !fired && !cancelled),
        [],
      );
    },
  );

  it(
    'takes the line that follows a number it refused as soon as it comes, and stops the count when the input ends at the question: no pairing begins, nothing is written, and no timer is left behind',
    LIMIT,
    async () => {
      // The person reads the list, mistypes the number and types it again at once.
      const { m, asked, counting } = serverAnsweredByHand({
        answers: ['', TOKEN, ...BEHIND_THE_SERVER],
        guilds: [SEVERAL],
      });
      const result = runDiscordInit(m.deps);
      const first = await asked(1);
      m.read();
      first('22');
      const second = await asked(2);
      const whileAskedAgain = counting();
      second('2');
      assert.equal((await result).outcome, 'configured');
      assert.deepEqual(whileAskedAgain, []);
      assert.deepEqual(between(m.shown, LAST_LISTED, LINES.pairing), [
        LINES.whichServer,
        '1부터 3까지의 번호로 답해 주세요.',
        LINES.whichServer,
        LINES.chosenServer,
      ]);

      const ended = machine({ answers: ['', TOKEN], guilds: [SEVERAL] });
      const ask = ended.deps.prompter.ask.bind(ended.deps.prompter);
      ended.deps.prompter.ask = (question, settings) =>
        question === LINES.whichServer
          ? Promise.reject(new Error('the input ended'))
          : ask(question, settings);
      assert.deepEqual(await runDiscordInit(ended.deps), { outcome: 'cancelled' });
      assert.deepEqual(ended.shown.slice(-2), ['입력이 끝나 설정을 중단합니다.', LINES.nothingWritten]);
      assert.equal(ended.calls.includes('pair'), false);
      assert.deepEqual(readdirSync(ended.files.dir), []);
      assert.deepEqual(
        ended.timers.map(({ ms, fired, cancelled }) => [ms, fired, cancelled]),
        [[CONFIRMATION_READ_MS / 2, false, true]],
      );
    },
  );

  it(
    'begins to count when the list of servers is on the screen, and not while Discord is still asked for it: however long Discord takes, a line that was typed meanwhile is not looked at',
    LIMIT,
    async () => {
      const m = machine({
        answers: ['', TOKEN, '2', ...BEHIND_THE_SERVER],
        typedAheadOfServers: ['1'],
      });
      // Discord takes its time over the servers: it answers when the test says so.
      let listed: (servers: GuildsAnswer) => void = () => {};
      m.deps.discord.askGuilds = () => {
        m.calls.push('askGuilds');
        return new Promise((resolve) => {
          listed = resolve;
        });
      };
      // What was on the screen each time a count began.
      const onScreen: (string | undefined)[] = [];
      const after = m.deps.after;
      m.deps.after = (ms, fn) => {
        if (ms <= CONFIRMATION_READ_MS) onScreen.push(m.shown.at(-1));
        return after(ms, fn);
      };
      const result = runDiscordInit(m.deps);
      for (let turns = 0; !m.calls.includes('askGuilds'); turns += 1) {
        assert.ok(turns < 1000, 'Discord was not asked for the servers');
        await turn();
      }

      // The time a line has to wait passes while Discord is asked: nothing counts it yet.
      const counted = m.timers.filter(({ ms }) => ms <= CONFIRMATION_READ_MS).length;
      m.read();
      listed(SEVERAL);

      assert.equal((await result).outcome, 'configured');
      assert.equal(counted, 0, 'a count began before the list was shown');
      // The count for the list began behind its last line, before the question was asked, and
      // the count for the number that confirms the owner behind the lines about the account.
      assert.equal(onScreen[0], LAST_LISTED);
      assert.equal(onScreen.length, 4);
      assert.deepEqual(between(m.shown, LAST_LISTED, LINES.pairing), [
        LINES.whichServer,
        LINES.serverTypedAhead,
        LINES.whichServer,
        LINES.chosenServer,
      ]);
      assert.equal(m.pairCalls[0]?.expected.guildId, GUILD);
      assert.equal(m.unasked(), 0);
    },
  );

  /**
   * Puts the conversation of a machine on a terminal of its own, with the real prompter: what
   * is written to `input` is typed there, whenever it is written.
   */
  function serversOnTerminal(m: Machine): {
    input: PassThrough;
    /** Everything the terminal has shown. */
    printed(): string;
    /** How often the question for the number of the server stands on the terminal. */
    asked(): number;
    /** Resolves once the terminal shows `text`. */
    shows(text: string): Promise<void>;
    /** The next line of the input that no question has taken. */
    nextLine(): Promise<string>;
    close(): void;
  } {
    const input = new PassThrough();
    const output = new PassThrough();
    let printed = '';
    output.on('data', (chunk: Buffer) => {
      printed += chunk.toString('utf8');
    });
    const terminal = createTerminalPrompter(input, output);
    m.deps.prompter = terminal;
    return {
      input,
      printed: () => printed,
      asked: () => printed.split(LINES.whichServer).length - 1,
      shows: async (text) => {
        for (let turns = 0; !printed.includes(text); turns += 1) {
          assert.ok(turns < 1000, `the terminal never showed: ${text}`);
          await turn();
        }
      },
      nextLine: () => terminal.ask('the next line'),
      close: () => terminal.close(),
    };
  }

  it(
    'chooses no server over the number that was typed at the terminal while Discord was still asked whose token it is: the terminal hands the line to the question at once, and the question takes the number that is typed once the list could be read',
    LIMIT,
    async () => {
      const m = machine({ answers: [], guilds: [SEVERAL] });
      // Discord takes its time over the first question about the token.
      let confirm: (bot: BotAnswer) => void = () => {};
      m.deps.discord.askBot = () => {
        m.calls.push('askBot');
        return new Promise((resolve) => {
          confirm = resolve;
        });
      };
      const terminal = serversOnTerminal(m);
      try {
        const result = runDiscordInit(m.deps);
        terminal.input.write(`\n${TOKEN}\n`);
        for (let turns = 0; !m.calls.includes('askBot'); turns += 1) {
          assert.ok(turns < 1000, 'Discord was not asked whose token it is');
          await turn();
        }
        // Typed while the token is checked: no server has been listed yet.
        terminal.input.write('1\n');
        await turn();
        const whileItWaits = terminal.printed();
        confirm(namedBot);
        await terminal.shows(`${LINES.whichServer} ${LINES.serverTypedAhead}\n${LINES.whichServer} `);
        const afterTheLine = [...m.calls];
        // The person reads the list, and types the number of the second server with a space on either side.
        m.read();
        terminal.input.write(' 2 \n');
        // And then, once they have read who wrote the code, the number that confirms the owner and the rest.
        await terminal.shows(LINES.isOwner);
        m.read();
        terminal.input.write(`${NUMBER}\n${KEY}\n\n${MODEL}\n\n\n`);

        assert.equal((await result).outcome, 'configured');
        assert.equal(whileItWaits.includes('서버'), false, 'a server was named while the token was checked');
        // The line answered the question, and chose no server: no pairing began over it.
        assert.equal(afterTheLine.includes('pair'), false);
        assert.equal(terminal.asked(), 2);
        assert.ok(
          terminal.printed().includes(`${LINES.whichServer} ${LINES.chosenServer}\n${LINES.pairing}\n`),
          'the server that was chosen was not named before the pairing began',
        );
        assert.equal(m.pairCalls.length, 1);
        assert.equal(m.pairCalls[0]?.expected.guildId, GUILD);
      } finally {
        terminal.close();
      }
    },
  );

  it(
    'takes none of a thousand numbers that were typed at the terminal before the list of servers was shown: ASK_LIMIT of them are used up, no server is chosen, no pairing begins, and the rest is left unread',
    LIMIT,
    async () => {
      // Every number from 1 to 1000: the first three name the three servers.
      const flood = Array.from({ length: 1000 }, (_, at) => String(at + 1));
      const m = machine({ answers: [], guilds: [SEVERAL] });
      const terminal = serversOnTerminal(m);
      const before = snapshot(m.home);
      try {
        const result = runDiscordInit(m.deps);
        // Enter for the name of the machine, the token and the numbers, pasted in one piece.
        terminal.input.write(`\n${TOKEN}\n${flood.map((line) => `${line}\n`).join('')}`);

        assert.deepEqual(await result, { outcome: 'failed' });
        assert.equal(m.calls.includes('pair'), false);
        assert.deepEqual(snapshot(m.home), withConfigDir(before));
        assert.equal(terminal.asked(), ASK_LIMIT);
        assert.ok(
          terminal
            .printed()
            .endsWith(
              `${`${LINES.whichServer} ${LINES.serverTypedAhead}\n`.repeat(ASK_LIMIT)}${LINES.askedTooOften}\n${LINES.nothingWritten}\n`,
            ),
          'the conversation did not end over the lines that were typed ahead',
        );
        assert.equal(terminal.printed().includes('이 머신이 쓸 서버:'), false, 'a server was chosen');
        // The line behind those three was taken by no question.
        assert.equal(await terminal.nextLine(), flood[ASK_LIMIT]);
      } finally {
        terminal.close();
      }
    },
  );

  it(
    'chooses no server over prepared input that ends: the number among the lines that were there before the list was shown is not taken, and the end of the input cancels with nothing written',
    LIMIT,
    async () => {
      const m = machine({ answers: [], guilds: [SEVERAL] });
      const terminal = serversOnTerminal(m);
      const before = snapshot(m.home);
      try {
        const result = runDiscordInit(m.deps);
        // Everything is there from the start, as from a file or a pipe, and then the input ends.
        terminal.input.end(`\n${TOKEN}\n2\n`);

        assert.deepEqual(await result, { outcome: 'cancelled' });
        assert.ok(
          terminal.printed().includes(`${LINES.whichServer} ${LINES.serverTypedAhead}\n`),
          'the number that was there before the list was shown was not refused',
        );
        assert.ok(
          terminal.printed().endsWith(`입력이 끝나 설정을 중단합니다.\n${LINES.nothingWritten}\n`),
          'the conversation did not end with the input',
        );
        assert.equal(terminal.printed().includes('이 머신이 쓸 서버:'), false, 'a server was chosen');
        assert.equal(m.calls.includes('pair'), false);
        assert.deepEqual(snapshot(m.home), withConfigDir(before));
      } finally {
        terminal.close();
      }
    },
  );

  it(
    'lets the person try again while Discord does not list the servers, and ends as failed when Discord refuses the token there',
    LIMIT,
    async () => {
      const noAnswers: Scripted<GuildsAnswer> = [
        { ok: false, problem: 'unreachable' },
        new Error('the request failed'),
        { ok: true, guilds: 'machines' },
        { ok: true },
      ];
      for (const noAnswer of noAnswers) {
        const m = machine({ answers: ['', TOKEN, 'y', ...FRESH.slice(2)], guilds: [noAnswer] });
        assert.equal((await runDiscordInit(m.deps)).outcome, 'configured');
        assert.deepEqual(between(m.shown, LINES.confirmed, LINES.pairing), [
          LINES.unreachable,
          `${LINES.retry} [y]`,
          LINES.server,
        ]);
      }

      const refused = machine({
        answers: FRESH,
        guilds: [{ ok: false, problem: 'token_refused', status: 401 }],
      });
      assert.deepEqual(await runDiscordInit(refused.deps), { outcome: 'failed' });
      assert.deepEqual(refused.shown.slice(-3), [
        LINES.tokenRefused,
        LINES.tokenRepair,
        LINES.nothingWritten,
      ]);
      assert.equal(refused.calls.includes('pair'), false);
    },
  );
});

// ----------------------------------------------------------------------------- step D5

describe('runDiscordInit: step D5, the owner and the machine channel', () => {
  /** A pairing a test settles by hand. */
  function heldPairing(): {
    pair: DiscordInitDeps['pair'];
    resolve(paired: unknown): void;
    reject(error: unknown): void;
  } {
    let resolve: (paired: unknown) => void = () => {};
    let reject: (error: unknown) => void = () => {};
    const settled = new Promise<unknown>((onPaired, onFailed) => {
      resolve = onPaired;
      reject = onFailed;
    });
    return {
      pair: () => settled as Promise<Paired>,
      resolve: (paired) => resolve(paired),
      reject: (error) => reject(error),
    };
  }

  /** Resolves once the pairing of a machine was started. */
  async function pairingStarted(m: Machine): Promise<PairCall> {
    for (let turns = 0; m.pairCalls.length === 0; turns += 1) {
      assert.ok(turns < 1000, 'the pairing was never started');
      await turn();
    }
    return m.pairCalls[0] as PairCall;
  }

  it(
    'shows the code only when the pairing says that it listens, once, and says before that it connects and how long it waits',
    LIMIT,
    async () => {
      const held = heldPairing();
      const m = machine({ answers: FRESH, pair: held.pair });
      const result = runDiscordInit(m.deps);
      const call = await pairingStarted(m);

      const beforeItListens = [...m.shown];
      call.listening();
      call.listening();
      const whileItListens = [...m.shown];
      held.resolve(theOwner);

      assert.equal((await result).outcome, 'configured');
      assert.deepEqual(beforeItListens.slice(-3), [LINES.pairing, LINES.connecting, LINES.waiting]);
      assert.deepEqual(whileItListens.slice(beforeItListens.length), [LINES.writeCode]);
      assert.equal(m.shown.filter((line) => line.includes(CODE)).length, 1);
      assert.equal(call.signal.aborted, false);
    },
  );

  it('never waits for a code that is no pairing code of Discord', LIMIT, async () => {
    const codes: readonly unknown[] = [
      '',
      '48291',
      '4829130',
      '12345678',
      '48291x',
      ' 482913',
      482_913,
      undefined,
      null,
    ];
    for (const code of codes) {
      const m = machine({ answers: FRESH, pairingCode: () => code as string });

      const result = await runDiscordInit(m.deps);

      assert.deepEqual(result, { outcome: 'failed' }, String(code));
      assert.deepEqual(m.shown.slice(-2), [LINES.noCode, LINES.nothingWritten]);
      assert.equal(m.calls.includes('pair'), false, String(code));
    }
  });

  it(
    'says where the code belongs when the pairing tells of a code that made nobody the owner, and goes on waiting',
    LIMIT,
    async () => {
      const held = heldPairing();
      const m = machine({ answers: FRESH, pair: held.pair });
      const result = runDiscordInit(m.deps);
      const call = await pairingStarted(m);
      call.listening();
      const from = m.shown.length;

      for (const note of ['in_thread', 'in_dm', 'elsewhere', 'unchecked', 'in_thread'] as const)
        call.note(note);
      // What is no such note says nothing.
      for (const note of ['wrong', 'toString', '', undefined, 42]) call.note(note as PairingNote);
      const told = m.shown.slice(from);
      held.resolve(theOwner);
      await result;
      // The pairing is over: what it tells now is said to nobody.
      call.note('in_thread');

      assert.deepEqual(told, [
        '스레드 안에 쓴 코드는 받지 않습니다. 채널에 바로 써 주세요.',
        'DM으로 보낸 코드는 받지 않습니다. 서버의 텍스트 채널에 써 주세요.',
        '코드가 온 곳은 텍스트 채널이 아닙니다. 서버의 텍스트 채널에 써 주세요.',
        '코드가 온 채널을 Discord에 확인하지 못했습니다. 코드를 한 번 더 써 주세요.',
        '스레드 안에 쓴 코드는 받지 않습니다. 채널에 바로 써 주세요.',
      ]);
      assert.equal(m.shown.filter((line) => line.startsWith('스레드 안에 쓴 코드')).length, 2);
      assert.equal((await result).outcome, 'configured');
    },
  );

  /** What the conversation says while the pairing waits and tells of a code in another server. */
  async function toldOfAnotherServer(options: Options): Promise<{ m: Machine; told: string[] }> {
    const held = heldPairing();
    const m = machine({ ...options, pair: held.pair });
    const result = runDiscordInit(m.deps);
    const call = await pairingStarted(m);
    call.listening();
    const from = m.shown.length;
    call.note('in_other_server');
    const told = m.shown.slice(from);
    held.resolve(theOwner);
    assert.equal((await result).outcome, 'configured');
    return { m, told };
  }

  it(
    'says at once that a code in another server is not taken, names the server it waits in as step D4 showed it, and goes on waiting',
    LIMIT,
    async () => {
      // The one server the bot was found in.
      const one = await toldOfAnotherServer({ answers: FRESH });
      assert.ok(one.m.shown.includes(LINES.server));
      assert.deepEqual(one.told, [LINES.inOtherServer]);
      assert.equal(readFileSync(one.m.files.config, 'utf8'), configText());

      // Of several, the one the person named by its number.
      const several: GuildsAnswer = {
        ok: true,
        guilds: [
          { id: OTHER_GUILD, name: 'friends' },
          { id: GUILD, name: 'machines' },
        ],
      };
      const second = await toldOfAnotherServer({
        answers: ['', TOKEN, '2', ...FRESH.slice(2)],
        guilds: [several],
      });
      assert.deepEqual(second.told, [LINES.inOtherServer]);
      const first = await toldOfAnotherServer({
        answers: ['', TOKEN, '1', ...FRESH.slice(2)],
        guilds: [several],
      });
      assert.deepEqual(first.told, [
        '다른 서버에 쓴 코드는 받지 않습니다. 이 서버의 텍스트 채널에 써 주세요: friends',
      ]);

      // The name is the one that was shown: on one line, without a character a terminal acts on.
      const dressed = await toldOfAnotherServer({
        answers: FRESH,
        guilds: [
          { ok: true, guilds: [{ id: GUILD, name: `mach${ESCAPE}[2Jines\nof ${ZERO_WIDTH_SPACE}mine` }] },
        ],
      });
      assert.ok(dressed.m.shown.includes('봇이 들어가 있는 서버: mach [2Jines of mine'));
      assert.deepEqual(dressed.told, [
        '다른 서버에 쓴 코드는 받지 않습니다. 이 서버의 텍스트 채널에 써 주세요: mach [2Jines of mine',
      ]);

      for (const line of [LINES.inOtherServer, LINES.inOtherServerThanTheUnnamed]) {
        assert.match(line, /[가-힣]/);
        assert.doesNotMatch(line, /\n/);
      }
    },
  );

  it(
    'names no server in that line where step D4 had no name to show: a server without a name, and one that is named like the token',
    LIMIT,
    async () => {
      for (const name of ['', 42, TOKEN, `machines ${TOKEN}`]) {
        const { m, told } = await toldOfAnotherServer({
          answers: FRESH,
          guilds: [{ ok: true, guilds: [{ id: GUILD, name }] }],
        });
        assert.ok(m.shown.includes('봇이 서버 한 곳에 들어가 있습니다.'), String(name));
        assert.deepEqual(told, [LINES.inOtherServerThanTheUnnamed], String(name));
      }
    },
  );

  it(
    'gives the pairing the time the pairing of Slack has, tells it to stop when that is over, and says that no code came and what may keep one from coming',
    LIMIT,
    async () => {
      const m = machine({
        answers: FRESH,
        pair: (_token, _expected, signal, listening) =>
          new Promise((_resolve, reject) => {
            listening();
            signal.addEventListener('abort', () => reject(new PairingError('aborted')));
          }),
      });
      const result = runDiscordInit(m.deps);
      const call = await pairingStarted(m);

      assert.deepEqual(
        m.timers.map(({ ms }) => ms),
        [PAIRING_TIMEOUT_MS, PAIRING_TIMEOUT_MS + 20_000],
      );
      assert.equal(PAIRING_TIMEOUT_MS, 5 * 60_000);
      m.timers[0]?.fire();

      assert.deepEqual(await result, { outcome: 'failed' });
      assert.equal(call.signal.aborted, true);
      assert.deepEqual(m.shown.slice(-3), [LINES.noMessage, LINES.notSeen, LINES.nothingWritten]);
      assert.deepEqual(
        m.timers.map(({ cancelled }) => cancelled),
        [true, true],
      );
      assert.equal(existsSync(m.files.config), false);
    },
  );

  it(
    'says that it could not connect, and shows no code, when the time is over before the pairing listens',
    LIMIT,
    async () => {
      const m = machine({
        answers: FRESH,
        pair: (_token, _expected, signal) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new PairingError('aborted')));
          }),
      });
      const result = runDiscordInit(m.deps);
      await pairingStarted(m);
      m.timers[0]?.fire();

      assert.deepEqual(await result, { outcome: 'failed' });
      assert.deepEqual(m.shown.slice(-2), [LINES.notPaired, LINES.nothingWritten]);
      assert.equal(
        m.shown.some((line) => line.includes(CODE)),
        false,
      );
    },
  );

  it(
    'does not wait for a pairing that does not settle once its signal has fired and the time to close is over',
    LIMIT,
    async () => {
      for (const listens of [true, false]) {
        const m = machine({
          answers: FRESH,
          pair: (_token, _expected, _signal, listening) => {
            if (listens) listening();
            return new Promise(() => {});
          },
        });
        const result = runDiscordInit(m.deps);
        await pairingStarted(m);
        m.timers[0]?.fire();
        await turn();
        m.timers[1]?.fire();

        assert.deepEqual(await result, { outcome: 'failed' });
        assert.deepEqual(
          m.shown.slice(listens ? -3 : -2),
          listens
            ? [LINES.noMessage, LINES.notSeen, LINES.nothingWritten]
            : [LINES.notPaired, LINES.nothingWritten],
        );
      }
    },
  );

  it('says why a pairing ended without an owner, by the reason the pairing names', LIMIT, async () => {
    assert.equal(PAIRING_TRY_LIMIT, PAIRING_WRONG_LIMIT);
    assert.equal(SESSION_STARTS_KEPT, 100);
    const failures: readonly (readonly [error: unknown, lines: readonly string[]])[] = [
      [new PairingError('tries'), [LINES.tries]],
      [
        new PairingError('few_starts', 3_600_000),
        [LINES.fewStarts, '횟수는 1시간쯤 뒤에 다시 채워집니다. 그 뒤에 다시 실행해 주세요.'],
      ],
      [
        new PairingError('few_starts', 5_400_001),
        [LINES.fewStarts, '횟수는 1시간 31분쯤 뒤에 다시 채워집니다. 그 뒤에 다시 실행해 주세요.'],
      ],
      [
        new PairingError('few_starts', 59_000),
        [LINES.fewStarts, '횟수는 1분쯤 뒤에 다시 채워집니다. 그 뒤에 다시 실행해 주세요.'],
      ],
      [
        new PairingError('few_starts', 0),
        [LINES.fewStarts, '횟수는 1분쯤 뒤에 다시 채워집니다. 그 뒤에 다시 실행해 주세요.'],
      ],
      [
        new PairingError('few_starts', 24 * 3_600_000),
        [LINES.fewStarts, '횟수는 24시간쯤 뒤에 다시 채워집니다. 그 뒤에 다시 실행해 주세요.'],
      ],
      [new PairingError('few_starts'), [LINES.fewStarts, '횟수가 다시 채워진 뒤에 다시 실행해 주세요.']],
      [new PairingError('token_refused'), [LINES.tokenRefused, LINES.tokenRepair]],
      [new PairingError('intents'), [LINES.intentsRefused, LINES.contentRepair]],
      [new PairingError('connection'), [LINES.notPaired]],
      [new PairingError('aborted'), [LINES.notPaired]],
      [new Error(`the connection failed: ${TOKEN}`), [LINES.notPaired]],
      [{ reason: 'tries' }, [LINES.notPaired]],
      ['tries', [LINES.notPaired]],
      [undefined, [LINES.notPaired]],
    ];
    for (const [error, lines] of failures) {
      const m = machine({
        answers: FRESH,
        pair: async (_token, _expected, _signal, listening) => {
          listening();
          throw error;
        },
      });

      const result = await runDiscordInit(m.deps);

      assert.deepEqual(result, { outcome: 'failed' }, String(error));
      assert.deepEqual(between(m.shown, LINES.writeCode, LINES.nothingWritten), lines, String(error));
      assert.equal(m.shown.at(-1), LINES.nothingWritten);
      assert.equal(m.calls.includes('prove'), false);
      assert.deepEqual(
        m.timers.map(({ cancelled }) => cancelled),
        [true, true],
      );
    }
  });

  it(
    'shows the name Discord shows for the account that wrote the code, with its user name beside it where the two differ',
    LIMIT,
    async () => {
      const accounts: readonly (readonly [name: unknown, username: unknown, shown: string])[] = [
        ['Owner', 'owner', 'Owner (owner)'],
        ['owner', 'owner', 'owner'],
        ['', 'owner', 'owner'],
        ['Owner', '', 'Owner'],
        [undefined, 'owner', 'owner'],
        [`Own${ESCAPE}[2Jer\nof it`, `ow${ZERO_WIDTH_SPACE}ner`, 'Own [2Jer of it (ow ner)'],
        ['n'.repeat(140), 'owner', `${'n'.repeat(99)}… (owner)`],
      ];
      for (const [name, username, shown] of accounts) {
        const m = machine({ answers: FRESH, pair: async () => ({ ...theOwner, name, username }) as Paired });

        const result = await runDiscordInit(m.deps);

        assert.equal(result.outcome, 'configured', shown);
        assert.deepEqual(between(m.shown, LINES.waiting, LINES.isOwner), [`코드를 쓴 계정: ${shown}`]);
      }
    },
  );

  it('makes nobody the owner it cannot show, or whose message it cannot name', LIMIT, async () => {
    const unreadable: readonly unknown[] = [
      undefined,
      null,
      'the owner',
      {},
      { ...theOwner, name: '', username: '' },
      { ...theOwner, name: 42, username: null },
      { ...theOwner, name: TOKEN, username: `${TOKEN}!` },
      { ...theOwner, userId: 'the owner' },
      { ...theOwner, userId: undefined },
      { ...theOwner, channelId: 'general' },
      { ...theOwner, messageId: '42' },
      { ...theOwner, messageId: Number(MESSAGE) },
    ];
    for (const paired of unreadable) {
      const m = machine({ answers: FRESH, pair: async () => paired as Paired });

      const result = await runDiscordInit(m.deps);

      assert.deepEqual(result, { outcome: 'failed' }, JSON.stringify(paired));
      assert.deepEqual(m.shown.slice(-2), [LINES.writerUnreadable, LINES.nothingWritten]);
      assert.equal(count(m.asked, 'owner'), 0);
      assert.equal(m.calls.includes('prove'), false);
    }
  });

  it(
    'says so when the account is another one than the account Discord names as the owner of the application',
    LIMIT,
    async () => {
      const stranger = machine({ answers: FRESH, pair: async () => ({ ...theOwner, userId: STRANGER }) });
      assert.equal((await runDiscordInit(stranger.deps)).outcome, 'configured');
      assert.deepEqual(between(stranger.shown, LINES.waiting, LINES.isOwner), [
        LINES.writer,
        LINES.notTheMaker,
      ]);
      assert.equal(readFileSync(stranger.files.config, 'utf8'), configText({ owner: STRANGER }));

      // An application that names no owner, or names one under what is no id, says nothing of it.
      for (const ownerUserId of [undefined, 'a team']) {
        const unnamed = machine({
          answers: FRESH,
          application: [{ ...asItHasToBe, ownerUserId }],
          pair: async () => ({ ...theOwner, userId: STRANGER }),
        });
        await runDiscordInit(unnamed.deps);
        assert.deepEqual(between(unnamed.shown, LINES.waiting, LINES.isOwner), [LINES.writer]);
      }
    },
  );

  it(
    'makes the account the owner when the person types the number the question names, and proves then',
    LIMIT,
    async () => {
      assert.equal(CONFIRMATION_DIGITS, 3);
      assert.equal(NUMBER, NEXT_CODE.slice(0, CONFIRMATION_DIGITS));
      const source = sourceOf([CODE, NEXT_CODE]);
      const m = machine({ answers: FRESH, pairingCode: source.next });

      const result = await runDiscordInit(m.deps);

      assert.equal(result.outcome, 'configured');
      // The account and the number stand on the same screen: the question follows the account.
      assert.deepEqual(between(m.shown, LINES.waiting, LINES.proving), [
        LINES.writeCode,
        LINES.writer,
        LINES.isOwner,
        LINES.paired,
      ]);
      assert.deepEqual(m.calls.slice(-2), ['pair', 'prove']);
      assert.equal(readFileSync(m.files.config, 'utf8'), configText());
      // One code for the pairing, and one for the number.
      assert.equal(source.drawn(), 2);
      assert.match(LINES.isOwner, /[가-힣]/);
      assert.doesNotMatch(LINES.isOwner, /\n|y\/n/);
      // The number is shown in the question, and nowhere before it.
      const before = m.shown.slice(0, m.shown.indexOf(LINES.isOwner));
      assert.deepEqual(
        before.filter((line) => line.includes(NUMBER)),
        [],
      );
    },
  );

  it(
    'makes the number when the pairing has settled and not before: nobody who typed a line while the pairing waited knew it',
    LIMIT,
    async () => {
      const order: string[] = [];
      const source = sourceOf([CODE, NEXT_CODE]);
      const held = heldPairing();
      const m = machine({
        answers: FRESH,
        pair: held.pair,
        pairingCode: () => {
          order.push('a code is drawn');
          return source.next();
        },
      });
      const result = runDiscordInit(m.deps);
      const call = await pairingStarted(m);
      call.listening();
      await turn();
      const whileItWaits = [...order];
      order.push('the pairing settles');
      held.resolve(theOwner);

      assert.equal((await result).outcome, 'configured');
      assert.deepEqual(whileItWaits, ['a code is drawn']);
      assert.deepEqual(order, ['a code is drawn', 'the pairing settles', 'a code is drawn']);
    },
  );

  it(
    'takes the number as the question names it and nothing in its place: a yes, an empty line, the pairing code and the number written otherwise are asked for again, with a line that says what to type',
    LIMIT,
    async () => {
      const notTheNumber = [
        'y',
        'Y',
        'yes',
        '예',
        '네',
        '',
        CODE,
        CODE.slice(0, 3),
        '000',
        NEXT_CODE,
        `${NUMBER}0`,
        `0${NUMBER}`,
        NUMBER.slice(0, 2),
        [...NUMBER].join(' '),
        `${NUMBER}.`,
        // The digits of the number as another script writes them.
        [...NUMBER].map((digit) => String.fromCodePoint(0xff10 + Number(digit))).join(''),
      ];
      for (const typed of notTheNumber) {
        const m = machine({ answers: [...UP_TO_THE_OWNER, typed, NUMBER, ...FRESH.slice(3)] });

        const result = await runDiscordInit(m.deps);

        assert.equal(result.outcome, 'configured', JSON.stringify(typed));
        assert.deepEqual(
          between(m.shown, LINES.writer, LINES.paired),
          [LINES.isOwner, LINES.numberOrNo, LINES.isOwner],
          JSON.stringify(typed),
        );
        // The question has no default: an Enter stands for nothing.
        assert.deepEqual(
          m.asked.filter(({ question }) => question === LINES.isOwner).map(({ fallback }) => fallback),
          [undefined, undefined],
        );
        assert.equal(m.unasked(), 0);
      }
      assert.match(LINES.numberOrNo, /[가-힣]/);
      assert.doesNotMatch(LINES.numberOrNo, /\n|y 또는/);
    },
  );

  it(
    'asks for the number at most ASK_LIMIT times: after three answers that are neither the number nor a no, nobody is the owner and nothing is written or sent to chat',
    LIMIT,
    async () => {
      assert.equal(ASK_LIMIT, 3);
      for (const typed of [
        ['y', 'y', 'y'],
        ['', '', ''],
        ['yes', CODE, '네'],
      ]) {
        const m = machine({ answers: [...UP_TO_THE_OWNER, ...typed, NUMBER, KEY] });
        const before = snapshot(m.home);

        const result = await runDiscordInit(m.deps);

        assert.deepEqual(result, { outcome: 'failed' }, typed.join());
        assert.deepEqual(m.shown.slice(-8), [
          LINES.isOwner,
          LINES.numberOrNo,
          LINES.isOwner,
          LINES.numberOrNo,
          LINES.isOwner,
          LINES.numberOrNo,
          '같은 질문을 3번 넘게 물을 수 없어 설정을 중단합니다.',
          LINES.nothingWritten,
        ]);
        assert.equal(count(m.asked, 'owner'), ASK_LIMIT);
        assert.equal(m.unasked(), 2, 'the number that came fourth was never read');
        assert.equal(m.calls.includes('prove'), false);
        assert.deepEqual(snapshot(m.home), withConfigDir(before));
      }
    },
  );

  it(
    'takes no line that was typed before the number was shown, whatever it says: the number itself, a no and a yes are not looked at, a line says which lines are taken, and the question is asked again',
    LIMIT,
    async () => {
      for (const typed of [NUMBER, 'n', 'no', '아니오', 'y', '', CODE]) {
        const m = machine({ answers: FRESH, typedAhead: [typed] });

        const result = await runDiscordInit(m.deps);

        assert.equal(result.outcome, 'configured', JSON.stringify(typed));
        assert.deepEqual(
          between(m.shown, LINES.writer, LINES.paired),
          [LINES.isOwner, LINES.typedAhead, LINES.isOwner],
          JSON.stringify(typed),
        );
        assert.equal(count(m.asked, 'owner'), 2, JSON.stringify(typed));
        assert.equal(m.unasked(), 0, JSON.stringify(typed));
      }
      assert.match(LINES.typedAhead, /[가-힣]/);
      assert.doesNotMatch(LINES.typedAhead, /\n|[0-9]/);
    },
  );

  it(
    'counts a line that was typed ahead as an asking: the number typed ahead ASK_LIMIT times makes nobody the owner, and nothing is written or sent to chat',
    LIMIT,
    async () => {
      const m = machine({
        answers: [...UP_TO_THE_OWNER, NUMBER, KEY],
        typedAhead: [NUMBER, NUMBER, NUMBER],
      });
      const before = snapshot(m.home);

      const result = await runDiscordInit(m.deps);

      assert.deepEqual(result, { outcome: 'failed' });
      assert.deepEqual(m.shown.slice(-8), [
        LINES.isOwner,
        LINES.typedAhead,
        LINES.isOwner,
        LINES.typedAhead,
        LINES.isOwner,
        LINES.typedAhead,
        LINES.askedTooOften,
        LINES.nothingWritten,
      ]);
      assert.equal(count(m.asked, 'owner'), ASK_LIMIT);
      assert.equal(m.unasked(), 2, 'the number that was typed once it could be read was still asked for');
      assert.equal(m.calls.includes('prove'), false);
      assert.deepEqual(snapshot(m.home), withConfigDir(before));

      // Two lines typed ahead leave one asking: the number that is typed then is taken.
      const two = machine({ answers: FRESH, typedAhead: [NUMBER, 'y'] });
      assert.equal((await runDiscordInit(two.deps)).outcome, 'configured');
      assert.deepEqual(between(two.shown, LINES.writer, LINES.paired), [
        LINES.isOwner,
        LINES.typedAhead,
        LINES.isOwner,
        LINES.typedAhead,
        LINES.isOwner,
      ]);
    },
  );

  /**
   * A machine whose person answers the question about the owner when the test says so, and no
   * sooner: `asked(n)` resolves with what types the answer to its n-th asking.
   */
  function answeredByHand(options: Options): {
    m: Machine;
    asked(times: number): Promise<(line: string) => void>;
    /** The timers that count how long the number has been shown and have neither fired nor been cancelled. */
    counting(): Timer[];
  } {
    const m = machine(options);
    const typing: ((line: string) => void)[] = [];
    const ask = m.deps.prompter.ask.bind(m.deps.prompter);
    m.deps.prompter.ask = (question, settings) => {
      if (question !== LINES.isOwner) return ask(question, settings);
      m.shown.push(question);
      return new Promise((resolve) => {
        typing.push(resolve);
      });
    };
    return {
      m,
      asked: async (times) => {
        for (let turns = 0; typing.length < times; turns += 1) {
          assert.ok(turns < 1000, `the owner was not asked for ${times} times`);
          await turn();
        }
        return typing[times - 1] as (line: string) => void;
      },
      counting: () =>
        m.timers.filter(({ ms, fired, cancelled }) => ms <= CONFIRMATION_READ_MS && !fired && !cancelled),
    };
  }

  it(
    'takes a line for an answer once the number has been on the screen for CONFIRMATION_READ_MS, counted from the first asking in two halves, one timer after the other: a timer that is found due opens nothing by itself',
    LIMIT,
    async () => {
      assert.equal(CONFIRMATION_READ_MS, 1000);
      const half = CONFIRMATION_READ_MS / 2;
      const { m, asked, counting } = answeredByHand({ answers: [...UP_TO_THE_OWNER, ...FRESH.slice(3)] });
      const result = runDiscordInit(m.deps);

      // No time has passed: the line was there before the number was.
      const first = await asked(1);
      const atFirst = counting().map(({ ms }) => ms);
      first(NUMBER);

      // Half the time has passed, as for a program that stood still and finds its timer due.
      const second = await asked(2);
      const askedAgain = counting().map(({ ms }) => ms);
      counting()[0]?.fire();
      const afterTheFirstHalf = counting().map(({ ms }) => ms);
      second(NUMBER);

      // The whole time has passed.
      const third = await asked(3);
      counting()[0]?.fire();
      const afterBothHalves = counting();
      const before = [...m.calls];
      third(NUMBER);

      assert.equal((await result).outcome, 'configured');
      // One timer counts at a time, and the second half is set when the first is over.
      assert.deepEqual(
        [atFirst, askedAgain, afterTheFirstHalf, afterBothHalves],
        [[half], [half], [half], []],
      );
      // The count goes on while the question is asked again: it is not begun anew.
      assert.deepEqual(
        m.timers.map(({ ms }) => ms).filter((ms) => ms <= CONFIRMATION_READ_MS),
        [half, half],
      );
      assert.deepEqual(between(m.shown, LINES.writer, LINES.paired), [
        LINES.isOwner,
        LINES.typedAhead,
        LINES.isOwner,
        LINES.typedAhead,
        LINES.isOwner,
      ]);
      assert.equal(before.includes('prove'), false);
      assert.deepEqual(m.calls.slice(-2), ['pair', 'prove']);
      // No timer is left behind: each has fired or was cancelled.
      assert.deepEqual(
        m.timers.filter(({ fired, cancelled }) => !fired && !cancelled),
        [],
      );
    },
  );

  it(
    'takes the line that follows an answer it refused as soon as it comes: the number has been on the screen by then',
    LIMIT,
    async () => {
      const { m, asked, counting } = answeredByHand({ answers: [...UP_TO_THE_OWNER, ...FRESH.slice(3)] });
      const result = runDiscordInit(m.deps);

      // The person reads the number and mistypes it.
      const first = await asked(1);
      m.read();
      first(`${NUMBER.slice(1)}${NUMBER.slice(0, 1)}`);
      // They type it again at once: no time passes before the second line.
      const second = await asked(2);
      const whileAskedAgain = counting();
      second(NUMBER);

      assert.equal((await result).outcome, 'configured');
      assert.deepEqual(whileAskedAgain, []);
      assert.deepEqual(between(m.shown, LINES.writer, LINES.paired), [
        LINES.isOwner,
        LINES.numberOrNo,
        LINES.isOwner,
      ]);
    },
  );

  it(
    'stops the count when the input ends at the question: nothing is written, and no timer is left behind',
    LIMIT,
    async () => {
      const m = machine({ answers: UP_TO_THE_OWNER });
      const ask = m.deps.prompter.ask.bind(m.deps.prompter);
      m.deps.prompter.ask = (question, settings) =>
        question === LINES.isOwner ? Promise.reject(new Error('the input ended')) : ask(question, settings);

      const result = await runDiscordInit(m.deps);

      assert.deepEqual(result, { outcome: 'cancelled' });
      assert.deepEqual(m.shown.slice(-2), ['입력이 끝나 설정을 중단합니다.', LINES.nothingWritten]);
      assert.equal(m.calls.includes('prove'), false);
      assert.deepEqual(readdirSync(m.files.dir), []);
      assert.deepEqual(
        m.timers.map(({ ms, fired, cancelled }) => [ms, fired, cancelled]),
        [
          [PAIRING_TIMEOUT_MS, false, true],
          [PAIRING_TIMEOUT_MS + 20_000, false, true],
          [CONFIRMATION_READ_MS / 2, false, true],
        ],
      );
    },
  );

  it(
    'shows the number in the question and nowhere else: no other line holds it, however often the question is asked, and neither does a file, what is sent to chat or the result',
    LIMIT,
    async () => {
      // A number that no id, name or path of these tests holds.
      const number = '739';
      const question = `이 계정이 이 머신의 소유자입니까? 맞으면 확인 번호 ${number}, 아니면 n을 입력하세요:`;
      const m = machine({
        answers: [...UP_TO_THE_OWNER, 'y', number, ...FRESH.slice(3)],
        typedAhead: [number],
        pairingCode: sourceOf([CODE, `${number}144`]).next,
      });

      const result = await runDiscordInit(m.deps);

      assert.equal(result.outcome, 'configured');
      assert.deepEqual(
        m.shown.filter((line) => line.includes(number)),
        [question, question, question],
      );
      // It stands beside the account: the question follows the line that names the account.
      assert.equal(m.shown[m.shown.indexOf(LINES.writer) + 1], question);
      assert.equal(JSON.stringify(snapshot(m.home)).includes(number), false, 'a file holds the number');
      assert.equal(JSON.stringify(m.proveCalls).includes(number), false, 'the number was sent to chat');
      const files = result.outcome === 'configured' ? result.files : [];
      assert.deepEqual(
        files.map((file) => file.slice(m.home.length)).filter((file) => file.includes(number)),
        [],
      );
    },
  );

  /**
   * Puts the conversation of a machine on a terminal of its own, with the real prompter: what
   * is written to `input` is typed there, whenever it is written.
   */
  function onTerminal(m: Machine): {
    input: PassThrough;
    /** Everything the terminal has shown. */
    printed(): string;
    /** How often the question about the owner stands on the terminal. */
    asked(): number;
    askedTimes(times: number): Promise<void>;
    /** The next line of the input that no question has taken. */
    nextLine(): Promise<string>;
    close(): void;
  } {
    const input = new PassThrough();
    const output = new PassThrough();
    let printed = '';
    output.on('data', (chunk: Buffer) => {
      printed += chunk.toString('utf8');
    });
    const terminal = createTerminalPrompter(input, output);
    m.deps.prompter = terminal;
    const asked = (): number => printed.split(LINES.isOwner).length - 1;
    return {
      input,
      printed: () => printed,
      asked,
      askedTimes: async (times) => {
        for (let turns = 0; asked() < times; turns += 1) {
          assert.ok(turns < 1000, `the owner was not asked for ${times} times`);
          await turn();
        }
      },
      nextLine: () => terminal.ask('the next line'),
      close: () => terminal.close(),
    };
  }

  it(
    'makes nobody the owner over the number that was typed at the terminal while the pairing waited: the terminal hands the line to the question at once, and the question takes the number that is typed once it could be read',
    LIMIT,
    async () => {
      const held = heldPairing();
      const m = machine({ answers: [], pair: held.pair });
      const terminal = onTerminal(m);
      try {
        const result = runDiscordInit(m.deps);
        terminal.input.write(`\n${TOKEN}\n`);
        const call = await pairingStarted(m);
        call.listening();
        // Typed while the code is on its way: nobody has been shown yet, and no number.
        terminal.input.write(`${NUMBER}\n`);
        await turn();
        const whileItWaits = terminal.asked();
        held.resolve(theOwner);
        await terminal.askedTimes(2);
        const afterTheLine = [...m.calls];
        // The person reads the account and the number, and types it with a space on either side.
        m.read();
        terminal.input.write(` ${NUMBER} \n${KEY}\n\n${MODEL}\n\n\n`);

        assert.equal((await result).outcome, 'configured');
        assert.equal(whileItWaits, 0);
        // The line answered the question, and made nobody the owner: nothing was proved over it.
        assert.equal(afterTheLine.includes('prove'), false);
        assert.equal(terminal.asked(), 2);
        assert.ok(
          terminal.printed().includes(`${LINES.isOwner} ${LINES.typedAhead}\n${LINES.isOwner} `),
          'the line that was typed ahead was not asked for again',
        );
        assert.deepEqual(m.calls.slice(-2), ['pair', 'prove']);
        assert.equal(readFileSync(m.files.config, 'utf8'), configText());
      } finally {
        terminal.close();
      }
    },
  );

  it(
    'takes none of a thousand lines that were typed at the terminal while the pairing waited, the number of the question first among them: ASK_LIMIT of them are used up, nobody becomes the owner, and the rest is left unread',
    LIMIT,
    async () => {
      // The number, which a guess would have to hit, and every number from 001 to 999.
      const flood = [NUMBER, ...Array.from({ length: 999 }, (_, at) => String(at + 1).padStart(3, '0'))];
      const held = heldPairing();
      const m = machine({ answers: [], pair: held.pair });
      const terminal = onTerminal(m);
      const before = snapshot(m.home);
      try {
        const result = runDiscordInit(m.deps);
        terminal.input.write(`\n${TOKEN}\n`);
        const call = await pairingStarted(m);
        call.listening();
        terminal.input.write(flood.map((line) => `${line}\n`).join(''));
        await turn();
        held.resolve(theOwner);

        assert.deepEqual(await result, { outcome: 'failed' });
        assert.equal(m.calls.includes('prove'), false);
        assert.deepEqual(snapshot(m.home), withConfigDir(before));
        assert.equal(terminal.asked(), ASK_LIMIT);
        assert.ok(
          terminal
            .printed()
            .endsWith(
              `${`${LINES.isOwner} ${LINES.typedAhead}\n`.repeat(ASK_LIMIT)}${LINES.askedTooOften}\n${LINES.nothingWritten}\n`,
            ),
          'the conversation did not end over the lines that were typed ahead',
        );
        // The line behind those three was taken by no question.
        assert.equal(await terminal.nextLine(), flood[ASK_LIMIT]);
      } finally {
        terminal.close();
      }
    },
  );

  it(
    'makes nobody the owner over prepared input that ends: the number among the lines that were there before it was shown is not taken, and the end of the input cancels with nothing written',
    LIMIT,
    async () => {
      const held = heldPairing();
      const m = machine({ answers: [], pair: held.pair });
      const terminal = onTerminal(m);
      const before = snapshot(m.home);
      try {
        const result = runDiscordInit(m.deps);
        // Everything is there from the start, as from a file or a pipe, and then the input ends.
        terminal.input.end(`\n${TOKEN}\n${NUMBER}\n`);
        const call = await pairingStarted(m);
        call.listening();
        held.resolve(theOwner);

        assert.deepEqual(await result, { outcome: 'cancelled' });
        assert.ok(
          terminal.printed().includes(`${LINES.isOwner} ${LINES.typedAhead}\n`),
          'the number that was there before it was shown was not refused',
        );
        assert.ok(
          terminal.printed().endsWith(`입력이 끝나 설정을 중단합니다.\n${LINES.nothingWritten}\n`),
          'the conversation did not end with the input',
        );
        assert.equal(m.calls.includes('prove'), false);
        assert.deepEqual(snapshot(m.home), withConfigDir(before));
      } finally {
        terminal.close();
      }
    },
  );

  it(
    'never names 000 or three digits in a row of the pairing code: a code that begins so gives no number, and another is drawn',
    LIMIT,
    async () => {
      assert.equal(CODE, '482913');
      for (const begins of ['000', '482', '829', '291', '913']) {
        const source = sourceOf([CODE, `${begins}777`, NEXT_CODE]);
        const m = machine({ answers: FRESH, pairingCode: source.next });

        const result = await runDiscordInit(m.deps);

        assert.equal(result.outcome, 'configured', begins);
        assert.equal(count(m.asked, 'owner'), 1, begins);
        assert.ok(m.shown.includes(LINES.isOwner), begins);
        assert.equal(source.drawn(), 3, begins);
      }
      // Digits of the pairing code that do not stand in a row there are a number like any other.
      const apart = sourceOf([CODE, '489777']);
      const m = machine({ answers: ['', TOKEN, '489', ...FRESH.slice(3)], pairingCode: apart.next });
      assert.equal((await runDiscordInit(m.deps)).outcome, 'configured');
      assert.equal(apart.drawn(), 2);
    },
  );

  it(
    'makes nobody the owner when no number can be made: a source that hands out the pairing code again, or what is no code, ends the conversation before the account is shown',
    LIMIT,
    async () => {
      assert.equal(CONFIRMATION_DRAWS, 5);
      const sources: readonly (readonly unknown[])[] = [
        [CODE],
        [CODE, '000000'],
        [CODE, '000482', '482000', '829000', '291000', '913000', NEXT_CODE],
        [CODE, undefined],
        [CODE, null],
        [CODE, ''],
        [CODE, NUMBER],
        [CODE, NEXT_CODE.slice(0, 5)],
        [CODE, `${NEXT_CODE}0`],
        [CODE, Number(NEXT_CODE)],
        [CODE, 'abc507'],
        [CODE, ` ${NEXT_CODE}`],
        [CODE, [NEXT_CODE]],
      ];
      for (const codes of sources) {
        const source = sourceOf(codes);
        const m = machine({ answers: FRESH, pairingCode: source.next });
        const before = snapshot(m.home);

        const result = await runDiscordInit(m.deps);

        const label = JSON.stringify(codes.slice(1));
        assert.deepEqual(result, { outcome: 'failed' }, label);
        assert.deepEqual(between(m.shown, LINES.writeCode, LINES.nothingWritten), [LINES.noNumber], label);
        assert.equal(m.shown.at(-1), LINES.nothingWritten, label);
        assert.equal(count(m.asked, 'owner'), 0, label);
        assert.equal(source.drawn(), 1 + CONFIRMATION_DRAWS, label);
        assert.equal(m.calls.includes('prove'), false, label);
        assert.deepEqual(snapshot(m.home), withConfigDir(before), label);
      }
      assert.match(LINES.noNumber, /[가-힣]/);

      // A source that fails when the number is made ends the conversation as every failure does.
      const source = sourceOf([CODE]);
      const failing = machine({
        answers: FRESH,
        pairingCode: () => (source.drawn() === 0 ? source.next() : assert.fail(`loud: ${TOKEN}`)),
      });
      assert.deepEqual(await runDiscordInit(failing.deps), { outcome: 'failed' });
      assert.equal(failing.shown.at(-1), '예상하지 못한 오류로 설정을 중단합니다.');
      assert.equal(count(failing.asked, 'owner'), 0);
      assert.equal(failing.calls.includes('prove'), false);
      assert.equal(existsSync(failing.files.config), false);
    },
  );

  it(
    'ends the conversation on a no, as it is said everywhere else in it: nothing is written and nothing sent to chat, and a line says what to do',
    LIMIT,
    async () => {
      for (const no of ['n', 'N', 'no', 'NO', '아니오', '아니요']) {
        const m = machine({ answers: [...UP_TO_THE_OWNER, no, KEY] });
        const before = snapshot(m.home);

        const result = await runDiscordInit(m.deps);

        assert.deepEqual(result, { outcome: 'failed' }, no);
        assert.deepEqual(m.shown.slice(-4), [
          LINES.isOwner,
          LINES.notOwner,
          LINES.pairAgain,
          LINES.nothingWritten,
        ]);
        assert.equal(m.calls.includes('prove'), false);
        assert.deepEqual(snapshot(m.home), withConfigDir(before));
        assert.equal(m.unasked(), 1, 'nothing was asked after the no');
      }
    },
  );

  it(
    'names the command as it was run when the person says no: a run that replaces a configuration is run again with --force, and that configuration stays where it is',
    LIMIT,
    async () => {
      const m = machine({ answers: [...UP_TO_THE_OWNER, 'n'], force: true });
      const old = written(discordConfig());
      place(m.files.config, old);
      const before = snapshot(m.home);

      const result = await runDiscordInit(m.deps);

      assert.deepEqual(result, { outcome: 'failed' });
      assert.deepEqual(m.shown.slice(-3), [LINES.notOwner, LINES.pairAgainWithForce, LINES.nothingWritten]);
      // Run again without --force, the command would only say that the machine is set up.
      assert.deepEqual(snapshot(m.home), before);
      for (const line of [LINES.pairAgain, LINES.pairAgainWithForce]) {
        assert.match(line, /[가-힣]/);
        assert.doesNotMatch(line, /\n|Slack/);
      }
      assert.doesNotMatch(LINES.pairAgain, /--force/);
    },
  );

  it(
    'asks who the owner is only once the pairing has settled, and proves only after the number was typed',
    LIMIT,
    async () => {
      const order: string[] = [];
      let open = false;
      const m: Machine = machine({
        answers: FRESH,
        pair: async (_token, _expected, _signal, listening) => {
          open = true;
          order.push('the pairing connects');
          listening();
          await turn();
          // The real pairing resolves once its connection is closed.
          open = false;
          order.push('the pairing has closed its connection');
          return theOwner;
        },
        prove: async () => {
          order.push(`the proof, while the connection of the pairing is ${open ? 'open' : 'closed'}`);
          return { ok: true };
        },
      });
      const ask = m.deps.prompter.ask.bind(m.deps.prompter);
      m.deps.prompter.ask = (question, settings) => {
        if (question === LINES.isOwner)
          order.push(`the question, while the connection is ${open ? 'open' : 'closed'}`);
        return ask(question, settings);
      };

      await runDiscordInit(m.deps);

      assert.deepEqual(order, [
        'the pairing connects',
        'the pairing has closed its connection',
        'the question, while the connection is closed',
        'the proof, while the connection of the pairing is closed',
      ]);
    },
  );
});

// ----------------------------------------------------------------------------- step D6

describe('runDiscordInit: step D6, the proof', () => {
  it(
    'names the machine in the line it posts, as text that does nothing in a message of Discord',
    LIMIT,
    async () => {
      const names: readonly (readonly [typed: string, written: string])[] = [
        ['studio', 'studio'],
        ['*st*udio_1', '\\*st\\*udio\\_1'],
        ['@everyone <@1> [x](y)', '\\@everyone \\<\\@1\\> \\[x\\]\\(y\\)'],
        ['`code` ~~no~~ ||hidden||', '\\`code\\` \\~\\~no\\~\\~ \\|\\|hidden\\|\\|'],
        ['- item', '\\- item'],
        ['# 작업실', '\\# 작업실'],
      ];
      for (const [typed, expected] of names) {
        const m = machine({ answers: [typed, ...FRESH.slice(1)] });

        const result = await runDiscordInit(m.deps);

        assert.equal(result.outcome, 'configured', typed);
        assert.deepEqual(m.proveCalls[0]?.said, {
          threadName: THREAD_NAME,
          text: `이 채널은 이제 머신 ${expected}의 채널입니다.`,
        });
        // The configuration holds the name as it was typed.
        assert.equal(readConfigFile(m.files.config, { home: m.home }, ['discord']).machine.name, typed);
      }
    },
  );

  const failures: readonly (readonly [what: string, proof: unknown, lines: readonly string[]])[] = [
    [
      'the reaction, for a missing permission',
      {
        ok: false,
        step: 'react',
        problem: 'permission',
        needs: ['READ_MESSAGE_HISTORY', 'ADD_REACTIONS'],
        status: 403,
        code: 50013,
      },
      [
        '봇이 코드를 쓴 메시지에 반응을 달지 못했습니다.',
        '그 채널에서 봇에게 이 권한이 없습니다: Read Message History, Add Reactions',
        LINES.grant,
      ],
    ],
    [
      'the thread, for a missing permission',
      { ok: false, step: 'thread', problem: 'permission', needs: ['CREATE_PUBLIC_THREADS'] },
      [
        '봇이 코드를 쓴 메시지에 스레드를 시작하지 못했습니다.',
        '그 채널에서 봇에게 이 권한이 없습니다: Create Public Threads',
        LINES.grant,
      ],
    ],
    [
      'the post, for a missing permission',
      { ok: false, step: 'post', problem: 'permission', needs: ['SEND_MESSAGES_IN_THREADS'] },
      [
        '봇이 그 스레드에 글을 쓰지 못했습니다.',
        '그 채널에서 봇에게 이 권한이 없습니다: Send Messages in Threads',
        LINES.grant,
      ],
    ],
    [
      'a channel the bot may not see',
      { ok: false, step: 'react', problem: 'permission', needs: ['VIEW_CHANNEL'], status: 403, code: 50001 },
      [
        '봇이 코드를 쓴 메시지에 반응을 달지 못했습니다.',
        '그 채널에서 봇에게 이 권한이 없습니다: View Channels',
        LINES.grant,
      ],
    ],
    [
      'a missing permission that is not named, or named by no name of a permission',
      { ok: false, step: 'thread', problem: 'permission', needs: ['ADMINISTRATOR', TOKEN, 42] },
      [
        '봇이 코드를 쓴 메시지에 스레드를 시작하지 못했습니다.',
        '그 채널에서 봇에게 이 권한이 없습니다: Create Public Threads',
        LINES.grant,
      ],
    ],
    [
      'Discord out of reach',
      { ok: false, step: 'thread', problem: 'unreachable', status: 502 },
      ['봇이 코드를 쓴 메시지에 스레드를 시작하지 못했습니다.', LINES.unreachable],
    ],
    [
      'a refused token',
      { ok: false, step: 'react', problem: 'token_refused' },
      ['봇이 코드를 쓴 메시지에 반응을 달지 못했습니다.', LINES.tokenRefused, LINES.tokenRepair],
    ],
    [
      'another refusal, with the numbers Discord answered with',
      { ok: false, step: 'thread', problem: 'refused', status: 400, code: 160004 },
      [
        '봇이 코드를 쓴 메시지에 스레드를 시작하지 못했습니다.',
        'Discord가 그 요청을 받아 주지 않았습니다 (HTTP 400, 코드 160004).',
      ],
    ],
    [
      'another refusal without numbers, or with numbers that are none of an answer',
      { ok: false, step: 'post', problem: 'refused', status: 4000, code: 123_456_789 },
      ['봇이 그 스레드에 글을 쓰지 못했습니다.', 'Discord가 그 요청을 받아 주지 않았습니다.'],
    ],
    [
      'a refusal whose numbers are no whole numbers: a text, a fraction',
      { ok: false, step: 'react', problem: 'refused', status: '404', code: 10008.5 },
      ['봇이 코드를 쓴 메시지에 반응을 달지 못했습니다.', 'Discord가 그 요청을 받아 주지 않았습니다.'],
    ],
    [
      'a refusal with a status alone',
      { ok: false, step: 'post', problem: 'refused', status: 404, code: 0 },
      ['봇이 그 스레드에 글을 쓰지 못했습니다.', 'Discord가 그 요청을 받아 주지 않았습니다 (HTTP 404).'],
    ],
    [
      'a result that names no step',
      { ok: false, problem: 'permission', step: 'toString' },
      [LINES.unreachable],
    ],
    ['a result of another shape', 'ok', [LINES.unreachable]],
    ['no result', undefined, [LINES.unreachable]],
    ['a yes that is no plain yes', { ok: 'true' }, [LINES.unreachable]],
    ['a proof that rejects', new Error(`loud: ${TOKEN}`), [LINES.unreachable]],
  ];
  for (const [what, proof, lines] of failures) {
    it(
      `ends as failed, with nothing written, and says which step failed and why: ${what}`,
      LIMIT,
      async () => {
        const m = machine({
          answers: FRESH,
          prove: async () => {
            if (proof instanceof Error) throw proof;
            return proof as Proof;
          },
        });
        const before = snapshot(m.home);

        const result = await runDiscordInit(m.deps);

        assert.deepEqual(result, { outcome: 'failed' });
        assert.deepEqual(between(m.shown, LINES.proving, LINES.nothingWritten), lines);
        assert.equal(m.shown.at(-1), LINES.nothingWritten);
        assert.deepEqual(snapshot(m.home), withConfigDir(before));
        // Nothing of the agent was asked for: the key was never typed.
        assert.equal(count(m.asked, 'key'), 0);
        assert.equal(m.proveCalls.length, 1, 'the proof was made once');
      },
    );
  }
});

// ----------------------------------------------------------------------------- steps D7 and D8

describe('runDiscordInit: steps D7 and D8, the agent, the project and what is written', () => {
  it(
    'keeps the credential of agent.env and leaves the file untouched, as the conversation for Slack does',
    LIMIT,
    async () => {
      const m = machine({ answers: ['', TOKEN, NUMBER, 'y', '', MODEL, '', ''] });
      place(m.files.agent, `# kept by hand\nAWS_BEARER_TOKEN_BEDROCK=${KEY}\nAWS_REGION=eu-west-1\n`, 0o400);

      const result = await runDiscordInit(m.deps);

      assert.deepEqual(result, { outcome: 'configured', files: [m.files.discord, m.files.config] });
      assert.equal(
        readFileSync(m.files.agent, 'utf8'),
        `# kept by hand\nAWS_BEARER_TOKEN_BEDROCK=${KEY}\nAWS_REGION=eu-west-1\n`,
      );
      assert.equal(modeOf(m.files.agent), '400');
      assert.ok(m.shown.includes('설정 파일을 썼습니다: discord.env, config.json'));
    },
  );

  it(
    'leaves discord.env untouched when it holds the token of the conversation already, and replaces it when it holds another',
    LIMIT,
    async () => {
      const kept = machine({ answers: FRESH });
      const byHand = `# the bot of this machine\nDISCORD_BOT_TOKEN="${TOKEN}"\n`;
      place(kept.files.discord, byHand, 0o400);

      assert.deepEqual(await runDiscordInit(kept.deps), {
        outcome: 'configured',
        files: [kept.files.agent, kept.files.config],
      });
      assert.equal(readFileSync(kept.files.discord, 'utf8'), byHand);
      assert.equal(modeOf(kept.files.discord), '400');
      assert.ok(kept.shown.includes('설정 파일을 썼습니다: agent.env, config.json'));
      // The token of the file is never offered: the question is asked as on a fresh machine.
      assert.deepEqual(kept.asked[1], { question: LINES.token, secret: true, fallback: undefined });

      // A file that holds another token, one that holds none, and one that cannot be read as a
      // secrets file: for what it holds, or because others may read it.
      const others: readonly (readonly [text: string, mode: number])[] = [
        [`DISCORD_BOT_TOKEN=${OTHER_TOKEN}\n`, 0o600],
        ['# the token is still to come\n', 0o600],
        ['not a secrets file', 0o600],
        [byHand, 0o644],
      ];
      for (const [text, mode] of others) {
        const replaced = machine({ answers: FRESH });
        place(replaced.files.discord, text, mode);
        assert.deepEqual(
          await runDiscordInit(replaced.deps),
          {
            outcome: 'configured',
            files: [replaced.files.discord, replaced.files.agent, replaced.files.config],
          },
          text,
        );
        assert.equal(readFileSync(replaced.files.discord, 'utf8'), `DISCORD_BOT_TOKEN=${TOKEN}\n`);
        assert.equal(modeOf(replaced.files.discord), '600');
      }
    },
  );

  it('neither reads nor writes slack.env, whatever stands there', LIMIT, async () => {
    const m = machine({ answers: FRESH });
    place(m.files.slack, 'neither a key nor a value\n', 0o644);

    const result = await runDiscordInit(m.deps);

    assert.equal(result.outcome, 'configured');
    assert.equal(readFileSync(m.files.slack, 'utf8'), 'neither a key nor a value\n');
    assert.equal(modeOf(m.files.slack), '644');
    assert.equal(
      m.shown.some((line) => /Slack|slack/.test(line)),
      false,
      'a line of the conversation names Slack',
    );
  });

  it(
    'writes nothing when the configuration it made breaks a rule: an owner that has the id of the application',
    LIMIT,
    async () => {
      const m = machine({ answers: FRESH, pair: async () => ({ ...theOwner, userId: APPLICATION }) });
      mkdirSync(m.files.project);
      const before = snapshot(m.home);

      const result = await runDiscordInit(m.deps);

      assert.deepEqual(result, { outcome: 'failed' });
      assert.deepEqual(m.shown.slice(-2), [
        '만든 설정이 규칙에 맞지 않습니다 (discord.ownerUserId).',
        LINES.nothingWritten,
      ]);
      assert.deepEqual(snapshot(m.home), withConfigDir(before));
    },
  );

  it('cancels with nothing written when the input ends, at whichever question', LIMIT, async () => {
    for (let typed = 0; typed < FRESH.length; typed += 1) {
      const m = machine({ answers: FRESH.slice(0, typed) });

      const result = await runDiscordInit(m.deps);

      assert.deepEqual(result, { outcome: 'cancelled' }, `after ${typed} answers`);
      assert.deepEqual(m.shown.slice(-2), ['입력이 끝나 설정을 중단합니다.', LINES.nothingWritten]);
      assert.deepEqual(readdirSync(m.files.dir), [], `after ${typed} answers`);
    }
  });

  it('never rejects, whatever fails around it', LIMIT, async () => {
    const loud = (): never => assert.fail(`loud: ${TOKEN}`);
    const failing: readonly (readonly [what: string, broken: Partial<DiscordInitDeps>])[] = [
      ['a prompter that cannot say', { prompter: { say: loud, ask: loud } }],
      ['a code that cannot be made', { pairingCode: loud }],
      ['a timer that cannot be set', { after: loud }],
      ['no questions to Discord at all', { discord: undefined as never }],
      ['a home that is none', { home: 'relative/home' }],
      ['no prompter', { prompter: undefined as never }],
    ];
    for (const [what, broken] of failing) {
      const m = machine({ answers: FRESH });

      const result = await runDiscordInit({ ...m.deps, ...broken });

      assert.equal(result.outcome, 'failed', what);
      assert.equal(JSON.stringify(result).includes(TOKEN), false, what);
    }
    assert.deepEqual(await runDiscordInit(undefined as never), { outcome: 'failed' });
  });
});

// ----------------------------------------------------------------------------- a write that fails

describe('runDiscordInit: a file that cannot be put in its place', () => {
  const NOT_WRITTEN = /^설정 파일을 쓰지 못했습니다( \([A-Z0-9_]+\))?\.$/;
  const HALF_WRITTEN = '설정이 끝나지 않았습니다.';
  const CONFIG_ASIDE = '이전 설정은 config.json.bak에 있고, config.json은 없습니다.';
  const RUN_AGAIN = 'init --discord를 다시 실행하세요.';

  /** A configuration of Discord that a run with force starts over. */
  const OLD = written(discordConfig());

  /**
   * A machine on which something comes to stand in the way of a file while the person is
   * answering: after `init` has made sure that the setup can be written, and before it writes.
   */
  function blocked(options: Options, block: (files: Files) => void): Machine {
    const m: Machine = machine({
      ...options,
      prove: async () => {
        block(m.files);
        return { ok: true };
      },
    });
    return m;
  }

  /** The files of the configuration directory that a run left under a temporary name. */
  const temporary = (m: Machine): string[] =>
    readdirSync(m.files.dir).filter((name) => name.endsWith('.tmp'));

  it(
    'leaves no file of the setup, and an older configuration where it was, when no file could take its place',
    LIMIT,
    async () => {
      const blocks: readonly (readonly [
        what: string,
        block: (files: Files) => void,
        underTemporaryNames: readonly string[],
      ])[] = [
        // What stands under the temporary name of the first file keeps every file from being made.
        [
          'the first file cannot be made',
          (files) => mkdirSync(join(`${files.discord}.tmp`, 'in the way'), { recursive: true }),
          ['discord.env.tmp'],
        ],
        // What stands in the place of the first file keeps it from taking that place.
        [
          'the first file cannot take its place',
          (files) => mkdirSync(join(files.discord, 'in the way'), { recursive: true }),
          [],
        ],
      ];
      for (const [what, block, underTemporaryNames] of blocks) {
        for (const force of [false, true]) {
          const m = blocked({ answers: FRESH, force }, block);
          if (force) place(m.files.config, OLD, 0o644);

          const result = await runDiscordInit(m.deps);

          const label = `${what}, ${force ? 'with' : 'without'} force`;
          assert.deepEqual(result, { outcome: 'failed' }, label);
          assert.match(m.shown.at(-2) ?? '', NOT_WRITTEN, label);
          assert.equal(m.shown.at(-1), LINES.nothingWritten, label);
          assert.equal(m.shown.includes(HALF_WRITTEN), false, label);
          const left = readdirSync(m.files.dir).sort();
          assert.equal(left.includes('agent.env'), false, label);
          assert.equal(left.includes('config.json.bak'), false, label);
          // Nothing of the run stays under a temporary name: only what the test put in the way.
          assert.deepEqual(temporary(m), underTemporaryNames, label);
          assert.equal(left.includes('config.json'), force, label);
          if (force) {
            assert.equal(readFileSync(m.files.config, 'utf8'), OLD, label);
            assert.equal(modeOf(m.files.config), '644', label);
          }
          // Of the token there is nothing on the disk.
          for (const [path, entry] of Object.entries(snapshot(m.home))) {
            assert.equal(`${path} ${entry}`.includes(TOKEN), false, `${label}: ${path}`);
          }
        }
      }
    },
  );

  it(
    'says that the setup is not finished, where the configuration it wrote over is, and names init --discord, when a file cannot take its place after another has: there is no config.json to take the half for a whole',
    LIMIT,
    async () => {
      for (const force of [false, true]) {
        const m = blocked({ answers: FRESH, force }, (files) =>
          mkdirSync(join(files.agent, 'in the way'), { recursive: true }),
        );
        if (force) place(m.files.config, OLD, 0o644);

        const result = await runDiscordInit(m.deps);

        const label = force ? 'with force' : 'without force';
        assert.deepEqual(result, { outcome: 'failed' }, label);
        // Where a configuration was written over, a line says where it is now.
        const lines = force ? [HALF_WRITTEN, CONFIG_ASIDE, RUN_AGAIN] : [HALF_WRITTEN, RUN_AGAIN];
        assert.match(m.shown.at(-lines.length - 1) ?? '', NOT_WRITTEN, label);
        assert.deepEqual(m.shown.slice(-lines.length), lines, label);
        // The token is in its file, which nobody but the owner reads, and nothing says that the machine is set up.
        assert.deepEqual(loadSecrets(m.files.discord), { DISCORD_BOT_TOKEN: TOKEN }, label);
        assert.equal(modeOf(m.files.discord), '600', label);
        assert.equal(existsSync(m.files.config), false, label);
        assert.deepEqual(temporary(m), [], label);
        // The older configuration is kept as the backup, byte for byte.
        assert.equal(existsSync(m.files.backup), force, label);
        if (force) assert.equal(readFileSync(m.files.backup, 'utf8'), OLD, label);

        // What stood in the way is gone: the command the line names finishes the setup, with or
        // without --force, and the backup stays what it was.
        rmSync(m.files.agent, { recursive: true });
        const again = machine({ answers: FRESH });
        const second = await runDiscordInit({ ...again.deps, home: m.home });

        assert.deepEqual(second, { outcome: 'configured', files: [m.files.agent, m.files.config] }, label);
        assert.equal(readFileSync(m.files.config, 'utf8'), configText(), label);
        assert.deepEqual(loadSecrets(m.files.agent), { AWS_BEARER_TOKEN_BEDROCK: KEY }, label);
        assert.deepEqual(
          readdirSync(m.files.dir).sort(),
          force
            ? ['agent.env', 'config.json', 'config.json.bak', 'discord.env']
            : ['agent.env', 'config.json', 'discord.env'],
          label,
        );
        if (force) assert.equal(readFileSync(m.files.backup, 'utf8'), OLD, label);
      }
    },
  );

  it('names the command of this conversation there, and never init alone, which would set the machine up for Slack', () => {
    assert.match(RUN_AGAIN, /[가-힣]/);
    assert.match(RUN_AGAIN, /^init --discord를 /);
    assert.doesNotMatch(RUN_AGAIN, /--force|\n|Slack/);
  });
});

// ----------------------------------------------------------------------------- the token is a secret

describe('runDiscordInit: the bot token in the wrong place', () => {
  it(
    'asks again when the token is typed as the region, the model, the path or the alias',
    LIMIT,
    async () => {
      const m = machine({ answers: ['', TOKEN, NUMBER, KEY, TOKEN, '', TOKEN, MODEL, TOKEN, '', TOKEN, ''] });

      const result = await runDiscordInit(m.deps);

      assert.equal(result.outcome, 'configured');
      assert.deepEqual(
        ['region', 'model', 'project', 'alias'].map((name) => count(m.asked, name)),
        [2, 2, 2, 2],
      );
      assert.equal(m.shown.filter((line) => line === LINES.secretHere).length, 4);
      assert.equal(readFileSync(m.files.config, 'utf8'), configText());
    },
  );

  it(
    'never takes the token for the Bedrock key, typed or imported: what agent.env holds reaches every agent process',
    LIMIT,
    async () => {
      const typed = machine({ answers: ['', TOKEN, NUMBER, TOKEN, KEY, '', MODEL, '', ''] });
      const imported = machine({
        answers: ['', TOKEN, NUMBER, 'y', KEY, MODEL, '', ''],
        importClaude: () => ({ key: TOKEN, region: 'eu-west-1', model: TOKEN }),
      });

      const results = [await runDiscordInit(typed.deps), await runDiscordInit(imported.deps)];

      assert.deepEqual(
        results.map(({ outcome }) => outcome),
        ['configured', 'configured'],
      );
      assert.equal(count(typed.asked, 'key'), 2);
      assert.deepEqual(between(typed.shown, LINES.key, LINES.key), [
        'Discord 봇 토큰은 Bedrock 키로 쓸 수 없습니다.',
      ]);
      assert.deepEqual(questions(imported.asked).slice(3), ['import', 'key', 'model', 'project', 'alias']);
      for (const m of [typed, imported]) {
        assert.deepEqual(loadSecrets(m.files.agent), { AWS_BEARER_TOKEN_BEDROCK: KEY });
      }
      assert.equal(readFileSync(imported.files.config, 'utf8'), configText({ region: 'eu-west-1' }));
    },
  );

  it(
    'holds a token Discord refused to the same: no later answer may be one that was typed before',
    LIMIT,
    async () => {
      const m = machine({
        answers: ['', OTHER_TOKEN, TOKEN, NUMBER, OTHER_TOKEN, KEY, OTHER_TOKEN, '', MODEL, '', ''],
        bot: [{ ok: false, problem: 'token_refused' }],
      });

      const result = await runDiscordInit(m.deps);

      assert.equal(result.outcome, 'configured');
      assert.equal(count(m.asked, 'key'), 2);
      assert.equal(count(m.asked, 'region'), 2);
      assert.equal(readFileSync(m.files.config, 'utf8'), configText());
    },
  );

  it(
    'ends as failed when the machine name turns out to be the token: before Discord is asked anything, and before the name could be sent to chat',
    LIMIT,
    async () => {
      const m = machine({ answers: [TOKEN.slice(0, 40), TOKEN.slice(0, 40), NUMBER, KEY] });
      const before = snapshot(m.home);

      const result = await runDiscordInit(m.deps);

      assert.deepEqual(result, { outcome: 'failed' });
      assert.deepEqual(m.shown.slice(-3), [LINES.token, LINES.secretInConfig, LINES.nothingWritten]);
      assert.deepEqual(m.calls, [], 'Discord was asked, or something was sent to chat');
      assert.deepEqual(snapshot(m.home), withConfigDir(before));
    },
  );
});

describe('runDiscordInit: the machine name, which goes to chat', () => {
  /** A text that fits a machine name and that a secrets file can hold: no real secret is this short. */
  const SHORT_SECRET = ['zxqvjkwb', 'hgfpdmqq', 'wwkkjjxx', 'qqzzvvbb'].join('+');

  it(
    'ends as failed, before Discord is asked anything, when the name is a secret that a file of the setup holds',
    LIMIT,
    async () => {
      assert.ok(SHORT_SECRET.length <= 40);
      const held: readonly (readonly [what: string, file: 'agent' | 'discord', text: string])[] = [
        ['the Bedrock key of agent.env', 'agent', `AWS_BEARER_TOKEN_BEDROCK=${SHORT_SECRET}\n`],
        [
          'the secret access key of agent.env',
          'agent',
          `AWS_ACCESS_KEY_ID=an-access-key-id\nAWS_SECRET_ACCESS_KEY=${SHORT_SECRET}\n`,
        ],
        ['the bot token of discord.env', 'discord', `DISCORD_BOT_TOKEN=${SHORT_SECRET}\n`],
      ];
      for (const [what, file, text] of held) {
        const m = machine({ answers: [SHORT_SECRET, ...FRESH.slice(1)] });
        place(m.files[file], text);
        const before = snapshot(m.home);

        const result = await runDiscordInit(m.deps);

        assert.deepEqual(result, { outcome: 'failed' }, what);
        assert.deepEqual(m.shown.slice(-2), [LINES.secretInConfig, LINES.nothingWritten], what);
        assert.deepEqual(questions(m.asked), ['machine'], what);
        assert.deepEqual(m.calls, [], `${what}: Discord was asked, or something was sent to chat`);
        assert.deepEqual(snapshot(m.home), withConfigDir(before), what);
      }

      // On a machine whose files do not hold it, the same text is a name like any other.
      const free = machine({ answers: [SHORT_SECRET, ...FRESH.slice(1)] });
      place(free.files.agent, 'AWS_ACCESS_KEY_ID=an-access-key-id\n');
      assert.equal((await runDiscordInit(free.deps)).outcome, 'configured');
      assert.equal(
        readConfigFile(free.files.config, { home: free.home }, ['discord']).machine.name,
        SHORT_SECRET,
      );
    },
  );

  it('writes nothing when the name turns out to be the key that is typed after it', LIMIT, async () => {
    const m = machine({ answers: [SHORT_SECRET, TOKEN, NUMBER, SHORT_SECRET, '', MODEL, '', ''] });
    mkdirSync(m.files.project);
    const before = snapshot(m.home);

    const result = await runDiscordInit(m.deps);

    assert.deepEqual(result, { outcome: 'failed' });
    assert.deepEqual(m.shown.slice(-2), [LINES.secretInConfig, LINES.nothingWritten]);
    assert.equal(m.unasked(), 0);
    assert.deepEqual(snapshot(m.home), withConfigDir(before));
  });
});

describe('runDiscordInit: secrets', () => {
  /** Every run of six characters of a text. */
  function runsOfSix(text: string): string[] {
    const runs: string[] = [];
    for (let start = 0; start + 6 <= text.length; start += 1) runs.push(text.slice(start, start + 6));
    return runs;
  }

  const SECRETS: readonly string[] = [TOKEN, OTHER_TOKEN, THIRD_TOKEN, KEY];
  const RUNS: readonly string[] = SECRETS.flatMap(runsOfSix);

  /** Fails when `text` holds one of the secrets of these tests, or six characters in a row of one. */
  function assertHoldsNoSecret(text: string, where: string): void {
    const leaked = RUNS.find((run) => text.includes(run));
    assert.equal(leaked, undefined, `${where} holds a part of a secret`);
  }

  const loud = (what: string): Error => new Error(`${what}: ${TOKEN} ${OTHER_TOKEN} ${KEY}`);
  const refused: BotAnswer = { ok: false, problem: 'token_refused', status: 401 };

  const scenarios: readonly {
    what: string;
    options: Options;
    prepare?: (m: Machine) => void;
    outcome: InitResult['outcome'];
  }[] = [
    { what: 'a fresh machine', options: { answers: FRESH }, outcome: 'configured' },
    {
      what: 'tokens Discord refuses, and Discord out of reach in between',
      options: {
        answers: ['', OTHER_TOKEN, THIRD_TOKEN, 'y', TOKEN, NUMBER, KEY, '', MODEL, '', ''],
        bot: [refused, { ok: false, problem: 'unreachable' }, refused],
      },
      outcome: 'configured',
    },
    {
      what: 'a refusal of Discord that carries the token in the place of its numbers and words',
      options: {
        answers: ['', OTHER_TOKEN, ...FRESH.slice(1)],
        bot: [{ ok: false, problem: TOKEN, status: TOKEN, code: TOKEN, message: TOKEN }],
        application: [{ ...asItHasToBe, applicationId: TOKEN, ownerUserId: TOKEN }],
      },
      outcome: 'failed',
    },
    {
      what: 'questions to Discord that fail and quote the token',
      options: {
        answers: ['', TOKEN, 'y', 'y', 'n'],
        bot: [loud('the request failed')],
        application: [loud('the request failed')],
        guilds: [loud('the request failed')],
      },
      outcome: 'failed',
    },
    {
      what: 'servers that are named like the token',
      options: {
        answers: ['', TOKEN, '2', ...FRESH.slice(2)],
        guilds: [
          {
            ok: true,
            guilds: [
              { id: OTHER_GUILD, name: TOKEN },
              { id: GUILD, name: `machines ${TOKEN}` },
            ],
          },
        ],
      },
      outcome: 'configured',
    },
    {
      what: 'one server that is named like the token',
      options: { answers: FRESH, guilds: [{ ok: true, guilds: [{ id: GUILD, name: TOKEN }] }] },
      outcome: 'configured',
    },
    {
      what: 'an account that is named like the token',
      options: { answers: FRESH, pair: async () => ({ ...theOwner, name: `Owner ${TOKEN}` }) },
      outcome: 'configured',
    },
    {
      what: 'a pairing that fails and quotes the token',
      options: {
        answers: FRESH,
        pair: async () => {
          throw loud('the connection failed');
        },
      },
      outcome: 'failed',
    },
    {
      what: 'a pairing that tells the token for a note',
      options: {
        answers: FRESH,
        pair: async (_token, _expected, _signal, listening, note) => {
          listening();
          note(TOKEN as PairingNote);
          return theOwner;
        },
      },
      outcome: 'configured',
    },
    {
      what: 'a proof that fails and quotes the token',
      options: {
        answers: FRESH,
        prove: async () => {
          throw loud('the request failed');
        },
      },
      outcome: 'failed',
    },
    {
      what: 'a proof that names the token for a step, a problem and a permission',
      options: {
        answers: FRESH,
        prove: async () =>
          ({ ok: false, step: TOKEN, problem: TOKEN, needs: [TOKEN], status: TOKEN }) as never,
      },
      outcome: 'failed',
    },
    {
      what: 'the token typed where the region, the model, the path, the alias and the key are asked',
      options: {
        answers: ['', TOKEN, NUMBER, TOKEN, KEY, TOKEN, '', TOKEN, MODEL, `relative/${TOKEN}`, '', TOKEN, ''],
      },
      outcome: 'configured',
    },
    {
      what: 'the token typed as the machine name before it is asked for',
      options: { answers: [TOKEN.slice(0, 40), TOKEN.slice(0, 40)] },
      outcome: 'failed',
    },
    {
      what: 'a token the file could not hold, typed where it is asked for',
      options: {
        answers: ['', `"${TOKEN}'`, `${TOKEN}${ZERO_WIDTH_SPACE}`, TOKEN, NUMBER, KEY, '', MODEL, '', ''],
      },
      outcome: 'configured',
    },
    {
      what: 'a question asked too often',
      options: { answers: ['', TOKEN, NUMBER, KEY, 'mars', 'mars', 'mars'] },
      outcome: 'failed',
    },
    { what: 'input that ends', options: { answers: ['', TOKEN, NUMBER, KEY] }, outcome: 'cancelled' },
    {
      what: 'a no to the account that wrote the code',
      options: { answers: ['', TOKEN, 'n'] },
      outcome: 'failed',
    },
    {
      what: 'a key taken from the Claude Code setup',
      options: { answers: ['', TOKEN, NUMBER, 'y', '', MODEL, '', ''], importClaude: () => ({ key: KEY }) },
      outcome: 'configured',
    },
    {
      what: 'a token and a key that are kept in their files',
      options: { answers: ['', TOKEN, NUMBER, 'y', '', MODEL, '', ''] },
      prepare: (m) => {
        place(m.files.discord, `DISCORD_BOT_TOKEN=${TOKEN}\n`);
        place(m.files.agent, `AWS_BEARER_TOKEN_BEDROCK=${KEY}\n`);
      },
      outcome: 'configured',
    },
    {
      what: 'files that cannot be put in their places',
      options: { answers: FRESH },
      // The directory comes to stand in the way while the person is answering.
      prepare: (m) => {
        const prove = m.deps.prove;
        m.deps.prove = (...given) => {
          mkdirSync(join(m.files.agent, 'in the way'), { recursive: true });
          return prove(...given);
        };
      },
      outcome: 'failed',
    },
    {
      what: 'a pairing code that cannot be shown',
      options: { answers: FRESH },
      prepare: (m) => {
        const say = m.deps.prompter.say;
        m.deps.prompter.say = (line) => {
          if (line.includes(CODE)) throw loud('the terminal is gone');
          say(line);
        };
      },
      outcome: 'failed',
    },
    {
      what: 'a replaced setup',
      options: { answers: ['', OTHER_TOKEN, NUMBER, 'n', KEY, '', MODEL, '', ''], force: true },
      prepare: (m) => {
        place(m.files.discord, `DISCORD_BOT_TOKEN=${TOKEN}\n`);
        place(m.files.agent, `AWS_BEARER_TOKEN_BEDROCK=${KEY}\n`);
        place(m.files.config, configText());
      },
      outcome: 'configured',
    },
  ];

  for (const { what, options, prepare, outcome } of scenarios) {
    it(
      `shows, offers, returns, sends to chat and writes outside discord.env and agent.env no secret and no part of one: ${what}`,
      LIMIT,
      async () => {
        const m = machine(options);
        prepare?.(m);

        const result = await runDiscordInit(m.deps);

        assert.equal(result.outcome, outcome);
        for (const line of m.shown) {
          assertHoldsNoSecret(line, 'a line that was shown');
          // Whatever went wrong on the way, what is shown stays Korean, one line at a time.
          assert.equal(/[\r\n]/.test(line), false, 'a line holds a line break');
          assert.match(line, /[가-힣]/);
        }
        for (const { fallback } of m.asked) assertHoldsNoSecret(fallback ?? '', 'the default of a question');
        assertHoldsNoSecret(JSON.stringify(result), 'the result');
        // What the proof sends to chat, and where it sends it.
        for (const { place: at, said } of m.proveCalls) {
          assertHoldsNoSecret(JSON.stringify([at, said]), 'what is sent to chat');
        }
        for (const { expected } of m.pairCalls)
          assertHoldsNoSecret(JSON.stringify(expected), 'what a pairing expects');
        // The token stands in discord.env and the key in agent.env, and neither anywhere else below the home.
        for (const [path, entry] of Object.entries(snapshot(m.home))) {
          const text = `${path} ${entry}`;
          if (path.endsWith('/discord.env'))
            assert.equal(text.includes(KEY), false, 'discord.env holds the key');
          else if (path.endsWith('/agent.env'))
            assert.equal(text.includes(TOKEN), false, 'agent.env holds the token');
          else assertHoldsNoSecret(text, path);
        }
      },
    );
  }

  it('finds a secret where one is: the check of these tests is not blind', LIMIT, () => {
    assert.throws(() => assertHoldsNoSecret(`token ${TOKEN.slice(3, 9)} here`, 'a line'), /part of a secret/);
    assert.throws(() => assertHoldsNoSecret(KEY, 'a line'), /part of a secret/);
    for (const line of [...Object.values(LINES).flat(), CHANNEL_LINE, THREAD_NAME]) {
      assert.doesNotThrow(() => assertHoldsNoSecret(line, 'a line of the conversation'));
    }
  });
});
