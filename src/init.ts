/**
 * `init`: sets one machine up for the bridge, in a conversation at the terminal.
 *
 * It ends with three files in the configuration directory (`bridgePaths(home).configDir`), each
 * readable by the owner only, in a directory only the owner can enter:
 *
 * - `slack.env`: `SLACK_BOT_TOKEN` and `SLACK_APP_TOKEN` of this machine's Slack app.
 * - `agent.env`: what the agent needs to reach Amazon Bedrock (`AWS_BEARER_TOKEN_BEDROCK`).
 * - `config.json`: machine name, workspace and owner, one project, the Claude agent. No secret.
 *
 * # The conversation, in order
 *
 * 1. **Already set up?** When `config.json` exists and `force` is not set, `init` says so, changes
 *    nothing and ends as `already_configured`. With `force` the old file is kept beside the new
 *    one as `config.json.bak` when the new one is written.
 * 2. **Slack tokens.** When `slack.env` can be read (`loadSecrets`) and holds both tokens in
 *    their shapes, the person is asked whether to keep them (default yes). Otherwise, or on a no,
 *    both are asked for without echo. A token of the wrong shape (`tokenShape`) is asked for again.
 * 3. **Slack confirms.** `askBotToken` and `askAppToken`. A token Slack refuses is asked for
 *    again; when Slack cannot be reached the person may try again or give up. A bot token that
 *    lacks a scope of the manifest ends `init` as `failed`: the line names the missing scopes and
 *    says to install the app again from the manifest. The workspace is the one the bot token
 *    belongs to.
 * 4. **The owner.** `init` shows a pairing code (`deps.pairingCode()`) and asks the person to send
 *    it to the bot as a direct message. `deps.pair` resolves with the user who did. That user is
 *    the owner: the only person this machine will ever obey. No answer within
 *    `PAIRING_TIMEOUT_MS` ends `init` as `failed`.
 * 5. **Machine name.** Asked with a default made from `deps.hostname`: its first label, in small
 *    letters, at most 40 characters. An answer the configuration would refuse is asked for again.
 * 6. **Bedrock.** When `agent.env` can be read and holds a Bedrock credential, the person is asked
 *    whether to keep it (default yes). Otherwise, when `deps.importClaude` is given, the person is
 *    asked whether to take the values of their own Claude Code setup (default no), and on a yes
 *    what it returns is used for whatever it names. What is still missing is asked for: the key
 *    without echo, the region (default `us-east-1`), the model id. Region and model must pass the
 *    rules of the configuration and are asked for again when they do not.
 * 7. **Project.** The directory of the first project, alias `scratch`, default `~/agent-scratch`.
 *    It is created (owner only) when it does not exist. A directory the bridge would refuse as a
 *    working directory is asked for again.
 * 8. **Write.** The configuration is checked with `parseConfig` exactly as the daemon will read
 *    it. Only then are the files written, each as a whole (a temporary file renamed over the
 *    target): the secrets files first, `config.json` last, so that a half-finished setup is never
 *    taken for a finished one.
 * 9. **Next steps.** Two lines: run `doctor`, then `deploy` (or `service install --dev`).
 *
 * # Rules
 *
 * - Nothing is written before step 8, except the project directory of step 7.
 * - A question is asked at most `ASK_LIMIT` times; after that `init` ends as `failed`. Input that
 *   ends (the prompter rejects) ends `init` as `cancelled`. In both cases nothing was written.
 * - Secrets never appear in a line `init` shows, in an error, or in `config.json`. A token or key
 *   is never echoed back, not even in part. Identifiers of the workspace and of the owner are
 *   written to `config.json` and are not shown either.
 * - A value taken from a file or from Slack is never trusted to be well-formed: what does not
 *   pass the rules of the configuration is treated as missing.
 * - What `init` shows is Korean, one fact or question per line.
 * - `runInit` never rejects.
 *
 * # Pairing (`pairWithOwner`)
 *
 * The real `deps.pair`. It connects to Slack with the two tokens (`createSlackAdapter`), and
 * resolves with the sender of the first message that
 * - is a direct message to the bot (`channelType` `im`), written by a person (no bot, no
 *   subtype), in the workspace of the bot token, and
 * - whose text, without surrounding whitespace, is exactly the code.
 *
 * It then marks that message with a reaction, closes the connection and resolves. A direct
 * message with another text counts as a wrong try; after `PAIRING_WRONG_LIMIT` wrong tries it
 * closes the connection and rejects, because somebody is guessing. Messages anywhere else are
 * ignored. It rejects when its signal fires, when Slack refuses the tokens, and when the
 * connection cannot be opened. Whatever happens, no connection is left open.
 */

