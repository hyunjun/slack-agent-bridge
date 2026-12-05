import assert from 'node:assert/strict';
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
 * confirms both tokens, and the owner sends the code at once.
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
    pair: async (tokens, expected, signal) => {
      pairCalls.push({ tokens, expected, signal, abortedAtCall: signal.aborted });
      if (options.pair !== undefined) return options.pair(tokens, expected, signal);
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

/** What a person types on a fresh machine: tokens, machine name, key, region, model, project. */
const FRESH: readonly string[] = [BOT, APP, '', KEY, '', MODEL, ''];

/** `config.json` exactly as `init` writes it. */
function configText(values: {
  machine?: string;
  teamId?: string;
  owner?: string;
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
    "project": "scratch"
  },
  "projects": {
    "scratch": {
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
      } else {
        entries[key] = `file ${mode} ${JSON.stringify(readFileSync(path, 'utf8'))}`;
      }
    }
  };
  walk(root, '');
  return entries;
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
    assert.deepEqual(config.defaults, { agent: 'claude', project: 'scratch' });
    assert.deepEqual(config.projects, { scratch: { path: m.files.project, instructions: true } });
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
        ],
      );
    },
  );

  it('ends with two lines: run doctor, then deploy or service install --dev', LIMIT, async () => {
    const m = machine({ answers: FRESH });

    await runInit(m.deps);

    assert.match(m.shown.at(-2) ?? '', /doctor/);
    assert.match(m.shown.at(-1) ?? '', /deploy/);
    assert.match(m.shown.at(-1) ?? '', /service install --dev/);
    assert.equal(m.shown.filter((line) => /doctor|deploy/.test(line)).length, 2);
  });

  it('shows Korean, one line at a time', LIMIT, async () => {
    const m = machine({ answers: FRESH });

    await runInit(m.deps);

    for (const line of m.shown) {
      assert.equal(/[\r\n]/.test(line), false, 'a line holds a line break');
      assert.match(line, /[가-힣]/, `not Korean: ${line}`);
    }
  });

  it('sets up a home directory that is reached through a link', LIMIT, async () => {
    const real = newHome();
    const link = join(newHome(), 'home');
    symlinkSync(real, link);
    const m = machine({ home: link, answers: FRESH });

    const result = await runInit(m.deps);

    assert.equal(result.outcome, 'configured');
    assert.equal(
      readFileSync(join(real, '.config', 'slack-agent-bridge', 'config.json'), 'utf8'),
      configText({}),
    );
    assert.equal(modeOf(join(real, 'agent-scratch')), '700');
    // The daemon is given the same home, and finds the project where `init` made it.
    const config = readConfigFile(m.files.config, { home: link });
    assert.equal(config.projects.scratch?.path, join(link, 'agent-scratch'));
  });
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
    // Both tokens, Enter for the name, the key, Enter for the region, the model, Enter for the project.
    const { prompter, screen, modes } = terminal([BOT, APP, '', KEY, '', MODEL, '']);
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
      assert.deepEqual(snapshot(m.home), before);
      assert.deepEqual(modes, [true, false, true, false]);
      assert.equal(screen().includes(BOT.slice(0, 6)) || screen().includes(APP.slice(0, 6)), false);
      assert.match(screen(), /입력이 끝나 설정을 중단합니다\.\n설정 파일은 쓰지 않았습니다\.\n$/);
    },
  );
});

// ----------------------------------------------------------------------------- step 1

