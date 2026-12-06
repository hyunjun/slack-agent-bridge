/**
 * What `createRuntime` and `limitsOf` promise by themselves, over the fakes; and of `startApp` the
 * order of a start and a stop, as far as a fake of the Slack service on 127.0.0.1 shows it: that
 * it is ready once it is connected, that a stop that comes early ends the start, that its log
 * says why a start failed and its health file that it did, and that the log strikes out the
 * secrets of the machine and nothing else. What a whole bridge does with events is for the
 * black-box tests.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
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
import { join } from 'node:path';
import { after, afterEach, describe, it } from 'node:test';

import { type BaseEnv, buildChildEnv } from '../../src/adapters/env.ts';
import { LaunchError } from '../../src/adapters/launch.ts';
import { createPathIo } from '../../src/adapters/path-io.ts';
import type { SandboxCheck } from '../../src/adapters/sandbox-probe.ts';
import type { SlackIdentity } from '../../src/adapters/slack.ts';
import { sha256 } from '../../src/adapters/system.ts';
import { type App, startApp } from '../../src/app.ts';
import { bridgePaths, type Config, parseConfig } from '../../src/config.ts';
import { approvalSubject } from '../../src/core/approvals.ts';
import { OWNER_DM_KEY, RECEIPT_EMOJI } from '../../src/core/bridge.ts';
import { AVAILABLE_COMMANDS } from '../../src/core/directives.ts';
import { DEFAULT_OUTBOX_OPTIONS, type Outbox } from '../../src/core/outbox.ts';
import {
  ACTIONS,
  controlCard,
  helpText,
  notices,
  noUsableProjectText,
  openFailedCard,
  projectChoiceCard,
  projectChoiceEnded,
  projectsText,
  restartCard,
  statusText,
  versionText,
  withMention,
} from '../../src/core/render.ts';
import type {
  Card,
  InboundAction,
  InboundMessage,
  MessageRef,
  Outgoing,
  SessionRecord,
  ThreadRef,
} from '../../src/core/types.ts';
import { healthFile, readHealth, writeHealth } from '../../src/health.ts';
import { ChatError, type Logger } from '../../src/ports.ts';
import {
  ANNOUNCE_EVERY_MS,
  ANNOUNCED_KEY,
  CLOSE_TIMEOUT_MS,
  createRuntime,
  limitsOf,
  NO_LAUNCH,
  NO_SANDBOX,
  OPEN_TIMEOUT_MS,
  type Runtime,
  type RuntimeParts,
  SHUTDOWN_AGENTS_MS,
  SHUTDOWN_SEND_MS,
} from '../../src/runtime.ts';
import { ManualClock, settle } from '../fakes/clock.ts';
import { FakeChat } from '../fakes/fake-chat.ts';
import {
  FakeDriver,
  ignoresInterrupt,
  oneApproval,
  permissionRequest,
  plainAnswer,
  runsUntilInterrupted,
} from '../fakes/fake-driver.ts';
import {
  APP_TOKEN,
  BOT_TOKEN,
  blockedConnections,
  FakeSlack,
  installLoopbackGuard,
  IDS as SLACK,
} from '../fakes/fake-slack.ts';
import { FakeAwake, FakeProcesses } from '../fakes/fake-system.ts';
import { CounterIds } from '../fakes/ids.ts';
import { MemoryStore } from '../fakes/memory-store.ts';

// `startApp` runs the real Slack clients. They are pointed at a fake on 127.0.0.1, and every
// connection that is not loopback is refused and counted.
installLoopbackGuard();
after(() => {
  assert.deepEqual(blockedConnections, [], 'a client tried to leave the machine');
  // A connection that a stop left open keeps trying to reconnect, and this process would never
  // end. Fail instead of hanging. The timer itself does not keep the process alive.
  setTimeout(() => {
    console.error('the test process could not exit; still active:', process.getActiveResourcesInfo());
    process.exit(1);
  }, 5000).unref();
});

// ----------------------------------------------------------------------------- who and where

const TEAM = 'T0000000001';
const OTHER_TEAM = 'T0000000002';
const OWNER = 'U0000000001';
const BOT = 'U0000000002';
const STRANGER = 'U0000000003';
const OTHER_BOT = 'U0000000004';
const APP = 'A0000000001';
const OTHER_APP = 'A0000000002';
const DM = 'D0000000001';
const CHANNEL = 'C0000000001';
const MACHINE = 'runtime-machine';
const VERSION = '1.2.3-runtime';
const MODEL = 'runtime-model';
const REGION = 'us-east-1';
const GIB = 2 ** 30;

/** Who the connection says the app is. */
const IDENTITY: SlackIdentity = { teamId: TEAM, appId: APP, botUserId: BOT };

/** Assembled at run time: no token-shaped literal in this file. */
const CREDENTIAL = ['a', 'credential', 'only', 'an', 'agent', 'may', 'hold'].join('-');

/** No test here waits for anything but the event loop and the fake on 127.0.0.1. */
const QUICK = { timeout: 30_000 };

type LogLine = {
  level: 'info' | 'warn' | 'error';
  message: string;
  fields: Record<string, unknown> | undefined;
};

/** One machine: a home directory with two projects, its configuration, and a stand-in for every port. */
type World = {
  home: string;
  config: Config;
  base: BaseEnv;
  agentSecrets: Readonly<Record<string, string>>;
  clock: ManualClock;
  chat: FakeChat;
  store: MemoryStore;
  driver: FakeDriver;
  processes: FakeProcesses;
  awake: FakeAwake;
  log: LogLine[];
  runtime: Runtime;
  /** A direct message the owner writes at top level, as the adapter hands it over. */
  dm(text: string, from?: { userId?: string; teamId?: string }): InboundMessage;
  /** A message at the top level of the channel. */
  post(text: string, mentions: string[]): InboundMessage;
};

type WorldOptions = {
  sandbox?: SandboxCheck;
  limits?: Record<string, number>;
  agentSecrets?: Readonly<Record<string, string>>;
  /** What the previous run left in the store; called with the store before the runtime is made. */
  left?: (store: MemoryStore, world: { home: string; clock: ManualClock; chat: FakeChat }) => void;
  parts?: Partial<RuntimeParts>;
  awake?: boolean;
  /** The run before this one on the same machine: its home, clock, chat and store are this run's. */
  after?: World;
};

const homes: string[] = [];
/** The homes that were removed when their test was over. */
const removed: string[] = [];
const worlds: World[] = [];

afterEach(() => {
  try {
    for (const world of worlds) {
      world.chat.assertClean();
      world.driver.assertClean();
      world.processes.assertClean();
    }
  } finally {
    worlds.length = 0;
    for (const home of homes.splice(0)) {
      rmSync(home, { recursive: true, force: true });
      removed.push(home);
    }
  }
});

// A bridge that still writes its state file when its test is over brings its home back.
after(() => {
  assert.deepEqual(
    removed.filter((home) => existsSync(home)),
    [],
    'a bridge wrote into its home after its test was over',
  );
});

function build(options: WorldOptions = {}): World {
  const { after } = options;
  const home = after?.home ?? realpathSync(mkdtempSync(join(tmpdir(), 'bridge-runtime-')));
  if (after === undefined) {
    homes.push(home);
    for (const alias of ['scratch', 'site']) mkdirSync(join(home, 'work', alias), { recursive: true });
    mkdirSync(join(home, 'tmp'));
  }
  const config = parseConfig(
    {
      machine: { name: MACHINE },
      slack: { teamId: TEAM, ownerUserId: OWNER },
      defaults: { agent: 'claude', project: 'scratch' },
      projects: { scratch: { path: '~/work/scratch' }, site: { path: '~/work/site' } },
      agents: { claude: { model: MODEL, effort: 'medium', region: REGION } },
      limits: options.limits ?? {},
    },
    { home },
  );
  const clock = after?.clock ?? new ManualClock();
  const chat = after?.chat ?? new FakeChat(clock, OWNER);
  const store = after?.store ?? new MemoryStore(clock);
  options.left?.(store, { home, clock, chat });
  const driver = new FakeDriver();
  const processes = new FakeProcesses();
  const awake = new FakeAwake();
  const log: LogLine[] = [];
  const line =
    (level: LogLine['level']) =>
    (message: string, fields?: Record<string, unknown>): void => {
      log.push({ level, message, fields });
    };
  const logger: Logger = { info: line('info'), warn: line('warn'), error: line('error') };
  const base: BaseEnv = { path: '/usr/bin:/bin', home, tmpdir: join(home, 'tmp') };
  const agentSecrets = options.agentSecrets ?? { AWS_BEARER_TOKEN_BEDROCK: CREDENTIAL };
  const runtime = createRuntime({
    config,
    home,
    version: VERSION,
    totalMemoryBytes: 8 * GIB,
    base,
    agentSecrets,
    sandbox: options.sandbox ?? { ok: true },
    io: createPathIo({ home }),
    chat,
    store,
    clock,
    ids: new CounterIds(),
    logger,
    drivers: { claude: driver },
    processes,
    ...(options.awake === false ? {} : { awake }),
    ...options.parts,
  });
  const world: World = {
    home,
    config,
    base,
    agentSecrets,
    clock,
    chat,
    store,
    driver,
    processes,
    awake,
    log,
    runtime,
    dm(text, from = {}) {
      const ref = chat.userMessage({ channel: DM }, text);
      return {
        kind: 'message',
        ref,
        surface: 'dm',
        teamId: from.teamId ?? TEAM,
        userId: from.userId ?? OWNER,
        text,
        mentions: [],
        hasFiles: false,
      };
    },
    post(text, mentions) {
      const ref = chat.userMessage({ channel: CHANNEL }, text);
      return {
        kind: 'message',
        ref,
        surface: 'channel',
        teamId: TEAM,
        userId: OWNER,
        text,
        mentions,
        hasFiles: false,
      };
    },
  };
  worlds.push(world);
  return world;
}

