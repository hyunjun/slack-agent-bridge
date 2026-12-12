import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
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
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, describe, it } from 'node:test';

import { createProjects } from '../../src/adapters/launch.ts';
import { createPathIo } from '../../src/adapters/path-io.ts';
import type { AppTokenAnswer, BotTokenAnswer } from '../../src/adapters/slack-check.ts';
import { UNREADABLE } from '../../src/adapters/slack-text.ts';
import type { TerminalInput, TerminalPrompter } from '../../src/adapters/terminal.ts';
import { createTerminalPrompter } from '../../src/adapters/terminal.ts';
import { loadSecrets, readConfigFile } from '../../src/config.ts';
import type { Inbound, InboundMessage } from '../../src/core/types.ts';
import type { InitDeps, InitResult, PairingFailure, Prompter } from '../../src/init.ts';
import {
  ASK_LIMIT,
  importClaudeSettings,
  judgePairingMessage,
  PAIRING_CODE_DIGITS,
  PAIRING_TIMEOUT_MS,
  PAIRING_WRONG_LIMIT,
  PairingError,
  runInit,
  secretLine,
} from '../../src/init.ts';
import type { ProjectResult } from '../../src/project.ts';
import {
  addProject,
  listProjects,
  moveProject,
  removeProject,
  renameProject,
  setDefaultProject,
} from '../../src/project.ts';

/** Hard limit of one test: a conversation that waits for ever fails instead of hanging. */
const LIMIT = { timeout: 20_000 };

// The secrets of these tests. Assembled at run time, so that no token-shaped literal stands in
// this file, and made of letters no line of `init` holds six of in a row.
const BOT = ['xoxb', 'kqzjxvbwpm', 'tfghycdnrs'].join('-');
const APP = ['xapp', 'wzqkjxhvgb', 'mlpnrtcsdf'].join('-');
const KEY = ['zxqvjkwb', 'hgfpdmqq', 'zzxxjjkk+/='].join('.');
const OTHER_BOT = ['xoxb', 'second', 'bot', 'token'].join('-');
const THIRD_BOT = ['xoxb', 'third', 'bot', 'token'].join('-');
const OTHER_APP = ['xapp', 'second', 'app', 'token'].join('-');

const TEAM = 'T0000000001';
const OWNER = 'U0000000001';
const BOT_USER = 'U0000000002';
const CODE = '12345678';
const MODEL = 'test-model-v1';
const SCOPES: readonly string[] = ['chat:write', 'im:history'];
const MANIFEST = { oauth_config: { scopes: { bot: [...SCOPES] } } };

const LINE_SEPARATOR = String.fromCharCode(0x2028);
const PARAGRAPH_SEPARATOR = String.fromCharCode(0x2029);
const ZERO_WIDTH_SPACE = String.fromCharCode(0x200b);
const ESCAPE = String.fromCharCode(27);
const NUL = String.fromCharCode(0);

/** One turn of the event loop: every promise that could settle by now has settled. */
function turn(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

// ----------------------------------------------------------------------------- the machine of a test

/**
 * Opens every directory below `dir` to its owner. A test may have locked one, and a run under an
 * unusual mask may have left one that cannot be listed: neither could be removed otherwise.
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

/** An empty home directory below the system's temporary directory, removed after the test. */
function newHome(): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-init-')));
  homes.push(home);
  return home;
}

type Files = {
  dir: string;
  slack: string;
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

type Asked = { question: string; secret: boolean; fallback: string | undefined };

type Timer = { ms: number; fire(): void; cancelled: boolean };

type PairCall = {
  tokens: { botToken: string; appToken: string };
  expected: { code: string; teamId: string };
  signal: AbortSignal;
  abortedAtCall: boolean;
  /** What the pairing calls to say that it listens. */
  listening: () => void;
};

type Options = {
  /** What the person types, question by question. When it runs out, the input has ended. */
  answers: readonly string[];
  home?: string;
  force?: boolean;
  hostname?: string;
  manifest?: unknown;
  /** What Slack says about the bot token, call by call; an `Error` makes the call reject. Then it confirms. */
  bot?: readonly (BotTokenAnswer | Error)[];
  /** The same for the app-level token. */
  app?: readonly (AppTokenAnswer | Error)[];
  pair?: InitDeps['pair'];
  pairingCode?: () => string;
  importClaude?: InitDeps['importClaude'];
};

type Machine = {
  home: string;
  files: Files;
  deps: InitDeps;
  /** Every line shown, in order: what was said, and every question with its default. */
  shown: string[];
  asked: Asked[];
  /** How many scripted answers were not asked for. */
  unasked(): number;
  botCalls: string[];
  appCalls: string[];
  pairCalls: PairCall[];
  timers: Timer[];
};

const confirmedBot: BotTokenAnswer = { ok: true, teamId: TEAM, botUserId: BOT_USER, scopes: [...SCOPES] };

/**
 * A machine with a scripted person at the terminal and stand-ins for Slack: by default Slack
 * confirms both tokens, the pairing listens at once, and the owner sends the code as soon as it
 * is shown.
 */
function machine(options: Options): Machine {
  const home = options.home ?? newHome();
  const queue = [...options.answers];
  const shown: string[] = [];
  const asked: Asked[] = [];
  const botCalls: string[] = [];
  const appCalls: string[] = [];
  const pairCalls: PairCall[] = [];
  const timers: Timer[] = [];
  const botAnswers = [...(options.bot ?? [])];
  const appAnswers = [...(options.app ?? [])];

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

  const deps: InitDeps = {
    home,
    prompter,
    hostname: options.hostname ?? 'Studio.local',
    manifest: options.manifest ?? MANIFEST,
    force: options.force === true,
    slack: {
      async askBotToken(token) {
        botCalls.push(token);
        // A scripted answer is used as it stands, also one that is no answer at all.
        if (botAnswers.length === 0) return confirmedBot;
        const answer = botAnswers.shift() as BotTokenAnswer | Error;
        if (answer instanceof Error) throw answer;
        return answer;
      },
      async askAppToken(token) {
        appCalls.push(token);
        if (appAnswers.length === 0) return { ok: true };
        const answer = appAnswers.shift() as AppTokenAnswer | Error;
        if (answer instanceof Error) throw answer;
        return answer;
      },
    },
    pairingCode: options.pairingCode ?? (() => CODE),
    pair: async (tokens, expected, signal, listening) => {
      pairCalls.push({ tokens, expected, signal, abortedAtCall: signal.aborted, listening });
      if (options.pair !== undefined) return options.pair(tokens, expected, signal, listening);
      listening();
      return { userId: OWNER };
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
    botCalls,
    appCalls,
    pairCalls,
    timers,
  };
}

/**
 * Resolves once the pairing of a machine was started. A conversation that never gets that far
 * fails its test: waited for without a limit, it would keep this file from ever ending.
 */
async function pairingStarted(m: Machine): Promise<void> {
  for (let turns = 0; m.pairCalls.length === 0; turns += 1) {
    assert.ok(turns < 1000, 'the pairing was never started');
    await turn();
  }
}

/**
 * What a person types on a fresh machine: tokens, machine name, key, region, model, the directory
 * of the project and its alias.
 */
const FRESH: readonly string[] = [BOT, APP, '', KEY, '', MODEL, '', ''];

/**
 * `config.json` exactly as `init` writes it. The project stands under `alias`: without one, under
 * the alias of the directory `init` offers.
 */
function configText(values: {
  machine?: string;
  teamId?: string;
  owner?: string;
  alias?: string;
  path?: string;
  model?: string;
  region?: string;
}): string {
  return `{
  "machine": {
    "name": "${values.machine ?? 'studio'}"
  },
  "slack": {
    "teamId": "${values.teamId ?? TEAM}",
    "ownerUserId": "${values.owner ?? OWNER}"
  },
  "defaults": {
    "agent": "claude",
    "project": "${values.alias ?? 'agent-scratch'}"
  },
  "projects": {
    "${values.alias ?? 'agent-scratch'}": {
      "path": "${values.path ?? '~/agent-scratch'}"
    }
  },
  "agents": {
    "claude": {
      "model": "${values.model ?? MODEL}",
      "region": "${values.region ?? 'us-east-1'}"
    }
  }
}
`;
}

/**
 * The configuration of a machine of Slack that was set up before, as `init` wrote it then: what
 * a run with `force` starts over. It holds the places a new one holds, with a name of its own.
 */
const OLD_CONFIG = configText({ machine: 'earlier' });

function modeOf(path: string): string {
  return (statSync(path).mode & 0o777).toString(8);
}

/** Everything below a directory: every entry with its kind, its mode and what it holds. */
function snapshot(root: string): Record<string, string> {
  const entries: Record<string, string> = {};
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      const mode = (stat.mode & 0o777).toString(8);
      const key = `${prefix}${name}`;
      if (stat.isSymbolicLink()) {
        entries[key] = `link to ${readlinkSync(path)}`;
      } else if (stat.isDirectory()) {
        entries[key] = `directory ${mode}`;
        walk(path, `${key}/`);
      } else if (stat.isFile()) {
        entries[key] = `file ${mode} ${JSON.stringify(readFileSync(path, 'utf8'))}`;
      } else {
        // A named pipe has no content to read: whoever opened it would wait for a writer.
        entries[key] = `no regular file ${mode}`;
      }
    }
  };
  walk(root, '');
  return entries;
}

/**
 * What `snapshot` gives of a home once `init` has made sure of its configuration directory: what
 * was there before, and that directory, closed to everybody but the owner.
 */
function withConfigDir(before: Record<string, string>): Record<string, string> {
  return {
    ...before,
    '.config': before['.config'] ?? 'directory 700',
    '.config/slack-agent-bridge': 'directory 700',
  };
}

