/**
 * What `createRuntime` does not do on a machine of one chat service: put a promise between the
 * outbox and the chat port, or around what its stop waits for, or a field into a line of its
 * log. A runtime of several chat services holds each front to the places of its own, waits for
 * all of them together, and names the chat service in the lines of each front. A runtime of
 * one has nothing to hold apart, one thing to wait for and nothing to name: what its caller,
 * its chat port and its log see of it is what they see of an outbox and a bridge that are
 * handed the port and the logger themselves, turn for turn and field for field. And what its
 * state file holds for a place of another chat service, which a machine that changed its chat
 * service leaves behind, it asks its chat port for, as before a machine could have several:
 * the adapter refuses such a place, and the message is given up and removed.
 *
 * A turn here is one turn of the promise queue: what `await` of a settled promise takes. The
 * tests count them between two things that can be seen from outside the runtime, and compare
 * with an outbox over the port itself where there is one to compare with.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { createPathIo } from '../../src/adapters/path-io.ts';
import type { ConnectedBot } from '../../src/chat.ts';
import { CHAT_SERVICES, parseConfig } from '../../src/config.ts';
import { createOutbox, type Outbox } from '../../src/core/outbox.ts';
import { type ChatProfile, slackProfile } from '../../src/core/profile.ts';
import { discordProfile } from '../../src/core/profile-discord.ts';
import type { InboundMessage, MessageRef, Outgoing } from '../../src/core/types.ts';
import { ChatError, type ChatPort, type Logger, type PostTarget } from '../../src/ports.ts';
import { ANNOUNCED_KEY, createRuntime, type Runtime } from '../../src/runtime.ts';
import { ManualClock, settle } from '../fakes/clock.ts';
import { FakeDriver, plainAnswer } from '../fakes/fake-driver.ts';
import { FakeProcesses } from '../fakes/fake-system.ts';
import { CounterIds } from '../fakes/ids.ts';
import { MemoryStore } from '../fakes/memory-store.ts';

const QUICK = { timeout: 30_000 };
const GIB = 2 ** 30;

/** A machine of one chat service: what its configuration names, who connects, and who writes where. */
type Machine = {
  name: string;
  section: Record<string, Record<string, string>>;
  bot: ConnectedBot;
  profile: ChatProfile;
  /**
   * Conversations of that chat service, as many as it has apart from each other: the outbox
   * asks for one message of each conversation without waiting for another. The first is where
   * the owner starts a task.
   */
  places: readonly [PostTarget, ...PostTarget[]];
  owner: string;
  stranger: string;
  /** A thread of the other chat service, which is no place of this one. */
  elsewhere: PostTarget;
  /** The id of the `count`th message a person writes, and of the `count`th the bot posts. */
  written(count: number): string;
  posted(count: number): string;
};

const MACHINES: readonly Machine[] = [
  {
    name: 'Slack',
    section: { slack: { teamId: 'T0000000001', ownerUserId: 'U0000000001' } },
    bot: { teamId: 'T0000000001', appId: 'A0000000001', botUserId: 'U0000000002' },
    profile: slackProfile,
    places: [{ channel: 'D0000000001' }, { channel: 'C0000000001' }],
    owner: 'U0000000001',
    stranger: 'U0000000009',
    elsewhere: { channel: '100000000000000002', threadTs: '100000000000000101' },
    // The id of a message of Slack is the time it was written: the clock of the tests starts there.
    written: (count) => `1700000000.00010${count}`,
    posted: (count) => `1700000000.00020${count}`,
  },
  {
    name: 'Discord',
    section: {
      discord: {
        guildId: '100000000000000001',
        channelId: '100000000000000002',
        ownerUserId: '100000000000000003',
        applicationId: '100000000000000004',
      },
    },
    bot: { teamId: '100000000000000001', appId: '100000000000000004', botUserId: '100000000000000005' },
    profile: discordProfile,
    // Every place of Discord stands in the one machine channel.
    places: [{ channel: '100000000000000002' }],
    owner: '100000000000000003',
    stranger: '100000000000000009',
    elsewhere: { channel: 'D0000000001', threadTs: '1700000000.000100' },
    written: (count) => `10000000000000010${count}`,
    posted: (count) => `10000000000000020${count}`,
  },
];