/** Let everything that is in flight come to rest, without moving the clock. */
async function rest(world: World): Promise<void> {
  await settle();
  let quiet = false;
  void world.runtime.sessions.settled().then(() => {
    quiet = true;
  });
  // An agent that does not answer keeps the runner from being quiet for as long as the test likes.
  for (let turns = 0; turns < 20 && !quiet; turns += 1) await settle();
}

/** Move the clock a second at a time until nothing the bridge queued for chat is left. */
async function delivered(world: World): Promise<void> {
  await rest(world);
  let drained = false;
  void world.runtime.outbox.drained().then(() => {
    drained = true;
  });
  await settle();
  for (let waited = 0; !drained; waited += 1000) {
    assert.ok(waited < 120_000, 'the outbox did not come to its end in two minutes');
    await world.clock.advanceAndSettle(1000);
    await rest(world);
  }
}

/** Move the clock and let everything that fell due come to rest. */
async function advance(world: World, ms: number): Promise<void> {
  await world.clock.advanceAndSettle(ms);
  await rest(world);
}

/** The thread a top-level message starts. */
function threadOf(message: InboundMessage): ThreadRef {
  return { channel: message.ref.channel, threadTs: message.ref.ts };
}

/** What the bridge said in the thread a message starts, as the chat shows it now, oldest first. */
function said(world: World, message: InboundMessage): Outgoing[] {
  return world.chat.thread(threadOf(message)).map((each) => each.content);
}

function cards(world: World, message: InboundMessage): Card[] {
  return said(world, message).flatMap((content) => (content.kind === 'card' ? [content.card] : []));
}

function card(of: Card): Outgoing {
  return { kind: 'card', card: of };
}

/** The session that lives in the thread a message starts. */
function sessionOf(world: World, message: InboundMessage): SessionRecord {
  const record = world.runtime.sessions.find(threadOf(message));
  assert.ok(record, 'the thread holds no session');
  return record;
}

/** A session as a previous run left it in the store. */
function leftSession(
  home: string,
  thread: ThreadRef,
  at: number,
  fields: Partial<SessionRecord> = {},
): SessionRecord {
  return {
    id: 's-left',
    thread,
    agent: 'claude',
    project: 'scratch',
    cwd: join(home, 'work', 'scratch'),
    mode: 'ask',
    phase: 'dormant',
    title: 'a task of the run before',
    waiting: [],
    createdAt: at,
    activeAt: at,
    processGroups: [],
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    ...fields,
  };
}

/** Whether a promise has settled by now; what is already queued runs first. */
async function settledBy<T>(promise: Promise<T>): Promise<{ done: boolean; value?: T }> {
  const state: { done: boolean; value?: T } = { done: false };
  void promise.then((value) => {
    state.done = true;
    state.value = value;
  });
  await settle();
  return state;
}

// ----------------------------------------------------------------------------- limits

describe('limitsOf', () => {
  const configWith = (limits: Record<string, number>, notify: Record<string, number> = {}): Config =>
    parseConfig(
      {
        machine: { name: MACHINE },
        slack: { teamId: TEAM, ownerUserId: OWNER },
        defaults: { agent: 'claude', project: 'scratch' },
        projects: { scratch: { path: '/work/scratch' } },
        agents: { claude: { model: MODEL, region: REGION } },
        limits,
        notify,
      },
      { home: '/home/user' },
    );

  it('gives the runner every limit of the configuration in milliseconds, and its own two deadlines', () => {
    const config = configWith(
      {
        maxRunningTurns: 3,
        idleCloseSec: 7,
        approvalReminderSec: 11,
        approvalTtlSec: 13,
        turnTimeoutMin: 17,
        dailyTokenCap: 19,
      },
      { mentionAfterSec: 23 },
    );
    assert.deepEqual(limitsOf(config, 64 * GIB), {
      idleCloseMs: 7000,
      approvalReminderMs: 11_000,
      approvalTtlMs: 13_000,
      turnTimeoutMs: 17 * 60_000,
      mentionAfterMs: 23_000,
      dailyTokenCap: 19,
      maxRunningTurns: 3,
      openTimeoutMs: OPEN_TIMEOUT_MS,
      closeTimeoutMs: CLOSE_TIMEOUT_MS,
    });
  });

  it('uses the defaults of the configuration, a mention delay of zero included', () => {
    assert.deepEqual(limitsOf(configWith({}, { mentionAfterSec: 0 }), 8 * GIB), {
      idleCloseMs: 300_000,
      approvalReminderMs: 600_000,
      approvalTtlMs: 7_200_000,
      turnTimeoutMs: 3_600_000,
      mentionAfterMs: 0,
      dailyTokenCap: 20_000_000,
      maxRunningTurns: 2,
      openTimeoutMs: 60_000,
      closeTimeoutMs: 45_000,
    });
  });

  it('lets the memory of the machine decide how many turns run at once only when the configuration does not', () => {
    const open = configWith({});
    const rows: readonly (readonly [number, number])[] = [
      [2 * GIB, 1],
      [6 * GIB, 1],
      [8 * GIB, 2],
      [10 * GIB, 3],
      [16 * GIB, 4],
      [128 * GIB, 4],
      [Number.NaN, 1],
    ];
    for (const [memory, turns] of rows) assert.equal(limitsOf(open, memory).maxRunningTurns, turns);
    assert.equal(limitsOf(configWith({ maxRunningTurns: 9 }), 2 * GIB).maxRunningTurns, 9);
  });

  it('kills at a shutdown before the runner gives up on a close by itself', () => {
    assert.ok(SHUTDOWN_AGENTS_MS < CLOSE_TIMEOUT_MS);
  });
});

// ----------------------------------------------------------------------------- putting it together

