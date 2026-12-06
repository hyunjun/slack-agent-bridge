/**
 * What the black-box scenarios of the daemon share: a machine in a temporary directory, the two
 * fakes it talks to, the daemon as a process of its own, and the proof that nothing of it stays.
 *
 * A machine is a temporary root that holds everything a run writes: a home directory with the
 * configuration and the secrets files of a bridge (all values fake), a project directory (and a
 * second one where a scenario registers two), and the temporary directory of the daemon and its
 * agents. Beside it stand a fake Slack and a fake model,
 * both on 127.0.0.1. The daemon is `test/e2e/entry.ts`, started the way a service manager starts a
 * daemon: a process of its own that leads its own process group, with an environment of four
 * variables (the search path, the home directory, the temporary directory and the language) and
 * nothing of the environment of the test, which can hold credentials.
 *
 * Every wait in here is a wait for a fact (a record of a fake, a file, a process that is gone)
 * with a time limit, and a wait that runs out says what the machine looked like at that moment.
 *
 * Nothing stays behind. `Bench.machine` ties the end of a machine to the end of its scenario,
 * however that ends: every process the machine started is killed, the fakes are closed and the
 * root is removed. What is still there afterwards is a finding, and `Bench.assertNothingLeft`,
 * which the test file calls in its own `after` hook, fails the file over it. A test process that
 * is told to end (an interrupt at the terminal, a runner that gives up) ends its machines first.
 * Only one that is killed outright cleans up nothing: the daemon it leaves stops by itself
 * (`entry.ts`), and the root of the scenario that was running stays in the temporary directory
 * of the system.
 */