describe('runInit: step 1, already set up', () => {
  it('says so, asks nothing and changes nothing when config.json exists', LIMIT, async () => {
    const existing: readonly { what: string; make(files: Files): void }[] = [
      { what: 'a configuration', make: (files) => place(files.config, configText({})) },
      { what: 'a file that is no configuration', make: (files) => place(files.config, 'not json') },
      { what: 'a directory', make: (files) => mkdirSync(files.config, { recursive: true }) },
      {
        what: 'a link that leads nowhere',
        make: (files) => {
          mkdirSync(files.dir, { recursive: true });
          symlinkSync(join(files.dir, 'nowhere'), files.config);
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
  });

  it('with force keeps the old file beside the new one as config.json.bak', LIMIT, async () => {
    const m = machine({ answers: FRESH, force: true });
    const old = '{ "an": "old configuration, not even a valid one" }\n';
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
      place(replaced.files.config, 'the newer old one');
      place(replaced.files.backup, 'the older old one');
      const fresh = machine({ answers: FRESH, force: true });

      await runInit(replaced.deps);
      const result = await runInit(fresh.deps);

      assert.equal(readFileSync(replaced.files.backup, 'utf8'), 'the newer old one');
      assert.equal(result.outcome, 'configured');
      assert.equal(existsSync(fresh.files.backup), false);
      assert.equal(/config\.json\.bak/.test(fresh.shown.join('\n')), false);
    },
  );
});

// ----------------------------------------------------------------------------- step 2

describe('runInit: step 2, Slack tokens', () => {
  const stored = `# kept by hand\nSLACK_BOT_TOKEN=${BOT}\nexport SLACK_APP_TOKEN="${APP}"\nEXTRA=1\n`;

  it(
    'offers to keep tokens slack.env holds in their shapes, and leaves the file as it is on a yes',
    LIMIT,
    async () => {
      const m = machine({ answers: ['', '', KEY, '', MODEL, ''] });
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
    const m = machine({ answers: ['n', OTHER_BOT, OTHER_APP, '', KEY, '', MODEL, ''] });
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
    const m = machine({ answers: [APP, 'no-prefix', BOT, BOT, APP, '', KEY, '', MODEL, ''] });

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
    const m = machine({ answers: [unstorable, BOT, APP, '', KEY, '', MODEL, ''] });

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
      answers: [BOT, APP, OTHER_BOT, '', KEY, '', MODEL, ''],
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
      answers: [BOT, APP, OTHER_APP, '', KEY, '', MODEL, ''],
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
      answers: ['y', OTHER_BOT, '', KEY, '', MODEL, ''],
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
      answers: [BOT, APP, '', 'y', '', KEY, '', MODEL, ''],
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
    assert.deepEqual(snapshot(m.home), before);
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
      assert.deepEqual(snapshot(m.home), before);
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

  it('makes the user who sent the code the owner', LIMIT, async () => {
    const m = machine({ answers: FRESH, pair: async () => ({ userId: 'W0000000077' }) });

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
      // The owner never writes: the only thing that happens is that the time runs out.
      pair: (_tokens, _expected, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('the pairing was given up')));
          m.timers[0]?.fire();
          signalWhenFired = signal.aborted;
        }),
    });
    const before = snapshot(m.home);

    const result = await runInit(m.deps);

    assert.deepEqual(result, { outcome: 'failed' });
    assert.deepEqual(snapshot(m.home), before);
    assert.equal(m.timers[0]?.ms, PAIRING_TIMEOUT_MS);
    assert.equal(signalWhenFired, true, 'the time running out did not fire the signal');
    assert.match(m.shown.join('\n'), /시간 안에 코드가 오지 않았습니다/);
    assert.deepEqual(questions(m.asked), ['bot-token', 'app-token']);
  });

  it('ends as failed when the pairing does not even settle once its signal has fired', LIMIT, async () => {
    // A pairing that waits for ever, whatever its signal says.
    const m = machine({ answers: FRESH, pair: () => new Promise(() => {}) });
    const before = snapshot(m.home);
    let result: InitResult | undefined;

    const running = runInit(m.deps).then((value) => {
      result = value;
      return value;
    });
    while (m.pairCalls.length === 0) await turn();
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
    assert.deepEqual(snapshot(m.home), before);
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
        pair: () =>
          new Promise((_resolve, reject) => {
            rejectLate = reject;
          }),
      });

      const running = runInit(m.deps);
      while (m.pairCalls.length === 0) await turn();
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

  it('takes the owner a pairing still names after its signal has fired', LIMIT, async () => {
    // The code arrived at the moment the time ran out: the pairing finishes with that message.
    const m = machine({
      answers: FRESH,
      pair: async () => {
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
    'ends as failed when the pairing is rejected, and says so when somebody was guessing',
    LIMIT,
    async () => {
      const table: readonly { error: unknown; says: RegExp }[] = [
        { error: new PairingError('wrong_tries'), says: /틀린 코드가 5번/ },
        { error: new PairingError('connection'), says: /코드를 받지 못했습니다/ },
        { error: new PairingError('aborted'), says: /코드를 받지 못했습니다/ },
        { error: new Error(`refused: ${BOT}`), says: /코드를 받지 못했습니다/ },
        { error: 'not even an error', says: /코드를 받지 못했습니다/ },
      ];
      for (const { error, says } of table) {
        const m = machine({
          answers: FRESH,
          pair: async () => {
            throw error;
          },
        });
        const before = snapshot(m.home);

        const result = await runInit(m.deps);

        assert.deepEqual(result, { outcome: 'failed' }, String(error));
        assert.deepEqual(snapshot(m.home), before, String(error));
        assert.match(m.shown.join('\n'), says, String(error));
        assert.equal(/시간 안에/.test(m.shown.join('\n')), false, String(error));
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
    while (abandoned.pairCalls.length === 0) await turn();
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
      const m = machine({ answers: FRESH, pair: async () => value as { userId: string } });
      const before = snapshot(m.home);

      const result = await runInit(m.deps);

      assert.deepEqual(result, { outcome: 'failed' }, JSON.stringify(value));
      assert.deepEqual(snapshot(m.home), before, JSON.stringify(value));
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
      assert.deepEqual(snapshot(m.home), before, String(code));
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
    const m = machine({ answers: [BOT, APP, 'x'.repeat(41), 'two\tparts', 'Build Box', KEY, '', MODEL, ''] });

    const result = await runInit(m.deps);

    assert.equal(result.outcome, 'configured');
    assert.equal(count(m.asked, 'machine'), 3);
    assert.equal(readConfigFile(m.files.config, { home: m.home }).machine.name, 'Build Box');
  });

  it('takes no empty name where it has none to offer', LIMIT, async () => {
    const m = machine({ answers: [BOT, APP, '', 'named', KEY, '', MODEL, ''], hostname: '' });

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
      const m = machine({ answers: [BOT, APP, '', '', '', MODEL, ''], importClaude: setup.importClaude });
      place(m.files.agent, stored, 0o400);

      const result = await runInit(m.deps);

      assert.deepEqual(result, { outcome: 'configured', files: [m.files.slack, m.files.config] });
      assert.deepEqual(questions(m.asked).slice(3), ['keep-credential', 'region', 'model', 'project']);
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
      answers: [BOT, APP, '', 'n', KEY, '', MODEL, ''],
      importClaude: setup.importClaude,
    });
    place(m.files.agent, 'AWS_ACCESS_KEY_ID=an-id\nAWS_SECRET_ACCESS_KEY=a-secret\n');

    const result = await runInit(m.deps);

    assert.deepEqual(result, {
      outcome: 'configured',
      files: [m.files.slack, m.files.agent, m.files.config],
    });
    assert.deepEqual(questions(m.asked).slice(3), ['keep-credential', 'key', 'region', 'model', 'project']);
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
          answers: [BOT, APP, '', 'y', ...typed, ''],
          importClaude: () => {
            reads += 1;
            return found;
          },
        });

        const result = await runInit(m.deps);

        const label = JSON.stringify(Object.keys(found));
        assert.equal(result.outcome, 'configured', label);
        assert.deepEqual(questions(m.asked).slice(3), ['import', ...asks, 'project'], label);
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
    const m = machine({ answers: [BOT, APP, '', '', KEY, '', MODEL, ''], importClaude: setup.importClaude });

    const result = await runInit(m.deps);

    assert.equal(result.outcome, 'configured');
    assert.deepEqual(questions(m.asked).slice(3), ['import', 'key', 'region', 'model', 'project']);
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
        // A key with a control character can never be used, and one with a NUL reaches no agent.
        { key: `stray${ESCAPE}[D`, region: 'nowhere', model: 'two words' },
        { key: `nul${NUL}inside`, region: 'nowhere', model: 'two words' },
        { key: 'tab\tinside', region: 'nowhere', model: 'two words' },
        { key: 42, region: ['us-east-1'], model: { id: MODEL } },
        { key: null, region: null, model: null },
      ];
      for (const found of table) {
        const m = machine({
          answers: [BOT, APP, '', 'y', KEY, '', MODEL, ''],
          importClaude: () => found as { key?: string },
        });

        const result = await runInit(m.deps);

        const label = JSON.stringify(found);
        assert.equal(result.outcome, 'configured', label);
        assert.deepEqual(questions(m.asked).slice(3), ['import', 'key', 'region', 'model', 'project'], label);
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
        answers: [BOT, APP, '', 'y', KEY, '', MODEL, ''],
        importClaude: importClaude as () => { key?: string },
      });

      const result = await runInit(m.deps);

      assert.equal(result.outcome, 'configured');
      assert.deepEqual(questions(m.asked).slice(3), ['import', 'key', 'region', 'model', 'project']);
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

  it('refuses at the question a key the secrets file could not give back', LIMIT, async () => {
    const unstorable = `both "kinds" of 'quote' and a space`;
    const m = machine({ answers: [BOT, APP, '', unstorable, KEY, '', MODEL, ''] });

    const result = await runInit(m.deps);

    assert.equal(result.outcome, 'configured');
    assert.equal(count(m.asked, 'key'), 2);
    assert.deepEqual(loadSecrets(m.files.agent), { AWS_BEARER_TOKEN_BEDROCK: KEY });
  });

  it('decides which text may become the key that every agent process is handed', LIMIT, async () => {
    // Nothing typed for the key is shown, and nothing judges it before it is stored: what is
    // refused here is all that keeps a key that can never work out of agent.env.
    const table: readonly { what: string; typed: string; refused?: RegExp }[] = [
      { what: 'a key', typed: KEY },
      { what: 'a key that needs quotes', typed: 'two words' },
      { what: 'nothing', typed: '', refused: /값이 비어 있습니다/ },
      { what: 'a bot token', typed: OTHER_BOT, refused: /Slack 토큰은 Bedrock 키로 쓸 수 없습니다/ },
      { what: 'an app token', typed: OTHER_APP, refused: /Slack 토큰은 Bedrock 키로 쓸 수 없습니다/ },
      { what: 'an arrow key behind the key', typed: `${KEY}${ESCAPE}[D`, refused: /제어 문자/ },
      {
        what: 'Ctrl-U between a mistyped key and the key',
        typed: `mistyped${String.fromCharCode(21)}${KEY}`,
        refused: /제어 문자/,
      },
      { what: 'a tab inside', typed: `${KEY.slice(0, 5)}\t${KEY.slice(5)}`, refused: /제어 문자/ },
      { what: 'a NUL', typed: `${KEY}${NUL}x`, refused: /제어 문자/ },
      {
        what: 'a control character of the upper range',
        typed: `${KEY}${String.fromCharCode(0x9b)}x`,
        refused: /제어 문자/,
      },
      {
        what: 'both kinds of quote and a space',
        typed: `both "kinds" of 'quote'`,
        refused: /저장할 수 없는 문자/,
      },
      { what: 'a line separator', typed: `line${LINE_SEPARATOR}separator`, refused: /저장할 수 없는 문자/ },
      {
        what: 'half of a character',
        typed: `half${String.fromCharCode(0xd83d)}a pair`,
        refused: /저장할 수 없는 문자/,
      },
    ];
    for (const { what, typed, refused } of table) {
      const m = machine({
        answers: [BOT, APP, '', typed, ...(refused === undefined ? [] : [KEY]), '', MODEL, ''],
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
      'two words',
      `it's one`,
      'say "this" twice',
      '"starts with a quote',
      `'starts with the other`,
      `no-break${String.fromCharCode(0xa0)}space`,
      'a=b#c$d\\e',
      `mixed"quotes'bare`,
      '한글 키',
    ];
    for (const key of keys) {
      const m = machine({ answers: [BOT, APP, '', key, '', MODEL, ''] });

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

  it('creates the directory for the owner alone when it does not exist, and says so', LIMIT, async () => {
    const m = machine({ answers: [...UNTIL_PROJECT, '~/work/deep/first'] });

    const result = await runInit(m.deps);

    assert.equal(result.outcome, 'configured');
    assert.equal(modeOf(join(m.home, 'work', 'deep', 'first')), '700');
    // The directories it had to make on the way are the owner's alone as well.
    assert.deepEqual([modeOf(join(m.home, 'work')), modeOf(join(m.home, 'work', 'deep'))], ['700', '700']);
    assert.equal(existsSync(m.files.project), false);
    assert.equal(readFileSync(m.files.config, 'utf8'), configText({ path: '~/work/deep/first' }));
    assert.match(m.shown.join('\n'), /디렉터리를 만들었습니다/);
  });

  it('uses a directory that exists as it is', LIMIT, async () => {
    const m = machine({ answers: [...UNTIL_PROJECT, '~/mine'] });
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
    const m = machine({ answers: [...UNTIL_PROJECT, elsewhere] });

    const result = await runInit(m.deps);

    assert.equal(result.outcome, 'configured');
    assert.equal(modeOf(elsewhere), '700');
    assert.equal(readConfigFile(m.files.config, { home: m.home }).projects.scratch?.path, elsewhere);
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
      const m = machine({ answers: [...UNTIL_PROJECT, path, '~/fine'] });
      const before = snapshot(m.home);

      const result = await runInit(m.deps);

      assert.equal(result.outcome, 'configured', path);
      assert.equal(count(m.asked, 'project'), 2, path);
      assert.equal(readFileSync(m.files.config, 'utf8'), configText({ path: '~/fine' }), path);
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
    'asks again for a directory the bridge refuses, in the words of the bridge, and creates nothing there',
    LIMIT,
    async () => {
      const table: readonly { answer: string; says: RegExp; mustNotExist?: string }[] = [
        {
          answer: '~/links/keys/new',
          says: /보호된 경로는 작업 디렉터리로 쓸 수 없습니다/,
          mustNotExist: '.ssh/new',
        },
        { answer: '~/links/home', says: /홈 디렉터리나 그 위의 디렉터리는/ },
        { answer: '~/links/above', says: /홈 디렉터리나 그 위의 디렉터리는/ },
        { answer: '~/links/conf', says: /브리지의 설정·상태 디렉터리를 포함하는 경로/ },
        { answer: '~/notes.txt', says: /없거나 디렉터리가 아닙니다/ },
        { answer: '~/notes.txt/below', says: /디렉터리를 만들지 못했습니다 \(ENOTDIR\)/ },
      ];
      for (const { answer, says, mustNotExist } of table) {
        // The home directory stands in a directory of its own, so that what is above it is
        // this test's as well.
        const above = newHome();
        const home = join(above, 'home');
        mkdirSync(home);
        const m = machine({ home, answers: [...UNTIL_PROJECT, answer, '~/fine'] });
        mkdirSync(join(home, 'links'));
        mkdirSync(join(home, '.ssh'));
        mkdirSync(join(home, '.config'));
        symlinkSync(join(home, '.ssh'), join(home, 'links', 'keys'));
        symlinkSync(home, join(home, 'links', 'home'));
        symlinkSync(join(home, '.config'), join(home, 'links', 'conf'));
        symlinkSync(above, join(home, 'links', 'above'));
        writeFileSync(join(home, 'notes.txt'), 'notes\n');

        const result = await runInit(m.deps);

        assert.equal(result.outcome, 'configured', answer);
        assert.equal(count(m.asked, 'project'), 2, answer);
        assert.match(m.shown.join('\n'), says, answer);
        assert.deepEqual(readdirSync(join(home, '.ssh')), [], answer);
        assert.deepEqual(readdirSync(above), ['home'], answer);
        if (mustNotExist !== undefined) assert.equal(existsSync(join(home, mustNotExist)), false, answer);
        assert.equal(readFileSync(join(home, 'notes.txt'), 'utf8'), 'notes\n', answer);
      }
    },
  );

  it('says why when the directory cannot be created, and asks again', LIMIT, async (t) => {
    if (process.getuid?.() === 0) {
      t.skip('the superuser can write into any directory');
      return;
    }
    const m = machine({ answers: [...UNTIL_PROJECT, '~/locked/project', '~/fine'] });
    mkdirSync(join(m.home, 'locked'), { mode: 0o500 });

    const result = await runInit(m.deps);

    assert.equal(result.outcome, 'configured');
    assert.equal(count(m.asked, 'project'), 2);
    assert.match(m.shown.join('\n'), /디렉터리를 만들지 못했습니다 \(EACCES\)/);
    assert.deepEqual(readdirSync(join(m.home, 'locked')), []);
  });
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

  it(
    'prepares every file before the first takes its place: one that cannot be prepared changes nothing',
    LIMIT,
    async () => {
      // Whichever of the three cannot be written under its temporary name, no file has moved yet.
      for (const name of ['slack.env', 'agent.env', 'config.json']) {
        const m = machine({ answers: FRESH, force: true });
        place(m.files.config, 'the old configuration');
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
    place(m.files.config, 'the old configuration');
    block(m.files.backup);
    mkdirSync(m.files.project);
    const before = snapshot(m.home);

    const result = await runInit(m.deps);

    assert.deepEqual(result, { outcome: 'failed' });
    assert.deepEqual(snapshot(m.home), before);
    assert.match(m.shown.at(-1) ?? '', /설정 파일은 쓰지 않았습니다/);
  });

  it('puts the old configuration back when the first file cannot take its place', LIMIT, async () => {
    const m = machine({ answers: FRESH, force: true });
    place(m.files.config, 'the old configuration');
    block(m.files.slack);
    mkdirSync(m.files.project);
    const before = snapshot(m.home);

    const result = await runInit(m.deps);

    assert.deepEqual(result, { outcome: 'failed' });
    assert.deepEqual(snapshot(m.home), before);
    assert.match(m.shown.at(-1) ?? '', /설정 파일은 쓰지 않았습니다/);
  });

  it('leaves no config.json beside new secrets when a later file cannot take its place', LIMIT, async () => {
    for (const force of [false, true]) {
      const m = machine({ answers: FRESH, force });
      if (force) place(m.files.config, 'the old configuration');
      block(m.files.agent);

      const result = await runInit(m.deps);

      const label = `force=${force}`;
      assert.deepEqual(result, { outcome: 'failed' }, label);
      // The new tokens are in place, so nothing may pass for a finished setup.
      assert.deepEqual(loadSecrets(m.files.slack), { SLACK_BOT_TOKEN: BOT, SLACK_APP_TOKEN: APP }, label);
      assert.equal(existsSync(m.files.config), false, label);
      assert.equal(existsSync(m.files.backup), force, label);
      if (force) assert.equal(readFileSync(m.files.backup, 'utf8'), 'the old configuration', label);
      assert.deepEqual(temporaries(m.files), [], label);
      assert.match(m.shown.at(-2) ?? '', /설정이 끝나지 않았습니다/, label);
      assert.match(m.shown.at(-1) ?? '', /init을 다시 실행/, label);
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

  it('does not replace a configuration that appeared while the person was answering', LIMIT, async () => {
    const m = machine({
      answers: FRESH,
      pair: async () => {
        place(m.files.config, 'written by another run');
        return { userId: OWNER };
      },
    });

    const result = await runInit(m.deps);

    assert.deepEqual(result, { outcome: 'already_configured' });
    assert.deepEqual(readdirSync(m.files.dir), ['config.json']);
    assert.equal(readFileSync(m.files.config, 'utf8'), 'written by another run');
  });
});

// ----------------------------------------------------------------------------- rules

describe('runInit: nothing is written before the end', () => {
  /** A machine that was set up before: every question of the conversation is asked on it. */
  function setUpBefore(m: Machine): void {
    place(m.files.slack, `SLACK_BOT_TOKEN=${BOT}\nSLACK_APP_TOKEN=${APP}\n`);
    place(m.files.agent, `AWS_BEARER_TOKEN_BEDROCK=${KEY}\n`);
    place(m.files.config, 'the old configuration');
  }

  it('cancels with nothing written when the input ends, at whichever question', LIMIT, async () => {
    for (let given = 0; given < FRESH.length; given += 1) {
      const m = machine({ answers: FRESH.slice(0, given) });
      const before = snapshot(m.home);

      const result = await runInit(m.deps);

      assert.deepEqual(result, { outcome: 'cancelled' }, `after ${given} answers`);
      assert.deepEqual(snapshot(m.home), before, `after ${given} answers`);
      assert.equal(m.asked.length, given + 1, `after ${given} answers`);
      assert.match(m.shown.at(-1) ?? '', /설정 파일은 쓰지 않았습니다/);
    }
  });

  it('cancels with nothing written at the questions of a machine that was set up before', LIMIT, async () => {
    // Keep the tokens? no. Tokens. Retry? yes. Name. Keep the credential? no. Key, region, model, project.
    const answers = ['n', OTHER_BOT, OTHER_APP, 'y', '', 'n', KEY, '', MODEL, ''];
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
    assert.deepEqual(snapshot(m.home), before);
  });

  it('asks a question at most ASK_LIMIT times, then ends as failed with nothing written', LIMIT, async () => {
    assert.equal(ASK_LIMIT, 3);
    const unreachable: BotTokenAnswer = { ok: false, problem: 'unreachable' };
    const refused: BotTokenAnswer = { ok: false, problem: 'refused', code: 'invalid_auth' };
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
      { question: 'project', answers: [BOT, APP, '', KEY, '', MODEL, 'relative', '~', '~/.ssh'] },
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
      assert.deepEqual(snapshot(m.home), before, label);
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
    'asks again when a token or the key is typed as the name, the region, the model or the path',
    LIMIT,
    async () => {
      const m = machine({
        answers: [BOT, APP, BOT, OTHER_APP, 'studio', KEY, KEY, '', APP, MODEL, KEY, ''],
      });

      const result = await runInit(m.deps);

      assert.equal(result.outcome, 'configured');
      assert.deepEqual(
        ['machine', 'region', 'model', 'project'].map((name) => count(m.asked, name)),
        [3, 2, 2, 2],
      );
      assert.equal(m.shown.filter((line) => /토큰이나 키는 여기에 쓸 수 없습니다/.test(line)).length, 5);
      assert.equal(readFileSync(m.files.config, 'utf8'), configText({}));
    },
  );

  it('never takes a Slack token for the Bedrock key, typed or imported', LIMIT, async () => {
    const typed = machine({ answers: [BOT, APP, '', BOT, OTHER_APP, KEY, '', MODEL, ''] });
    const imported = machine({
      answers: [BOT, APP, '', 'y', KEY, MODEL, ''],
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
    assert.deepEqual(questions(imported.asked).slice(3), ['import', 'key', 'model', 'project']);
    // What agent.env holds reaches every agent process: no Slack token may stand in it.
    for (const m of [typed, imported]) {
      assert.deepEqual(loadSecrets(m.files.agent), { AWS_BEARER_TOKEN_BEDROCK: KEY });
    }
    assert.equal(readConfigFile(imported.files.config, { home: imported.home }).agents.claude.model, MODEL);
  });

  it('does not take the imported key for the model as well', LIMIT, async () => {
    const m = machine({
      answers: [BOT, APP, '', 'y', MODEL, ''],
      importClaude: () => ({ key: KEY, region: 'eu-west-1', model: KEY }),
    });

    const result = await runInit(m.deps);

    assert.equal(result.outcome, 'configured');
    assert.deepEqual(questions(m.asked).slice(3), ['import', 'model', 'project']);
    assert.equal(readFileSync(m.files.config, 'utf8'), configText({ region: 'eu-west-1' }));
  });

  it('writes nothing when the name turns out to be the key that was typed after it', LIMIT, async () => {
    const m = machine({ answers: [BOT, APP, KEY, KEY, '', MODEL, ''] });
    mkdirSync(m.files.project);
    const before = snapshot(m.home);

    const result = await runInit(m.deps);

    assert.deepEqual(result, { outcome: 'failed' });
    assert.deepEqual(snapshot(m.home), before);
    assert.match(m.shown.join('\n'), /토큰이나 키와 같은 값이 있어 쓰지 않았습니다/);
    assert.equal(m.unasked(), 0);
  });

  it('knows the credential it keeps: its secret is no model either', LIMIT, async () => {
    const m = machine({ answers: [BOT, APP, '', 'y', '', 'kept-access-secret', MODEL, ''] });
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
        answers: [APP, BOT, BOT, APP, OTHER_BOT, 'y', '', KEY, '', MODEL, ''],
        bot: [refused, { ok: false, problem: 'unreachable' }],
      },
      outcome: 'configured',
    },
    {
      what: 'a token Slack refuses with the token as its code',
      options: {
        answers: [BOT, APP, OTHER_BOT, '', KEY, '', MODEL, ''],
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
      options: { answers: ['y', '', 'y', '', MODEL, ''] },
      prepare: (m) => {
        place(m.files.slack, `SLACK_BOT_TOKEN=${BOT}\nSLACK_APP_TOKEN=${APP}\n`);
        place(m.files.agent, `AWS_BEARER_TOKEN_BEDROCK=${KEY}\n`);
      },
      outcome: 'configured',
    },
    {
      what: 'a key taken from the Claude Code setup',
      options: { answers: [BOT, APP, '', 'y', '', MODEL, ''], importClaude: () => ({ key: KEY }) },
      outcome: 'configured',
    },
    {
      what: 'an import that fails and quotes the key',
      options: {
        answers: [BOT, APP, '', 'y', KEY, '', MODEL, ''],
        importClaude: () => {
          throw loud('the settings could not be read');
        },
      },
      outcome: 'configured',
    },
    {
      what: 'secrets the files could not hold, typed where they are asked for',
      options: {
        answers: [`${BOT} "x" 'y'`, BOT, `${APP} "x" 'y'`, APP, '', `${KEY} "x" 'y'`, KEY, '', MODEL, ''],
      },
      outcome: 'configured',
    },
    {
      what: 'tokens and the key typed where the name, the key, the model and the path are asked',
      options: {
        answers: [BOT, APP, BOT, APP, 'studio', BOT, KEY, '', APP, KEY, MODEL, `relative/${BOT}`, ''],
      },
      outcome: 'configured',
    },
    {
      what: 'the key typed as the machine name before it is asked for',
      options: { answers: [BOT, APP, KEY, KEY, '', MODEL, ''] },
      outcome: 'failed',
    },
    {
      what: 'a question asked too often',
      options: { answers: [BOT, APP, '', KEY, 'mars', 'mars', 'mars'] },
      outcome: 'failed',
    },
    { what: 'input that ends', options: { answers: [BOT, APP, '', KEY] }, outcome: 'cancelled' },
    {
      what: 'a key typed with a stray control character',
      options: { answers: [BOT, APP, '', `${KEY}${ESCAPE}[D`, KEY, '', MODEL, ''] },
      outcome: 'configured',
    },
    {
      what: 'files that cannot be put in their places',
      options: { answers: FRESH },
      prepare: (m) => {
        mkdirSync(join(m.files.agent, 'in the way'), { recursive: true });
      },
      outcome: 'failed',
    },
    {
      what: 'a replaced setup',
      options: { answers: ['n', OTHER_BOT, OTHER_APP, '', 'n', KEY, '', MODEL, ''], force: true },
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