describe('createRuntime', QUICK, () => {
  it('reads, sends and starts nothing while it is put together', () => {
    // Every call on the store, by the name of the method, from the moment the runtime is made.
    const asked: string[] = [];
    const watched = (store: MemoryStore): MemoryStore =>
      new Proxy(store, {
        get(target, name) {
          const member: unknown = Reflect.get(target, name);
          if (typeof member !== 'function') return member;
          return (...given: unknown[]): unknown => {
            asked.push(String(name));
            return Reflect.apply(member, target, given);
          };
        },
      });
    // What a previous run left: a session that was at work, a message to send, the owner's conversation.
    const left = new MemoryStore(new ManualClock());
    const thread = { channel: DM, threadTs: '1700000000.000100' };
    left.putSession(leftSession('/home/user', thread, 0, { phase: 'running' }));
    left.putPendingPost({
      id: 'post-of-the-run-before',
      to: thread,
      item: { kind: 'markdown', text: 'What the run before still had to say.' },
      createdAt: 0,
    });
    left.setValue(OWNER_DM_KEY, DM);
    const world = build({ parts: { store: watched(left) } });
    const { runtime } = world;
    assert.deepEqual(asked, [], 'the store was not asked anything');
    assert.deepEqual(world.chat.calls(), []);
    assert.equal(world.clock.pending(), 0);
    assert.deepEqual(world.driver.opened, []);
    assert.deepEqual(world.processes.kills, []);
    assert.equal(world.processes.bootIdCalls, 0);
    assert.deepEqual(world.log, []);
    assert.equal(runtime.bridge(), undefined);
    assert.deepEqual(runtime.limits, limitsOf(world.config, 8 * GIB));
    assert.deepEqual([...runtime.projects.aliases], ['scratch', 'site']);
    assert.equal(runtime.projects.defaultAlias, 'scratch');
    assert.deepEqual(runtime.projects.open('site'), { cwd: join(world.home, 'work', 'site') });
  });

  it('hands the runner the limits of the configuration', async () => {
    const world = build({ limits: { idleCloseSec: 30 } });
    world.driver.script(plainAnswer('The notes are in order.'));
    const bridge = world.runtime.open(IDENTITY);
    const task = world.dm('scratch: please look at the notes of this project');
    await bridge.handle(task);
    await delivered(world);
    const agent = world.driver.session(sessionOf(world, task).id);
    assert.equal(sessionOf(world, task).phase, 'idle');

    // The clock moved while the answer was sent; the agent is closed thirty seconds after its turn.
    const idleFor = world.clock.now() - new ManualClock().now();
    await advance(world, 30_000 - idleFor - 1);
    assert.equal(agent.closed, false);
    await advance(world, 1);
    assert.equal(agent.closed, true);
    assert.equal(sessionOf(world, task).phase, 'dormant');
  });

  it('asks the owner in which project a task that names none is to run, the default project first, and starts it there at the click, with what the configuration says of the agent', async () => {
    const world = build();
    world.driver.script(runsUntilInterrupted());
    const bridge = world.runtime.open(IDENTITY);
    const task = world.dm('please look at the notes of this project');
    await bridge.handle(task);
    await delivered(world);

    // The machine has two projects: nothing starts in the default one by itself. The message has
    // its receipt, and its thread the card that asks, with the projects of the configuration.
    assert.equal(world.runtime.sessions.find(threadOf(task)), undefined);
    assert.equal(world.driver.opened.length, 0, 'no agent is opened');
    assert.deepEqual(world.chat.reactions(task.ref), [RECEIPT_EMOJI]);
    const [waiting] = world.store.listChoices();
    assert.ok(waiting !== undefined, 'the task is kept until its project is chosen');
    const asked = projectChoiceCard({
      choiceId: waiting.id,
      home: world.home,
      defaultAlias: 'scratch',
      projects: [
        { alias: 'scratch', cwd: join(world.home, 'work', 'scratch') },
        { alias: 'site', cwd: join(world.home, 'work', 'site') },
      ],
    });
    assert.deepEqual(said(world, task), [card(asked.card)]);
    assert.deepEqual(waiting.offered, ['scratch', 'site']);
    assert.ok(waiting.card !== undefined, 'the record knows where its card is');

    // The owner clicks the first button, which is that of the default project.
    await bridge.handle({
      kind: 'action',
      teamId: TEAM,
      userId: OWNER,
      appId: APP,
      on: waiting.card,
      threadTs: task.ref.ts,
      actionId: `${ACTIONS.chooseProject}.0`,
      value: waiting.id,
      actionTs: '1700000100.000001',
    });
    await delivered(world);
    assert.deepEqual(world.store.listChoices(), []);
    assert.deepEqual(said(world, task)[0], card(projectChoiceEnded('chosen', 'scratch')));

    const cwd = join(world.home, 'work', 'scratch');
    const record = sessionOf(world, task);
    assert.equal(record.agent, 'claude');
    assert.equal(record.project, 'scratch');
    assert.equal(record.cwd, cwd);
    assert.equal(record.mode, 'ask');
    assert.equal(record.phase, 'running');
    assert.deepEqual(world.chat.reactions(task.ref), [RECEIPT_EMOJI]);
    assert.equal(world.awake.awake, true, 'a turn in progress keeps the machine awake');

    // The header of the session names the machine, and the directory as the owner knows it.
    assert.deepEqual(
      said(world, task)[1],
      card(
        controlCard({
          sessionId: record.id,
          agent: 'claude',
          machine: MACHINE,
          cwd,
          project: 'scratch',
          home: world.home,
          mode: 'ask',
          autoAvailable: true,
        }),
      ),
    );

    const [spec] = world.driver.opened;
    assert.ok(spec !== undefined);
    assert.equal(world.driver.opened.length, 1);
    assert.equal(spec.sessionId, record.id);
    assert.equal(spec.agent, 'claude');
    assert.equal(spec.mode, 'ask');
    assert.equal(spec.model, MODEL);
    assert.equal(spec.effort, 'medium');
    assert.equal(spec.resume, undefined);
    assert.equal(spec.fence.cwd, cwd);
    assert.ok(spec.fence.protectedPaths.includes(join(world.home, '.ssh')));
    assert.ok(spec.instructions.includes(`This machine is called "${MACHINE}".`));
    assert.deepEqual(spec.env, {
      PATH: '/usr/bin:/bin',
      HOME: world.home,
      TMPDIR: join(world.home, 'tmp'),
      LANG: 'en_US.UTF-8',
      AWS_BEARER_TOKEN_BEDROCK: CREDENTIAL,
      CLAUDE_CODE_USE_BEDROCK: '1',
      AWS_REGION: REGION,
    });
    assert.deepEqual(
      world.log.filter((entry) => entry.level !== 'info'),
      [],
    );
  });

  it('hands the bridge the lifetime of an approval: a task that waits for its project is over once that has passed', async () => {
    const world = build({ limits: { approvalTtlSec: 90 } });
    assert.equal(world.runtime.limits.approvalTtlMs, 90_000);
    const bridge = world.runtime.open(IDENTITY);
    const task = world.dm('please look at the notes of this project');
    await bridge.handle(task);
    await delivered(world);
    const [waiting] = world.store.listChoices();
    assert.ok(waiting !== undefined, 'the task waits for its project');

    // A millisecond before its time the choice is open, and at its time it is over.
    await advance(world, waiting.createdAt + 90_000 - world.clock.now() - 1);
    assert.equal(world.store.listChoices().length, 1);
    await advance(world, 1);
    await delivered(world);
    assert.deepEqual(world.store.listChoices(), []);
    assert.deepEqual(said(world, task), [card(withMention(projectChoiceEnded('expired'), OWNER))]);
    assert.equal(world.driver.opened.length, 0, 'nothing was started');
  });

  it('takes up, after a restart, the task the run before left waiting for its project, and leaves no timer behind when it stops', async () => {
    const first = build({ limits: { approvalTtlSec: 90 } });
    const task = first.dm('please look at the notes of this project');
    await first.runtime.open(IDENTITY).handle(task);
    await delivered(first);
    first.runtime.close();
    await first.runtime.stop();
    assert.equal(first.clock.pending(), 0, 'no timer of the runtime is left');
    const [waiting] = first.store.listChoices();
    assert.ok(waiting?.card !== undefined, 'the record and the place of its card are kept');

    const second = build({ after: first, limits: { approvalTtlSec: 90 } });
    second.driver.script(plainAnswer('Done.'));
    await second.runtime.recover();
    const bridge = second.runtime.open(IDENTITY);
    assert.equal(second.clock.pending() > 0, true, 'the task is waited for again');
    await bridge.handle({
      kind: 'action',
      teamId: TEAM,
      userId: OWNER,
      appId: APP,
      on: waiting.card,
      threadTs: task.ref.ts,
      actionId: `${ACTIONS.chooseProject}.1`,
      value: waiting.id,
      actionTs: '1700000100.000001',
    });
    await delivered(second);
    const record = sessionOf(second, task);
    assert.equal(record.project, 'site');
    assert.equal(record.cwd, join(second.home, 'work', 'site'));
    assert.deepEqual(second.store.listChoices(), []);
    assert.deepEqual(said(second, task)[0], card(projectChoiceEnded('chosen', 'site')));
    assert.deepEqual(said(second, task).at(-1), { kind: 'markdown', text: 'Done.' });
    assert.deepEqual(
      second.chat.reactions(task.ref),
      [RECEIPT_EMOJI],
      'one receipt, from the run that kept the task',
    );
  });

  it('starts a task in automatic mode where the sandbox works, and without a port that keeps the machine awake', async () => {
    const world = build({ awake: false });
    world.driver.script(plainAnswer('Done.'));
    const bridge = world.runtime.open(IDENTITY);
    const task = world.dm('auto: site: please tidy the notes of this project');
    await bridge.handle(task);
    await delivered(world);
    const record = sessionOf(world, task);
    assert.equal(record.mode, 'auto');
    assert.equal(record.project, 'site');
    assert.equal(world.driver.opened[0]?.mode, 'auto');
    assert.equal(world.driver.opened[0]?.fence.cwd, join(world.home, 'work', 'site'));
    assert.deepEqual(said(world, task).at(-1), { kind: 'markdown', text: 'Done.' });
  });

  it('judges the requests of an agent with the policy of this machine, and binds an approval to its request', async () => {
    const world = build();
    const inside = permissionRequest({
      id: 'inside',
      summary: 'Write the notes of the project',
      detail: 'notes.txt\n+one more line',
      paths: [join(world.home, 'work', 'scratch', 'notes.txt')],
    });
    const key = permissionRequest({
      id: 'key',
      summary: 'Write the private key of the account',
      detail: 'id_ed25519\n+one more line',
      paths: [join(world.home, '.ssh', 'id_ed25519')],
    });
    const wrote: string[] = [];
    world.driver.scriptNext(oneApproval(key, (request) => wrote.push(request.id)));
    world.driver.scriptNext(oneApproval(inside, (request) => wrote.push(request.id)));
    const bridge = world.runtime.open(IDENTITY);

    // A protected path is refused without a question.
    const first = world.dm('scratch: please add a line to the private key of this account');
    await bridge.handle(first);
    await delivered(world);
    assert.equal(world.driver.session(sessionOf(world, first).id).decisions[0]?.outcome, 'denied');
    assert.deepEqual(world.store.listApprovals(), []);

    // An edit inside the project waits for the owner, under the digest of what was asked.
    const second = world.dm('scratch: please add a line to the notes of this project');
    await bridge.handle(second);
    await delivered(world);
    const record = sessionOf(world, second);
    assert.equal(record.phase, 'waiting_approval');
    const [approval] = world.store.listApprovals();
    assert.ok(approval !== undefined);
    assert.equal(approval.state, 'pending');
    assert.equal(approval.sessionId, record.id);
    assert.equal(approval.subjectHash, sha256(approvalSubject(inside)));
    assert.ok(approval.message !== undefined);
    assert.ok(
      cards(world, second).some((each) => each.lines[0] === `<@${OWNER}>`),
      'the card mentions the owner of the configuration',
    );

    const click: InboundAction = {
      kind: 'action',
      teamId: TEAM,
      userId: OWNER,
      appId: APP,
      on: approval.message,
      threadTs: second.ref.ts,
      actionId: ACTIONS.approve,
      value: approval.id,
      actionTs: '1700000100.000001',
    };
    await bridge.handle(click);
    await delivered(world);
    assert.deepEqual(wrote, ['inside']);
  });

  it('answers the commands with the machine, the version, the projects and the agents it was given', async () => {
    const world = build();
    const bridge = world.runtime.open(IDENTITY);
    const ask = async (command: string): Promise<Outgoing[]> => {
      const message = world.dm(command);
      await bridge.handle(message);
      await delivered(world);
      return said(world, message);
    };
    const markdown = (text: string): Outgoing[] => [{ kind: 'markdown', text }];

    assert.deepEqual(await ask('!version'), markdown(versionText({ machine: MACHINE, version: VERSION })));
    assert.deepEqual(
      await ask('!status'),
      markdown(
        statusText({
          machine: MACHINE,
          home: world.home,
          version: VERSION,
          maxRunningTurns: 2,
          sessions: [],
        }),
      ),
    );
    assert.deepEqual(
      await ask('!projects'),
      markdown(
        projectsText({
          machine: MACHINE,
          home: world.home,
          defaultAlias: 'scratch',
          projects: [
            { alias: 'scratch', cwd: join(world.home, 'work', 'scratch') },
            { alias: 'site', cwd: join(world.home, 'work', 'site') },
          ],
        }),
      ),
    );
    assert.deepEqual(
      await ask('!help'),
      markdown(helpText({ machine: MACHINE, agents: ['claude'], commands: AVAILABLE_COMMANDS })),
    );
    // An agent this machine has no driver for is not started, and the owner is told which there are.
    const codex = world.dm('codex: please look at the notes of this project');
    await bridge.handle(codex);
    await delivered(world);
    assert.deepEqual(said(world, codex), [card(notices.agentUnavailable('codex', ['claude']))]);
    assert.deepEqual(world.runtime.sessions.list(), []);
  });

  it('takes events from the owner of the configuration only, for the bot and the app the connection named', async () => {
    const world = build();
    world.driver.script(runsUntilInterrupted());
    const bridge = world.runtime.open(IDENTITY);

    const ignored = [
      world.dm('please look at the notes, says a stranger', { userId: STRANGER }),
      world.dm('please look at the notes, says another workspace', { teamId: OTHER_TEAM }),
      world.post(`<@${OTHER_BOT}> scratch: please look at the notes`, [OTHER_BOT]),
      world.post('scratch: please look at the notes, says nobody to nobody', []),
    ];
    for (const message of ignored) await bridge.handle(message);
    await delivered(world);
    assert.deepEqual(world.runtime.sessions.list(), []);
    assert.deepEqual(world.chat.calls(), []);
    assert.equal(world.store.writes.length, 0);

    const task = world.post(`<@${BOT}> scratch: please look at the notes of this project`, [BOT]);
    await bridge.handle(task);
    await delivered(world);
    const record = sessionOf(world, task);
    assert.equal(record.phase, 'running');

    // The button that stops the turn counts only when the click was delivered to this app.
    const shown = world.chat
      .thread(threadOf(task))
      .find((message) => world.chat.buttons(message.ref).some((button) => button.actionId === ACTIONS.stop));
    assert.ok(shown !== undefined, 'the turn in progress shows a button that stops it');
    const click = (appId: string, actionTs: string): InboundAction => ({
      kind: 'action',
      teamId: TEAM,
      userId: OWNER,
      appId,
      on: shown.ref,
      threadTs: task.ref.ts,
      actionId: ACTIONS.stop,
      value: record.id,
      actionTs,
    });
    await bridge.handle(click(OTHER_APP, '1700000100.000001'));
    await delivered(world);
    assert.equal(sessionOf(world, task).phase, 'running');
    await bridge.handle(click(APP, '1700000100.000002'));
    await delivered(world);
    assert.notEqual(sessionOf(world, task).phase, 'running');
    assert.ok(world.driver.session(record.id).calls.some((call) => call.method === 'interrupt'));
  });

  it('wraps the outbox before anything posts through it', async () => {
    const posts: string[] = [];
    let wrapper: Outbox | undefined;
    const world = build({
      left: (store) => store.setValue(OWNER_DM_KEY, DM),
      parts: {
        wrapOutbox: (outbox) => {
          wrapper = Object.assign(Object.create(outbox) as Outbox, {
            post: (...call: Parameters<Outbox['post']>) => {
              posts.push(call[1].kind);
              return outbox.post(...call);
            },
          });
          return wrapper;
        },
      },
    });
    assert.equal(world.runtime.outbox, wrapper);
    world.driver.script(plainAnswer('Done.'));
    const bridge = world.runtime.open(IDENTITY);
    assert.deepEqual(posts, ['card'], 'the news of the start is posted through the wrapper');
    await bridge.handle(world.dm('!version'));
    assert.deepEqual(posts, ['card', 'markdown'], 'the bridge posts through the wrapper');
    await bridge.handle(world.dm('scratch: please look at the notes of this project'));
    await delivered(world);
    assert.ok(posts.length > 3, 'the runner posts through the wrapper');
  });

  it('opens an agent with the environment a test builds in place of the real one', async () => {
    const asked: unknown[][] = [];
    const world = build({
      parts: {
        agentEnvironment: (base, agent, region, secrets) => {
          asked.push([base, agent, region, secrets]);
          return buildChildEnv(base, { STAND_IN_MODEL: 'http://127.0.0.1:9' });
        },
      },
    });
    world.driver.script(plainAnswer('Done.'));
    await world.runtime.open(IDENTITY).handle(world.dm('scratch: please look at the notes of this project'));
    await delivered(world);
    assert.deepEqual(asked, [[world.base, 'claude', REGION, world.agentSecrets]]);
    assert.deepEqual(world.driver.opened[0]?.env, {
      PATH: '/usr/bin:/bin',
      HOME: world.home,
      TMPDIR: join(world.home, 'tmp'),
      LANG: 'en_US.UTF-8',
      STAND_IN_MODEL: 'http://127.0.0.1:9',
    });
  });
});