import {
  chmodSync,
  closeSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { createProjects, LaunchError } from './adapters/launch.ts';
import { createPathIo } from './adapters/path-io.ts';
import type { SlackIdentity } from './adapters/slack.ts';
import { createSlackAdapter, SLACK_ERROR_CODES } from './adapters/slack.ts';
import type { AppTokenAnswer, BotTokenAnswer, Manifest, SlackRefusal } from './adapters/slack-check.ts';
import { requiredBotScopes, tokenShape } from './adapters/slack-check.ts';
import type { Config } from './config.ts';
import { bridgePaths, ConfigError, loadSecrets, parseConfig } from './config.ts';
import type { PathIo } from './core/paths.ts';
import type { Inbound, MessageRef } from './core/types.ts';
import type { Logger } from './ports.ts';

/** How long `init` waits for the pairing message. */
export const PAIRING_TIMEOUT_MS = 5 * 60_000;

/** How many direct messages with a wrong code end the pairing. */
export const PAIRING_WRONG_LIMIT = 5;

/** How many digits a pairing code has. */
export const PAIRING_CODE_DIGITS = 8;

/** How often one question is asked before `init` gives up. */
export const ASK_LIMIT = 3;

/** The terminal, as `init` uses it. */
export type Prompter = {
  /** Shows one line. */
  say(line: string): void;
  /**
   * Asks a question and resolves with the answer without surrounding whitespace; an empty answer
   * gives `default` when there is one. With `secret` the input is not shown while it is typed.
   * Rejects when the input ends before an answer came.
   */
  ask(question: string, options?: { secret?: boolean; default?: string }): Promise<string>;
};

export type InitDeps = {
  /** Home directory of the account. */
  home: string;
  prompter: Prompter;
  /** The machine's host name, for the default machine name. */
  hostname: string;
  /** The parsed app manifest: the scopes the app needs. */
  manifest: Manifest;
  /** Replace an existing configuration. */
  force: boolean;
  slack: {
    askBotToken(botToken: string): Promise<BotTokenAnswer>;
    askAppToken(appToken: string): Promise<AppTokenAnswer>;
  };
  /** A fresh pairing code: `PAIRING_CODE_DIGITS` decimal digits from a cryptographic source. */
  pairingCode(): string;
  /** Waits for the owner. See "Pairing" in the header. */
  pair(
    tokens: { botToken: string; appToken: string },
    expected: { code: string; teamId: string },
    signal: AbortSignal,
  ): Promise<{ userId: string }>;
  /**
   * Reads the Bedrock values of the person's own Claude Code setup. Only called after the person
   * said yes. Whatever it cannot find it leaves out; it never throws.
   */
  importClaude?(): { key?: string; region?: string; model?: string };
  /** Calls `fn` once after `ms` milliseconds; the returned function cancels it. */
  after(ms: number, fn: () => void): () => void;
};

export type InitResult =
  | { outcome: 'configured'; files: string[] }
  | { outcome: 'already_configured' }
  | { outcome: 'cancelled' }
  | { outcome: 'failed' };

// ----------------------------------------------------------------------------- what init writes and says

const SLACK_BOT_TOKEN = 'SLACK_BOT_TOKEN';
const SLACK_APP_TOKEN = 'SLACK_APP_TOKEN';
const BEDROCK_KEY = 'AWS_BEARER_TOKEN_BEDROCK';

/** The first project: its alias and where it is unless the person says otherwise. */
const PROJECT_ALIAS = 'scratch';
const PROJECT_DEFAULT = '~/agent-scratch';
const REGION_DEFAULT = 'us-east-1';
/** How much of the host name's first label is offered as the machine name. */
const MACHINE_NAME_LENGTH = 40;

type TokenKind = 'bot' | 'app';

/**
 * A word from outside (a scope of the manifest, an error code of Slack or of the system) as a
 * line may show it: itself when it is short and plain, a mark otherwise.
 */
function plain(word: string): string {
  return /^[A-Za-z0-9:._-]{1,80}$/.test(word) ? word : '?';
}

function inBrackets(code: string | undefined): string {
  return code === undefined ? '' : ` (${plain(code)})`;
}

/**
 * Every line and question of the conversation. None is built from an answer, a token, a key or
 * an identifier of the workspace or of a person: beyond its own words a line names only scopes
 * of the manifest, error codes the bridge knows, file names and the pairing code. The one line
 * that is not written here is the bridge's own sentence about a directory it refuses to work in.
 */
const SAY = {
  unexpected: '예상하지 못한 오류로 설정을 중단합니다.',
  nothingWritten: '설정 파일은 쓰지 않았습니다.',
  inputEnded: '입력이 끝나 설정을 중단합니다.',
  askedTooOften: `같은 질문을 ${ASK_LIMIT}번 넘게 물을 수 없어 설정을 중단합니다.`,
  yesOrNo: 'y 또는 n으로 답해 주세요.',
  empty: '값이 비어 있습니다.',
  unstorable: '이 값에는 파일에 저장할 수 없는 문자가 있습니다.',
  secretHere: '토큰이나 키는 여기에 쓸 수 없습니다.',
  secretInConfig: '설정에 토큰이나 키와 같은 값이 있어 쓰지 않았습니다.',

  alreadyConfigured: '이 머신은 이미 설정되어 있습니다.',
  useForce: '다시 설정하려면 init --force를 실행하세요.',

  keepTokens: 'slack.env에 있는 Slack 토큰을 그대로 쓸까요? (y/n)',
  token: (kind: TokenKind): string =>
    kind === 'bot'
      ? '봇 토큰 (xoxb-로 시작, 입력은 화면에 보이지 않습니다):'
      : '앱 토큰 (xapp-로 시작, 입력은 화면에 보이지 않습니다):',
  tokenShape: (kind: TokenKind): string =>
    kind === 'bot' ? '봇 토큰은 xoxb-로 시작해야 합니다.' : '앱 토큰은 xapp-로 시작해야 합니다.',

  askingSlack: 'Slack에 토큰을 확인합니다.',
  refused: (kind: TokenKind, code: string | undefined): string =>
    `Slack이 ${kind === 'bot' ? '봇' : '앱'} 토큰을 받아들이지 않았습니다${inBrackets(code)}.`,
  unreachable: 'Slack에서 답을 받지 못했습니다.',
  retry: '다시 시도할까요? (y/n)',
  gaveUp: 'Slack에 확인하지 못해 설정을 중단합니다.',
  missingScopes: (scopes: readonly string[]): string =>
    `봇 토큰에 권한(${scopes.map(plain).join(', ')})이 없습니다. 매니페스트로 앱을 다시 설치해 주세요.`,
  confirmed: 'Slack이 두 토큰을 확인했습니다.',

  noCode: '페어링 코드를 만들지 못했습니다.',
  pairing: '이 머신의 소유자를 정합니다.',
  sendCode: (code: string): string => `Slack에서 이 봇에게 DM으로 이 코드를 보내세요: ${code}`,
  waiting: `메시지를 ${Math.round(PAIRING_TIMEOUT_MS / 60_000)}분 동안 기다립니다.`,
  noMessage: '시간 안에 코드가 오지 않았습니다.',
  wrongCodes: `틀린 코드가 ${PAIRING_WRONG_LIMIT}번 와서 페어링을 중단했습니다.`,
  notPaired: 'Slack에 연결해 코드를 받지 못했습니다.',
  ownerUnreadable: '코드를 보낸 사용자를 Slack의 답에서 읽지 못했습니다.',
  paired: '코드를 보낸 사람이 이 머신의 소유자입니다.',

  machine: '이 머신의 이름:',
  machineRule: `이름은 ${MACHINE_NAME_LENGTH}자 이하의 한 줄이고, 공백으로 시작하거나 끝날 수 없습니다.`,

  keepCredential: 'agent.env에 있는 Bedrock 자격증명을 그대로 쓸까요? (y/n)',
  importClaude: 'Claude Code 설정에 있는 Bedrock 값을 가져올까요? (y/n)',
  imported: (names: readonly string[]): string =>
    names.length === 0
      ? 'Claude Code 설정에서 쓸 수 있는 값을 찾지 못했습니다.'
      : `Claude Code 설정에서 가져왔습니다: ${names.join(', ')}`,
  key: 'Bedrock API 키 (입력은 화면에 보이지 않습니다):',
  notAKey: 'Slack 토큰은 Bedrock 키로 쓸 수 없습니다.',
  controlInKey: '키에 보이지 않는 제어 문자가 섞여 있습니다.',
  region: 'AWS 리전:',
  regionRule: 'us-east-1 같은 AWS 리전 이름이어야 합니다.',
  model: 'Bedrock 모델 ID:',
  modelRule: '모델 ID는 공백, 따옴표, 역슬래시가 없는 한 낱말이어야 합니다.',

  project: `첫 프로젝트(${PROJECT_ALIAS})의 디렉터리:`,
  pathRule: '절대 경로나 ~/로 시작하는 경로여야 하고, 홈 디렉터리와 보호된 경로는 쓸 수 없습니다.',
  notCreated: (code: string | undefined): string => `디렉터리를 만들지 못했습니다${inBrackets(code)}.`,
  created: '프로젝트 디렉터리를 만들었습니다.',

  invalid: (keys: readonly string[]): string =>
    `만든 설정이 규칙에 맞지 않습니다 (${keys.map(plain).join(', ')}).`,
  notWritten: (code: string | undefined): string => `설정 파일을 쓰지 못했습니다${inBrackets(code)}.`,
  halfWritten: '설정이 끝나지 않았습니다.',
  runAgain: 'init을 다시 실행하세요.',
  written: (names: readonly string[]): string => `설정 파일을 썼습니다: ${names.join(', ')}`,
  backedUp: '이전 설정은 config.json.bak으로 남겼습니다.',
  nextDoctor: '다음 단계: doctor 명령으로 이 머신을 점검하세요.',
  nextDeploy: '그다음: deploy 명령으로 서비스를 올리세요 (시험해 보려면 service install --dev).',
} as const;

// ----------------------------------------------------------------------------- steps and questions

/** How a step ends: with the value the next steps need, or with the outcome `init` ends with. */
type Step<T> = { ok: true; value: T } | { ok: false; outcome: 'cancelled' | 'failed' };

function got<T>(value: T): Step<T> {
  return { ok: true, value };
}

function stop(outcome: 'cancelled' | 'failed'): Step<never> {
  return { ok: false, outcome };
}

/** What a question makes of an answer: the value it stands for, or one line that says why not. */
type Verdict<T> = { ok: true; value: T } | { ok: false; why: string };

function accept<T>(value: T): Verdict<T> {
  return { ok: true, value };
}

function refuse(why: string): Verdict<never> {
  return { ok: false, why };
}

/** The questions of the conversation. Asking one again, in whatever step, counts against its limit. */
type QuestionId =
  | 'keep-tokens'
  | 'bot-token'
  | 'app-token'
  | 'retry'
  | 'machine'
  | 'keep-credential'
  | 'import'
  | 'key'
  | 'region'
  | 'model'
  | 'project';

/** The files of a setup. */
type SetupFiles = { dir: string; slack: string; agent: string; config: string; backup: string };

/** One run of the conversation. */
type Talk = {
  deps: InitDeps;
  /** The home directory, as the daemon hands it to everything that reads the configuration. */
  home: string;
  files: SetupFiles;
  /** How often each question was asked so far. */
  asked: Map<QuestionId, number>;
  /** The key the conversation holds, typed, imported or kept. A Slack token is known by its shape. */
  keys: Set<string>;
};

function say(talk: Talk, line: string): void {
  talk.deps.prompter.say(line);
}

/**
 * Whether a text is a key this conversation holds, or is shaped like a Slack token.
 *
 * Such a text is pasted into the wrong question by mistake, and what `config.json` holds is not
 * kept secret: the machine name stands in every card of the bridge and in the instructions of
 * every agent. So no value of the configuration may be one, whatever its rules say.
 */
function isSecret(talk: Talk, text: string): boolean {
  return talk.keys.has(text) || tokenShape(text) !== 'other';
}

/**
 * Asks one question until `check` accepts an answer. Every question of the conversation goes
 * through here, so the two rules that end it early live here and nowhere else: a question is
 * asked at most `ASK_LIMIT` times, and input that ends cancels the conversation.
 */
async function question<T>(
  talk: Talk,
  spec: {
    id: QuestionId;
    text: string;
    secret?: boolean;
    default?: string;
    check(answer: string): Verdict<T>;
  },
): Promise<Step<T>> {
  for (;;) {
    const before = talk.asked.get(spec.id) ?? 0;
    if (before >= ASK_LIMIT) {
      say(talk, SAY.askedTooOften);
      return stop('failed');
    }
    talk.asked.set(spec.id, before + 1);
    let answer: string;
    try {
      answer = await talk.deps.prompter.ask(spec.text, {
        ...(spec.secret === true ? { secret: true } : {}),
        ...(spec.default === undefined ? {} : { default: spec.default }),
      });
    } catch {
      say(talk, SAY.inputEnded);
      return stop('cancelled');
    }
    const verdict = spec.check(answer);
    if (verdict.ok) return got(verdict.value);
    say(talk, verdict.why);
  }
}

const YES: readonly string[] = ['y', 'yes', '예', '네'];
const NO: readonly string[] = ['n', 'no', '아니오', '아니요'];

function yesNo(talk: Talk, id: QuestionId, text: string, fallback: boolean): Promise<Step<boolean>> {
  return question(talk, {
    id,
    text,
    default: fallback ? 'y' : 'n',
    check: (answer) => {
      const word = answer.toLowerCase();
      if (YES.includes(word)) return accept(true);
      if (NO.includes(word)) return accept(false);
      return refuse(SAY.yesOrNo);
    },
  });
}

// ----------------------------------------------------------------------------- the configuration's rules

/** What the conversation puts into `config.json`. */
type ConfigValues = {
  machine: string;
  teamId: string;
  ownerUserId: string;
  model: string;
  region: string;
  /** The directory of the first project, as the person wrote it. */
  path: string;
};

/** The key of each value in the configuration, as `parseConfig` names it in an issue. */
const CONFIG_KEY: Readonly<Record<keyof ConfigValues, string>> = {
  machine: 'machine.name',
  teamId: 'slack.teamId',
  ownerUserId: 'slack.ownerUserId',
  model: 'agents.claude.model',
  region: 'agents.claude.region',
  path: `projects.${PROJECT_ALIAS}.path`,
};

/** Values the configuration accepts, to stand beside the one value that is being judged. */
const ACCEPTED: ConfigValues = {
  machine: 'machine',
  teamId: 'T000000000',
  ownerUserId: 'U000000000',
  model: 'model',
  region: REGION_DEFAULT,
  path: PROJECT_DEFAULT,
};

/** `config.json` as `init` writes it: one machine, one owner, one project, the Claude agent. */
function configJson(values: ConfigValues): unknown {
  return {
    machine: { name: values.machine },
    slack: { teamId: values.teamId, ownerUserId: values.ownerUserId },
    defaults: { agent: 'claude', project: PROJECT_ALIAS },
    projects: { [PROJECT_ALIAS]: { path: values.path } },
    agents: { claude: { model: values.model, region: values.region } },
  };
}

/**
 * Whether the configuration refuses `value` in the place of `field`. The question is put to
 * `parseConfig` itself, so `init` has no rule of its own that could drift from the daemon's.
 */
function refuses(home: string, field: keyof ConfigValues, value: string): boolean {
  try {
    parseConfig(configJson({ ...ACCEPTED, [field]: value }), { home });
    return false;
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return error.issues.some((issue) => issue.key === CONFIG_KEY[field]);
  }
}

// ----------------------------------------------------------------------------- secrets files

/** Every kind of line break: `loadSecrets` reads one line per value and stops a line at each of them. */
const LINE_BREAK = /[\n\r\u2028\u2029]/;

/**
 * The line of a secrets file that holds `value` under `name`, or undefined when no line that
 * `loadSecrets` reads would give the value back.
 *
 * `loadSecrets` knows no escapes: it takes a value without quotes only when it holds no
 * whitespace, and ends a quoted value at the next quote of the same kind. So a value cannot be
 * stored when it holds a line break, when it needs quotes and holds both kinds, or when it is
 * not well-formed text (a file cannot hold half of a surrogate pair).
 */
export function secretLine(name: string, value: string): string | undefined {
  if (!value.isWellFormed() || LINE_BREAK.test(value)) return undefined;
  const bare = value !== '' && !/\s/.test(value) && !value.startsWith('"') && !value.startsWith("'");
  if (bare) return `${name}=${value}`;
  if (!value.includes('"')) return `${name}="${value}"`;
  if (!value.includes("'")) return `${name}='${value}'`;
  return undefined;
}

/** What a secrets file holds, or undefined when `loadSecrets` cannot read it. Its reason is not passed on. */
function readSecrets(file: string): Record<string, string> | undefined {
  try {
    return loadSecrets(file);
  } catch {
    return undefined;
  }
}

function held(secrets: Readonly<Record<string, string>>, name: string): string | undefined {
  return Object.hasOwn(secrets, name) ? secrets[name] : undefined;
}

type Tokens = { bot: string; app: string };

/** The two tokens of `slack.env`, when the file can be read and holds both in their shapes. */
function storedTokens(file: string): Tokens | undefined {
  const secrets = readSecrets(file);
  if (secrets === undefined) return undefined;
  const bot = held(secrets, SLACK_BOT_TOKEN);
  const app = held(secrets, SLACK_APP_TOKEN);
  if (bot === undefined || app === undefined) return undefined;
  return tokenShape(bot) === 'bot' && tokenShape(app) === 'app' ? { bot, app } : undefined;
}

/**
 * The credential for Amazon Bedrock that `agent.env` names, as `doctor` knows one: the Bedrock
 * key, or an access key together with its secret. Undefined when the file cannot be read or
 * names none.
 *
 * @returns The secret values of the credential: they are held to be recognised, never to be shown.
 */
function storedCredential(file: string): string[] | undefined {
  const secrets = readSecrets(file);
  if (secrets === undefined) return undefined;
  const key = held(secrets, BEDROCK_KEY) ?? '';
  const accessKey = held(secrets, 'AWS_ACCESS_KEY_ID') ?? '';
  const accessSecret = held(secrets, 'AWS_SECRET_ACCESS_KEY') ?? '';
  const values = [key, accessKey !== '' && accessSecret !== '' ? accessSecret : ''];
  const named = values.filter((value) => value !== '');
  return named.length === 0 ? undefined : named;
}

// ----------------------------------------------------------------------------- step 2: Slack tokens

function askToken(talk: Talk, kind: TokenKind): Promise<Step<string>> {
  return question(talk, {
    id: kind === 'bot' ? 'bot-token' : 'app-token',
    text: SAY.token(kind),
    secret: true,
    check: (answer) => {
      if (tokenShape(answer) !== kind) return refuse(SAY.tokenShape(kind));
      const name = kind === 'bot' ? SLACK_BOT_TOKEN : SLACK_APP_TOKEN;
      return secretLine(name, answer) === undefined ? refuse(SAY.unstorable) : accept(answer);
    },
  });
}

/** @param stored The tokens `slack.env` holds in their shapes, if it does. */
async function slackTokens(talk: Talk, stored: Tokens | undefined): Promise<Step<Tokens>> {
  if (stored !== undefined) {
    const keep = await yesNo(talk, 'keep-tokens', SAY.keepTokens, true);
    if (!keep.ok) return keep;
    if (keep.value) return got(stored);
  }
  const bot = await askToken(talk, 'bot');
  if (!bot.ok) return bot;
  const app = await askToken(talk, 'app');
  if (!app.ok) return app;
  return got({ bot: bot.value, app: app.value });
}

// ----------------------------------------------------------------------------- step 3: Slack confirms

/** What Slack said about a token, as far as `init` relies on it. */
type SlackSaid<T> =
  | { is: 'ok'; value: T }
  | { is: 'refused'; code: string | undefined }
  | { is: 'unreachable' };

/**
 * The error codes of Slack a line may show: the ones the bridge knows by name. What stands in
 * the place of a code is only shown when it is one of these words, so that nothing an answer
 * happens to carry there can reach the terminal.
 */
const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set(Object.values(SLACK_ERROR_CODES).flat());

function refusal(answer: SlackRefusal): SlackSaid<never> {
  if (answer.problem !== 'refused') return { is: 'unreachable' };
  const code: unknown = answer.code;
  return { is: 'refused', code: typeof code === 'string' && KNOWN_ERROR_CODES.has(code) ? code : undefined };
}

/**
 * Asks Slack about the bot token. An answer that confirms the token and names no workspace the
 * configuration would take is not Slack as the bridge knows it, and neither is a call that
 * fails: both are read as "no answer", which the person may ask for again.
 */
async function askAboutBot(
  talk: Talk,
  token: string,
): Promise<SlackSaid<{ teamId: string; scopes: string[] }>> {
  let answer: BotTokenAnswer;
  try {
    answer = await talk.deps.slack.askBotToken(token);
  } catch {
    return { is: 'unreachable' };
  }
  if (typeof answer !== 'object' || answer === null) return { is: 'unreachable' };
  if (answer.ok !== true) return refusal(answer);
  const teamId: unknown = answer.teamId;
  if (typeof teamId !== 'string' || refuses(talk.home, 'teamId', teamId)) return { is: 'unreachable' };
  const scopes: unknown = answer.scopes;
  const carried = Array.isArray(scopes)
    ? scopes.filter((scope: unknown): scope is string => typeof scope === 'string')
    : [];
  return { is: 'ok', value: { teamId, scopes: carried } };
}

async function askAboutApp(talk: Talk, token: string): Promise<SlackSaid<true>> {
  let answer: AppTokenAnswer;
  try {
    answer = await talk.deps.slack.askAppToken(token);
  } catch {
    return { is: 'unreachable' };
  }
  if (typeof answer !== 'object' || answer === null) return { is: 'unreachable' };
  return answer.ok === true ? { is: 'ok', value: true } : refusal(answer);
}

/**
 * Has Slack confirm one token. A token Slack refuses is asked for again; while Slack gives no
 * answer the person decides whether to try again. Both are questions, so both are bounded: the
 * token question counts with the times it was asked in step 2, and "try again?" is one question
 * whichever token it is about. A person who gives up has not ended the input: `init` has failed.
 */
async function confirmed<T>(
  talk: Talk,
  kind: TokenKind,
  token: string,
  ask: (token: string) => Promise<SlackSaid<T>>,
): Promise<Step<{ token: string; said: T }>> {
  let current = token;
  for (;;) {
    const said = await ask(current);
    if (said.is === 'ok') return got({ token: current, said: said.value });
    if (said.is === 'refused') {
      say(talk, SAY.refused(kind, said.code));
      const next = await askToken(talk, kind);
      if (!next.ok) return next;
      current = next.value;
    } else {
      say(talk, SAY.unreachable);
      const again = await yesNo(talk, 'retry', SAY.retry, true);
      if (!again.ok) return again;
      if (!again.value) {
        say(talk, SAY.gaveUp);
        return stop('failed');
      }
    }
  }
}

async function slackConfirms(talk: Talk, tokens: Tokens): Promise<Step<{ tokens: Tokens; teamId: string }>> {
  say(talk, SAY.askingSlack);
  const bot = await confirmed(talk, 'bot', tokens.bot, (token) => askAboutBot(talk, token));
  if (!bot.ok) return bot;
  const carried = bot.value.said.scopes;
  const missing = requiredBotScopes(talk.deps.manifest).filter((scope) => !carried.includes(scope));
  if (missing.length > 0) {
    say(talk, SAY.missingScopes(missing));
    return stop('failed');
  }
  const app = await confirmed(talk, 'app', tokens.app, (token) => askAboutApp(talk, token));
  if (!app.ok) return app;
  say(talk, SAY.confirmed);
  return got({ tokens: { bot: bot.value.token, app: app.value.token }, teamId: bot.value.said.teamId });
}

// ----------------------------------------------------------------------------- step 4: the owner

/** A pairing code: exactly `PAIRING_CODE_DIGITS` decimal digits. */
const PAIRING_CODE = new RegExp(`^[0-9]{${PAIRING_CODE_DIGITS}}$`);

/**
 * How long `pair` gets to settle once its signal has fired: the time it takes to close its
 * connection, and to finish with a message that paired at that very moment.
 */
const PAIRING_CLOSE_MS = 20_000;

/** What the wait for `pair` comes to when `pair` itself has come to nothing by the end of it. */
const NOT_SETTLED = Symbol('the pairing did not settle');

async function owner(talk: Talk, tokens: Tokens, teamId: string): Promise<Step<string>> {
  const code: unknown = talk.deps.pairingCode();
  // Whoever sends the code becomes the owner, so a code that is no code must never be waited for.
  if (typeof code !== 'string' || !PAIRING_CODE.test(code)) {
    say(talk, SAY.noCode);
    return stop('failed');
  }
  say(talk, SAY.pairing);
  say(talk, SAY.sendCode(code));
  say(talk, SAY.waiting);
  const waiting = new AbortController();
  let timedOut = false;
  const expire = (): void => {
    timedOut = true;
    waiting.abort();
  };
  // No answer in time ends `init`, whatever `pair` does: one that has not settled for its signal
  // after the time it gets to close its connection is not waited for any longer.
  let abandon: () => void = () => {};
  const abandoned = new Promise<typeof NOT_SETTLED>((resolve) => {
    abandon = () => {
      expire();
      resolve(NOT_SETTLED);
    };
  });
  const cancels: (() => void)[] = [];
  let paired: unknown;
  try {
    cancels.push(talk.deps.after(PAIRING_TIMEOUT_MS, expire));
    cancels.push(talk.deps.after(PAIRING_TIMEOUT_MS + PAIRING_CLOSE_MS, abandon));
    try {
      // When the time runs out, `pair` rejects for its signal and has closed its connection by
      // then: the wait ends with it, and nothing is left open behind `init`.
      paired = await Promise.race([
        talk.deps.pair({ botToken: tokens.bot, appToken: tokens.app }, { code, teamId }, waiting.signal),
        abandoned,
      ]);
    } catch (error) {
      const guessing = error instanceof PairingError && error.reason === 'wrong_tries';
      say(talk, timedOut ? SAY.noMessage : guessing ? SAY.wrongCodes : SAY.notPaired);
      return stop('failed');
    }
  } finally {
    for (const cancel of cancels) cancel();
  }
  if (paired === NOT_SETTLED) {
    say(talk, SAY.noMessage);
    return stop('failed');
  }
  const userId: unknown =
    typeof paired === 'object' && paired !== null ? (paired as { userId?: unknown }).userId : undefined;
  if (typeof userId !== 'string' || refuses(talk.home, 'ownerUserId', userId)) {
    say(talk, SAY.ownerUnreadable);
    return stop('failed');
  }
  say(talk, SAY.paired);
  return got(userId);
}

// ----------------------------------------------------------------------------- step 5: machine name

/** The first label of the host name in small letters, cut to size; undefined when that is no name. */
function suggestedName(talk: Talk): string | undefined {
  const hostname: unknown = talk.deps.hostname;
  if (typeof hostname !== 'string') return undefined;
  const label = (hostname.split('.')[0] ?? '').toLowerCase().slice(0, MACHINE_NAME_LENGTH);
  // Offered only when the cut left whole characters and the question itself would take the name.
  const usable = label.isWellFormed() && !isSecret(talk, label) && !refuses(talk.home, 'machine', label);
  return usable ? label : undefined;
}

function machineName(talk: Talk): Promise<Step<string>> {
  const suggested = suggestedName(talk);
  return question(talk, {
    id: 'machine',
    text: SAY.machine,
    ...(suggested === undefined ? {} : { default: suggested }),
    check: (answer) => {
      if (isSecret(talk, answer)) return refuse(SAY.secretHere);
      return refuses(talk.home, 'machine', answer) ? refuse(SAY.machineRule) : accept(answer);
    },
  });
}

// ----------------------------------------------------------------------------- step 6: Bedrock

/**
 * A control character. None is part of a key: in what was typed it is a key pressed by the way
 * (an arrow key, Ctrl-U), unseen because nothing typed for a key is shown, and in a file it
 * stands by mistake. Nothing else judges a key before it is stored, and a key with such a
 * character works in no agent. With a NUL it cannot even be handed to one: no environment
 * variable holds a NUL.
 */
const CONTROL_CHARACTER = /\p{Cc}/u;

/**
 * Whether a text can be the Bedrock key of `agent.env`: not blank, without a control character,
 * a value the file can hold, and no Slack token. What that file holds is handed to every agent
 * process, so a Slack token pasted into the wrong question must not end up there.
 */
function isKey(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim() === '' || tokenShape(value) !== 'other') return false;
  return !CONTROL_CHARACTER.test(value) && secretLine(BEDROCK_KEY, value) !== undefined;
}

