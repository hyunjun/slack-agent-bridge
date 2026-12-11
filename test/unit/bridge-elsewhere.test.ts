/**
 * The commands that are about the whole machine, on a machine of several chat services
 * (`BridgeDeps.elsewhere` of `src/core/bridge.ts`): `!status`, `!stop` outside a thread, and
 * `!stop all`. A bridge that is handed nothing of another chat service answers them for the
 * tasks of its own, which is all a machine of one chat service has: `test/unit/bridge.test.ts`
 * holds what such a bridge does. A bridge that is handed what the other chat services of its
 * machine hold (`Elsewhere` of `src/core/front.ts`) shows their tasks behind its own, counts
 * them with its own and stops them with its own. It asks for them for these three commands of
 * its owner and for nothing else: whatever else arrives, of whomever, is answered as on a
 * machine that has no other chat service.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { Bridge } from '../../src/core/bridge.ts';
import { createBridge, LATE_MS } from '../../src/core/bridge.ts';
import type { Elsewhere } from '../../src/core/front.ts';
import type { Delivery, Outbox } from '../../src/core/outbox.ts';
import { slackProfile } from '../../src/core/profile.ts';
import { discordProfile } from '../../src/core/profile-discord.ts';
import type { Renderer } from '../../src/core/renderer.ts';
import { ACTIONS, cardMessage, createRenderer, QUESTION_ACTIONS } from '../../src/core/renderer.ts';
import type { OwnerInput, Sessions } from '../../src/core/sessions.ts';
import type {
  ApprovalRecord,
  ChoiceRecord,
  InboundAction,
  InboundMessage,
  MessageRef,
  Outgoing,
  SessionPhase,
  SessionRecord,
  ThreadRef,
} from '../../src/core/types.ts';
import type { PostTarget } from '../../src/ports.ts';
import { CLOCK_EPOCH_MS, ManualClock, settle } from '../fakes/clock.ts';
import { CounterIds } from '../fakes/ids.ts';
import { MemoryStore } from '../fakes/memory-store.ts';

// ----------------------------------------------------------------------------- who and where

/** The chat service of the bridge under test: the workspace, its owner, the bot, and two conversations. */
const TEAM = 'T0000000001';
const OTHER_TEAM = 'T0000000002';
const OWNER = 'U0000000001';
const SELF = 'U0000000002';
const STRANGER = 'U0000000003';
const APP = 'A0000000001';
const OTHER_BOT_ID = 'B0000000002';
const DM = 'D0000000001';
const CHANNEL = 'C0000000001';

/** The one conversation of the other chat service of the machine, and the name that one is shown by. */
const THERE = '100000000000000202';
const SHOWN = 'Elsewhere';

const MACHINE = 'elsewhere-machine';
const HOME = '/home/you';
const VERSION = '1.2.3';
const TURNS = 2;

/** How long a task waits for its project on the machine of these tests. */
const TTL = 7_200_000;

/** No test here waits for anything but the event loop. */
const QUICK = { timeout: 20_000 };

const STOP: OwnerInput = { type: 'stop', reason: 'owner' };

const slack = createRenderer(slackProfile);
const discord = createRenderer(discordProfile);

// ----------------------------------------------------------------------------- records

function sessionIn(
  id: string,
  channel: string,
  phase: SessionPhase,
  fields: Partial<SessionRecord> = {},
): SessionRecord {
  return {
    id,
    thread: { channel, threadTs: `1700000000.${id.replace(/\D/g, '').padStart(6, '0')}` },
    agent: 'claude',
    project: 'scratch',
    cwd: `${HOME}/work/scratch`,
    mode: 'ask',
    phase,
    title: `the task of ${id}`,
    waiting: [],
    createdAt: 1000,
    activeAt: 1000,
    processGroups: [],
    inputTokens: 120,
    outputTokens: 30,
    costUsd: 0,
    ...fields,
  };
}

/** A session of the other chat service, as the bridge is told of it: with the name of that chat service. */
function elsewhereSession(id: string, phase: SessionPhase): SessionRecord & { service: string } {
  return { ...sessionIn(id, THERE, phase), service: SHOWN };
}