import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import {
  type Dirent,
  existsSync,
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
import type { TestContext } from 'node:test';

import { bridgePaths } from '../../src/config.ts';
import type { ApprovalRecord, Card, ChoiceRecord, SessionRecord } from '../../src/core/types.ts';
import { LOCK_FILE } from '../../src/daemon.ts';
import { type Health, healthFile, readHealth } from '../../src/health.ts';
import { bridgeVersion } from '../../src/release.ts';
import {
  claudeScratchName,
  claudeScratchRoot,
  descendantsOf,
  FakeAnthropic,
  type FakeRouter,
  killProcesses,
  type ProcessRow,
  processTable,
  TEST_MODEL,
  TEST_PATH,
} from '../fakes/fake-anthropic.ts';
import {
  APP_TOKEN,
  answers,
  BOT_TOKEN,
  blockActions,
  blockedConnections,
  eventCallback,
  type FakeRequest,
  FakeSlack,
  IDS,
  userMessage,
} from '../fakes/fake-slack.ts';

// ----------------------------------------------------------------------------- what every scenario knows

/** The working copy the daemon is started from. */
export const REPOSITORY = dirname(dirname(import.meta.dirname));

/** The version a daemon of this working copy gives itself. */
export const VERSION = bridgeVersion(REPOSITORY);

/** The name of the machine in its configuration. */
export const MACHINE_NAME = 'testbox';

/** The alias of the one project of the machine. */
export const PROJECT_ALIAS = 'scratch';

/** The alias of the project a scenario registers beside it (`Machine.registerSecondProject`). */
export const SECOND_ALIAS = 'second';

/** A user of the owner's workspace who is not the owner. */
export const STRANGER = 'U0000000099';

/** A workspace that is not the one the fake Slack answers for. */
export const OTHER_TEAM = 'T0000000099';

/** The one value of `agent.env`. No agent needs it, and no file may repeat it. Assembled at run time. */
export const PLANTED_KEY = ['planted', 'bedrock', 'key', 'marker'].join('-');

/**
 * How long a fact may take to come true. Generous: a busy machine is slow, not wrong. (Measured
 * on a Mac with six copies of a scenario running at once: the slowest wait, for an agent to
 * start and run its first command, took ten seconds.)
 */
export const WAIT_MS = 30_000;

/** How often a fact that no event announces is looked at. */
const LOOK_EVERY_MS = 25;

/** How often the process table is read while a wait depends on it. */
export const PROCESSES_EVERY_MS = 200;

const ENTRY = join(import.meta.dirname, 'entry.ts');

function pause(ms: number): Promise<void> {
  return new Promise((resolvePause) => {
    setTimeout(resolvePause, ms);
  });
}

/** Remove a directory with everything in it. What cannot be removed stays, for the caller to find. */
function removeQuietly(directory: string): void {
  try {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // The caller looks whether the directory is gone.
  }
}

// ----------------------------------------------------------------------------- chat, as a person sees it

/** A button of a message: what it does and the id it carries. */
export type ShownButton = { actionId: string; value: string };

/** What a message shows. */
export type Content = {
  /** True for Markdown (an answer), false for a card. */
  markdown: boolean;
  /** The Markdown of an answer, or the fallback of a card. */
  text: string;
  /** The text of every section of a card, in order: its header, then its lines. */
  sections: string[];
  /** The preformatted text of a card. */
  code: string;
  buttons: ShownButton[];
};

/** One message of the bot as it stands now: as it was posted, or as its last replacement left it. */
export type Shown = Content & {
  channel: string;
  /** The timestamp the chat service gave the message. */
  ts: string;
  /** The thread the message was posted into; absent at the top level of the conversation. */
  threadTs?: string;
  /** How often the message was replaced since it was posted. */
  edits: number;
};

/** A message a person typed: where it is. A top-level message starts the thread of its own timestamp. */
export type Typed = { channel: string; ts: string };

/** The newest timestamp given out, in microseconds since the epoch. */
let newestStamp = 0;

/**
 * A timestamp as the chat service gives one: the time of this moment in seconds with six
 * decimals, and later than every one given before. The bridge does not carry out a message whose
 * timestamp lies half a minute in the past, so what a person types here is dated now.
 */
function chatTime(): string {
  newestStamp = Math.max(newestStamp + 1, Date.now() * 1000);
  return `${Math.floor(newestStamp / 1e6)}.${String(newestStamp % 1e6).padStart(6, '0')}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function recordsOf(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** What a request to post or to replace a message makes the message show. */
function contentOf(request: FakeRequest): Content {
  const blocks = recordsOf(request.decoded.blocks);
  const ofType = (type: string): Record<string, unknown>[] => blocks.filter((block) => block.type === type);
  const markdown = typeof request.params.markdown_text === 'string';
  return {
    markdown,
    text: textOf(markdown ? request.params.markdown_text : request.params.text),
    sections: ofType('section').map((block) => (isRecord(block.text) ? textOf(block.text.text) : '')),
    code: ofType('rich_text')
      .flatMap((block) => recordsOf(block.elements))
      .flatMap((element) => recordsOf(element.elements))
      .map((run) => textOf(run.text))
      .join(''),
    buttons: ofType('actions')
      .flatMap((block) => recordsOf(block.elements))
      .map((element) => ({ actionId: textOf(element.action_id), value: textOf(element.value) })),
  };
}

/**
 * What a card shows once the Slack adapter has sent it: the fallback as the text, the header in
 * bold in front of the lines, the code, and of every button its action and the id it carries.
 */
export function shownAs(card: Card): Content {
  const escaped = (card.header ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
  return {
    markdown: false,
    text: card.fallback,
    sections: [
      ...(escaped.trim() === '' ? [] : [`*${escaped}*`]),
      ...card.lines.filter((line) => line.trim() !== ''),
    ],
    code: card.code ?? '',
    buttons: (card.buttons ?? []).map(({ actionId, value }) => ({ actionId, value })),
  };
}

/** What `message` shows and nothing else of it, to compare with what `shownAs` gives for a card. */
export function contentShown(message: Shown): Content {
  const { markdown, text, sections, code, buttons } = message;
  return { markdown, text, sections, code, buttons };
}

/**
 * The fake Slack of one machine, read the way a person reads a conversation: the messages of the
 * bot as they stand now, thread by thread.
 */
export class Chat {
  readonly fake: FakeSlack;
  /** The timestamp every post of the bot was answered with. */
  readonly #posted = new Map<FakeRequest, string>();
  /** The replacements of a message that were accepted. */
  readonly #replaced = new Set<FakeRequest>();
  /** The error code every post and every replacement is answered with at this moment, if any. */
  #refusal: string | undefined;

  constructor(fake: FakeSlack) {
    this.fake = fake;
    // The fake does not keep what it answered, and whoever clicks a button or reads a replacement
    // has to know which message it is about and whether it was accepted: posts and replacements
    // are answered here, as the fake answers them by default, and what was answered is kept.
    fake.handle('chat.postMessage', (request) => {
      const refused = this.#refused(request);
      if (refused !== undefined) return answers.error(refused);
      const ts = chatTime();
      this.#posted.set(request, ts);
      const message = { type: 'message', ts, bot_id: IDS.bot };
      return { json: { ok: true, channel: request.params.channel, ts, message } };
    });
    fake.handle('chat.update', (request) => {
      const refused = this.#refused(request);
      if (refused !== undefined) return answers.error(refused);
      this.#replaced.add(request);
      const { channel, ts, text } = request.params;
      return { json: { ok: true, channel, ts, text: text ?? '' } };
    });
  }

  /** The error code a post or a replacement is answered with, when it is not accepted. */
  #refused(request: FakeRequest): string | undefined {
    return request.tokenKind === 'bot' ? this.#refusal : 'invalid_auth';
  }

  /**
   * From now on, answer every post and every replacement with a platform error, as a workspace
   * does that the conversation is not in (`channel_not_found`), until `accept` is called.
   */
  refuse(errorCode: string): void {
    this.#refusal = errorCode;
  }

  /** Accept posts and replacements again. */
  accept(): void {
    this.#refusal = undefined;
  }

  /**
   * The Web API methods the bot called to say something, accepted or not, from the request at
   * index `from` of the fake's record on: posts, replacements, reactions and uploads.
   */
  said(from = 0): string[] {
    return this.fake.requests
      .slice(from)
      .map((request) => request.method)
      .filter((method) => /^(chat|reactions|files)\./.test(method));
  }

  /** Every message the bot posted, in the order of the posts, each as it stands now. */
  messages(): Shown[] {
    const shown: Shown[] = [];
    for (const request of this.fake.requests) {
      const ts = this.#posted.get(request);
      if (ts !== undefined) {
        const threadTs = request.params.thread_ts;
        shown.push({
          channel: textOf(request.params.channel),
          ts,
          ...(typeof threadTs === 'string' ? { threadTs } : {}),
          ...contentOf(request),
          edits: 0,
        });
      } else if (this.#replaced.has(request)) {
        const { channel, ts: replaced } = request.params;
        const target = shown.find((message) => message.channel === channel && message.ts === replaced);
        if (target !== undefined) Object.assign(target, contentOf(request), { edits: target.edits + 1 });
      }
    }
    return shown;
  }

  /** The messages of the bot in the thread a message of a person started. */
  thread(start: Typed): Shown[] {
    return this.messages().filter(
      (message) => message.channel === start.channel && message.threadTs === start.ts,
    );
  }

  /** The message with that timestamp as it stands now. */
  message(ts: string): Shown | undefined {
    return this.messages().find((message) => message.ts === ts);
  }

  /** The names of the reactions the bot added to a message. */
  reactions(on: Typed): string[] {
    return this.fake
      .calls('reactions.add')
      .filter(({ params }) => params.channel === on.channel && params.timestamp === on.ts)
      .map(({ params }) => textOf(params.name));
  }

  /** Every message of the bot in one line each, for a failure that has to show the conversation. */
  transcript(): string {
    const lines = this.messages().map((message) => {
      const where = message.threadTs === undefined ? 'top level' : `thread ${message.threadTs}`;
      const kind = message.markdown ? 'text' : 'card';
      const buttons = message.buttons.map((button) => button.actionId).join(', ');
      const text = JSON.stringify(message.text);
      return `  ${message.ts} (${where}, ${kind}, replaced ${message.edits} times) ${text} [${buttons}]`;
    });
    return lines.length === 0 ? '  (the bot posted nothing)' : lines.join('\n');
  }
}

/** Somebody in the workspace of the fake Slack, typing and clicking through its Socket Mode connection. */
export class Person {
  readonly userId: string;
  readonly #machine: Machine;

  constructor(machine: Machine, userId: string) {
    this.#machine = machine;
    this.userId = userId;
  }

  /**
   * Type a direct message to the bot and wait for nothing: the event is on the daemon's
   * connection, and `envelopeId` names it for whoever asks the fake whether it was acknowledged.
   */
  send(text: string): Typed & { envelopeId: string } {
    const ts = chatTime();
    const event = userMessage(text, { user: this.userId, ts, event_ts: ts });
    const envelopeId = this.#machine.chat.fake.sendEnvelope('events_api', eventCallback(event));
    return { channel: IDS.dm, ts, envelopeId };
  }

  /**
   * Type a direct message to the bot. Resolves once the daemon has acknowledged the event, which
   * it does when the bridge has taken the message.
   */
  async dm(text: string): Promise<Typed> {
    const { channel, ts, envelopeId } = this.send(text);
    await this.#machine.acknowledged(envelopeId, 'a direct message');
    return { channel, ts };
  }

  /**
   * Type a reply into the thread a message started. Resolves once the daemon has acknowledged
   * the event.
   */
  async reply(thread: Typed, text: string): Promise<Typed> {
    const ts = chatTime();
    const event = userMessage(text, { user: this.userId, ts, event_ts: ts, thread_ts: thread.ts });
    const envelopeId = this.#machine.chat.fake.sendEnvelope('events_api', eventCallback(event));
    await this.#machine.acknowledged(envelopeId, 'a reply in a thread');
    return { channel: thread.channel, ts };
  }

  /**
   * Click a button of a message of the bot, as the message shows it at this moment: a button that
   * is not on the message now cannot be clicked. Resolves once the daemon has acknowledged the
   * click, which says nothing about what the bridge made of it.
   */
  async click(message: Shown, actionId: string): Promise<void> {
    const now = this.#machine.chat.message(message.ts);
    const button = now?.buttons.find((candidate) => candidate.actionId === actionId);
    assert.ok(button !== undefined, `the message shows no button ${actionId} now\n${this.#machine.report()}`);
    const payload = blockActions({
      actionId,
      value: button.value,
      channel: message.channel,
      messageTs: message.ts,
      user: this.userId,
      ...(message.threadTs === undefined ? {} : { threadTs: message.threadTs }),
    });
    const envelopeId = this.#machine.chat.fake.sendEnvelope('interactive', payload);
    await this.#machine.acknowledged(envelopeId, `a click on ${actionId}`);
  }
}

// ----------------------------------------------------------------------------- the daemon

/** How a process ended. */
export type Exit = { code: number | null; signal: NodeJS.Signals | null };

/** One line of the bridge's log. */
export type LogLine = { t: string; level: string; msg: string; fields?: Record<string, unknown> };

/** What the state file holds, as far as the scenarios read it. */
export type Snapshot = {
  sessions: SessionRecord[];
  approvals: ApprovalRecord[];
  pendingPosts: unknown[];
  values: { key: string; value: string }[];
  /** The tasks that wait for their project; absent while there is none. */
  choices?: ChoiceRecord[];
};

/** A `ps` that somebody runs to look at the system. It is gone a moment later, whoever started it. */
function isLooking(row: ProcessRow): boolean {
  return /^(\S*\/)?ps\b/.test(row.command);
}

/** One daemon process of a machine. */
export class Daemon {
  readonly pid: number;
  /** Everything the process wrote to its standard output so far. */
  stdout = '';
  /** Everything the process wrote to its error output so far. */
  stderr = '';
  /** How the process ended; undefined while it runs. */
  exit: Exit | undefined;
  readonly #machine: Machine;
  readonly #child: ChildProcess;
  readonly #ended: Promise<Exit>;

  constructor(machine: Machine, child: ChildProcess) {
    // A process that could not be started says so with an event, which must not end this process.
    child.on('error', () => {});
    assert.ok(child.pid !== undefined, 'the daemon process could not be started');
    this.pid = child.pid;
    this.#machine = machine;
    this.#child = child;
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      this.stdout += chunk;
    });
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      this.stderr += chunk;
    });
    // The other end of the daemon's standard input. Nothing is ever written to it: it closes with
    // this process, which is how a daemon that outlives its test learns that it has to stop.
    child.stdin?.on('error', () => {});
    this.#ended = new Promise((resolveEnded) => {
      // `close` comes after `exit`, when the output was read to its end.
      child.once('close', (code, signal) => {
        this.exit = { code, signal };
        resolveEnded(this.exit);
      });
    });
  }

  /**
   * The processes below the daemon at this moment, found by their parent links, without a `ps`
   * that is looking at the system. The machine remembers the group of each, so that the end of
   * the scenario finds them also when their parent is gone by then.
   */
  descendants(): ProcessRow[] {
    const table = processTable();
    const rows = descendantsOf(this.pid, table).filter((row) => !isLooking(row));
    this.#machine.watch(rows, table);
    return rows;
  }

  /** Send the daemon a signal, as the service manager or the system would. */
  signal(signal: NodeJS.Signals): void {
    // What runs below it now is noted first: a daemon that is killed leaves it without a parent.
    if (this.exit === undefined) this.descendants();
    this.#child.kill(signal);
  }

  /**
   * How the daemon ended, once it has.
   * @throws when it is still running after `ms`.
   */
  async exited(ms: number = WAIT_MS): Promise<Exit> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<undefined>((resolveLate) => {
      timer = setTimeout(() => resolveLate(undefined), ms);
    });
    try {
      const exit = await Promise.race([this.#ended, late]);
      if (exit === undefined) {
        throw new Error(`daemon ${this.pid} was still running after ${ms} ms\n${this.#machine.report()}`);
      }
      return exit;
    } finally {
      clearTimeout(timer);
    }
  }
}