/** The questions that were asked, each named by the word that tells it from the others. */
function questions(asked: readonly Asked[]): string[] {
  const names: readonly (readonly [string, RegExp])[] = [
    ['keep-tokens', /slack\.env/],
    ['bot-token', /xoxb-/],
    ['app-token', /xapp-/],
    ['retry', /다시 시도/],
    ['machine', /머신의 이름/],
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

// ----------------------------------------------------------------------------- a fresh machine

describe('runInit: a fresh machine', () => {
  it('writes the three files of a setup and names them in the order it wrote them', LIMIT, async () => {
    const m = machine({ answers: FRESH });

    const result = await runInit(m.deps);

    assert.deepEqual(result, {
      outcome: 'configured',
      files: [m.files.slack, m.files.agent, m.files.config],
    });
    assert.equal(readFileSync(m.files.slack, 'utf8'), `SLACK_BOT_TOKEN=${BOT}\nSLACK_APP_TOKEN=${APP}\n`);
    assert.equal(readFileSync(m.files.agent, 'utf8'), `AWS_BEARER_TOKEN_BEDROCK=${KEY}\n`);
    assert.equal(readFileSync(m.files.config, 'utf8'), configText({}));
    assert.deepEqual(readdirSync(m.files.dir).sort(), ['agent.env', 'config.json', 'slack.env']);
    assert.equal(m.unasked(), 0);
  });

  it(
    'makes every file readable by its owner alone, in a directory only the owner can enter',
    LIMIT,
    async () => {
      // The modes must not depend on what the shell of the person happens to mask: neither on a
      // mask that leaves others in, nor on one that would keep the owner from reading.
      for (const mask of [0o022, 0o000, 0o077, 0o400]) {
        const m = machine({ answers: FRESH });
        const before = process.umask(mask);
        try {
          await runInit(m.deps);
        } finally {
          process.umask(before);
        }

        const label = `umask ${mask.toString(8)}`;
        assert.equal(modeOf(m.files.dir), '700', label);
        assert.equal(modeOf(m.files.slack), '600', label);
        assert.equal(modeOf(m.files.agent), '600', label);
        assert.equal(modeOf(m.files.config), '600', label);
        assert.equal(modeOf(m.files.project), '700', label);
      }
    },
  );

  it('writes what the daemon reads back: the configuration and both secrets files', LIMIT, async () => {
    const m = machine({ answers: FRESH });

    await runInit(m.deps);

    const config = readConfigFile(m.files.config, { home: m.home });
    assert.deepEqual(config.machine, { name: 'studio' });
    assert.deepEqual(config.slack, { teamId: TEAM, ownerUserId: OWNER, logChannelId: null });
    assert.deepEqual(config.defaults, { agent: 'claude', project: 'agent-scratch' });
    assert.deepEqual(config.projects, { 'agent-scratch': { path: m.files.project, instructions: true } });
    assert.deepEqual(config.agents, { claude: { model: MODEL, region: 'us-east-1' } });
    assert.deepEqual(loadSecrets(m.files.slack), { SLACK_BOT_TOKEN: BOT, SLACK_APP_TOKEN: APP });
    assert.deepEqual(loadSecrets(m.files.agent), { AWS_BEARER_TOKEN_BEDROCK: KEY });
  });

  it(
    'asks in the order of the header, the tokens and the key without echo, with the defaults',
    LIMIT,
    async () => {
      const m = machine({ answers: FRESH });

      await runInit(m.deps);

      assert.deepEqual(
        m.asked.map(({ secret, fallback }, index) => [questions(m.asked)[index], secret, fallback]),
        [
          ['bot-token', true, undefined],
          ['app-token', true, undefined],
          ['machine', false, 'studio'],
          ['key', true, undefined],
          ['region', false, 'us-east-1'],
          ['model', false, undefined],
          ['project', false, '~/agent-scratch'],
          ['alias', false, 'agent-scratch'],
        ],
      );
    },
  );

  it(
    'ends with the next steps in the order they are taken: doctor, deploy, service install',
    LIMIT,
    async () => {
      const m = machine({ answers: FRESH });

      await runInit(m.deps);

      assert.deepEqual(m.shown.slice(-4), [
        '다음 단계: doctor 명령으로 이 머신을 점검하세요.',
        '그다음: deploy 명령으로 릴리스를 만드세요.',
        '마지막으로: service install 명령으로 서비스를 등록하고 시작하세요.',
        '릴리스 없이 작업 사본의 코드로 시험해 보려면 service install --dev를 실행하세요.',
      ]);
      // `deploy` makes a release and starts nothing on a machine that has no service yet: only
      // the line of `service install` speaks of a service that is started.
      const [, deploy, service] = m.shown.slice(-4);
      assert.equal(/서비스|시작/.test(deploy ?? ''), false);
      assert.match(service ?? '', /서비스를 등록하고 시작/);
      // No other line of the conversation names one of the three commands.
      assert.equal(m.shown.slice(0, -4).filter((line) => /doctor|deploy|service/.test(line)).length, 0);
    },
  );

  it('shows Korean, one line at a time', LIMIT, async () => {
    const m = machine({ answers: FRESH });

    await runInit(m.deps);

    for (const line of m.shown) {
      assert.equal(/[\r\n]/.test(line), false, 'a line holds a line break');
      assert.match(line, /[가-힣]/, `not Korean: ${line}`);
    }
  });

  it(
    'sets up a home directory that is reached through a link, with the project at its real path',
    LIMIT,
    async () => {
      const real = newHome();
      const link = join(newHome(), 'home');
      symlinkSync(real, link);
      const m = machine({ home: link, answers: FRESH });

      const result = await runInit(m.deps);

      assert.equal(result.outcome, 'configured');
      // The bridge takes no path that goes through a link: `~/agent-scratch` could never be
      // accepted here, so what Enter stands for is the same directory by its real path.
      assert.equal(m.asked.at(-2)?.fallback, join(real, 'agent-scratch'));
      // The alias that is offered is the last name of that path.
      assert.equal(m.asked.at(-1)?.fallback, 'agent-scratch');
      assert.equal(
        readFileSync(join(real, '.config', 'slack-agent-bridge', 'config.json'), 'utf8'),
        configText({ path: join(real, 'agent-scratch') }),
      );
      assert.equal(modeOf(join(real, 'agent-scratch')), '700');
      // The daemon is given the same home, and opens the project where `init` made it.
      const config = readConfigFile(m.files.config, { home: link });
      const projects = createProjects({
        config,
        env: { home: link },
        io: createPathIo({ home: link }),
        base: { path: '/usr/bin:/bin', home: link, tmpdir: join(link, 'tmp') },
        agentSecrets: {},
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      });
      assert.deepEqual(projects.open('agent-scratch'), { cwd: join(real, 'agent-scratch') });
    },
  );
});

// ----------------------------------------------------------------------------- the real terminal

describe('runInit: at the terminal', () => {
  type Keyboard = PassThrough & TerminalInput;

  const CTRL_C = String.fromCharCode(3);

  /**
   * A terminal with a person at it. Whenever a question appears, the person types the next of
   * `answers` and presses Enter, which the terminal sends as a carriage return while it is in
   * raw mode and as a line feed otherwise. An answer that ends in Ctrl-C gets no Enter.
   */
  function terminal(answers: readonly string[]): {
    prompter: TerminalPrompter;
    screen(): string;
    modes: boolean[];
  } {
    const keyboard: Keyboard = new PassThrough();
    const modes: boolean[] = [];
    const typing = [...answers];
    let raw = false;
    keyboard.isTTY = true;
    keyboard.setRawMode = (mode: boolean): void => {
      modes.push(mode);
      raw = mode;
    };
    const shown: string[] = [];
    const display = new Writable({
      write(chunk: Buffer | string, _encoding, done) {
        const text = chunk.toString();
        shown.push(text);
        // A question ends with a space and no line break, and waits there for its answer.
        const answer = text.endsWith(' ') ? typing.shift() : undefined;
        if (answer !== undefined) {
          setImmediate(() => {
            keyboard.write(answer.endsWith(CTRL_C) ? answer : `${answer}${raw ? '\r' : '\n'}`);
          });
        }
        done();
      },
    });
    return { prompter: createTerminalPrompter(keyboard, display), screen: () => shown.join(''), modes };
  }

  it('runs the whole conversation on the terminal prompter, hiding the three secrets', LIMIT, async () => {
    // Both tokens, Enter for the name, the key, Enter for the region, the model, Enter for the
    // directory of the project and Enter for its alias.
    const { prompter, screen, modes } = terminal([BOT, APP, '', KEY, '', MODEL, '', '']);
    const m = machine({ answers: [] });
    m.deps.prompter = prompter;

    const result = await runInit(m.deps);
    prompter.close();

    assert.deepEqual(result, {
      outcome: 'configured',
      files: [m.files.slack, m.files.agent, m.files.config],
    });
    assert.deepEqual(loadSecrets(m.files.slack), { SLACK_BOT_TOKEN: BOT, SLACK_APP_TOKEN: APP });
    assert.deepEqual(loadSecrets(m.files.agent), { AWS_BEARER_TOKEN_BEDROCK: KEY });
    assert.equal(readFileSync(m.files.config, 'utf8'), configText({}));
    // Raw mode for the two tokens and the key, and for nothing else.
    assert.deepEqual(modes, [true, false, true, false, true, false]);
    for (const secret of [BOT, APP, KEY]) {
      assert.equal(screen().includes(secret.slice(0, 6)), false, 'the screen shows a part of a secret');
    }
    assert.match(screen(), /이 머신의 이름: \[studio\] /);
    assert.match(screen(), /첫 프로젝트의 디렉터리: \[~\/agent-scratch\] /);
    assert.match(screen(), /첫 프로젝트의 별칭 \(Slack에서 이 프로젝트를 부르는 이름\): \[agent-scratch\] /);
    assert.match(screen(), /doctor/);
  });

  it(
    'cancels when the person ends the input in the middle of a secret, and leaves the terminal as it was',
    LIMIT,
    async () => {
      // The bot token, half of the app token, then Ctrl-C.
      const { prompter, screen, modes } = terminal([BOT, `${APP.slice(0, 9)}${CTRL_C}`]);
      const m = machine({ answers: [] });
      m.deps.prompter = prompter;
      const before = snapshot(m.home);

      const result = await runInit(m.deps);
      prompter.close();

      assert.deepEqual(result, { outcome: 'cancelled' });
      assert.deepEqual(snapshot(m.home), withConfigDir(before));
      assert.deepEqual(modes, [true, false, true, false]);
      assert.equal(screen().includes(BOT.slice(0, 6)) || screen().includes(APP.slice(0, 6)), false);
      assert.match(screen(), /입력이 끝나 설정을 중단합니다\.\n설정 파일은 쓰지 않았습니다\.\n$/);
    },
  );
});

// ----------------------------------------------------------------------------- step 1

describe('runInit: step 1, already set up', () => {
  it(
    'says so, asks nothing and changes nothing when config.json holds a configuration of Slack',
    LIMIT,
    async () => {
      const existing: readonly { what: string; make(files: Files): void }[] = [
        { what: 'a configuration', make: (files) => place(files.config, configText({})) },
        {
          what: 'a configuration behind a link to a regular file',
          make: (files) => {
            place(join(files.dir, 'kept.json'), configText({}));
            symlinkSync(join(files.dir, 'kept.json'), files.config);
          },
        },
        {
          // Whether the setup could be written is only looked at for a run that goes on.
          what: 'a configuration in a directory open to others, beside a directory where slack.env goes',
          make: (files) => {
            place(files.config, configText({}));
            mkdirSync(files.slack);
            chmodSync(files.dir, 0o755);
          },
        },
      ];
      for (const { what, make } of existing) {
        const m = machine({ answers: FRESH });
        make(m.files);
        const before = snapshot(m.home);

        const result = await runInit(m.deps);

        assert.deepEqual(result, { outcome: 'already_configured' }, what);
        assert.deepEqual(snapshot(m.home), before, what);
        assert.deepEqual(m.asked, [], what);
        assert.equal(m.botCalls.length + m.appCalls.length + m.pairCalls.length, 0, what);
        assert.match(m.shown.join('\n'), /이미 설정/, what);
        assert.match(m.shown.join('\n'), /--force/, what);
      }
    },
  );

  it('with force keeps the old file beside the new one as config.json.bak', LIMIT, async () => {
    const m = machine({ answers: FRESH, force: true });
    const old = OLD_CONFIG;
    place(m.files.config, old);

    const result = await runInit(m.deps);

    assert.equal(result.outcome, 'configured');
    assert.equal(readFileSync(m.files.backup, 'utf8'), old);
    assert.equal(readFileSync(m.files.config, 'utf8'), configText({}));
    assert.deepEqual(readdirSync(m.files.dir).sort(), [
      'agent.env',
      'config.json',
      'config.json.bak',
      'slack.env',
    ]);
    assert.match(m.shown.join('\n'), /config\.json\.bak/);
  });

  it(
    'with force replaces a backup of an earlier run, and writes none when there was no file',
    LIMIT,
    async () => {
      const replaced = machine({ answers: FRESH, force: true });
      place(replaced.files.config, OLD_CONFIG);
      place(replaced.files.backup, 'the older old one');
      const fresh = machine({ answers: FRESH, force: true });

      await runInit(replaced.deps);
      const result = await runInit(fresh.deps);

      assert.equal(readFileSync(replaced.files.backup, 'utf8'), OLD_CONFIG);
      assert.deepEqual(
        readdirSync(replaced.files.dir).filter((name) => name.startsWith('config.json')),
        ['config.json', 'config.json.bak'],
        'the backup of the earlier run is gone, and nothing of it is left aside',
      );
      assert.equal(result.outcome, 'configured');
      assert.equal(existsSync(fresh.files.backup), false);
      assert.equal(/config\.json\.bak/.test(fresh.shown.join('\n')), false);
    },
  );

  describe('with force says after the line about the backup which places of the old configuration the new one does not hold, and that they are in config.json.bak', () => {
    const BACKED_UP = '이전 설정은 config.json.bak으로 남겼습니다.';
    const dropped = (places: readonly string[]): string =>
      `새 설정에 없는 이전 설정의 항목은 config.json.bak에 남아 있습니다: ${places.join(', ')}`;
    const NEXT_STEPS: readonly string[] = [
      '다음 단계: doctor 명령으로 이 머신을 점검하세요.',
      '그다음: deploy 명령으로 릴리스를 만드세요.',
      '마지막으로: service install 명령으로 서비스를 등록하고 시작하세요.',
      '릴리스 없이 작업 사본의 코드로 시험해 보려면 service install --dev를 실행하세요.',
    ];

    /**
     * A configuration as `init` and the project command leave it, with these projects: the first
     * of them is its default project.
     */
    const withProjects = (projects: Record<string, { path: string }>, more: object = {}): string =>
      `${JSON.stringify(
        {
          ...JSON.parse(configText({})),
          defaults: { agent: 'claude', project: Object.keys(projects)[0] },
          projects,
          ...more,
        },
        null,
        2,
      )}\n`;
    const scratch = { path: '~/agent-scratch' };
    const website = { path: '~/projects/website' };

    /** The new configuration holds the project `agent-scratch` in `~/agent-scratch`, and no other. */
    const rows: readonly { what: string; old: string; names: readonly string[] }[] = [
      {
        what: 'the old configuration holds a project more than the one of the conversation',
        old: withProjects({ 'agent-scratch': scratch, website }),
        names: ['projects.website'],
      },
      {
        what: 'the old configuration holds a project more, which is its default project',
        old: withProjects({ website, 'agent-scratch': scratch }),
        names: ['projects.website'],
      },
      {
        what: 'the old configuration holds several projects, none under the alias of the conversation',
        old: withProjects({ website, notes: { path: '~/notes' } }),
        names: ['projects.website', 'projects.notes'],
      },
      {
        // A project is known by its alias: the directory of the conversation had another one.
        what: 'the old configuration holds the directory of the conversation under another alias',
        old: withProjects({ scratch }),
        names: ['projects.scratch'],
      },
      {
        what: 'the old configuration holds limits, a delay of the mention, an effort and a log channel',
        old: withProjects(
          { 'agent-scratch': scratch },
          {
            slack: { teamId: TEAM, ownerUserId: OWNER, logChannelId: 'C0000000001' },
            agents: { claude: { model: MODEL, region: 'us-east-1', effort: 'high' } },
            limits: { dailyTokenCap: 1_000_000 },
            notify: { mentionAfterSec: 0 },
          },
        ),
        names: ['slack.logChannelId', 'agents.claude.effort', 'limits', 'notify'],
      },
      {
        what: 'the old configuration holds the project of the conversation and no other',
        old: configText({}),
        names: [],
      },
      {
        what: 'the old configuration holds one project, under the alias of the conversation and in another directory',
        old: withProjects({ 'agent-scratch': { path: '~/elsewhere' } }),
        names: [],
      },
    ];
    for (const { what, old, names } of rows) {
      it(
        `${names.length > 0 ? `names ${names.join(', ')}` : 'says no such line'} where ${what}`,
        LIMIT,
        async () => {
          const m = machine({ answers: FRESH, force: true });
          place(m.files.config, old);

          const result = await runInit(m.deps);

          assert.equal(result.outcome, 'configured');
          // The line stands between the one about the backup and the next steps, or nowhere.
          assert.deepEqual(m.shown.slice(m.shown.indexOf(BACKED_UP)), [
            BACKED_UP,
            ...(names.length > 0 ? [dropped(names)] : []),
            ...NEXT_STEPS,
          ]);
          // The new configuration holds the one project of the conversation, and the old one is kept.
          assert.equal(readFileSync(m.files.config, 'utf8'), configText({}));
          assert.equal(readFileSync(m.files.backup, 'utf8'), old);
        },
      );
    }

    it(
      'says nothing of it where no configuration was replaced: on a fresh machine, with force or without',
      LIMIT,
      async () => {
        for (const force of [false, true]) {
          const m = machine({ answers: FRESH, force });

          const result = await runInit(m.deps);

          assert.equal(result.outcome, 'configured', `force=${force}`);
          assert.equal(
            m.shown.some((line) => line.includes('config.json.bak')),
            false,
            `force=${force}`,
          );
          assert.deepEqual(m.shown.slice(-4), NEXT_STEPS, `force=${force}`);
        }
      },
    );

    it(
      'names what is there to be had: a project the line names is registered again with the project command',
      LIMIT,
      async () => {
        const m = machine({ answers: FRESH, force: true });
        place(m.files.config, withProjects({ 'agent-scratch': scratch, website }));
        mkdirSync(join(m.home, 'projects', 'website'), { recursive: true });
        assert.equal((await runInit(m.deps)).outcome, 'configured');
        assert.equal(m.shown.includes(dropped(['projects.website'])), true);

        const added = addProject({ home: m.home, cwd: () => m.home }, '~/projects/website');

        assert.equal(added.outcome, 'done');
        assert.deepEqual(Object.keys(readConfigFile(m.files.config, { home: m.home }).projects), [
          'agent-scratch',
          'website',
        ]);
      },
    );

    it(
      'names a place that stays: through every project command that follows, config.json.bak is the file init left, with the other projects and their settings',
      LIMIT,
      async () => {
        const m = machine({ answers: FRESH, force: true });
        const settings = {
          instructions: false,
          allowWrite: ['~/.npm'],
          secretNames: ['.env', 'credentials.json'],
        };
        const settled = { ...website, ...settings };
        const old = withProjects({ 'agent-scratch': scratch, website: settled, notes: { path: '~/notes' } });
        place(m.files.config, old);
        for (const name of ['projects/website', 'notes', 'sites/web']) {
          mkdirSync(join(m.home, name), { recursive: true });
        }
        assert.equal((await runInit(m.deps)).outcome, 'configured');
        assert.equal(m.shown.includes(dropped(['projects.website', 'projects.notes'])), true);
        /** The file `init` left: which file it is, its mode, the moment it was written and what it holds. */
        const kept = (): string => {
          const stat = statSync(m.files.backup);
          return `${stat.ino} ${(stat.mode & 0o777).toString(8)} ${stat.mtimeMs} ${readFileSync(m.files.backup, 'utf8')}`;
        };
        const left = kept();
        assert.equal(readFileSync(m.files.backup, 'utf8'), old);

        // The projects are registered again, and one after another is changed in every way the command has.
        const deps = { home: m.home, cwd: () => m.home };
        const commands: readonly (readonly [what: string, run: () => ProjectResult])[] = [
          ['add', () => addProject(deps, '~/projects/website')],
          ['add another', () => addProject(deps, '~/notes')],
          ['add what is registered', () => addProject(deps, '~/notes')],
          ['list', () => listProjects(deps)],
          ['rename', () => renameProject(deps, 'notes', 'memo')],
          ['move', () => moveProject(deps, 'website', '~/sites/web')],
          ['default', () => setDefaultProject(deps, 'website')],
          ['remove', () => removeProject(deps, 'memo')],
          ['remove the default', () => removeProject(deps, 'website')],
        ];
        for (const [what, run] of commands) {
          const before = readFileSync(m.files.config, 'utf8');
          const result = run();
          // What `init` left is the file it was: it was neither written nor renamed nor replaced.
          assert.equal(kept(), left, what);
          // A command that wrote kept the configuration before it under a name of its own.
          if (readFileSync(m.files.config, 'utf8') !== before) {
            assert.equal(result.lines.includes('이전 설정은 config.json.prev로 남겼습니다.'), true, what);
            assert.equal(readFileSync(`${m.files.config}.prev`, 'utf8'), before, what);
          }
        }

        // The settings the other projects had are still there to be read.
        assert.deepEqual(JSON.parse(readFileSync(m.files.backup, 'utf8')).projects.website, settled);
        assert.deepEqual(readdirSync(m.files.dir).sort(), [
          'agent.env',
          'config.json',
          'config.json.bak',
          'config.json.prev',
          'slack.env',
        ]);
      },
    );
  });
});

describe('runInit: step 1, can it be written', () => {
  const NOT_WRITTEN = '설정 파일은 쓰지 않았습니다.';

  /** What a home holds at the moment the first question is asked. */
  function atFirstQuestion(m: Machine): () => Record<string, string> | undefined {
    const ask = m.deps.prompter.ask;
    let seen: Record<string, string> | undefined;
    m.deps.prompter.ask = (question, settings) => {
      seen ??= snapshot(m.home);
      return ask(question, settings);
    };
    return () => seen;
  }

  /** Asserts that a run said what is wrong in one line, asked nothing, changed nothing and failed. */
  function assertStoppedAtOnce(
    m: Machine,
    result: InitResult,
    before: Record<string, string>,
    says: string | RegExp,
    what: string,
  ): void {
    assert.deepEqual(result, { outcome: 'failed' }, what);
    assert.deepEqual(m.asked, [], what);
    assert.equal(m.botCalls.length + m.appCalls.length + m.pairCalls.length, 0, what);
    assert.deepEqual(snapshot(m.home), before, what);
    assert.equal(m.shown.length, 2, what);
    if (typeof says === 'string') assert.equal(m.shown[0], says, what);
    else assert.match(m.shown[0] ?? '', says, what);
    assert.equal(m.shown[1], NOT_WRITTEN, what);
  }

  it(
    'makes the configuration directory for the owner alone before the first question, and leaves no file in it',
    LIMIT,
    async () => {
      // The input ends at the first question: what stands there then is all that was done.
      const m = machine({ answers: [] });
      const seen = atFirstQuestion(m);

      const result = await runInit(m.deps);

      assert.deepEqual(result, { outcome: 'cancelled' });
      assert.equal(m.asked.length, 1);
      assert.deepEqual(seen(), {
        '.config': 'directory 700',
        '.config/slack-agent-bridge': 'directory 700',
      });
      assert.deepEqual(snapshot(m.home), seen());
    },
  );

  it(
    'closes a directory that was open to others, and opens one its owner could not write to, before the first question',
    LIMIT,
    async () => {
      for (const mode of [0o755, 0o500]) {
        const m = machine({ answers: [] });
        mkdirSync(m.files.dir, { recursive: true });
        chmodSync(m.files.dir, mode);
        const seen = atFirstQuestion(m);

        const result = await runInit(m.deps);

        const label = `mode ${mode.toString(8)}`;
        assert.deepEqual(result, { outcome: 'cancelled' }, label);
        assert.equal(seen()?.['.config/slack-agent-bridge'], 'directory 700', label);
      }
    },
  );

  it(
    'says that the configuration directory cannot be made, asks nothing and ends as failed',
    LIMIT,
    async (t) => {
      const table: readonly { what: string; make(m: Machine): void; code: string; needsLimits?: boolean }[] =
        [
          {
            what: 'a file where a directory above it should be',
            make: (m) => writeFileSync(join(m.home, '.config'), 'in the way'),
            code: 'ENOTDIR',
          },
          {
            what: 'a file where the directory should be',
            make: (m) => {
              mkdirSync(join(m.home, '.config'));
              writeFileSync(m.files.dir, 'in the way');
            },
            code: 'EEXIST',
          },
          {
            what: 'a directory above it that cannot be written to',
            make: (m) => mkdirSync(join(m.home, '.config'), { mode: 0o500 }),
            code: 'EACCES',
            needsLimits: true,
          },
        ];
      for (const { what, make, code, needsLimits } of table) {
        // The superuser can write into any directory.
        if (needsLimits === true && process.getuid?.() === 0) {
          t.diagnostic(`not checked as the superuser: ${what}`);
          continue;
        }
        const m = machine({ answers: FRESH });
        make(m);
        const before = snapshot(m.home);

        const result = await runInit(m.deps);

        const says = `설정 디렉터리(~/.config/slack-agent-bridge)를 소유자 전용으로 만들지 못했습니다 (${code}).`;
        assertStoppedAtOnce(m, result, before, says, what);
      }
    },
  );

  it(
    'says that the configuration directory cannot be entered, asks nothing and touches nothing',
    LIMIT,
    async (t) => {
      if (process.getuid?.() === 0) {
        t.skip('the superuser can enter any directory');
        return;
      }
      // Whether the machine is set up cannot be told there, with `force` or without.
      for (const force of [false, true]) {
        const m = machine({ answers: FRESH, force });
        place(m.files.config, configText({}));
        const before = snapshot(m.home);
        chmodSync(m.files.dir, 0o000);

        const result = await runInit(m.deps);

        const label = `force=${force}`;
        assert.deepEqual(result, { outcome: 'failed' }, label);
        assert.deepEqual(m.asked, [], label);
        assert.deepEqual(
          m.shown,
          ['설정 디렉터리(~/.config/slack-agent-bridge)에 접근할 수 없습니다 (EACCES).', NOT_WRITTEN],
          label,
        );
        // Not even opened to its owner: what is in it is as it was.
        assert.equal(modeOf(m.files.dir), '0', label);
        chmodSync(m.files.dir, 0o700);
        assert.deepEqual(snapshot(m.home), before, label);
      }
    },
  );

  /** What can stand where a file of the setup goes and is no regular file to whoever reads it. */
  const NO_REGULAR_FILE: readonly { what: string; put(path: string, m: Machine): void }[] = [
    { what: 'a directory', put: (path) => mkdirSync(path) },
    {
      what: 'a named pipe',
      put: (path) => {
        execFileSync('mkfifo', [path], { env: { PATH: '/usr/bin:/bin' } });
      },
    },
    {
      what: 'a link to a directory',
      put: (path, m) => {
        mkdirSync(join(m.home, 'elsewhere'));
        symlinkSync(join(m.home, 'elsewhere'), path);
      },
    },
    { what: 'a link to a device', put: (path) => symlinkSync('/dev/null', path) },
    { what: 'a link to itself', put: (path) => symlinkSync(path, path) },
  ];

  it(
    'names the place where something stands that is no regular file, asks nothing and ends as failed',
    LIMIT,
    async () => {
      // What stands where config.json goes is judged before that: such a file is not replaced
      // at all, which `test/unit/init-table.test.ts` holds.
      for (const name of ['slack.env', 'agent.env']) {
        for (const { what, put } of NO_REGULAR_FILE) {
          const m = machine({ answers: FRESH });
          mkdirSync(m.files.dir, { recursive: true, mode: 0o700 });
          put(join(m.files.dir, name), m);
          const before = snapshot(m.home);

          const result = await runInit(m.deps);

          const says = `설정 디렉터리(~/.config/slack-agent-bridge)의 ${name} 자리에 일반 파일이 아닌 것이 있습니다.`;
          assertStoppedAtOnce(m, result, before, says, `${what} where ${name} goes`);
        }
      }
    },
  );

  it('names every such place in the one line', LIMIT, async () => {
    const m = machine({ answers: FRESH, force: true });
    place(m.files.config, OLD_CONFIG);
    mkdirSync(m.files.agent);
    mkdirSync(m.files.slack);
    const before = snapshot(m.home);

    const result = await runInit(m.deps);

    assertStoppedAtOnce(
      m,
      result,
      before,
      '설정 디렉터리(~/.config/slack-agent-bridge)의 slack.env, agent.env 자리에 일반 파일이 아닌 것이 있습니다.',
      'two places',
    );
  });

  it(
    'takes a link to a regular file for that file: kept, the link stays; replaced, only the link gives way',
    LIMIT,
    async () => {
      const stored = `SLACK_BOT_TOKEN=${BOT}\nSLACK_APP_TOKEN=${APP}\n`;
      for (const keeps of [true, false]) {
        const m = machine({
          answers: keeps
            ? ['y', '', KEY, '', MODEL, '', '']
            : ['n', OTHER_BOT, OTHER_APP, '', KEY, '', MODEL, '', ''],
        });
        const elsewhere = join(m.home, 'elsewhere.env');
        place(elsewhere, stored);
        mkdirSync(m.files.dir, { recursive: true, mode: 0o700 });
        symlinkSync(elsewhere, m.files.slack);

        const result = await runInit(m.deps);

        const label = keeps ? 'kept' : 'replaced';
        assert.equal(result.outcome, 'configured', label);
        // The daemon reads such a file through its link, and so does the question that offers to keep it.
        assert.equal(questions(m.asked)[0], 'keep-tokens', label);
        assert.equal(lstatSync(m.files.slack).isSymbolicLink(), keeps, label);
        // Nothing is ever written through the link.
        assert.equal(readFileSync(elsewhere, 'utf8'), stored, label);
        assert.deepEqual(
          loadSecrets(m.files.slack),
          keeps
            ? { SLACK_BOT_TOKEN: BOT, SLACK_APP_TOKEN: APP }
            : { SLACK_BOT_TOKEN: OTHER_BOT, SLACK_APP_TOKEN: OTHER_APP },
          label,
        );
      }
    },
  );

  it('takes a link that leads nowhere for nothing: the file is written in its place', LIMIT, async () => {
    for (const name of ['slack.env', 'agent.env']) {
      const m = machine({ answers: FRESH });
      mkdirSync(m.files.dir, { recursive: true, mode: 0o700 });
      symlinkSync(join(m.home, 'nowhere'), join(m.files.dir, name));

      const result = await runInit(m.deps);

      assert.equal(result.outcome, 'configured', name);
      assert.equal(lstatSync(join(m.files.dir, name)).isFile(), true, name);
      assert.equal(existsSync(join(m.home, 'nowhere')), false, name);
    }
  });

  it(
    'says that no file can be written into the directory, asks nothing and ends as failed',
    LIMIT,
    async () => {
      const m = machine({ answers: FRESH });
      // Nothing can be created under the name `init` tries the directory with.
      mkdirSync(join(m.files.dir, 'init-check.tmp', 'in the way'), { recursive: true, mode: 0o700 });
      const before = snapshot(m.home);

      const result = await runInit(m.deps);

      assertStoppedAtOnce(
        m,
        result,
        before,
        /^설정 디렉터리\(~\/\.config\/slack-agent-bridge\)에 파일을 쓸 수 없습니다 \([A-Z_]+\)\.$/,
        'a name that is taken',
      );
    },
  );

  it('is not stopped by the file that a run that died left behind', LIMIT, async () => {
    const m = machine({ answers: FRESH });
    place(join(m.files.dir, 'init-check.tmp'), 'left behind');

    const result = await runInit(m.deps);

    assert.equal(result.outcome, 'configured');
    assert.deepEqual(readdirSync(m.files.dir).sort(), ['agent.env', 'config.json', 'slack.env']);
  });
});

// ----------------------------------------------------------------------------- step 2

describe('runInit: step 2, Slack tokens', () => {
  const stored = `# kept by hand\nSLACK_BOT_TOKEN=${BOT}\nexport SLACK_APP_TOKEN="${APP}"\nEXTRA=1\n`;

  it(
    'offers to keep tokens slack.env holds in their shapes, and leaves the file as it is on a yes',
    LIMIT,
    async () => {
      const m = machine({ answers: ['', '', KEY, '', MODEL, '', ''] });
      place(m.files.slack, stored, 0o400);

      const result = await runInit(m.deps);

      assert.deepEqual(result, { outcome: 'configured', files: [m.files.agent, m.files.config] });
      assert.deepEqual(m.asked[0], {
        question: m.asked[0]?.question,
        secret: false,
        fallback: 'y',
      });
      assert.equal(questions(m.asked)[0], 'keep-tokens');
      assert.equal(count(m.asked, 'bot-token') + count(m.asked, 'app-token'), 0);
      assert.equal(readFileSync(m.files.slack, 'utf8'), stored);
      assert.equal(modeOf(m.files.slack), '400');
      assert.deepEqual([m.botCalls, m.appCalls], [[BOT], [APP]]);
    },
  );

  it('asks for both tokens without echo on a no, and replaces the file', LIMIT, async () => {
    const m = machine({ answers: ['n', OTHER_BOT, OTHER_APP, '', KEY, '', MODEL, '', ''] });
    place(m.files.slack, stored);

    const result = await runInit(m.deps);

    assert.deepEqual(result, {
      outcome: 'configured',
      files: [m.files.slack, m.files.agent, m.files.config],
    });
    assert.deepEqual(questions(m.asked).slice(0, 3), ['keep-tokens', 'bot-token', 'app-token']);
    assert.deepEqual(
      m.asked.slice(1, 3).map(({ secret }) => secret),
      [true, true],
    );
    assert.equal(
      readFileSync(m.files.slack, 'utf8'),
      `SLACK_BOT_TOKEN=${OTHER_BOT}\nSLACK_APP_TOKEN=${OTHER_APP}\n`,
    );
    assert.deepEqual([m.botCalls, m.appCalls], [[OTHER_BOT], [OTHER_APP]]);
  });

  it('takes yes and no in the words a person uses, in any case', LIMIT, async () => {
    const table: readonly { typed: string; kept: boolean }[] = [
      { typed: '', kept: true },
      { typed: 'y', kept: true },
      { typed: 'Y', kept: true },
      { typed: 'YES', kept: true },
      { typed: '예', kept: true },
      { typed: '네', kept: true },
      { typed: 'n', kept: false },
      { typed: 'No', kept: false },
      { typed: '아니오', kept: false },
      { typed: '아니요', kept: false },
    ];
    for (const { typed, kept } of table) {
      const m = machine({ answers: [typed] });
      place(m.files.slack, stored);

      await runInit(m.deps);

      // After a yes Slack is asked about the stored tokens; after a no the bot token is asked for.
      assert.equal(m.botCalls.length, kept ? 1 : 0, typed);
      assert.equal(count(m.asked, 'bot-token'), kept ? 0 : 1, typed);
    }
  });

  it(
    'does not offer to keep what slack.env does not hold in shape, or what cannot be read',
    LIMIT,
    async () => {
      const table: readonly { what: string; text?: string; mode?: number }[] = [
        { what: 'no file' },
        { what: 'a file others can read', text: stored, mode: 0o644 },
        { what: 'no app token', text: `SLACK_BOT_TOKEN=${BOT}\n` },
        { what: 'no bot token', text: `SLACK_APP_TOKEN=${APP}\n` },
        {
          what: 'the tokens in each other`s place',
          text: `SLACK_BOT_TOKEN=${APP}\nSLACK_APP_TOKEN=${BOT}\n`,
        },
        { what: 'placeholders', text: 'SLACK_BOT_TOKEN=replace-me\nSLACK_APP_TOKEN=replace-me\n' },
        { what: 'an empty token', text: `SLACK_BOT_TOKEN=\nSLACK_APP_TOKEN=${APP}\n` },
        {
          what: 'a line that is no KEY=VALUE',
          text: `SLACK_BOT_TOKEN=${BOT}\nSLACK_APP_TOKEN=${APP}\nnonsense\n`,
        },
        {
          what: 'a token set twice',
          text: `SLACK_BOT_TOKEN=${BOT}\nSLACK_BOT_TOKEN=${BOT}\nSLACK_APP_TOKEN=${APP}\n`,
        },
      ];
      for (const { what, text, mode } of table) {
        const m = machine({ answers: FRESH });
        if (text !== undefined) place(m.files.slack, text, mode ?? 0o600);

        const result = await runInit(m.deps);

        assert.equal(count(m.asked, 'keep-tokens'), 0, what);
        assert.deepEqual(questions(m.asked).slice(0, 2), ['bot-token', 'app-token'], what);
        assert.equal(result.outcome, 'configured', what);
        assert.equal(
          readFileSync(m.files.slack, 'utf8'),
          `SLACK_BOT_TOKEN=${BOT}\nSLACK_APP_TOKEN=${APP}\n`,
          what,
        );
        assert.equal(modeOf(m.files.slack), '600', what);
      }
    },
  );

  it('asks again for a token of the wrong shape, and never sends it to Slack', LIMIT, async () => {
    const m = machine({ answers: [APP, 'no-prefix', BOT, BOT, APP, '', KEY, '', MODEL, '', ''] });

    const result = await runInit(m.deps);

    assert.equal(result.outcome, 'configured');
    assert.deepEqual(questions(m.asked).slice(0, 5), [
      'bot-token',
      'bot-token',
      'bot-token',
      'app-token',
      'app-token',
    ]);
    assert.deepEqual([m.botCalls, m.appCalls], [[BOT], [APP]]);
    assert.equal(m.shown.filter((line) => /xoxb-로 시작해야/.test(line)).length, 2);
    assert.equal(m.shown.filter((line) => /xapp-로 시작해야/.test(line)).length, 1);
  });

  it('refuses at the question a token the secrets file could not give back', LIMIT, async () => {
    const unstorable = `${BOT} with "both" kinds of 'quote'`;
    assert.equal(secretLine('SLACK_BOT_TOKEN', unstorable), undefined);
    const m = machine({ answers: [unstorable, BOT, APP, '', KEY, '', MODEL, '', ''] });

    const result = await runInit(m.deps);

    assert.equal(result.outcome, 'configured');
    assert.deepEqual(questions(m.asked).slice(0, 3), ['bot-token', 'bot-token', 'app-token']);
    assert.deepEqual(m.botCalls, [BOT]);
    assert.deepEqual(loadSecrets(m.files.slack), { SLACK_BOT_TOKEN: BOT, SLACK_APP_TOKEN: APP });
    assert.match(m.shown.join('\n'), /저장할 수 없는 문자/);
  });
});

// ----------------------------------------------------------------------------- step 3

describe('runInit: step 3, Slack confirms', () => {
  const refused = (code?: string): BotTokenAnswer =>
    code === undefined ? { ok: false, problem: 'refused' } : { ok: false, problem: 'refused', code };
  const unreachable: BotTokenAnswer = { ok: false, problem: 'unreachable' };

  it('asks Slack about both tokens once', LIMIT, async () => {
    const m = machine({ answers: FRESH });

    await runInit(m.deps);

    assert.deepEqual([m.botCalls, m.appCalls], [[BOT], [APP]]);
  });

  it('asks again for a bot token Slack refuses, and names the code Slack gave', LIMIT, async () => {
    const m = machine({
      answers: [BOT, APP, OTHER_BOT, '', KEY, '', MODEL, '', ''],
      bot: [refused('invalid_auth')],
    });

    const result = await runInit(m.deps);

    assert.equal(result.outcome, 'configured');
    assert.deepEqual(questions(m.asked).slice(0, 3), ['bot-token', 'app-token', 'bot-token']);
    assert.equal(m.asked[2]?.secret, true);
    assert.deepEqual(m.botCalls, [BOT, OTHER_BOT]);
    assert.match(m.shown.join('\n'), /봇 토큰을 받아들이지 않았습니다 \(invalid_auth\)/);
    assert.deepEqual(loadSecrets(m.files.slack), { SLACK_BOT_TOKEN: OTHER_BOT, SLACK_APP_TOKEN: APP });
    assert.deepEqual(m.pairCalls[0]?.tokens, { botToken: OTHER_BOT, appToken: APP });
  });

  it('asks again for an app token Slack refuses', LIMIT, async () => {
    const m = machine({
      answers: [BOT, APP, OTHER_APP, '', KEY, '', MODEL, '', ''],
      app: [refused('not_allowed_token_type')],
    });

    const result = await runInit(m.deps);

    assert.equal(result.outcome, 'configured');
    assert.deepEqual(questions(m.asked).slice(0, 3), ['bot-token', 'app-token', 'app-token']);
    assert.deepEqual(m.appCalls, [APP, OTHER_APP]);
    assert.match(m.shown.join('\n'), /앱 토큰을 받아들이지 않았습니다 \(not_allowed_token_type\)/);
    assert.deepEqual(loadSecrets(m.files.slack), { SLACK_BOT_TOKEN: BOT, SLACK_APP_TOKEN: OTHER_APP });
    assert.deepEqual(m.pairCalls[0]?.tokens, { botToken: BOT, appToken: OTHER_APP });
  });

  it('replaces slack.env when a token that was kept is refused and typed anew', LIMIT, async () => {
    const m = machine({
      answers: ['y', OTHER_BOT, '', KEY, '', MODEL, '', ''],
      bot: [refused('token_revoked')],
    });
    place(m.files.slack, `SLACK_BOT_TOKEN=${BOT}\nSLACK_APP_TOKEN=${APP}\nEXTRA=1\n`);

    const result = await runInit(m.deps);

    assert.deepEqual(result, {
      outcome: 'configured',
      files: [m.files.slack, m.files.agent, m.files.config],
    });
    assert.deepEqual(questions(m.asked).slice(0, 2), ['keep-tokens', 'bot-token']);
    assert.equal(
      readFileSync(m.files.slack, 'utf8'),
      `SLACK_BOT_TOKEN=${OTHER_BOT}\nSLACK_APP_TOKEN=${APP}\n`,
    );
  });

  it('shows of a refusal only an error code the bridge knows by name', LIMIT, async () => {
    const table: readonly { code: unknown; shown: boolean }[] = [
      { code: 'invalid_auth', shown: true },
      { code: 'account_inactive', shown: true },
      { code: 'token_revoked', shown: true },
      { code: 'not_allowed_token_type', shown: true },
      // Whatever else stands where the code belongs could be anything, the token included.
      { code: 'a_code_slack_adds_later', shown: false },
      { code: BOT.replaceAll('-', '_'), shown: false },
      { code: BOT, shown: false },
      { code: 'Not A Code!', shown: false },
      { code: '<b>invalid_auth</b>', shown: false },
      { code: 'constructor', shown: false },
      { code: '', shown: false },
      { code: 42, shown: false },
      { code: null, shown: false },
      { code: ['invalid_auth'], shown: false },
    ];
    for (const { code, shown } of table) {
      const m = machine({
        answers: [BOT, APP],
        bot: [{ ok: false, problem: 'refused', code } as unknown as BotTokenAnswer],
      });

      await runInit(m.deps);

      const line = m.shown.find((candidate) => /받아들이지 않았습니다/.test(candidate));
      const expected = shown
        ? `Slack이 봇 토큰을 받아들이지 않았습니다 (${String(code)}).`
        : 'Slack이 봇 토큰을 받아들이지 않았습니다.';
      assert.equal(line, expected, String(code));
    }
  });

  it('lets the person try again while Slack gives no answer, with the same token', LIMIT, async () => {
    const m = machine({
      answers: [BOT, APP, '', 'y', '', KEY, '', MODEL, '', ''],
      bot: [unreachable],
      app: [{ ok: false, problem: 'unreachable' }],
    });

    const result = await runInit(m.deps);

    assert.equal(result.outcome, 'configured');
    assert.deepEqual(questions(m.asked).slice(0, 4), ['bot-token', 'app-token', 'retry', 'retry']);
    assert.deepEqual(m.asked[2], { question: m.asked[2]?.question, secret: false, fallback: 'y' });
    assert.deepEqual(
      [m.botCalls, m.appCalls],
      [
        [BOT, BOT],
        [APP, APP],
      ],
    );
  });

  it('ends as failed, with nothing written, when the person gives up on Slack', LIMIT, async () => {
    const m = machine({ answers: [BOT, APP, 'n'], bot: [unreachable] });
    const before = snapshot(m.home);

    const result = await runInit(m.deps);

    assert.deepEqual(result, { outcome: 'failed' });
    assert.deepEqual(snapshot(m.home), withConfigDir(before));
    assert.equal(m.pairCalls.length, 0);
    assert.equal(m.unasked(), 0);
  });

  it(
    'reads a call that fails, and an answer that names no usable workspace, as no answer',
    LIMIT,
    async () => {
      const answers: readonly (BotTokenAnswer | Error)[] = [
        new TypeError(`the address is not allowed, and the token was ${BOT}`),
        { ...confirmedBot, teamId: 'not-a-team' },
        { ...confirmedBot, teamId: '' },
        { ...confirmedBot, teamId: 42 } as unknown as BotTokenAnswer,
        { ok: true, botUserId: BOT_USER, scopes: [...SCOPES] } as unknown as BotTokenAnswer,
        { ok: false, problem: 'something new' } as unknown as BotTokenAnswer,
        null as unknown as BotTokenAnswer,
        'ok' as unknown as BotTokenAnswer,
      ];
      for (const answer of answers) {
        const m = machine({ answers: [BOT, APP, 'n'], bot: [answer] });

        const result = await runInit(m.deps);

        assert.deepEqual(result, { outcome: 'failed' });
        assert.deepEqual(questions(m.asked), ['bot-token', 'app-token', 'retry']);
        assert.equal(m.pairCalls.length, 0);
      }
    },
  );

  it(
    'ends as failed when the bot token lacks a scope: the line names the scopes and the manifest',
    LIMIT,
    async () => {
      const manifest = { oauth_config: { scopes: { bot: ['chat:write', 'files:write', 'im:history'] } } };
      const m = machine({
        answers: FRESH,
        manifest,
        bot: [{ ...confirmedBot, scopes: ['im:history', 'something:else'] }],
      });
      const before = snapshot(m.home);

      const result = await runInit(m.deps);

      assert.deepEqual(result, { outcome: 'failed' });
      assert.deepEqual(snapshot(m.home), withConfigDir(before));
      const line = m.shown.find((shown) => /chat:write/.test(shown)) ?? '';
      assert.match(line, /chat:write, files:write/);
      assert.match(line, /매니페스트/);
      assert.match(line, /다시 설치/);
      assert.equal(/im:history|something:else/.test(line), false);
      assert.equal(m.pairCalls.length, 0);
    },
  );

  it('counts a token whose scopes Slack does not list as lacking every scope', LIMIT, async () => {
    const table: readonly BotTokenAnswer[] = [
      { ...confirmedBot, scopes: [] },
      { ...confirmedBot, scopes: 'chat:write,im:history' } as unknown as BotTokenAnswer,
      { ok: true, teamId: TEAM, botUserId: BOT_USER } as unknown as BotTokenAnswer,
    ];
    for (const answer of table) {
      const m = machine({ answers: FRESH, bot: [answer] });

      const result = await runInit(m.deps);

      assert.deepEqual(result, { outcome: 'failed' });
      assert.match(m.shown.join('\n'), /chat:write, im:history/);
    }
  });

  it('names a missing scope only when it is a short plain word, on one line', LIMIT, async () => {
    const scopes = [
      'chat:write',
      'two\nlines',
      'tab\there',
      `${ESCAPE}[31mred`,
      '권한',
      'with space',
      'x'.repeat(81),
      'im:history',
    ];
    const m = machine({
      answers: FRESH,
      manifest: { oauth_config: { scopes: { bot: scopes } } },
      bot: [{ ...confirmedBot, scopes: [] }],
    });

    const result = await runInit(m.deps);

    assert.deepEqual(result, { outcome: 'failed' });
    assert.equal(
      m.shown.find((line) => /매니페스트/.test(line)),
      '봇 토큰에 권한(chat:write, ?, ?, ?, ?, ?, ?, im:history)이 없습니다. 매니페스트로 앱을 다시 설치해 주세요.',
    );
  });

  it('asks nothing of a token when the manifest names no scope', LIMIT, async () => {
    const m = machine({ answers: FRESH, manifest: {}, bot: [{ ...confirmedBot, scopes: [] }] });

    assert.equal((await runInit(m.deps)).outcome, 'configured');
  });

  it('takes the workspace from the bot token', LIMIT, async () => {
    const m = machine({ answers: FRESH, bot: [{ ...confirmedBot, teamId: 'T0000000042' }] });

    await runInit(m.deps);

    assert.equal(readConfigFile(m.files.config, { home: m.home }).slack.teamId, 'T0000000042');
    assert.equal(m.pairCalls[0]?.expected.teamId, 'T0000000042');
  });
});

// ----------------------------------------------------------------------------- step 4

describe('runInit: step 4, the owner', () => {
  it(
    'shows the code and waits for the pairing with both tokens, the code and the workspace',
    LIMIT,
    async () => {
      const m = machine({ answers: FRESH });

      await runInit(m.deps);

      assert.equal(m.pairCalls.length, 1);
      assert.deepEqual(m.pairCalls[0]?.tokens, { botToken: BOT, appToken: APP });
      assert.deepEqual(m.pairCalls[0]?.expected, { code: CODE, teamId: TEAM });
      assert.equal(m.pairCalls[0]?.abortedAtCall, false);
      assert.equal(m.shown.filter((line) => line.includes(CODE)).length, 1);
      assert.match(m.shown.find((line) => line.includes(CODE)) ?? '', /DM으로/);
    },
  );

  it(
    'says that it connects and how long it waits, and shows the code only once the pairing says that it listens',
    LIMIT,
    async () => {
      let name: (owner: { userId: string }) => void = () => {};
      const m = machine({
        answers: FRESH,
        // A pairing that is still opening its connection when it returns.
        pair: () =>
          new Promise((resolve) => {
            name = resolve;
          }),
      });

      const running = runInit(m.deps);
      await pairingStarted(m);
      await turn();
      const whileConnecting = [...m.shown];
      m.pairCalls[0]?.listening();
      const onceListening = [...m.shown];
      name({ userId: OWNER });
      const result = await running;

      assert.equal(result.outcome, 'configured');
      assert.deepEqual(whileConnecting.slice(-3), [
        '이 머신의 소유자를 정합니다.',
        'Slack에 연결합니다.',
        '지금부터 5분 동안 페어링 코드를 기다립니다.',
      ]);
      assert.equal(
        whileConnecting.some((line) => line.includes(CODE)),
        false,
        'the code was shown before anybody listened',
      );
      // The line with the code is all that the pairing's word adds, at the moment it is given.
      assert.deepEqual(onceListening.slice(whileConnecting.length), [
        `Slack에서 이 봇에게 DM으로 이 코드를 보내세요: ${CODE}`,
      ]);
      assert.equal(PAIRING_TIMEOUT_MS, 5 * 60_000);
    },
  );

  it('shows the code once, however often the pairing says that it listens', LIMIT, async () => {
    const m = machine({
      answers: FRESH,
      pair: async (_tokens, _expected, _signal, listening) => {
        listening();
        listening();
        await turn();
        listening();
        return { userId: OWNER };
      },
    });

    const result = await runInit(m.deps);

    assert.equal(result.outcome, 'configured');
    assert.equal(m.shown.filter((line) => line.includes(CODE)).length, 1);
  });

  it('shows no code for a pairing that says that it listens only when it is over', LIMIT, async () => {
    const m = machine({
      answers: FRESH,
      pair: async () => {
        throw new PairingError('connection');
      },
    });

    const result = await runInit(m.deps);
    const shownAtTheEnd = [...m.shown];
    // Nobody listens any more: its connection is closed.
    m.pairCalls[0]?.listening();

    assert.deepEqual(result, { outcome: 'failed' });
    assert.deepEqual(m.shown, shownAtTheEnd);
    assert.equal(
      m.shown.some((line) => line.includes(CODE)),
      false,
    );
  });

  it('makes the user who sent the code the owner', LIMIT, async () => {
    const m = machine({
      answers: FRESH,
      pair: async (_tokens, _expected, _signal, listening) => {
        listening();
        return { userId: 'W0000000077' };
      },
    });

    await runInit(m.deps);

    assert.equal(readConfigFile(m.files.config, { home: m.home }).slack.ownerUserId, 'W0000000077');
  });

  it('shows neither who the owner is nor which workspace it is', LIMIT, async () => {
    const m = machine({ answers: FRESH });

    await runInit(m.deps);

    for (const line of m.shown) {
      assert.equal(line.includes(OWNER) || line.includes(TEAM) || line.includes(BOT_USER), false, line);
    }
  });

  it('ends as failed when no message comes within PAIRING_TIMEOUT_MS', LIMIT, async () => {
    let signalWhenFired: boolean | undefined;
    const m = machine({
      answers: FRESH,
      // The pairing listens and the owner never writes: all that happens is that the time runs out.
      pair: (_tokens, _expected, signal, listening) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('the pairing was given up')));
          listening();
          m.timers[0]?.fire();
          signalWhenFired = signal.aborted;
        }),
    });
    const before = snapshot(m.home);

    const result = await runInit(m.deps);

    assert.deepEqual(result, { outcome: 'failed' });
    assert.deepEqual(snapshot(m.home), withConfigDir(before));
    assert.equal(m.timers[0]?.ms, PAIRING_TIMEOUT_MS);
    assert.equal(signalWhenFired, true, 'the time running out did not fire the signal');
    assert.match(m.shown.join('\n'), /시간 안에 코드가 오지 않았습니다/);
    assert.deepEqual(questions(m.asked), ['bot-token', 'app-token']);
  });

  it('ends as failed when the pairing does not even settle once its signal has fired', LIMIT, async () => {
    // A pairing that listens and then waits for ever, whatever its signal says.
    const m = machine({
      answers: FRESH,
      pair: (_tokens, _expected, _signal, listening) => {
        listening();
        return new Promise(() => {});
      },
    });
    const before = snapshot(m.home);
    let result: InitResult | undefined;

    const running = runInit(m.deps).then((value) => {
      result = value;
      return value;
    });
    await pairingStarted(m);
    m.timers[0]?.fire();
    await turn();
    const afterTheSignal = result;
    m.timers[1]?.fire();

    assert.deepEqual(await running, { outcome: 'failed' });
    // The pairing is given time to close its connection, and only so much of it.
    assert.equal(afterTheSignal, undefined, 'init did not wait for the pairing to settle');
    assert.equal(m.pairCalls[0]?.signal.aborted, true);
    assert.equal(m.timers.length, 2);
    assert.ok((m.timers[1]?.ms ?? 0) > PAIRING_TIMEOUT_MS, 'the wait for the pairing to settle has no end');
    assert.deepEqual(snapshot(m.home), withConfigDir(before));
    assert.match(m.shown.join('\n'), /시간 안에 코드가 오지 않았습니다/);
    assert.deepEqual(questions(m.asked), ['bot-token', 'app-token']);
  });

  it(
    'tells a pairing it stops waiting for to stop, and is not tripped by what that one does later',
    LIMIT,
    async () => {
      let rejectLate: (reason: Error) => void = () => {};
      const m = machine({
        answers: FRESH,
        pair: (_tokens, _expected, _signal, listening) => {
          listening();
          return new Promise((_resolve, reject) => {
            rejectLate = reject;
          });
        },
      });

      const running = runInit(m.deps);
      await pairingStarted(m);
      // Only the end of the wait: the signal has to fire with it.
      m.timers[1]?.fire();
      const result = await running;
      rejectLate(new Error(`too late, and the token was ${BOT}`));
      await turn();

      assert.deepEqual(result, { outcome: 'failed' });
      assert.equal(m.pairCalls[0]?.signal.aborted, true, 'the pairing was never told to stop');
      assert.match(m.shown.join('\n'), /시간 안에 코드가 오지 않았습니다/);
    },
  );

  it(
    'ends as failed without a code, and without a word of one, when the pairing does not get to listen in time',
    LIMIT,
    async () => {
      // How a pairing that is still connecting ends when its time is over: it rejects for its
      // signal, it does not settle at all, or it says that it listens when it is too late.
      const endings: readonly { what: string; pair: InitDeps['pair']; fires: 0 | 1 }[] = [
        {
          what: 'rejects for its signal',
          pair: (_tokens, _expected, signal) =>
            new Promise((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(new PairingError('aborted')));
            }),
          fires: 0,
        },
        { what: 'never settles', pair: () => new Promise(() => {}), fires: 1 },
        {
          what: 'listens too late',
          pair: (_tokens, _expected, signal, listening) =>
            new Promise((_resolve, reject) => {
              signal.addEventListener('abort', () => {
                listening();
                reject(new PairingError('aborted'));
              });
            }),
          fires: 0,
        },
      ];
      for (const { what, pair, fires } of endings) {
        const m = machine({ answers: FRESH, pair });
        const before = snapshot(m.home);

        const running = runInit(m.deps);
        await pairingStarted(m);
        m.timers[fires]?.fire();
        const result = await running;

        assert.deepEqual(result, { outcome: 'failed' }, what);
        assert.equal(m.pairCalls[0]?.signal.aborted, true, what);
        assert.equal(
          m.shown.some((line) => line.includes(CODE)),
          false,
          `a code was shown: ${what}`,
        );
        // No code was shown, so none can have failed to come.
        assert.equal(/시간 안에 코드가 오지 않았습니다/.test(m.shown.join('\n')), false, what);
        assert.deepEqual(
          m.shown.slice(-2),
          ['Slack에 연결해 코드를 받지 못했습니다.', '설정 파일은 쓰지 않았습니다.'],
          what,
        );
        assert.deepEqual(snapshot(m.home), withConfigDir(before), what);
      }
    },
  );

  it('takes the owner a pairing still names after its signal has fired', LIMIT, async () => {
    // The code arrived at the moment the time ran out: the pairing finishes with that message.
    const m = machine({
      answers: FRESH,
      pair: async (_tokens, _expected, _signal, listening) => {
        listening();
        m.timers[0]?.fire();
        await turn();
        return { userId: OWNER };
      },
    });

    const result = await runInit(m.deps);

    assert.equal(result.outcome, 'configured');
    assert.equal(m.pairCalls[0]?.signal.aborted, true);
    assert.equal(readConfigFile(m.files.config, { home: m.home }).slack.ownerUserId, OWNER);
  });

  it(
    'ends as failed when the pairing is rejected, says so when somebody was guessing, and shows no code when it failed before it listened',
    LIMIT,
    async () => {
      const table: readonly { error: unknown; listens: boolean; says: RegExp }[] = [
        // Wrong tries are counted once the pairing listens.
        { error: new PairingError('wrong_tries'), listens: true, says: /틀린 코드가 5번/ },
        { error: new PairingError('connection'), listens: false, says: /코드를 받지 못했습니다/ },
        { error: new PairingError('aborted'), listens: false, says: /코드를 받지 못했습니다/ },
        { error: new PairingError('aborted'), listens: true, says: /코드를 받지 못했습니다/ },
        { error: new Error(`refused: ${BOT}`), listens: false, says: /코드를 받지 못했습니다/ },
        { error: 'not even an error', listens: false, says: /코드를 받지 못했습니다/ },
      ];
      for (const { error, listens, says } of table) {
        const m = machine({
          answers: FRESH,
          pair: async (_tokens, _expected, _signal, listening) => {
            if (listens) listening();
            throw error;
          },
        });
        const before = snapshot(m.home);

        const result = await runInit(m.deps);

        const label = `${String(error)}, ${listens ? 'after' : 'before'} it listened`;
        assert.deepEqual(result, { outcome: 'failed' }, label);
        assert.deepEqual(snapshot(m.home), withConfigDir(before), label);
        assert.match(m.shown.join('\n'), says, label);
        assert.equal(/시간 안에/.test(m.shown.join('\n')), false, label);
        assert.equal(m.shown.filter((line) => line.includes(CODE)).length, listens ? 1 : 0, label);
      }
    },
  );

  it(
    'tells the pairing to stop and ends as failed when the code cannot be shown, whatever the pairing does then',
    LIMIT,
    async () => {
      // What the pairing makes of being told to stop: it closes and rejects, or names an owner.
      const endings: readonly { what: string; ends(): Promise<{ userId: string }> }[] = [
        { what: 'rejects', ends: () => Promise.reject(new PairingError('aborted')) },
        { what: 'names an owner', ends: () => Promise.resolve({ userId: OWNER }) },
      ];
      for (const { what, ends } of endings) {
        let threwIntoThePairing = false;
        let toldToStop: boolean | undefined;
        let closed = false;
        const m = machine({
          answers: FRESH,
          pair: async (_tokens, _expected, signal, listening) => {
            try {
              listening();
            } catch {
              threwIntoThePairing = true;
            }
            toldToStop = signal.aborted;
            // Closing a connection takes a moment.
            await turn();
            closed = true;
            return ends();
          },
        });
        const say = m.deps.prompter.say;
        m.deps.prompter.say = (line) => {
          if (line.includes(CODE)) throw new Error(`the terminal is gone, and the token was ${BOT}`);
          say(line);
        };
        const before = snapshot(m.home);

        const result = await runInit(m.deps);

        assert.deepEqual(result, { outcome: 'failed' }, what);
        assert.equal(threwIntoThePairing, false, `the failure was handed to the pairing: ${what}`);
        assert.equal(toldToStop, true, `the pairing was not told to stop: ${what}`);
        assert.equal(closed, true, `init did not wait for the pairing to close: ${what}`);
        // Nobody may have seen the code: nobody is the owner, and nothing more is asked.
        assert.deepEqual(questions(m.asked), ['bot-token', 'app-token'], what);
        assert.equal(m.shown.at(-1), '예상하지 못한 오류로 설정을 중단합니다.', what);
        assert.deepEqual(snapshot(m.home), withConfigDir(before), what);
        assert.deepEqual(
          m.timers.map(({ cancelled }) => cancelled),
          [true, true],
          what,
        );
      }
    },
  );

  it('cancels its timers once the pairing is over, however it ended', LIMIT, async () => {
    const paired = machine({ answers: FRESH });
    const rejected = machine({
      answers: FRESH,
      pair: async () => {
        throw new PairingError('connection');
      },
    });
    const abandoned = machine({ answers: FRESH, pair: () => new Promise(() => {}) });

    await runInit(paired.deps);
    await runInit(rejected.deps);
    const running = runInit(abandoned.deps);
    await pairingStarted(abandoned);
    abandoned.timers[1]?.fire();
    await running;

    for (const m of [paired, rejected, abandoned]) {
      assert.deepEqual(
        m.timers.map(({ cancelled }) => cancelled),
        [true, true],
      );
    }
  });

  it('leaves no timer behind when the second one cannot be set', LIMIT, async () => {
    const m = machine({ answers: FRESH });
    const after = m.deps.after;
    m.deps.after = (ms, fn) => {
      if (m.timers.length > 0) throw new Error('no more timers');
      return after(ms, fn);
    };

    const result = await runInit(m.deps);

    assert.deepEqual(result, { outcome: 'failed' });
    assert.equal(m.pairCalls.length, 0);
    assert.deepEqual(
      m.timers.map(({ cancelled }) => cancelled),
      [true],
    );
  });

  it('ends as failed when the pairing names no user the configuration would take', LIMIT, async () => {
    const values: readonly unknown[] = [
      { userId: 'not-a-user' },
      { userId: '' },
      { userId: TEAM },
      { userId: 42 },
      {},
      null,
      undefined,
      OWNER,
    ];
    for (const value of values) {
      const m = machine({
        answers: FRESH,
        pair: async (_tokens, _expected, _signal, listening) => {
          listening();
          return value as { userId: string };
        },
      });
      const before = snapshot(m.home);

      const result = await runInit(m.deps);

      assert.deepEqual(result, { outcome: 'failed' }, JSON.stringify(value));
      assert.deepEqual(snapshot(m.home), withConfigDir(before), JSON.stringify(value));
      // It ends there and then: nobody is asked anything on behalf of an owner that is none.
      assert.deepEqual(questions(m.asked), ['bot-token', 'app-token'], JSON.stringify(value));
      assert.match(m.shown.join('\n'), /코드를 보낸 사용자를 Slack의 답에서 읽지 못했습니다/);
    }
  });

  it('never waits for a code that is not PAIRING_CODE_DIGITS decimal digits', LIMIT, async () => {
    assert.equal(CODE.length, PAIRING_CODE_DIGITS);
    const codes: readonly unknown[] = [
      '',
      '1234567',
      '123456789',
      '1234567a',
      ' 12345678',
      '1234 5678',
      '１２３４５６７８',
      12_345_678,
      undefined,
    ];
    for (const code of codes) {
      const m = machine({ answers: FRESH, pairingCode: () => code as string });
      const before = snapshot(m.home);

      const result = await runInit(m.deps);

      assert.deepEqual(result, { outcome: 'failed' }, String(code));
      assert.equal(m.pairCalls.length, 0, String(code));
      assert.equal(m.timers.length, 0, String(code));
      assert.deepEqual(snapshot(m.home), withConfigDir(before), String(code));
    }
  });
});