// ----------------------------------------------------------------------------- what cannot be opened

describe('createRuntime, where an agent cannot be opened', QUICK, () => {
  const BROKEN: SandboxCheck = {
    ok: false,
    reason: 'a command under sandbox-exec: sandbox-exec exited with status 71',
  };

  it('says once, when it is put together, that the sandbox does not work, and why', () => {
    const world = build({ sandbox: BROKEN });
    assert.deepEqual(world.log, [
      {
        level: 'error',
        message: 'the sandbox does not work on this machine; no agent will be started',
        fields: { reason: BROKEN.reason },
      },
    ]);
    assert.deepEqual(build().log, []);
  });

  it('refuses a new task without a sandbox where it names its project, and starts nothing', async () => {
    const world = build({ sandbox: BROKEN });
    for (const alias of ['scratch', 'site', 'missing']) {
      assert.throws(
        () => world.runtime.projects.open(alias),
        (error: unknown) => error instanceof LaunchError && error.message === NO_SANDBOX,
      );
    }
    assert.deepEqual([...world.runtime.projects.aliases], ['scratch', 'site']);
    assert.equal(world.runtime.projects.defaultAlias, 'scratch');

    world.driver.script(plainAnswer('Done.'));
    const bridge = world.runtime.open(IDENTITY);
    const task = world.dm('auto: scratch: please look at the notes of this project');
    await bridge.handle(task);
    await delivered(world);
    assert.deepEqual(said(world, task), [card(notices.projectUnavailable('scratch', NO_SANDBOX))]);
    assert.deepEqual(world.runtime.sessions.list(), []);
    assert.deepEqual(world.driver.opened, []);
  });

  it('asks nobody for a project without a sandbox: a task that names none is told that no project can be used, each with the reason', async () => {
    const world = build({ sandbox: BROKEN });
    const bridge = world.runtime.open(IDENTITY);
    const task = world.dm('auto: please look at the notes of this project');
    await bridge.handle(task);
    await delivered(world);
    assert.deepEqual(said(world, task), [
      {
        kind: 'markdown',
        text: noUsableProjectText({
          machine: MACHINE,
          home: world.home,
          defaultAlias: 'scratch',
          projects: [
            { alias: 'scratch', cwd: '', problem: NO_SANDBOX },
            { alias: 'site', cwd: '', problem: NO_SANDBOX },
          ],
        }),
      },
    ]);
    assert.deepEqual(world.chat.reactions(task.ref), [], 'a task that cannot start gets no receipt');
    assert.deepEqual(world.store.listChoices(), []);
    assert.deepEqual(world.runtime.sessions.list(), []);
  });

  it('opens no agent for a session that exists when the sandbox does not work, and takes it out of automatic mode', async () => {
    let thread: ThreadRef = { channel: DM, threadTs: '' };
    const world = build({
      sandbox: BROKEN,
      left: (store, { home, clock, chat }) => {
        thread = { channel: DM, threadTs: chat.userMessage({ channel: DM }, 'a task of the run before').ts };
        store.putSession(
          leftSession(home, thread, clock.now(), { mode: 'auto', agentSessionId: 'claude-session-9' }),
        );
      },
    });
    world.driver.agentSessions.add('claude-session-9');
    world.driver.script(plainAnswer('Done.'));
    await world.runtime.recover();
    assert.equal(world.store.getSession('s-left')?.mode, 'ask');
    world.runtime.open(IDENTITY);

    const reply = { id: '1700000200.000100', text: 'please go on with the notes' };
    assert.equal(world.runtime.sessions.deliver('s-left', { type: 'message', message: reply }), true);
    await delivered(world);
    assert.deepEqual(world.driver.opened, []);
    assert.deepEqual(
      world.chat.thread(thread).at(-1)?.content,
      card(withMention(openFailedCard(NO_SANDBOX, 's-left', 1), OWNER)),
    );
  });

  it('tells the owner one sentence, and the log the kind of error, when what an agent is opened with cannot be built', async () => {
    const refused = build({
      agentSecrets: { AWS_BEARER_TOKEN_BEDROCK: CREDENTIAL, SLACK_BOT_TOKEN: CREDENTIAL },
    });
    const thrown = build({
      parts: {
        agentEnvironment: () => {
          throw new TypeError(`cannot build with ${CREDENTIAL}`);
        },
      },
    });
    for (const [world, kind] of [
      [refused, 'Error'],
      [thrown, 'TypeError'],
    ] as const) {
      world.driver.script(plainAnswer('Done.'));
      const task = world.dm('scratch: please look at the notes of this project');
      await world.runtime.open(IDENTITY).handle(task);
      await delivered(world);
      const record = sessionOf(world, task);
      assert.deepEqual(world.driver.opened, []);
      assert.deepEqual(
        cards(world, task).at(-1),
        withMention(openFailedCard(NO_LAUNCH, record.id, 1), OWNER),
      );
      const shown = JSON.stringify(world.chat.calls());
      for (const word of ['SLACK_BOT_TOKEN', 'refusing', 'cannot build', CREDENTIAL]) {
        assert.equal(shown.includes(word), false, `the chat was told "${word}"`);
      }
      assert.deepEqual(
        world.log.filter((entry) => entry.level === 'error'),
        [
          {
            level: 'error',
            message: 'what an agent is opened with could not be built',
            fields: { sessionId: record.id, error: kind },
          },
        ],
      );
      assert.equal(JSON.stringify(world.log).includes(CREDENTIAL), false);
    }
    assert.match(NO_LAUNCH, /^[가-힣][^\n/]+\.$/u);
  });

  it('passes on the sentence of a launch that names its reason', async () => {
    let thread: ThreadRef = { channel: DM, threadTs: '' };
    const world = build({
      left: (store, { home, clock, chat }) => {
        thread = { channel: DM, threadTs: chat.userMessage({ channel: DM }, 'a task of the run before').ts };
        // The session was started where the project no longer is.
        store.putSession(leftSession(home, thread, clock.now(), { cwd: join(home, 'work', 'site') }));
      },
    });
    world.driver.script(plainAnswer('Done.'));
    await world.runtime.recover();
    world.runtime.open(IDENTITY);
    const reply = { id: '1700000200.000100', text: 'please go on with the notes' };
    assert.equal(world.runtime.sessions.deliver('s-left', { type: 'message', message: reply }), true);
    await delivered(world);
    assert.deepEqual(world.driver.opened, []);
    const shown = world.chat.thread(thread).at(-1)?.content;
    assert.ok(shown?.kind === 'card');
    assert.match(shown.card.code ?? '', /^이 작업을 시작한 뒤 프로젝트의 위치가 바뀌었습니다\./);
    assert.deepEqual(
      world.log.filter((entry) => entry.level === 'error'),
      [],
    );
  });
});