function approvalOf(id: string, sessionId: string, message: MessageRef): ApprovalRecord {
  return {
    id,
    sessionId,
    requestId: `request-of-${id}`,
    subjectHash: `hash-of-${id}`,
    summary: 'Write notes.txt',
    offers: ['approve', 'deny'],
    state: 'pending',
    createdAt: 1000,
    message,
  };
}

// ----------------------------------------------------------------------------- the machine

/** A session runner that holds the sessions of one chat service and writes down what it is handed. */
class OwnRunner implements Sessions {
  /** Every input that was handed to a session, oldest first, each with the id of its session. */
  readonly delivered: [sessionId: string, input: OwnerInput][] = [];
  /** Sessions that take no input: `deliver` answers false for them. */
  readonly deaf = new Set<string>();
  readonly #records: SessionRecord[];

  constructor(records: readonly SessionRecord[]) {
    this.#records = structuredClone([...records]);
  }

  begin(record: SessionRecord): void {
    this.#records.push(structuredClone(record));
  }

  deliver(sessionId: string, input: OwnerInput): boolean {
    this.delivered.push([sessionId, structuredClone(input)]);
    return this.#records.some((record) => record.id === sessionId) && !this.deaf.has(sessionId);
  }

  find(thread: ThreadRef): SessionRecord | undefined {
    return structuredClone(
      this.#records.find(
        (record) => record.thread.channel === thread.channel && record.thread.threadTs === thread.threadTs,
      ),
    );
  }

  get(sessionId: string): SessionRecord | undefined {
    return structuredClone(this.#records.find((record) => record.id === sessionId));
  }

  list(): SessionRecord[] {
    return structuredClone(this.#records);
  }

  approval(): ApprovalRecord | undefined {
    return undefined;
  }

  async recover(): Promise<void> {}

  async shutdown(): Promise<number> {
    return 0;
  }

  async settled(): Promise<void> {}
}

/** What the bridge is told of the other chat service, with every question it asks written down. */
type Told = {
  elsewhere: Elsewhere;
  /** Every call of the bridge, oldest first. */
  asked: string[];
  /** Sessions there that take no stop: `stop` answers false for them. */
  deaf: Set<string>;
  /** What every call throws, once set. */
  failure: Error | undefined;
};

function told(sessions: readonly (SessionRecord & { service: string })[], waiting = 0): Told {
  const state: Told = {
    asked: [],
    deaf: new Set<string>(),
    failure: undefined,
    elsewhere: {
      sessions() {
        state.asked.push('sessions');
        if (state.failure !== undefined) throw state.failure;
        return structuredClone([...sessions]);
      },
      waitingForProject(now) {
        state.asked.push(`waitingForProject ${now}`);
        if (state.failure !== undefined) throw state.failure;
        return waiting;
      },
      stop(sessionId) {
        state.asked.push(`stop ${sessionId}`);
        if (state.failure !== undefined) throw state.failure;
        return sessions.some((record) => record.id === sessionId) && !state.deaf.has(sessionId);
      },
    },
  };
  return state;
}

type Posted = { to: PostTarget; message: Outgoing };
type Updated = { ref: MessageRef; message: Outgoing };
type LogLine = { level: 'info' | 'warn' | 'error'; message: string; fields: Record<string, unknown> };

type World = {
  clock: ManualClock;
  store: MemoryStore;
  runner: OwnRunner;
  posted: Posted[];
  updated: Updated[];
  log: LogLine[];
  bridge: Bridge;
  /** The time of the clock, which is when every message of a test was sent unless it says otherwise. */
  now(): number;
};

type WorldOptions = {
  /** The sessions of the chat service of the bridge, in the order its runner lists them. */
  own?: readonly SessionRecord[];
  /** What the bridge is told of the other chat service. Left out: it is told nothing. */
  elsewhere?: Elsewhere;
  /** The tasks that wait for their project on the chat service of the bridge. */
  choices?: readonly ChoiceRecord[];
  renderer?: Renderer;
};

function world(options: WorldOptions = {}): World {
  const clock = new ManualClock();
  const store = new MemoryStore(clock);
  for (const record of options.choices ?? []) store.putChoice(record);
  const runner = new OwnRunner(options.own ?? []);
  const posted: Posted[] = [];
  const updated: Updated[] = [];
  const log: LogLine[] = [];
  const line =
    (level: LogLine['level']) =>
    (message: string, fields: Record<string, unknown> = {}): void => {
      log.push({ level, message, fields });
    };
  let posts = 0;
  const outbox: Outbox = {
    post(to, message) {
      posted.push({ to: structuredClone(to), message: structuredClone(message) });
      posts += 1;
      const delivery: Delivery = { ok: true, ref: { channel: to.channel, ts: `1800000000.${posts}` } };
      return Promise.resolve(delivery);
    },
    upload: async () => ({ ok: true }),
    update(ref, message) {
      updated.push({ ref: structuredClone(ref), message: structuredClone(message) });
      return Promise.resolve(true);
    },
    react: () => {},
    activity: async () => undefined,
    endActivity: async () => {},
    recover: () => {},
    idle: async () => {},
    drained: async () => {},
    stop: () => {},
  };
  const bridge = createBridge({
    owner: { teamId: TEAM, ownerUserId: OWNER, appId: APP },
    selfUserId: SELF,
    machine: MACHINE,
    home: HOME,
    version: VERSION,
    sessions: runner,
    outbox,
    store,
    clock,
    ids: new CounterIds(),
    logger: { info: line('info'), warn: line('warn'), error: line('error') },
    projects: {
      aliases: ['scratch', 'site'],
      defaultAlias: 'scratch',
      open: (alias) => ({ cwd: `${HOME}/work/${alias}` }),
    },
    agents: ['claude'],
    defaultAgent: 'claude',
    autoAvailable: true,
    approvalTtlMs: TTL,
    maxRunningTurns: TURNS,
    ...(options.renderer === undefined ? {} : { renderer: options.renderer }),
    ...(options.elsewhere === undefined ? {} : { elsewhere: options.elsewhere }),
  });
  return { clock, store, runner, posted, updated, log, bridge, now: () => clock.now() };
}

let sent = 0;

/** Who wrote a message, where that is not the owner: `userId` null for an event that names no user. */
type From = { userId?: string | null; teamId?: string; botId?: string };

/**
 * A message as the adapter hands it over: a direct message of the owner at the top of the
 * conversation, unless the test says who wrote it, where, in which thread, when, and whom it
 * mentions.
 */
function typed(
  on: World,
  text: string,
  at: { channel?: string; threadTs?: string; from?: From; sentAt?: number; mentions?: string[] } = {},
): InboundMessage {
  sent += 1;
  const channel = at.channel ?? DM;
  return {
    kind: 'message',
    ref: { channel, ts: `1750000000.${String(sent).padStart(6, '0')}` },
    ...(at.threadTs === undefined ? {} : { threadTs: at.threadTs }),
    sentAt: at.sentAt ?? on.now(),
    surface: channel === DM ? 'dm' : 'channel',
    teamId: at.from?.teamId ?? TEAM,
    ...(at.from?.userId === null ? {} : { userId: at.from?.userId ?? OWNER }),
    ...(at.from?.botId === undefined ? {} : { botId: at.from.botId }),
    text,
    mentions: at.mentions ?? [],
    hasFiles: false,
  };
}

/** A click of the owner on a button of a message in a thread of the chat service of the bridge. */
function click(actionId: string, value: string, thread: ThreadRef): InboundAction {
  sent += 1;
  return {
    kind: 'action',
    teamId: TEAM,
    userId: OWNER,
    appId: APP,
    on: { channel: thread.channel, ts: `1750000001.${String(sent).padStart(6, '0')}` },
    threadTs: thread.threadTs,
    actionId,
    value,
    actionTs: `1750000002.${String(sent).padStart(6, '0')}`,
  };
}

/** Hand the bridge an event and let what it led to come to rest. */
async function handle(on: World, inbound: InboundMessage | InboundAction): Promise<void> {
  await on.bridge.handle(inbound);
  await settle();
}

/** The thread a message at the top starts, which is where a command typed there is answered. */
function threadOf(message: InboundMessage): PostTarget {
  return { channel: message.ref.channel, threadTs: message.threadTs ?? message.ref.ts };
}

/** What `!status` has to answer for these sessions and that many waiting tasks, by a renderer. */
function statusOf(
  sessions: readonly (SessionRecord & { service?: string })[],
  waitingForProject: number,
  renderer: Renderer = slack,
): Outgoing {
  return {
    kind: 'markdown',
    text: renderer.statusText({
      machine: MACHINE,
      home: HOME,
      version: VERSION,
      maxRunningTurns: TURNS,
      sessions,
      waitingForProject,
    }),
  };
}

const stoppedAll = (stopped: number): Outgoing => cardMessage(slack.notices.stoppedAll(stopped));
const severalBusy = (tasks: number): Outgoing => cardMessage(slack.notices.severalBusy(tasks));

/**
 * A task that waits for its project in a thread of the chat service of the bridge, since the
 * moment the clock of every test starts at.
 */
function waitingTask(id: string, createdAt: number = CLOCK_EPOCH_MS): ChoiceRecord {
  return {
    id,
    thread: { channel: DM, threadTs: `1700000001.${id.replace(/\D/g, '').padStart(6, '0')}` },
    message: { id: `message-of-${id}`, text: 'please look at the notes' },
    offered: ['scratch', 'site'],
    card: { channel: DM, ts: `1700000002.${id.replace(/\D/g, '').padStart(6, '0')}` },
    createdAt,
  };
}

// ----------------------------------------------------------------------------- !status

describe('bridge, on a machine of several chat services: !status', QUICK, () => {
  const own = [
    sessionIn('s-1', DM, 'running'),
    sessionIn('s-2', DM, 'dormant'),
    sessionIn('s-3', CHANNEL, 'queued'),
    sessionIn('s-4', DM, 'failed'),
  ];
  const others = [
    elsewhereSession('s-7', 'waiting_approval'),
    elsewhereSession('s-8', 'failed'),
    elsewhereSession('s-9', 'idle'),
    elsewhereSession('s-10', 'dormant'),
  ];
  const [running, , queued] = own as [SessionRecord, SessionRecord, SessionRecord];
  const [asking, , idle] = others as [(typeof others)[number], unknown, (typeof others)[number]];

  it('lists the sessions of its own chat service that are neither dormant nor failed, in the order of the runner, and behind them those of the other chat service, each with the name of its chat service', async () => {
    const there = told(others);
    const on = world({ own, elsewhere: there.elsewhere });
    const command = typed(on, '!status');
    await handle(on, command);

    assert.deepEqual(on.posted, [
      { to: threadOf(command), message: statusOf([running, queued, asking, idle], 0) },
    ]);
    const text = on.posted[0]?.message.kind === 'markdown' ? on.posted[0].message.text : '';
    const heads = text.split('\n').filter((entry) => /^\d+\. /.test(entry));
    assert.deepEqual(heads, [
      '1. **실행 중** · Claude · `scratch` (`~/work/scratch`) · 승인 모드',
      '2. **대기 중** · Claude · `scratch` (`~/work/scratch`) · 승인 모드',
      `3. **승인 대기** · Claude · \`scratch\` (\`~/work/scratch\`) · 승인 모드 · \`${SHOWN}\``,
      `4. **유휴** · Claude · \`scratch\` (\`~/work/scratch\`) · 승인 모드 · \`${SHOWN}\``,
    ]);
    assert.ok(
      text.startsWith(`**머신 \`${MACHINE}\` 상태** · 버전 \`${VERSION}\` · 동시 실행 한도 ${TURNS} · `),
    );
    assert.ok(
      text.split('\n')[0]?.endsWith('실행 중 1 · 승인 대기 1 · 대기 중 1 · 유휴 1'),
      text.split('\n')[0],
    );
    assert.deepEqual(on.runner.delivered, [], 'a question stops nothing');
    assert.deepEqual(
      there.asked.filter((call) => call.startsWith('stop')),
      [],
    );
  });

  it('counts the tasks that wait for their project on every chat service of the machine in its one line, and asks the other chat service for the moment of its own clock', async () => {
    const there = told(others, 2);
    const on = world({ own, elsewhere: there.elsewhere, choices: [waitingTask('choice-1')] });
    on.clock.advance(5000);
    await handle(on, typed(on, '!status'));
    assert.deepEqual(on.posted[0]?.message, statusOf([running, queued, asking, idle], 3));
    assert.deepEqual(there.asked, ['sessions', `waitingForProject ${on.now()}`]);
  });

  it('says that nothing is in progress only when no chat service of the machine has a task at work', async () => {
    const none = world({ elsewhere: told([elsewhereSession('s-8', 'failed')]).elsewhere });
    await handle(none, typed(none, '!status'));
    assert.deepEqual(none.posted[0]?.message, statusOf([], 0));

    const one = world({ elsewhere: told([elsewhereSession('s-7', 'running')]).elsewhere });
    await handle(one, typed(one, '!status'));
    assert.deepEqual(one.posted[0]?.message, statusOf([elsewhereSession('s-7', 'running')], 0));
  });

  it('answers the same in the thread of a session and in the thread of a task that waits as at the top of a conversation', async () => {
    const choice = waitingTask('choice-1');
    for (const [where, thread] of [
      ['the thread of a session', running.thread],
      ['the thread of a task that waits for its project', choice.thread],
    ] as const) {
      const there = told(others, 1);
      const on = world({ own, elsewhere: there.elsewhere, choices: [choice] });
      await handle(on, typed(on, '!status', { threadTs: thread.threadTs }));
      assert.deepEqual(
        on.posted,
        [{ to: thread, message: statusOf([running, queued, asking, idle], 2) }],
        where,
      );
      assert.deepEqual(on.runner.delivered, [], where);
      assert.deepEqual(there.asked, ['sessions', `waitingForProject ${on.now()}`], where);
    }
  });

  it('writes the name of the other chat service as the renderer it was handed writes it', async () => {
    const there = told([{ ...elsewhereSession('s-7', 'running'), service: 'a `name` <@U0000000009>' }]);
    const on = world({ own: [running], elsewhere: there.elsewhere, renderer: discord });
    await handle(on, typed(on, '!status'));
    const expected = statusOf(
      [running, { ...elsewhereSession('s-7', 'running'), service: 'a `name` <@U0000000009>' }],
      0,
      discord,
    );
    assert.deepEqual(on.posted[0]?.message, expected);
    const text = expected.kind === 'markdown' ? expected.text : '';
    assert.equal(discordProfile.neutralize(text), text, 'the text is inert whatever the name holds');
  });

  it('shows the tasks of its own chat service alone, and none with the name of a chat service, when it is told of no other', async () => {
    const on = world({ own });
    await handle(on, typed(on, '!status'));
    assert.deepEqual(on.posted[0]?.message, statusOf([running, queued], 0));
    const text = on.posted[0]?.message.kind === 'markdown' ? on.posted[0].message.text : '';
    assert.ok(!text.includes(SHOWN));
  });
});

// ----------------------------------------------------------------------------- !stop

/** The sessions of one chat service for a row of a table: that many busy ones, and some that are not. */
function sessionsOf(busy: number, channel: string, from: number): SessionRecord[] {
  const phases: readonly SessionPhase[] = ['running', 'queued', 'starting', 'waiting_approval'];
  const working = Array.from({ length: busy }, (_, index) =>
    sessionIn(`s-${from + index}`, channel, phases[index % phases.length] ?? 'running'),
  );
  // What is not busy is not stopped, and not counted: a session at rest, one that failed, one that is idle.
  return [
    sessionIn(`s-${from + 90}`, channel, 'idle'),
    ...working,
    sessionIn(`s-${from + 91}`, channel, 'dormant'),
    sessionIn(`s-${from + 92}`, channel, 'failed'),
  ];
}

const serviced = (records: readonly SessionRecord[]): (SessionRecord & { service: string })[] =>
  records.map((record) => ({ ...record, service: SHOWN }));

/** The ids of the busy sessions among those of a row. */
const busyIds = (records: readonly SessionRecord[]): string[] =>
  records.filter((record) => /^s-\d?\d$/.test(record.id)).map((record) => record.id);

describe('bridge, on a machine of several chat services: !stop outside a thread', QUICK, () => {
  const rows: readonly (readonly [own: number, others: number])[] = [
    [0, 0],
    [1, 0],
    [0, 1],
    [1, 1],
    [0, 2],
    [2, 0],
    [2, 1],
    [3, 4],
  ];

  for (const [mine, theirs] of rows) {
    const total = mine + theirs;
    const outcome =
      total === 0
        ? 'says that no task runs on this machine'
        : total === 1
          ? `stops the one busy task of the machine, which runs on ${mine === 1 ? 'its own' : 'the other'} chat service`
          : `says that ${total} tasks run and stops none`;
    it(`with ${mine} busy on its own chat service and ${theirs} on the other, ${outcome}`, async () => {
      const own = sessionsOf(mine, DM, 10);
      const others = sessionsOf(theirs, THERE, 50);
      const there = told(serviced(others));
      const on = world({ own, elsewhere: there.elsewhere });
      const command = typed(on, '!stop');
      await handle(on, command);

      const stopsThere = there.asked.filter((call) => call.startsWith('stop'));
      if (total > 1) {
        assert.deepEqual(on.posted, [{ to: threadOf(command), message: severalBusy(total) }]);
        assert.deepEqual(on.runner.delivered, []);
        assert.deepEqual(stopsThere, []);
        return;
      }
      assert.deepEqual(on.posted, [{ to: threadOf(command), message: stoppedAll(total) }]);
      assert.deepEqual(
        on.runner.delivered,
        busyIds(own).map((id) => [id, STOP]),
      );
      assert.deepEqual(
        stopsThere,
        busyIds(others).map((id) => `stop ${id}`),
      );
    });
  }

  it('is the same command at the top of a channel, where the bot is called', async () => {
    const there = told(serviced(sessionsOf(1, THERE, 50)));
    const on = world({ own: sessionsOf(0, DM, 10), elsewhere: there.elsewhere });
    const command = typed(on, `<@${SELF}> !stop`, { channel: CHANNEL, mentions: [SELF] });
    await handle(on, command);
    assert.deepEqual(on.posted, [{ to: threadOf(command), message: stoppedAll(1) }]);
    assert.deepEqual(
      there.asked.filter((call) => call.startsWith('stop')),
      ['stop s-50'],
    );
  });

  it('reads a word behind it that is not `all` as the command alone', async () => {
    const there = told(serviced(sessionsOf(2, THERE, 50)));
    const on = world({ own: sessionsOf(1, DM, 10), elsewhere: there.elsewhere });
    await handle(on, typed(on, '!stop everything'));
    assert.deepEqual(on.posted[0]?.message, severalBusy(3));
    assert.deepEqual(on.runner.delivered, []);
  });
});

describe('bridge, on a machine of several chat services: !stop all', QUICK, () => {
  const rows: readonly (readonly [own: number, others: number])[] = [
    [0, 0],
    [1, 0],
    [0, 1],
    [1, 1],
    [0, 3],
    [2, 2],
  ];

  for (const [mine, theirs] of rows) {
    it(`stops the ${mine} busy tasks of its own chat service and the ${theirs} of the other, and says how many`, async () => {
      const own = sessionsOf(mine, DM, 10);
      const others = sessionsOf(theirs, THERE, 50);
      const there = told(serviced(others));
      const on = world({ own, elsewhere: there.elsewhere });
      const command = typed(on, '!stop all');
      await handle(on, command);

      assert.deepEqual(on.posted, [{ to: threadOf(command), message: stoppedAll(mine + theirs) }]);
      assert.deepEqual(
        on.runner.delivered,
        busyIds(own).map((id) => [id, STOP]),
        'each of its own is handed the stop of the owner',
      );
      assert.deepEqual(
        there.asked,
        ['sessions', ...busyIds(others).map((id) => `stop ${id}`)],
        'each of the other chat service is stopped through what the bridge was handed',
      );
    });
  }

  it('counts a task only when it took the stop, on either chat service, and says in the log which did not', async () => {
    const own = sessionsOf(2, DM, 10);
    const others = sessionsOf(2, THERE, 50);
    const there = told(serviced(others));
    there.deaf.add('s-51');
    const on = world({ own, elsewhere: there.elsewhere });
    on.runner.deaf.add('s-10');
    await handle(on, typed(on, '!stop all'));

    assert.deepEqual(on.posted[0]?.message, stoppedAll(2));
    assert.deepEqual(
      on.log.filter((entry) => entry.level !== 'info'),
      [
        {
          level: 'warn',
          message: 'bridge: a session did not take an input',
          fields: { session: 's-10', input: 'stop' },
        },
        {
          level: 'warn',
          message: 'bridge: a session did not take an input',
          fields: { session: 's-51', input: 'stop' },
        },
      ],
    );
  });

  it('stops the tasks of every chat service from the thread of a session as well, and from the thread of a task that waits, which it cancels', async () => {
    const own = sessionsOf(1, DM, 10);
    const others = sessionsOf(1, THERE, 50);
    const [, busy] = own as [SessionRecord, SessionRecord];

    const inSession = world({ own, elsewhere: told(serviced(others)).elsewhere });
    await handle(inSession, typed(inSession, '!stop all', { threadTs: busy.thread.threadTs }));
    assert.deepEqual(inSession.posted, [{ to: busy.thread, message: stoppedAll(2) }]);

    const choice = waitingTask('choice-1');
    const there = told(serviced(others));
    const waiting = world({ own, elsewhere: there.elsewhere, choices: [choice] });
    await handle(waiting, typed(waiting, '!stop all', { threadTs: choice.thread.threadTs }));
    assert.equal(waiting.store.getChoice('choice-1'), undefined, 'the choice of its thread is over');
    assert.deepEqual(waiting.updated, [
      {
        ref: choice.card as MessageRef,
        message: cardMessage(slack.projectChoiceEnded('cancelled')),
      },
    ]);
    assert.deepEqual(waiting.posted, [{ to: choice.thread, message: stoppedAll(2) }]);
    assert.deepEqual(there.asked, ['sessions', 'stop s-50']);
  });
});

describe('bridge, on a machine of several chat services: !stop in the thread of a task', QUICK, () => {
  it('stops the session of its thread and asks nothing of the other chat service', async () => {
    const own = sessionsOf(2, DM, 10);
    const [, first] = own as [SessionRecord, SessionRecord];
    const there = told(serviced(sessionsOf(2, THERE, 50)));
    const on = world({ own, elsewhere: there.elsewhere });
    await handle(on, typed(on, '!stop', { threadTs: first.thread.threadTs }));
    assert.deepEqual(on.runner.delivered, [[first.id, STOP]]);
    assert.deepEqual(on.posted, [], 'the session answers in its thread');
    assert.deepEqual(there.asked, []);
  });

  it('cancels the task that waits for its project in its thread, and stops nothing on either chat service', async () => {
    const choice = waitingTask('choice-1');
    const there = told(serviced(sessionsOf(1, THERE, 50)));
    const on = world({ own: sessionsOf(1, DM, 10), elsewhere: there.elsewhere, choices: [choice] });
    await handle(on, typed(on, '!stop', { threadTs: choice.thread.threadTs }));
    assert.equal(on.store.getChoice('choice-1'), undefined);
    assert.deepEqual(on.posted, []);
    assert.deepEqual(on.runner.delivered, []);
    assert.deepEqual(there.asked, []);
  });
});

// ----------------------------------------------------------------------------- who, when, and what else

describe('bridge, on a machine of several chat services: what crosses', QUICK, () => {
  const own = sessionsOf(1, DM, 10);
  const others = sessionsOf(2, THERE, 50);
  const COMMANDS = ['!status', '!stop', '!stop all'] as const;

  const nobodies: readonly (readonly [who: string, from: From])[] = [
    ['a stranger of the workspace', { userId: STRANGER }],
    ['the owner’s user id in another workspace', { teamId: OTHER_TEAM }],
    ['an app that posts with the owner’s user id', { botId: OTHER_BOT_ID }],
    ['an event that names no user', { userId: null }],
  ];

  for (const [who, from] of nobodies) {
    it(`asks nothing of the other chat service for a command of ${who}, and answers nothing`, async () => {
      for (const command of COMMANDS) {
        const there = told(serviced(others), 1);
        const on = world({ own, elsewhere: there.elsewhere });
        await handle(on, typed(on, command, { from }));
        assert.deepEqual(there.asked, [], command);
        assert.deepEqual(on.posted, [], command);
        assert.deepEqual(on.runner.delivered, [], command);
      }
    });
  }

  it('asks nothing of the other chat service for a command that came late: it is not carried out', async () => {
    for (const command of COMMANDS) {
      const there = told(serviced(others), 1);
      const on = world({ own, elsewhere: there.elsewhere });
      const event = typed(on, command, { sentAt: on.now() - LATE_MS - 1 });
      await handle(on, event);
      assert.deepEqual(there.asked, [], command);
      assert.deepEqual(on.posted, [
        { to: threadOf(event), message: cardMessage(slack.notices.arrivedLate()) },
      ]);
      assert.deepEqual(on.runner.delivered, [], command);
    }
  });

  it('stops the tasks of the machine once for a command that is delivered twice', async () => {
    const there = told(serviced(others));
    const on = world({ own, elsewhere: there.elsewhere });
    const command = typed(on, '!stop all');
    await handle(on, command);
    await handle(on, command);
    assert.deepEqual(on.posted, [{ to: threadOf(command), message: stoppedAll(3) }]);
    assert.deepEqual(there.asked, ['sessions', 'stop s-50', 'stop s-51']);
    assert.deepEqual(on.runner.delivered, [['s-10', STOP]]);
  });

  it('asks nothing of the other chat service for any other message of the owner: a task, a reply, every other command, an edit and a deletion', async () => {
    const [, busy] = own as [SessionRecord, SessionRecord];
    const inThread = { threadTs: busy.thread.threadTs };
    const there = told(serviced(others), 1);
    const on = world({ own, elsewhere: there.elsewhere });
    const task = typed(on, 'scratch: please look at the notes of this project');
    const events: InboundMessage[] = [
      task,
      typed(on, 'please look at the notes, in whatever project'),
      typed(on, 'and the receipts of this month as well', inThread),
      typed(on, '!help'),
      typed(on, '!projects'),
      typed(on, '!version'),
      typed(on, '!mode'),
      typed(on, '!mode auto', inThread),
      typed(on, '!new', inThread),
      typed(on, '!sessions'),
      typed(on, '!bind scratch'),
      typed(on, '!nonsense'),
      { ...task, subtype: 'message_changed', text: 'site: something else' },
      { ...task, subtype: 'message_deleted', text: '' },
    ];
    for (const event of events) await handle(on, event);
    assert.deepEqual(there.asked, []);
    assert.ok(on.posted.length >= 6, 'the events were answered');
  });

  it('answers a click that carries the id of a session or of an approval of the other chat service as a click that carries an id nobody has, and asks nothing of that chat service', async () => {
    const thread: ThreadRef = { channel: DM, threadTs: '1700000009.000900' };
    const sessionButtons = [
      ACTIONS.stop,
      ACTIONS.setAuto,
      ACTIONS.setAsk,
      ACTIONS.resume,
      ACTIONS.startFresh,
      QUESTION_ACTIONS.askAuto,
      QUESTION_ACTIONS.cancelAuto,
    ];
    const approvalButtons = [
      ACTIONS.approve,
      ACTIONS.deny,
      ACTIONS.approveAndAuto,
      QUESTION_ACTIONS.askApproveAndAuto,
      QUESTION_ACTIONS.cancelApproveAndAuto,
    ];
    const choiceButtons = [`${ACTIONS.chooseProject}.0`, ACTIONS.cancelChoice];
    // An approval of a session of the other chat service, which the runner of this one does not hold.
    const foreign = approvalOf('ap-50', 's-50', { channel: THERE, ts: '100000000000000301' });

    for (const renderer of [slack, discord]) {
      for (const [value, buttons] of [
        ['s-50', sessionButtons],
        [foreign.id, approvalButtons],
        ['choice-50', choiceButtons],
      ] as const) {
        for (const actionId of buttons) {
          const answers = async (id: string): Promise<[World, Told]> => {
            const there = told(serviced(others), 1);
            const on = world({ own, elsewhere: there.elsewhere, renderer });
            await handle(on, click(actionId, id, thread));
            return [on, there];
          };
          const [about, there] = await answers(value);
          const [nobody] = await answers('an-id-nobody-has');
          const where = `${actionId} under ${renderer.profile.confirmation}`;
          const said = (on: World): unknown => [
            on.posted.map((each) => each.message),
            on.updated.map((each) => each.message),
          ];
          assert.deepEqual(said(about), said(nobody), where);
          assert.deepEqual(there.asked, [], where);
          assert.deepEqual(about.runner.delivered, [], where);
        }
      }
    }
  });

  it('answers nothing, and stops nothing, when what it is told of the other chat service cannot be read: the log says so', async () => {
    for (const command of COMMANDS) {
      const there = told(serviced(others));
      there.failure = new Error('what the other chat service holds cannot be read');
      const on = world({ own, elsewhere: there.elsewhere });
      await handle(on, typed(on, command));
      assert.deepEqual(on.posted, [], command);
      assert.deepEqual(on.runner.delivered, [], command);
      assert.deepEqual(
        on.log.filter((entry) => entry.level === 'error'),
        [{ level: 'error', message: 'bridge: an event could not be handled', fields: { error: 'Error' } }],
        command,
      );
    }
  });
});
