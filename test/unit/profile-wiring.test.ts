/**
 * A runtime that is handed a chat profile hands it on to everything behind it. Every dependency
 * that carries the chat profile is optional, and one that is left out means Slack's: a wiring
 * that forgets a link builds, runs and writes for Slack, or reads the id of a message as
 * Slack's, and no import shows it. So each link has a test here that names it, with a runtime
 * of the toy chat profile over a fake chat of the toy, and holds what arrives to what the
 * renderer of the toy builds. Slack's in its place fails the test of that link.
 *
 * A runtime of Discord's chat profile over a fake chat with the judge of Discord then makes the
 * same tour once: what the bridge sends under that chat profile is held to its rules as a whole.
 *
 * The first link is the one in front of the runtime: a runtime that is handed no chat profile
 * takes the one of the chat service its configuration names (`src/chat.ts`), which is how the
 * daemon wires it. The last tour shows that for a configuration of each chat service: the same
 * runtime writes as Discord does over one that names Discord, and as Slack does over one that
 * names Slack.
 *
 * Who may take up Slack's without being handed anything is held by
 * `test/unit/profile-guard.test.ts`.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, describe, it } from 'node:test';

import type { BaseEnv } from '../../src/adapters/env.ts';
import { createPathIo } from '../../src/adapters/path-io.ts';
import type { SlackIdentity } from '../../src/adapters/slack.ts';
import { type Config, parseConfig } from '../../src/config.ts';
import { OWNER_DM_KEY } from '../../src/core/bridge.ts';
import { AVAILABLE_COMMANDS } from '../../src/core/directives.ts';
import { type ChatProfile, slackProfile } from '../../src/core/profile.ts';
import { discordProfile } from '../../src/core/profile-discord.ts';
import { ACTIONS, cardMessage, createRenderer, QUESTION_ACTIONS } from '../../src/core/renderer.ts';
import type {
  Card,
  InboundAction,
  InboundMessage,
  Outgoing,
  SessionRecord,
  ThreadRef,
} from '../../src/core/types.ts';
import type { Logger } from '../../src/ports.ts';
import { createRuntime, type Runtime } from '../../src/runtime.ts';
import { ManualClock, settle } from '../fakes/clock.ts';
import { DISCORD_STRANGER, discordSafety } from '../fakes/discord-safety.ts';
import { FakeChat, type SafetyJudge } from '../fakes/fake-chat.ts';
import { FakeDriver, oneApproval, permissionRequest, plainAnswer } from '../fakes/fake-driver.ts';
import { FakeProcesses } from '../fakes/fake-system.ts';
import { CounterIds } from '../fakes/ids.ts';
import { MemoryStore } from '../fakes/memory-store.ts';
import { TOY_OWNER, toyProfile, toySafety } from '../fakes/toy-profile.ts';

// ----------------------------------------------------------------------------- who and where

const TEAM = 'T0000000001';
const BOT = 'U0000000002';
const APP = 'A0000000001';
const DM = 'D0000000001';
const MACHINE = 'wiring-machine';
const VERSION = '1.2.3-wiring';
const FENCE = '`'.repeat(3);

/** Who the connection says the app is. */
const IDENTITY: SlackIdentity = { teamId: TEAM, appId: APP, botUserId: BOT };

/** No test here waits for anything but the event loop. */
const QUICK = { timeout: 30_000 };

/** The builders of the toy: what every message of a runtime of the toy has to equal. */
const toy = createRenderer(toyProfile);
const MENTION = toyProfile.mention.write(TOY_OWNER);

/** One machine with a runtime of the toy chat profile, and a stand-in for every port. */
type World = {
  home: string;
  clock: ManualClock;
  chat: FakeChat;
  store: MemoryStore;
  driver: FakeDriver;
  processes: FakeProcesses;
  warnings: string[];
  runtime: Runtime;
  /**
   * A direct message the owner writes at top level, as the adapter hands it over: the id of a
   * message of the toy is no time, so the message says when it was sent.
   */
  dm(text: string): InboundMessage;
};

const homes: string[] = [];
const removed: string[] = [];
const worlds: World[] = [];

afterEach(() => {
  try {
    for (const world of worlds) {
      world.chat.assertClean();
      world.driver.assertClean();
      world.processes.assertClean();
      assert.deepEqual(world.warnings, [], 'the runtime logged a warning or an error');
    }
  } finally {
    worlds.length = 0;
    for (const home of homes.splice(0)) {
      rmSync(home, { recursive: true, force: true });
      removed.push(home);
    }
  }
});

after(() => {
  assert.deepEqual(
    removed.filter((home) => existsSync(home)),
    [],
    'a bridge wrote into its home after its test was over',
  );
});

type WorldOptions = {
  /** What the previous run left: called with the store, the chat and the home before the runtime is made. */
  left?: (store: MemoryStore, chat: FakeChat, home: string) => void | Promise<void>;
  /** The chat profile of the runtime and of its fake chat; the toy's unless another is named. */
  profile?: ChatProfile;
  /** The judge of that chat profile; the toy's unless another is named. */
  judge?: SafetyJudge;
};

/**
 * A runtime of the toy chat profile. The configuration takes a Slack id for its owner, so the
 * owner of the toy is put into a copy of it once it is read.
 */
