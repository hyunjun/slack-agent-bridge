/**
 * `init` and Discord. The conversation that sets a machine up for Discord (`runDiscordInit`):
 * what it asks and says in which order, what it makes of every answer of Discord, who becomes
 * the owner, what is proved before anything is written, what is written, and where the bot
 * token may never stand. And the conversation for Slack (`runInit`) on a machine whose
 * configuration names Discord: it says that the machine is set up, and which command starts it
 * over. Discord, the pairing and the proof are stand-ins here; the real ones are held by
 * `test/contract/discord-init-pairing.test.ts`. Everything else about `init` is held by
 * `test/unit/init.test.ts`.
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
import { afterEach, describe, it } from 'node:test';

import type { ApplicationAnswer, BotAnswer, GuildsAnswer } from '../../src/adapters/discord-check.ts';
import type { Paired, PairingNote, Proof } from '../../src/adapters/discord-pairing.ts';
import {
  BRIDGE_PERMISSION_NUMBER,
  PAIRING_TRY_LIMIT,
  PairingError,
  SESSION_STARTS_KEPT,
} from '../../src/adapters/discord-pairing.ts';
import { chatOf } from '../../src/chat.ts';
import { loadSecrets, readConfigFile } from '../../src/config.ts';
import {
  ASK_LIMIT,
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
  machineOfDiscord: 'Discord로 설정된 머신이니, 다시 설정하려면 init --discord --force를 실행하세요.',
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
  ownServerAlone: '봇은 소유자 혼자 쓰는 서버 한 곳에만 들어가 있어야 합니다.',
  whichServer: '이 머신이 쓸 서버의 번호:',
  pairing: '이 머신의 소유자와 채널을 정합니다.',
  connecting: 'Discord에 연결합니다.',
  waiting: '지금부터 5분 동안 페어링 코드를 기다립니다.',
  writeCode: `이 머신의 채널로 쓸 텍스트 채널에 이 코드를 써 주세요 (스레드나 DM이 아니라 채널에 바로): ${CODE}`,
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
  isOwner: '이 계정이 이 머신의 소유자입니까? (y/n)',
  yesOrNo: 'y 또는 n으로 답해 주세요.',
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

type Timer = { ms: number; fire(): void; cancelled: boolean };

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
  /** What the person types, question by question. When it runs out, the input has ended. */
  answers: readonly string[];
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
  pairingCode?: () => string;
  importClaude?: DiscordInitDeps['importClaude'];
};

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
};