/**
 * What the person's own Claude Code setup gives, as far as it can be used: a key that can be
 * one (`isKey`), a region and a model the configuration takes. Everything else is missing.
 */
function importedValues(talk: Talk): { key?: string; region?: string; model?: string } {
  let found: unknown;
  try {
    found = talk.deps.importClaude?.();
  } catch {
    found = undefined;
  }
  const { key, region, model } = (typeof found === 'object' && found !== null ? found : {}) as Record<
    string,
    unknown
  >;
  const usable = (field: 'region' | 'model', value: unknown): value is string =>
    typeof value === 'string' && !isSecret(talk, value) && !refuses(talk.home, field, value);
  const values: { key?: string; region?: string; model?: string } = {};
  if (isKey(key)) {
    values.key = key;
    // Known before the other two are looked at, so that neither of them can be the key again.
    talk.keys.add(key);
  }
  if (usable('region', region)) values.region = region;
  if (usable('model', model)) values.model = model;
  return values;
}

/** The key to write (undefined when the credential of `agent.env` stays), the region and the model. */
type Bedrock = { key: string | undefined; region: string; model: string };

/**
 * Step 6. The header offers the import "otherwise", which is read as: when `agent.env` holds no
 * credential. A person who declines to keep the credential that is there is asked for the key.
 */