const WORD: Outgoing = { kind: 'markdown', text: 'a word' };
const quiet: Logger = { info() {}, warn() {}, error() {} };

type LogLine = { level: string; message: string; fields: Record<string, unknown> | undefined };

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/**
 * Let the promise queue turn `count` times, and do `each` after every turn. One turn is what
 * `await` of a settled promise takes: the loop awaits such a promise itself, so that nothing
 * else stands between two turns.
 */
async function turns(count: number, each: () => void = () => {}): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await Promise.resolve();
    each();
  }
}

/**
 * A chat port that keeps every request open until it is answered, and writes down each request
 * as it is made.
 */
function openPort(events: string[]): { chat: ChatPort; asked: string[]; answer(): void } {
  const asked: string[] = [];
  const open: (() => void)[] = [];
  const request =
    <T>(method: string, result: (place: PostTarget | MessageRef) => T) =>
    (place: PostTarget | MessageRef): Promise<T> => {
      asked.push(method);
      events.push(`${method} ${place.channel}`);
      return new Promise<T>((resolve) => {
        open.push(() => resolve(result(place)));
      });
    };
  let posted = 0;
  return {
    chat: {
      post: request('post', (to) => {
        posted += 1;
        return { channel: to.channel, ts: `1700000000.00000${posted}` };
      }),
      update: request('update', () => undefined),
      react: request('react', () => undefined),
      upload: request('upload', () => undefined),
    },
    asked,
    answer() {
      for (const each of open.splice(0)) each();
    },
  };
}

/**
 * The runtime of a machine of one chat service over a chat port, in a home of its own.
 * @param options.wrapOutbox What wraps its outbox, where a test watches it.
 * @param options.log Where the lines of its log go, where a test reads them.
 * @param options.left What the run before left in the store; called before the runtime is made.
 */
function runtimeOf(
  machine: Machine,
  chat: ChatPort,
  options: {
    wrapOutbox?: (outbox: Outbox) => Outbox;
    log?: LogLine[];
    left?: (store: MemoryStore, clock: ManualClock) => void;
  } = {},
): { runtime: Runtime; clock: ManualClock; driver: FakeDriver; store: MemoryStore } {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-runtime-one-')));
  homes.push(home);
  mkdirSync(join(home, 'work', 'scratch'), { recursive: true });
  const config = parseConfig(
    {
      machine: { name: 'one-machine' },
      ...machine.section,
      defaults: { agent: 'claude', project: 'scratch' },
      projects: { scratch: { path: '~/work/scratch' } },
      agents: { claude: { model: 'one-model', region: 'us-east-1' } },
    },
    { home },
    CHAT_SERVICES,
  );
  const clock = new ManualClock();
  const store = new MemoryStore(clock);
  // The owner was told a moment ago that the bridge is up: this start says nothing of itself.
  store.setValue(ANNOUNCED_KEY, String(clock.now()));
  options.left?.(store, clock);
  const { log } = options;
  const line =
    (level: string) =>
    (message: string, fields?: Record<string, unknown>): void => {
      log?.push({ level, message, fields });
    };
  const driver = new FakeDriver();
  const runtime = createRuntime({
    config,
    home,
    version: '1.2.3-one',
    totalMemoryBytes: 8 * GIB,
    base: { path: '/usr/bin:/bin', home, tmpdir: join(home, 'tmp') },
    agentSecrets: {},
    sandbox: { ok: true },
    io: createPathIo({ home }),
    chat,
    store,
    clock,
    ids: new CounterIds(),
    logger: log === undefined ? quiet : { info: line('info'), warn: line('warn'), error: line('error') },
    drivers: { claude: driver },
    processes: new FakeProcesses(),
    ...(options.wrapOutbox === undefined ? {} : { wrapOutbox: options.wrapOutbox }),
  });
  return { runtime, clock, driver, store };
}