const namedBot: BotAnswer = { ok: true, botUserId: BOT_USER };
const asItHasToBe: ApplicationAnswer = {
  ok: true,
  applicationId: APPLICATION,
  messageContent: true,
  interactionsEndpoint: false,
  publicBot: false,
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
 * the code as soon as it is shown, and the proof passes.
 */
function machine(options: Options): Machine {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-init-discord-')));
  homes.push(home);
  const queue = [...options.answers];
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

  const prompter: Prompter = {
    say(line) {
      shown.push(line);
    },
    async ask(question, settings = {}) {
      asked.push({ question, secret: settings.secret === true, fallback: settings.default });
      shown.push(settings.default === undefined ? question : `${question} [${settings.default}]`);
      const typed = queue.shift();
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
    pairingCode: options.pairingCode ?? (() => CODE),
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
      const timer: Timer = { ms, fire: fn, cancelled: false };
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
    unasked: () => queue.length,
    calls,
    tokens,
    pairCalls,
    proveCalls,
    timers,
  };
}

/**
 * What a person types on a fresh machine: Enter for the machine name, the token, yes to the
 * account that wrote the code, the key, Enter for the region, the model, and Enter for the
 * directory of the project and for its alias.
 */
const FRESH: readonly string[] = ['', TOKEN, 'y', KEY, '', MODEL, '', ''];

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

/** Configurations that name Discord, whatever else is to be said of them. */
const OF_DISCORD: readonly (readonly [what: string, text: string])[] = [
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

/** Configurations that do not say that the machine is one of Discord. */
const NOT_OF_DISCORD: readonly (readonly [what: string, text: string])[] = (() => {
  const slack = { teamId: TEAM, ownerUserId: SLACK_OWNER };
  const { discord: _section, ...withoutSection } = discordConfig();
  return [
    ['a configuration of Slack', written({ ...withoutSection, slack })],
    ['both sections', written({ ...discordConfig(), slack })],
    ['neither section', written(withoutSection)],
    ['what is no JSON', '{ "discord": '],
    ['a list', written([discordConfig()])],
    ['the word alone', 'discord'],
  ] as const;
})();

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
    'says that the machine is set up and names the command that starts a machine of Discord over, asks nothing and changes nothing',
    LIMIT,
    async () => {
      for (const [what, text] of OF_DISCORD) {
        const m = slackMachine({ answers: SLACK_FRESH });
        place(m.files.config, text, 0o644);
        place(m.files.discord, `DISCORD_BOT_TOKEN=${TOKEN}\n`);
        const before = snapshot(m.home);

        const result = await runInit(m.deps);

        assert.deepEqual(result, { outcome: 'already_configured' }, what);
        assert.deepEqual(m.shown, [LINES.configured, LINES.machineOfDiscord], what);
        assert.deepEqual(m.asked, [], what);
        assert.deepEqual(m.calls, [], `${what}: nothing was asked of Slack`);
        assert.deepEqual(snapshot(m.home), before, what);
      }
    },
  );

  it('names init --discord --force there and never init --force alone, which would start that machine over for Slack', () => {
    assert.match(LINES.machineOfDiscord, /[가-힣]/);
    assert.match(LINES.machineOfDiscord, /Discord/);
    assert.match(LINES.machineOfDiscord, /init --discord --force/);
    assert.doesNotMatch(LINES.machineOfDiscord, /init --force|\n|Slack|slack\.env/);
    assert.doesNotMatch(LINES.useDiscordForce, /init --force|\n/);
  });

  it(
    'with force starts over for Slack as on every machine: the configuration of Discord is kept as config.json.bak, and nothing else of Discord is touched',
    LIMIT,
    async () => {
      const m = slackMachine({ answers: SLACK_FRESH, force: true });
      const old = written(discordConfig());
      place(m.files.config, old);
      place(m.files.discord, `DISCORD_BOT_TOKEN=${TOKEN}\n`);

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
      assert.deepEqual(config.slack, { teamId: TEAM, ownerUserId: SLACK_OWNER, logChannelId: null });
      assert.equal(Object.hasOwn(config, 'discord'), false);
      assert.deepEqual(
        loadSecrets(m.files.discord),
        { DISCORD_BOT_TOKEN: TOKEN },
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
      assert.equal(m.shown.includes(LINES.machineOfDiscord), false);
      // The old configuration held two projects, and the new one holds the one of the conversation.
      assert.ok(m.shown.includes(LINES.backedUp));
      assert.ok(
        m.shown.some((line) => line.startsWith('이전 설정에 있던 다른 프로젝트는 새 설정에 없습니다.')),
        'the line about the other projects of the old configuration',
      );
    },
  );

  it(
    'does not replace a configuration of Discord that appeared while the person was answering, and says the same two lines',
    LIMIT,
    async () => {
      const text = written(discordConfig());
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
      assert.deepEqual(m.shown.slice(-2), [LINES.configured, LINES.machineOfDiscord]);
      assert.deepEqual(readdirSync(m.files.dir), ['config.json']);
      assert.equal(readFileSync(m.files.config, 'utf8'), text);
    },
  );

  it(
    'says what it says of every machine that is set up where the configuration does not say that the machine is one of Discord: the two lines, and --force',
    LIMIT,
    async () => {
      for (const [what, text] of NOT_OF_DISCORD) {
        const m = slackMachine({ answers: SLACK_FRESH });
        place(m.files.config, text);
        const before = snapshot(m.home);

        const result = await runInit(m.deps);

        assert.deepEqual(result, { outcome: 'already_configured' }, what);
        assert.deepEqual(m.shown, [LINES.configured, LINES.useForce], what);
        assert.deepEqual(m.asked, [], what);
        assert.deepEqual(snapshot(m.home), before, what);
      }
    },
  );
});

describe('runDiscordInit: step D1, already set up, and whether it can be written', () => {
  it(
    'says that the machine is set up and names init --discord --force, asks nothing and changes nothing, whichever chat service the configuration names',
    LIMIT,
    async () => {
      for (const [what, text] of [...OF_DISCORD, ...NOT_OF_DISCORD]) {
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
    'with force starts over and keeps the old configuration as config.json.bak, byte for byte: one of Slack, with its slack.env left alone',
    LIMIT,
    async () => {
      const m = machine({ answers: FRESH, force: true });
      const old = NOT_OF_DISCORD[0]?.[1] ?? '';
      place(m.files.config, old, 0o644);
      place(m.files.slack, `SLACK_BOT_TOKEN=${BOT}\nSLACK_APP_TOKEN=${APP}\n# kept by hand\n`, 0o400);

      const result = await runDiscordInit(m.deps);

      assert.deepEqual(result, {
        outcome: 'configured',
        files: [m.files.discord, m.files.agent, m.files.config],
      });
      assert.equal(readFileSync(m.files.backup, 'utf8'), old);
      assert.equal(readFileSync(m.files.config, 'utf8'), configText());
      assert.equal(
        readFileSync(m.files.slack, 'utf8'),
        `SLACK_BOT_TOKEN=${BOT}\nSLACK_APP_TOKEN=${APP}\n# kept by hand\n`,
      );
      assert.equal(modeOf(m.files.slack), '400');
      // The old configuration held two projects, and the new one holds the one of the conversation.
      assert.deepEqual(m.shown.slice(-7, -4), [
        LINES.written,
        LINES.backedUp,
        '이전 설정에 있던 다른 프로젝트는 새 설정에 없습니다. 그 프로젝트들과 설정은 config.json.bak에 남아 있으니, project add 명령으로 다시 등록하세요.',
      ]);
    },
  );

  it(
    'with force replaces a configuration of Discord as well, and says nothing of other projects where the old one held none',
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
    'makes the account the owner only when the person says yes: a no ends the conversation with nothing written and nothing sent to chat, and says what to do',
    LIMIT,
    async () => {
      for (const no of ['n', 'N', 'no', '아니오']) {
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
    'takes no Enter for a yes: the question has no default, and a line that was typed while the pairing waited confirms nobody',
    LIMIT,
    async () => {
      const m = machine({ answers: [...UP_TO_THE_OWNER, '', 'maybe', 'yes', ...FRESH.slice(3)] });

      const result = await runDiscordInit(m.deps);

      assert.equal(result.outcome, 'configured');
      assert.deepEqual(between(m.shown, LINES.writer, LINES.paired), [
        LINES.isOwner,
        LINES.yesOrNo,
        LINES.isOwner,
        LINES.yesOrNo,
        LINES.isOwner,
      ]);
      assert.deepEqual(
        m.asked.filter(({ question }) => question === LINES.isOwner).map(({ fallback }) => fallback),
        [undefined, undefined, undefined],
      );

      // Three answers that are neither end the conversation: nobody became the owner.
      const never = machine({ answers: [...UP_TO_THE_OWNER, '', '', '', 'y'] });
      assert.deepEqual(await runDiscordInit(never.deps), { outcome: 'failed' });
      assert.equal(never.calls.includes('prove'), false);
      assert.equal(existsSync(never.files.config), false);
    },
  );

  it(
    'asks who the owner is only once the pairing has settled, and proves only after the yes',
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
      const m = machine({ answers: ['', TOKEN, 'y', 'y', '', MODEL, '', ''] });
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
  const RUN_AGAIN = 'init --discord를 다시 실행하세요.';

  /** A configuration of Slack that a run with force replaces. */
  const OLD = NOT_OF_DISCORD[0]?.[1] ?? '';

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
    'says that the setup is not finished, and names init --discord, when a file cannot take its place after another has: there is no config.json to take the half for a whole',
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
        assert.match(m.shown.at(-3) ?? '', NOT_WRITTEN, label);
        assert.deepEqual(m.shown.slice(-2), [HALF_WRITTEN, RUN_AGAIN], label);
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
      const m = machine({ answers: ['', TOKEN, 'y', KEY, TOKEN, '', TOKEN, MODEL, TOKEN, '', TOKEN, ''] });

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
      const typed = machine({ answers: ['', TOKEN, 'y', TOKEN, KEY, '', MODEL, '', ''] });
      const imported = machine({
        answers: ['', TOKEN, 'y', 'y', KEY, MODEL, '', ''],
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
        answers: ['', OTHER_TOKEN, TOKEN, 'y', OTHER_TOKEN, KEY, OTHER_TOKEN, '', MODEL, '', ''],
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
      const m = machine({ answers: [TOKEN.slice(0, 40), TOKEN.slice(0, 40), 'y', KEY] });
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
    const m = machine({ answers: [SHORT_SECRET, TOKEN, 'y', SHORT_SECRET, '', MODEL, '', ''] });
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
        answers: ['', OTHER_TOKEN, THIRD_TOKEN, 'y', TOKEN, 'y', KEY, '', MODEL, '', ''],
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
        answers: ['', TOKEN, 'y', TOKEN, KEY, TOKEN, '', TOKEN, MODEL, `relative/${TOKEN}`, '', TOKEN, ''],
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
        answers: ['', `"${TOKEN}'`, `${TOKEN}${ZERO_WIDTH_SPACE}`, TOKEN, 'y', KEY, '', MODEL, '', ''],
      },
      outcome: 'configured',
    },
    {
      what: 'a question asked too often',
      options: { answers: ['', TOKEN, 'y', KEY, 'mars', 'mars', 'mars'] },
      outcome: 'failed',
    },
    { what: 'input that ends', options: { answers: ['', TOKEN, 'y', KEY] }, outcome: 'cancelled' },
    {
      what: 'a no to the account that wrote the code',
      options: { answers: ['', TOKEN, 'n'] },
      outcome: 'failed',
    },
    {
      what: 'a key taken from the Claude Code setup',
      options: { answers: ['', TOKEN, 'y', 'y', '', MODEL, '', ''], importClaude: () => ({ key: KEY }) },
      outcome: 'configured',
    },
    {
      what: 'a token and a key that are kept in their files',
      options: { answers: ['', TOKEN, 'y', 'y', '', MODEL, '', ''] },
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
      options: { answers: ['', OTHER_TOKEN, 'y', 'n', KEY, '', MODEL, '', ''], force: true },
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