async function bedrock(talk: Talk): Promise<Step<Bedrock>> {
  let kept = false;
  let found: { key?: string; region?: string; model?: string } = {};
  const stored = storedCredential(talk.files.agent);
  if (stored !== undefined) {
    const keep = await yesNo(talk, 'keep-credential', SAY.keepCredential, true);
    if (!keep.ok) return keep;
    kept = keep.value;
    if (kept) for (const value of stored) talk.keys.add(value);
  } else if (talk.deps.importClaude !== undefined) {
    const take = await yesNo(talk, 'import', SAY.importClaude, false);
    if (!take.ok) return take;
    if (take.value) {
      found = importedValues(talk);
      const names = [
        ...(found.key === undefined ? [] : ['키']),
        ...(found.region === undefined ? [] : ['리전']),
        ...(found.model === undefined ? [] : ['모델']),
      ];
      say(talk, SAY.imported(names));
    }
  }

  let key = found.key;
  if (!kept && key === undefined) {
    const asked = await question(talk, {
      id: 'key',
      text: SAY.key,
      secret: true,
      check: (answer) => {
        if (answer === '') return refuse(SAY.empty);
        if (tokenShape(answer) !== 'other') return refuse(SAY.notAKey);
        if (CONTROL_CHARACTER.test(answer)) return refuse(SAY.controlInKey);
        return isKey(answer) ? accept(answer) : refuse(SAY.unstorable);
      },
    });
    if (!asked.ok) return asked;
    key = asked.value;
  }
  if (key !== undefined) talk.keys.add(key);

  let region = found.region;
  if (region === undefined) {
    const asked = await question(talk, {
      id: 'region',
      text: SAY.region,
      default: REGION_DEFAULT,
      check: (answer) => {
        if (isSecret(talk, answer)) return refuse(SAY.secretHere);
        return refuses(talk.home, 'region', answer) ? refuse(SAY.regionRule) : accept(answer);
      },
    });
    if (!asked.ok) return asked;
    region = asked.value;
  }

  let model = found.model;
  if (model === undefined) {
    const asked = await question(talk, {
      id: 'model',
      text: SAY.model,
      check: (answer) => {
        if (isSecret(talk, answer)) return refuse(SAY.secretHere);
        return refuses(talk.home, 'model', answer) ? refuse(SAY.modelRule) : accept(answer);
      },
    });
    if (!asked.ok) return asked;
    model = asked.value;
  }

  return got({ key, region, model });
}