// ----------------------------------------------------------------------------- the life of a runtime

describe('createRuntime, from recover to close', QUICK, () => {
  it('sends what the previous run still had to send, and then settles its sessions', async () => {
    let thread: ThreadRef = { channel: DM, threadTs: '' };
    const world = build({
      left: (store, { home, clock, chat }) => {
        thread = { channel: DM, threadTs: chat.userMessage({ channel: DM }, 'a task of the run before').ts };
        store.putSession(
          leftSession(home, thread, clock.now(), { phase: 'running', agentSessionId: 'claude-session-9' }),
        );
        store.putPendingPost({
          id: 'post-of-the-run-before',
          to: { channel: thread.channel, threadTs: thread.threadTs },
          item: { kind: 'markdown', text: 'What the run before still had to say.' },
          sessionId: 's-left',
          createdAt: clock.now(),
        });
      },
    });
    await world.runtime.recover();
    assert.equal(world.processes.bootIdCalls, 1);
    assert.equal(world.store.getSession('s-left')?.phase, 'dormant');
    // Nothing leaves before the connection has said whose tokens these are, however long that takes.
    await advance(world, 60_000);
    assert.deepEqual(world.chat.calls(), []);
    assert.equal(world.store.listPendingPosts().length, 2, 'what is to be said is kept meanwhile');

    world.runtime.open(IDENTITY);
    await delivered(world);
    assert.deepEqual(
      world.chat.thread(thread).map((message) => message.content),
      [
        { kind: 'markdown', text: 'What the run before still had to say.' },
        card(withMention(restartCard('s-left', { cut: true, undelivered: 0 }), OWNER)),
      ],
    );
    assert.deepEqual(world.store.listPendingPosts(), []);
    assert.deepEqual(world.driver.opened, [], 'no agent is started by a recovery');
  });

  it('sends nothing with the tokens of another workspace, and leaves what the run before had to say to a start that can work', async () => {
    let thread: ThreadRef = { channel: DM, threadTs: '' };
    const first = build({
      left: (store, { home, clock, chat }) => {
        thread = { channel: DM, threadTs: chat.userMessage({ channel: DM }, 'a task of the run before').ts };
        store.putSession(
          leftSession(home, thread, clock.now(), { phase: 'running', agentSessionId: 'claude-session-9' }),
        );
        store.putPendingPost({
          id: 'post-of-the-run-before',
          to: { channel: thread.channel, threadTs: thread.threadTs },
          item: { kind: 'markdown', text: 'What the run before still had to say.' },
          sessionId: 's-left',
          createdAt: clock.now(),
        });
      },
    });
    await first.runtime.recover();
    assert.throws(
      () => first.runtime.open({ ...IDENTITY, teamId: OTHER_TEAM }),
      /belong to another workspace than the configuration names/,
    );
    await advance(first, 60_000);
    assert.deepEqual(first.chat.calls(), [], 'nothing was sent with tokens that were not the right ones');

    // What cannot leave is not waited for: the stop is through without the clock moving.
    const began = first.clock.now();
    assert.deepEqual(await settledBy(first.runtime.stop()), { done: true, value: 0 });
    assert.equal(first.clock.now(), began);
    assert.equal(first.clock.pending(), 0);
    // Not even when the connection vouches for the tokens after all: what the stop left behind stays.
    first.runtime.open(IDENTITY);
    await advance(first, 60_000);
    assert.deepEqual(first.chat.calls(), [], 'and nothing leaves once it is stopped');
    assert.deepEqual(
      first.store.listPendingPosts().map((post) => post.item.kind),
      ['markdown', 'card'],
      'the store still holds what the run before had to say, and the notice of this start',
    );
    assert.equal(first.store.getSession('s-left')?.phase, 'dormant');

    const second = build({ after: first });
    await second.runtime.recover();
    second.runtime.open(IDENTITY);
    await delivered(second);
    assert.deepEqual(
      second.chat.thread(thread).map((message) => message.content),
      [
        { kind: 'markdown', text: 'What the run before still had to say.' },
        card(withMention(restartCard('s-left', { cut: true, undelivered: 0 }), OWNER)),
      ],
      'the thread is told once, by the start that can work',
    );
    assert.deepEqual(second.store.listPendingPosts(), []);
  });

  it('holds back a post, a replacement, a reaction and a file alike until it is opened, and lets them leave in the order they were made', async () => {
    // What the run before left is put in place here: a runtime reads nothing before it recovers.
    const world = build();
    const { chat, store, clock } = world;
    const taskIn = (channel: string): MessageRef => chat.userMessage({ channel }, 'a task of the run before');
    const told = taskIn(DM);
    const switched = taskIn(CHANNEL);
    const shared = taskIn(DM);
    // The header of a task as the run before drew it, and as that run still had to draw it again.
    const view = {
      sessionId: 's-left',
      agent: 'claude',
      machine: MACHINE,
      cwd: join(world.home, 'work', 'scratch'),
      project: 'scratch',
      home: world.home,
      autoAvailable: true,
    } as const;
    const header = await chat.post(
      { channel: switched.channel, threadTs: switched.ts },
      card(controlCard({ ...view, mode: 'ask' })),
    );
    const before = chat.calls().length;
    store.putPendingPost({
      id: 'post-of-the-run-before',
      to: { channel: told.channel, threadTs: told.ts },
      item: { kind: 'markdown', text: 'What the run before still had to say.' },
      createdAt: clock.now(),
    });
    store.putPendingPost({
      id: 'redraw-of-the-run-before',
      to: { channel: switched.channel, threadTs: switched.ts },
      item: card(controlCard({ ...view, mode: 'auto' })),
      replaces: header,
      createdAt: clock.now(),
    });
    store.putPendingPost({
      id: 'file-of-the-run-before',
      to: { channel: shared.channel, threadTs: shared.ts },
      item: { kind: 'file', file: { name: 'answer.md', content: 'What the run before still had to share.' } },
      createdAt: clock.now(),
    });

    // The post and the redraw are asked for at once. The file goes into the conversation of the
    // post and waits for that conversation's next turn; a receipt is asked for before it comes.
    await world.runtime.recover();
    await advance(world, DEFAULT_OUTBOX_OPTIONS.postIntervalMs / 2);
    world.runtime.outbox.react(told, RECEIPT_EMOJI);
    await advance(world, 60_000);
    assert.deepEqual(chat.calls().slice(before), [], 'no kind of request leaves before the bridge is opened');

    world.runtime.open(IDENTITY);
    await delivered(world);
    assert.deepEqual(
      chat
        .calls()
        .slice(before)
        .map((call) => call.method),
      ['post', 'update', 'react', 'upload'],
      'each leaves once, in the order it was asked for',
    );
    assert.deepEqual(
      chat.thread(told).map((message) => message.content),
      [{ kind: 'markdown', text: 'What the run before still had to say.' }],
    );
    assert.deepEqual(chat.content(header), card(controlCard({ ...view, mode: 'auto' })));
    assert.deepEqual(chat.reactions(told), [RECEIPT_EMOJI]);
    assert.deepEqual(
      chat.uploads().map((call) => [call.to, call.file.name]),
      [[{ channel: shared.channel, threadTs: shared.ts }, 'answer.md']],
    );
    assert.deepEqual(store.listPendingPosts(), []);
  });

  it('makes no bridge for another workspace than the configuration names, and says nothing there', async () => {
    const world = build({ left: (store) => store.setValue(OWNER_DM_KEY, DM) });
    assert.throws(
      () => world.runtime.open({ ...IDENTITY, teamId: OTHER_TEAM }),
      /belong to another workspace than the configuration names/,
    );
    assert.equal(world.runtime.bridge(), undefined);
    await delivered(world);
    assert.deepEqual(world.chat.calls(), []);
    const bridge = world.runtime.open(IDENTITY);
    assert.equal(world.runtime.bridge(), bridge);
  });

  it('tells the owner that the bridge is up, once it knows the conversation of their direct messages', async () => {
    // A machine that never heard from its owner has nowhere to say it.
    const silent = build();
    silent.runtime.open(IDENTITY);
    await delivered(silent);
    assert.deepEqual(silent.chat.calls(), []);

    const world = build({ left: (store) => store.setValue(OWNER_DM_KEY, DM) });
    world.runtime.open(IDENTITY);
    assert.deepEqual(world.store.listPendingPosts(), [], 'the news of a start is not kept for the next one');
    await delivered(world);
    assert.deepEqual(
      world.chat.calls().map((call) => (call.method === 'post' ? [call.to, call.message] : call.method)),
      [[{ channel: DM }, card(withMention(notices.started(MACHINE, VERSION), OWNER))]],
    );
    assert.deepEqual(world.log, []);
  });

  it('says that it is up at most once in ten minutes, however often it is started', async () => {
    const started = (world: ReturnType<typeof build>): number =>
      world.chat.calls().filter((call) => call.method === 'post').length;

    const first = build({ left: (store) => store.setValue(OWNER_DM_KEY, DM) });
    first.runtime.open(IDENTITY);
    await delivered(first);
    assert.equal(started(first), 1);
    const told = Number(first.store.getValue(ANNOUNCED_KEY));
    assert.ok(Number.isFinite(told));

    // The service manager starts the daemon again a moment later, and again just short of the time.
    for (const later of [10_000, ANNOUNCE_EVERY_MS - 1]) {
      const again = build({
        left: (store) => {
          store.setValue(OWNER_DM_KEY, DM);
          store.setValue(ANNOUNCED_KEY, String(told - later));
        },
      });
      again.runtime.open(IDENTITY);
      await delivered(again);
      assert.equal(started(again), 0, `${later} ms after the last word`);
    }

    // Once the time is over, and where what the store holds is no time or lies ahead, it speaks.
    for (const held of [String(told - ANNOUNCE_EVERY_MS), 'soon', '', String(told + 60_000)]) {
      const again = build({
        left: (store) => {
          store.setValue(OWNER_DM_KEY, DM);
          store.setValue(ANNOUNCED_KEY, held);
        },
      });
      again.runtime.open(IDENTITY);
      await delivered(again);
      assert.equal(started(again), 1, `the store holds "${held}"`);
    }
  });

  it('makes the bridge also when it cannot tell the owner that it is up', async () => {
    const world = build({ left: (store) => store.setValue(OWNER_DM_KEY, DM) });
    world.driver.script(plainAnswer('Done.'));
    world.store.failNext('getValue');
    const bridge = world.runtime.open(IDENTITY);
    assert.deepEqual(world.log, [
      { level: 'warn', message: 'the owner could not be told that the bridge is up', fields: undefined },
    ]);
    const task = world.dm('scratch: please look at the notes of this project');
    await bridge.handle(task);
    await delivered(world);
    assert.deepEqual(said(world, task).at(-1), { kind: 'markdown', text: 'Done.' });
    assert.deepEqual(world.chat.topLevel(DM), []);
  });

  it('takes no more events once it is closed, and stores and posts nothing for one that comes', async () => {
    const world = build();
    world.driver.script(plainAnswer('Done.'));
    const bridge = world.runtime.open(IDENTITY);
    world.runtime.close();
    world.runtime.close();
    const late = world.dm('please look at the notes of this project');
    await assert.rejects(bridge.handle(late), /the bridge is closed/);
    await delivered(world);
    assert.equal(world.store.writes.length, 0);
    assert.deepEqual(world.chat.calls(), []);
    assert.deepEqual(world.driver.opened, []);
  });

  it('does not record that it told the owner it is up when it was stopped before it was opened', async () => {
    // The word could not leave, and a note that it was said would keep the next start silent.
    const world = build({ left: (store) => store.setValue(OWNER_DM_KEY, DM) });
    assert.equal(await world.runtime.stop(), 0);
    world.runtime.open(IDENTITY);
    await advance(world, 1000);
    assert.equal(world.store.getValue(ANNOUNCED_KEY), undefined);
    assert.deepEqual(world.chat.calls(), []);
  });

  it('has nothing to close before a bridge was made', async () => {
    const world = build();
    world.driver.script(plainAnswer('Done.'));
    assert.doesNotThrow(() => world.runtime.close());
    assert.equal(world.runtime.bridge(), undefined);
    // Only a bridge that exists is closed: the one that is made afterwards takes events.
    const task = world.dm('scratch: please look at the notes of this project');
    await world.runtime.open(IDENTITY).handle(task);
    await delivered(world);
    assert.deepEqual(said(world, task).at(-1), { kind: 'markdown', text: 'Done.' });
  });
});