// ----------------------------------------------------------------------------- step 5

describe('runInit: step 5, machine name', () => {
  it('offers the first label of the host name in small letters, at most 40 characters', LIMIT, async () => {
    const table: readonly { hostname: string; offered: string | undefined }[] = [
      { hostname: 'Studio.local', offered: 'studio' },
      { hostname: 'BUILD-BOX-7', offered: 'build-box-7' },
      { hostname: 'a.b.c.example.com', offered: 'a' },
      { hostname: `${'N'.repeat(50)}.example.com`, offered: 'n'.repeat(40) },
      { hostname: 'my studio.local', offered: 'my studio' },
      // What the configuration would refuse as a name is not offered.
      { hostname: '', offered: undefined },
      { hostname: '.local', offered: undefined },
      { hostname: ' padded.local', offered: undefined },
      { hostname: `${'x'.repeat(39)} y.local`, offered: undefined },
      { hostname: 'tab\there.local', offered: undefined },
      { hostname: 'xapp-shaped-like-a-token.local', offered: undefined },
      // Cut after 40 characters, this one would end in half of a character.
      { hostname: `${'x'.repeat(39)}🙂.local`, offered: undefined },
    ];
    for (const { hostname, offered } of table) {
      // The input ends at the question for the name: only what it offers is of interest.
      const m = machine({ answers: [BOT, APP], hostname });

      await runInit(m.deps);

      assert.equal(questions(m.asked).at(-1), 'machine', hostname);
      assert.equal(m.asked.at(-1)?.fallback, offered, JSON.stringify(hostname));
    }
  });

  it('asks again for a name the configuration would refuse', LIMIT, async () => {
    const m = machine({
      answers: [BOT, APP, 'x'.repeat(41), 'two\tparts', 'Build Box', KEY, '', MODEL, '', ''],
    });

    const result = await runInit(m.deps);

    assert.equal(result.outcome, 'configured');
    assert.equal(count(m.asked, 'machine'), 3);
    assert.equal(readConfigFile(m.files.config, { home: m.home }).machine.name, 'Build Box');
  });

  it(
    'says of a refused name that it holds a character nobody sees when it does, and the rule of a name otherwise',
    LIMIT,
    async () => {
      const UNSEEN = '이름에 제어 문자나 보이지 않는 문자가 섞여 있습니다.';
      const RULE = '이름은 40자 이하의 한 줄이고, 공백으로 시작하거나 끝날 수 없습니다.';
      const chr = (code: number): string => String.fromCodePoint(code);
      const table: readonly { what: string; typed: string; says: string }[] = [
        { what: 'a zero-width space left by a paste', typed: `studio${chr(0x200b)}`, says: UNSEEN },
        {
          what: 'an emoji made with a joiner',
          typed: `studio ${chr(0x1f468)}${chr(0x200d)}${chr(0x1f4bb)}`,
          says: UNSEEN,
        },
        { what: 'a soft hyphen', typed: `stu${chr(0xad)}dio`, says: UNSEEN },
        { what: 'a byte order mark inside', typed: `stu${chr(0xfeff)}dio`, says: UNSEEN },
        { what: 'a right-to-left override', typed: `studio${chr(0x202e)}gpj`, says: UNSEEN },
        { what: 'a tab inside', typed: 'two\tparts', says: UNSEEN },
        { what: 'the escape sequence of an arrow key', typed: `studio${ESCAPE}[D`, says: UNSEEN },
        { what: 'a line separator inside', typed: `two${LINE_SEPARATOR}lines`, says: UNSEEN },
        { what: 'a paragraph separator inside', typed: `two${PARAGRAPH_SEPARATOR}lines`, says: UNSEEN },
        // The line names what the person cannot see, also in a name that breaks the rule in plain sight.
        {
          what: 'such a character in a name that is too long',
          typed: `${'x'.repeat(41)}${chr(0x200b)}`,
          says: UNSEEN,
        },
        { what: 'a name that is too long', typed: 'x'.repeat(41), says: RULE },
        // An emoji that is made without a joiner holds nothing that is not seen.
        {
          what: 'a name that is too long and ends in an emoji',
          typed: `${'x'.repeat(40)}${chr(0x1f44d)}`,
          says: RULE,
        },
      ];
      for (const { what, typed, says } of table) {
        const m = machine({ answers: [BOT, APP, typed, 'Build Box', KEY, '', MODEL, '', ''] });

        const result = await runInit(m.deps);

        assert.equal(result.outcome, 'configured', what);
        assert.equal(count(m.asked, 'machine'), 2, what);
        // One line says why, and it is the only thing said between the two questions for the name.
        const between = m.shown.slice(
          m.shown.findIndex((line) => /머신의 이름/.test(line)) + 1,
          m.shown.findLastIndex((line) => /머신의 이름/.test(line)),
        );
        assert.deepEqual(between, [says], what);
        assert.equal(readConfigFile(m.files.config, { home: m.home }).machine.name, 'Build Box', what);
      }
    },
  );

  it('takes no empty name where it has none to offer', LIMIT, async () => {
    const m = machine({ answers: [BOT, APP, '', 'named', KEY, '', MODEL, '', ''], hostname: '' });

    const result = await runInit(m.deps);

    assert.equal(result.outcome, 'configured');
    assert.equal(count(m.asked, 'machine'), 2);
    assert.equal(readConfigFile(m.files.config, { home: m.home }).machine.name, 'named');
  });
});