// ----------------------------------------------------------------------------- step 7: project

const SILENT: Logger = { info: () => {}, warn: () => {}, error: () => {} };

/** The code of a failed system call, such as `EACCES`; undefined for any other failure. */
function systemCode(error: unknown): string | undefined {
  const code: unknown = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : '';
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,39}$/.test(code) ? code : undefined;
}

/**
 * Opens the first project the way the daemon will: `createProjects(...).open` is the bridge's
 * own rule of what a working directory is, and the only one used here. `open` judges a
 * directory and starts no agent, so the environment and the secrets of agents stay empty.
 *
 * @param isDirectory Replaces the look at the file system, to judge a place before it exists.
 * @throws LaunchError with a sentence fit for the person when the bridge refuses the directory.
 */
function openProject(
  config: Config,
  home: string,
  io: PathIo,
  isDirectory?: (path: string) => boolean,
): { cwd: string } {
  return createProjects({
    config,
    env: { home },
    io,
    base: { path: '', home, tmpdir: '' },
    agentSecrets: {},
    logger: SILENT,
    ...(isDirectory === undefined ? {} : { isDirectory }),
  }).open(PROJECT_ALIAS);
}

/**
 * Step 7. An answer passes three checks, in this order, and nothing is created before the first
 * two have passed: the rules of the configuration for a project path; the bridge's rule for a
 * working directory, asked of the place as if the directory stood there already; and, once the
 * directory exists, that same rule again on what is really there.
 *
 * @returns The path as the person wrote it, which is how `config.json` holds it.
 */