// ----------------------------------------------------------------------------- stop

describe('createRuntime, stop', QUICK, () => {
  /** A thread of the owner to post into. */
  const threadIn = (world: World): { channel: string; threadTs: string } => {
    const root = world.chat.userMessage({ channel: DM }, 'a thread of the owner');
    return { channel: root.channel, threadTs: root.ts };
  };
  const note = (index: number): Outgoing => ({ kind: 'markdown', text: `Note ${index} of the bridge.` });

  /** A task whose agent runs a command of a process group that the test can watch being killed. */
  const runningTask = async (world: World, groups: number[]): Promise<SessionRecord> => {
    world.driver.processGroups = { groups, readAt: world.clock.now() };
    const task = world.dm('scratch: please look at the notes of this project');
    await world.runtime.open(IDENTITY).handle(task);
    await delivered(world);
    const record = sessionOf(world, task);
    assert.equal(record.phase, 'running');
    return record;
  };

  it('stops an agent that ends when it is told to, kills nothing and answers zero', async () => {
    const world = build();
    world.driver.script(runsUntilInterrupted());
    const record = await runningTask(world, [2_000_000_001]);
    const agent = world.driver.session(record.id);
    const began = world.clock.now();

    const stopping = world.runtime.stop();
    await delivered(world);
    assert.equal(await stopping, 0);
    assert.ok(world.clock.now() - began < SHUTDOWN_AGENTS_MS);
    assert.deepEqual(
      agent.calls.map((call) => call.method).filter((method) => method === 'interrupt' || method === 'close'),
      ['interrupt', 'close'],
    );
    assert.equal(agent.streamEnded, true);
    assert.deepEqual(world.processes.kills, []);
    assert.equal(world.awake.awake, false);
    assert.equal(world.clock.pending(), 0, 'no timer of the runtime is left');
  });

  it('kills an agent that has not ended when its time is up, and counts it', async () => {
    const world = build();
    world.driver.script(ignoresInterrupt());
    const record = await runningTask(world, [2_000_000_001, 2_000_000_002]);
    const agent = world.driver.session(record.id);
    // What is still to be sent then cannot leave: its request never comes back.
    world.chat.latencyMs = 10 * 60_000;
    const began = world.clock.now();

    const stopping = world.runtime.stop();
    const again = world.runtime.stop();
    await advance(world, SHUTDOWN_AGENTS_MS - 1);
    assert.deepEqual(world.processes.kills, []);
    assert.equal(agent.closed, false);
    assert.equal((await settledBy(stopping)).done, false);

    await advance(world, 1);
    assert.deepEqual(world.processes.kills, [
      { groups: [2_000_000_001, 2_000_000_002], startedBefore: began + SHUTDOWN_AGENTS_MS, survived: [] },
    ]);
    assert.equal(agent.closed, true);

    // The agents are done with; what is on its way to chat gets its own time from here.
    await advance(world, SHUTDOWN_SEND_MS - 1);
    assert.equal((await settledBy(stopping)).done, false);
    await advance(world, 1);
    assert.deepEqual(await settledBy(stopping), { done: true, value: 1 });
    assert.equal(await again, 1, 'a second call gets the same answer');
    assert.equal(await world.runtime.stop(), 1, 'and so does one that comes afterwards');
    assert.equal(world.clock.now() - began, SHUTDOWN_AGENTS_MS + SHUTDOWN_SEND_MS);
  });

  it('lets what is still to be sent leave, and is through as soon as it has left', async () => {
    const world = build();
    world.runtime.open(IDENTITY);
    const to = threadIn(world);
    const outcomes = [1, 2, 3].map((index) => world.runtime.outbox.post(to, note(index), { durable: true }));
    const began = world.clock.now();

    const stopping = world.runtime.stop();
    await advance(world, 1999);
    assert.equal((await settledBy(stopping)).done, false);
    await advance(world, 1);
    assert.deepEqual(await settledBy(stopping), { done: true, value: 0 });
    assert.equal(world.clock.now() - began, 2000, 'one message a second into a conversation');
    assert.deepEqual(
      world.chat.thread(to).map((message) => message.content),
      [note(1), note(2), note(3)],
    );
    for (const outcome of outcomes) assert.equal((await outcome).ok, true);
    assert.deepEqual(world.store.listPendingPosts(), []);
    assert.equal(world.clock.pending(), 0, 'the deadline is not left running behind the stop');
  });

  it('gives what is still to be sent its time and no more, keeps what was to be kept and drops the rest', async () => {
    const world = build();
    world.runtime.open(IDENTITY);
    const to = threadIn(world);
    // One message a second goes into a conversation: these are three more than the time has room for.
    const fits = SHUTDOWN_SEND_MS / DEFAULT_OUTBOX_OPTIONS.postIntervalMs;
    const all = Array.from({ length: fits + 3 }, (_, index) => index + 1);
    const outcomes = all.map((index) =>
      world.runtime.outbox.post(to, note(index), { durable: index % 2 === 0 }),
    );

    const stopping = world.runtime.stop();
    await advance(world, SHUTDOWN_SEND_MS - 1);
    assert.equal((await settledBy(stopping)).done, false);
    await advance(world, 1);
    assert.deepEqual(await settledBy(stopping), { done: true, value: 0 });

    assert.deepEqual(
      world.chat.thread(to).map((message) => message.content),
      all.slice(0, fits).map(note),
    );
    const results = await Promise.all(outcomes);
    assert.deepEqual(
      results.slice(fits),
      [1, 2, 3].map(() => ({ ok: false, reason: 'stopped' })),
    );
    // What was to be kept is still there for the next run; nothing more leaves in this one.
    assert.deepEqual(
      world.store.listPendingPosts().map((post) => post.item),
      all
        .slice(fits)
        .filter((index) => index % 2 === 0)
        .map(note),
    );
    await advance(world, 60_000);
    assert.equal(world.chat.thread(to).length, fits);
    assert.equal(world.clock.pending(), 0);
  });

  it('can be stopped before anything was recovered or opened, and starts nothing afterwards', async () => {
    const world = build();
    world.driver.script(plainAnswer('Done.'));
    assert.equal(await world.runtime.stop(), 0);
    assert.equal(await world.runtime.stop(), 0);
    assert.equal(world.clock.pending(), 0);

    const to = threadIn(world);
    assert.deepEqual(await world.runtime.outbox.post(to, note(1)), { ok: false, reason: 'stopped' });
    const reply = { id: '1700000200.000100', text: 'please go on with the notes' };
    assert.equal(world.runtime.sessions.deliver('s-none', { type: 'message', message: reply }), false);
    assert.throws(() =>
      world.runtime.sessions.begin(leftSession(world.home, to, world.clock.now(), { id: 's-new' }), reply),
    );
    assert.deepEqual(world.chat.calls(), []);
    assert.deepEqual(world.driver.opened, []);
  });

  it('is not through, when it is stopped while it settles what the previous run left, before what that run left running is killed', async () => {
    // The system takes its time to kill the processes of the run before: one call at a time, each
    // until the test says that it is done.
    const kills: { groups: number[]; done(): void }[] = [];
    const left = ['s-left', 's-other'];
    const world = build({
      left: (store, { home, clock, chat }) => {
        for (const [index, id] of left.entries()) {
          const root = chat.userMessage({ channel: DM }, 'a task of the run before');
          store.putSession(
            leftSession(home, { channel: root.channel, threadTs: root.ts }, clock.now(), {
              id,
              phase: 'running',
              turnOpen: true,
              processGroups: [2_000_000_001 + index],
              processGroupsAt: clock.now(),
            }),
          );
        }
      },
      parts: {
        processes: {
          bootId: async () => 'boot-1',
          killGroups: (groups) =>
            new Promise<number[]>((resolve) => {
              kills.push({ groups: [...groups], done: () => resolve([]) });
            }),
        },
      },
    });
    const asked = (): number[][] => kills.map((kill) => kill.groups);
    const phases = (): unknown[] => left.map((id) => world.store.getSession(id)?.phase);

    const recovering = world.runtime.recover();
    await settle();
    assert.deepEqual(asked(), [[2_000_000_001]], 'the processes of the first session are being killed');

    // The stop comes now. It is not through while a process of the run before may still run.
    const stopping = world.runtime.stop();
    assert.equal((await settledBy(stopping)).done, false);
    assert.deepEqual(phases(), ['running', 'running']);
    kills[0]?.done();
    assert.equal((await settledBy(stopping)).done, false);
    assert.deepEqual(asked(), [[2_000_000_001], [2_000_000_002]], 'the second session has its turn');
    assert.deepEqual(phases(), ['dormant', 'running']);
    kills[1]?.done();
    assert.deepEqual(await settledBy(stopping), { done: true, value: 0 });
    await recovering;

    // Both sessions are settled. What their threads are owed was not sent: it is kept for the next start.
    assert.deepEqual(
      left.map((id) => world.store.getSession(id)).map((record) => [record?.phase, record?.processGroups]),
      [
        ['dormant', []],
        ['dormant', []],
      ],
    );
    assert.deepEqual(
      world.store.listPendingPosts().map((post) => post.item),
      left.map((id) => card(withMention(restartCard(id, { cut: true, undelivered: 0 }), OWNER))),
    );
    assert.deepEqual(world.chat.calls(), []);
    assert.equal(world.clock.pending(), 0, 'no timer of the runtime is left');
  });

  it('does not wait for messages that the chat service does not take', async () => {
    const world = build();
    world.runtime.open(IDENTITY);
    const to = threadIn(world);
    // More failures than the bridge has time to meet: it tries again later and later.
    for (let attempt = 0; attempt < 20; attempt += 1) {
      world.chat.failNext('post', new ChatError('unavailable', 'the service is down'));
    }
    const outcome = world.runtime.outbox.post(to, note(1), { durable: true });
    const stopping = world.runtime.stop();
    await advance(world, SHUTDOWN_SEND_MS);
    assert.deepEqual(await settledBy(stopping), { done: true, value: 0 });
    assert.deepEqual(await outcome, { ok: false, reason: 'stopped' });
    assert.deepEqual(
      world.store.listPendingPosts().map((post) => post.item),
      [note(1)],
    );
    assert.deepEqual(world.chat.thread(to), []);
  });
});