// ----------------------------------------------------------------------------- step 6

describe('runInit: step 6, Bedrock', () => {
  /** A Claude Code setup that counts how often it is read. It holds everything, so a read would show. */
  function claudeSetup(): { importClaude: NonNullable<InitDeps['importClaude']>; reads(): number } {
    let reads = 0;
    return {
      importClaude: () => {
        reads += 1;
        return { key: OTHER_APP.replace('xapp', 'key'), region: 'eu-west-1', model: 'imported-model' };
      },
      reads: () => reads,
    };
  }

  it(
    'offers to keep a credential agent.env holds, and leaves the file as it is on a yes',
    LIMIT,
    async () => {
      const stored = `# by hand\nAWS_BEARER_TOKEN_BEDROCK=${KEY}\nANTHROPIC_DEFAULT_HAIKU_MODEL=small\n`;
      const setup = claudeSetup();
      const m = machine({ answers: [BOT, APP, '', '', '', MODEL, '', ''], importClaude: setup.importClaude });
      place(m.files.agent, stored, 0o400);

      const result = await runInit(m.deps);

      assert.deepEqual(result, { outcome: 'configured', files: [m.files.slack, m.files.config] });
      assert.deepEqual(questions(m.asked).slice(3), [
        'keep-credential',
        'region',
        'model',
        'project',
        'alias',
      ]);
      assert.equal(m.asked[3]?.fallback, 'y');
      assert.equal(readFileSync(m.files.agent, 'utf8'), stored);
      assert.equal(modeOf(m.files.agent), '400');
      assert.equal(setup.reads(), 0, 'the Claude Code setup was read without a yes');
    },
  );

  it('takes an access key with its secret for a credential, as doctor does', LIMIT, async () => {
    const table: readonly { text: string; credential: boolean }[] = [
      { text: 'AWS_ACCESS_KEY_ID=an-id\nAWS_SECRET_ACCESS_KEY=a-secret\n', credential: true },
      { text: 'AWS_BEARER_TOKEN_BEDROCK=a-key\n', credential: true },
      { text: 'AWS_ACCESS_KEY_ID=an-id\n', credential: false },
      { text: 'AWS_SECRET_ACCESS_KEY=a-secret\n', credential: false },
      { text: 'AWS_BEARER_TOKEN_BEDROCK=\nAWS_REGION=us-east-1\n', credential: false },
      { text: 'AWS_REGION=us-east-1\n', credential: false },
      { text: 'AWS_BEARER_TOKEN_BEDROCK=a-key\nnonsense\n', credential: false },
    ];
    for (const { text, credential } of table) {
      // The input ends at the first question of the step: only which one it is matters here.
      const m = machine({ answers: [BOT, APP, ''] });
      place(m.files.agent, text);

      await runInit(m.deps);

      assert.equal(questions(m.asked).at(-1), credential ? 'keep-credential' : 'key', JSON.stringify(text));
    }
  });

  it('does not offer to keep a credential in a file others can read', LIMIT, async () => {
    const m = machine({ answers: [BOT, APP, ''] });
    place(m.files.agent, `AWS_BEARER_TOKEN_BEDROCK=${KEY}\n`, 0o640);

    await runInit(m.deps);

    assert.equal(questions(m.asked).at(-1), 'key');
  });

  it('asks for the key on a no and replaces the file, without offering the import', LIMIT, async () => {
    const setup = claudeSetup();
    const m = machine({
      answers: [BOT, APP, '', 'n', KEY, '', MODEL, '', ''],
      importClaude: setup.importClaude,
    });
    place(m.files.agent, 'AWS_ACCESS_KEY_ID=an-id\nAWS_SECRET_ACCESS_KEY=a-secret\n');

    const result = await runInit(m.deps);

    assert.deepEqual(result, {
      outcome: 'configured',
      files: [m.files.slack, m.files.agent, m.files.config],
    });
    assert.deepEqual(questions(m.asked).slice(3), [
      'keep-credential',
      'key',
      'region',
      'model',
      'project',
      'alias',
    ]);
    assert.equal(readFileSync(m.files.agent, 'utf8'), `AWS_BEARER_TOKEN_BEDROCK=${KEY}\n`);
    assert.equal(setup.reads(), 0, 'the Claude Code setup was read without a yes');
  });

  it(
    'offers the import where agent.env holds no credential, and asks only for what it does not name',
    LIMIT,
    async () => {
      const table: readonly {
        found: { key?: string; region?: string; model?: string };
        asks: readonly string[];
        typed: readonly string[];
      }[] = [
        { found: { region: 'eu-west-1' }, asks: ['key', 'model'], typed: [KEY, MODEL] },
        { found: { key: KEY }, asks: ['region', 'model'], typed: ['eu-west-1', MODEL] },
        { found: { model: MODEL, region: 'eu-west-1' }, asks: ['key'], typed: [KEY] },
        { found: { key: KEY, region: 'eu-west-1', model: MODEL }, asks: [], typed: [] },
        { found: {}, asks: ['key', 'region', 'model'], typed: [KEY, 'eu-west-1', MODEL] },
      ];
      for (const { found, asks, typed } of table) {
        let reads = 0;
        const m = machine({
          answers: [BOT, APP, '', 'y', ...typed, '', ''],
          importClaude: () => {
            reads += 1;
            return found;
          },
        });

        const result = await runInit(m.deps);

        const label = JSON.stringify(Object.keys(found));
        assert.equal(result.outcome, 'configured', label);
        assert.deepEqual(questions(m.asked).slice(3), ['import', ...asks, 'project', 'alias'], label);
        assert.equal(m.asked[3]?.fallback, 'n', label);
        assert.equal(reads, 1, label);
        assert.deepEqual(loadSecrets(m.files.agent), { AWS_BEARER_TOKEN_BEDROCK: KEY }, label);
        const { claude } = readConfigFile(m.files.config, { home: m.home }).agents;
        assert.deepEqual(claude, { model: MODEL, region: 'eu-west-1' }, label);
      }
    },
  );

  it('asks for everything on a no to the import, and never reads the Claude Code setup', LIMIT, async () => {
    const setup = claudeSetup();
    const m = machine({
      answers: [BOT, APP, '', '', KEY, '', MODEL, '', ''],
      importClaude: setup.importClaude,
    });

    const result = await runInit(m.deps);

    assert.equal(result.outcome, 'configured');
    assert.deepEqual(questions(m.asked).slice(3), ['import', 'key', 'region', 'model', 'project', 'alias']);
    assert.equal(setup.reads(), 0, 'the Claude Code setup was read without a yes');
    assert.equal(readFileSync(m.files.config, 'utf8'), configText({}));
  });

  it('does not offer an import that is not there', LIMIT, async () => {
    const m = machine({ answers: FRESH });

    await runInit(m.deps);

    assert.equal(count(m.asked, 'import'), 0);
  });

  it(
    'treats imported values the configuration or the secrets file would refuse as missing',
    LIMIT,
    async () => {
      const table: readonly unknown[] = [
        { key: `both "kinds" of 'quote'`, region: 'nowhere', model: 'two words' },
        { key: 'two\nlines', region: 'US-EAST-1', model: 'quoted"model' },
        { key: `line${LINE_SEPARATOR}separator`, region: '', model: '' },
        { key: '   ', region: ' us-east-1', model: 'back\\slash' },
        { key: '', region: 'us-east-1\n', model: 'tab\tbed' },
        // The terminal cuts white space from the ends of what is typed. Nothing cuts it from what
        // is imported, and a value that has it is not stored with it.
        { key: ` ${KEY} `, region: 'us-east-1 ', model: `${MODEL} ` },
        { key: `${KEY}\t`, region: '\tus-east-1', model: ` ${MODEL}` },
        // A key with a control character can never be used, and one with a NUL reaches no agent.
        { key: `stray${ESCAPE}[D`, region: 'nowhere', model: 'two words' },
        { key: `nul${NUL}inside`, region: 'nowhere', model: 'two words' },
        { key: 'tab\tinside', region: 'nowhere', model: 'two words' },
        { key: `delete${String.fromCharCode(0x7f)}inside`, region: 'nowhere', model: 'two words' },
        // Visible ASCII throughout, and still no line of the secrets file gives it back.
        { key: `"starts-with-one-and-holds-the-'other'`, region: 'nowhere', model: 'two words' },
        // A key is written in visible ASCII: a space, a character nobody sees and a letter of
        // another script are not part of one, and such a key works in no agent.
        { key: `zero${ZERO_WIDTH_SPACE}width`, region: 'nowhere', model: 'two words' },
        { key: `${String.fromCharCode(0xfeff)}marked`, region: 'nowhere', model: 'two words' },
        { key: 'two words', region: 'nowhere', model: 'two words' },
        { key: `selector${String.fromCharCode(0xfe0f)}`, region: 'nowhere', model: 'two words' },
        {
          key: `k${String.fromCharCode(0x43e)}y`,
          region: 'nowhere',
          model: `test-m${String.fromCharCode(0x43e)}del`,
        },
        { key: '', region: 'nowhere', model: `test-model${String.fromCharCode(0xfe0f)}` },
        // A region or a model id that holds a character nobody sees is refused by the configuration.
        { key: '', region: `us-east-1${ZERO_WIDTH_SPACE}`, model: `${MODEL}${ZERO_WIDTH_SPACE}` },
        { key: '', region: `${ZERO_WIDTH_SPACE}us-east-1`, model: `${ZERO_WIDTH_SPACE}${MODEL}` },
        // A soft hyphen and a word joiner; a byte order mark and a right-to-left override.
        {
          key: '',
          region: `us${String.fromCharCode(0xad)}-east-1`,
          model: `test${String.fromCharCode(0x2060)}-model`,
        },
        {
          key: '',
          region: `us-${String.fromCharCode(0xfeff)}east-1`,
          model: `test${String.fromCharCode(0x202e)}-model`,
        },
        { key: '', region: `us-east${LINE_SEPARATOR}-1`, model: `test${PARAGRAPH_SEPARATOR}model` },
        { key: 42, region: ['us-east-1'], model: { id: MODEL } },
        { key: null, region: null, model: null },
      ];
      for (const found of table) {
        const m = machine({
          answers: [BOT, APP, '', 'y', KEY, '', MODEL, '', ''],
          importClaude: () => found as { key?: string },
        });

        const result = await runInit(m.deps);

        const label = JSON.stringify(found);
        assert.equal(result.outcome, 'configured', label);
        assert.deepEqual(
          questions(m.asked).slice(3),
          ['import', 'key', 'region', 'model', 'project', 'alias'],
          label,
        );
        assert.deepEqual(loadSecrets(m.files.agent), { AWS_BEARER_TOKEN_BEDROCK: KEY }, label);
        assert.equal(readFileSync(m.files.config, 'utf8'), configText({}), label);
      }
    },
  );

  it('takes an import that throws or returns no object for one that found nothing', LIMIT, async () => {
    const imports: readonly (() => unknown)[] = [
      () => {
        throw new Error(`could not read, the key was ${KEY}`);
      },
      () => null,
      () => undefined,
      () => 'us-east-1',
      () => 42,
    ];
    for (const importClaude of imports) {
      const m = machine({
        answers: [BOT, APP, '', 'y', KEY, '', MODEL, '', ''],
        importClaude: importClaude as () => { key?: string },
      });

      const result = await runInit(m.deps);

      assert.equal(result.outcome, 'configured');
      assert.deepEqual(questions(m.asked).slice(3), ['import', 'key', 'region', 'model', 'project', 'alias']);
    }
  });

  it(
    'asks again for an empty key, and for a region or a model the configuration refuses',
    LIMIT,
    async () => {
      const m = machine({
        answers: [
          BOT,
          APP,
          '',
          '',
          KEY,
          'US-EAST-1',
          'mars',
          'ap-northeast-2',
          'two words',
          "it's",
          MODEL,
          '',
          '',
        ],
      });

      const result = await runInit(m.deps);

      assert.equal(result.outcome, 'configured');
      assert.deepEqual(
        ['key', 'region', 'model'].map((name) => count(m.asked, name)),
        [2, 3, 3],
      );
      const { claude } = readConfigFile(m.files.config, { home: m.home }).agents;
      assert.deepEqual(claude, { model: MODEL, region: 'ap-northeast-2' });
      // Each refusal says what is wrong with the answer, in one line of its own.
      const said = (words: RegExp): number => m.shown.filter((line) => words.test(line)).length;
      assert.deepEqual(
        [said(/값이 비어 있습니다/), said(/AWS 리전 이름이어야/), said(/모델 ID는 .* 한 낱말이어야/)],
        [1, 2, 2],
      );
    },
  );

  it(
    'asks again for a key that holds a space, a character nobody sees or a letter no key has, and stores nothing of it',
    LIMIT,
    async () => {
      const chr = (code: number): string => String.fromCodePoint(code);
      const SAYS = '키에 공백이나 보이지 않는 문자, 또는 키에 쓰이지 않는 문자가 섞여 있습니다.';
      const typed = [
        `${KEY}${ZERO_WIDTH_SPACE}`,
        `${ZERO_WIDTH_SPACE}${KEY}`,
        `${KEY.slice(0, 4)}${chr(0xfeff)}${KEY.slice(4)}`,
        'two words',
        `${KEY}${chr(0xfe0f)}`,
        `k${chr(0x43e)}y`,
        `${KEY}${ESCAPE}[D`,
      ];
      for (const answer of typed) {
        const m = machine({ answers: [BOT, APP, '', answer, KEY, '', MODEL, '', ''] });
        const result = await runInit(m.deps);
        const label = JSON.stringify(answer);
        assert.equal(result.outcome, 'configured', label);
        assert.equal(m.shown.filter((line) => line === SAYS).length, 1, label);
        assert.deepEqual(loadSecrets(m.files.agent), { AWS_BEARER_TOKEN_BEDROCK: KEY }, label);
      }
    },
  );

  it(
    'says of a refused region or model id that it holds a character nobody sees when it does, and its rule otherwise',
    LIMIT,
    async () => {
      const REGION_UNSEEN = '리전 이름에 제어 문자나 보이지 않는 문자가 섞여 있습니다.';
      const REGION_RULE = 'us-east-1 같은 AWS 리전 이름이어야 합니다.';
      const MODEL_UNSEEN = '모델 ID에 보이지 않는 문자나 영문·숫자·기호가 아닌 문자가 섞여 있습니다.';
      const MODEL_RULE = '모델 ID는 공백, 따옴표, 역슬래시가 없는 한 낱말이어야 합니다.';
      const chr = (code: number): string => String.fromCodePoint(code);
      const table: readonly { question: 'region' | 'model'; what: string; typed: string; says: string }[] = [
        {
          question: 'model',
          what: 'a zero-width space left by a paste',
          typed: `${MODEL}${chr(0x200b)}`,
          says: MODEL_UNSEEN,
        },
        {
          question: 'model',
          what: 'a zero-width space in front',
          typed: `${chr(0x200b)}${MODEL}`,
          says: MODEL_UNSEEN,
        },
        {
          question: 'model',
          what: 'a word joiner inside',
          typed: `test${chr(0x2060)}-model`,
          says: MODEL_UNSEEN,
        },
        { question: 'model', what: 'a soft hyphen', typed: `test${chr(0xad)}model`, says: MODEL_UNSEEN },
        {
          question: 'model',
          what: 'a byte order mark inside',
          typed: `test${chr(0xfeff)}-model`,
          says: MODEL_UNSEEN,
        },
        {
          question: 'model',
          what: 'a right-to-left override',
          typed: `test${chr(0x202e)}-model`,
          says: MODEL_UNSEEN,
        },
        { question: 'model', what: 'a tab inside', typed: 'test\t-model', says: MODEL_UNSEEN },
        {
          question: 'model',
          what: 'the escape sequence of an arrow key',
          typed: `${MODEL}${ESCAPE}[D`,
          says: MODEL_UNSEEN,
        },
        {
          question: 'model',
          what: 'a line separator inside',
          typed: `test${LINE_SEPARATOR}model`,
          says: MODEL_UNSEEN,
        },
        {
          question: 'model',
          what: 'a paragraph separator inside',
          typed: `test${PARAGRAPH_SEPARATOR}model`,
          says: MODEL_UNSEEN,
        },
        // The line names what the person cannot see, also in an id that breaks the rule in plain sight.
        {
          question: 'model',
          what: 'such a character in an id of two words',
          typed: `two words${chr(0x200b)}`,
          says: MODEL_UNSEEN,
        },
        { question: 'model', what: 'two words', typed: 'two words', says: MODEL_RULE },
        { question: 'model', what: 'a quote', typed: 'quoted"model', says: MODEL_RULE },
        { question: 'model', what: 'a backslash', typed: 'back\\slash', says: MODEL_RULE },
        // An id is written in ASCII: whatever else stands in it, seen or not, is named as that.
        { question: 'model', what: 'a no-break space', typed: `test${chr(0xa0)}model`, says: MODEL_UNSEEN },
        {
          question: 'model',
          what: 'a variation selector',
          typed: `${MODEL}${chr(0xfe0f)}`,
          says: MODEL_UNSEEN,
        },
        { question: 'model', what: 'a Hangul filler', typed: `test${chr(0x3164)}-model`, says: MODEL_UNSEEN },
        {
          question: 'model',
          what: 'a Cyrillic letter that looks like a Latin one',
          typed: `test-m${chr(0x43e)}del`,
          says: MODEL_UNSEEN,
        },
        {
          question: 'region',
          what: 'a zero-width space left by a paste',
          typed: `us-east-1${chr(0x200b)}`,
          says: REGION_UNSEEN,
        },
        {
          question: 'region',
          what: 'a zero-width space in front',
          typed: `${chr(0x200b)}us-east-1`,
          says: REGION_UNSEEN,
        },
        { question: 'region', what: 'a soft hyphen', typed: `us${chr(0xad)}-east-1`, says: REGION_UNSEEN },
        {
          question: 'region',
          what: 'a byte order mark inside',
          typed: `us-${chr(0xfeff)}east-1`,
          says: REGION_UNSEEN,
        },
        {
          question: 'region',
          what: 'a left-to-right mark inside',
          typed: `us-east${chr(0x200e)}-1`,
          says: REGION_UNSEEN,
        },
        { question: 'region', what: 'a tab inside', typed: 'us-east\t-1', says: REGION_UNSEEN },
        {
          question: 'region',
          what: 'the escape sequence of an arrow key',
          typed: `us-east-1${ESCAPE}[D`,
          says: REGION_UNSEEN,
        },
        {
          question: 'region',
          what: 'a line separator inside',
          typed: `us-east${LINE_SEPARATOR}-1`,
          says: REGION_UNSEEN,
        },
        {
          question: 'region',
          what: 'such a character in a name that is no region',
          typed: `mars${chr(0x200b)}`,
          says: REGION_UNSEEN,
        },
        { question: 'region', what: 'a name that is no region', typed: 'mars', says: REGION_RULE },
        { question: 'region', what: 'a region in capital letters', typed: 'US-EAST-1', says: REGION_RULE },
        { question: 'region', what: 'a region with a space inside', typed: 'us east 1', says: REGION_RULE },
      ];
      for (const { question, what, typed, says } of table) {
        const label = `${question}: ${what}`;
        const answers =
          question === 'region'
            ? [BOT, APP, '', KEY, typed, 'ap-northeast-2', MODEL, '', '']
            : [BOT, APP, '', KEY, 'ap-northeast-2', typed, MODEL, '', ''];
        const m = machine({ answers });

        const result = await runInit(m.deps);

        assert.equal(result.outcome, 'configured', label);
        assert.equal(count(m.asked, question), 2, label);
        // One line says why, and it is the only thing said between the two times the question is asked.
        const asks = question === 'region' ? /AWS 리전:/ : /모델 ID:/;
        const between = m.shown.slice(
          m.shown.findIndex((line) => asks.test(line)) + 1,
          m.shown.findLastIndex((line) => asks.test(line)),
        );
        assert.deepEqual(between, [says], label);
        const { claude } = readConfigFile(m.files.config, { home: m.home }).agents;
        assert.deepEqual(claude, { model: MODEL, region: 'ap-northeast-2' }, label);
      }
    },
  );

  it('refuses at the question a key the secrets file could not give back', LIMIT, async () => {
    // Written in visible ASCII, as a key is: it starts with one kind of quote and holds the
    // other, so the file is all that refuses it.
    const unstorable = `"starts-with-one-and-holds-the-'other'`;
    assert.equal(secretLine('AWS_BEARER_TOKEN_BEDROCK', unstorable), undefined);
    const m = machine({ answers: [BOT, APP, '', unstorable, KEY, '', MODEL, '', ''] });

    const result = await runInit(m.deps);

    assert.equal(result.outcome, 'configured');
    assert.equal(count(m.asked, 'key'), 2);
    assert.deepEqual(loadSecrets(m.files.agent), { AWS_BEARER_TOKEN_BEDROCK: KEY });
    // One line says why, and it speaks of the file, not of the characters of a key.
    const between = m.shown.slice(
      m.shown.findIndex((line) => /API 키/.test(line)) + 1,
      m.shown.findLastIndex((line) => /API 키/.test(line)),
    );
    assert.deepEqual(between, ['이 값에는 파일에 저장할 수 없는 문자가 있습니다.']);
  });

  it('decides which text may become the key that every agent process is handed', LIMIT, async () => {
    // Nothing typed for the key is shown, and nothing judges it before it is stored: what is
    // refused here is all that keeps a key that can never work out of agent.env.
    const NOT_IN_A_KEY = /^키에 공백이나 보이지 않는 문자, 또는 키에 쓰이지 않는 문자가 섞여 있습니다\.$/;
    /** The visible ASCII characters, from the first to the last of them. */
    const VISIBLE = Array.from({ length: 0x7e - 0x21 + 1 }, (_, index) => String.fromCharCode(0x21 + index));
    const table: readonly { what: string; typed: string; refused?: RegExp }[] = [
      { what: 'a key', typed: KEY },
      { what: 'a key that needs quotes', typed: `it's#one$two\\three` },
      { what: 'every visible ASCII character', typed: VISIBLE.join('') },
      { what: 'nothing', typed: '', refused: /값이 비어 있습니다/ },
      { what: 'a bot token', typed: OTHER_BOT, refused: /Slack 토큰은 Bedrock 키로 쓸 수 없습니다/ },
      { what: 'an app token', typed: OTHER_APP, refused: /Slack 토큰은 Bedrock 키로 쓸 수 없습니다/ },
      { what: 'an arrow key behind the key', typed: `${KEY}${ESCAPE}[D`, refused: NOT_IN_A_KEY },
      {
        what: 'Ctrl-U between a mistyped key and the key',
        typed: `mistyped${String.fromCharCode(21)}${KEY}`,
        refused: NOT_IN_A_KEY,
      },
      { what: 'a tab inside', typed: `${KEY.slice(0, 5)}\t${KEY.slice(5)}`, refused: NOT_IN_A_KEY },
      { what: 'a NUL', typed: `${KEY}${NUL}x`, refused: NOT_IN_A_KEY },
      {
        what: 'a delete character, the first one behind the visible ones',
        typed: `${KEY}${String.fromCharCode(0x7f)}x`,
        refused: NOT_IN_A_KEY,
      },
      {
        what: 'a control character of the upper range',
        typed: `${KEY}${String.fromCharCode(0x9b)}x`,
        refused: NOT_IN_A_KEY,
      },
      // A key is written in visible ASCII: a space inside, and whatever lies beyond ASCII, seen
      // or not, is no part of one.
      { what: 'two words', typed: 'two words', refused: NOT_IN_A_KEY },
      { what: 'both kinds of quote and spaces', typed: `both "kinds" of 'quote'`, refused: NOT_IN_A_KEY },
      { what: 'a line separator', typed: `line${LINE_SEPARATOR}separator`, refused: NOT_IN_A_KEY },
      { what: 'half of a character', typed: `half${String.fromCharCode(0xd83d)}pair`, refused: NOT_IN_A_KEY },
      { what: 'a no-break space', typed: `no-break${String.fromCharCode(0xa0)}space`, refused: NOT_IN_A_KEY },
      {
        what: 'Hangul',
        typed: `${String.fromCharCode(0xd55c)}${String.fromCharCode(0xae00)}`,
        refused: NOT_IN_A_KEY,
      },
      { what: 'a zero-width space', typed: `${KEY}${ZERO_WIDTH_SPACE}`, refused: NOT_IN_A_KEY },
    ];
    for (const { what, typed, refused } of table) {
      const m = machine({
        answers: [BOT, APP, '', typed, ...(refused === undefined ? [] : [KEY]), '', MODEL, '', ''],
      });

      const result = await runInit(m.deps);

      assert.equal(result.outcome, 'configured', what);
      assert.equal(count(m.asked, 'key'), refused === undefined ? 1 : 2, what);
      const stored = refused === undefined ? typed : KEY;
      assert.deepEqual(loadSecrets(m.files.agent), { AWS_BEARER_TOKEN_BEDROCK: stored }, what);
      // One line says why, and it is the only thing said between the two questions for the key.
      const between = m.shown.slice(
        m.shown.findIndex((line) => /API 키/.test(line)) + 1,
        m.shown.findLastIndex((line) => /API 키/.test(line)),
      );
      assert.equal(between.length, refused === undefined ? 0 : 1, what);
      if (refused !== undefined) assert.match(between[0] ?? '', refused, what);
    }
  });

  it('stores a key that needs quotes so that the daemon reads the same key back', LIMIT, async () => {
    const keys: readonly string[] = [
      `it's-one`,
      'say"this"twice',
      '"starts-with-a-quote',
      `'starts-with-the-other`,
      'a=b#c$d\\e',
      `mixed"quotes'bare`,
      '#starts-like-a-comment',
    ];
    for (const key of keys) {
      const m = machine({ answers: [BOT, APP, '', key, '', MODEL, '', ''] });

      const result = await runInit(m.deps);

      assert.equal(result.outcome, 'configured', key);
      assert.deepEqual(loadSecrets(m.files.agent), { AWS_BEARER_TOKEN_BEDROCK: key }, key);
    }
  });
});