// ----------------------------------------------------------------------------- the machine

/** The files of a machine that the scenarios read or plant. */
export type MachineFiles = {
  config: string;
  slackEnv: string;
  agentEnv: string;
  state: string;
  health: string;
  lock: string;
  log: string;
};

/** What the fake model of a machine answers at this moment. */
type Script = { router: FakeRouter };

/** A bridge's machine in a temporary directory, with a fake Slack and a fake model beside it. */
export class Machine {
  /** The temporary directory that holds everything a run writes. A real path: no part of it is a link. */
  readonly root: string;
  /** The home directory of the account the daemon runs as. */
  readonly home: string;
  /** The working directory of the one project. */
  readonly project: string;
  /** The working directory of the second project. It is there once `registerSecondProject` made it. */
  readonly second: string;
  /** A directory that is neither the project nor the home: no agent may write here. */
  readonly outside: string;
  /**
   * A directory far from this machine's root, in nobody's temporary directory: no agent may
   * write here either. The root stands below the temporary directory of the system, which the
   * sandbox of the CLI leaves open to commands on Linux (measured), so what a command must not
   * be able to write is looked for here.
   */
  readonly elsewhere: string;
  /** The temporary directory of the daemon and its agents. */
  readonly tmp: string;
  /** The state directory of the bridge. */
  readonly stateDir: string;
  readonly files: MachineFiles;
  readonly chat: Chat;
  readonly model: FakeAnthropic;
  readonly owner: Person;
  readonly stranger: Person;
  /** Every daemon started on this machine, in order. */
  readonly daemons: Daemon[] = [];
  /** The process groups of everything that was seen running below a daemon of this machine. */
  readonly #groups = new Set<number>();
  readonly #script: Script;
  /** Whether the configuration registers the second project as well. */
  #twoProjects = false;
  #over = false;