/**
 * How many requests the chat port was asked for right after an outbox was handed a message, and
 * after each of the turns that follow.
 */
async function askedTurnByTurn(outbox: Outbox, to: PostTarget, asked: readonly string[]): Promise<number[]> {
  const seen: number[] = [];
  void outbox.post(to, WORD);
  seen.push(asked.length);
  await turns(8, () => {
    seen.push(asked.length);
  });
  return seen;
}

for (const machine of MACHINES) {
  describe(`createRuntime on a machine of ${machine.name} alone`, QUICK, () => {
    it('asks the chat port for what its outbox sends on the turn an outbox that has the port itself asks for it: once it is opened, nothing stands in between', async () => {
      const [to] = machine.places;

      const direct = openPort([]);
      const clock = new ManualClock();
      const outbox = createOutbox({
        chat: direct.chat,
        store: new MemoryStore(clock),
        clock,
        ids: new CounterIds(),
        logger: quiet,
        options: machine.profile.pace,
      });
      const withThePort = await askedTurnByTurn(outbox, to, direct.asked);
      outbox.stop();

      const behind = openPort([]);
      const { runtime } = runtimeOf(machine, behind.chat);
      await runtime.recover();
      runtime.open(machine.bot);
      const throughTheRuntime = await askedTurnByTurn(runtime.outbox, to, behind.asked);

      assert.deepEqual(direct.asked, ['post'], 'the outbox over the port itself asked for the post');
      assert.deepEqual(behind.asked, ['post']);
      assert.deepEqual(throughTheRuntime, withThePort);
      behind.answer();
      await runtime.stop();
    });

    it('lets what waited for it to be opened leave on the turn it is opened, in the order it was asked for and before anything that is asked for afterwards', async () => {
      const events: string[] = [];
      const port = openPort(events);
      const { runtime } = runtimeOf(machine, port.chat);
      await runtime.recover();
      for (const to of machine.places) void runtime.outbox.post(to, WORD);
      await turns(8);
      assert.equal(events.length, 0, 'nothing leaves before the runtime is opened');

      runtime.open(machine.bot);
      // What is queued from here on comes behind what waited at the gate.
      void Promise.resolve().then(() => {
        events.push('the turn after the opening');
      });
      await turns(8);

      assert.deepEqual(events, [
        ...machine.places.map((to) => `post ${to.channel}`),
        'the turn after the opening',
      ]);
      port.answer();
      await runtime.stop();
    });

    it('is through with its stop four turns after its outbox said, twice, that nothing is left to send: the stop waits for that promise itself, with none around it', async () => {
      const port = openPort([]);
      /** The turns since the chat port answered. */
      let turn = 0;
      /** The turn on which each answer of `drained()` was there. */
      const drained: number[] = [];
      const { runtime } = runtimeOf(machine, port.chat, {
        wrapOutbox: (outbox) =>
          Object.assign(Object.create(outbox) as Outbox, {
            drained(): Promise<void> {
              const answer = outbox.drained();
              // A side branch: the runtime gets the promise of the outbox itself.
              void answer.then(() => {
                drained.push(turn);
              });
              return answer;
            },
          }),
      });
      await runtime.recover();
      runtime.open(machine.bot);
      void runtime.outbox.post(machine.places[0], WORD, { durable: true });
      await turns(8);
      assert.deepEqual(port.asked, ['post']);

      let through: number | undefined;
      const stopping = runtime.stop().then(() => {
        through = turn;
      });
      await turns(8);
      assert.equal(through, undefined, 'the stop waits for the message that is on its way');

      port.answer();
      await turns(40, () => {
        turn += 1;
      });
      await stopping;
      assert.equal(drained.length, 2, 'the outbox is asked twice whether everything left');
      const [, last] = drained;
      assert.ok(last !== undefined && through !== undefined);
      assert.equal(through - last, 4, 'the turns from that answer to the end of the stop');
    });

    it('writes the lines of its bridge and of its outbox into the log with the fields they have, and names no chat service in any', async () => {
      const [where] = machine.places;
      const log: LogLine[] = [];
      let posts = 0;
      const chat: ChatPort = {
        async post(to, message) {
          // The chat service refuses the answer of the agent, and takes everything else.
          if (message.kind === 'markdown' && message.text === 'Done.') {
            throw new ChatError('rejected', 'the chat service refuses this message');
          }
          posts += 1;
          return { channel: to.channel, ts: machine.posted(posts) };
        },
        async update() {},
        async react() {},
        async upload() {},
      };
      const { runtime, clock, driver } = runtimeOf(machine, chat, { log });
      driver.script(plainAnswer('Done.'));
      await runtime.recover();
      const bridge = runtime.open(machine.bot);
      const message = (count: number, userId: string, text: string): InboundMessage => ({
        kind: 'message',
        ref: { channel: where.channel, ts: machine.written(count) },
        surface: 'dm',
        teamId: machine.bot.teamId,
        userId,
        text,
        mentions: [],
        hasFiles: false,
        sentAt: clock.now(),
      });
      /** Let what is on its way arrive, also what waits for the pace of the outbox. */
      const arrive = async (): Promise<void> => {
        for (let index = 0; index < 4; index += 1) {
          await settle();
          await clock.advanceAndSettle(machine.profile.pace.postIntervalMs);
        }
      };

      await bridge.handle(message(1, machine.stranger, 'scratch: a stranger asks for something'));
      await bridge.handle(message(2, machine.owner, 'scratch: say that it is done'));
      await arrive();
      await bridge.handle(message(3, machine.owner, '!status'));
      await arrive();
      await runtime.stop();

      const { channel } = where;
      assert.deepEqual(log, [
        {
          level: 'info',
          message: 'bridge: an event was refused',
          fields: { kind: 'message', reason: 'not_owner', channel, ts: machine.written(1) },
        },
        {
          level: 'info',
          message: 'bridge: a task was started',
          fields: {
            channel,
            ts: machine.written(2),
            session: 's-1',
            agent: 'claude',
            project: 'scratch',
            mode: 'ask',
          },
        },
        {
          level: 'warn',
          message: 'outbox: a request was given up',
          fields: { item: 'post', code: 'rejected', failures: 1, channel, thread: machine.written(2) },
        },
        {
          level: 'info',
          message: 'bridge: a command was answered',
          fields: { channel, ts: machine.written(3), command: 'status' },
        },
      ]);
    });

    it('asks its chat port for what the state file holds for a place of another chat service, and gives the message up and removes it when the port refuses that place', async () => {
      const { elsewhere } = machine;
      const log: LogLine[] = [];
      const asked: string[] = [];
      const chat: ChatPort = {
        async post(to) {
          asked.push(`post ${to.channel} ${to.threadTs}`);
          // As the adapter of a chat service does with a place that is none of its own.
          throw new ChatError('rejected', 'the place is no conversation of this chat service');
        },
        async update() {},
        async react() {},
        async upload() {},
      };
      const { runtime, clock, store } = runtimeOf(machine, chat, {
        log,
        left: (left, at) => {
          left.putPendingPost({
            id: 'post-of-another-chat-service',
            to: elsewhere,
            item: WORD,
            createdAt: at.now(),
          });
        },
      });
      await runtime.recover();
      assert.equal(
        store.listPendingPosts().length,
        1,
        'what is to be said is kept until the runtime is opened',
      );
      runtime.open(machine.bot);
      await settle();
      await clock.advanceAndSettle(machine.profile.pace.postIntervalMs);

      assert.deepEqual(asked, [`post ${elsewhere.channel} ${elsewhere.threadTs}`], 'the port is asked once');
      assert.deepEqual(log, [
        {
          level: 'warn',
          message: 'outbox: an item was given up',
          fields: {
            item: 'post',
            code: 'rejected',
            failures: 1,
            channel: elsewhere.channel,
            thread: elsewhere.threadTs,
          },
        },
      ]);
      assert.deepEqual(store.listPendingPosts(), []);
      await runtime.stop();
    });
  });
}