async function build(options: WorldOptions = {}): Promise<World> {
  const profile = options.profile ?? toyProfile;
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-profile-wiring-')));
  homes.push(home);
  mkdirSync(join(home, 'work', 'scratch'), { recursive: true });
  mkdirSync(join(home, 'tmp'));
  const read: Config = parseConfig(
    {
      machine: { name: MACHINE },
      slack: { teamId: TEAM, ownerUserId: 'U0000000001' },
      defaults: { agent: 'claude', project: 'scratch' },
      projects: { scratch: { path: '~/work/scratch' } },
      agents: { claude: { model: 'wiring-model', effort: 'medium', region: 'us-east-1' } },
      limits: {},
    },
    { home },
  );
  const config: Config = { ...read, slack: { ...read.slack, ownerUserId: TOY_OWNER } };
  const clock = new ManualClock();
  const chat = new FakeChat(clock, TOY_OWNER, profile, options.judge ?? toySafety);
  const store = new MemoryStore(clock);
  await options.left?.(store, chat, home);
  const driver = new FakeDriver();
  const processes = new FakeProcesses();
  const warnings: string[] = [];
  const logger: Logger = {
    info: () => {},
    warn: (message) => warnings.push(message),
    error: (message) => warnings.push(message),
  };
  const base: BaseEnv = { path: '/usr/bin:/bin', home, tmpdir: join(home, 'tmp') };
  const runtime = createRuntime({
    config,
    home,
    version: VERSION,
    totalMemoryBytes: 8 * 2 ** 30,
    base,
    // Assembled at run time: no token-shaped literal in this file.
    agentSecrets: { AWS_BEARER_TOKEN_BEDROCK: ['a', 'credential', 'of', 'a', 'test'].join('-') },
    sandbox: { ok: true },
    io: createPathIo({ home }),
    chat,
    store,
    clock,
    ids: new CounterIds(),
    logger,
    drivers: { claude: driver },
    processes,
    profile,
  });
  const world: World = {
    home,
    clock,
    chat,
    store,
    driver,
    processes,
    warnings,
    runtime,
    dm(text) {
      const ref = chat.userMessage({ channel: DM }, text);
      return {
        kind: 'message',
        ref,
        sentAt: clock.now(),
        surface: 'dm',
        teamId: TEAM,
        userId: TOY_OWNER,
        text,
        mentions: [],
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
  for (let turns = 0; turns < 20 && !quiet; turns += 1) await settle();
}

/** Move the clock in steps of 50 ms until nothing the bridge queued for chat is left. */
async function delivered(world: World): Promise<void> {
  await rest(world);
  let drained = false;
  void world.runtime.outbox.drained().then(() => {
    drained = true;
  });
  await settle();
  for (let waited = 0; !drained; waited += 50) {
    assert.ok(waited < 120_000, 'the outbox did not come to its end in two minutes');
    await world.clock.advanceAndSettle(50);
    await rest(world);
  }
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

function texts(world: World, message: InboundMessage): string[] {
  return said(world, message).flatMap((content) => (content.kind === 'markdown' ? [content.text] : []));
}

function card(of: Card): Outgoing {
  return { kind: 'card', card: of };
}

/** A reply of the owner in the thread a message started, as the adapter hands it over. */
function chatReply(world: World, root: InboundMessage, text: string): InboundMessage {
  const ref = world.chat.userMessage({ channel: root.ref.channel }, text);
  return {
    kind: 'message',
    ref,
    threadTs: root.ref.ts,
    sentAt: world.clock.now(),
    surface: 'dm',
    teamId: TEAM,
    userId: TOY_OWNER,
    text,
    mentions: [],
    hasFiles: false,
  };
}

// ----------------------------------------------------------------------------- the links

describe('a runtime that is handed the toy chat profile', QUICK, () => {
  it('1. hands its renderer to the bridge: a command is answered as the toy writes it', async () => {
    const world = await build();
    const bridge = world.runtime.open(IDENTITY);

    const mode = world.dm('!mode');
    await bridge.handle(mode);
    await delivered(world);
    assert.deepEqual(said(world, mode), [card(toy.notices.needsThread('!mode'))]);

    const help = world.dm('!help');
    await bridge.handle(help);
    await delivered(world);
    const expected = toy.helpText({ machine: MACHINE, agents: ['claude'], commands: AVAILABLE_COMMANDS });
    assert.deepEqual(said(world, help), [{ kind: 'markdown', text: expected }]);
    assert.notEqual(
      expected,
      createRenderer(slackProfile).helpText({
        machine: MACHINE,
        agents: ['claude'],
        commands: AVAILABLE_COMMANDS,
      }),
      'the two chat profiles write the help text differently, so this test can tell them apart',
    );
  });

  it("2. hands its renderer to the session runner and to the presentation: the header of a task and its answer are the toy's", async () => {
    const world = await build();
    const answer = 'word '.repeat(260).trim();
    assert.ok(answer.length > 1200 && answer.length < 1300);
    world.driver.script(plainAnswer(answer));
    const bridge = world.runtime.open(IDENTITY);
    const task = world.dm('scratch: please look at the notes of this project');
    await bridge.handle(task);
    await delivered(world);

    const record = world.runtime.sessions.find(threadOf(task));
    assert.ok(record !== undefined, 'the thread holds no session');
    assert.deepEqual(
      cards(world, task)[0],
      toy.controlCard({
        sessionId: record.id,
        agent: 'claude',
        machine: MACHINE,
        cwd: join(world.home, 'work', 'scratch'),
        project: 'scratch',
        home: world.home,
        mode: 'ask',
        autoAvailable: true,
      }),
      'the header of the task',
    );

    // The answer is too long for two messages of 500 characters: it is attached, behind a summary.
    assert.deepEqual(
      world.chat.uploads().map((call) => call.file),
      [{ name: 'answer.md', content: answer }],
    );
    const posted = texts(world, task);
    assert.equal(posted.length, 1, 'the summary of the file');
    for (const text of posted) {
      const piece = text.startsWith(`${MENTION}\n\n`) ? text.slice(MENTION.length + 2) : text;
      assert.ok(text.length <= toyProfile.limits.markdownLength, `a message of ${text.length} characters`);
      assert.equal(toyProfile.neutralize(piece), piece);
    }
    assert.ok(posted[0]?.includes('answer.md'));
  });

  it('3. hands the limits of the toy to the presentation of an approval: a detail with a fence arrives as a file, and no button asks a question', async () => {
    const world = await build();
    const detail = `notes.txt\n${FENCE}\n+one more line`;
    const request = permissionRequest({
      summary: 'Write the notes of the project',
      detail,
      paths: [join(world.home, 'work', 'scratch', 'notes.txt')],
    });
    world.driver.script(oneApproval(request));
    const bridge = world.runtime.open(IDENTITY);
    const task = world.dm('scratch: please add a line to the notes of this project');
    await bridge.handle(task);
    await delivered(world);

    const [approval] = world.store.listApprovals();
    assert.ok(approval?.message !== undefined, 'the approval has no card');
    const asked = world.chat.content(approval.message);
    assert.ok(asked.kind === 'card');
    assert.equal(asked.card.header, '승인 필요');
    assert.equal(asked.card.lines[0], MENTION, 'the card mentions the owner as the toy writes a mention');
    assert.ok(!asked.card.code?.includes(FENCE), 'no fence reaches the code of the card');
    assert.ok(asked.card.code?.startsWith('notes.txt\n…'));
    // The third choice is offered by a button that only asks: no button carries a dialog.
    assert.deepEqual(
      (asked.card.buttons ?? []).map((button) => [button.actionId, button.confirm]),
      [
        [ACTIONS.approve, undefined],
        [ACTIONS.deny, undefined],
        [QUESTION_ACTIONS.askApproveAndAuto, undefined],
      ],
    );
    assert.deepEqual(
      world.chat.uploads().map((call) => call.file),
      [{ name: 'approval-edit.txt', content: detail }],
    );

    // The owner approves, and the line that takes the place of the card is the toy's as well.
    const click: InboundAction = {
      kind: 'action',
      teamId: TEAM,
      userId: TOY_OWNER,
      appId: APP,
      on: approval.message,
      threadTs: task.ref.ts,
      actionId: ACTIONS.approve,
      value: approval.id,
      actionTs: '1700000100.000001',
    };
    await bridge.handle(click);
    await delivered(world);
    assert.deepEqual(
      world.chat.content(approval.message),
      card(toy.approvalResolved('approved', 'Write the notes of the project')),
    );
  });

  it('4. writes its own word, that the bridge is up, with its renderer and the mention of the toy', async () => {
    const world = await build({ left: (store) => store.setValue(OWNER_DM_KEY, DM) });
    world.runtime.open(IDENTITY);
    await delivered(world);
    assert.deepEqual(
      world.chat.topLevel(DM).map((message) => message.content),
      [card(toy.withMention(toy.notices.started(MACHINE, VERSION), TOY_OWNER))],
    );
  });

  it('5. hands its pace to the outbox: two messages into one conversation leave 250 ms apart', async () => {
    const world = await build();
    const bridge = world.runtime.open(IDENTITY);
    const first = world.dm('!version');
    const second = world.dm('!mode');
    await bridge.handle(first);
    await bridge.handle(second);
    await delivered(world);
    const posts = world.chat.calls('post');
    assert.equal(posts.length, 2);
    const [early, late] = posts.map((call) => call.at);
    assert.equal((late ?? 0) - (early ?? 0), toyProfile.pace.postIntervalMs);
    assert.notEqual(toyProfile.pace.postIntervalMs, slackProfile.pace.postIntervalMs);
  });

  it('6. hands its formatting rule to what an agent is opened with', async () => {
    const world = await build();
    world.driver.script(plainAnswer('Done.'));
    const bridge = world.runtime.open(IDENTITY);
    const task = world.dm('scratch: please look at the notes of this project');
    await bridge.handle(task);
    await delivered(world);
    const [spec] = world.driver.opened;
    assert.ok(spec !== undefined, 'no agent was opened');
    assert.ok(spec.instructions.includes(`\n- ${toyProfile.formattingRule}\n`));
    assert.ok(!spec.instructions.includes(slackProfile.formattingRule));
    assert.deepEqual(texts(world, task), ['Done.']);
  });

  it('7. has the runner say what a restart did with the renderer it was handed: the notice, the activity that was cut and the approval that was cancelled', async () => {
    let thread: ThreadRef = { channel: DM, threadTs: '' };
    let activity = { channel: DM, ts: '' };
    let asked = { channel: DM, ts: '' };
    const summary = 'Write <notes> for @here';
    const world = await build({
      left: async (store, chat, home) => {
        thread = { channel: DM, threadTs: chat.userMessage({ channel: DM }, 'a task of the run before').ts };
        // What the run before showed: a turn in progress, and a request that waited for the owner.
        const running = toy.activityCard({
          sessionId: 's-left',
          mode: 'ask',
          phase: 'running',
          steps: [],
          elapsedMs: 0,
        });
        activity = await chat.post(thread, cardMessage(running));
        asked = await chat.post(thread, cardMessage(toy.notices.approvalReminder(summary, 0)));
        const left: SessionRecord = {
          id: 's-left',
          thread,
          agent: 'claude',
          project: 'scratch',
          cwd: join(home, 'work', 'scratch'),
          mode: 'ask',
          phase: 'waiting_approval',
          agentSessionId: 'claude-session-9',
          title: 'a task of the run before',
          waiting: [],
          activityTs: activity.ts,
          turnOpen: true,
          createdAt: 0,
          activeAt: 0,
          processGroups: [],
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
        };
        store.putSession(left);
        store.putApproval({
          id: 'apr-left',
          sessionId: 's-left',
          requestId: 'req-1',
          subjectHash: 'digest-of-the-request',
          summary,
          offers: ['approve', 'deny'],
          message: asked,
          state: 'pending',
          createdAt: 0,
        });
      },
    });
    await world.runtime.recover();
    world.runtime.open(IDENTITY);
    await delivered(world);

    assert.deepEqual(
      world.chat.content(activity),
      card(toy.endedActivity('interrupted')),
      'the activity that was cut',
    );
    assert.deepEqual(
      world.chat.content(asked),
      card(toy.approvalResolved('cancelled', summary)),
      'the approval that was cancelled',
    );
    assert.deepEqual(
      world.chat.thread(thread).at(-1)?.content,
      card(toy.withMention(toy.restartCard('s-left', { cut: true, undelivered: 0 }), TOY_OWNER)),
      'the notice of the restart',
    );
    assert.deepEqual(world.driver.opened, [], 'no agent is started by a recovery');
  });

  it('8. has the runner say that the store fails with the renderer it was handed: under narrow lines the notice is cut', async () => {
    // The notice holds no name and no bold, so only its size tells one chat profile from another.
    const narrow: ChatProfile = {
      ...toyProfile,
      limits: { ...toyProfile.limits, card: { ...toyProfile.limits.card, lineLength: 40 } },
    };
    const expected = createRenderer(narrow).notices.storeFailing();
    assert.notDeepEqual(expected, toy.notices.storeFailing(), 'the narrow lines cut the notice');
    const world = await build({ profile: narrow });
    world.driver.script(plainAnswer('Done.'));
    const bridge = world.runtime.open(IDENTITY);
    const task = world.dm('scratch: please look at the notes of this project');
    await bridge.handle(task);
    await delivered(world);

    world.store.failNext('putSession');
    const reply = chatReply(world, task, 'and once more, please');
    await bridge.handle(reply);
    await delivered(world);
    assert.ok(
      cards(world, task).some((each) => JSON.stringify(each) === JSON.stringify(expected)),
      'the thread was not told that the store fails, as the renderer of the runtime words it',
    );
    assert.deepEqual(world.warnings, ['the store could not be written']);
    world.warnings.length = 0;
  });

  it('9. sends nothing in all of this that the fake chat of the toy refuses or records', async () => {
    const world = await build({ left: (store) => store.setValue(OWNER_DM_KEY, DM) });
    world.driver.script(plainAnswer('See @here and <@U0000000003>: [label](target)'));
    const bridge = world.runtime.open(IDENTITY);
    for (const text of [
      '!help',
      '!status',
      '!projects',
      '!version',
      '!mode',
      '!nonsense',
      'scratch: a task',
    ]) {
      await bridge.handle(world.dm(text));
    }
    await delivered(world);
    const refused = world.chat.calls().filter((call) => call.error !== undefined);
    assert.deepEqual(refused, [], 'a call was refused');
    assert.ok(world.chat.calls('post').length >= 8);
    world.chat.assertClean();
    const answers = world.chat
      .calls('post')
      .flatMap((call) => (call.message.kind === 'markdown' ? [call.message.text] : []));
    assert.ok(
      answers.includes('See (at)here and <(at)U0000000003>: [label] (target)'),
      'the answer of the agent',
    );
  });

  it('10. hands what its chat profile says of the id of a message to the bridge: a message that does not say when it was sent counts as late, although its id reads as a time a moment ago', async () => {
    const world = await build();
    const bridge = world.runtime.open(IDENTITY);

    const timed = world.dm('!version');
    await bridge.handle(timed);
    await delivered(world);
    const version = toy.versionText({ machine: MACHINE, version: VERSION });
    assert.deepEqual(said(world, timed), [{ kind: 'markdown', text: version }], 'a message that says when');

    const untimed: InboundMessage = { ...world.dm('!version'), sentAt: undefined };
    const read = Number(untimed.ref.ts) * 1000;
    assert.ok(
      Math.abs(world.clock.now() - read) < 1000,
      'read as a time, the id of the message is fresh, so this test can tell who reads it',
    );
    await bridge.handle(untimed);
    await delivered(world);
    assert.deepEqual(said(world, untimed), [card(toy.notices.arrivedLate())]);
    assert.deepEqual(world.warnings, ['bridge: a message came late and was not carried out']);
    world.warnings.length = 0;
    assert.notEqual(toyProfile.messageIdIsTime, slackProfile.messageIdIsTime);
  });

  it("11. tells the bridge that the id of a message is no time where its chat profile does not say whether it is: a chat profile that says nothing is not taken for Slack's", async () => {
    const { messageIdIsTime: _left, ...withoutIt } = toyProfile;
    const silent: readonly ChatProfile[] = [
      withoutIt as ChatProfile,
      { ...toyProfile, messageIdIsTime: undefined } as unknown as ChatProfile,
    ];
    for (const profile of silent) {
      const world = await build({ profile });
      const bridge = world.runtime.open(IDENTITY);
      const untimed: InboundMessage = { ...world.dm('!version'), sentAt: undefined };
      assert.ok(
        Math.abs(world.clock.now() - Number(untimed.ref.ts) * 1000) < 1000,
        'read as a time, the id is fresh',
      );
      await bridge.handle(untimed);
      await delivered(world);
      assert.deepEqual(said(world, untimed), [card(toy.notices.arrivedLate())]);
      assert.deepEqual(world.warnings, ['bridge: a message came late and was not carried out']);
      world.warnings.length = 0;
    }
  });

  /**
   * What the run before left: a task at rest that holds a message of the owner which was never
   * carried out, in the thread of a message of the owner.
   */
  function leftWaiting(kept: { thread: ThreadRef; message: string }): WorldOptions['left'] {
    return (store, chat, home) => {
      kept.thread = {
        channel: DM,
        threadTs: chat.userMessage({ channel: DM }, 'a task of the run before').ts,
      };
      kept.message = chat.userMessage(kept.thread, 'and one more thing, please').ts;
      store.putSession({
        id: 's-kept',
        thread: kept.thread,
        agent: 'claude',
        project: 'scratch',
        cwd: join(home, 'work', 'scratch'),
        mode: 'ask',
        phase: 'dormant',
        agentSessionId: 'claude-session-7',
        title: 'a task of the run before',
        waiting: [{ id: kept.message, text: 'and one more thing, please' }],
        createdAt: 0,
        activeAt: 0,
        processGroups: [],
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
      });
    };
  }

  /** The deletion of a message in a thread as an adapter hands it on that does not know who wrote the message. */
  function deletionWithoutUser(thread: ThreadRef, ts: string): InboundMessage {
    return {
      kind: 'message',
      ref: { channel: thread.channel, ts },
      threadTs: thread.threadTs,
      surface: 'dm',
      teamId: TEAM,
      subtype: 'message_deleted',
      text: '',
      mentions: [],
      hasFiles: false,
    };
  }

  it('12. hands what its chat profile says of a deletion to the bridge: a deletion that names no user takes back the message that waits', async () => {
    const kept = { thread: { channel: DM, threadTs: '' }, message: '' };
    const world = await build({ left: leftWaiting(kept) });
    await world.runtime.recover();
    const bridge = world.runtime.open(IDENTITY);
    await delivered(world);
    const before = world.chat.thread(kept.thread).length;

    await bridge.handle(deletionWithoutUser(kept.thread, kept.message));
    await delivered(world);
    assert.deepEqual(world.runtime.sessions.find(kept.thread)?.waiting, []);
    assert.deepEqual(
      world.chat
        .thread(kept.thread)
        .slice(before)
        .map((each) => each.content),
      [card(toy.notices.retracted())],
    );
    assert.deepEqual(world.driver.opened, [], 'no agent is started by a deletion');
    assert.notEqual(toyProfile.deletionNamesAuthor, slackProfile.deletionNamesAuthor);
  });

  it("13. tells the bridge that a deletion names its author where its chat profile does not say whether it does: a chat profile that says nothing opens no way in for a deletion that names no user, and neither does Slack's", async () => {
    const { deletionNamesAuthor: _left, ...withoutIt } = toyProfile;
    const closed: readonly ChatProfile[] = [
      withoutIt as ChatProfile,
      { ...toyProfile, deletionNamesAuthor: undefined } as unknown as ChatProfile,
      { ...toyProfile, deletionNamesAuthor: 'false' } as unknown as ChatProfile,
      { ...toyProfile, deletionNamesAuthor: slackProfile.deletionNamesAuthor },
    ];
    for (const profile of closed) {
      const kept = { thread: { channel: DM, threadTs: '' }, message: '' };
      const world = await build({ profile, left: leftWaiting(kept) });
      await world.runtime.recover();
      const bridge = world.runtime.open(IDENTITY);
      await delivered(world);
      const before = world.chat.thread(kept.thread).length;

      await bridge.handle(deletionWithoutUser(kept.thread, kept.message));
      await delivered(world);
      assert.equal(world.runtime.sessions.find(kept.thread)?.waiting.length, 1, 'the message waits on');
      assert.equal(world.chat.thread(kept.thread).length, before, 'nothing is said');
    }
  });

  /**
   * What the run before left: a task that waits for its project, whose time is over when the
   * next run starts, and the card that asks for it.
   */
  function leftAsking(asked: {
    thread: ThreadRef;
    card: { channel: string; ts: string };
  }): WorldOptions['left'] {
    return async (store, chat) => {
      asked.thread = {
        channel: DM,
        threadTs: chat.userMessage({ channel: DM }, 'a task of the run before').ts,
      };
      const projects = [{ alias: 'scratch', cwd: '/srv/scratch' }];
      const { card: asking } = toy.projectChoiceCard({
        choiceId: 'choice-left',
        defaultAlias: 'scratch',
        projects,
      });
      asked.card = await chat.post(asked.thread, cardMessage(asking));
      store.putChoice({
        id: 'choice-left',
        thread: asked.thread,
        message: { id: asked.thread.threadTs, text: 'a task of the run before' },
        offered: ['scratch'],
        card: asked.card,
        createdAt: 0,
      });
    };
  }

  it('14. hands what its chat profile says of a mention that an edit adds to the bridge: the card of a choice whose time ran out is closed without the mention, and the line with the mention is a new message', async () => {
    const asked = { thread: { channel: DM, threadTs: '' }, card: { channel: DM, ts: '' } };
    const world = await build({ left: leftAsking(asked) });
    await world.runtime.recover();
    world.runtime.open(IDENTITY);
    await delivered(world);

    const line = toy.projectChoiceEnded('expired');
    assert.deepEqual(world.chat.content(asked.card), card(line), 'the card, closed by an edit');
    assert.deepEqual(
      world.chat.thread(asked.thread).map((each) => each.content),
      [card(line), card(toy.withMention(line, TOY_OWNER))],
    );
    assert.deepEqual(world.store.listChoices(), []);
    assert.notEqual(toyProfile.editNotifies, slackProfile.editNotifies);
  });

  it("15. tells the bridge that a mention an edit adds notifies only where its chat profile says exactly that: under one that says nothing the line with the mention is a new message, and under one that says what Slack's says the edit carries it", async () => {
    const { editNotifies: _left, ...withoutIt } = toyProfile;
    const line = toy.projectChoiceEnded('expired');
    const mentioned = toy.withMention(line, TOY_OWNER);
    const silent: readonly ChatProfile[] = [
      withoutIt as ChatProfile,
      { ...toyProfile, editNotifies: undefined } as unknown as ChatProfile,
      { ...toyProfile, editNotifies: 'true' } as unknown as ChatProfile,
    ];
    for (const profile of silent) {
      const asked = { thread: { channel: DM, threadTs: '' }, card: { channel: DM, ts: '' } };
      const world = await build({ profile, left: leftAsking(asked) });
      await world.runtime.recover();
      world.runtime.open(IDENTITY);
      await delivered(world);
      assert.deepEqual(
        world.chat.thread(asked.thread).map((each) => each.content),
        [card(line), card(mentioned)],
      );
    }
    const asked = { thread: { channel: DM, threadTs: '' }, card: { channel: DM, ts: '' } };
    const loud: ChatProfile = { ...toyProfile, editNotifies: slackProfile.editNotifies };
    const world = await build({ profile: loud, left: leftAsking(asked) });
    await world.runtime.recover();
    world.runtime.open(IDENTITY);
    await delivered(world);
    assert.deepEqual(
      world.chat.thread(asked.thread).map((each) => each.content),
      [card(mentioned)],
    );
  });

  /** A task of the owner that has answered and is at rest, with its header and what the header shows. */
  async function taskAtRest(world: World): Promise<{
    bridge: ReturnType<Runtime['open']>;
    task: InboundMessage;
    header: { channel: string; ts: string };
    view: Parameters<typeof toy.controlCard>[0];
    tap(actionId: string, at: number): InboundAction;
  }> {
    world.driver.script(plainAnswer('The notes of this project are in order.'));
    const bridge = world.runtime.open(IDENTITY);
    const task = world.dm('scratch: please look at the notes of this project');
    await bridge.handle(task);
    await delivered(world);
    const record = world.runtime.sessions.find(threadOf(task));
    assert.ok(record?.controlTs !== undefined, 'the task has no header');
    const header = { channel: DM, ts: record.controlTs };
    const view = {
      sessionId: record.id,
      agent: 'claude',
      machine: MACHINE,
      cwd: join(world.home, 'work', 'scratch'),
      project: 'scratch',
      home: world.home,
      mode: 'ask',
      autoAvailable: true,
    } as const;
    const tap = (actionId: string, at: number): InboundAction => ({
      kind: 'action',
      teamId: TEAM,
      userId: TOY_OWNER,
      appId: APP,
      on: header,
      threadTs: task.ref.ts,
      actionId,
      value: record.id,
      actionTs: `1700000100.00000${at}`,
    });
    return { bridge, task, header, view, tap };
  }

  it('16. hands what its chat profile says of a click that needs confirmation to the presentation and to the bridge: the header of a task offers the switch to automatic mode by a button that only asks, a tap on it turns the header into the question and switches nothing, and the second tap switches', async () => {
    const world = await build();
    const { bridge, task, header, view, tap } = await taskAtRest(world);
    const modeNow = (): string | undefined => world.runtime.sessions.find(threadOf(task))?.mode;
    assert.deepEqual(world.chat.content(header), card(toy.controlCard(view)));
    assert.deepEqual(
      world.chat.buttons(header).map((button) => [button.actionId, button.confirm]),
      [[QUESTION_ACTIONS.askAuto, undefined]],
    );

    const writes = world.store.writes.length;
    await bridge.handle(tap(QUESTION_ACTIONS.askAuto, 1));
    await delivered(world);
    assert.deepEqual(world.chat.content(header), card(toy.controlCard({ ...view, asking: true })));
    assert.equal(modeNow(), 'ask', 'the first tap switches nothing');
    // Nothing is kept of the question: the tap is claimed like any click, the record of the
    // session holds when its owner was last active, and nothing waits in the store to be sent.
    assert.deepEqual(
      world.store.writes.slice(writes).flatMap((write) => write.changes.map((change) => change.op)),
      ['claim', 'putSession'],
    );
    assert.deepEqual(world.store.listPendingPosts(), []);

    // The button that cancels puts the header back, and the question can be asked again.
    await bridge.handle(tap(QUESTION_ACTIONS.cancelAuto, 2));
    await delivered(world);
    assert.deepEqual(world.chat.content(header), card(toy.controlCard(view)));
    assert.equal(modeNow(), 'ask');

    await bridge.handle(tap(QUESTION_ACTIONS.askAuto, 3));
    await bridge.handle(tap(ACTIONS.setAuto, 4));
    await delivered(world);
    assert.equal(modeNow(), 'auto', 'the second tap is the switch');
    assert.deepEqual(world.chat.content(header), card(toy.controlCard({ ...view, mode: 'auto' })));
    assert.notEqual(toyProfile.confirmation, slackProfile.confirmation);
  });

  it("17. takes no tap of a question where its chat profile does not say that it confirms by a second tap: under a chat profile that says nothing, and under one that says what Slack's says, the header offers no such button, and a click that names one is a click on a button the bridge does not know", async () => {
    const { confirmation: _left, ...withoutIt } = toyProfile;
    const others: readonly ChatProfile[] = [
      withoutIt as ChatProfile,
      { ...toyProfile, confirmation: undefined } as unknown as ChatProfile,
      { ...toyProfile, confirmation: 'SECOND_TAP' } as unknown as ChatProfile,
      { ...toyProfile, confirmation: slackProfile.confirmation },
    ];
    for (const profile of others) {
      const world = await build({ profile });
      const { bridge, task, header, view, tap } = await taskAtRest(world);
      // The sizes of the toy have no room for a dialog, so the switch is not offered at all.
      const shown = createRenderer(profile).controlCard(view);
      assert.deepEqual(shown.buttons, undefined);
      assert.deepEqual(world.chat.content(header), card(shown));

      for (const [at, actionId] of Object.values(QUESTION_ACTIONS).entries()) {
        await bridge.handle(tap(actionId, at + 1));
        await delivered(world);
        assert.deepEqual(world.warnings, [
          'bridge: a click on a button this version does not know was dropped',
        ]);
        world.warnings.length = 0;
      }
      assert.deepEqual(world.chat.content(header), card(shown), 'the header is as it was');
      assert.equal(world.runtime.sessions.find(threadOf(task))?.mode, 'ask');
      assert.equal(world.chat.calls('update').length, 0, 'nothing was replaced');
    }
  });
});

// ----------------------------------------------------------------------------- Discord's chat profile

describe("a runtime that is handed Discord's chat profile", QUICK, () => {
  /** The builders of Discord's chat profile: what every message of such a runtime has to equal. */
  const discord = createRenderer(discordProfile);

  /**
   * A runtime of Discord's chat profile over a fake chat with the judge of Discord. The owner of
   * the world has an id of 18 digits, which Discord's chat profile takes as it is.
   */
  function buildForDiscord(options: WorldOptions = {}): Promise<World> {
    assert.equal(discordProfile.mention.isUserId(TOY_OWNER), true);
    return build({ ...options, profile: discordProfile, judge: discordSafety });
  }

  it('answers commands, starts a task and posts the answer of its agent as Discord reads them, and sends nothing its fake chat refuses or records', async () => {
    const world = await buildForDiscord({ left: (store) => store.setValue(OWNER_DM_KEY, DM) });
    world.driver.script(
      plainAnswer(
        `See @here and <@${DISCORD_STRANGER}> at <t:1700000000:R>: [label](https://evil.example) \`<@&${DISCORD_STRANGER}>\``,
      ),
    );
    const bridge = world.runtime.open(IDENTITY);
    const help = world.dm('!help');
    await bridge.handle(help);
    for (const text of ['!status', '!projects', '!version', '!mode', '!nonsense']) {
      await bridge.handle(world.dm(text));
    }
    const task = world.dm('scratch: a task');
    await bridge.handle(task);
    await delivered(world);

    const refused = world.chat.calls().filter((call) => call.error !== undefined);
    assert.deepEqual(refused, [], 'a call was refused');
    assert.ok(world.chat.calls('post').length >= 8);
    world.chat.assertClean();

    // Its own word, that the bridge is up, carries the mention as Discord writes one.
    assert.deepEqual(
      world.chat.topLevel(DM).map((message) => message.content),
      [card(discord.withMention(discord.notices.started(MACHINE, VERSION), TOY_OWNER))],
    );
    assert.deepEqual(said(world, help), [
      {
        kind: 'markdown',
        text: discord.helpText({ machine: MACHINE, agents: ['claude'], commands: AVAILABLE_COMMANDS }),
      },
    ]);
    const record = world.runtime.sessions.find(threadOf(task));
    assert.ok(record !== undefined, 'the thread holds no session');
    assert.deepEqual(
      cards(world, task)[0],
      discord.controlCard({
        sessionId: record.id,
        agent: 'claude',
        machine: MACHINE,
        cwd: join(world.home, 'work', 'scratch'),
        project: 'scratch',
        home: world.home,
        mode: 'ask',
        autoAvailable: true,
      }),
      'the header of the task',
    );
    assert.deepEqual(
      (cards(world, task)[0]?.buttons ?? []).map((button) => [button.actionId, button.confirm]),
      [[QUESTION_ACTIONS.askAuto, undefined]],
      'no button asks a question on Discord: the switch to automatic mode is offered by one that only asks',
    );
    // The answer: a backslash in front of what Discord would read, the address of the link shown, code as it was.
    assert.deepEqual(texts(world, task), [
      `See \\@here and \\<@${DISCORD_STRANGER}> at \\<t:1700000000:R>: label (https://evil.example) \`<@&${DISCORD_STRANGER}>\``,
    ]);
    // What the agent was told about formatting is Discord's rule.
    const [spec] = world.driver.opened;
    assert.ok(spec?.instructions.includes(`\n- ${discordProfile.formattingRule}\n`));
  });

  it('asks for an approval on a card of Discord: the mention of the owner, no question on a button, and a detail with a fence as a file', async () => {
    const world = await buildForDiscord();
    const detail = `notes.txt\n${FENCE}\n+one more line for @everyone`;
    const request = permissionRequest({
      summary: `Write the notes for <@${DISCORD_STRANGER}>`,
      detail,
      paths: [join(world.home, 'work', 'scratch', 'notes.txt')],
    });
    world.driver.script(oneApproval(request));
    const bridge = world.runtime.open(IDENTITY);
    const task = world.dm('scratch: please add a line to the notes of this project');
    await bridge.handle(task);
    await delivered(world);

    const [approval] = world.store.listApprovals();
    assert.ok(approval?.message !== undefined, 'the approval has no card');
    const asked = world.chat.content(approval.message);
    assert.ok(asked.kind === 'card');
    assert.equal(
      asked.card.lines[0],
      `<@${TOY_OWNER}>`,
      'the card mentions the owner as Discord writes a mention',
    );
    assert.ok(
      asked.card.lines.some((line) => line.includes(`\\<\\@${DISCORD_STRANGER}\\>`)),
      'the summary is written with a backslash in front of every sign',
    );
    assert.ok(!asked.card.code?.includes(FENCE), 'no fence reaches the code of the card');
    // The third choice is offered by a button that only asks: no button carries a dialog.
    assert.deepEqual(
      (asked.card.buttons ?? []).map((button) => [button.actionId, button.confirm]),
      [
        [ACTIONS.approve, undefined],
        [ACTIONS.deny, undefined],
        [QUESTION_ACTIONS.askApproveAndAuto, undefined],
      ],
    );
    assert.deepEqual(
      world.chat.uploads().map((call) => call.file),
      [{ name: 'approval-edit.txt', content: detail }],
    );
    world.chat.assertClean();
  });

  it('switches a task to automatic mode by two taps on the card of an approval: the first turns the card into the question and decides nothing, and the second approves the request and switches', async () => {
    const world = await buildForDiscord();
    const request = permissionRequest({
      summary: 'Write the notes of the project',
      detail: 'notes.txt\n+one more line',
      paths: [join(world.home, 'work', 'scratch', 'notes.txt')],
    });
    world.driver.script(oneApproval(request));
    const bridge = world.runtime.open(IDENTITY);
    const task = world.dm('scratch: please add a line to the notes of this project');
    await bridge.handle(task);
    await delivered(world);

    const [approval] = world.store.listApprovals();
    assert.ok(approval?.message !== undefined, 'the approval has no card');
    const record = world.runtime.sessions.find(threadOf(task));
    assert.ok(record !== undefined, 'the thread holds no session');
    const where = {
      agent: 'claude',
      sessionId: record.id,
      approvalId: approval.id,
      mode: 'ask',
      machine: MACHINE,
      cwd: join(world.home, 'work', 'scratch'),
      home: world.home,
      offers: approval.offers,
    } as const;
    const tap = (actionId: string, at: number): InboundAction => ({
      kind: 'action',
      teamId: TEAM,
      userId: TOY_OWNER,
      appId: APP,
      on: approval.message as { channel: string; ts: string },
      threadTs: task.ref.ts,
      actionId,
      value: approval.id,
      actionTs: `1700000100.00000${at}`,
    });

    await bridge.handle(tap(QUESTION_ACTIONS.askApproveAndAuto, 1));
    await delivered(world);
    const asking = discord.approvalCard(request, { ...where, asking: true }).card;
    assert.deepEqual(world.chat.content(approval.message), card(discord.withMention(asking, TOY_OWNER)));
    assert.equal(world.store.getApproval(approval.id)?.state, 'pending', 'the first tap decides nothing');
    assert.equal(world.runtime.sessions.find(threadOf(task))?.mode, 'ask', 'and switches nothing');

    await bridge.handle(tap(ACTIONS.approveAndAuto, 2));
    await delivered(world);
    assert.equal(world.store.getApproval(approval.id)?.state, 'approved');
    assert.equal(world.runtime.sessions.find(threadOf(task))?.mode, 'auto');
    assert.deepEqual(
      world.chat.content(approval.message),
      card(discord.approvalResolved('approved', 'Write the notes of the project')),
    );
    world.chat.assertClean();
  });

  it('counts a message that does not say when it was sent as late: no id is read as a time under Discord', async () => {
    const world = await buildForDiscord();
    const bridge = world.runtime.open(IDENTITY);
    const untimed: InboundMessage = { ...world.dm('!version'), sentAt: undefined };
    await bridge.handle(untimed);
    await delivered(world);
    assert.deepEqual(said(world, untimed), [card(discord.notices.arrivedLate())]);
    assert.deepEqual(world.warnings, ['bridge: a message came late and was not carried out']);
    world.warnings.length = 0;
    assert.equal(discordProfile.messageIdIsTime, false);
  });
});

// ----------------------------------------------------------------------------- the first link

describe('a runtime that is handed no chat profile', QUICK, () => {
  /** A machine of Discord: the owner's server, the machine channel, the owner and the application. */
  const SERVER = '100000000000000101';
  const MACHINE_CHANNEL = '100000000000000102';
  const DISCORD_USER = '100000000000000103';
  const APPLICATION = '100000000000000104';
  const DISCORD_BOT = '100000000000000105';
  const SLACK_USER = 'U0000000001';

  const discord = createRenderer(discordProfile);
  const slack = createRenderer(slackProfile);

  /** What differs between the two machines: the section of the configuration, and who and where. */
  const MACHINES = {
    discord: {
      section: {
        discord: {
          guildId: SERVER,
          channelId: MACHINE_CHANNEL,
          ownerUserId: DISCORD_USER,
          applicationId: APPLICATION,
        },
      },
      owner: DISCORD_USER,
      team: SERVER,
      place: MACHINE_CHANNEL,
      identity: { teamId: SERVER, appId: APPLICATION, botUserId: DISCORD_BOT },
      chat: (clock: ManualClock) =>
        new FakeChat(
          clock,
          DISCORD_USER,
          discordProfile,
          discordSafety,
          (channel) => channel === MACHINE_CHANNEL,
        ),
    },
    slack: {
      section: { slack: { teamId: TEAM, ownerUserId: SLACK_USER } },
      owner: SLACK_USER,
      team: TEAM,
      place: DM,
      identity: IDENTITY,
      chat: (clock: ManualClock) => new FakeChat(clock, SLACK_USER),
    },
  } as const;

  /**
   * A runtime over the configuration of a machine of one chat service, made without a chat
   * profile, and a fake chat of that chat service. The owner writes where a task starts on that
   * chat service, and the message does not say when it was sent unless the test says so.
   */
  async function buildWithout(service: keyof typeof MACHINES): Promise<World> {
    const machine = MACHINES[service];
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-profile-wiring-')));
    homes.push(home);
    mkdirSync(join(home, 'work', 'scratch'), { recursive: true });
    mkdirSync(join(home, 'tmp'));
    const config: Config = parseConfig(
      {
        machine: { name: MACHINE },
        ...machine.section,
        defaults: { agent: 'claude', project: 'scratch' },
        projects: { scratch: { path: '~/work/scratch' } },
        agents: { claude: { model: 'wiring-model', effort: 'medium', region: 'us-east-1' } },
      },
      { home },
      [service],
    );
    const clock = new ManualClock();
    const chat = machine.chat(clock);
    const store = new MemoryStore(clock);
    const driver = new FakeDriver();
    const processes = new FakeProcesses();
    const warnings: string[] = [];
    const logger: Logger = {
      info: () => {},
      warn: (message) => warnings.push(message),
      error: (message) => warnings.push(message),
    };
    const runtime = createRuntime({
      config,
      home,
      version: VERSION,
      totalMemoryBytes: 8 * 2 ** 30,
      base: { path: '/usr/bin:/bin', home, tmpdir: join(home, 'tmp') },
      // Assembled at run time: no token-shaped literal in this file.
      agentSecrets: { AWS_BEARER_TOKEN_BEDROCK: ['a', 'credential', 'of', 'a', 'test'].join('-') },
      sandbox: { ok: true },
      io: createPathIo({ home }),
      chat,
      store,
      clock,
      ids: new CounterIds(),
      logger,
      drivers: { claude: driver },
      processes,
    });
    const world: World = {
      home,
      clock,
      chat,
      store,
      driver,
      processes,
      warnings,
      runtime,
      dm(text) {
        const ref = chat.userMessage({ channel: machine.place }, text);
        return {
          kind: 'message',
          ref,
          surface: 'dm',
          teamId: machine.team,
          userId: machine.owner,
          text,
          mentions: [],
          hasFiles: false,
        };
      },
    };
    worlds.push(world);
    return world;
  }

  /** The owner's message with the time it was sent, as an adapter says it whose ids are no time. */
  function timed(world: World, text: string): InboundMessage {
    return { ...world.dm(text), sentAt: world.clock.now() };
  }

  /** The header of the task a message starts, as a renderer writes it. */
  function header(world: World, task: InboundMessage, renderer: typeof discord): Card {
    const record = world.runtime.sessions.find(threadOf(task));
    assert.ok(record !== undefined, 'the thread holds no session');
    return renderer.controlCard({
      sessionId: record.id,
      agent: 'claude',
      machine: MACHINE,
      cwd: join(world.home, 'work', 'scratch'),
      project: 'scratch',
      home: world.home,
      mode: 'ask',
      autoAvailable: true,
    });
  }

  it('writes as Discord does over a configuration that names Discord: its own word that the bridge is up, the header of a task, what an agent is told, and no id of a message read as a time', async () => {
    const world = await buildWithout('discord');
    world.driver.script(plainAnswer('Done.'));
    const bridge = world.runtime.open(MACHINES.discord.identity);
    await delivered(world);
    assert.deepEqual(
      world.chat.topLevel(MACHINE_CHANNEL).map((message) => message.content),
      [card(discord.withMention(discord.notices.started(MACHINE, VERSION), DISCORD_USER))],
      'the word that the bridge is up, in the machine channel of the configuration',
    );

    const task = timed(world, 'scratch: please look at the notes of this project');
    await bridge.handle(task);
    await delivered(world);
    assert.deepEqual(cards(world, task)[0], header(world, task, discord), 'the header of the task');
    assert.notDeepEqual(
      header(world, task, discord),
      header(world, task, slack),
      'the two chat profiles write the header of a task differently, so this test can tell them apart',
    );
    const [spec] = world.driver.opened;
    assert.ok(spec?.instructions.includes(`\n- ${discordProfile.formattingRule}\n`));
    assert.ok(!spec?.instructions.includes(slackProfile.formattingRule));
    assert.deepEqual(texts(world, task), ['Done.']);

    // The id of the fake's message reads as a time a moment ago, and Discord's chat profile says it is none.
    const untimed = world.dm('!version');
    assert.ok(
      Math.abs(world.clock.now() - Number(untimed.ref.ts) * 1000) < 1000,
      'read as a time, the id is fresh',
    );
    await bridge.handle(untimed);
    await delivered(world);
    assert.deepEqual(said(world, untimed), [card(discord.notices.arrivedLate())]);
    assert.deepEqual(world.warnings, ['bridge: a message came late and was not carried out']);
    world.warnings.length = 0;
    world.chat.assertClean();
  });

  it('writes as Slack does over a configuration that names Slack', async () => {
    const world = await buildWithout('slack');
    world.driver.script(plainAnswer('Done.'));
    const bridge = world.runtime.open(MACHINES.slack.identity);

    const task = world.dm('scratch: please look at the notes of this project');
    await bridge.handle(task);
    await delivered(world);
    assert.deepEqual(cards(world, task)[0], header(world, task, slack), 'the header of the task');
    const [spec] = world.driver.opened;
    assert.ok(spec?.instructions.includes(`\n- ${slackProfile.formattingRule}\n`));
    assert.ok(!spec?.instructions.includes(discordProfile.formattingRule));

    // A message that does not say when it was sent is read by its id, which is a time on Slack.
    const untimed = world.dm('!version');
    await bridge.handle(untimed);
    await delivered(world);
    assert.deepEqual(said(world, untimed), [
      { kind: 'markdown', text: slack.versionText({ machine: MACHINE, version: VERSION }) },
    ]);
    world.chat.assertClean();
  });
});