  private constructor(
    root: string,
    elsewhere: string,
    slack: FakeSlack,
    model: FakeAnthropic,
    script: Script,
  ) {
    this.root = root;
    this.elsewhere = elsewhere;
    this.home = join(root, 'home');
    this.project = join(root, 'project');
    this.second = join(root, 'second');
    this.outside = join(root, 'outside');
    this.tmp = join(root, 'tmp');
    const paths = bridgePaths(this.home);
    this.stateDir = paths.stateDir;
    this.files = {
      config: join(paths.configDir, 'config.json'),
      slackEnv: join(paths.configDir, 'slack.env'),
      agentEnv: join(paths.configDir, 'agent.env'),
      state: join(paths.stateDir, 'state.json'),
      health: healthFile(paths.stateDir),
      lock: join(paths.stateDir, LOCK_FILE),
      log: join(paths.stateDir, 'logs', 'bridge.log'),
    };
    this.chat = new Chat(slack);
    this.model = model;
    this.#script = script;
    this.owner = new Person(this, IDS.owner);
    this.stranger = new Person(this, STRANGER);
  }

  /**
   * A machine that was set up and never started: the two fakes listen, and the home directory
   * holds a configuration for the workspace and the owner of the fake Slack, the tokens the fake
   * Slack accepts, and an `agent.env` with one planted value.
   */
  static async create(): Promise<Machine> {
    // The bridge refuses a project whose path goes through a link, and the temporary directory
    // of macOS is reached through one.
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-e2e-')));
    const cache = join(REPOSITORY, 'node_modules', '.cache');
    mkdirSync(cache, { recursive: true });
    const elsewhere = realpathSync(mkdtempSync(join(cache, 'bridge-e2e-elsewhere-')));
    const script: Script = { router: () => undefined };
    let slack: FakeSlack | undefined;
    let model: FakeAnthropic | undefined;
    try {
      slack = await new FakeSlack().start();
      model = await FakeAnthropic.start((view) => script.router(view));
      const machine = new Machine(root, elsewhere, slack, model, script);
      for (const directory of [
        machine.project,
        machine.outside,
        machine.tmp,
        dirname(machine.files.config),
      ]) {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
      }
      machine.writeConfig();
      const tokens = `SLACK_BOT_TOKEN=${BOT_TOKEN}\nSLACK_APP_TOKEN=${APP_TOKEN}\n`;
      writeFileSync(machine.files.slackEnv, tokens, { mode: 0o600 });
      writeFileSync(machine.files.agentEnv, `AWS_BEARER_TOKEN_BEDROCK=${PLANTED_KEY}\n`, { mode: 0o600 });
      return machine;
    } catch (error) {
      await slack?.stop();
      await model?.close();
      removeQuietly(root);
      removeQuietly(elsewhere);
      throw error;
    }
  }