// ----------------------------------------------------------------------------- the whole bridge

describe('startApp', QUICK, () => {
  type Machine = {
    home: string;
    fake: FakeSlack;
    stateDir: string;
    /** Every state the daemon wrote into its health file, in the order it wrote them. */
    states: string[];
    /**
     * Resolves once the daemon has written that many states into its health file, and after
     * `WRITTEN_WITHIN_MS` at the latest: what it wrote by then is for the test to judge.
     */
    written(count: number): Promise<void>;
    start(): Promise<App>;
  };

  /** What `agent.env` holds beside the credential: settings that are no secret. */
  const PROFILE = 'runtime-profile';
  const SMALL_MODEL = 'runtime-small-model';

  /** How long a test waits for the daemon to write a state into its health file. */
  const WRITTEN_WITHIN_MS = 3000;

  const fakes: FakeSlack[] = [];
  const apps: App[] = [];
  afterEach(async () => {
    for (const app of apps.splice(0)) await app.stop().catch(() => {});
    for (const fake of fakes.splice(0)) {
      const closed = await fake.waitForNoConnections();
      await fake.stop();
      assert.equal(closed, true, 'a connection was still open after the stop');
    }
  });

  /** A home directory with the configuration of a machine whose Slack is the fake. */
  const machine = async (teamId: string = SLACK.team): Promise<Machine> => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-app-')));
    homes.push(home);
    const { configDir, stateDir } = bridgePaths(home);
    mkdirSync(configDir, { recursive: true });
    mkdirSync(join(home, 'tmp'));
    const file = (name: string, text: string): void => {
      writeFileSync(join(configDir, name), text);
      chmodSync(join(configDir, name), 0o600);
    };
    file(
      'config.json',
      JSON.stringify({
        machine: { name: MACHINE },
        slack: { teamId, ownerUserId: OWNER },
        defaults: { agent: 'claude', project: 'scratch' },
        projects: { scratch: { path: '~/work/scratch' } },
        agents: { claude: { model: MODEL, region: REGION } },
      }),
    );
    file('slack.env', `SLACK_BOT_TOKEN=${BOT_TOKEN}\nSLACK_APP_TOKEN=${APP_TOKEN}\n`);
    file(
      'agent.env',
      [
        `AWS_BEARER_TOKEN_BEDROCK=${CREDENTIAL}`,
        `AWS_REGION=${REGION}`,
        `AWS_PROFILE=${PROFILE}`,
        `ANTHROPIC_DEFAULT_HAIKU_MODEL=${SMALL_MODEL}`,
        '',
      ].join('\n'),
    );
    const fake = await new FakeSlack().start();
    fakes.push(fake);
    const states: string[] = [];
    /** Tells whoever waits for a state that one was written. */
    let wrote: () => void = () => {};
    return {
      home,
      fake,
      stateDir,
      states,
      written(count) {
        return new Promise<void>((resolve) => {
          const over = (): void => {
            clearTimeout(deadline);
            wrote = () => {};
            resolve();
          };
          const deadline = setTimeout(over, WRITTEN_WITHIN_MS);
          wrote = () => {
            if (states.length >= count) over();
          };
          wrote();
        });
      },
      async start() {
        const app = await startApp({
          home,
          base: { path: '/usr/bin:/bin', home, tmpdir: join(home, 'tmp') },
          version: VERSION,
          totalMemoryBytes: 8 * GIB,
          overrides: {
            slackApiUrl: fake.apiUrl,
            sandbox: { ok: true },
            drivers: { claude: new FakeDriver() },
            writeHealth: (file, health) => {
              states.push(health.state);
              writeHealth(file, health);
              wrote();
            },
          },
        });
        apps.push(app);
        return app;
      },
    };
  };

  /** How many files and sockets this process holds open. */
  const openDescriptors = (): number => readdirSync('/dev/fd').length;

  /** The lines of the bridge's log, as the objects they are. */
  const logOf = (stateDir: string): { level: string; msg: string; fields?: Record<string, unknown> }[] =>
    readFileSync(join(stateDir, 'logs', 'bridge.log'), 'utf8')
      .split('\n')
      .filter((text) => text !== '')
      .map((text) => JSON.parse(text));

  it('is ready once it is connected, and stops in order, as often as it is told to', async () => {
    const { fake, stateDir, start } = await machine();
    const app = await start();
    assert.deepEqual(await app.ready, { botUserId: SLACK.botUser, teamId: SLACK.team, appId: SLACK.app });
    assert.equal(fake.openConnections().length, 1);
    assert.equal(readHealth(healthFile(stateDir))?.state, 'connected');
    app.report('an error nothing caught', new Error(`it quotes ${BOT_TOKEN} and ${CREDENTIAL}`));

    const stopping = app.stop();
    assert.equal(app.stop(), stopping);
    assert.equal(await stopping, 0);
    assert.equal(await fake.waitForNoConnections(), true);
    assert.equal(
      readHealth(healthFile(stateDir)),
      undefined,
      'a daemon that stopped in order leaves no health file',
    );
    assert.doesNotThrow(() => app.report('an error after the stop', new Error('nobody reads this')));

    // The log has every secret of the machine struck out, and is closed with the stop.
    const log = logOf(stateDir);
    assert.deepEqual(
      log
        .filter((entry) => /^the bridge|^an error/.test(entry.msg))
        .map((entry) => [entry.msg, entry.fields]),
      [
        ['the bridge is ready', { version: VERSION }],
        ['an error nothing caught', { error: 'Error', message: 'it quotes [redacted] and [redacted]' }],
        ['the bridge is stopping', undefined],
        ['the bridge has stopped', { killed: 0 }],
      ],
    );
    const text = JSON.stringify(log);
    for (const secret of [BOT_TOKEN, APP_TOKEN, CREDENTIAL]) assert.equal(text.includes(secret), false);
  });

  it('opens no connection and takes no event when it is stopped before its start is through', async () => {
    const { fake, stateDir, start } = await machine();
    const app = await start();
    // What the previous run left is still being settled: the connection has not been asked for.
    const stopping = app.stop();
    await assert.rejects(app.ready, /stopped before it had started/);
    assert.equal(await stopping, 0);
    await fake.barrier();
    assert.deepEqual(
      fake.requests.map((request) => request.method),
      [],
      'nothing was asked of the Slack service',
    );
    assert.deepEqual(fake.connections, []);
    assert.equal(
      readHealth(healthFile(stateDir)),
      undefined,
      'a daemon that stopped in order leaves no health file',
    );
    assert.deepEqual(
      logOf(stateDir).map((entry) => entry.msg),
      ['the bridge is stopping', 'the bridge has stopped'],
    );
  });

  it('says that it is connected only once it takes events, and what the connection says from then on', async () => {
    const { fake, stateDir, states, written, start } = await machine();
    const app = await start();
    await app.ready;
    assert.deepEqual(states, ['starting', 'connected']);

    // The connection drops, and the file says so. The adapter waits seconds before it opens
    // another, which is longer than this test goes on: the stop comes first.
    fake.terminateConnection();
    await written(3);
    assert.deepEqual(states, ['starting', 'connected', 'disconnected']);
    assert.equal(readHealth(healthFile(stateDir))?.state, 'disconnected');

    assert.equal(await app.stop(), 0);
    assert.equal(await fake.waitForNoConnections(), true);
    assert.deepEqual(states, ['starting', 'connected', 'disconnected', 'stopping']);
  });

  it('never says that it is connected when its tokens belong to another workspace', async () => {
    // The connection stands for a moment before the workspace is compared: whoever waits for the
    // health file (the deploy) must not take that moment for a bridge that works.
    const { fake, states, start } = await machine(TEAM);
    const app = await start();
    await assert.rejects(app.ready, /another workspace/);
    assert.equal(await app.stop(), 0);
    assert.equal(await fake.waitForNoConnections(), true);
    assert.deepEqual(states, ['starting', 'failed']);
  });

  it('writes into its log why it could not start', async () => {
    // The tokens belong to the workspace of the fake, and the configuration names another one.
    const { fake, stateDir, start } = await machine(TEAM);
    const app = await start();
    await assert.rejects(app.ready, /another workspace/);
    assert.equal(readHealth(healthFile(stateDir))?.state, 'failed');
    assert.deepEqual(
      logOf(stateDir)
        .filter((entry) => entry.level === 'error')
        .map((entry) => [entry.msg, entry.fields]),
      [
        [
          'the bridge could not start',
          {
            error: 'Error',
            message: 'the Slack tokens belong to another workspace than the configuration names',
          },
        ],
      ],
    );
    assert.equal(await app.stop(), 0);
    assert.equal(await fake.waitForNoConnections(), true);
    // The file still says that the start failed: whoever looks later finds why nothing runs.
    assert.equal(readHealth(healthFile(stateDir))?.state, 'failed');
  });

  it('says in its health file that the start failed, and in its log why, when it cannot be put together', async () => {
    const { fake, stateDir, start } = await machine();
    // A state file the bridge cannot start from: the start fails after the health file was written.
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(stateDir, 'state.json'), '{');
    const descriptors = openDescriptors();

    await assert.rejects(
      start(),
      (error: unknown) => error instanceof Error && error.name === 'StateFileError',
    );

    const health = readHealth(healthFile(stateDir));
    assert.deepEqual(
      [health?.state, health?.pid, health?.version],
      ['failed', process.pid, VERSION],
      'the file does not say that a start is under way',
    );
    const log = logOf(stateDir);
    assert.deepEqual(
      log.map((entry) => [entry.level, entry.msg, entry.fields?.error]),
      [['error', 'the bridge could not start', 'StateFileError']],
    );
    assert.match(String(log[0]?.fields?.message), /state\.json is not valid JSON/);
    assert.equal(openDescriptors(), descriptors, 'the log is closed: nobody got an app to stop');
    await fake.barrier();
    assert.deepEqual(
      fake.requests.map((request) => request.method),
      [],
      'nothing was asked of the Slack service',
    );
    assert.deepEqual(fake.connections, []);
  });

  it('writes nothing when the configuration or a secrets file cannot be used', async () => {
    const unusable: readonly (readonly [name: string, content: string, says: RegExp])[] = [
      ['config.json', '{', /config\.json:\n {2}\(file\): is not valid JSON/],
      ['slack.env', `SLACK_BOT_TOKEN=${BOT_TOKEN}\n`, /slack\.env does not set SLACK_APP_TOKEN$/],
      ['agent.env', 'neither a key nor a value\n', /agent\.env line 1: expected KEY=VALUE$/],
    ];
    for (const [name, content, says] of unusable) {
      const { home, stateDir, start } = await machine();
      writeFileSync(join(bridgePaths(home).configDir, name), content);
      await assert.rejects(start(), says);
      assert.equal(existsSync(stateDir), false, `${name}: no state directory, no health file and no log`);
    }
  });

  it('does not start without a log it can write, and says which file stands in its way', async () => {
    // What a daemon without a log would do: connect, take events, and leave nothing to read
    // when something goes wrong. A named pipe is not waited for, and nothing is written into it.
    const blocked: readonly (readonly [what: string, put: (file: string) => void, says: RegExp])[] = [
      [
        'a named pipe',
        (file) => {
          execFileSync('mkfifo', [file]);
        },
        /: log file .*bridge\.log is not a regular file; /,
      ],
      ['a directory', (file) => mkdirSync(file), /EISDIR: .*bridge\.log/],
    ];
    for (const [what, put, says] of blocked) {
      const { fake, stateDir, states, start } = await machine();
      mkdirSync(join(stateDir, 'logs'), { recursive: true });
      put(join(stateDir, 'logs', 'bridge.log'));
      await assert.rejects(start(), says, what);
      assert.deepEqual(states, [], `${what}: no health file is written by a start that has no log`);
      assert.deepEqual(fake.requests, [], `${what}: Slack is not asked anything`);
      assert.deepEqual(readdirSync(stateDir), ['logs'], `${what}: nothing else is made`);
    }
  });

  it('strikes the secrets of the machine out of its log, and leaves readable what its secrets files hold that is no secret', async () => {
    const { stateDir, start } = await machine();
    const app = await start();
    // An error that quotes everything the secrets files of the machine hold.
    const quoting = (credential: string, token: string): string =>
      `${credential} of ${PROFILE} was refused in ${REGION} for ${SMALL_MODEL}, and so was ${token}`;
    app.report('an error nothing caught', new Error(quoting(CREDENTIAL, BOT_TOKEN)));
    assert.equal(await app.stop(), 0);
    await assert.rejects(app.ready, /stopped before it had started/);

    const reported = logOf(stateDir).find((entry) => entry.msg === 'an error nothing caught');
    assert.deepEqual(reported?.fields, { error: 'Error', message: quoting('[redacted]', '[redacted]') });
  });
});