async function projectDirectory(talk: Talk, values: Omit<ConfigValues, 'path'>): Promise<Step<string>> {
  const { home } = talk;
  const io = createPathIo({ home });
  let created = false;
  const asked = await question(talk, {
    id: 'project',
    text: SAY.project,
    default: PROJECT_DEFAULT,
    check: (answer) => {
      if (isSecret(talk, answer)) return refuse(SAY.secretHere);
      let config: Config;
      try {
        config = parseConfig(configJson({ ...values, path: answer }), { home });
      } catch (error) {
        const aboutPath =
          error instanceof ConfigError && error.issues.every((issue) => issue.key === CONFIG_KEY.path);
        if (!aboutPath) throw error;
        return refuse(SAY.pathRule);
      }
      let made = false;
      try {
        // Without this first look a directory would be created where the bridge refuses to work:
        // behind a link that leads into a protected path, for one.
        const { cwd } = openProject(config, home, io, () => true);
        if (mkdirSync(cwd, { recursive: true, mode: 0o700 }) !== undefined) {
          chmodSync(cwd, 0o700);
          made = true;
        }
      } catch (error) {
        if (error instanceof LaunchError) return refuse(error.message);
        // Something that is no directory stands there: the bridge says so below, in its own words.
        if (systemCode(error) !== 'EEXIST') return refuse(SAY.notCreated(systemCode(error)));
      }
      try {
        openProject(config, home, io);
      } catch (error) {
        if (error instanceof LaunchError) return refuse(error.message);
        throw error;
      }
      created = made;
      return accept(answer);
    },
  });
  if (asked.ok && created) say(talk, SAY.created);
  return asked;
}

// ----------------------------------------------------------------------------- step 8: write

/** Whether anything stands at `path`, a link that leads nowhere included. */
function exists(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch (error) {
    // A file where a directory of the path should be: nothing can stand below it.
    if (systemCode(error) === 'ENOTDIR') return false;
    throw error;
  }
}

function removeQuietly(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // Best effort: the failure that matters is already being reported.
  }
}

/** One file of the setup on its way to its place: complete under a temporary name beside it. */
type Staged = { file: string; temporary: string };

/**
 * Writes `text` under a temporary name in the directory of `file`, readable by the owner only
 * from the moment it exists, and returns once the content has reached the disk.
 */
function stage(file: string, text: string): Staged {
  const temporary = `${file}.tmp`;
  // A run that died may have left its temporary file behind.
  rmSync(temporary, { force: true });
  // Created exclusively: never written through a link or into a file somebody else made.
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    fchmodSync(fd, 0o600);
    writeFileSync(fd, text);
    fsyncSync(fd);
  } catch (error) {
    removeQuietly(temporary);
    throw error;
  } finally {
    closeSync(fd);
  }
  return { file, temporary };
}