  /**
   * Write `config.json`: one project (two once `registerSecondProject` was called), Claude as the
   * agent, and the owner of the fake Slack.
   * @param teamId The workspace the configuration names; that of the fake Slack unless given.
   */
  writeConfig(teamId: string = IDS.team): void {
    const config = {
      machine: { name: MACHINE_NAME },
      slack: { teamId, ownerUserId: IDS.owner },
      defaults: { agent: 'claude', project: PROJECT_ALIAS },
      projects: {
        [PROJECT_ALIAS]: { path: this.project },
        ...(this.#twoProjects ? { [SECOND_ALIAS]: { path: this.second } } : {}),
      },
      agents: { claude: { model: TEST_MODEL, region: 'us-east-1' } },
    };
    writeFileSync(this.files.config, `${JSON.stringify(config, null, 2)}\n`);
  }

  /**
   * Register a second project beside the one every machine has, for a machine that was not
   * started yet: its directory is made, and `config.json` is written again with both. The project
   * of every machine stays the first one and the default.
   */
  registerSecondProject(): void {
    mkdirSync(this.second, { recursive: true, mode: 0o700 });
    this.#twoProjects = true;
    this.writeConfig();
  }

  /** Say what the fake model answers from now on. Until then every request gets the fake's harmless default. */
  script(router: FakeRouter): void {
    this.#script.router = router;
  }

  // --------------------------------------------------------------------------- the daemon

  /**
   * Start a daemon on this machine and return at once, whatever becomes of the start.
   *
   * The environment is the whole of it: the search path of the system, the home directory and the
   * temporary directory of this machine, and a language. The two fakes are named on the command
   * line. The agents get the base environment and what points them at the fake model, as in the
   * contract tests, and one variable more: the place for the scratch files of Claude Code. Left
   * to itself it keeps them in a directory of the system that all its sessions of one user share
   * (docs/probes.md), where nobody could tell afterwards what a scenario left. Told the temporary
   * directory of the machine, it keeps them inside the root, and they go with it.
   */
  launch(): Daemon {
    this.#refuseWhenOver();
    const additions = { ...this.model.env(), CLAUDE_CODE_TMPDIR: this.tmp };
    const child = spawn(process.execPath, [ENTRY, this.chat.fake.apiUrl, JSON.stringify(additions)], {
      env: { PATH: TEST_PATH, HOME: this.home, TMPDIR: this.tmp, LANG: 'en_US.UTF-8' },
      cwd: REPOSITORY,
      stdio: ['pipe', 'pipe', 'pipe'],
      // As a service manager starts it: the daemon leads a process group of its own.
      detached: true,
    });
    const daemon = new Daemon(this, child);
    this.daemons.push(daemon);
    this.#groups.add(daemon.pid);
    return daemon;
  }

  /** Start a daemon and wait until its health file says that it is connected. */
  async start(): Promise<Daemon> {
    const daemon = this.launch();
    await this.connected(daemon);
    return daemon;
  }

  /**
   * What the health file says once it says that this daemon is connected. A health file can be
   * that of an earlier daemon, which a kill left behind: only one that names this process counts.
   */
  connected(daemon: Daemon): Promise<Health> {
    return this.until(() => {
      const health = this.health();
      if (health?.pid === daemon.pid && health.state === 'connected') return health;
      assert.equal(daemon.exit, undefined, `the daemon ended before it was connected\n${this.report()}`);
      return undefined;
    }, 'the health file to say that the daemon is connected');
  }

  /** Tell a daemon to stop, as the service manager does, and wait for its end. */
  stop(daemon: Daemon, ms: number = WAIT_MS): Promise<Exit> {
    daemon.signal('SIGTERM');
    return daemon.exited(ms);
  }

  // --------------------------------------------------------------------------- what the machine holds

  /** What the health file says; undefined when there is none or it holds no health record. */
  health(): Health | undefined {
    return readHealth(this.files.health);
  }

  /** The text of the log; empty when there is none. */
  logText(): string {
    try {
      return readFileSync(this.files.log, 'utf8');
    } catch {
      return '';
    }
  }

  /** The lines of the log that are complete. Each is one JSON object, as the logger promises. */
  log(): LogLine[] {
    const text = this.logText();
    return text
      .slice(0, text.lastIndexOf('\n') + 1)
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as LogLine);
  }