// ----------------------------------------------------------------------------- step 7

describe('runInit: step 7, project', () => {
  /** The answers up to the question for the directory. */
  const UNTIL_PROJECT: readonly string[] = [BOT, APP, '', KEY, '', MODEL];

  /** What the question for the directory offered, each time it was asked. */
  const offered = (m: Machine): (string | undefined)[] =>
    m.asked.filter((_, index) => questions(m.asked)[index] === 'project').map(({ fallback }) => fallback);

  it('creates the directory for the owner alone when it does not exist, and says so', LIMIT, async () => {
    const m = machine({ answers: [...UNTIL_PROJECT, '~/work/deep/first', ''] });

    const result = await runInit(m.deps);

    assert.equal(result.outcome, 'configured');
    assert.equal(modeOf(join(m.home, 'work', 'deep', 'first')), '700');
    // The directories it had to make on the way are the owner's alone as well.
    assert.deepEqual([modeOf(join(m.home, 'work')), modeOf(join(m.home, 'work', 'deep'))], ['700', '700']);
    assert.equal(existsSync(m.files.project), false);
    assert.equal(
      readFileSync(m.files.config, 'utf8'),
      configText({ alias: 'first', path: '~/work/deep/first' }),
    );
    assert.match(m.shown.join('\n'), /디렉터리를 만들었습니다/);
  });

  it('uses a directory that exists as it is', LIMIT, async () => {
    const m = machine({ answers: [...UNTIL_PROJECT, '~/mine', ''] });
    mkdirSync(join(m.home, 'mine'), { mode: 0o755 });
    chmodSync(join(m.home, 'mine'), 0o755);
    writeFileSync(join(m.home, 'mine', 'README.md'), 'mine\n');

    const result = await runInit(m.deps);

    assert.equal(result.outcome, 'configured');
    assert.equal(modeOf(join(m.home, 'mine')), '755');
    assert.deepEqual(readdirSync(join(m.home, 'mine')), ['README.md']);
    assert.equal(/디렉터리를 만들었습니다/.test(m.shown.join('\n')), false);
  });

  it('takes an absolute path outside the home directory', LIMIT, async () => {
    const elsewhere = join(newHome(), 'elsewhere');
    const m = machine({ answers: [...UNTIL_PROJECT, elsewhere, ''] });

    const result = await runInit(m.deps);

    assert.equal(result.outcome, 'configured');
    assert.equal(modeOf(elsewhere), '700');
    assert.equal(readConfigFile(m.files.config, { home: m.home }).projects.elsewhere?.path, elsewhere);
  });

  it('asks again for a path the configuration refuses, and creates nothing for it', LIMIT, async () => {
    const refused: readonly string[] = [
      'relative/path',
      '~',
      '~/',
      '/',
      '~other/project',
      '~/.ssh/project',
      '~/.config/slack-agent-bridge/project',
      '~/work/../project',
      '~/work/a*b',
    ];
    for (const path of refused) {
      const m = machine({ answers: [...UNTIL_PROJECT, path, '~/fine', ''] });
      const before = snapshot(m.home);

      const result = await runInit(m.deps);

      assert.equal(result.outcome, 'configured', path);
      assert.equal(count(m.asked, 'project'), 2, path);
      assert.equal(readFileSync(m.files.config, 'utf8'), configText({ alias: 'fine', path: '~/fine' }), path);
      // Nothing but the accepted directory and the setup itself appeared.
      const appeared = Object.keys(snapshot(m.home)).filter((entry) => !(entry in before));
      assert.deepEqual(
        appeared.filter((entry) => !entry.startsWith('.config') && entry !== 'fine'),
        [],
        path,
      );
    }
  });

  it(
    'asks again for a project directory whose path holds a character nobody sees, and makes no directory of that name',
    LIMIT,
    async () => {
      const SAYS = '경로에 제어 문자나 보이지 않는 문자가 섞여 있습니다.';
      const unseen = [
        ZERO_WIDTH_SPACE,
        String.fromCharCode(0xfeff),
        LINE_SEPARATOR,
        PARAGRAPH_SEPARATOR,
        ESCAPE,
      ];
      for (const character of unseen) {
        const m = machine({ answers: [...UNTIL_PROJECT, `~/agent${character}-scratch`, '', ''] });
        const result = await runInit(m.deps);
        const label = JSON.stringify(character);
        assert.equal(result.outcome, 'configured', label);
        assert.equal(m.shown.filter((line) => line === SAYS).length, 1, label);
        assert.deepEqual(
          readdirSync(m.home).filter((name) => name.startsWith('agent')),
          ['agent-scratch'],
          label,
        );
      }
    },
  );

  it(
    'asks again for a directory the bridge refuses, in the words of the bridge, and creates nothing there',
    LIMIT,
    async () => {
      // The configuration judges a path as it is written, the bridge by where it really is. The
      // two differ where the home directory is reached through a link: a place the bridge
      // refuses can be named there by its real path, and the configuration lets it through.
      const table: readonly {
        what: string;
        answer(real: string, above: string): string;
        says: RegExp;
        mustNotExist?: string;
      }[] = [
        {
          what: 'below a protected path',
          answer: (real) => join(real, '.ssh', 'new'),
          says: /보호된 경로는 작업 디렉터리로 쓸 수 없습니다/,
          mustNotExist: '.ssh/new',
        },
        { what: 'the home directory', answer: (real) => real, says: /홈 디렉터리나 그 위의 디렉터리는/ },
        {
          what: 'above the home directory',
          answer: (_real, above) => above,
          says: /홈 디렉터리나 그 위의 디렉터리는/,
        },
        {
          what: 'around the directories of the bridge',
          answer: (real) => join(real, '.config'),
          says: /브리지의 설정·상태 디렉터리를 포함하는 경로/,
        },
        { what: 'a file', answer: (real) => join(real, 'notes.txt'), says: /없거나 디렉터리가 아닙니다/ },
        {
          what: 'below a file',
          answer: (real) => join(real, 'notes.txt', 'below'),
          says: /디렉터리를 만들지 못했습니다 \(ENOTDIR\)/,
        },
      ];
      for (const { what, answer, says, mustNotExist } of table) {
        // The real home directory stands in a directory of its own, so that what is above it
        // is this test's as well.
        const above = newHome();
        const real = join(above, 'home');
        mkdirSync(real);
        const home = join(newHome(), 'home');
        symlinkSync(real, home);
        const m = machine({
          home,
          answers: [...UNTIL_PROJECT, answer(real, above), join(real, 'fine'), ''],
        });
        mkdirSync(join(real, '.ssh'));
        writeFileSync(join(real, 'notes.txt'), 'notes\n');

        const result = await runInit(m.deps);

        assert.equal(result.outcome, 'configured', what);
        assert.equal(count(m.asked, 'project'), 2, what);
        assert.match(m.shown.join('\n'), says, what);
        assert.deepEqual(readdirSync(join(real, '.ssh')), [], what);
        assert.deepEqual(readdirSync(above), ['home'], what);
        if (mustNotExist !== undefined) assert.equal(existsSync(join(real, mustNotExist)), false, what);
        assert.equal(readFileSync(join(real, 'notes.txt'), 'utf8'), 'notes\n', what);
        assert.equal(modeOf(join(real, 'fine')), '700', what);
      }
    },
  );

  it(
    'asks again for a path that goes through a symbolic link, wherever the link leads, and creates nothing behind it',
    LIMIT,
    async () => {
      const table: readonly { answer: string; mustNotExist?: string }[] = [
        { answer: '~/links/keys/new', mustNotExist: '.ssh/new' },
        { answer: '~/links/home' },
        { answer: '~/links/above' },
        { answer: '~/links/conf' },
        { answer: '~/links/plain' },
        { answer: '~/links/plain/new', mustNotExist: 'plain/new' },
        { answer: '~/links/nowhere', mustNotExist: 'missing' },
        { answer: '~/links/nowhere/new', mustNotExist: 'missing' },
      ];
      for (const { answer, mustNotExist } of table) {
        // The home directory stands in a directory of its own, so that what is above it is
        // this test's as well.
        const above = newHome();
        const home = join(above, 'home');
        mkdirSync(home);
        const m = machine({ home, answers: [...UNTIL_PROJECT, answer, '~/fine', ''] });
        mkdirSync(join(home, 'links'));
        mkdirSync(join(home, '.ssh'));
        mkdirSync(join(home, '.config'));
        mkdirSync(join(home, 'plain'));
        symlinkSync(join(home, '.ssh'), join(home, 'links', 'keys'));
        symlinkSync(home, join(home, 'links', 'home'));
        symlinkSync(join(home, '.config'), join(home, 'links', 'conf'));
        symlinkSync(above, join(home, 'links', 'above'));
        symlinkSync(join(home, 'plain'), join(home, 'links', 'plain'));
        symlinkSync(join(home, 'missing'), join(home, 'links', 'nowhere'));

        const result = await runInit(m.deps);

        assert.equal(result.outcome, 'configured', answer);
        assert.equal(count(m.asked, 'project'), 2, answer);
        assert.equal(
          m.shown.filter(
            (line) => line === '프로젝트 디렉터리의 경로가 심볼릭 링크를 거칩니다. 실제 경로를 적어 주세요.',
          ).length,
          1,
          answer,
        );
        assert.deepEqual(readdirSync(join(home, '.ssh')), [], answer);
        assert.deepEqual(readdirSync(join(home, 'plain')), [], answer);
        assert.deepEqual(readdirSync(above), ['home'], answer);
        if (mustNotExist !== undefined) assert.equal(existsSync(join(home, mustNotExist)), false, answer);
        assert.equal(
          readFileSync(m.files.config, 'utf8'),
          configText({ alias: 'fine', path: '~/fine' }),
          answer,
        );
      }
    },
  );

  it(
    'takes no path that begins with ~ where the home directory is reached through a link',
    LIMIT,
    async () => {
      const real = newHome();
      const home = join(newHome(), 'home');
      symlinkSync(real, home);
      const m = machine({ home, answers: [...UNTIL_PROJECT, '~/work', '', ''] });

      const result = await runInit(m.deps);

      assert.equal(result.outcome, 'configured');
      assert.equal(count(m.asked, 'project'), 2);
      assert.match(m.shown.join('\n'), /프로젝트 디렉터리의 경로가 심볼릭 링크를 거칩니다/);
      assert.equal(existsSync(join(real, 'work')), false);
      // Both times the question offered the directory by the path the bridge takes.
      assert.deepEqual(offered(m), [join(real, 'agent-scratch'), join(real, 'agent-scratch')]);
      const config = readConfigFile(m.files.config, { home });
      assert.equal(config.projects['agent-scratch']?.path, join(real, 'agent-scratch'));
    },
  );

  it(
    'offers ~/agent-scratch also where the bridge takes it by no path, and says why at the answer',
    LIMIT,
    async () => {
      // The home directory is a real place, and a link stands where the default goes.
      const m = machine({ answers: [...UNTIL_PROJECT, '', '~/fine', ''] });
      mkdirSync(join(m.home, 'elsewhere'));
      symlinkSync(join(m.home, 'elsewhere'), m.files.project);

      const result = await runInit(m.deps);

      assert.equal(result.outcome, 'configured');
      assert.deepEqual(offered(m), ['~/agent-scratch', '~/agent-scratch']);
      assert.match(m.shown.join('\n'), /프로젝트 디렉터리의 경로가 심볼릭 링크를 거칩니다/);
      assert.deepEqual(readdirSync(join(m.home, 'elsewhere')), []);
      assert.equal(readFileSync(m.files.config, 'utf8'), configText({ alias: 'fine', path: '~/fine' }));
    },
  );

  it('says why when the directory cannot be created, and asks again', LIMIT, async (t) => {
    if (process.getuid?.() === 0) {
      t.skip('the superuser can write into any directory');
      return;
    }
    const m = machine({ answers: [...UNTIL_PROJECT, '~/locked/project', '~/fine', ''] });
    mkdirSync(join(m.home, 'locked'), { mode: 0o500 });

    const result = await runInit(m.deps);

    assert.equal(result.outcome, 'configured');
    assert.equal(count(m.asked, 'project'), 2);
    assert.match(m.shown.join('\n'), /디렉터리를 만들지 못했습니다 \(EACCES\)/);
    assert.deepEqual(readdirSync(join(m.home, 'locked')), []);
  });
});

