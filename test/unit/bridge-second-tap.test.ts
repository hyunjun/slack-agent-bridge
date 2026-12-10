/**
 * The taps of a question, as the bridge takes them (`bridge.ts`, "A switch that takes two taps").
 *
 * Under a chat profile that confirms the switch to automatic mode by a second tap, the control
 * card and the card of an approval carry the buttons of a question: one that asks, and on the
 * card that asks one that cancels, beside the click itself. The promises behind this file:
 *
 * - A tap on one of the two switches nothing and decides nothing. It goes to the session as
 *   `question`, and the bridge itself posts and replaces nothing for it.
 * - It is held to the rules of the click it stands in front of. Whoever may not make that click
 *   may not tap, and a tap that comes late is answered as that click is answered: in every
 *   situation the tap, the cancel and the click leave the same behind, but for what the session
 *   is handed.
 * - The click itself is what it was: `set_mode` to `auto`, and `approval_click` with
 *   `approve_auto`.
 * - Under a chat profile that confirms by a dialog, and under one that does not say, no card
 *   carries a button of a question: a click that names one is a click on a button the bridge
 *   does not know, and is dropped as one.
 *
 * The world, the events and the records are those of `bridge.test.ts`, as far as these tests
 * need them. The ids are written as a chat service writes them whose cards ask by a second tap.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { Bridge, BridgeDeps, Projects } from '../../src/core/bridge.ts';
import { createBridge } from '../../src/core/bridge.ts';
import type { Delivery, Outbox, PostOptions, UpdateOptions } from '../../src/core/outbox.ts';
import { type ChatProfile, slackProfile } from '../../src/core/profile.ts';
import { discordProfile } from '../../src/core/profile-discord.ts';
import { ACTIONS, createRenderer, QUESTION_ACTIONS, type Renderer } from '../../src/core/renderer.ts';
import type { OwnerInput, Sessions } from '../../src/core/sessions.ts';
import type {
  ApprovalRecord,
  ApprovalState,
  Inbound,
  InboundAction,
  MessageRef,
  Outgoing,
  OwnerMessage,
  SessionRecord,
  ThreadRef,
} from '../../src/core/types.ts';
import type { Logger, PostTarget } from '../../src/ports.ts';
import { CLOCK_EPOCH_MS, ManualClock, settle } from '../fakes/clock.ts';
import { CounterIds } from '../fakes/ids.ts';
import type { StoreChange } from '../fakes/memory-store.ts';
import { MemoryStore } from '../fakes/memory-store.ts';
import { toyProfile } from '../fakes/toy-profile.ts';

// ----------------------------------------------------------------------------- who and where

const SERVER = '100000000000000100';
const OTHER_SERVER = '100000000000000900';
const OWNER = '100000000000000001';
const STRANGER = '100000000000000008';
/** The user of this machine's bot. */
const SELF = '100000000000000002';
const APP = '100000000000000005';
const OTHER_APP = '100000000000000099';
/** The channel of the machine, and another one. */
const CHANNEL = '100000000000000200';
const OTHER_CHANNEL = '100000000000000201';
const MACHINE = 'testbox';
const NOW = CLOCK_EPOCH_MS;

/** No test here waits for anything but the event loop, so one that takes this long hangs. */
const QUICK = { timeout: 20_000 };

/** The first message of the thread that holds the session, and of a thread that holds none. */
const ROOT = '100000000000000301';
const EMPTY_ROOT = '100000000000000302';
/** The first message of the thread of a session whose project the machine no longer has. */
const STRANDED_ROOT = '100000000000000303';
/** The card that was tapped: a message of the bridge in the thread of the session. */
const CARD: MessageRef = { channel: CHANNEL, ts: `${ROOT}:100000000000000401` };
/** A message in a thread that holds no session, and one at the top of another channel. */
const ELSEWHERE: MessageRef = { channel: CHANNEL, ts: `${EMPTY_ROOT}:100000000000000402` };
const FAR: MessageRef = { channel: OTHER_CHANNEL, ts: '100000000000000403' };

const THREAD: ThreadRef = { channel: CHANNEL, threadTs: ROOT };
const STRANDED_THREAD: ThreadRef = { channel: CHANNEL, threadTs: STRANDED_ROOT };

const SESSION = 's-task';
const STRANDED = 's-stranded';
const APPROVAL = 'apr-open';