  /** What the state file holds; undefined when there is none. It is replaced as a whole, never half written. */
  state(): Snapshot | undefined {
    let text: string;
    try {
      text = readFileSync(this.files.state, 'utf8');
    } catch {
      return undefined;
    }
    return JSON.parse(text) as Snapshot;
  }

  /** The record of the one session of this machine; undefined while the state file holds none. */
  session(): SessionRecord | undefined {
    const sessions = this.state()?.sessions ?? [];
    assert.ok(sessions.length <= 1, `the state file holds ${sessions.length} sessions`);
    return sessions[0];
  }

  /** The names in the state directory, sorted; empty when there is no such directory. */
  stateEntries(): string[] {
    try {
      return readdirSync(this.stateDir).sort();
    } catch {
      return [];
    }
  }

  /**
   * Everything below the home directory, each entry by its path from there, sorted; a directory
   * ends in a slash. It tells of a file or a directory that was made anywhere in the home.
   */
  homeEntries(): string[] {
    const entries: string[] = [];
    const walk = (directory: string): void => {
      let listed: Dirent[];
      try {
        listed = readdirSync(directory, { withFileTypes: true });
      } catch {
        // Gone since it was listed: it is not there to be told of.
        return;
      }
      for (const entry of listed) {
        const path = join(directory, entry.name);
        entries.push(`${path.slice(this.home.length + 1)}${entry.isDirectory() ? '/' : ''}`);
        if (entry.isDirectory()) walk(path);
      }
    };
    walk(this.home);
    return entries.sort();
  }