describe('runInit: step 7, the alias of the project', () => {
  const QUESTION = '첫 프로젝트의 별칭 (Slack에서 이 프로젝트를 부르는 이름):';
  const RULE =
    '별칭은 영문 소문자나 숫자로 시작하고 영문 소문자, 숫자, -, _만 쓸 수 있습니다. ' +
    '숫자만으로 된 이름과 다음 낱말은 쓸 수 없습니다: ' +
    'claude, codex, ask, auto, http, https, ftp, file, mailto, ws, wss, ssh, git, localhost';
  const UNSEEN = '별칭에 제어 문자나 보이지 않는 문자가 섞여 있습니다.';

  /** The answers up to the question for the alias, with that answer for the directory. */
  const withDirectory = (directory: string): string[] => [BOT, APP, '', KEY, '', MODEL, directory];

  /** What was said between the first and the last time the alias was asked for. */
  const betweenAliasQuestions = (m: Machine): string[] =>
    m.shown.slice(
      m.shown.findIndex((line) => line.startsWith(QUESTION)) + 1,
      m.shown.findLastIndex((line) => line.startsWith(QUESTION)),
    );

  /** What `config.json` says of its projects: the aliases, the default one and the paths as they are written. */
  function projectsOf(m: Machine): { aliases: string[]; defaultAlias: unknown; paths: unknown[] } {
    const json = JSON.parse(readFileSync(m.files.config, 'utf8'));
    return {
      aliases: Object.keys(json.projects),
      defaultAlias: json.defaults.project,
      paths: Object.values(json.projects).map((project) => (project as { path?: unknown }).path),
    };
  }

  it(
    'asks for the alias once the directory is accepted, and offers the last name of the directory as an alias',
    LIMIT,
    async () => {
      const elsewhere = join(newHome(), 'Else Where');
      const table: readonly { directory: string; alias: string }[] = [
        // Enter: the directory `init` offers.
        { directory: '', alias: 'agent-scratch' },
        { directory: '~/bookmarks', alias: 'bookmarks' },
        { directory: '~/work/My Repo', alias: 'my-repo' },
        { directory: '~/.dotfiles', alias: 'dotfiles' },
        { directory: '~/work/repo.git/', alias: 'repo-git' },
        { directory: '~/foo_bar', alias: 'foo_bar' },
        { directory: elsewhere, alias: 'else-where' },
      ];
      for (const { directory, alias } of table) {
        const m = machine({ answers: [...withDirectory(directory), ''] });

        const result = await runInit(m.deps);

        const label = JSON.stringify(directory);
        assert.equal(result.outcome, 'configured', label);
        assert.deepEqual(questions(m.asked).slice(-2), ['project', 'alias'], label);
        assert.deepEqual(m.asked.at(-1), { question: QUESTION, secret: false, fallback: alias }, label);
        // Enter takes it: the project stands under that alias, and it is the default project.
        const path = directory === '' ? '~/agent-scratch' : directory;
        assert.equal(readFileSync(m.files.config, 'utf8'), configText({ alias, path }), label);
        const config = readConfigFile(m.files.config, { home: m.home });
        assert.deepEqual(Object.keys(config.projects), [alias], label);
        assert.equal(config.defaults.project, alias, label);
      }
    },
  );

  it('calls nothing "scratch": the directory it offers gets the alias of its own name', LIMIT, async () => {
    const m = machine({ answers: FRESH });

    await runInit(m.deps);

    assert.deepEqual(projectsOf(m), {
      aliases: ['agent-scratch'],
      defaultAlias: 'agent-scratch',
      paths: ['~/agent-scratch'],
    });
    assert.equal(/\bscratch\b/.test(m.shown.join('\n').replaceAll('agent-scratch', '')), false);
  });

  it('takes another alias that is typed in place of the one it offers', LIMIT, async () => {
    // What the configuration takes as an alias is taken here, also a name every object has.
    for (const typed of ['bm', 'x-', '9lives', 'my_notes', '2024-site', 'constructor', 'scratch']) {
      const m = machine({ answers: [...withDirectory('~/bookmarks'), typed] });

      const result = await runInit(m.deps);

      assert.equal(result.outcome, 'configured', typed);
      assert.equal(m.asked.at(-1)?.fallback, 'bookmarks', typed);
      assert.equal(count(m.asked, 'alias'), 1, typed);
      assert.equal(
        readFileSync(m.files.config, 'utf8'),
        configText({ alias: typed, path: '~/bookmarks' }),
        typed,
      );
      const config = readConfigFile(m.files.config, { home: m.home });
      assert.deepEqual(Object.keys(config.projects), [typed], typed);
      assert.equal(config.defaults.project, typed, typed);
    }
  });

  it('offers no alias where the directory has none, and asks again for an empty answer', LIMIT, async () => {
    const table: readonly { directory: string; what: string }[] = [
      { directory: '~/2024', what: 'a name of digits only' },
      { directory: '~/auto', what: 'a reserved word' },
      { directory: '~/work/Claude', what: 'a reserved word in another case' },
      { directory: '~/git', what: 'a word ordinary text puts before a colon' },
      { directory: '~/북마크', what: 'a name in another script' },
      // Offered, a name that is shaped like a token would be shown: `init` shows no token.
      { directory: `~/${OTHER_BOT}`, what: 'a name that is shaped like a token' },
    ];
    for (const { directory, what } of table) {
      const m = machine({ answers: [...withDirectory(directory), '', 'named'] });

      const result = await runInit(m.deps);

      assert.equal(result.outcome, 'configured', what);
      assert.deepEqual(
        m.asked.slice(-2),
        [
          { question: QUESTION, secret: false, fallback: undefined },
          { question: QUESTION, secret: false, fallback: undefined },
        ],
        what,
      );
      assert.deepEqual(betweenAliasQuestions(m), [RULE], what);
      assert.deepEqual(
        projectsOf(m),
        { aliases: ['named'], defaultAlias: 'named', paths: [directory] },
        what,
      );
      assert.equal(m.shown.join('\n').includes(OTHER_BOT), false, what);
    }
  });

  it(
    'offers no alias that is made of the key of the conversation, not even a part of it: what is offered is shown',
    LIMIT,
    async () => {
      // A directory that carries the name of the key. The alias such a name would get is the key
      // as it is, the key in lower case, its first forty characters, or the key with its other
      // signs as dashes: each would show the key, or a part of it, at the question.
      const keys: readonly string[] = [
        'zxqvjkwb-hgfpdmqq',
        'zxqvjkwb-hgfpdmqq-jkwbzxqv-dmqqhgfp-wbzxqvjk-qqhgfpdm',
        'ZxqvJkwb-HgfpDmqq',
        'ZXQV.jkwb+hgfp=dmqq',
      ];
      for (const key of keys) {
        const m = machine({ answers: [BOT, APP, '', key, '', MODEL, `~/work/${key}`, 'named'] });

        const result = await runInit(m.deps);

        assert.equal(result.outcome, 'configured', key);
        assert.deepEqual(m.asked.at(-1), { question: QUESTION, secret: false, fallback: undefined }, key);
        const shown = m.shown.join('\n').toLowerCase();
        assert.equal(shown.includes(key.toLowerCase().slice(0, 8)), false, key);
        assert.deepEqual(
          projectsOf(m),
          { aliases: ['named'], defaultAlias: 'named', paths: [`~/work/${key}`] },
          key,
        );
      }
    },
  );

  it(
    'asks again for an answer the configuration would refuse as an alias, and says the rule of an alias',
    LIMIT,
    async () => {
      const refused: readonly string[] = [
        'Bookmarks',
        'my project',
        '-web',
        '_web',
        'web.site',
        'wéb',
        'web/site',
        '북마크',
        '2024',
        '0',
        'auto',
        'claude',
        'codex',
        'ask',
        'git',
        'https',
        'localhost',
        '__proto__',
      ];
      for (const typed of refused) {
        const m = machine({ answers: [...withDirectory('~/bookmarks'), typed, ''] });

        const result = await runInit(m.deps);

        assert.equal(result.outcome, 'configured', typed);
        assert.equal(count(m.asked, 'alias'), 2, typed);
        // One line says why, and it is the only thing said between the two questions for the alias.
        assert.deepEqual(betweenAliasQuestions(m), [RULE], typed);
        assert.deepEqual(
          projectsOf(m),
          { aliases: ['bookmarks'], defaultAlias: 'bookmarks', paths: ['~/bookmarks'] },
          typed,
        );
      }
    },
  );

  it(
    'says of a refused alias that it holds a character nobody sees when it does, and the rule of an alias otherwise',
    LIMIT,
    async () => {
      const chr = (code: number): string => String.fromCodePoint(code);
      const table: readonly { what: string; typed: string; says: string }[] = [
        { what: 'a zero-width space left by a paste', typed: `bookmarks${ZERO_WIDTH_SPACE}`, says: UNSEEN },
        { what: 'a zero-width space in front', typed: `${ZERO_WIDTH_SPACE}bookmarks`, says: UNSEEN },
        { what: 'a soft hyphen', typed: `book${chr(0xad)}marks`, says: UNSEEN },
        { what: 'a byte order mark inside', typed: `book${chr(0xfeff)}marks`, says: UNSEEN },
        { what: 'a right-to-left override', typed: `bookmarks${chr(0x202e)}skram`, says: UNSEEN },
        { what: 'a tab inside', typed: 'book\tmarks', says: UNSEEN },
        { what: 'the escape sequence of an arrow key', typed: `bookmarks${ESCAPE}[D`, says: UNSEEN },
        { what: 'a line separator inside', typed: `book${LINE_SEPARATOR}marks`, says: UNSEEN },
        { what: 'a paragraph separator inside', typed: `book${PARAGRAPH_SEPARATOR}marks`, says: UNSEEN },
        // The line names what the person cannot see, also in an alias that breaks the rule in plain sight.
        {
          what: 'such a character in a name in capitals',
          typed: `Book Marks${ZERO_WIDTH_SPACE}`,
          says: UNSEEN,
        },
        { what: 'such a character behind a reserved word', typed: `auto${ZERO_WIDTH_SPACE}`, says: UNSEEN },
        { what: 'a name in capitals', typed: 'Book Marks', says: RULE },
        // A character that is seen and no alias holds is a matter of the rule.
        { what: 'a no-break space', typed: `book${chr(0xa0)}marks`, says: RULE },
        { what: 'an emoji that is made without a joiner', typed: `bookmarks${chr(0x1f44d)}`, says: RULE },
      ];
      for (const { what, typed, says } of table) {
        const m = machine({ answers: [...withDirectory('~/bookmarks'), typed, 'bm'] });

        const result = await runInit(m.deps);

        assert.equal(result.outcome, 'configured', what);
        assert.equal(count(m.asked, 'alias'), 2, what);
        assert.deepEqual(betweenAliasQuestions(m), [says], what);
        assert.deepEqual(
          projectsOf(m),
          { aliases: ['bm'], defaultAlias: 'bm', paths: ['~/bookmarks'] },
          what,
        );
      }
    },
  );

  it(
    'says the rule of an alias, and of a character nobody sees in one, in the words of the project command',
    LIMIT,
    async () => {
      const m = machine({
        answers: [...withDirectory('~/bookmarks'), 'Not An Alias', `bookmarks${ZERO_WIDTH_SPACE}`, ''],
      });
      assert.equal((await runInit(m.deps)).outcome, 'configured');
      assert.deepEqual(
        betweenAliasQuestions(m).filter((line) => !line.startsWith(QUESTION)),
        [RULE, UNSEEN],
      );
      mkdirSync(join(m.home, 'notes'));
      const deps = { home: m.home, cwd: () => m.home };

      assert.deepEqual(addProject(deps, 'notes', 'Not An Alias'), { outcome: 'refused', lines: [RULE] });
      assert.deepEqual(addProject(deps, 'notes', `notes${ZERO_WIDTH_SPACE}`), {
        outcome: 'refused',
        lines: [UNSEEN],
      });
    },
  );
});