/** The projects of the test machine: the session that is stranded names one that is not among them. */
const ALIASES: readonly string[] = ['scratch'];

// ----------------------------------------------------------------------------- what the bridge did

/** One thing the bridge handed to the session runner or to the outbox, in the order it happened. */
type Entry =
  /** A call the bridge has no business making. */
  | { op: 'other'; what: string }
  | { op: 'begin'; record: SessionRecord; message: OwnerMessage }
  | { op: 'deliver'; sessionId: string; input: OwnerInput; taken: boolean }
  | { op: 'post'; to: PostTarget; message: Outgoing; options: PostOptions | undefined }
  | {
      op: 'update';
      ref: MessageRef;
      message: Outgoing;
      thread: PostTarget | undefined;
      options: UpdateOptions | undefined;
    }
  | { op: 'react'; ref: MessageRef; emoji: string };

function sameThread(a: ThreadRef, b: ThreadRef): boolean {
  return a.channel === b.channel && a.threadTs === b.threadTs;
}

/**
 * A session runner that records what it is handed and does the least a runner does: it knows the
 * sessions and the approvals a test gave it, and takes inputs for the sessions it knows.
 */
class RecordingSessions implements Sessions {
  /** Sessions whose runner takes no input: `deliver` answers false for them. */
  readonly deaf = new Set<string>();

  readonly #journal: Entry[];
  readonly #records = new Map<string, SessionRecord>();
  readonly #approvals = new Map<string, ApprovalRecord>();

  constructor(journal: Entry[], records: readonly SessionRecord[], approvals: readonly ApprovalRecord[]) {
    this.#journal = journal;
    for (const record of records) this.#records.set(record.id, structuredClone(record));
    for (const record of approvals) this.#approvals.set(record.id, structuredClone(record));
  }

  begin(record: SessionRecord, message: OwnerMessage): void {
    this.#journal.push({ op: 'begin', record: structuredClone(record), message: structuredClone(message) });
  }

  deliver(sessionId: string, input: OwnerInput): boolean {
    const taken = this.#records.has(sessionId) && !this.deaf.has(sessionId);
    this.#journal.push({ op: 'deliver', sessionId, input: structuredClone(input), taken });
    return taken;
  }