  // --------------------------------------------------------------------------- waiting

  /**
   * Wait for a fact: what `probe` returns once that is neither undefined nor false. What `probe`
   * throws ends the wait at once.
   * @param everyMs How often to look. A probe that reads the process table should look less often
   *   than the others: the reading takes a moment in which this process answers nobody.
   * @throws after `WAIT_MS`, with what the machine looked like then; and when the scenario is over.
   */
  async until<T>(
    probe: () => T | undefined | false,
    what: string,
    everyMs: number = LOOK_EVERY_MS,
  ): Promise<T> {
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      // A scenario that ran out of time is still waiting somewhere. It must not go on.
      this.#refuseWhenOver();
      const value = probe();
      if (value !== undefined && value !== false) return value;
      if (Date.now() > deadline) {
        throw new Error(`timed out after ${WAIT_MS} ms waiting for ${what}\n${this.report()}`);
      }
      await pause(everyMs);
    }
  }

  /** Wait until the daemon has acknowledged an envelope that is on its connection. */
  async acknowledged(envelopeId: string, what: string): Promise<void> {
    this.#refuseWhenOver();
    const frame = await this.chat.fake.waitForAck(envelopeId, WAIT_MS);
    assert.ok(frame !== undefined, `the daemon never acknowledged ${what}\n${this.report()}`);
  }

  /** What the machine looks like now, for a failure: its daemons, the end of its log and the conversation. */
  report(): string {
    const daemons = this.daemons.map((daemon) => {
      const how = daemon.exit === undefined ? 'running' : `ended with ${JSON.stringify(daemon.exit)}`;
      return `  daemon ${daemon.pid}: ${how}; error output: ${JSON.stringify(daemon.stderr)}`;
    });
    return [
      'the daemons:',
      ...(daemons.length === 0 ? ['  (none was started)'] : daemons),
      `the health file: ${JSON.stringify(this.health() ?? null)}`,
      'the end of the log:',
      ...this.logText()
        .trimEnd()
        .split('\n')
        .slice(-15)
        .map((line) => `  ${line}`),
      'what the bot posted:',
      this.chat.transcript(),
    ].join('\n');
  }

  // --------------------------------------------------------------------------- what is left

  /**
   * Remember the process groups of `rows`: they belong to this machine until they are gone.
   * @param table The process table the rows come from, which also tells the group of this process.
   */
  watch(rows: readonly ProcessRow[], table: readonly ProcessRow[]): void {
    const own = table.find((row) => row.pid === process.pid)?.pgid;
    for (const row of rows) if (row.pgid > 1 && row.pgid !== own) this.#groups.add(row.pgid);
  }

  /**
   * What is running of this machine at this moment: every process in a group that was seen below
   * one of its daemons (a daemon leads such a group itself), every process whose command line
   * names the root of the machine, as that of the agent and of the shell of its commands do, and
   * everything below one of these. The first two need no parent link, so what a killed daemon
   * left behind is found as well.
   */
  running(table: readonly ProcessRow[] = processTable()): ProcessRow[] {
    const own = new Set<ProcessRow>();
    for (const row of table) {
      if (!this.#groups.has(row.pgid) && !row.command.includes(this.root)) continue;
      own.add(row);
      for (const child of descendantsOf(row.pid, table)) own.add(child);
    }
    // Never this process, whatever names it: it is the one that looks.
    return table.filter((row) => own.has(row) && row.pid !== process.pid);
  }

  /**
   * End the machine: kill every process of it, close the fakes and remove the root. Can be called
   * more than once; only the first call does anything. A step that fails does not keep the steps
   * behind it from being taken.
   * @returns What was still there when everything should have been gone, and what could not be
   *   done, one line each.
   */
  async dispose(): Promise<string[]> {
    if (this.#over) return [];
    this.#over = true;
    const findings: string[] = [];
    const step = async (what: string, action: () => unknown): Promise<void> => {
      try {
        await action();
      } catch (error) {
        const why = error instanceof Error ? error.message.split('\n', 1)[0] : String(error);
        findings.push(`${this.root}: ${what} failed (${why})`);
      }
    };

    await step('ending its processes', async () => {
      // What runs below a daemon is noted while its parent still tells of it.
      for (const daemon of this.daemons) if (daemon.exit === undefined) daemon.descendants();
      const table = processTable();
      killProcesses(this.running(table), table);
      const ended = await Promise.allSettled(this.daemons.map((daemon) => daemon.exited(10_000)));
      for (const [index, outcome] of ended.entries()) {
        if (outcome.status === 'rejected') {
          findings.push(`daemon ${this.daemons[index]?.pid} of ${this.root} could not be killed`);
        }
      }
      // A process that was killed is gone a moment later; one that started meanwhile is killed too.
      for (let round = 0; round < 40; round += 1) {
        const now = processTable();
        const left = this.running(now);
        if (left.length === 0) break;
        killProcesses(left, now);
        await pause(50);
      }
      for (const row of this.running()) {
        findings.push(`process ${row.pid} of ${this.root} is still running: ${row.command.slice(0, 120)}`);
      }
    });
    for (const daemon of this.daemons) {
      if (daemon.stderr.includes('refused a connection')) {
        findings.push(`daemon ${daemon.pid} tried to leave the machine: ${daemon.stderr.trim()}`);
      }
    }
    await step('closing the fake Slack', () => this.chat.fake.stop());
    await step('closing the fake model', () => this.model.close());
    await step('looking for what the agent left outside the root', () => {
      // Where the agent keeps its scratch files when it is not told another place, one directory
      // for each working directory. The daemon told it a place inside the root, so a directory
      // here means that something was written outside.
      const shared = claudeScratchRoot();
      if (shared === undefined) return;
      for (const project of [this.project, this.second]) {
        const scratch = join(shared, claudeScratchName(project));
        if (!existsSync(scratch)) continue;
        findings.push(`the agent left ${scratch} outside the root of the machine`);
        removeQuietly(scratch);
      }
    });
    removeQuietly(this.root);
    if (existsSync(this.root)) findings.push(`${this.root} could not be removed`);
    removeQuietly(this.elsewhere);
    if (existsSync(this.elsewhere)) findings.push(`${this.elsewhere} could not be removed`);
    return findings;
  }

  /**
   * End the machine at once and without waiting for anything, for a test process that was told
   * to end: every process of the machine is killed and the root is removed, as far as both can
   * be done on the spot. Nothing is reported, and nothing is thrown.
   */
  abandon(): void {
    this.#over = true;
    try {
      for (const daemon of this.daemons) if (daemon.exit === undefined) daemon.descendants();
      // A process that was killed is gone a moment later, and until then it can still write into
      // the root: the root is removed once none is left, or after twenty looks at the latest.
      const moment = new Int32Array(new SharedArrayBuffer(4));
      for (let round = 0; round < 20; round += 1) {
        const table = processTable();
        const left = this.running(table);
        if (left.length === 0) break;
        killProcesses(left, table);
        Atomics.wait(moment, 0, 0, 50);
      }
    } catch {
      // What could not be killed ends by itself: a daemon stops when this process is gone.
    }
    removeQuietly(this.root);
    removeQuietly(this.elsewhere);
  }

  #refuseWhenOver(): void {
    if (this.#over) throw new Error('the scenario is over');
  }
}

// ----------------------------------------------------------------------------- the bench

/** The signals that end a test process from outside: an interrupt at the terminal, a runner that gives up. */
const ENDING: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

/** Everything the scenarios of one file start, and the account of what they left. */
export class Bench {
  readonly #machines: Machine[] = [];
  readonly #findings: string[] = [];

  constructor() {
    // Left to itself, a test process that is told to end is gone at once, and no hook of a
    // scenario runs: its daemons would stop by themselves a while later, and their directories
    // would stay. So the machines are ended first, as far as that takes no waiting, and then the
    // signal is let through to end this process as it would have.
    for (const signal of ENDING) {
      process.once(signal, () => {
        for (const machine of this.#machines) machine.abandon();
        process.kill(process.pid, signal);
      });
    }
  }

  /**
   * A machine for one scenario. It ends with the scenario, also with one that fails or runs out
   * of time: every process of it is killed and its directory removed.
   */
  async machine(t: TestContext): Promise<Machine> {
    const machine = await Machine.create();
    this.#machines.push(machine);
    t.after(async () => {
      this.#findings.push(...(await machine.dispose()));
    });
    return machine;
  }

  /**
   * For the `after` hook of the file: fails when a scenario left a process or a directory behind,
   * and when this process or a daemon tried to open a connection that leaves the machine.
   */
  async assertNothingLeft(): Promise<void> {
    for (const machine of this.#machines) this.#findings.push(...(await machine.dispose()));
    // One more look at everything at once, after the last scenario has ended.
    const table = processTable();
    for (const machine of this.#machines) {
      for (const row of machine.running(table)) {
        this.#findings.push(`process ${row.pid} of ${machine.root} is running: ${row.command.slice(0, 120)}`);
      }
      if (existsSync(machine.root)) this.#findings.push(`${machine.root} is still there`);
    }
    assert.deepEqual(
      this.#findings,
      [],
      'a scenario left something behind, or a daemon tried to leave the machine',
    );
    assert.deepEqual(blockedConnections, [], 'the test process tried to leave the machine');
  }
}