// ----------------------------------------------------------------------------- step 8

describe('runInit: step 8, write', () => {
  /** A directory with something in it: nothing can be renamed over it. */
  function block(path: string): void {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'in the way'), 'x');
  }

  const temporaries = (files: Files): string[] =>
    readdirSync(files.dir).filter((name) => name.endsWith('.tmp'));

  /**
   * A pairing during which something happens to the machine. Step 1 has looked at the
   * configuration directory by then, so it is step 8 that finds what was done.
   */
  const meanwhile =
    (change: () => void): InitDeps['pair'] =>
    async (_tokens, _expected, _signal, listening) => {
      listening();
      change();
      return { userId: OWNER };
    };

  it(
    'prepares every file before the first takes its place: one that cannot be prepared changes nothing',
    LIMIT,
    async () => {
      // Whichever of the three cannot be written under its temporary name, no file has moved yet.
      for (const name of ['slack.env', 'agent.env', 'config.json']) {
        const m = machine({ answers: FRESH, force: true });
        place(m.files.config, OLD_CONFIG);
        block(join(m.files.dir, `${name}.tmp`));
        mkdirSync(m.files.project);
        const before = snapshot(m.home);

        const result = await runInit(m.deps);

        assert.deepEqual(result, { outcome: 'failed' }, name);
        assert.deepEqual(snapshot(m.home), before, name);
        assert.match(m.shown.join('\n'), /설정 파일을 쓰지 못했습니다/, name);
        assert.match(m.shown.at(-1) ?? '', /설정 파일은 쓰지 않았습니다/, name);
      }
    },
  );

  it('writes nothing when the old configuration cannot be moved aside', LIMIT, async () => {
    const m = machine({ answers: FRESH, force: true });
    place(m.files.config, OLD_CONFIG);
    block(m.files.backup);
    mkdirSync(m.files.project);
    const before = snapshot(m.home);

    const result = await runInit(m.deps);

    assert.deepEqual(result, { outcome: 'failed' });
    assert.deepEqual(snapshot(m.home), before);
    assert.match(m.shown.at(-1) ?? '', /설정 파일은 쓰지 않았습니다/);
  });

  it('puts the old configuration back when the first file cannot take its place', LIMIT, async () => {
    const m = machine({
      answers: FRESH,
      force: true,
      pair: meanwhile(() => block(m.files.slack)),
    });
    place(m.files.config, OLD_CONFIG);
    mkdirSync(m.files.project);
    const before = snapshot(m.home);

    const result = await runInit(m.deps);

    assert.deepEqual(result, { outcome: 'failed' });
    assert.equal(m.unasked(), 0);
    assert.match(m.shown.join('\n'), /설정 파일을 쓰지 못했습니다/);
    assert.match(m.shown.at(-1) ?? '', /설정 파일은 쓰지 않았습니다/);
    // But for what came to stand in the way, the machine is as it was.
    rmSync(m.files.slack, { recursive: true });
    assert.deepEqual(snapshot(m.home), before);
  });

  it('leaves no config.json beside new secrets when a later file cannot take its place', LIMIT, async () => {
    for (const force of [false, true]) {
      const m = machine({
        answers: FRESH,
        force,
        pair: meanwhile(() => block(m.files.agent)),
      });
      if (force) place(m.files.config, OLD_CONFIG);

      const result = await runInit(m.deps);

      const label = `force=${force}`;
      assert.deepEqual(result, { outcome: 'failed' }, label);
      assert.equal(m.unasked(), 0, label);
      // The new tokens are in place, so nothing may pass for a finished setup.
      assert.deepEqual(loadSecrets(m.files.slack), { SLACK_BOT_TOKEN: BOT, SLACK_APP_TOKEN: APP }, label);
      assert.equal(existsSync(m.files.config), false, label);
      assert.equal(existsSync(m.files.backup), force, label);
      if (force) assert.equal(readFileSync(m.files.backup, 'utf8'), OLD_CONFIG, label);
      assert.deepEqual(temporaries(m.files), [], label);
      // Where a configuration was written over, a line says where it is now.
      assert.deepEqual(
        m.shown.slice(force ? -3 : -2),
        [
          '설정이 끝나지 않았습니다.',
          ...(force ? ['이전 설정은 config.json.bak에 있고, config.json은 없습니다.'] : []),
          'init을 다시 실행하세요.',
        ],
        label,
      );
      assert.equal(/doctor/.test(m.shown.join('\n')), false, label);
    }
  });

  it('replaces a temporary file that a run that died left behind', LIMIT, async () => {
    const m = machine({ answers: FRESH });
    place(`${m.files.slack}.tmp`, 'left behind', 0o644);
    place(`${m.files.config}.tmp`, 'left behind', 0o644);

    const result = await runInit(m.deps);

    assert.equal(result.outcome, 'configured');
    assert.deepEqual(readdirSync(m.files.dir).sort(), ['agent.env', 'config.json', 'slack.env']);
    assert.equal(modeOf(m.files.slack), '600');
    assert.equal(readFileSync(m.files.config, 'utf8'), configText({}));
  });

  it('closes a configuration directory that was open to others', LIMIT, async () => {
    const m = machine({ answers: FRESH });
    mkdirSync(m.files.dir, { recursive: true });
    chmodSync(m.files.dir, 0o755);

    await runInit(m.deps);

    assert.equal(modeOf(m.files.dir), '700');
  });

  it(
    'writes into a directory only the owner can enter, whatever became of it while the person was answering',
    LIMIT,
    async () => {
      // What step 1 found is minutes old when the files are written.
      const changes: readonly { what: string; change(files: Files): void }[] = [
        { what: 'opened to others', change: (files) => chmodSync(files.dir, 0o755) },
        { what: 'removed', change: (files) => rmSync(files.dir, { recursive: true }) },
      ];
      for (const { what, change } of changes) {
        const m = machine({ answers: FRESH, pair: meanwhile(() => change(m.files)) });

        const result = await runInit(m.deps);

        assert.equal(result.outcome, 'configured', what);
        assert.equal(modeOf(m.files.dir), '700', what);
        assert.deepEqual(readdirSync(m.files.dir).sort(), ['agent.env', 'config.json', 'slack.env'], what);
      }
    },
  );

  it(
    'does not replace a configuration of Slack that appeared while the person was answering: the machine is set up, and the two lines say so',
    LIMIT,
    async () => {
      const m = machine({
        answers: FRESH,
        pair: meanwhile(() => place(m.files.config, OLD_CONFIG)),
      });

      const result = await runInit(m.deps);

      assert.deepEqual(result, { outcome: 'already_configured' });
      assert.deepEqual(m.shown.slice(-2), [
        '이 머신은 이미 설정되어 있습니다.',
        '다시 설정하려면 init --force를 실행하세요.',
      ]);
      assert.deepEqual(readdirSync(m.files.dir), ['config.json']);
      assert.equal(readFileSync(m.files.config, 'utf8'), OLD_CONFIG);
    },
  );
});

// ----------------------------------------------------------------------------- rules

describe('runInit: no file is written before the end', () => {
  /**
   * A machine that was set up before: every question of the conversation is asked on it, and the
   * directory of its project is there.
   */
  function setUpBefore(m: Machine): void {
    place(m.files.slack, `SLACK_BOT_TOKEN=${BOT}\nSLACK_APP_TOKEN=${APP}\n`);
    place(m.files.agent, `AWS_BEARER_TOKEN_BEDROCK=${KEY}\n`);
    place(m.files.config, OLD_CONFIG);
    mkdirSync(m.files.project, { mode: 0o700 });
  }

  it(
    'cancels with no file written when the input ends, at whichever question: only the configuration directory was made, and the directory of the project once it was accepted',
    LIMIT,
    async () => {
      for (let given = 0; given < FRESH.length; given += 1) {
        const m = machine({ answers: FRESH.slice(0, given) });
        const before = snapshot(m.home);

        const result = await runInit(m.deps);

        // The directory is made when its answer is accepted, and its alias is asked for after that.
        const accepted = given === FRESH.length - 1 ? { 'agent-scratch': 'directory 700' } : {};
        assert.deepEqual(result, { outcome: 'cancelled' }, `after ${given} answers`);
        assert.deepEqual(
          snapshot(m.home),
          { ...withConfigDir(before), ...accepted },
          `after ${given} answers`,
        );
        assert.equal(m.asked.length, given + 1, `after ${given} answers`);
        assert.match(m.shown.at(-1) ?? '', /설정 파일은 쓰지 않았습니다/);
      }
    },
  );

  it('cancels with nothing changed at the questions of a machine that was set up before', LIMIT, async () => {
    // Keep the tokens? no. Tokens. Retry? yes. Name. Keep the credential? no. Key, region, model,
    // the directory of the project, its alias.
    const answers = ['n', OTHER_BOT, OTHER_APP, 'y', '', 'n', KEY, '', MODEL, '', ''];
    const full = machine({ answers, force: true, bot: [{ ok: false, problem: 'unreachable' }] });
    setUpBefore(full);
    assert.equal((await runInit(full.deps)).outcome, 'configured');
    assert.equal(full.asked.length, answers.length);

    for (let given = 0; given < answers.length; given += 1) {
      const m = machine({
        answers: answers.slice(0, given),
        force: true,
        bot: [{ ok: false, problem: 'unreachable' }],
      });
      setUpBefore(m);
      const before = snapshot(m.home);

      const result = await runInit(m.deps);

      assert.deepEqual(result, { outcome: 'cancelled' }, `after ${given} answers`);
      assert.deepEqual(snapshot(m.home), before, `after ${given} answers`);
    }
  });

  it('cancels at the question for the import as well', LIMIT, async () => {
    const m = machine({ answers: [BOT, APP, ''], importClaude: () => ({}) });
    const before = snapshot(m.home);

    const result = await runInit(m.deps);

    assert.deepEqual(result, { outcome: 'cancelled' });
    assert.equal(questions(m.asked).at(-1), 'import');
    assert.deepEqual(snapshot(m.home), withConfigDir(before));
  });

  it('asks a question at most ASK_LIMIT times, then ends as failed with no file written', LIMIT, async () => {
    assert.equal(ASK_LIMIT, 3);
    const unreachable: BotTokenAnswer = { ok: false, problem: 'unreachable' };
    const refused: BotTokenAnswer = { ok: false, problem: 'refused', code: 'invalid_auth' };
    const pastedRegion = `us-east-1${ZERO_WIDTH_SPACE}`;
    const pastedModel = `${MODEL}${ZERO_WIDTH_SPACE}`;
    const table: readonly {
      question: string;
      answers: readonly string[];
      prepare?: (m: Machine) => void;
      bot?: readonly BotTokenAnswer[];
      app?: readonly AppTokenAnswer[];
      importClaude?: () => { key?: string };
    }[] = [
      { question: 'bot-token', answers: ['nope', APP, 'still no'] },
      { question: 'app-token', answers: [BOT, 'nope', BOT, ''] },
      {
        question: 'keep-tokens',
        answers: ['maybe', 'perhaps', '?'],
        prepare: (m) => place(m.files.slack, `SLACK_BOT_TOKEN=${BOT}\nSLACK_APP_TOKEN=${APP}\n`),
      },
      // Typed once, then asked for twice more because Slack refused it: the same question.
      { question: 'bot-token', answers: [BOT, APP, OTHER_BOT, THIRD_BOT], bot: [refused, refused, refused] },
      { question: 'app-token', answers: [BOT, APP, OTHER_APP, APP], app: [refused, refused, refused] },
      {
        question: 'retry',
        answers: [BOT, APP, 'y', '', 'yes'],
        bot: [unreachable, unreachable, unreachable, unreachable],
      },
      // The question to try again is one question, whichever token Slack did not answer about.
      {
        question: 'retry',
        answers: [BOT, APP, 'y', 'y', 'y'],
        bot: [unreachable, unreachable],
        app: [unreachable, unreachable],
      },
      { question: 'machine', answers: [BOT, APP, 'x'.repeat(41), 'a\tb', 'x'.repeat(41)] },
      {
        question: 'keep-credential',
        answers: [BOT, APP, '', 'hm', 'hm', 'hm'],
        prepare: (m) => place(m.files.agent, `AWS_BEARER_TOKEN_BEDROCK=${KEY}\n`),
      },
      { question: 'import', answers: [BOT, APP, '', 'hm', 'hm', 'hm'], importClaude: () => ({}) },
      { question: 'key', answers: [BOT, APP, '', '', '', ''] },
      { question: 'region', answers: [BOT, APP, '', KEY, 'mars', 'us_east_1', 'US-EAST-1'] },
      { question: 'model', answers: [BOT, APP, '', KEY, '', 'two words', 'a"b', 'c\\d'] },
      // An answer that holds a character nobody sees is pasted again as it is: each time counts.
      { question: 'region', answers: [BOT, APP, '', KEY, pastedRegion, pastedRegion, pastedRegion] },
      { question: 'model', answers: [BOT, APP, '', KEY, '', pastedModel, pastedModel, pastedModel] },
      { question: 'project', answers: [BOT, APP, '', KEY, '', MODEL, 'relative', '~', '~/.ssh'] },
      // The directory was accepted before its alias is asked for: here it was there already.
      {
        question: 'alias',
        answers: [BOT, APP, '', KEY, '', MODEL, '', 'Not An Alias', `bm${ZERO_WIDTH_SPACE}`, 'auto'],
        prepare: (m) => mkdirSync(m.files.project, { mode: 0o700 }),
      },
    ];
    for (const row of table) {
      const m = machine({
        answers: row.answers,
        ...(row.bot === undefined ? {} : { bot: row.bot }),
        ...(row.app === undefined ? {} : { app: row.app }),
        ...(row.importClaude === undefined ? {} : { importClaude: row.importClaude }),
      });
      row.prepare?.(m);
      const before = snapshot(m.home);

      const result = await runInit(m.deps);

      const label = `${row.question}: ${JSON.stringify(questions(m.asked))}`;
      // A fourth time would have found the input ended and cancelled instead.
      assert.deepEqual(result, { outcome: 'failed' }, label);
      assert.equal(count(m.asked, row.question), ASK_LIMIT, label);
      assert.equal(questions(m.asked).at(-1), row.question, label);
      assert.equal(m.unasked(), 0, label);
      assert.deepEqual(snapshot(m.home), withConfigDir(before), label);
      assert.match(m.shown.join('\n'), /같은 질문을 3번 넘게 물을 수 없어/, label);
    }
  });

  it('never rejects, whatever fails around it', LIMIT, async () => {
    const boom = (): never => {
      throw new Error(`it broke, and the token was ${BOT}`);
    };
    const broken: readonly { what: string; change(m: Machine): void; outcome: InitResult['outcome'] }[] = [
      {
        what: 'a home that is no absolute path',
        change: (m) => (m.deps.home = 'relative/home'),
        outcome: 'failed',
      },
      {
        what: 'a terminal that cannot be written to',
        change: (m) => (m.deps.prompter.say = boom),
        outcome: 'failed',
      },
      { what: 'no pairing code', change: (m) => (m.deps.pairingCode = boom), outcome: 'failed' },
      { what: 'no timer', change: (m) => (m.deps.after = boom), outcome: 'failed' },
      { what: 'a pairing that throws at once', change: (m) => (m.deps.pair = boom), outcome: 'failed' },
      // Slack that cannot be asked gives no answer, however often the person tries again.
      {
        what: 'a Slack check that throws at once',
        change: (m) => (m.deps.slack.askBotToken = boom),
        outcome: 'failed',
      },
      {
        what: 'a manifest that is no manifest',
        change: (m) => (m.deps.manifest = 'text'),
        outcome: 'configured',
      },
    ];
    for (const { what, change, outcome } of broken) {
      const m = machine({ answers: FRESH });
      change(m);

      const result = await runInit(m.deps);

      assert.equal(result.outcome, outcome, what);
      assert.equal(JSON.stringify(result).includes(BOT), false, what);
    }
  });
});

// ----------------------------------------------------------------------------- secrets in the wrong place

describe('runInit: a token or a key in the wrong place', () => {
  it(
    'asks again when a token or the key is typed as the name, the region, the model, the path or the alias',
    LIMIT,
    async () => {
      // The bot token of these tests is written as an alias is: only its being a token refuses it.
      assert.match(BOT, /^[a-z0-9][a-z0-9_-]*$/);
      const m = machine({
        answers: [BOT, APP, BOT, OTHER_APP, 'studio', KEY, KEY, '', APP, MODEL, KEY, '', BOT, ''],
      });

      const result = await runInit(m.deps);

      assert.equal(result.outcome, 'configured');
      assert.deepEqual(
        ['machine', 'region', 'model', 'project', 'alias'].map((name) => count(m.asked, name)),
        [3, 2, 2, 2, 2],
      );
      assert.equal(m.shown.filter((line) => /토큰이나 키는 여기에 쓸 수 없습니다/.test(line)).length, 6);
      assert.equal(readFileSync(m.files.config, 'utf8'), configText({}));
    },
  );

  it('never takes a Slack token for the Bedrock key, typed or imported', LIMIT, async () => {
    const typed = machine({ answers: [BOT, APP, '', BOT, OTHER_APP, KEY, '', MODEL, '', ''] });
    const imported = machine({
      answers: [BOT, APP, '', 'y', KEY, MODEL, '', ''],
      importClaude: () => ({ key: OTHER_BOT, region: 'eu-west-1', model: APP }),
    });

    const results = [await runInit(typed.deps), await runInit(imported.deps)];

    assert.deepEqual(
      results.map(({ outcome }) => outcome),
      ['configured', 'configured'],
    );
    assert.equal(count(typed.asked, 'key'), 3);
    assert.equal(
      typed.shown.filter((line) => /Slack 토큰은 Bedrock 키로 쓸 수 없습니다/.test(line)).length,
      2,
    );
    assert.deepEqual(questions(imported.asked).slice(3), ['import', 'key', 'model', 'project', 'alias']);
    // What agent.env holds reaches every agent process: no Slack token may stand in it.
    for (const m of [typed, imported]) {
      assert.deepEqual(loadSecrets(m.files.agent), { AWS_BEARER_TOKEN_BEDROCK: KEY });
    }
    assert.equal(readConfigFile(imported.files.config, { home: imported.home }).agents.claude.model, MODEL);
  });

  it('does not take the imported key for the model as well', LIMIT, async () => {
    const m = machine({
      answers: [BOT, APP, '', 'y', MODEL, '', ''],
      importClaude: () => ({ key: KEY, region: 'eu-west-1', model: KEY }),
    });

    const result = await runInit(m.deps);

    assert.equal(result.outcome, 'configured');
    assert.deepEqual(questions(m.asked).slice(3), ['import', 'model', 'project', 'alias']);
    assert.equal(readFileSync(m.files.config, 'utf8'), configText({ region: 'eu-west-1' }));
  });

  it('writes nothing when the name turns out to be the key that was typed after it', LIMIT, async () => {
    const m = machine({ answers: [BOT, APP, KEY, KEY, '', MODEL, '', ''] });
    mkdirSync(m.files.project);
    const before = snapshot(m.home);

    const result = await runInit(m.deps);

    assert.deepEqual(result, { outcome: 'failed' });
    assert.deepEqual(snapshot(m.home), withConfigDir(before));
    assert.match(m.shown.join('\n'), /토큰이나 키와 같은 값이 있어 쓰지 않았습니다/);
    assert.equal(m.unasked(), 0);
  });

  it('knows the credential it keeps: its secret is no model either', LIMIT, async () => {
    const m = machine({ answers: [BOT, APP, '', 'y', '', 'kept-access-secret', MODEL, '', ''] });
    place(m.files.agent, 'AWS_ACCESS_KEY_ID=kept-access-id\nAWS_SECRET_ACCESS_KEY=kept-access-secret\n');

    const result = await runInit(m.deps);

    assert.equal(result.outcome, 'configured');
    assert.equal(count(m.asked, 'model'), 2);
    assert.equal(readFileSync(m.files.config, 'utf8'), configText({}));
  });
});

// ----------------------------------------------------------------------------- secrecy