/** Flushes a directory so that completed renames survive a power loss. Never throws. */
function flushDirectory(directory: string): void {
  try {
    const fd = openSync(directory, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Some file systems cannot flush a directory. The files are in place either way.
  }
}

/** Everything the conversation decided. */
type Answers = {
  /** The tokens `slack.env` is to hold; undefined when the file holds them already and stays. */
  tokens: Tokens | undefined;
  /** The key `agent.env` is to hold; undefined when the credential of the file is kept and it stays. */
  key: string | undefined;
  values: ConfigValues;
};

/**
 * The text of a secrets file.
 * @throws TypeError for a value no line can hold. Every question refuses such a value, so this
 *   is never reached; it is here so that such a value could never be written down wrongly.
 */
function secretsText(entries: readonly (readonly [string, string])[]): string {
  const lines = entries.map(([name, value]) => {
    const line = secretLine(name, value);
    if (line === undefined) throw new TypeError(`${name} holds a value no secrets file can hold`);
    return line;
  });
  return `${lines.join('\n')}\n`;
}

function fileName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/**
 * Steps 8 and 9. The configuration is checked as text, parsed back the way the daemon reads the
 * file. Then every file is written whole under a temporary name, and only when all of them are
 * complete are they renamed into place: the secrets files first, `config.json` last.
 *
 * A file whose values the person kept is not written: it stays exactly as it is. `files` of the
 * result names the files that were written, in the order they took their places.
 *
 * With `force`, the old `config.json` becomes `config.json.bak` before the first new file takes
 * its place and not after the last, so that at no moment an old configuration stands beside new
 * secrets: while the new setup is half in place there is no `config.json` to take it for whole.
 */
function write(talk: Talk, answers: Answers): InitResult {
  const { files } = talk;
  // A name that was typed before the key was known can still turn out to be that key.
  if (Object.values(answers.values).some((value) => isSecret(talk, value))) {
    say(talk, SAY.secretInConfig);
    say(talk, SAY.nothingWritten);
    return { outcome: 'failed' };
  }
  const configText = `${JSON.stringify(configJson(answers.values), null, 2)}\n`;
  try {
    parseConfig(JSON.parse(configText), { home: talk.home });
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    say(talk, SAY.invalid(error.issues.map((issue) => issue.key)));
    say(talk, SAY.nothingWritten);
    return { outcome: 'failed' };
  }

  // The files to write, in the order they take their places.
  const contents: { file: string; text: string }[] = [];
  if (answers.tokens !== undefined) {
    const { bot, app } = answers.tokens;
    const text = secretsText([
      [SLACK_BOT_TOKEN, bot],
      [SLACK_APP_TOKEN, app],
    ]);
    contents.push({ file: files.slack, text });
  }
  if (answers.key !== undefined) {
    contents.push({ file: files.agent, text: secretsText([[BEDROCK_KEY, answers.key]]) });
  }
  contents.push({ file: files.config, text: configText });

  // The answer of step 1 may be minutes old: a configuration that appeared since is not replaced
  // unasked either.
  const replaces = exists(files.config);
  if (replaces && !talk.deps.force) {
    say(talk, SAY.alreadyConfigured);
    say(talk, SAY.useForce);
    return { outcome: 'already_configured' };
  }

  const staged: Staged[] = [];
  let placed = 0;
  let backedUp = false;
  try {
    mkdirSync(files.dir, { recursive: true, mode: 0o700 });
    chmodSync(files.dir, 0o700);
    for (const { file, text } of contents) staged.push(stage(file, text));
    if (replaces) {
      renameSync(files.config, files.backup);
      backedUp = true;
    }
    for (const { file, temporary } of staged) {
      renameSync(temporary, file);
      placed += 1;
    }
  } catch (error) {
    for (const { temporary } of staged.slice(placed)) removeQuietly(temporary);
    let untouched = placed === 0;
    if (untouched && backedUp) {
      // Nothing new is in place yet: the old configuration goes back where it was.
      try {
        renameSync(files.backup, files.config);
      } catch {
        // It stays under its other name: a setup without `config.json` is taken for unfinished.
        untouched = false;
      }
    }
    say(talk, SAY.notWritten(systemCode(error)));
    say(talk, untouched ? SAY.nothingWritten : SAY.halfWritten);
    if (!untouched) say(talk, SAY.runAgain);
    return { outcome: 'failed' };
  }
  flushDirectory(files.dir);

  const written = staged.map(({ file }) => file);
  say(talk, SAY.written(written.map(fileName)));
  if (backedUp) say(talk, SAY.backedUp);
  say(talk, SAY.nextDoctor);
  say(talk, SAY.nextDeploy);
  return { outcome: 'configured', files: written };
}

// ----------------------------------------------------------------------------- the conversation

/** Steps 2 to 7: everything that is asked. Nothing is written here but the project directory. */
async function ask(talk: Talk): Promise<Step<Answers>> {
  const stored = storedTokens(talk.files.slack);
  const first = await slackTokens(talk, stored);
  if (!first.ok) return first;
  const slack = await slackConfirms(talk, first.value);
  if (!slack.ok) return slack;
  const { tokens, teamId } = slack.value;
  const ownerUserId = await owner(talk, tokens, teamId);
  if (!ownerUserId.ok) return ownerUserId;
  const machine = await machineName(talk);
  if (!machine.ok) return machine;
  const agent = await bedrock(talk);
  if (!agent.ok) return agent;
  const { key, region, model } = agent.value;
  const values = { machine: machine.value, teamId, ownerUserId: ownerUserId.value, model, region };
  const path = await projectDirectory(talk, values);
  if (!path.ok) return path;
  const unchanged = stored !== undefined && stored.bot === tokens.bot && stored.app === tokens.app;
  return got({ tokens: unchanged ? undefined : tokens, key, values: { ...values, path: path.value } });
}

async function converse(deps: InitDeps): Promise<InitResult> {
  const paths = bridgePaths(deps.home);
  const talk: Talk = {
    deps,
    home: deps.home,
    files: {
      dir: paths.configDir,
      slack: join(paths.configDir, 'slack.env'),
      agent: join(paths.configDir, 'agent.env'),
      config: join(paths.configDir, 'config.json'),
      backup: join(paths.configDir, 'config.json.bak'),
    },
    asked: new Map(),
    keys: new Set(),
  };
  if (exists(talk.files.config) && !deps.force) {
    say(talk, SAY.alreadyConfigured);
    say(talk, SAY.useForce);
    return { outcome: 'already_configured' };
  }
  const answers = await ask(talk);
  if (!answers.ok) {
    say(talk, SAY.nothingWritten);
    return { outcome: answers.outcome };
  }
  return write(talk, answers.value);
}

/** Run the conversation. See the header. */
export async function runInit(deps: InitDeps): Promise<InitResult> {
  try {
    return await converse(deps);
  } catch {
    // Whatever failed is not shown: an error of unknown origin may quote what it was given.
    try {
      deps.prompter.say(SAY.unexpected);
    } catch {
      // Nothing can be shown either; the outcome still says it.
    }
    return { outcome: 'failed' };
  }
}

export type PairingOptions = {
  botToken: string;
  appToken: string;
  code: string;
  /** The workspace the bot token belongs to. */
  teamId: string;
  signal: AbortSignal;
  /** Base URL of the Web API; tests point it at a local stand-in. */
  slackApiUrl?: string;
};

/** The reaction that marks the message a pairing took. */
export const PAIRING_REACTION = 'white_check_mark';

/** How long one request to Slack may take while pairing. */
const PAIRING_REQUEST_TIMEOUT_MS = 10_000;

/** Why a pairing ended without an owner. */
export type PairingFailure =
  /** The signal fired. */
  | 'aborted'
  /** `PAIRING_WRONG_LIMIT` direct messages held another text than the code. */
  | 'wrong_tries'
  /** Slack refused the tokens, named another workspace, or the connection could not be opened. */
  | 'connection';

const PAIRING_FAILURES: Readonly<Record<PairingFailure, string>> = {
  aborted: 'the pairing was given up before the code arrived',
  wrong_tries: 'the pairing ended after too many direct messages with another text than the code',
  connection: 'the pairing could not connect to Slack',
};

/**
 * What `pairWithOwner` rejects with. Its message is one of three fixed sentences: it holds no
 * token, and nothing Slack or a client said is attached to it.
 */
export class PairingError extends Error {
  readonly reason: PairingFailure;

  constructor(reason: PairingFailure) {
    super(PAIRING_FAILURES[reason]);
    this.name = 'PairingError';
    this.reason = reason;
  }
}

/** What a pairing makes of one event. */
export type PairingVerdict =
  /** The message of the owner: it holds the code. */
  | { is: 'owner'; userId: string; message: MessageRef }
  /** A direct message of a person that holds another text: a wrong try. */
  | { is: 'wrong' }
  /** Not a message a pairing listens to. It neither pairs nor counts. */
  | { is: 'ignored' };

/**
 * Judges one normalised event for a pairing, by the rules of the header in their order.
 *
 * Only a message that could make its sender the owner is listened to: a direct message to the
 * bot (`surface` `dm`), written by a person (no `botId`, no `subtype`, a user who is not the bot
 * itself), in the workspace of the bot token. Such a message pairs when its text, without
 * surrounding whitespace, is exactly the code, and is a wrong try otherwise.
 *
 * Every other event is ignored, wherever it was written: a message in a channel, one of a bot
 * or an app, an edit, a deletion, a file, one of another workspace, a click. None of them can
 * ever pair, so none of them is a guess, and counting them would let the echo of an edit end a
 * pairing. A place of the event that could not be read arrives as a mark in `botId` or
 * `subtype`, or as an empty `teamId`: such a message is ignored like the others.
 */
export function judgePairingMessage(
  inbound: Inbound,
  expected: { code: string; teamId: string; botUserId: string },
): PairingVerdict {
  const ignored: PairingVerdict = { is: 'ignored' };
  if (inbound.kind !== 'message' || inbound.surface !== 'dm') return ignored;
  if (inbound.botId !== undefined || inbound.subtype !== undefined) return ignored;
  if (inbound.userId === undefined || inbound.userId === '') return ignored;
  if (inbound.userId === expected.botUserId) return ignored;
  if (expected.teamId === '' || inbound.teamId !== expected.teamId) return ignored;
  if (expected.code === '' || inbound.text.trim() !== expected.code) return { is: 'wrong' };
  return { is: 'owner', userId: inbound.userId, message: inbound.ref };
}

/** How a pairing ends. */
type PairingEnd = { owner: string; message: MessageRef } | { failure: PairingFailure };

/**
 * Wait for the owner's pairing message. See "Pairing" in the header.
 *
 * - Which message pairs, which counts as a wrong try and which is ignored: `judgePairingMessage`.
 *   Wrong tries are counted by message (`ref`): one that Slack delivers a second time is one try.
 * - It rejects with a `PairingError` that names the reason, never with what Slack or a client
 *   said. Two things are refused before anything is sent: a code that is not
 *   `PAIRING_CODE_DIGITS` decimal digits (a `TypeError`), and what `createSlackAdapter` refuses
 *   (an empty token, an address that would carry the tokens unencrypted), with its own error.
 * - Slack naming another workspace for the bot token than `teamId` ends it as `connection`.
 * - While Slack cannot be reached the adapter keeps trying; the signal is what ends that.
 * - Every message is acknowledged, the pairing message included, before the connection closes:
 *   one that was left unacknowledged would be delivered again, to the daemon, as a task.
 * - The reaction is a courtesy to the person: when it cannot be added, the pairing still holds.
 */
export async function pairWithOwner(options: PairingOptions): Promise<{ userId: string }> {
  const { code, teamId, signal } = options;
  if (typeof code !== 'string' || !PAIRING_CODE.test(code)) {
    throw new TypeError(`a pairing code is ${PAIRING_CODE_DIGITS} decimal digits`);
  }
  if (signal.aborted) throw new PairingError('aborted');

  // The first call decides. Later ones change nothing: what arrives after the message that
  // paired, or after the pairing was given up, makes nobody the owner.
  let decide: (end: PairingEnd) => void = () => {};
  const decided = new Promise<PairingEnd>((resolve) => {
    decide = resolve;
  });
  let announce: (who: SlackIdentity | undefined) => void = () => {};
  const identified = new Promise<SlackIdentity | undefined>((resolve) => {
    announce = resolve;
  });
  // The messages that were wrong tries, each named by its place. Slack delivers a message again
  // when its acknowledgement was late or lost, and the same message is the same try.
  const wrongTries = new Set<string>();

  const adapter = createSlackAdapter({
    botToken: options.botToken,
    appToken: options.appToken,
    ...(options.slackApiUrl === undefined ? {} : { slackApiUrl: options.slackApiUrl }),
    requestTimeoutMs: PAIRING_REQUEST_TIMEOUT_MS,
    logger: SILENT,
    onInbound: async (inbound) => {
      // A message can arrive before `start()` has said who the bot is.
      const who = await identified;
      if (who === undefined) return;
      const verdict = judgePairingMessage(inbound, { code, teamId, botUserId: who.botUserId });
      if (verdict.is === 'owner') {
        decide({ owner: verdict.userId, message: verdict.message });
      } else if (verdict.is === 'wrong' && inbound.kind === 'message') {
        wrongTries.add(`${inbound.ref.channel} ${inbound.ref.ts}`);
        if (wrongTries.size >= PAIRING_WRONG_LIMIT) decide({ failure: 'wrong_tries' });
      }
    },
  });

  const abort = (): void => decide({ failure: 'aborted' });
  signal.addEventListener('abort', abort, { once: true });
  try {
    adapter.start().then(
      (who) => {
        if (who.teamId !== teamId) decide({ failure: 'connection' });
        announce(who);
      },
      () => {
        decide({ failure: 'connection' });
        announce(undefined);
      },
    );
    const end = await decided;
    // Bolt acknowledges a message right after `onInbound` returned. One turn of the event loop
    // lets the acknowledgement of the last message leave before the connection is closed.
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    if ('failure' in end) throw new PairingError(end.failure);
    await adapter.chat.react(end.message, PAIRING_REACTION).catch(() => {});
    return { userId: end.owner };
  } finally {
    signal.removeEventListener('abort', abort);
    await adapter.stop().catch(() => {});
  }
}

/**
 * The Bedrock values of a Claude Code settings file (`env.AWS_BEARER_TOKEN_BEDROCK`,
 * `env.AWS_REGION`, `env.ANTHROPIC_MODEL` of `<home>/.claude/settings.json`), each only when it is
 * non-empty text of one line. A file that is missing, unreadable or of another shape gives an
 * empty object, and so does a home directory that is no absolute path: nothing is read relative
 * to the directory the program happens to run in. Never throws, and reads nothing else.
 */
export function importClaudeSettings(home: string): { key?: string; region?: string; model?: string } {
  const values: { key?: string; region?: string; model?: string } = {};
  try {
    if (typeof home !== 'string' || !home.startsWith('/')) return {};
    const text = readFileSync(join(home, '.claude', 'settings.json'), 'utf8');
    const settings: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
    const env: unknown = isRecord(settings) && Object.hasOwn(settings, 'env') ? settings.env : undefined;
    if (!isRecord(env)) return {};
    const key = oneLine(env, BEDROCK_KEY);
    const region = oneLine(env, 'AWS_REGION');
    const model = oneLine(env, 'ANTHROPIC_MODEL');
    if (key !== undefined) values.key = key;
    if (region !== undefined) values.region = region;
    if (model !== undefined) values.model = model;
    return values;
  } catch {
    // Missing, unreadable, or not JSON: the person's setup gives nothing.
    return {};
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** What `env` holds under `name`, when that is text of one line with something in it. */
function oneLine(env: Record<string, unknown>, name: string): string | undefined {
  const value: unknown = Object.hasOwn(env, name) ? env[name] : undefined;
  if (typeof value !== 'string' || value.trim() === '' || LINE_BREAK.test(value)) return undefined;
  return value;
}