  find(thread: ThreadRef): SessionRecord | undefined {
    return structuredClone([...this.#records.values()].find((record) => sameThread(record.thread, thread)));
  }

  get(sessionId: string): SessionRecord | undefined {
    return structuredClone(this.#records.get(sessionId));
  }

  list(): SessionRecord[] {
    return structuredClone([...this.#records.values()]);
  }

  approval(approvalId: string): ApprovalRecord | undefined {
    return structuredClone(this.#approvals.get(approvalId));
  }

  recover(): Promise<void> {
    this.#journal.push({ op: 'other', what: 'sessions.recover' });
    return Promise.resolve();
  }

  shutdown(): Promise<number> {
    this.#journal.push({ op: 'other', what: 'sessions.shutdown' });
    return Promise.resolve(0);
  }

  settled(): Promise<void> {
    this.#journal.push({ op: 'other', what: 'sessions.settled' });
    return Promise.resolve();
  }
}

/** An outbox that records what it is handed and sends nothing. */
class RecordingOutbox implements Outbox {
  readonly #journal: Entry[];

  constructor(journal: Entry[]) {
    this.#journal = journal;
  }

  post(to: PostTarget, message: Outgoing, options?: PostOptions): Promise<Delivery> {
    this.#journal.push({ op: 'post', to: structuredClone(to), message: structuredClone(message), options });
    return Promise.resolve({ ok: true, ref: { channel: to.channel, ts: '100000000000000777' } });
  }

  update(ref: MessageRef, message: Outgoing, thread?: PostTarget, options?: UpdateOptions): Promise<boolean> {
    this.#journal.push({
      op: 'update',
      ref: structuredClone(ref),
      message: structuredClone(message),
      thread,
      options,
    });
    return Promise.resolve(true);
  }

  react(ref: MessageRef, emoji: string): void {
    this.#journal.push({ op: 'react', ref: structuredClone(ref), emoji });
  }

  upload(): Promise<Delivery> {
    this.#journal.push({ op: 'other', what: 'outbox.upload' });
    return Promise.resolve({ ok: true });
  }

  activity(): Promise<MessageRef | undefined> {
    this.#journal.push({ op: 'other', what: 'outbox.activity' });
    return Promise.resolve(undefined);
  }

  endActivity(): Promise<void> {
    this.#journal.push({ op: 'other', what: 'outbox.endActivity' });
    return Promise.resolve();
  }

  recover(): void {
    this.#journal.push({ op: 'other', what: 'outbox.recover' });
  }

  idle(): Promise<void> {
    this.#journal.push({ op: 'other', what: 'outbox.idle' });
    return Promise.resolve();
  }

  drained(): Promise<void> {
    this.#journal.push({ op: 'other', what: 'outbox.drained' });
    return Promise.resolve();
  }

  stop(): void {
    this.#journal.push({ op: 'other', what: 'outbox.stop' });
  }
}

type LogLine = {
  level: 'info' | 'warn' | 'error';
  message: string;
  fields: Record<string, unknown> | undefined;
};

class RecordingLogger implements Logger {
  readonly lines: LogLine[] = [];

  info(message: string, fields?: Record<string, unknown>): void {
    this.lines.push({ level: 'info', message, fields });
  }

  warn(message: string, fields?: Record<string, unknown>): void {
    this.lines.push({ level: 'warn', message, fields });
  }

  error(message: string, fields?: Record<string, unknown>): void {
    this.lines.push({ level: 'error', message, fields });
  }
}

const PROJECTS: Projects = {
  aliases: ALIASES,
  defaultAlias: 'scratch',
  open(alias: string): { cwd: string } {
    if (alias !== 'scratch') throw new Error('no such project');
    return { cwd: '/w/scratch' };
  },
};

// ----------------------------------------------------------------------------- records

function session(id: string, thread: ThreadRef, over: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id,
    thread,
    agent: 'claude',
    project: 'scratch',
    cwd: '/w/scratch',
    mode: 'ask',
    phase: 'idle',
    title: 'an earlier task',
    waiting: [],
    createdAt: NOW - 60_000,
    activeAt: NOW - 60_000,
    processGroups: [],
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    ...over,
  };
}

function approval(over: Partial<ApprovalRecord> = {}): ApprovalRecord {
  return {
    id: APPROVAL,
    sessionId: SESSION,
    requestId: 'req-1',
    subjectHash: 'digest-1',
    summary: 'Write the notes of the project',
    offers: ['approve', 'deny', 'approve_auto'],
    message: CARD,
    state: 'pending',
    createdAt: NOW - 5_000,
    ...over,
  };
}

/** The sessions of every world: one whose turn waits for the owner, and one whose project is gone. */
const SESSIONS: readonly SessionRecord[] = [
  session(SESSION, THREAD, { phase: 'waiting_approval' }),
  session(STRANDED, STRANDED_THREAD, { phase: 'dormant', project: 'gone-by-now' }),
];

// ----------------------------------------------------------------------------- the world

/** The builders of the two chat profiles that confirm by a second tap, and of one that confirms by a dialog. */
const toy = createRenderer(toyProfile);
const discord = createRenderer(discordProfile);
const slack = createRenderer(slackProfile);

type Seed = {
  /** The renderer the bridge is handed; the toy's unless a test names another, and none where it says `null`. */
  renderer?: Renderer | null;
  approvals?: readonly ApprovalRecord[];
  /** Sessions whose runner takes no input. */
  deaf?: readonly string[];
};

type World = {
  bridge: Bridge;
  memory: MemoryStore;
  logger: RecordingLogger;
  /** Everything the bridge handed to the session runner and to the outbox since it was created. */
  journal: Entry[];
};

function world(seed: Seed = {}): World {
  const journal: Entry[] = [];
  const clock = new ManualClock();
  const memory = new MemoryStore(clock);
  const logger = new RecordingLogger();
  const sessions = new RecordingSessions(journal, SESSIONS, seed.approvals ?? [approval()]);
  for (const id of seed.deaf ?? []) sessions.deaf.add(id);
  const renderer = seed.renderer === undefined ? toy : seed.renderer;
  const deps: BridgeDeps = {
    owner: { teamId: SERVER, ownerUserId: OWNER, appId: APP },
    selfUserId: SELF,
    machine: MACHINE,
    sessions,
    outbox: new RecordingOutbox(journal),
    store: memory,
    clock,
    ids: new CounterIds(),
    logger,
    projects: PROJECTS,
    agents: ['claude'],
    defaultAgent: 'claude',
    autoAvailable: true,
    approvalTtlMs: 7_200_000,
    ...(renderer === null ? {} : { renderer }),
    messageIdIsTime: false,
    deletionNamesAuthor: false,
    editNotifies: false,
  };
  return { bridge: createBridge(deps), memory, logger, journal };
}

/** Hand events to the bridge one after the other. None of them may end in an error line. */
async function handled(on: World, ...events: Inbound[]): Promise<Entry[]> {
  for (const event of events) await on.bridge.handle(event);
  await settle();
  assert.deepEqual(
    on.logger.lines.filter((line) => line.level === 'error'),
    [],
    'no event ends in an error',
  );
  return [...on.journal];
}

/** Every change the store wrote since its bridge was created, in the order they were written. */
function stored(on: World): StoreChange[] {
  return on.memory.writes.flatMap((write) => [...write.changes]);
}

let stamps = 0;

/** A click of the owner on the card in the thread of the session, stamped by the chat service with a time of its own. */
function click(over: Partial<InboundAction> = {}): InboundAction {
  stamps += 1;
  return {
    kind: 'action',
    teamId: SERVER,
    userId: OWNER,
    appId: APP,
    on: CARD,
    threadTs: ROOT,
    actionId: ACTIONS.setAuto,
    value: SESSION,
    actionTs: `10000000000000${String(5000 + stamps)}`,
    ...over,
  };
}

/** Build values the types forbid, the way a careless adapter could. */
function untyped<T>(value: unknown): T {
  return value as T;
}

/** What the bridge handed to sessions: the session, and the input. */
function delivered(acts: readonly Entry[]): (readonly [string, OwnerInput])[] {
  return acts.flatMap((entry) => (entry.op === 'deliver' ? [[entry.sessionId, entry.input] as const] : []));
}

/** What the bridge itself put into chat: every post, replacement and reaction. */
function said(acts: readonly Entry[]): Entry[] {
  return acts.filter((entry) => entry.op === 'post' || entry.op === 'update' || entry.op === 'react');
}

/**
 * What an event left behind, without what tells a tap from the click it stands in front of:
 * which sessions were handed something and whether they took it, what the bridge put into chat,
 * how many claims it wrote, and its log lines without the id of the button, the word about the
 * choice or the question, and the kind of what a session was handed.
 */
function left(on: World, acts: readonly Entry[]): unknown {
  const told = (fields: Record<string, unknown> | undefined): Record<string, unknown> => {
    const { action: _action, choice: _choice, asking: _asking, input: _input, ...rest } = fields ?? {};
    return rest;
  };
  return {
    handed: acts.flatMap((entry) => (entry.op === 'deliver' ? [[entry.sessionId, entry.taken]] : [])),
    said: said(acts),
    other: acts.filter((entry) => entry.op === 'other' || entry.op === 'begin'),
    claims: stored(on).filter((change) => change.op === 'claim').length,
    writes: stored(on).filter((change) => change.op !== 'claim'),
    log: on.logger.lines.map((line) => [
      line.level,
      // The one line that names a tap apart from a click, where the session took it.
      line.message.replace('a tap on the question of an approval', 'a click on an approval'),
      told(line.fields),
    ]),
  };
}

// ----------------------------------------------------------------------------- the control card

/** The situations a click on a session button can come in, each as what the event and the world hold. */
const SESSION_SITUATIONS: readonly (readonly [
  name: string,
  event: Partial<InboundAction>,
  seed: Seed,
  handed: 'the session' | 'project_gone' | 'refused by the runner' | 'nothing',
])[] = [
  ['the owner, on a card in the thread of the task', {}, {}, 'the session'],
  [
    'the owner, on the first message of the thread',
    { on: { channel: CHANNEL, ts: ROOT }, threadTs: undefined },
    {},
    'the session',
  ],
  ['somebody else of the server', { userId: STRANGER }, {}, 'nothing'],
  ['the owner in another server', { teamId: OTHER_SERVER }, {}, 'nothing'],
  ['a click that names nobody', { userId: undefined }, {}, 'nothing'],
  ['a card of another application', { appId: OTHER_APP }, {}, 'nothing'],
  ['a card in another thread of the channel', { on: ELSEWHERE, threadTs: EMPTY_ROOT }, {}, 'nothing'],
  ['a message at the top of another channel', { on: FAR, threadTs: undefined }, {}, 'nothing'],
  ['a session nobody knows any more', { value: 's-gone' }, {}, 'nothing'],
  ['a button that carries no id', { value: '' }, {}, 'nothing'],
  [
    'a session whose project is gone',
    {
      value: STRANDED,
      on: { channel: CHANNEL, ts: `${STRANDED_ROOT}:100000000000000404` },
      threadTs: STRANDED_ROOT,
    },
    {},
    'project_gone',
  ],
  ['a session whose runner takes nothing', {}, { deaf: [SESSION] }, 'refused by the runner'],
];

describe('bridge: a tap on the question of a control card', QUICK, () => {
  for (const [how, renderer] of [
    ['the toy chat profile', toy],
    ["Discord's chat profile", discord],
  ] as const) {
    it(`under ${how}, goes to the session of its thread as a question, asked or cancelled, and the bridge puts nothing into chat itself`, async () => {
      for (const [actionId, asking] of [
        [QUESTION_ACTIONS.askAuto, true],
        [QUESTION_ACTIONS.cancelAuto, false],
      ] as const) {
        const on = world({ renderer });
        const tap = click({ actionId });
        const acts = await handled(on, tap);
        assert.deepEqual(acts, [
          {
            op: 'deliver',
            sessionId: SESSION,
            input: { type: 'question', card: 'control', asking, on: CARD },
            taken: true,
          },
        ]);
        assert.deepEqual(stored(on), [
          { op: 'claim', key: `action:${CHANNEL}:${CARD.ts}:${actionId}:${tap.actionTs}`, at: NOW },
        ]);
        assert.deepEqual(on.logger.lines, [
          {
            level: 'info',
            message: 'bridge: a click was handed to its session',
            fields: { channel: CHANNEL, ts: CARD.ts, action: actionId, session: SESSION },
          },
        ]);
      }
    });
  }

  for (const [name, event, seed, handed] of SESSION_SITUATIONS) {
    it(`is held to the rules of the switch it stands in front of: ${name}`, async () => {
      const clicked = world(seed);
      const clickActs = await handled(clicked, click({ ...event, actionId: ACTIONS.setAuto }));
      const expected = left(clicked, clickActs);
      // What the click itself hands over, where anything is handed over at all.
      const input: Record<typeof handed, OwnerInput[]> = {
        'the session': [{ type: 'set_mode', mode: 'auto', announce: false }],
        project_gone: [{ type: 'project_gone' }],
        'refused by the runner': [{ type: 'set_mode', mode: 'auto', announce: false }],
        nothing: [],
      };
      assert.deepEqual(
        delivered(clickActs).map(([, handedIn]) => handedIn),
        input[handed],
        'the click',
      );

      for (const [actionId, asking] of [
        [QUESTION_ACTIONS.askAuto, true],
        [QUESTION_ACTIONS.cancelAuto, false],
      ] as const) {
        const on = world(seed);
        const acts = await handled(on, click({ ...event, actionId }));
        assert.deepEqual(
          left(on, acts),
          expected,
          `${actionId}: what it leaves behind is what the click leaves`,
        );
        // What a tap hands over in the place of the switch: the question, and nothing of a mode.
        const question: OwnerInput = {
          type: 'question',
          card: 'control',
          asking,
          on: { channel: event.on?.channel ?? CARD.channel, ts: event.on?.ts ?? CARD.ts },
        };
        assert.deepEqual(
          delivered(acts).map(([, handedIn]) => handedIn),
          handed === 'the session' || handed === 'refused by the runner' ? [question] : input[handed],
          actionId,
        );
        assert.ok(
          delivered(acts).every(([, handedIn]) => handedIn.type !== 'set_mode'),
          `${actionId}: a tap of a question never switches`,
        );
      }
    });
  }

  it('changes nothing for a tap of somebody else, not even the card: nothing is claimed, handed on or replaced', async () => {
    for (const actionId of [QUESTION_ACTIONS.askAuto, QUESTION_ACTIONS.cancelAuto]) {
      for (const who of [{ userId: STRANGER }, { teamId: OTHER_SERVER }, { appId: OTHER_APP }]) {
        const on = world();
        assert.deepEqual(await handled(on, click({ ...who, actionId })), []);
        assert.deepEqual(stored(on), []);
        assert.deepEqual(
          on.logger.lines.map((line) => [line.level, line.message]),
          [['warn', 'bridge: an event was refused']],
        );
      }
    }
  });

  it('asks as often as the button that asks is tapped, and never switches: a second tap that falls on the same button, before the card is drawn again, is a second question', async () => {
    const on = world();
    const acts = await handled(
      on,
      click({ actionId: QUESTION_ACTIONS.askAuto }),
      click({ actionId: QUESTION_ACTIONS.askAuto }),
    );
    const question: OwnerInput = { type: 'question', card: 'control', asking: true, on: CARD };
    assert.deepEqual(delivered(acts), [
      [SESSION, question],
      [SESSION, question],
    ]);
    assert.equal(stored(on).filter((change) => change.op === 'claim').length, 2);
  });

  it('acts once for a tap that the chat service delivers twice', async () => {
    const on = world();
    const tap = click({ actionId: QUESTION_ACTIONS.askAuto });
    const acts = await handled(on, tap, structuredClone(tap));
    assert.equal(delivered(acts).length, 1);
    assert.deepEqual(
      on.logger.lines.map((line) => line.message),
      ['bridge: a click was handed to its session', 'bridge: a click was delivered again'],
    );
  });

  it('leaves the click that confirms what it is: the switch to automatic mode, handed to the session as under any chat profile', async () => {
    const expected: OwnerInput = { type: 'set_mode', mode: 'auto', announce: false };
    for (const renderer of [toy, discord, slack, null]) {
      const on = world({ renderer });
      const acts = await handled(on, click({ actionId: ACTIONS.setAuto }));
      assert.deepEqual(delivered(acts), [[SESSION, expected]]);
      assert.deepEqual(said(acts), []);
    }
  });
});

// ----------------------------------------------------------------------------- the card of an approval

/** A record of the approval in each state it can be decided as, with the rule where the policy decided. */
function decided(state: Exclude<ApprovalState, 'pending'>, rule?: string): ApprovalRecord {
  return approval({ state, resolvedAt: NOW - 1_000, ...(rule === undefined ? {} : { rule }) });
}

/** The situations a click on an approval can come in, each as what the event and the world hold. */
const APPROVAL_SITUATIONS: readonly (readonly [
  name: string,
  event: Partial<InboundAction>,
  seed: Seed,
  handed: boolean,
])[] = [
  ['the owner, on the card of an open approval in the thread of its task', {}, {}, true],
  ['somebody else of the server', { userId: STRANGER }, {}, false],
  ['the owner in another server', { teamId: OTHER_SERVER }, {}, false],
  ['a card of another application', { appId: OTHER_APP }, {}, false],
  ['an approval nobody knows', { value: 'apr-gone' }, {}, false],
  ['a button that carries no id', { value: '' }, {}, false],
  ['a card in another thread of the channel', { on: ELSEWHERE, threadTs: EMPTY_ROOT }, {}, false],
  ['a message at the top of another channel', { on: FAR, threadTs: undefined }, {}, false],
  [
    'an approval that offers to approve and to deny and nothing else',
    {},
    { approvals: [approval({ offers: ['approve', 'deny'] })] },
    false,
  ],
  ['an approval of a session nobody knows', {}, { approvals: [approval({ sessionId: 's-gone' })] }, false],
  ['an approval that was approved', {}, { approvals: [decided('approved')] }, false],
  [
    'an approval that the switch to automatic mode allowed',
    {},
    { approvals: [decided('allowed', 'edit-auto')] },
    false,
  ],
  ['an approval that was denied', {}, { approvals: [decided('denied')] }, false],
  ['an approval that the policy denied', {}, { approvals: [decided('denied', 'protected-path')] }, false],
  ['an approval that a reply took the place of', {}, { approvals: [decided('superseded')] }, false],
  ['an approval whose time ran out', {}, { approvals: [decided('expired')] }, false],
  ['an approval that was cancelled', {}, { approvals: [decided('cancelled')] }, false],
  ['a session whose runner takes nothing', {}, { deaf: [SESSION] }, true],
];

describe('bridge: a tap on the question of an approval card', QUICK, () => {
  const approve = (over: Partial<InboundAction> = {}): InboundAction =>
    click({ actionId: ACTIONS.approveAndAuto, value: APPROVAL, ...over });

  for (const [how, renderer] of [
    ['the toy chat profile', toy],
    ["Discord's chat profile", discord],
  ] as const) {
    it(`under ${how}, goes to the session of its approval as a question, asked or cancelled, and the bridge puts nothing into chat itself`, async () => {
      for (const [actionId, asking] of [
        [QUESTION_ACTIONS.askApproveAndAuto, true],
        [QUESTION_ACTIONS.cancelApproveAndAuto, false],
      ] as const) {
        const on = world({ renderer });
        const tap = approve({ actionId });
        const acts = await handled(on, tap);
        assert.deepEqual(acts, [
          {
            op: 'deliver',
            sessionId: SESSION,
            input: { type: 'question', card: { approval: APPROVAL }, asking, on: CARD },
            taken: true,
          },
        ]);
        assert.deepEqual(stored(on), [
          { op: 'claim', key: `action:${CHANNEL}:${CARD.ts}:${actionId}:${tap.actionTs}`, at: NOW },
        ]);
        assert.deepEqual(on.logger.lines, [
          {
            level: 'info',
            message: 'bridge: a tap on the question of an approval was handed to its session',
            fields: {
              channel: CHANNEL,
              ts: CARD.ts,
              action: actionId,
              approval: APPROVAL,
              session: SESSION,
              asking,
            },
          },
        ]);
      }
    });
  }

  for (const [name, event, seed, handed] of APPROVAL_SITUATIONS) {
    it(`is held to the rules of the choice it stands in front of: ${name}`, async () => {
      const clicked = world(seed);
      const clickActs = await handled(clicked, approve(event));
      const expected = left(clicked, clickActs);
      const on = { channel: event.on?.channel ?? CARD.channel, ts: event.on?.ts ?? CARD.ts };
      assert.deepEqual(
        delivered(clickActs).map(([, handedIn]) => handedIn),
        handed ? [{ type: 'approval_click', approvalId: APPROVAL, choice: 'approve_auto', on }] : [],
        'the click',
      );

      for (const [actionId, asking] of [
        [QUESTION_ACTIONS.askApproveAndAuto, true],
        [QUESTION_ACTIONS.cancelApproveAndAuto, false],
      ] as const) {
        const tapped = world(seed);
        const acts = await handled(tapped, approve({ ...event, actionId }));
        assert.deepEqual(
          left(tapped, acts),
          expected,
          `${actionId}: what it leaves behind is what the click leaves`,
        );
        assert.deepEqual(
          delivered(acts).map(([, handedIn]) => handedIn),
          handed ? [{ type: 'question', card: { approval: APPROVAL }, asking, on }] : [],
          actionId,
        );
        assert.ok(
          delivered(acts).every(([, handedIn]) => handedIn.type !== 'approval_click'),
          `${actionId}: a tap of a question never decides`,
        );
      }
    });
  }

  it('is answered with the line of its approval where the approval was decided meanwhile, and with the word that the request is no longer valid where nobody knows it: as a late click is', async () => {
    const thread: PostTarget = { channel: CHANNEL, threadTs: ROOT };
    // The record the tap finds, and the card that takes the place of the one that was tapped.
    const rows: readonly (readonly [ApprovalRecord | undefined, Outgoing])[] = [
      [decided('approved'), { kind: 'card', card: toy.approvalResolved('approved', approval().summary) }],
      [
        decided('denied', 'protected-path'),
        { kind: 'card', card: toy.approvalResolved('denied', approval().summary, 'protected-path') },
      ],
      [decided('expired'), { kind: 'card', card: toy.approvalResolved('expired', approval().summary) }],
      [decided('cancelled'), { kind: 'card', card: toy.approvalResolved('cancelled', approval().summary) }],
      [undefined, { kind: 'card', card: toy.notices.requestInvalid() }],
    ];
    for (const [record, message] of rows) {
      for (const actionId of [
        QUESTION_ACTIONS.askApproveAndAuto,
        QUESTION_ACTIONS.cancelApproveAndAuto,
        ACTIONS.approveAndAuto,
      ]) {
        const on = world({ approvals: record === undefined ? [] : [record] });
        const acts = await handled(on, approve({ actionId }));
        assert.deepEqual(acts, [{ op: 'update', ref: CARD, message, thread, options: undefined }], actionId);
      }
    }
  });

  it('changes nothing for a tap of somebody else, not even the card: nothing is claimed, handed on or replaced', async () => {
    for (const actionId of [QUESTION_ACTIONS.askApproveAndAuto, QUESTION_ACTIONS.cancelApproveAndAuto]) {
      for (const who of [{ userId: STRANGER }, { teamId: OTHER_SERVER }, { appId: OTHER_APP }]) {
        // Also where the approval was decided: a stranger does not get the card replaced either.
        for (const approvals of [[approval()], [decided('approved')], []]) {
          const on = world({ approvals });
          assert.deepEqual(await handled(on, approve({ ...who, actionId })), []);
          assert.deepEqual(stored(on), []);
        }
      }
    }
  });

  it('leaves the click that confirms what it is: the choice to approve and switch, handed to the session as under any chat profile', async () => {
    const expected: OwnerInput = {
      type: 'approval_click',
      approvalId: APPROVAL,
      choice: 'approve_auto',
      on: CARD,
    };
    for (const renderer of [toy, discord, slack, null]) {
      const on = world({ renderer });
      const acts = await handled(on, approve());
      assert.deepEqual(delivered(acts), [[SESSION, expected]]);
      assert.deepEqual(said(acts), []);
      assert.deepEqual(
        on.logger.lines.map((line) => [line.message, line.fields?.choice]),
        [['bridge: a click on an approval was handed to its session', 'approve_auto']],
      );
    }
  });
});

// ----------------------------------------------------------------------------- a chat profile that confirms by a dialog

describe('bridge: a click that names a button of a question where no card carries one', QUICK, () => {
  /** A chat profile with the writers and the sizes of the toy that says something else about confirmation. */
  const saying = (confirmation: unknown): Renderer =>
    createRenderer({ ...toyProfile, confirmation } as unknown as ChatProfile);

  const others: readonly (readonly [string, Renderer | null])[] = [
    ['a bridge that is handed no renderer', null],
    ["the renderer of Slack's chat profile", slack],
    ['a chat profile that says `dialog`', saying('dialog')],
    ['a chat profile that says nothing', saying(undefined)],
    ['a chat profile that says the word in capitals', saying('SECOND_TAP')],
    ['a chat profile that says `true`', saying(true)],
  ];

  for (const [how, renderer] of others) {
    it(`under ${how}, is a click on a button the bridge does not know: it is claimed like any click, logged without its id, and dropped`, async () => {
      for (const actionId of Object.values(QUESTION_ACTIONS)) {
        const value = actionId.startsWith('approval.') ? APPROVAL : SESSION;
        const on = world({ renderer });
        const tap = click({ actionId, value });
        assert.deepEqual(await handled(on, tap), [], actionId);
        assert.deepEqual(stored(on), [
          { op: 'claim', key: `action:${CHANNEL}:${CARD.ts}:${actionId}:${tap.actionTs}`, at: NOW },
        ]);
        assert.deepEqual(on.logger.lines, [
          {
            level: 'warn',
            message: 'bridge: a click on a button this version does not know was dropped',
            fields: { channel: CHANNEL, ts: CARD.ts, action: 'unknown' },
          },
        ]);
      }
    });
  }

  it('is what a click on a button nobody ever posted is, under a chat profile that asks by a second tap as well', async () => {
    for (const renderer of [toy, discord]) {
      for (const actionId of ['session.ask', 'approval.ask', 'session.ask_auto ', 'SESSION.ASK_AUTO']) {
        const on = world({ renderer });
        assert.deepEqual(await handled(on, click({ actionId })), [], actionId);
        assert.deepEqual(
          on.logger.lines.map((line) => [line.message, line.fields?.action]),
          [['bridge: a click on a button this version does not know was dropped', 'unknown']],
        );
      }
    }
  });
});

// ----------------------------------------------------------------------------- what a log line holds

describe('bridge: the log lines about the taps of a question', QUICK, () => {
  it('name the button, the session and the approval, and never repeat a value that names none of them', async () => {
    const secret = 'a-value-that-names-nothing-and-must-not-be-logged';
    const on = world();
    await handled(
      on,
      click({ actionId: QUESTION_ACTIONS.askAuto, value: secret }),
      click({ actionId: QUESTION_ACTIONS.cancelAuto, value: secret }),
      click({ actionId: QUESTION_ACTIONS.askApproveAndAuto, value: secret }),
      click({ actionId: QUESTION_ACTIONS.cancelApproveAndAuto, value: untyped<string>({ secret }) }),
    );
    assert.equal(on.logger.lines.length, 4);
    assert.equal(JSON.stringify(on.logger.lines).includes(secret), false);
    assert.deepEqual(
      on.logger.lines.map((line) => line.fields?.action),
      Object.values(QUESTION_ACTIONS),
    );
  });
});