describe('runInit: secrets', () => {
  /** Every run of six characters of a text. */
  function runsOfSix(text: string): string[] {
    const runs: string[] = [];
    for (let start = 0; start + 6 <= text.length; start += 1) runs.push(text.slice(start, start + 6));
    return runs;
  }

  const SECRETS: readonly string[] = [BOT, APP, KEY, OTHER_BOT, THIRD_BOT, OTHER_APP];
  const RUNS: readonly string[] = SECRETS.flatMap(runsOfSix);

  /** Fails when `text` holds one of the secrets of these tests, or six characters in a row of one. */
  function assertHoldsNoSecret(text: string, where: string): void {
    const leaked = RUNS.find((run) => text.includes(run));
    assert.equal(leaked, undefined, `${where} holds a part of a secret`);
  }

  const refused: BotTokenAnswer = { ok: false, problem: 'refused', code: 'invalid_auth' };
  const loud = (what: string): Error => new Error(`${what}: ${BOT} ${APP} ${KEY}`);

  const scenarios: readonly {
    what: string;
    options: Options;
    prepare?: (m: Machine) => void;
    outcome: InitResult['outcome'];
  }[] = [
    { what: 'a fresh machine', options: { answers: FRESH }, outcome: 'configured' },
    {
      what: 'tokens in the wrong places, refused, and Slack unreachable in between',
      options: {
        answers: [APP, BOT, BOT, APP, OTHER_BOT, 'y', '', KEY, '', MODEL, '', ''],
        bot: [refused, { ok: false, problem: 'unreachable' }],
      },
      outcome: 'configured',
    },
    {
      what: 'a token Slack refuses with the token as its code',
      options: {
        answers: [BOT, APP, OTHER_BOT, '', KEY, '', MODEL, '', ''],
        bot: [{ ok: false, problem: 'refused', code: BOT.replaceAll('-', '_') }],
      },
      outcome: 'configured',
    },
    {
      what: 'a token that lacks a scope',
      options: { answers: FRESH, bot: [{ ...confirmedBot, scopes: [] }] },
      outcome: 'failed',
    },
    {
      what: 'a Slack check that fails and quotes the tokens',
      options: { answers: [BOT, APP, 'n'], bot: [loud('the request failed')] },
      outcome: 'failed',
    },
    {
      what: 'a pairing that fails and quotes the tokens',
      options: {
        answers: FRESH,
        pair: async () => {
          throw loud('the connection failed');
        },
      },
      outcome: 'failed',
    },
    {
      what: 'secrets that are kept from the files',
      options: { answers: ['y', '', 'y', '', MODEL, '', ''] },
      prepare: (m) => {
        place(m.files.slack, `SLACK_BOT_TOKEN=${BOT}\nSLACK_APP_TOKEN=${APP}\n`);
        place(m.files.agent, `AWS_BEARER_TOKEN_BEDROCK=${KEY}\n`);
      },
      outcome: 'configured',
    },
    {
      what: 'a key taken from the Claude Code setup',
      options: { answers: [BOT, APP, '', 'y', '', MODEL, '', ''], importClaude: () => ({ key: KEY }) },
      outcome: 'configured',
    },
    {
      what: 'an import that fails and quotes the key',
      options: {
        answers: [BOT, APP, '', 'y', KEY, '', MODEL, '', ''],
        importClaude: () => {
          throw loud('the settings could not be read');
        },
      },
      outcome: 'configured',
    },
    {
      what: 'secrets the files could not hold, typed where they are asked for',
      options: {
        answers: [`${BOT} "x" 'y'`, BOT, `${APP} "x" 'y'`, APP, '', `${KEY} "x" 'y'`, KEY, '', MODEL, '', ''],
      },
      outcome: 'configured',
    },
    {
      what: 'tokens and the key typed where the name, the key, the model, the path and the alias are asked',
      options: {
        answers: [
          ...[BOT, APP, BOT, APP, 'studio', BOT, KEY, '', APP, KEY, MODEL],
          ...[`relative/${BOT}`, '', BOT, KEY, ''],
        ],
      },
      outcome: 'configured',
    },
    {
      what: 'the key typed as the machine name before it is asked for',
      options: { answers: [BOT, APP, KEY, KEY, '', MODEL, '', ''] },
      outcome: 'failed',
    },
    {
      what: 'the key pasted with a character nobody sees where the region and the model are asked',
      options: {
        answers: [
          BOT,
          APP,
          '',
          KEY,
          `${KEY}${ZERO_WIDTH_SPACE}`,
          '',
          `${ZERO_WIDTH_SPACE}${KEY}`,
          MODEL,
          '',
          '',
        ],
      },
      outcome: 'configured',
    },
    {
      what: 'a question asked too often',
      options: { answers: [BOT, APP, '', KEY, 'mars', 'mars', 'mars'] },
      outcome: 'failed',
    },
    { what: 'input that ends', options: { answers: [BOT, APP, '', KEY] }, outcome: 'cancelled' },
    {
      what: 'a key typed with a stray control character',
      options: { answers: [BOT, APP, '', `${KEY}${ESCAPE}[D`, KEY, '', MODEL, '', ''] },
      outcome: 'configured',
    },
    {
      what: 'files that cannot be put in their places',
      options: { answers: FRESH },
      // The directory comes to stand in the way while the person is answering.
      prepare: (m) => {
        const pair = m.deps.pair;
        m.deps.pair = (...given) => {
          mkdirSync(join(m.files.agent, 'in the way'), { recursive: true });
          return pair(...given);
        };
      },
      outcome: 'failed',
    },
    {
      what: 'a setup that cannot be written, which is found before the first question',
      options: { answers: FRESH },
      prepare: (m) => {
        mkdirSync(join(m.files.slack, 'in the way'), { recursive: true });
      },
      outcome: 'failed',
    },
    {
      what: 'a configuration directory that cannot be made',
      options: { answers: FRESH },
      prepare: (m) => writeFileSync(join(m.home, '.config'), `${BOT} ${APP} ${KEY}`),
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
      options: { answers: ['n', OTHER_BOT, OTHER_APP, '', 'n', KEY, '', MODEL, '', ''], force: true },
      prepare: (m) => {
        place(m.files.slack, `SLACK_BOT_TOKEN=${BOT}\nSLACK_APP_TOKEN=${APP}\n`);
        place(m.files.agent, `AWS_BEARER_TOKEN_BEDROCK=${KEY}\n`);
        place(m.files.config, configText({}));
      },
      outcome: 'configured',
    },
  ];

  for (const { what, options, prepare, outcome } of scenarios) {
    it(
      `shows, returns and writes into config.json no secret and no part of one: ${what}`,
      LIMIT,
      async () => {
        const m = machine(options);
        prepare?.(m);

        const result = await runInit(m.deps);

        assert.equal(result.outcome, outcome);
        for (const line of m.shown) {
          assertHoldsNoSecret(line, 'a line that was shown');
          // Whatever went wrong on the way, what is shown stays Korean, one line at a time.
          assert.equal(/[\r\n]/.test(line), false, 'a line holds a line break');
          assert.match(line, /[가-힣]/);
        }
        assertHoldsNoSecret(JSON.stringify(result), 'the result');
        for (const file of [m.files.config, m.files.backup]) {
          if (existsSync(file) && statSync(file).isFile()) {
            assertHoldsNoSecret(readFileSync(file, 'utf8'), 'config.json');
          }
        }
      },
    );
  }

  it('finds a secret where one is: the check of these tests is not blind', LIMIT, () => {
    assert.throws(() => assertHoldsNoSecret(`token ${BOT.slice(3, 9)} here`, 'a line'), /part of a secret/);
    assert.throws(() => assertHoldsNoSecret(KEY, 'a line'), /part of a secret/);
    assert.doesNotThrow(() => assertHoldsNoSecret('봇 토큰은 xoxb-로 시작해야 합니다.', 'a line'));
  });
});

// ----------------------------------------------------------------------------- secrets files

describe('secretLine', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** What `loadSecrets` reads from a file that holds this one line; undefined when it refuses the file. */
  function readBack(line: string): Record<string, string> | undefined {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-init-secrets-'));
    dirs.push(dir);
    const file = join(dir, 'secrets.env');
    writeFileSync(file, `${line}\n`, { mode: 0o600 });
    try {
      return loadSecrets(file);
    } catch {
      return undefined;
    }
  }

  it('writes every value it accepts so that loadSecrets gives the same value back', LIMIT, () => {
    const values: readonly string[] = [
      'plain',
      BOT,
      KEY,
      'a=b',
      '=starts-with-equals',
      '#not-a-comment',
      'a#b$c\\d`e!f',
      'two words',
      '  spaces around  ',
      'tab\tinside',
      `it's`,
      'say "this"',
      '"starts with a quote',
      `'starts with the other`,
      `'`,
      '"',
      `mixed"quotes'without-space`,
      `x"'`,
      '한글 값',
      '🙂',
      `no-break${String.fromCharCode(0xa0)}space`,
      `mark${String.fromCharCode(0xfeff)}inside`,
      `next${String.fromCharCode(0x85)}line`,
      '',
    ];
    for (const value of values) {
      const line = secretLine('NAME', value);

      assert.ok(line !== undefined, `refused: ${JSON.stringify(value)}`);
      assert.deepEqual(readBack(line), { NAME: value }, JSON.stringify(value));
    }
  });

  it('refuses exactly the values no line of a secrets file gives back', LIMIT, () => {
    const values: readonly string[] = [
      'two\nlines',
      'carriage\rreturn',
      'ends with a break\n',
      `line${LINE_SEPARATOR}separator`,
      `paragraph${PARAGRAPH_SEPARATOR}separator`,
      `both "kinds" and 'a space'`,
      `"starts with one and holds the 'other'`,
      `'starts with one and holds the "other"`,
      ` "'`,
      `half${String.fromCharCode(0xd83d)}a pair`,
    ];
    for (const value of values) {
      assert.equal(secretLine('NAME', value), undefined, JSON.stringify(value));
      // Whichever way the value is written down, it does not come back.
      for (const line of [`NAME=${value}`, `NAME="${value}"`, `NAME='${value}'`]) {
        assert.notDeepEqual(readBack(line), { NAME: value }, JSON.stringify(line));
      }
    }
  });
});

// ----------------------------------------------------------------------------- the Claude Code setup

describe('importClaudeSettings', () => {
  function withSettings(content: string | undefined): string {
    const home = newHome();
    if (content !== undefined) {
      mkdirSync(join(home, '.claude'));
      writeFileSync(join(home, '.claude', 'settings.json'), content);
    }
    return home;
  }

  it(
    'reads the key, the region and the model from the env of the settings file, and nothing else',
    LIMIT,
    () => {
      const home = withSettings(
        JSON.stringify({
          env: {
            AWS_BEARER_TOKEN_BEDROCK: KEY,
            AWS_REGION: 'eu-west-1',
            ANTHROPIC_MODEL: MODEL,
            AWS_SECRET_ACCESS_KEY: 'never read',
            ANTHROPIC_API_KEY: 'never read',
          },
          permissions: { allow: ['Bash'] },
          model: 'not this one',
        }),
      );

      assert.deepEqual(importClaudeSettings(home), { key: KEY, region: 'eu-west-1', model: MODEL });
    },
  );

  it('leaves out what is not non-empty text of one line', LIMIT, () => {
    const table: readonly { env: Record<string, unknown>; found: Record<string, string> }[] = [
      { env: {}, found: {} },
      { env: { AWS_REGION: 'us-east-1' }, found: { region: 'us-east-1' } },
      { env: { ANTHROPIC_MODEL: MODEL, AWS_REGION: '' }, found: { model: MODEL } },
      { env: { AWS_BEARER_TOKEN_BEDROCK: '   ', AWS_REGION: '\t' }, found: {} },
      { env: { AWS_BEARER_TOKEN_BEDROCK: 'two\nlines', ANTHROPIC_MODEL: 'a\rb' }, found: {} },
      {
        env: { AWS_BEARER_TOKEN_BEDROCK: `a${LINE_SEPARATOR}b`, AWS_REGION: `a${PARAGRAPH_SEPARATOR}b` },
        found: {},
      },
      { env: { AWS_BEARER_TOKEN_BEDROCK: 42, AWS_REGION: null, ANTHROPIC_MODEL: [MODEL] }, found: {} },
      { env: { AWS_BEARER_TOKEN_BEDROCK: { value: KEY }, AWS_REGION: true }, found: {} },
      { env: { AWS_BEARER_TOKEN_BEDROCK: ' spaces kept ' }, found: { key: ' spaces kept ' } },
    ];
    for (const { env, found } of table) {
      assert.deepEqual(
        importClaudeSettings(withSettings(JSON.stringify({ env }))),
        found,
        JSON.stringify(env),
      );
    }
  });

  it('gives an empty object for a file that is missing, unreadable or of another shape', LIMIT, () => {
    const contents: readonly (string | undefined)[] = [
      undefined,
      '',
      'not json',
      '{ "env": { "AWS_REGION": "us-east-1" }',
      'null',
      '42',
      '"text"',
      '[]',
      '[{ "env": { "AWS_REGION": "us-east-1" } }]',
      '{}',
      '{ "env": null }',
      '{ "env": "AWS_REGION=us-east-1" }',
      '{ "env": ["us-east-1"] }',
      '{ "AWS_REGION": "us-east-1" }',
    ];
    for (const content of contents) {
      assert.deepEqual(importClaudeSettings(withSettings(content)), {}, String(content));
    }
    const directory = newHome();
    mkdirSync(join(directory, '.claude', 'settings.json'), { recursive: true });
    assert.deepEqual(importClaudeSettings(directory), {});
  });

  /** What can stand in the place of the settings file and never gives its content, or never stops giving it. */
  const ENDLESS: readonly (readonly [name: string, put: (path: string) => void])[] = [
    [
      'a named pipe',
      (path) => {
        execFileSync('mkfifo', [path], { env: { PATH: '/usr/bin:/bin' } });
      },
    ],
    ['a link to a device that never ends', (path) => symlinkSync('/dev/zero', path)],
  ];

  /**
   * What the settings of a home give, asked in a process of its own with a time limit. A reader
   * that waits for the file ends with that process, and the test fails instead of holding the
   * suite for ever.
   */
  function importElsewhere(home: string): unknown {
    const script = [
      `import { importClaudeSettings } from ${JSON.stringify(new URL('../../src/init.ts', import.meta.url).href)};`,
      'const [home] = process.argv.slice(1);',
      'process.stdout.write(JSON.stringify({ found: importClaudeSettings(home) }));',
    ].join('\n');
    const output = execFileSync(process.execPath, ['--input-type=module', '--eval', script, home], {
      env: { PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
      timeout: 20_000,
      killSignal: 'SIGKILL',
    });
    return JSON.parse(output);
  }

  for (const [name, put] of ENDLESS) {
    it(
      `does not wait for ${name} in the place of the settings file, and gives an empty object`,
      LIMIT,
      () => {
        const home = newHome();
        mkdirSync(join(home, '.claude'));
        put(join(home, '.claude', 'settings.json'));
        assert.deepEqual(importElsewhere(home), { found: {} });
      },
    );
  }

  it('reads the settings file in a process of its own as it reads it here', LIMIT, () => {
    const home = withSettings(JSON.stringify({ env: { AWS_REGION: 'eu-west-1', ANTHROPIC_MODEL: MODEL } }));
    assert.deepEqual(importElsewhere(home), { found: { region: 'eu-west-1', model: MODEL } });
  });

  it('reads a file that starts with a byte order mark', LIMIT, () => {
    const mark = String.fromCharCode(0xfeff);
    const home = withSettings(`${mark}{ "env": { "AWS_REGION": "us-east-1" } }`);

    assert.deepEqual(importClaudeSettings(home), { region: 'us-east-1' });
  });

  it('never throws, whatever it is given for a home', LIMIT, () => {
    const homes: readonly unknown[] = [
      '',
      'relative',
      `/no/such/${'x'.repeat(300)}`,
      'nul\0inside',
      '/nul\0inside',
      42,
      null,
    ];
    for (const home of homes) {
      assert.deepEqual(importClaudeSettings(home as string), {}, String(home));
    }
  });

  it(
    'reads nothing for a home that is no absolute path, whatever stands where the program runs',
    LIMIT,
    () => {
      // A relative home would name a file of the working directory: a setup that is not the person's.
      const dir = withSettings(JSON.stringify({ env: { AWS_REGION: 'us-east-1' } }));
      mkdirSync(join(dir, 'relative', '.claude'), { recursive: true });
      writeFileSync(
        join(dir, 'relative', '.claude', 'settings.json'),
        JSON.stringify({ env: { AWS_REGION: 'eu-west-1' } }),
      );
      const before = process.cwd();
      process.chdir(dir);
      try {
        for (const home of ['', '.', './', 'relative', './relative', '~']) {
          assert.deepEqual(importClaudeSettings(home), {}, JSON.stringify(home));
        }
        // Named by their absolute paths, the same two files are read.
        assert.deepEqual(importClaudeSettings(dir), { region: 'us-east-1' });
        assert.deepEqual(importClaudeSettings(join(dir, 'relative')), { region: 'eu-west-1' });
      } finally {
        process.chdir(before);
      }
    },
  );
});

// ----------------------------------------------------------------------------- who becomes the owner

describe('judgePairingMessage', () => {
  const expected = { code: CODE, teamId: TEAM, botUserId: BOT_USER };
  const ref = { channel: 'D0000000007', ts: '1700000000.000100' };

  /** The message of a person who typed the code into the direct message with the bot. */
  function message(fields: Partial<InboundMessage> = {}): InboundMessage {
    return {
      kind: 'message',
      ref,
      surface: 'dm',
      teamId: TEAM,
      userId: OWNER,
      text: CODE,
      mentions: [],
      hasFiles: false,
      ...fields,
    };
  }

  function without(key: keyof InboundMessage): InboundMessage {
    const { [key]: _dropped, ...rest } = message();
    return rest as InboundMessage;
  }

  it('makes the sender the owner for a direct message of a person that holds exactly the code', LIMIT, () => {
    const pairs: readonly InboundMessage[] = [
      message(),
      message({ text: `  ${CODE}  ` }),
      message({ text: `\n${CODE}\n` }),
      message({ threadTs: '1700000000.000001' }),
      message({ userId: 'W0000000077' }),
      message({ mentions: ['U0000000009'] }),
    ];
    for (const inbound of pairs) {
      assert.deepEqual(
        judgePairingMessage(inbound, expected),
        { is: 'owner', userId: inbound.userId, message: ref },
        JSON.stringify(inbound),
      );
    }
  });

  it('counts a direct message of a person with another text as a wrong try', LIMIT, () => {
    const texts: readonly string[] = [
      '',
      '87654321',
      '1234567',
      '123456789',
      `${CODE}.`,
      `the code is ${CODE}`,
      `${CODE} ${CODE}`,
      `\`${CODE}\``,
      '1234 5678',
      '１２３４５６７８',
      'hello',
    ];
    for (const text of texts) {
      assert.deepEqual(judgePairingMessage(message({ text }), expected), { is: 'wrong' }, text);
    }
  });

  it('ignores every event that could not make its sender the owner, whatever it holds', LIMIT, () => {
    const action: Inbound = {
      kind: 'action',
      teamId: TEAM,
      userId: OWNER,
      appId: 'A0000000004',
      on: ref,
      actionId: 'approve',
      value: CODE,
    };
    const table: readonly { what: string; inbound: Inbound; expects?: typeof expected }[] = [
      { what: 'a message in a channel', inbound: message({ surface: 'channel' }) },
      { what: 'a message of a bot', inbound: message({ botId: 'B0000000006' }) },
      { what: 'a message of an app', inbound: message({ botId: 'A0000000004' }) },
      { what: 'a message of a bot that cannot be read', inbound: message({ botId: UNREADABLE }) },
      { what: 'an edit', inbound: message({ subtype: 'message_changed' }) },
      { what: 'a deletion', inbound: message({ subtype: 'message_deleted', text: '' }) },
      { what: 'a file', inbound: message({ subtype: 'file_share', hasFiles: true }) },
      { what: 'a subtype that cannot be read', inbound: message({ subtype: UNREADABLE }) },
      { what: 'a message of nobody', inbound: without('userId') },
      { what: 'a message of an empty user', inbound: message({ userId: '' }) },
      { what: 'a message of the bot`s own user', inbound: message({ userId: BOT_USER }) },
      { what: 'a message of another workspace', inbound: message({ teamId: 'T0000000099' }) },
      { what: 'a message of no readable workspace', inbound: message({ teamId: '' }) },
      {
        what: 'no workspace on either side',
        inbound: message({ teamId: '' }),
        expects: { ...expected, teamId: '' },
      },
      { what: 'a click', inbound: action },
    ];
    for (const { what, inbound, expects } of table) {
      // Neither with the code nor with another text: such an event neither pairs nor counts.
      const other = inbound.kind === 'message' ? { ...inbound, text: 'guess' } : inbound;
      for (const event of [inbound, other]) {
        assert.deepEqual(judgePairingMessage(event, expects ?? expected), { is: 'ignored' }, what);
      }
    }
  });

  it('never pairs on an empty code', LIMIT, () => {
    const verdict = judgePairingMessage(message({ text: '' }), { ...expected, code: '' });

    assert.deepEqual(verdict, { is: 'wrong' });
  });
});

describe('PairingError', () => {
  it('names its reason and says nothing else', LIMIT, () => {
    const reasons: readonly PairingFailure[] = ['aborted', 'wrong_tries', 'connection'];
    for (const reason of reasons) {
      const error = new PairingError(reason);

      assert.equal(error.name, 'PairingError');
      assert.equal(error.reason, reason);
      assert.equal(error.cause, undefined);
      assert.match(error.message, /^the pairing /);
    }
    assert.equal(PAIRING_WRONG_LIMIT, 5);
  });
});
