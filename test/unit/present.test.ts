import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';

import type { SafeAnswer } from '../../src/core/answer.ts';
import { safeAnswer } from '../../src/core/answer.ts';
import type { OpenApproval } from '../../src/core/approvals.ts';
import { fileProblem, outgoingProblem } from '../../src/core/cards.ts';
import { DEFAULT_CHUNK_LIMIT } from '../../src/core/chunk.ts';
import { neutralizeMarkdown } from '../../src/core/markdown-safety.ts';
import type { Decision, PolicyRule } from '../../src/core/policy.ts';
import type { ChatEffect, Outbound, PresentContext } from '../../src/core/present.ts';
import { interruptedActivity, isChatEffect, present, restartNotice } from '../../src/core/present.ts';
import type { ActivityStep, ActivityView, FinishedView } from '../../src/core/render.ts';
import {
  ACTIONS,
  activityCard,
  answerAsFile,
  answerCutNote,
  approvalCard,
  approvalResolved,
  cancelledBeforeStart,
  cardMessage,
  controlCard,
  diedCard,
  endedActivity,
  errorCard,
  finishedActivity,
  INLINE_DETAIL_LIMIT,
  notices,
  openFailedCard,
  plainTextCard,
  restartCard,
  stoppedCard,
  unpostableCard,
  withMention,
} from '../../src/core/render.ts';
import type {
  PostSlot,
  Saying,
  SessionContext,
  SessionEffect,
  SessionInput,
  SessionLimits,
  SessionState,
  Stage,
  StopReason,
} from '../../src/core/session.ts';
import { initialState, reduce } from '../../src/core/session.ts';
import type { TurnState } from '../../src/core/turn.ts';
import { applyStep, applyText, beginWait, startTurn } from '../../src/core/turn.ts';
import type {
  AgentEvent,
  AgentKind,
  ApprovalChoice,
  ApprovalRecord,
  ApprovalState,
  Card,
  ErrorClass,
  MessageRef,
  Mode,
  Outgoing,
  OwnerMessage,
  PermissionKind,
  PermissionRequest,
  SessionPhase,
  SessionRecord,
  TurnOutcome,
} from '../../src/core/types.ts';
import { MARKDOWN_LIMIT } from '../../src/core/types.ts';
import { ChatError } from '../../src/ports.ts';
import { ManualClock } from '../fakes/clock.ts';
import { FakeChat } from '../fakes/fake-chat.ts';

// ----------------------------------------------------------------------------- fixtures

/** No test here waits for real time, and the longest takes about a second: one that hangs is a bug and fails soon. */
const SUITE = { timeout: 30_000 };

const SESSION = 'sess_0000000001';
const APPROVAL = 'appr_0000000001';
/** The owner of the bridge under test: the one user a message may mention. */
const OWNER = 'U0000000001';
/** Somebody else in the workspace, whom nothing the bridge posts may mention. */
const STRANGER = 'U0000000002';
const CHANNEL = 'C0000000001';
const THREAD_TS = '1700000000.000100';
const CONTROL_TS = '1700000000.000200';
const HOME = '/Users/you';
const CWD = `${HOME}/work/bookmarks`;
const NOW = 1_700_000_100_000;

/** The mention of the owner as chat markup spells it. */
const MENTION = `<@${OWNER}>`;
/** The same once `neutralizeMarkdown` has made it inert. */
const INERT_MENTION = `&lt;@${OWNER}&gt;`;

const LIMITS: SessionLimits = {
  idleCloseMs: 600_000,
  approvalReminderMs: 600_000,
  approvalTtlMs: 3_600_000,
  turnTimeoutMs: 1_800_000,
  mentionAfterMs: 60_000,
  dailyTokenCap: 20_000_000,
};

const EVERY_CHOICE: readonly ApprovalChoice[] = ['approve', 'deny', 'approve_auto'];

/** Build values the types forbid, the way a state file or a careless caller could hold them. */
function untyped<T>(value: unknown): T {
  return value as T;
}

/** A value as it is written, for the name of a test: `2`, `"2"` and `[2]` are three values. */
function written(value: unknown): string {
  return typeof value === 'string' || (typeof value === 'object' && value !== null)
    ? JSON.stringify(value)
    : String(value);
}

function record(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: SESSION,
    thread: { channel: CHANNEL, threadTs: THREAD_TS },
    agent: 'claude',
    project: 'bookmarks',
    cwd: CWD,
    mode: 'ask',
    phase: 'idle',
    title: '북마크 정리',
    waiting: [],
    controlTs: CONTROL_TS,
    createdAt: NOW - 600_000,
    activeAt: NOW - 1000,
    processGroups: [],
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    ...overrides,
  };
}

function state(overrides: Partial<SessionState> = {}): SessionState {
  return {
    record: record(),
    stage: 'idle',
    agent: 'open',
    slot: 'held',
    approvals: [],
    activity: false,
    decidedEarly: [],
    ...overrides,
  };
}

function context(overrides: Partial<PresentContext> = {}): PresentContext {
  return {
    now: NOW,
    machine: 'mbp',
    home: HOME,
    ownerUserId: OWNER,
    limits: LIMITS,
    autoAvailable: true,
    ...overrides,
  };
}

function request(overrides: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    id: 'req_1',
    kind: 'command',
    tool: 'Bash',
    summary: 'npm test',
    detail: 'npm test -- --watch=false',
    command: 'npm test -- --watch=false',
    escalation: false,
    ...overrides,
  };
}

/** An open approval: its request, and the record `approvals.ts` makes of it. */
function approval(
  asked: Partial<PermissionRequest> = {},
  stored: Partial<ApprovalRecord> = {},
): OpenApproval {
  return {
    record: {
      id: APPROVAL,
      sessionId: SESSION,
      requestId: 'req_1',
      subjectHash: 'digest-1',
      summary: 'npm test',
      offers: [...EVERY_CHOICE],
      state: 'pending',
      createdAt: NOW - 5000,
      ...stored,
    },
    request: request(asked),
    callId: 'call-1',
  };
}

/** A turn that began 65 seconds ago: one line of narration, one step that failed and one that runs. */
function runningTurn(): TurnState {
  let turn = startTurn(NOW - 65_000);
  turn = applyText(turn, '먼저 테스트를 돌려 보겠습니다.\n계획은 다음과 같습니다.');
  turn = applyStep(turn, { id: 'call-1', phase: 'start', label: 'Bash npm test' });
  turn = applyStep(turn, { id: 'call-1', phase: 'end', label: 'Bash npm test', ok: false });
  turn = applyStep(turn, { id: 'call-2', phase: 'start', label: 'Read src/app.ts' });
  return turn;
}

/** What `runningTurn` lists, written out. */
const TURN_STEPS: ActivityStep[] = [
  { label: 'Bash npm test', status: 'failed' },
  { label: 'Read src/app.ts', status: 'running' },
];
const TURN_NOTE = '먼저 테스트를 돌려 보겠습니다.';

/** A turn of eight steps, of which the first three failed: more steps than the activity message lists. */
function longTurn(): TurnState {
  let turn = startTurn(NOW - 65_000);
  for (let step = 1; step <= 8; step += 1) {
    turn = applyStep(turn, { id: `call-${step}`, phase: 'start', label: `Bash step ${step}` });
    turn = applyStep(turn, { id: `call-${step}`, phase: 'end', label: `Bash step ${step}`, ok: step > 3 });
  }
  return turn;
}

type Say = Extract<ChatEffect, { type: 'say' }>;
type Post = Extract<Outbound, { op: 'post' }>;

function say(what: Saying, flags: { durable?: boolean; mention?: boolean; slot?: PostSlot } = {}): Say {
  return {
    type: 'say',
    what,
    durable: flags.durable ?? false,
    mention: flags.mention ?? false,
    ...(flags.slot === undefined ? {} : { slot: flags.slot }),
  };
}

function markdown(text: string): Outgoing {
  return { kind: 'markdown', text };
}

/** A post as `present` returns it for a saying that is one message. */
function posted(message: Outgoing, more: Partial<Post> = {}): Outbound {
  return { op: 'post', message, alternatives: [], durable: false, ...more };
}

/** `value` with everything it holds frozen, so that a write to any of it throws. */
function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/** The single element of a list that must have exactly one. */
function only<T>(list: readonly T[]): T {
  assert.equal(list.length, 1, `expected exactly one element, got ${list.length}`);
  return list[0] as T;
}

/** The outbound when it is a post; fails otherwise. */
function asPost(outbound: Outbound | undefined): Post {
  assert.ok(outbound !== undefined && outbound.op === 'post', `expected a post, got ${outbound?.op}`);
  return outbound;
}

/** The outbound when it replaces a message; fails otherwise. */
function asUpdate(outbound: Outbound | undefined): Extract<Outbound, { op: 'update' }> {
  assert.ok(outbound !== undefined && outbound.op === 'update', `expected an update, got ${outbound?.op}`);
  return outbound;
}

/** The card of an outbound that shows the activity message or ends it; fails for any other outbound. */
function activityOf(outbound: Outbound | undefined): Card {
  assert.ok(
    outbound !== undefined && (outbound.op === 'activity' || outbound.op === 'activity_done'),
    `expected an activity card, got ${outbound?.op}`,
  );
  return outbound.card;
}

function cardOf(outgoing: Outgoing): Card {
  assert.ok(outgoing.kind === 'card', 'expected a card');
  return outgoing.card;
}

function textOf(outgoing: Outgoing): string {
  assert.ok(outgoing.kind === 'markdown', 'expected Markdown');
  return outgoing.text;
}

function actionIds(card: Card): string[] {
  return (card.buttons ?? []).map((button) => button.actionId);
}

/** A session that waits for the owner to decide one request, in the middle of a turn. */
const WAITING = state({
  record: record({ phase: 'waiting_approval' }),
  stage: 'waiting_approval',
  turn: beginWait(runningTurn(), NOW - 20_000),
  approvals: [approval()],
  activity: true,
});

const CTX = context();

// ----------------------------------------------------------------------------- what reaches chat

/** Every message an outbound can put into chat, each with the place it has in the outbound. */
function sentBy(outbound: Outbound): (readonly [where: string, outgoing: Outgoing])[] {
  switch (outbound.op) {
    case 'post':
      return [
        ['the message', outbound.message],
        ...outbound.alternatives.map(
          (alternative, index) => [`alternative ${index + 1}`, alternative] as const,
        ),
      ];
    case 'upload':
      return outbound.fallback.map((fallback, index) => [`fallback ${index + 1}`, fallback] as const);
    case 'update':
      return [['the replacement', outbound.message]];
    case 'activity':
    case 'activity_done':
      return [['the activity card', cardMessage(outbound.card)]];
  }
}

/** What a chat user id looks like: the shape `render.ts` accepts for a mention. */
const USER_ID = /^[UW][A-Z0-9]{1,39}$/;

/** The owner as a context names it, when that is a user id; undefined when nobody can be mentioned. */
function mentionable(ownerUserId: unknown): string | undefined {
  return typeof ownerUserId === 'string' && USER_ID.test(ownerUserId) ? ownerUserId : undefined;
}

/** Whether a message carries the mention of `owner` where `present` puts one. */
function carriesMention(outgoing: Outgoing, owner: string = OWNER): boolean {
  const mention = `<@${owner}>`;
  return outgoing.kind === 'markdown'
    ? outgoing.text.startsWith(`${mention}\n\n`)
    : outgoing.card.lines[0] === mention;
}

/**
 * The guarantees of `present` for one message.
 *
 * @param mentions The user id whose mention the message must carry, in front; undefined when it
 *   must carry none at all.
 */
function assertInert(outgoing: Outgoing, mentions: string | undefined, label: string): void {
  assert.equal(outgoingProblem(outgoing), undefined, `${label}: it does not fit into one chat message`);
  const mention = mentions === undefined ? undefined : `<@${mentions}>`;
  if (outgoing.kind === 'markdown') {
    const { text } = outgoing;
    if (mention === undefined) {
      assert.ok(!text.startsWith('<@'), `${label}: Markdown starts with a mention nobody asked for`);
      assert.equal(neutralizeMarkdown(text), text, `${label}: the neutraliser would rewrite the Markdown`);
      return;
    }
    assert.ok(text.startsWith(`${mention}\n\n`), `${label}: no mention and blank line in front`);
    const behind = text.slice(mention.length);
    // With a plain word in place of the mention nothing is left for the neutraliser to rewrite.
    assert.equal(neutralizeMarkdown(`멘션${behind}`), `멘션${behind}`, `${label}: the text is not inert`);
    // As it is posted, the mention is the one thing the neutraliser changes: the text behind it
    // reads as it does alone.
    assert.equal(
      neutralizeMarkdown(text),
      `&lt;@${mentions}&gt;${behind}`,
      `${label}: the mention changes how the text behind it is read`,
    );
    return;
  }
  const { fallback, lines } = outgoing.card;
  assert.ok(!fallback.includes('<'), `${label}: the fallback holds a "<"`);
  if (mention !== undefined) assert.equal(lines[0], mention, `${label}: the first line is not the mention`);
  for (const [index, line] of lines.entries()) {
    if (index === 0 && mention !== undefined) continue;
    assert.ok(!line.includes('<'), `${label}: line ${index + 1} holds a "<"`);
  }
}

/**
 * The guarantees of `present` for everything a call returned: every message fits and is inert,
 * and a mention stands only where it belongs. That is in front of the first post of a saying
 * whose effect asks for one, and of whatever stands in for that post, and it is the mention of
 * the configured owner. A file passes `fileProblem`, and a post with a file has no stand-in.
 *
 * @param ownerUserId The owner as the context names it; an id that is no user id mentions nobody.
 * @param mentions Whether the effect asks for a mention.
 */
function assertGuarantees(
  outbounds: readonly Outbound[],
  ownerUserId: string,
  mentions: boolean,
  label: string,
): void {
  const owner = mentionable(ownerUserId);
  const firstPost = outbounds.find((outbound) => outbound.op === 'post');
  for (const [index, outbound] of outbounds.entries()) {
    const where = `${label}, outbound ${index + 1} (${outbound.op})`;
    const carrier = mentions && outbound === firstPost ? owner : undefined;
    for (const [part, outgoing] of sentBy(outbound)) assertInert(outgoing, carrier, `${where}, ${part}`);
    if (outbound.op === 'upload') assert.equal(fileProblem(outbound.file), undefined, where);
    if (outbound.op === 'post' && outbound.attachment !== undefined) {
      assert.equal(fileProblem(outbound.attachment), undefined, where);
      assert.deepEqual(outbound.alternatives, [], `${where}: a post with a file has a stand-in`);
      assert.equal(outbound.durable, false, `${where}: a post with a file is durable`);
    }
    if (outbound.op === 'update') {
      assert.ok(outbound.ref.channel !== '' && outbound.ref.ts !== '', `${where}: a place that is not known`);
    }
  }
}

/**
 * Posts every message `outbounds` can put into chat through the fake chat, which holds each of
 * them against its standing rules, and fails when it wrote a problem down.
 *
 * @param ownerUserId The owner as the context names it. The fake needs an owner it could
 *   mention; where the context names none, nothing may be mentioned at all, and any owner shows that.
 */
async function assertCleanInChat(
  outbounds: readonly Outbound[],
  ownerUserId: string = OWNER,
  label = 'the fake chat',
): Promise<void> {
  const chat = new FakeChat(new ManualClock(), mentionable(ownerUserId) ?? OWNER);
  for (const outbound of outbounds) {
    for (const [, outgoing] of sentBy(outbound)) await chat.post({ channel: CHANNEL }, outgoing);
  }
  assert.deepEqual(chat.problems, [], label);
  chat.assertClean();
}

/** What a test needs to know of one outbound: which operation, and what it carries. */
type Shape = {
  op: Outbound['op'];
  /** The kind of the message, for an outbound that has one. */
  message?: Outgoing['kind'];
  durable?: boolean;
  slot?: PostSlot;
  /** Whether a message of the outbound carries the mention of the owner. */
  mention: boolean;
  alternatives?: number;
  attachment?: boolean;
  fallback?: number;
};

function shapeOf(outbound: Outbound): Shape {
  switch (outbound.op) {
    case 'post':
      return {
        op: 'post',
        message: outbound.message.kind,
        durable: outbound.durable,
        mention: carriesMention(outbound.message),
        alternatives: outbound.alternatives.length,
        attachment: outbound.attachment !== undefined,
        ...(outbound.slot === undefined ? {} : { slot: outbound.slot }),
      };
    case 'upload':
      return {
        op: 'upload',
        durable: outbound.durable,
        mention: outbound.fallback.some((fallback) => carriesMention(fallback)),
        fallback: outbound.fallback.length,
      };
    case 'update':
      return {
        op: 'update',
        message: outbound.message.kind,
        durable: outbound.durable,
        mention: carriesMention(outbound.message),
      };
    case 'activity':
    case 'activity_done':
      return { op: outbound.op, message: 'card', mention: carriesMention(cardMessage(outbound.card)) };
  }
}

/** The shape of a card that is the only message of a saying. */
function cardShape(more: Partial<Shape> = {}): Shape {
  return {
    op: 'post',
    message: 'card',
    durable: false,
    mention: false,
    alternatives: 0,
    attachment: false,
    ...more,
  };
}

/** The shape of one Markdown message of an answer, with the two messages that stand in for it. */
function chunkShape(more: Partial<Shape> = {}): Shape {
  return { ...cardShape(), message: 'markdown', alternatives: 2, ...more };
}

// ----------------------------------------------------------------------------- answers of every size

/** Plain paragraphs of about 230 characters each. */
function paragraphs(count: number): string {
  return Array.from(
    { length: count },
    (_, index) => `${index + 1}번째 문단입니다. ${'가나다라마 '.repeat(36)}끝.`,
  ).join('\n\n');
}

/** An answer of one message. */
const ONE_CHUNK = '테스트가 모두 통과했습니다.';
/** An answer of exactly three messages. */
const THREE_CHUNKS = paragraphs(130);
/** An answer too long for three messages: it goes out as a file with a summary. */
const AS_FILE = paragraphs(200);
/**
 * One line too long for three messages, with no place to cut it but between two characters:
 * the answer that goes out as a file without a summary while planning fails.
 */
const UNBROKEN = '가'.repeat(DEFAULT_CHUNK_LIMIT * 3 + 1);

/**
 * Runs `fn` while an answer that needs a line cut cannot be planned: the chunker finds the place
 * for such a cut with `Intl.Segmenter`, which fails here. `safeAnswer` then attaches the whole
 * answer as a file without a summary. No text gets there at the default limit otherwise: a
 * summary is far shorter than a message.
 */
function whilePlanningFails<Result>(fn: () => Result): Result {
  const broken = mock.method(Intl.Segmenter.prototype, 'segment', () => {
    throw new Error('no segmenter in this test');
  });
  try {
    return fn();
  } finally {
    broken.mock.restore();
  }
}

/** The chunks of an answer that `safeAnswer` plans as messages; fails for any other plan. */
function chunksOf(text: string, count: number): string[] {
  const answer = safeAnswer(text);
  assert.ok(answer.kind === 'chunks', `expected a chunk plan, got ${answer.kind}`);
  assert.equal(answer.chunks.length, count);
  return answer.chunks;
}

/**
 * The procedure of the header comment of `present.ts`, step by step, to compare with what
 * `present` returns for an answer.
 */
function byTheBook(
  answer: SafeAnswer,
  dropped: number,
  flags: { durable: boolean; mention: boolean },
  owner: string = OWNER,
): Outbound[] {
  // The mention waits for the first message, whichever that is, and goes onto what stands in for it too.
  let waiting = flags.mention;
  const message = (piece: string, stands: readonly (Card | string)[] = []): Outbound => {
    const first = waiting;
    waiting = false;
    const text = (safe: string): Outgoing => markdown(first ? `<@${owner}>\n\n${safe}` : safe);
    return {
      op: 'post',
      message: text(piece),
      alternatives: stands.map((stand) =>
        typeof stand === 'string' ? text(stand) : cardMessage(first ? withMention(stand, owner) : stand),
      ),
      durable: flags.durable,
    };
  };
  if (answer.kind === 'empty') {
    const card = notices.noAnswer();
    return [posted(cardMessage(flags.mention ? withMention(card, owner) : card), { durable: flags.durable })];
  }
  const outbounds: Outbound[] = [];
  if (Number.isFinite(dropped) && Math.round(dropped) >= 1) outbounds.push(message(answerCutNote(dropped)));
  if (answer.kind === 'chunks') {
    for (const chunk of answer.chunks) {
      outbounds.push(message(chunk, [plainTextCard(chunk), unpostableCard(SESSION)]));
    }
    return outbounds;
  }
  // A file: what says that it is being attached goes first, and the file has one card to fall back on.
  outbounds.push(
    answer.summary === undefined
      ? message(answerAsFile())
      : message(answer.summary, [plainTextCard(answer.summary), answerAsFile()]),
  );
  outbounds.push({
    op: 'upload',
    file: answer.file,
    durable: flags.durable,
    fallback: [cardMessage(unpostableCard(SESSION))],
  });
  return outbounds;
}

/** The failure of a call the chat service will never accept as it is. */
function refused(): ChatError {
  return new ChatError('rejected', 'refused for this test');
}

/**
 * Carries `outbounds` out against `chat` the way an `Outbound` says it is done: a post in the
 * first of its forms that the chat takes, and a file, or the messages of its fallback, each on
 * its own, when the chat refuses the file.
 *
 * @returns What the conversation shows afterwards, oldest first: every message, and the name of every file.
 */
async function carriedOut(chat: FakeChat, outbounds: readonly Outbound[]): Promise<(Outgoing | string)[]> {
  const to = { channel: CHANNEL };
  const shown: (Outgoing | string)[] = [];
  const posts = async (message: Outgoing): Promise<boolean> => {
    try {
      await chat.post(to, message);
    } catch {
      return false;
    }
    shown.push(message);
    return true;
  };
  for (const outbound of outbounds) {
    if (outbound.op === 'post') {
      for (const form of [outbound.message, ...outbound.alternatives]) {
        if (await posts(form)) break;
      }
    }
    if (outbound.op === 'upload') {
      try {
        await chat.upload(to, outbound.file);
        shown.push(outbound.file.name);
      } catch {
        for (const fallback of outbound.fallback) await posts(fallback);
      }
    }
  }
  return shown;
}

// ----------------------------------------------------------------------------- isChatEffect

/** One example of every effect of a session, and whether it ends in chat. The type has a key for each effect there is. */
const EVERY_EFFECT: {
  readonly [Type in SessionEffect['type']]: [Extract<SessionEffect, { type: Type }>, boolean];
} = {
  say: [say({ kind: 'busy' }), true],
  redraw_control: [{ type: 'redraw_control' }, true],
  approval_outcome: [{ type: 'approval_outcome', refs: [], state: 'approved', summary: 'npm test' }, true],
  activity: [{ type: 'activity' }, true],
  activity_done: [{ type: 'activity_done', ended: 'cancelled' }, true],
  slot_request: [{ type: 'slot_request' }, false],
  slot_release: [{ type: 'slot_release' }, false],
  agent_open: [{ type: 'agent_open' }, false],
  agent_send: [{ type: 'agent_send', message: { id: 'm-1', text: 'hello' } }, false],
  agent_set_mode: [{ type: 'agent_set_mode', mode: 'auto' }, false],
  agent_stop: [{ type: 'agent_stop' }, false],
  agent_close: [{ type: 'agent_close' }, false],
  permit: [{ type: 'permit', callId: 'call-1', decision: { allow: true } }, false],
  put_approval: [{ type: 'put_approval', record: approval().record }, false],
  timer: [{ type: 'timer', name: 'idle', ms: 1000 }, false],
  usage: [{ type: 'usage', tokens: 10 }, false],
  log: [{ type: 'log', level: 'info', message: 'say' }, false],
};

describe('isChatEffect', SUITE, () => {
  for (const [type, [effect, chat]] of Object.entries(EVERY_EFFECT)) {
    it(`${chat ? 'takes' : 'does not take'} the effect \`${type}\` for one that ends in chat`, () => {
      assert.equal(isChatEffect(effect), chat);
    });
  }

  it('takes exactly the five effects that present handles', () => {
    const taken = Object.values(EVERY_EFFECT)
      .filter(([effect]) => isChatEffect(effect))
      .map(([effect]) => effect.type);
    assert.deepEqual(taken, ['say', 'redraw_control', 'approval_outcome', 'activity', 'activity_done']);
  });

  it('takes nothing else for one, and does not throw over what is no effect', () => {
    const others: unknown[] = [
      undefined,
      null,
      'say',
      7,
      [],
      {},
      { type: undefined },
      { type: 7 },
      { type: 'constructor' },
      { type: 'toString' },
      { type: 'SAY' },
      { type: ' say' },
      { kind: 'say' },
    ];
    for (const other of others) assert.equal(isChatEffect(untyped(other)), false, JSON.stringify(other));
  });
});

// ----------------------------------------------------------------------------- every saying

/** A saying and the one message it is said with, in the session `WAITING` on the machine of `CTX`. */
type Example<Kind extends Saying['kind']> = {
  what: Extract<Saying, { kind: Kind }>;
  message: Outgoing;
  /** The cards that stand in for the message; none unless given. */
  alternatives?: Outgoing[];
};

/**
 * One ordinary example of every saying, with the message spelled out as `render.ts` builds it
 * from the values of the fixtures. The type has a key for each kind there is, so a saying
 * without an example does not compile.
 */
const EVERY_SAYING: { readonly [Kind in Saying['kind']]: Example<Kind> } = {
  control: {
    what: { kind: 'control' },
    message: cardMessage(
      controlCard({
        sessionId: SESSION,
        agent: 'claude',
        machine: 'mbp',
        cwd: CWD,
        project: 'bookmarks',
        home: HOME,
        mode: 'ask',
        autoAvailable: true,
      }),
    ),
  },
  approval: {
    what: { kind: 'approval', approvalId: APPROVAL },
    message: cardMessage(
      approvalCard(request(), {
        agent: 'claude',
        sessionId: SESSION,
        approvalId: APPROVAL,
        mode: 'ask',
        machine: 'mbp',
        cwd: CWD,
        home: HOME,
        offers: EVERY_CHOICE,
      }).card,
    ),
  },
  approval_reminder: {
    what: { kind: 'approval_reminder', approvalId: APPROVAL, waitedMs: 600_000 },
    message: cardMessage(notices.approvalReminder('npm test', 600_000)),
  },
  approval_unshowable: {
    what: { kind: 'approval_unshowable', summary: 'rm -rf build' },
    message: cardMessage(notices.approvalUnshowable('rm -rf build')),
  },
  answer: {
    what: { kind: 'answer', text: ONE_CHUNK, dropped: 0 },
    message: markdown(ONE_CHUNK),
    alternatives: [cardMessage(plainTextCard(ONE_CHUNK)), cardMessage(unpostableCard(SESSION))],
  },
  no_answer: { what: { kind: 'no_answer' }, message: cardMessage(notices.noAnswer()) },
  turn_failed: {
    what: { kind: 'turn_failed', errorClass: 'server', message: 'HTTP 529 overloaded' },
    message: cardMessage(errorCard('server', 'HTTP 529 overloaded', SESSION)),
  },
  stopped: {
    what: { kind: 'stopped', reason: 'timeout', undelivered: 2, dropped: 3, unread: 1 },
    message: cardMessage(stoppedCard('timeout', SESSION, 2, { dropped: 3, unread: 1 })),
  },
  cancelled_before_start: {
    what: { kind: 'cancelled_before_start', dropped: 2 },
    message: cardMessage(cancelledBeforeStart(2)),
  },
  agent_died: {
    what: {
      kind: 'agent_died',
      message: 'exit code 137',
      lost: false,
      undelivered: 1,
      unread: 2,
      dropped: 3,
    },
    message: cardMessage(
      diedCard('exit code 137', SESSION, { lost: false, undelivered: 1, unread: 2, dropped: 3 }),
    ),
  },
  open_failed: {
    what: { kind: 'open_failed', message: 'spawn failed', undelivered: 1 },
    message: cardMessage(openFailedCard('spawn failed', SESSION, 1)),
  },
  cannot_continue: {
    what: { kind: 'cannot_continue', undelivered: 3 },
    message: cardMessage(notices.cannotContinue(SESSION, 3)),
  },
  nothing_to_continue: {
    what: { kind: 'nothing_to_continue' },
    message: cardMessage(notices.nothingToContinue()),
  },
  fresh_start: { what: { kind: 'fresh_start' }, message: cardMessage(notices.freshStart()) },
  busy: { what: { kind: 'busy' }, message: cardMessage(notices.busy()) },
  nothing_running: { what: { kind: 'nothing_running' }, message: cardMessage(notices.nothingRunning()) },
  waiting_dropped: {
    what: { kind: 'waiting_dropped', count: 2 },
    message: cardMessage(notices.waitingDropped(2)),
  },
  project_gone: {
    what: { kind: 'project_gone', dropped: 2 },
    message: cardMessage(notices.projectGone('bookmarks', 2)),
  },
  mode_changed: {
    what: { kind: 'mode_changed', mode: 'auto' },
    message: cardMessage(notices.modeChanged('auto')),
  },
  mode_is: { what: { kind: 'mode_is', mode: 'ask' }, message: cardMessage(notices.modeIs('ask')) },
  auto_unavailable: { what: { kind: 'auto_unavailable' }, message: cardMessage(notices.autoUnavailable()) },
  daily_cap: {
    what: { kind: 'daily_cap', usedTokens: 20_000_123, capTokens: 20_000_000, kept: 2 },
    message: cardMessage(
      notices.dailyCapReached(20_000_123, 20_000_000, { sessionId: SESSION, undelivered: 2 }),
    ),
  },
  retracted: { what: { kind: 'retracted', dropped: 2 }, message: cardMessage(notices.retracted(2)) },
  send_again: { what: { kind: 'send_again' }, message: cardMessage(notices.sendAgain()) },
  offline_gap: {
    what: { kind: 'offline_gap', awayMs: 300_000 },
    message: cardMessage(notices.offlineGap(5)),
  },
  policy_denied: {
    what: { kind: 'policy_denied', rule: 'protected-path', tool: 'Read' },
    message: cardMessage(notices.policyDenied('protected-path', 'Read')),
  },
};

/** The examples as a list, each with the saying of whatever kind it has. */
const EXAMPLES: readonly { what: Saying; message: Outgoing; alternatives?: Outgoing[] }[] =
  Object.values(EVERY_SAYING);

/** `message` as it is posted with the mention of the owner: a first line on a card, a blank line apart on Markdown. */
function mentioned(message: Outgoing): Outgoing {
  return message.kind === 'card'
    ? cardMessage(withMention(message.card, OWNER))
    : markdown(`<@U0000000001>\n\n${message.text}`);
}

describe('present: what a session says', SUITE, () => {
  for (const { what, message, alternatives = [] } of EXAMPLES) {
    it(`says \`${what.kind}\` as one post of what render.ts builds for it`, () => {
      assert.deepEqual(present(say(what), WAITING, CTX), [
        { op: 'post', message, alternatives, durable: false },
      ]);
    });
  }

  it('posts a durable saying as durable and any other as not durable, whatever is said', () => {
    for (const { what } of EXAMPLES) {
      for (const durable of [true, false]) {
        const post = asPost(only(present(say(what, { durable }), WAITING, CTX)));
        assert.equal(post.durable, durable, `${what.kind}, durable ${durable}`);
      }
    }
    // Nothing but `true` asks for a durable message.
    for (const durable of [undefined, null, 1, 'true', {}]) {
      const effect = { ...say({ kind: 'busy' }), durable };
      assert.equal(asPost(only(present(untyped(effect), WAITING, CTX))).durable, false, String(durable));
      const answer = { ...say({ kind: 'answer', text: AS_FILE, dropped: 1 }), durable };
      for (const outbound of present(untyped(answer), WAITING, CTX)) {
        assert.ok(outbound.op === 'post' || outbound.op === 'upload');
        assert.equal(outbound.durable, false, `${outbound.op}, ${String(durable)}`);
      }
    }
  });

  it('mentions only for an effect whose mention is `true`, on a card and in front of an answer', () => {
    const sayings: readonly Saying[] = [
      { kind: 'busy' },
      { kind: 'approval', approvalId: APPROVAL },
      { kind: 'answer', text: THREE_CHUNKS, dropped: 5 },
      { kind: 'answer', text: AS_FILE, dropped: 0 },
    ];
    for (const mention of [undefined, null, 0, 1, 'true', {}]) {
      for (const what of sayings) {
        const outbounds = present(untyped({ ...say(what), mention }), WAITING, CTX);
        assert.ok(outbounds.length > 0, what.kind);
        for (const outbound of outbounds) {
          for (const [where, outgoing] of sentBy(outbound)) {
            assert.ok(!carriesMention(outgoing), `${what.kind}, mention ${String(mention)}, ${where}`);
          }
        }
      }
    }
  });

  it('asks for the place of the message exactly when the effect names a slot', () => {
    const slots: readonly PostSlot[] = ['control', { approval: APPROVAL }];
    for (const { what } of EXAMPLES) {
      for (const slot of slots) {
        const post = asPost(only(present(say(what, { slot }), WAITING, CTX)));
        assert.deepEqual(post.slot, slot, what.kind);
      }
      assert.ok(!('slot' in asPost(only(present(say(what), WAITING, CTX)))), `${what.kind} without a slot`);
    }
  });

  it('puts the mention of the owner on the message exactly when the effect asks for one', () => {
    for (const { what, message, alternatives = [] } of EXAMPLES) {
      assert.deepEqual(
        present(say(what, { mention: true }), WAITING, CTX),
        [
          {
            op: 'post',
            message: mentioned(message),
            alternatives: alternatives.map(mentioned),
            durable: false,
          },
        ],
        what.kind,
      );
      for (const [where, outgoing] of sentBy(only(present(say(what), WAITING, CTX)))) {
        assert.ok(!carriesMention(outgoing), `${what.kind} without a mention, ${where}`);
      }
    }
  });

  it('mentions on a card with a first line of its own, and changes nothing else of the card', () => {
    const plain = cardOf(asPost(only(present(say({ kind: 'busy' }), WAITING, CTX))).message);
    const card = cardOf(
      asPost(only(present(say({ kind: 'busy' }, { mention: true }), WAITING, CTX))).message,
    );
    assert.deepEqual(card.lines, ['<@U0000000001>', ...plain.lines]);
    assert.deepEqual({ ...card, lines: plain.lines }, plain);
  });

  it('breaks no standing rule of the fake chat with any saying, with or without a mention', async () => {
    for (const { what } of EXAMPLES) {
      for (const mention of [false, true]) {
        const outbounds = present(say(what, { mention, durable: true }), WAITING, CTX);
        assertGuarantees(outbounds, OWNER, mention, `${what.kind}, mention ${mention}`);
        await assertCleanInChat(outbounds, OWNER, `${what.kind}, mention ${mention}`);
      }
    }
  });

  it('reads the control card from the record, this machine and the timing of the mode', () => {
    const post = asPost(only(present(say({ kind: 'control' }, { slot: 'control' }), WAITING, CTX)));
    const card = cardOf(post.message);
    assert.equal(card.header, 'Claude · mbp');
    assert.equal(card.fallback, 'mbp · Claude · ~/work/bookmarks · 승인 모드');
    assert.equal(card.lines[0], '프로젝트 `bookmarks` · `~/work/bookmarks`');
    assert.deepEqual(actionIds(card), [ACTIONS.setAuto]);
    assert.equal(card.buttons?.[0]?.value, SESSION);

    const later = state({
      record: record({ agent: 'codex', mode: 'auto', project: undefined, cwd: '/srv/app' }),
      modeApplies: 'next_turn',
    });
    assert.deepEqual(
      present(say({ kind: 'control' }), later, context({ home: undefined, machine: 'build box' })),
      [
        posted(
          cardMessage(
            controlCard({
              sessionId: SESSION,
              agent: 'codex',
              machine: 'build box',
              cwd: '/srv/app',
              mode: 'auto',
              modeApplies: 'next_turn',
              autoAvailable: true,
            }),
          ),
        ),
      ],
    );
  });

  it('offers the switch to automatic mode on the control card only where the machine can use it', () => {
    for (const [autoAvailable, buttons] of [
      [true, [ACTIONS.setAuto]],
      [false, []],
      [undefined, []],
      ['true', []],
      [1, []],
    ] as const) {
      const post = asPost(
        only(present(say({ kind: 'control' }), WAITING, context(untyped({ autoAvailable })))),
      );
      assert.deepEqual(actionIds(cardOf(post.message)), buttons, String(autoAvailable));
    }
  });

  it('says a failed turn with the card of its error class, the text of the driver and the session id', () => {
    const classes: readonly ErrorClass[] = [
      'credentials',
      'throttled',
      'server',
      'network',
      'limit',
      'interrupted',
      'unknown',
    ];
    for (const errorClass of classes) {
      assert.deepEqual(
        present(
          say({ kind: 'turn_failed', errorClass, message: 'boom <!here>' }, { durable: true }),
          WAITING,
          CTX,
        ),
        [posted(cardMessage(errorCard(errorClass, 'boom <!here>', SESSION)), { durable: true })],
        errorClass,
      );
    }
  });

  /** Every reason a session stops for, and whether its thread is told. A thread that is gone is told nothing. */
  const STOPS: Readonly<Record<StopReason, boolean>> = {
    owner: true,
    shutdown: true,
    timeout: true,
    approval_expired: true,
    thread_gone: false,
  };

  for (const [reason, told] of Object.entries(STOPS) as [StopReason, boolean][]) {
    it(`${told ? 'says' : 'says nothing of'} a stop for the reason \`${reason}\``, () => {
      const outbounds = present(
        say({ kind: 'stopped', reason, undelivered: 2, dropped: 0, unread: 0 }, { durable: true }),
        WAITING,
        CTX,
      );
      if (reason === 'thread_gone') {
        assert.deepEqual(outbounds, []);
        return;
      }
      assert.deepEqual(outbounds, [posted(cardMessage(stoppedCard(reason, SESSION, 2)), { durable: true })]);
    });
  }

  it('says of a stop what it took with it: the waiting messages it dropped, and the messages the agent may not have read', () => {
    const stopped = (dropped: number, unread: number): Card =>
      cardOf(
        asPost(
          only(
            present(say({ kind: 'stopped', reason: 'owner', undelivered: 0, dropped, unread }), WAITING, CTX),
          ),
        ).message,
      );
    const plain = ['⏹️ 요청에 따라 작업을 중지했습니다.', '이 스레드에 답글을 달면 이어서 진행합니다.'];
    const droppedTwo = '중지할 때 대기 중이던 메시지 2개는 취소했습니다.';
    const unreadOne =
      '에이전트에 넘긴 메시지 1개는 읽히기 전에 턴이 끝났을 수 있습니다. 필요하면 다시 보내 주세요.';
    assert.deepEqual(stopped(0, 0).lines, plain);
    assert.deepEqual(stopped(2, 0).lines, [plain[0], droppedTwo, plain[1]]);
    assert.deepEqual(stopped(0, 1).lines, [plain[0], unreadOne, plain[1]]);
    assert.deepEqual(stopped(2, 1).lines, [plain[0], droppedTwo, unreadOne, plain[1]]);
    // Each number is the saying's own: the card of another count reads differently.
    assert.deepEqual(stopped(2, 1), stoppedCard('owner', SESSION, 0, { dropped: 2, unread: 1 }));
    assert.notDeepEqual(stopped(2, 1), stopped(3, 1));
    assert.notDeepEqual(stopped(2, 1), stopped(2, 2));
    // What the stop took with it changes nothing about the ways on.
    for (const card of [stopped(0, 0), stopped(2, 1)]) {
      assert.deepEqual(actionIds(card), [ACTIONS.resume, ACTIONS.startFresh]);
    }
  });

  it('passes what a stop took with it on for every reason, beside the messages that stay behind', () => {
    for (const reason of ['owner', 'shutdown', 'timeout', 'approval_expired'] as const) {
      assert.deepEqual(
        present(say({ kind: 'stopped', reason, undelivered: 4, dropped: 2, unread: 3 }), WAITING, CTX),
        [posted(cardMessage(stoppedCard(reason, SESSION, 4, { dropped: 2, unread: 3 })))],
        reason,
      );
    }
  });

  /**
   * What a `cancelled_before_start` can hold as the number of other waiting messages that went
   * with the task, and the sentence the card has for it. There is none where the number,
   * rounded, is not at least one, and where it is no number.
   */
  const WENT_WITH_IT: readonly (readonly [dropped: unknown, sentence: string | undefined])[] = [
    [1, '함께 대기하던 메시지 1개도 취소했습니다.'],
    [2, '함께 대기하던 메시지 2개도 취소했습니다.'],
    [1234, '함께 대기하던 메시지 1,234개도 취소했습니다.'],
    [0.5, '함께 대기하던 메시지 1개도 취소했습니다.'],
    [0, undefined],
    [0.4, undefined],
    [-3, undefined],
    [Number.NaN, undefined],
    [undefined, undefined],
    ['2', undefined],
  ];

  for (const [dropped, sentence] of WENT_WITH_IT) {
    it(`says of a task that was cancelled before it began, with ${written(dropped)} other messages dropped with it: ${sentence ?? 'nothing of others'}`, () => {
      const what = untyped<Saying>({ kind: 'cancelled_before_start', dropped });
      const card = cardOf(asPost(only(present(say(what, { durable: true }), WAITING, CTX))).message);
      const alone = [
        '⏹️ 아직 시작하지 않은 작업을 취소했습니다.',
        '아직 필요하면 새 메시지로 다시 보내 주세요.',
      ];
      assert.deepEqual(card.lines, sentence === undefined ? alone : [alone[0], sentence, alone[1]]);
      assert.deepEqual(card, cancelledBeforeStart(untyped<number>(dropped)));
      // Nothing of the task reached an agent: no button offers to continue it.
      assert.equal(card.buttons, undefined);
    });
  }

  it('says of a task that was cancelled before it began something else than of a task that was stopped', () => {
    const cancelled = present(say({ kind: 'cancelled_before_start', dropped: 0 }), WAITING, CTX);
    const stopped = present(
      say({ kind: 'stopped', reason: 'owner', undelivered: 0, dropped: 0, unread: 0 }),
      WAITING,
      CTX,
    );
    assert.notDeepEqual(cancelled, stopped);
    assert.deepEqual(actionIds(cardOf(asPost(only(cancelled)).message)), []);
  });

  it('says of an agent that died whether the conversation is lost, how many messages wait, how many it may not have read and how many a stop of the owner took back', () => {
    const died = (lost: boolean, unread: number, dropped: number = 0): Saying => ({
      kind: 'agent_died',
      message: 'killed',
      lost,
      undelivered: 4,
      unread,
      dropped,
    });
    for (const lost of [true, false]) {
      for (const unread of [0, 2]) {
        for (const dropped of [0, 3]) {
          assert.deepEqual(present(say(died(lost, unread, dropped)), WAITING, CTX), [
            posted(cardMessage(diedCard('killed', SESSION, { lost, undelivered: 4, unread, dropped }))),
          ]);
        }
      }
    }
    const card = cardOf(asPost(only(present(say(died(true, 0)), WAITING, CTX))).message);
    assert.deepEqual(actionIds(card), [ACTIONS.startFresh]);
    // The messages the agent may not have read have a line of their own, and only where there are some.
    const line =
      '에이전트에 넘긴 메시지 2개는 읽히기 전에 턴이 끝났을 수 있습니다. 필요하면 다시 보내 주세요.';
    const lines = (unread: number, dropped: number = 0): string[] =>
      cardOf(asPost(only(present(say(died(false, unread, dropped)), WAITING, CTX))).message).lines;
    assert.equal(lines(2).includes(line), true);
    assert.deepEqual(
      lines(0),
      lines(2).filter((each) => each !== line),
    );
    // So have the waiting messages that a stop of the owner took back before the agent had ended.
    const taken = '중지할 때 대기 중이던 메시지 3개는 취소했습니다.';
    assert.equal(lines(0, 3).includes(taken), true);
    assert.deepEqual(
      lines(0),
      lines(0, 3).filter((each) => each !== taken),
    );
    // Each number is the saying's own: the card of another count reads differently.
    assert.notDeepEqual(lines(2, 3), lines(2, 4));
    assert.equal(
      lines(2, 3).indexOf(taken) + 1,
      lines(2, 3).indexOf(line),
      'what was taken back, then what may be unread',
    );
  });

  it('says of an agent whose driver gave no reason that it died, with the way to continue', () => {
    const what: Saying = {
      kind: 'agent_died',
      message: '',
      lost: false,
      undelivered: 0,
      unread: 0,
      dropped: 0,
    };
    const card = cardOf(
      asPost(only(present(say(what, { durable: true, mention: true }), WAITING, CTX))).message,
    );
    assert.deepEqual(
      card,
      withMention(diedCard('', SESSION, { lost: false, undelivered: 0, unread: 0 }), OWNER),
    );
    assert.deepEqual(actionIds(card), [ACTIONS.resume]);
    assert.equal(card.buttons?.[0]?.value, SESSION);
  });

  it('says to a continue that has nothing to continue that there is nothing, and offers no button that would start something', () => {
    const outbounds = present(say({ kind: 'nothing_to_continue' }), WAITING, CTX);
    assert.deepEqual(outbounds, [posted(cardMessage(notices.nothingToContinue()))]);
    const card = cardOf(asPost(only(outbounds)).message);
    assert.equal(card.buttons, undefined);
    // It is none of the other short answers: not that a task is running, and not that none is.
    for (const other of [{ kind: 'nothing_running' }, { kind: 'busy' }, { kind: 'fresh_start' }] as const) {
      assert.notDeepEqual(present(say(other), WAITING, CTX), outbounds, other.kind);
    }
  });

  it('says a mode change with the timing the state holds for that mode, and with none for another mode', () => {
    const switched = state({ record: record({ mode: 'auto' }), modeApplies: 'next_turn' });
    assert.deepEqual(present(say({ kind: 'mode_changed', mode: 'auto' }), switched, CTX), [
      posted(cardMessage(notices.modeChanged('auto', 'next_turn'))),
    ]);
    assert.deepEqual(present(say({ kind: 'mode_changed', mode: 'ask' }), switched, CTX), [
      posted(cardMessage(notices.modeChanged('ask'))),
    ]);
    const now = state({ record: record({ mode: 'auto' }), modeApplies: 'now' });
    assert.deepEqual(present(say({ kind: 'mode_changed', mode: 'auto' }), now, CTX), [
      posted(cardMessage(notices.modeChanged('auto', 'now'))),
    ]);
  });

  it('says the time the machine was away in minutes', () => {
    for (const [awayMs, minutes, words] of [
      [300_000, 5, '5분간'],
      [5_400_000, 90, '1시간 30분간'],
      [59_000, 59 / 60, '1분간'],
    ] as const) {
      const outbounds = present(say({ kind: 'offline_gap', awayMs }), WAITING, CTX);
      assert.deepEqual(outbounds, [posted(cardMessage(notices.offlineGap(minutes)))]);
      assert.ok(cardOf(asPost(only(outbounds)).message).lines[0]?.startsWith(words), words);
    }
  });

  it('says a refusal of the policy with its rule and the tool of the request', () => {
    const rules: readonly PolicyRule[] = ['protected-path', 'escalation-unavailable', 'path-unresolvable'];
    for (const rule of rules) {
      assert.deepEqual(present(say({ kind: 'policy_denied', rule, tool: 'Write <!here>' }), WAITING, CTX), [
        posted(cardMessage(notices.policyDenied(rule, 'Write <!here>'))),
      ]);
    }
  });

  it('says the numbers of a saying as it is handed them', () => {
    assert.deepEqual(
      present(say({ kind: 'daily_cap', usedTokens: 7, capTokens: 5, kept: 0 }), WAITING, CTX),
      [posted(cardMessage(notices.dailyCapReached(7, 5)))],
    );
    assert.deepEqual(present(say({ kind: 'cannot_continue', undelivered: 0 }), WAITING, CTX), [
      posted(cardMessage(notices.cannotContinue(SESSION, 0))),
    ]);
    assert.deepEqual(
      present(say({ kind: 'open_failed', message: 'no binary', undelivered: 0 }), WAITING, CTX),
      [posted(cardMessage(openFailedCard('no binary', SESSION, 0)))],
    );
  });

  /**
   * What a `daily_cap` can hold as the number of messages that stay waiting, and the sentence the
   * notice has for it. There is none where the number, rounded, is not at least one, and where
   * it is no number: the notice then asks to try again once the cap is lifted.
   */
  const KEPT: readonly (readonly [kept: unknown, sentence: string | undefined])[] = [
    [1, '받아 둔 메시지 1개를 아직 처리하지 못했습니다.'],
    [2, '받아 둔 메시지 2개를 아직 처리하지 못했습니다.'],
    [1234, '받아 둔 메시지 1,234개를 아직 처리하지 못했습니다.'],
    [2.4, '받아 둔 메시지 2개를 아직 처리하지 못했습니다.'],
    [0.5, '받아 둔 메시지 1개를 아직 처리하지 못했습니다.'],
    [0, undefined],
    [0.4, undefined],
    [-3, undefined],
    [Number.NaN, undefined],
    [Number.POSITIVE_INFINITY, undefined],
    [undefined, undefined],
    [null, undefined],
    ['2', undefined],
    [true, undefined],
    [{}, undefined],
    [[2], undefined],
  ];

  for (const [kept, sentence] of KEPT) {
    it(`says at the daily cap, with ${written(kept)} messages kept: ${sentence ?? 'try again later'}`, () => {
      const what = untyped<Saying>({ kind: 'daily_cap', usedTokens: 7, capTokens: 5, kept });
      const card = cardOf(asPost(only(present(say(what), WAITING, CTX))).message);
      const lines = card.lines.join('\n');
      if (sentence === undefined) {
        assert.deepEqual(card, notices.dailyCapReached(7, 5));
        assert.equal(card.buttons, undefined, 'no button can lift the cap');
        assert.ok(lines.includes('그 뒤에 다시 시도해 주세요.'), lines);
        return;
      }
      const told = { sessionId: SESSION, undelivered: untyped<number>(kept) };
      assert.deepEqual(card, notices.dailyCapReached(7, 5, told));
      assert.ok(card.lines[2]?.startsWith(sentence), card.lines[2]);
      assert.deepEqual(card.buttons, [
        { actionId: ACTIONS.resume, value: SESSION, label: '계속', style: 'primary' },
      ]);
      assert.ok(!lines.includes('다시 보내'), 'a message that waits is not sent a second time');
    });
  }

  it('says at the daily cap to try again later when the saying counts no messages at all', () => {
    const what = untyped<Saying>({ kind: 'daily_cap', usedTokens: 7, capTokens: 5 });
    assert.deepEqual(present(say(what), WAITING, CTX), [posted(cardMessage(notices.dailyCapReached(7, 5)))]);
  });

  it('names at the daily cap the session of the state, whose button continues it', () => {
    const other = state({ ...WAITING, record: record({ id: 'sess_0000000002' }) });
    const what: Saying = { kind: 'daily_cap', usedTokens: 7, capTokens: 5, kept: 3 };
    const card = cardOf(asPost(only(present(say(what, { mention: true }), other, CTX))).message);
    assert.deepEqual(
      card,
      withMention(notices.dailyCapReached(7, 5, { sessionId: 'sess_0000000002', undelivered: 3 }), OWNER),
    );
    assert.deepEqual(card.buttons, [
      { actionId: ACTIONS.resume, value: 'sess_0000000002', label: '계속', style: 'primary' },
    ]);
    assert.equal(
      card.lines[3],
      '받아 둔 메시지 3개를 아직 처리하지 못했습니다. 이어서 진행하면 그 메시지부터 에이전트에 전달합니다.',
    );
  });

  /**
   * What a `retracted` can hold as the number of other messages that were dropped with the
   * message, and the sentence the notice has for it. There is none where the number, rounded, is
   * not at least one, and where it is no number: the notice is then the one of a message that
   * was taken back alone.
   */
  const DROPPED: readonly (readonly [dropped: unknown, sentence: string | undefined])[] = [
    [1, '그 작업에 이어 받아 둔 메시지 1개도 함께 취소했습니다.'],
    [2, '그 작업에 이어 받아 둔 메시지 2개도 함께 취소했습니다.'],
    [1234, '그 작업에 이어 받아 둔 메시지 1,234개도 함께 취소했습니다.'],
    [2.4, '그 작업에 이어 받아 둔 메시지 2개도 함께 취소했습니다.'],
    [0.5, '그 작업에 이어 받아 둔 메시지 1개도 함께 취소했습니다.'],
    [0, undefined],
    [0.4, undefined],
    [-3, undefined],
    [Number.NaN, undefined],
    [Number.POSITIVE_INFINITY, undefined],
    [undefined, undefined],
    [null, undefined],
    ['2', undefined],
    [true, undefined],
    [{}, undefined],
    [[2], undefined],
  ];

  for (const [dropped, sentence] of DROPPED) {
    it(`says of a message that was taken back, with ${written(dropped)} others dropped with it: ${sentence ?? 'nothing of others'}`, () => {
      const what = untyped<Saying>({ kind: 'retracted', dropped });
      const card = cardOf(asPost(only(present(say(what), WAITING, CTX))).message);
      const alone = [
        '대기 중이던 메시지가 수정되거나 삭제되어 처리하지 않습니다.',
        '아직 필요하면 새 메시지로 다시 보내 주세요.',
      ];
      assert.deepEqual(
        card.lines,
        sentence === undefined ? alone : [alone[0], sentence, alone[1]],
        'the lines of the notice',
      );
      assert.deepEqual(card, notices.retracted(untyped<number>(dropped)));
      assert.equal(card.buttons, undefined, 'no button brings back what was taken back');
    });
  }

  it('says of a message that was taken back nothing of others when the saying counts none at all', () => {
    const what = untyped<Saying>({ kind: 'retracted' });
    assert.deepEqual(present(say(what), WAITING, CTX), [posted(cardMessage(notices.retracted()))]);
  });

  /**
   * What a `waiting_dropped` can hold as the number of waiting messages that a stop took back,
   * and the first line the notice has for it. The number is left out where, rounded, it is not
   * at least one, and where it is no number: the notice still says that messages were taken back.
   */
  const TAKEN_BACK: readonly (readonly [count: unknown, line: string])[] = [
    [1, '받아 둔 메시지 1개를 취소했습니다.'],
    [2, '받아 둔 메시지 2개를 취소했습니다.'],
    [1234, '받아 둔 메시지 1,234개를 취소했습니다.'],
    [2.4, '받아 둔 메시지 2개를 취소했습니다.'],
    [0.5, '받아 둔 메시지 1개를 취소했습니다.'],
    [0, '받아 둔 메시지를 취소했습니다.'],
    [0.4, '받아 둔 메시지를 취소했습니다.'],
    [-3, '받아 둔 메시지를 취소했습니다.'],
    [Number.NaN, '받아 둔 메시지를 취소했습니다.'],
    [Number.POSITIVE_INFINITY, '받아 둔 메시지를 취소했습니다.'],
    [undefined, '받아 둔 메시지를 취소했습니다.'],
    [null, '받아 둔 메시지를 취소했습니다.'],
    ['2', '받아 둔 메시지를 취소했습니다.'],
    [true, '받아 둔 메시지를 취소했습니다.'],
    [{}, '받아 둔 메시지를 취소했습니다.'],
    [[2], '받아 둔 메시지를 취소했습니다.'],
  ];

  for (const [count, line] of TAKEN_BACK) {
    it(`says of a stop that took back what waited, with ${written(count)} messages counted: ${line}`, () => {
      const what = untyped<Saying>({ kind: 'waiting_dropped', count });
      const card = cardOf(asPost(only(present(say(what), WAITING, CTX))).message);
      // The stop found nothing running, and the notice says that as well: after what it took back.
      assert.deepEqual(card.lines, [line, '이 스레드에는 실행 중인 작업이 없습니다.']);
      assert.deepEqual(card, notices.waitingDropped(untyped<number>(count)));
      assert.equal(card.buttons, undefined, 'no button brings back what was taken back');
    });
  }

  it('says of a stop that took back what waited that messages were taken back, also when the saying counts none at all', () => {
    const what = untyped<Saying>({ kind: 'waiting_dropped' });
    assert.deepEqual(present(say(what), WAITING, CTX), [
      posted(cardMessage(notices.waitingDropped(untyped<number>(undefined)))),
    ]);
    assert.notDeepEqual(
      present(say(what), WAITING, CTX),
      present(say({ kind: 'nothing_running' }), WAITING, CTX),
    );
  });

  /**
   * What a `project_gone` can hold as the number of waiting messages that were dropped with it,
   * and the line the notice has for them. There is no such line where the number, rounded, is
   * not at least one, and where it is no number.
   */
  const DROPPED_WITH_PROJECT: readonly (readonly [dropped: unknown, line: string | undefined])[] = [
    [1, '받아 둔 메시지 1개는 처리하지 못하고 취소했습니다.'],
    [2, '받아 둔 메시지 2개는 처리하지 못하고 취소했습니다.'],
    [1234, '받아 둔 메시지 1,234개는 처리하지 못하고 취소했습니다.'],
    [2.4, '받아 둔 메시지 2개는 처리하지 못하고 취소했습니다.'],
    [0.5, '받아 둔 메시지 1개는 처리하지 못하고 취소했습니다.'],
    [0, undefined],
    [0.4, undefined],
    [-3, undefined],
    [Number.NaN, undefined],
    [Number.POSITIVE_INFINITY, undefined],
    [undefined, undefined],
    [null, undefined],
    ['2', undefined],
    [true, undefined],
    [{}, undefined],
    [[2], undefined],
  ];

  for (const [dropped, line] of DROPPED_WITH_PROJECT) {
    const told = line === undefined ? 'no line about messages' : line;
    it(`says of a project that is gone, with ${written(dropped)} messages dropped: ${told}`, () => {
      const what = untyped<Saying>({ kind: 'project_gone', dropped });
      const card = cardOf(asPost(only(present(say(what), WAITING, CTX))).message);
      // The project is the one the record of the session names, and the last line is where a new task starts.
      assert.deepEqual(card.lines, [
        '`bookmarks` 프로젝트가 더 이상 이 머신의 설정에 없어 이 스레드의 작업을 이어갈 수 없습니다.',
        ...(line === undefined ? [] : [line]),
        '새 작업은 스레드 밖의 새 메시지로 시작해 주세요.',
      ]);
      assert.deepEqual(card, notices.projectGone('bookmarks', untyped<number>(dropped)));
      assert.equal(card.buttons, undefined, 'no button goes on with a thread whose project is gone');
    });
  }

  it('names the project of a thread that is gone as the record of the session has it, and none where the record names none', () => {
    const named = (project: unknown): SessionState =>
      untyped<SessionState>({ ...WAITING, record: { ...WAITING.record, project } });
    const what: Saying = { kind: 'project_gone', dropped: 1 };
    for (const alias of ['website', 'a`b <!channel>', 'p'.repeat(200)]) {
      assert.deepEqual(
        present(say(what), named(alias), CTX),
        [posted(cardMessage(notices.projectGone(alias, 1)))],
        alias,
      );
    }
    for (const none of [undefined, '', 7, null]) {
      assert.deepEqual(
        present(say(what), named(none), CTX),
        [posted(cardMessage(notices.projectGone('', 1)))],
        written(none),
      );
    }
  });
});

// ----------------------------------------------------------------------------- the mention

describe('present: who is mentioned', SUITE, () => {
  const LONGEST_OWNER = `U${'A'.repeat(39)}`;

  const OWNERS: readonly (readonly [name: string, owner: string])[] = [
    ['the owner of the fixtures', OWNER],
    ['an owner whose id begins with W', 'W0000000009'],
    ['an owner whose id is as long as one may be', LONGEST_OWNER],
  ];

  for (const [name, owner] of OWNERS) {
    it(`mentions the owner the context names, ${name}, and nobody else`, async () => {
      const ctx = context({ ownerUserId: owner });
      const card = asPost(only(present(say({ kind: 'busy' }, { mention: true }), WAITING, ctx)));
      assert.equal(cardOf(card.message).lines[0], `<@${owner}>`);

      const answer = `<@${STRANGER}> 와 <@${OWNER}> 에게 알립니다. <!channel>`;
      const outbounds = present(
        say({ kind: 'answer', text: answer, dropped: 0 }, { mention: true }),
        WAITING,
        ctx,
      );
      const post = asPost(only(outbounds));
      assert.equal(
        textOf(post.message),
        `<@${owner}>\n\n&lt;@${STRANGER}&gt; 와 &lt;@${OWNER}&gt; 에게 알립니다. &lt;!channel&gt;`,
      );
      assert.equal(outgoingProblem(post.message), undefined);
      assertGuarantees(outbounds, owner, true, 'the answer');
      await assertCleanInChat(outbounds, owner);
    });
  }

  /** What the configuration could hold in place of the owner's user id, and what is not one. */
  const NOT_USER_IDS: readonly unknown[] = [
    '',
    ' ',
    'u0000000001',
    'X0000000001',
    '!channel',
    '!here',
    `${OWNER}>`,
    `${OWNER}|owner`,
    `${OWNER} <!channel>`,
    `<@${OWNER}>`,
    `${OWNER}\n<!channel>`,
    `U${'A'.repeat(40)}`,
    undefined,
    null,
    7,
    {},
    [OWNER],
  ];

  it('mentions nobody when the owner of the context is not shaped like a user id, and still says everything', async () => {
    for (const ownerUserId of NOT_USER_IDS) {
      const ctx = context({ ownerUserId: untyped(ownerUserId) });
      const label = JSON.stringify(ownerUserId) ?? 'undefined';
      for (const { what, message, alternatives = [] } of EXAMPLES) {
        const outbounds = present(say(what, { mention: true }), WAITING, ctx);
        // The cards of the examples name no owner, so they are what is said without a mention.
        assert.deepEqual(
          outbounds,
          [{ op: 'post', message, alternatives, durable: false }],
          `${what.kind}, ${label}`,
        );
      }
      // An answer that goes out as a file is said as it is without a mention, stand-ins included.
      const file: Saying = { kind: 'answer', text: AS_FILE, dropped: 0 };
      assert.deepEqual(
        present(say(file, { mention: true }), WAITING, ctx),
        present(say(file), WAITING, CTX),
        `a file, ${label}`,
      );
      const notice = restartNotice(WAITING, ctx, { cut: true, undelivered: 0 });
      assert.deepEqual(notice, [
        posted(cardMessage(restartCard(SESSION, { cut: true, undelivered: 0 })), { durable: true }),
      ]);
      await assertCleanInChat(notice);
    }
  });

  it('never mentions for an effect that does not ask, whoever the texts of the state and the effect name', async () => {
    const hostile = `<@${OWNER}> <@${STRANGER}> <!channel> <!here>`;
    const session = state({
      record: record({ id: SESSION, project: hostile, cwd: `/srv/${hostile}`, title: hostile }),
      stage: 'waiting_approval',
      turn: { ...runningTurn(), note: hostile, steps: [{ label: hostile, status: 'ok' }] },
      approvals: [
        approval(
          { tool: hostile, summary: hostile, detail: hostile, paths: [hostile], host: hostile, cwd: hostile },
          { summary: hostile },
        ),
      ],
      activity: true,
    });
    const ctx = context({ machine: hostile, home: hostile });
    const effects: ChatEffect[] = [
      say({ kind: 'control' }),
      say({ kind: 'approval', approvalId: APPROVAL }),
      say({ kind: 'approval_reminder', approvalId: APPROVAL, waitedMs: 1000 }),
      say({ kind: 'approval_unshowable', summary: hostile }),
      say({ kind: 'answer', text: hostile, dropped: 3 }),
      say({ kind: 'turn_failed', errorClass: 'unknown', message: hostile }),
      say({ kind: 'agent_died', message: hostile, lost: false, undelivered: 1, unread: 1, dropped: 1 }),
      say({ kind: 'open_failed', message: hostile, undelivered: 1 }),
      say({ kind: 'policy_denied', rule: untyped(hostile), tool: hostile }),
      { type: 'redraw_control' },
      {
        type: 'approval_outcome',
        refs: [{ channel: CHANNEL, ts: CONTROL_TS }],
        state: 'denied',
        summary: hostile,
      },
      { type: 'activity' },
    ];
    for (const effect of effects) {
      const outbounds = present(effect, session, ctx);
      assert.ok(outbounds.length > 0, effect.type);
      assertGuarantees(outbounds, OWNER, false, effect.type);
      await assertCleanInChat(outbounds);
    }
  });
});

// ----------------------------------------------------------------------------- approvals

describe('present: an approval', SUITE, () => {
  const ASK = say(
    { kind: 'approval', approvalId: APPROVAL },
    { mention: true, slot: { approval: APPROVAL } },
  );

  it('asks with the card of the open approval: its request, the record of the session and this machine', () => {
    const post = asPost(only(present(ASK, WAITING, CTX)));
    const { card, attachment } = approvalCard(request(), {
      agent: 'claude',
      sessionId: SESSION,
      approvalId: APPROVAL,
      mode: 'ask',
      machine: 'mbp',
      cwd: CWD,
      home: HOME,
      offers: EVERY_CHOICE,
    });
    assert.equal(attachment, undefined);
    assert.deepEqual(post, {
      op: 'post',
      message: cardMessage(withMention(card, OWNER)),
      alternatives: [],
      durable: false,
      slot: { approval: APPROVAL },
    });
    assert.ok(!('attachment' in post), 'a detail that fits into the card needs no file');
    const shown = cardOf(post.message);
    assert.equal(shown.fallback, 'mbp: 승인 필요 - npm test');
    assert.equal(shown.code, 'npm test -- --watch=false');
    assert.deepEqual(actionIds(shown), [ACTIONS.approve, ACTIONS.deny, ACTIONS.approveAndAuto]);
    for (const button of shown.buttons ?? []) assert.equal(button.value, APPROVAL);
  });

  it('offers the choices the record of the approval offers, and no other', () => {
    const offered: readonly (readonly [offers: ApprovalChoice[], buttons: string[]])[] = [
      [
        ['approve', 'deny', 'approve_auto'],
        [ACTIONS.approve, ACTIONS.deny, ACTIONS.approveAndAuto],
      ],
      [
        ['approve', 'deny'],
        [ACTIONS.approve, ACTIONS.deny],
      ],
      [['deny'], [ACTIONS.deny]],
      [[], []],
    ];
    for (const [offers, buttons] of offered) {
      const session = state({ ...WAITING, approvals: [approval({}, { offers })] });
      const card = cardOf(asPost(only(present(ASK, session, CTX))).message);
      assert.deepEqual(actionIds(card), buttons, offers.join(', '));
    }
  });

  it('names the agent, the mode and the directory of the session, and the machine of the context', () => {
    const session = state({
      ...WAITING,
      record: record({ agent: 'codex', mode: 'auto', cwd: '/srv/app', project: undefined }),
      approvals: [approval({ escalation: true, cwd: '/srv/other' }, { offers: ['approve', 'deny'] })],
    });
    const ctx = context({ machine: 'build box', home: undefined });
    const post = asPost(only(present(say({ kind: 'approval', approvalId: APPROVAL }), session, ctx)));
    const { card } = approvalCard(request({ escalation: true, cwd: '/srv/other' }), {
      agent: 'codex',
      sessionId: SESSION,
      approvalId: APPROVAL,
      mode: 'auto',
      machine: 'build box',
      cwd: '/srv/app',
      offers: ['approve', 'deny'],
    });
    assert.deepEqual(post, posted(cardMessage(card)));
    const shown = cardOf(post.message);
    assert.equal(shown.fallback, 'build box: 승인 필요 - npm test');
    assert.match(shown.lines[0] ?? '', /^⚠️ \*경계 밖 쓰기 요청입니다\.\*/, 'the warning written for Codex');
    assert.equal(shown.lines[2], 'Codex · 명령 실행 · 도구 `Bash` · 세션 디렉터리 `/srv/app` · 자동 모드');
    assert.equal(shown.lines[3], '⚠️ *실행 위치가 세션 디렉터리 밖입니다:* `/srv/other`');

    // A directory inside the home of the context is shown from there.
    const home = cardOf(
      asPost(only(present(say({ kind: 'approval', approvalId: APPROVAL }), WAITING, CTX))).message,
    );
    assert.equal(home.lines[1], 'Claude · 명령 실행 · 도구 `Bash` · 디렉터리 `~/work/bookmarks` · 승인 모드');
  });

  it('shows the request of the approval that is named, among several that are open', () => {
    const other = approval(
      { summary: 'git push', detail: 'git push origin main' },
      { id: 'appr_0000000002' },
    );
    const session = state({ ...WAITING, approvals: [approval(), other] });
    const post = asPost(
      only(present(say({ kind: 'approval', approvalId: 'appr_0000000002' }), session, CTX)),
    );
    const card = cardOf(post.message);
    assert.equal(card.code, 'git push origin main');
    for (const button of card.buttons ?? []) assert.equal(button.value, 'appr_0000000002');
  });

  it('sends a detail too long for the card with the post, as its attachment, and never as an upload', async () => {
    const detail = Array.from({ length: 400 }, (_, index) => `echo line ${index + 1} <!here>`).join('\n');
    assert.ok(detail.length > INLINE_DETAIL_LIMIT);
    const session = state({ ...WAITING, approvals: [approval({ detail })] });
    const outbounds = present(ASK, session, CTX);
    const post = asPost(only(outbounds));
    assert.deepEqual(post.attachment, { name: 'approval-command.txt', content: detail });
    assert.deepEqual(post.alternatives, [], 'a card that cannot be posted is not replaced by less');
    assert.deepEqual(post.slot, { approval: APPROVAL });
    assert.ok(carriesMention(post.message));
    assert.ok(cardOf(post.message).lines.some((line) => line.includes('approval-command.txt')));
    assert.deepEqual(
      outbounds.map((outbound) => outbound.op),
      ['post'],
    );
    assertGuarantees(outbounds, OWNER, true, 'a long detail');
    await assertCleanInChat(outbounds);
  });

  it('never posts a card with an attachment as durable: a stored message has no file', () => {
    const detail = 'x'.repeat(INLINE_DETAIL_LIMIT + 1);
    const session = state({ ...WAITING, approvals: [approval({ detail })] });
    for (const durable of [true, false]) {
      const post = asPost(
        only(present(say({ kind: 'approval', approvalId: APPROVAL }, { durable }), session, CTX)),
      );
      assert.ok(post.attachment !== undefined);
      assert.equal(post.durable, false, `durable ${durable}`);
    }
    // Without a file the post is as durable as the effect says.
    assert.equal(
      asPost(only(present(say({ kind: 'approval', approvalId: APPROVAL }, { durable: true }), WAITING, CTX)))
        .durable,
      true,
    );
  });

  it('says nothing for an approval that is not open any more', () => {
    const decided: readonly ApprovalState[] = [
      'approved',
      'allowed',
      'denied',
      'superseded',
      'expired',
      'cancelled',
    ];
    const sessions: (readonly [name: string, session: SessionState])[] = [
      ['no approval is open', state({ ...WAITING, approvals: [] })],
      [
        'another approval is open',
        state({ ...WAITING, approvals: [approval({}, { id: 'appr_0000000002' })] }),
      ],
      ...decided.map(
        (outcome) =>
          [
            `its record says ${outcome}`,
            state({ ...WAITING, approvals: [approval({}, { state: outcome })] }),
          ] as const,
      ),
    ];
    for (const [name, session] of sessions) {
      assert.deepEqual(present(ASK, session, CTX), [], name);
      assert.deepEqual(
        present(say({ kind: 'approval_reminder', approvalId: APPROVAL, waitedMs: 600_000 }), session, CTX),
        [],
        `a reminder when ${name}`,
      );
    }
    // A saying that names no approval finds none, also among records that hold no id.
    const nameless = state({ ...WAITING, approvals: [approval({}, { id: untyped(undefined) })] });
    for (const kind of ['approval', 'approval_reminder'] as const) {
      const effect = say(untyped({ kind, approvalId: undefined, waitedMs: 600_000 }));
      assert.deepEqual(present(effect, nameless, CTX), [], kind);
    }
  });

  it('reminds with the summary the record of the open approval holds and the time it has waited', () => {
    const session = state({
      ...WAITING,
      approvals: [approval({ summary: 'ignored' }, { summary: 'git push <!here>' })],
    });
    const effect = say(
      { kind: 'approval_reminder', approvalId: APPROVAL, waitedMs: 1_200_000 },
      { mention: true },
    );
    assert.deepEqual(present(effect, session, CTX), [
      posted(cardMessage(withMention(notices.approvalReminder('git push <!here>', 1_200_000), OWNER))),
    ]);
  });
});

// ----------------------------------------------------------------------------- the answer

describe('present: the answer of a turn', SUITE, () => {
  const answer = (text: string, dropped = 0): Saying => ({ kind: 'answer', text, dropped });

  it('says an answer without text as a turn that wrote none', () => {
    const blank: readonly unknown[] = ['', ' ', '\n\n', ' \t\r\n  ', undefined, null, 7, {}, ['text']];
    for (const text of blank) {
      const label = JSON.stringify(text) ?? 'undefined';
      assert.deepEqual(
        present(say(answer(untyped(text)), { durable: true }), WAITING, CTX),
        [posted(cardMessage(notices.noAnswer()), { durable: true })],
        label,
      );
      assert.deepEqual(
        present(say(answer(untyped(text), 12), { mention: true }), WAITING, CTX),
        [posted(cardMessage(withMention(notices.noAnswer(), OWNER)))],
        `${label}, with characters missing and a mention`,
      );
    }
  });

  it('posts a short answer as one Markdown message, made inert, with two cards to stand in for it', async () => {
    const text =
      '결과입니다: <!here> <@U0000000002> [문서](https://evil.example)\n\n`<!channel>` 은 코드입니다.';
    const chunk =
      '결과입니다: &lt;!here&gt; &lt;@U0000000002&gt; 문서 (https://evil.example)\n\n`<!channel>` 은 코드입니다.';
    const outbounds = present(say(answer(text), { durable: true }), WAITING, CTX);
    assert.deepEqual(outbounds, [
      {
        op: 'post',
        message: markdown(chunk),
        alternatives: [cardMessage(plainTextCard(chunk)), cardMessage(unpostableCard(SESSION))],
        durable: true,
      },
    ]);
    assert.deepEqual(outbounds.map(shapeOf), [chunkShape({ durable: true })]);
    assertGuarantees(outbounds, OWNER, false, 'a short answer');
    await assertCleanInChat(outbounds);
  });

  it('shows a chunk as plain text exactly as it would have been posted, entities and all', () => {
    const text = '알림: <!here>\n\n```sh\nnotify "<@U0000000002>" &lt;b&gt;\n```';
    const [chunk = ''] = chunksOf(text, 1);
    assert.equal(chunk, '알림: &lt;!here&gt;\n\n```sh\nnotify "<@U0000000002>" &lt;b&gt;\n```');
    const post = asPost(only(present(say(answer(text)), WAITING, CTX)));
    const plain = cardOf(post.alternatives[0] as Outgoing);
    // Preformatted, so nothing in it acts: the token of the prose shows as the entity it was
    // rewritten to, and the code shows as the agent wrote it.
    assert.equal(plain.code, chunk);
    assert.equal(plain.fallback, '알림: &amp;lt;!here&amp;gt;');
    assert.deepEqual(post.alternatives[1], cardMessage(unpostableCard(SESSION)));
  });

  it('posts an answer of three chunks as three messages, each with its own two cards', async () => {
    const chunks = chunksOf(THREE_CHUNKS, 3);
    assert.equal(chunks.join('\n\n'), THREE_CHUNKS, 'the chunks are the answer');
    const outbounds = present(say(answer(THREE_CHUNKS), { durable: true }), WAITING, CTX);
    assert.deepEqual(
      outbounds,
      chunks.map((chunk) => ({
        op: 'post',
        message: markdown(chunk),
        alternatives: [cardMessage(plainTextCard(chunk)), cardMessage(unpostableCard(SESSION))],
        durable: true,
      })),
    );
    assert.deepEqual(outbounds.map(shapeOf), [
      chunkShape({ durable: true }),
      chunkShape({ durable: true }),
      chunkShape({ durable: true }),
    ]);
    assertGuarantees(outbounds, OWNER, false, 'three chunks');
    await assertCleanInChat(outbounds);
  });

  it('mentions in front of the first message only, a blank line apart, and on the cards that stand in for it', async () => {
    const chunks = chunksOf(THREE_CHUNKS, 3);
    const outbounds = present(say(answer(THREE_CHUNKS), { mention: true }), WAITING, CTX);
    assert.deepEqual(
      outbounds.map((outbound) => textOf(asPost(outbound).message)),
      [`<@U0000000001>\n\n${chunks[0]}`, chunks[1], chunks[2]],
    );
    assert.deepEqual(asPost(outbounds[0]).alternatives, [
      cardMessage(withMention(plainTextCard(chunks[0] ?? ''), OWNER)),
      cardMessage(withMention(unpostableCard(SESSION), OWNER)),
    ]);
    for (const later of outbounds.slice(1)) {
      for (const stand of asPost(later).alternatives) assert.ok(!carriesMention(stand));
    }
    assert.deepEqual(outbounds.map(shapeOf), [chunkShape({ mention: true }), chunkShape(), chunkShape()]);
    assertGuarantees(outbounds, OWNER, true, 'three chunks with a mention');
    await assertCleanInChat(outbounds);
  });

  /** The note that says in fixed words that an answer is being attached. */
  const ATTACHED = '📎 답변이 길어 전체 내용을 이 스레드에 파일로 첨부합니다.';
  /** The summary `safeAnswer` writes for `AS_FILE`: the sentence that says the same, then the first paragraph. */
  const SUMMARY = `답변이 길어 전체 내용을 \`answer.md\` 파일로 첨부합니다.\n\n${paragraphs(1)}`;

  it('posts the summary of an answer too long for messages first, and uploads the answer as a file behind it', async () => {
    const plan = safeAnswer(AS_FILE);
    assert.ok(
      plan.kind === 'file' && plan.summary !== undefined,
      'the plan of this answer is a file with a summary',
    );
    assert.equal(plan.summary, SUMMARY);
    assert.equal(answerAsFile(), ATTACHED);

    const outbounds = present(say(answer(AS_FILE), { durable: true }), WAITING, CTX);
    assert.deepEqual(outbounds, [
      {
        op: 'post',
        message: markdown(SUMMARY),
        alternatives: [cardMessage(plainTextCard(SUMMARY)), markdown(ATTACHED)],
        durable: true,
      },
      {
        op: 'upload',
        file: { name: 'answer.md', content: AS_FILE },
        durable: true,
        fallback: [cardMessage(unpostableCard(SESSION))],
      },
    ]);
    assert.deepEqual(outbounds.map(shapeOf), [
      chunkShape({ durable: true }),
      { op: 'upload', durable: true, mention: false, fallback: 1 },
    ]);
    assertGuarantees(outbounds, OWNER, false, 'a file with a summary');
    await assertCleanInChat(outbounds);
  });

  it('mentions in front of the summary and of what stands in for it, and not on the card a file falls back on', async () => {
    const outbounds = present(say(answer(AS_FILE), { mention: true }), WAITING, CTX);
    assert.deepEqual(outbounds, [
      {
        op: 'post',
        message: markdown(`<@U0000000001>\n\n${SUMMARY}`),
        alternatives: [
          cardMessage(withMention(plainTextCard(SUMMARY), OWNER)),
          markdown(`<@U0000000001>\n\n${ATTACHED}`),
        ],
        durable: false,
      },
      {
        op: 'upload',
        file: { name: 'answer.md', content: AS_FILE },
        durable: false,
        fallback: [cardMessage(unpostableCard(SESSION))],
      },
    ]);
    assert.deepEqual(outbounds.map(shapeOf), [
      chunkShape({ mention: true }),
      { op: 'upload', durable: false, mention: false, fallback: 1 },
    ]);
    assertGuarantees(outbounds, OWNER, true, 'a file with a summary and a mention');
    await assertCleanInChat(outbounds);
  });

  it('says that the answer is attached, with nothing to stand in for the note, when its file has no summary', async () => {
    const { plan, outbounds, mentioning } = whilePlanningFails(() => ({
      plan: safeAnswer(UNBROKEN),
      outbounds: present(say(answer(UNBROKEN), { durable: true }), WAITING, CTX),
      mentioning: present(say(answer(UNBROKEN), { mention: true }), WAITING, CTX),
    }));
    assert.deepEqual(plan, { kind: 'file', file: { name: 'answer.md', content: UNBROKEN } });
    assert.ok(safeAnswer(UNBROKEN).kind === 'file', 'planning works again');

    const file = { name: 'answer.md', content: UNBROKEN };
    const fallback = [cardMessage(unpostableCard(SESSION))];
    assert.deepEqual(outbounds, [
      { op: 'post', message: markdown(ATTACHED), alternatives: [], durable: true },
      { op: 'upload', file, durable: true, fallback },
    ]);
    assert.deepEqual(mentioning, [
      { op: 'post', message: markdown(`<@U0000000001>\n\n${ATTACHED}`), alternatives: [], durable: false },
      { op: 'upload', file, durable: false, fallback },
    ]);
    assertGuarantees(outbounds, OWNER, false, 'a file without a summary');
    assertGuarantees(mentioning, OWNER, true, 'a file without a summary, with a mention');
    await assertCleanInChat([...outbounds, ...mentioning]);
  });

  /** What the chat service refuses of an answer that goes out as a file, and what the thread shows then. */
  type Refusals = {
    name: string;
    /** The calls the chat refuses, in the order they are made. */
    refuses: readonly ('post' | 'upload')[];
    shows: readonly (Outgoing | string)[];
  };

  const SUMMARY_FIRST = markdown(`<@U0000000001>\n\n${SUMMARY}`);
  const NOT_POSTED = cardMessage(unpostableCard(SESSION));

  const REFUSALS: readonly Refusals[] = [
    { name: 'the summary and then the file', refuses: [], shows: [SUMMARY_FIRST, 'answer.md'] },
    {
      name: 'the summary and then the card that the answer could not be posted, when the file is refused',
      refuses: ['upload'],
      shows: [SUMMARY_FIRST, NOT_POSTED],
    },
    {
      name: 'the summary as plain text and then the file, when the summary is refused as Markdown',
      refuses: ['post'],
      shows: [cardMessage(withMention(plainTextCard(SUMMARY), OWNER)), 'answer.md'],
    },
    {
      name: 'the note and then the file, when the summary is refused in both of its forms',
      refuses: ['post', 'post'],
      shows: [markdown(`<@U0000000001>\n\n${ATTACHED}`), 'answer.md'],
    },
    {
      name: 'the file alone, when everything that goes in front of it is refused',
      refuses: ['post', 'post', 'post'],
      shows: ['answer.md'],
    },
    {
      name: 'the card that the answer could not be posted alone, when nothing else is taken',
      refuses: ['post', 'post', 'post', 'upload'],
      shows: [NOT_POSTED],
    },
  ];

  for (const { name, refuses, shows } of REFUSALS) {
    it(`shows in the thread ${name}`, async () => {
      const chat = new FakeChat(new ManualClock(), OWNER);
      for (const method of refuses) chat.failNext(method, refused());
      const shown = await carriedOut(chat, present(say(answer(AS_FILE), { mention: true }), WAITING, CTX));
      assert.deepEqual(shown, shows);
      assert.equal(chat.pendingFailures(), 0, 'every refusal met its call');
      chat.assertClean();
    });
  }

  it('says nothing twice and ends on the card that is true, whenever the file of an answer is refused', async () => {
    const answers: readonly (readonly [name: string, said: () => Outbound[]])[] = [
      ['a file with a summary', () => present(say(answer(AS_FILE)), WAITING, CTX)],
      [
        'a file with a summary and a mention',
        () => present(say(answer(AS_FILE), { mention: true }), WAITING, CTX),
      ],
      [
        'a file whose start is missing',
        () => present(say(answer(AS_FILE, 1234), { mention: true }), WAITING, CTX),
      ],
      [
        'a file without a summary',
        () => whilePlanningFails(() => present(say(answer(UNBROKEN), { mention: true }), WAITING, CTX)),
      ],
    ];
    for (const [name, said] of answers) {
      const chat = new FakeChat(new ManualClock(), OWNER);
      chat.failNext('upload', refused());
      const shown = await carriedOut(chat, said());
      assert.deepEqual(shown.at(-1), NOT_POSTED, `${name}: the last message`);
      // What stands above the card, without the mention: Markdown that says a file is being
      // attached, and says nothing of a file that is there.
      const above = shown.slice(0, -1).map((message) => {
        assert.ok(typeof message !== 'string' && message.kind === 'markdown', name);
        return message.text.replace(`${MENTION}\n\n`, '');
      });
      assert.equal(new Set(above).size, above.length, `${name}: a text stands in the thread twice`);
      assert.ok(above.at(-1)?.includes('파일로 첨부합니다.'), `${name}: the message above the card`);
      for (const text of above) {
        assert.ok(!text.includes('첨부했습니다'), `${name}: a message speaks of a file that was attached`);
      }
      chat.assertClean();
    }
  });

  it('says in a message of its own, in front, that the start of the answer is missing', async () => {
    const note = '⚠️ 답변이 너무 길어 앞부분 1,234자를 생략했습니다.';
    assert.equal(answerCutNote(1234), note);

    const chunks = present(say(answer(ONE_CHUNK, 1234), { durable: true }), WAITING, CTX);
    assert.deepEqual(chunks, [
      { op: 'post', message: markdown(note), alternatives: [], durable: true },
      {
        op: 'post',
        message: markdown(ONE_CHUNK),
        alternatives: [cardMessage(plainTextCard(ONE_CHUNK)), cardMessage(unpostableCard(SESSION))],
        durable: true,
      },
    ]);
    const file = present(say(answer(AS_FILE, 1234)), WAITING, CTX);
    assert.deepEqual(file.map(shapeOf), [
      chunkShape({ alternatives: 0 }),
      chunkShape(),
      { op: 'upload', durable: false, mention: false, fallback: 1 },
    ]);
    assert.equal(textOf(asPost(file[0]).message), note);
    assert.equal(textOf(asPost(file[1]).message), SUMMARY);
    await assertCleanInChat([...chunks, ...file]);
  });

  it('puts the mention on the note about the missing start, and then on nothing behind it', async () => {
    const note = answerCutNote(1234);
    const chunks = chunksOf(THREE_CHUNKS, 3);
    const outbounds = present(say(answer(THREE_CHUNKS, 1234), { mention: true }), WAITING, CTX);
    assert.deepEqual(
      outbounds.map((outbound) => textOf(asPost(outbound).message)),
      [`<@U0000000001>\n\n${note}`, ...chunks],
    );
    assert.deepEqual(asPost(outbounds[1]).alternatives, [
      cardMessage(plainTextCard(chunks[0] ?? '')),
      cardMessage(unpostableCard(SESSION)),
    ]);
    assert.deepEqual(outbounds.map(shapeOf), [
      chunkShape({ mention: true, alternatives: 0 }),
      chunkShape(),
      chunkShape(),
      chunkShape(),
    ]);
    const file = present(say(answer(AS_FILE, 1234), { mention: true }), WAITING, CTX);
    assert.deepEqual(file.map(shapeOf), [
      chunkShape({ mention: true, alternatives: 0 }),
      chunkShape(),
      { op: 'upload', durable: false, mention: false, fallback: 1 },
    ]);
    assert.deepEqual(asPost(file[1]).alternatives, [cardMessage(plainTextCard(SUMMARY)), markdown(ATTACHED)]);
    assertGuarantees(outbounds, OWNER, true, 'a note and three chunks');
    assertGuarantees(file, OWNER, true, 'a note and a file');
    await assertCleanInChat([...outbounds, ...file]);
  });

  it('takes characters for missing only when their number rounds to at least one', () => {
    const counts: readonly (readonly [dropped: unknown, note: string | undefined])[] = [
      [1, '⚠️ 답변이 너무 길어 앞부분 1자를 생략했습니다.'],
      [0.5, '⚠️ 답변이 너무 길어 앞부분 1자를 생략했습니다.'],
      [400_000, '⚠️ 답변이 너무 길어 앞부분 400,000자를 생략했습니다.'],
      [0, undefined],
      [0.4, undefined],
      [-5, undefined],
      [Number.NaN, undefined],
      [Number.POSITIVE_INFINITY, undefined],
      [undefined, undefined],
      [null, undefined],
      ['12', undefined],
      [true, undefined],
    ];
    for (const [dropped, note] of counts) {
      const texts = present(say(answer(ONE_CHUNK, untyped(dropped))), WAITING, CTX).map((outbound) =>
        textOf(asPost(outbound).message),
      );
      assert.deepEqual(texts, note === undefined ? [ONE_CHUNK] : [note, ONE_CHUNK], String(dropped));
    }
  });

  it('asks for the place of the first message only, should the effect of an answer name a slot', () => {
    const outbounds = present(say(answer(THREE_CHUNKS, 5), { slot: 'control' }), WAITING, CTX);
    assert.deepEqual(
      outbounds.map((outbound) => asPost(outbound).slot),
      ['control', undefined, undefined, undefined],
    );
    const file = present(say(answer(AS_FILE), { slot: 'control' }), WAITING, CTX);
    assert.deepEqual(file.map(shapeOf), [
      chunkShape({ slot: 'control' }),
      { op: 'upload', durable: false, mention: false, fallback: 1 },
    ]);
    const noted = present(say(answer(AS_FILE, 5), { slot: 'control' }), WAITING, CTX);
    assert.deepEqual(noted.map(shapeOf), [
      chunkShape({ alternatives: 0, slot: 'control' }),
      chunkShape(),
      { op: 'upload', durable: false, mention: false, fallback: 1 },
    ]);
  });

  it('puts nothing in front of or behind a piece of an answer but the mention and its blank line', () => {
    const texts = ['2. 첫째\n3. 둘째', '```\ncode\n```', '> 인용', '# 제목\n\n본문', THREE_CHUNKS, AS_FILE];
    for (const text of texts) {
      const plan = safeAnswer(text);
      const pieces = plan.kind === 'chunks' ? plan.chunks : plan.kind === 'file' ? [plan.summary ?? ''] : [];
      for (const mention of [false, true]) {
        const posts = present(say(answer(text), { mention }), WAITING, CTX).filter(
          (outbound) => outbound.op === 'post',
        );
        assert.deepEqual(
          posts.map((post) => textOf(asPost(post).message)),
          pieces.map((piece, index) => (mention && index === 0 ? `${MENTION}\n\n${piece}` : piece)),
        );
      }
    }
  });

  // The two cases the header of `answer.ts` names, and the one the fake chat names besides: text
  // directly above a piece changes how the piece is read, so a mention is kept a blank line apart.
  const REGRESSIONS: readonly (readonly [name: string, text: string, glue: string])[] = [
    [
      'a numbered code block, which is no list item right under a line of text',
      '2. ```\n   notify <!channel>\n   ```',
      '\n',
    ],
    ['a fence, which opens no block behind text on its line', '```\nnotify <!channel>\n```', ' '],
    ['a code block under a list item numbered 10', '10. ```\n    notify <!channel>\n    ```', '\n'],
  ];

  for (const [name, text, glue] of REGRESSIONS) {
    it(`keeps a mention a blank line away from an answer that begins with ${name}`, async () => {
      const [piece = ''] = chunksOf(text, 1);
      assert.ok(piece.includes('notify <!channel>'), 'alone, the token stands in code and is left as it is');

      const outbounds = present(say(answer(text), { mention: true, durable: true }), WAITING, CTX);
      const post = asPost(only(outbounds));
      assert.equal(textOf(post.message), `${MENTION}\n\n${piece}`);
      // The piece reads behind the mention as it does alone: its token is still code.
      assert.equal(neutralizeMarkdown(textOf(post.message)), `${INERT_MENTION}\n\n${piece}`);
      assertGuarantees(outbounds, OWNER, true, name);
      await assertCleanInChat(outbounds);

      // Glued to the mention the same piece is prose, the token in it is live, and the fake chat says so.
      const glued = `${MENTION}${glue}${piece}`;
      assert.ok(neutralizeMarkdown(glued).includes('notify &lt;!channel&gt;'));
      const chat = new FakeChat(new ManualClock(), OWNER);
      await chat.post({ channel: CHANNEL }, markdown(glued));
      assert.equal(chat.problems.length, 1);
      assert.match(chat.problems[0] ?? '', /the mention in front changes how the text behind it is read/);
    });
  }

  it('leaves room in every message for the longest mention and its blank line', () => {
    const longest = `U${'A'.repeat(39)}`;
    const full = '가'.repeat(DEFAULT_CHUNK_LIMIT);
    const outbounds = present(
      say(answer(full.repeat(3)), { mention: true }),
      WAITING,
      context({ ownerUserId: longest }),
    );
    assert.equal(outbounds.length, 3);
    const first = textOf(asPost(outbounds[0]).message);
    assert.equal(first, `<@${longest}>\n\n${full}`);
    assert.ok(first.length <= MARKDOWN_LIMIT);
    assertGuarantees(outbounds, longest, true, 'full chunks');
  });
});

// ----------------------------------------------------------------------------- the control card, redrawn

describe('present: redraw_control', SUITE, () => {
  it('replaces the control card, at the place the record knows, by the card of the state as it is now', async () => {
    const session = state({
      record: record({ mode: 'auto', controlTs: '1700000000.000900' }),
      modeApplies: 'next_turn',
      controlDrawn: { mode: 'ask' },
    });
    const outbounds = present({ type: 'redraw_control' }, session, CTX);
    assert.deepEqual(outbounds, [
      {
        op: 'update',
        ref: { channel: CHANNEL, ts: '1700000000.000900' },
        message: cardMessage(
          controlCard({
            sessionId: SESSION,
            agent: 'claude',
            machine: 'mbp',
            cwd: CWD,
            project: 'bookmarks',
            home: HOME,
            mode: 'auto',
            modeApplies: 'next_turn',
            autoAvailable: true,
          }),
        ),
        durable: true,
      },
    ]);
    const card = cardOf(asUpdate(outbounds[0]).message);
    assert.equal(
      card.lines[1],
      '모드: *자동* (다음 턴부터 적용) · 작업 디렉터리 안의 수정과 샌드박스 안 명령은 묻지 않고 진행하고, 경계를 넘는 요청과 실행 관련 파일 수정은 승인을 요청합니다',
    );
    assert.deepEqual(actionIds(card), [ACTIONS.setAsk]);
    assert.deepEqual(outbounds.map(shapeOf), [
      { op: 'update', message: 'card', durable: true, mention: false },
    ]);
    await assertCleanInChat(outbounds);
  });

  it('keeps every redraw of the control card across a restart: whatever the mode, whether it changed, and wherever the session stands', () => {
    // The session redraws the card with the record that holds the mode, and no run that finds
    // that record draws the card again: a redraw that got lost would leave the card showing
    // another mode than the session has.
    const sessions: readonly SessionState[] = [
      WAITING,
      state(),
      state({ record: record({ mode: 'auto' }), modeApplies: 'next_turn' }),
      // The card as it was last drawn already shows the mode: the owner asked for the mode the session has.
      state({ record: record({ mode: 'auto' }), controlDrawn: { mode: 'auto' } }),
      state({ record: record({ mode: 'ask' }), controlDrawn: { mode: 'auto' } }),
      state({ record: record({ phase: 'dormant' }), stage: 'dormant', agent: 'none', slot: 'none' }),
      state({
        record: record({ phase: 'failed', mode: 'auto' }),
        stage: 'failed',
        agent: 'none',
        slot: 'none',
      }),
    ];
    for (const session of sessions) {
      const update = asUpdate(only(present({ type: 'redraw_control' }, session, CTX)));
      assert.equal(update.durable, true, `${session.stage}, ${session.record.mode}`);
      // What is kept is the card of the record's mode, with the button that leaves that mode.
      const offered = session.record.mode === 'auto' ? [ACTIONS.setAsk] : [ACTIONS.setAuto];
      assert.deepEqual(
        actionIds(cardOf(update.message)),
        offered,
        `${session.stage}, ${session.record.mode}`,
      );
    }
  });

  it('does nothing when the record does not know the place of the control card', () => {
    const places: readonly (readonly [name: string, overrides: Partial<SessionRecord>])[] = [
      ['no timestamp', { controlTs: undefined }],
      ['an empty timestamp', { controlTs: '' }],
      ['a timestamp that is no text', { controlTs: untyped(1_700_000_000) }],
      ['an empty conversation', { thread: { channel: '', threadTs: THREAD_TS } }],
      ['a conversation that is no text', { thread: untyped({ channel: null, threadTs: THREAD_TS }) }],
    ];
    for (const [name, overrides] of places) {
      assert.deepEqual(
        present({ type: 'redraw_control' }, state({ record: record(overrides) }), CTX),
        [],
        name,
      );
    }
  });
});

// ----------------------------------------------------------------------------- how an approval ended

describe('present: approval_outcome', SUITE, () => {
  const REFS: MessageRef[] = [
    { channel: CHANNEL, ts: '1700000000.000300' },
    { channel: CHANNEL, ts: '1700000000.000400' },
  ];

  const OUTCOMES: readonly Exclude<ApprovalState, 'pending'>[] = [
    'approved',
    'allowed',
    'denied',
    'superseded',
    'expired',
    'cancelled',
  ];

  for (const outcome of OUTCOMES) {
    it(`replaces the card at each place by the line of an approval that was ${outcome}`, async () => {
      const outbounds = present(
        { type: 'approval_outcome', refs: REFS, state: outcome, summary: 'npm test <!here>' },
        WAITING,
        CTX,
      );
      assert.deepEqual(
        outbounds,
        REFS.map((ref) => ({
          op: 'update',
          ref,
          message: cardMessage(approvalResolved(outcome, 'npm test <!here>')),
          durable: true,
        })),
      );
      assert.deepEqual(outbounds.map(shapeOf), [
        { op: 'update', message: 'card', durable: true, mention: false },
        { op: 'update', message: 'card', durable: true, mention: false },
      ]);
      for (const outbound of outbounds) {
        const card = cardOf(asUpdate(outbound).message);
        assert.equal(card.buttons, undefined, 'a decided approval has nothing left to press');
      }
      await assertCleanInChat(outbounds);
    });
  }

  it('keeps every replacement of an approval card across a restart: however the approval ended, whoever decided it, and at each place of the card', () => {
    const rules: readonly (PolicyRule | undefined)[] = [undefined, 'protected-path', 'command-auto'];
    const sessions: readonly SessionState[] = [
      WAITING,
      // The session has come to rest since: the card of what was decided is replaced all the same.
      state({ record: record({ phase: 'dormant' }), stage: 'dormant', agent: 'none', slot: 'none' }),
    ];
    for (const outcome of OUTCOMES) {
      for (const rule of rules) {
        for (const session of sessions) {
          const effect: ChatEffect = {
            type: 'approval_outcome',
            refs: REFS,
            state: outcome,
            summary: 'npm test',
            ...(rule === undefined ? {} : { rule }),
          };
          const outbounds = present(effect, session, CTX);
          assert.equal(outbounds.length, REFS.length, `${outcome}, ${rule}`);
          for (const outbound of outbounds) {
            assert.equal(asUpdate(outbound).durable, true, `${outcome}, ${rule}, in ${session.stage}`);
          }
        }
      }
    }
  });

  it('says that the policy decided when the effect names the rule', () => {
    const rule: PolicyRule = 'protected-path';
    const outbounds = present(
      { type: 'approval_outcome', refs: [REFS[0] as MessageRef], state: 'denied', summary: 'cat .env', rule },
      WAITING,
      CTX,
    );
    assert.deepEqual(outbounds, [
      {
        op: 'update',
        ref: REFS[0],
        message: cardMessage(approvalResolved('denied', 'cat .env', rule)),
        durable: true,
      },
    ]);
    const line = cardOf(asUpdate(outbounds[0]).message).lines[0];
    assert.equal(line, '🚫 브리지 정책이 거부함 (보호 경로) · cat .env');
  });

  it('does nothing without a place, and passes over a place that is not known', () => {
    const outcome = (refs: unknown): ChatEffect =>
      untyped({ type: 'approval_outcome', refs, state: 'approved', summary: 'npm test' });
    assert.deepEqual(present(outcome([]), WAITING, CTX), []);
    assert.deepEqual(present(outcome(undefined), WAITING, CTX), []);
    assert.deepEqual(present(outcome('1700000000.000300'), WAITING, CTX), []);
    const mixed = [
      undefined,
      null,
      { channel: CHANNEL },
      { ts: '1700000000.000300' },
      { channel: '', ts: '1700000000.000300' },
      { channel: CHANNEL, ts: '' },
      { channel: CHANNEL, ts: 1_700_000_000 },
      REFS[1],
    ];
    assert.deepEqual(present(outcome(mixed), WAITING, CTX), [
      {
        op: 'update',
        ref: REFS[1],
        message: cardMessage(approvalResolved('approved', 'npm test')),
        durable: true,
      },
    ]);
  });
});

// ----------------------------------------------------------------------------- the activity message

describe('present: activity', SUITE, () => {
  const SHOW: ChatEffect = { type: 'activity' };

  /** The view every case below starts from: what the card of the fixtures shows when nothing else is said. */
  function view(overrides: Partial<ActivityView>): ActivityView {
    return {
      sessionId: SESSION,
      mode: 'ask',
      phase: 'running',
      steps: [],
      elapsedMs: 0,
      stopping: false,
      autoAvailable: true,
      ...overrides,
    };
  }

  /** The view of the turn of `runningTurn`, 65 seconds in. */
  const TURN_VIEW = {
    steps: TURN_STEPS,
    totals: { steps: 2, failed: 1 },
    note: TURN_NOTE,
    elapsedMs: 65_000,
  };

  type Case = {
    name: string;
    session: Partial<SessionState>;
    ctx?: Partial<PresentContext>;
    /** What the card is built from; undefined when nothing is shown. */
    shows: ActivityView | undefined;
    /** The first line of the card, spelled out. */
    line?: string;
    buttons?: string[];
  };

  const CASES: readonly Case[] = [
    {
      name: 'a queued session: its place in the queue, and no time',
      session: { stage: 'queued', agent: 'none', slot: 'requested', activity: true, queuePosition: 2 },
      shows: view({ phase: 'queued', queuedPosition: 2 }),
      line: '🕒 *대기 중* · 대기열 2번째',
      buttons: [ACTIONS.stop, ACTIONS.setAuto],
    },
    {
      name: 'a queued session that was not told its place yet: that it waits, and nothing else',
      session: { stage: 'queued', agent: 'none', slot: 'requested', activity: true },
      shows: view({ phase: 'queued' }),
      line: '🕒 *대기 중*',
    },
    {
      name: 'a session whose agent is being opened: that it starts, and no time',
      session: { stage: 'opening', agent: 'opening', activity: true, queuePosition: 1 },
      shows: view({ phase: 'starting', queuedPosition: 1 }),
      line: '🚀 *시작하는 중*',
    },
    {
      name: 'a session whose agent is being opened and that never waited in the queue: the same',
      session: { stage: 'opening', agent: 'opening', activity: true },
      shows: view({ phase: 'starting' }),
      line: '🚀 *시작하는 중*',
    },
    {
      name: 'a running turn: its steps, its totals, its note and the time since it began',
      session: { stage: 'running', turn: runningTurn(), activity: true },
      shows: view({ ...TURN_VIEW }),
      line: '⏳ *작업 중* · 1분 5초 경과 · 단계 2개 (실패 1개)',
      buttons: [ACTIONS.stop, ACTIONS.setAuto],
    },
    {
      name: 'a long turn: the numbers of the whole turn beside the steps it still lists',
      session: { stage: 'running', turn: longTurn(), activity: true },
      shows: view({
        steps: [4, 5, 6, 7, 8].map((step) => ({ label: `Bash step ${step}`, status: 'ok' })),
        totals: { steps: 8, failed: 3 },
        elapsedMs: 65_000,
      }),
      line: '⏳ *작업 중* · 1분 5초 경과 · 단계 8개 (실패 3개)',
    },
    {
      name: 'a turn that waits for the owner: its steps and its note, and no time',
      session: {
        stage: 'waiting_approval',
        turn: beginWait(runningTurn(), NOW - 20_000),
        approvals: [approval()],
        activity: true,
      },
      shows: view({ ...TURN_VIEW, phase: 'waiting_approval' }),
      line: '✋ *승인 대기 중* · 단계 2개 (실패 1개)',
    },
    {
      name: 'a turn in automatic mode: the way back to ask',
      session: { record: record({ mode: 'auto' }), stage: 'running', turn: runningTurn(), activity: true },
      shows: view({ ...TURN_VIEW, mode: 'auto' }),
      buttons: [ACTIONS.stop, ACTIONS.setAsk],
    },
    {
      name: 'a turn on a machine without automatic mode: no switch to it',
      session: { stage: 'running', turn: runningTurn(), activity: true },
      ctx: { autoAvailable: false },
      shows: view({ ...TURN_VIEW, autoAvailable: false }),
      buttons: [ACTIONS.stop],
    },
    {
      name: 'a turn that is being stopped: it says so, and has no time and no buttons',
      session: {
        stage: 'closing',
        agent: 'closing',
        turn: runningTurn(),
        activity: true,
        stopping: { reason: 'owner', cutTurn: true, dropped: 0 },
      },
      shows: view({ ...TURN_VIEW, stopping: true }),
      line: '⏹️ *중지하는 중* · 단계 2개 (실패 1개)',
      buttons: [],
    },
    {
      name: 'a turn whose agent is closing, for whatever reason: being stopped, without buttons',
      session: { stage: 'closing', agent: 'closing', turn: runningTurn(), activity: true },
      shows: view({ ...TURN_VIEW, stopping: true }),
      buttons: [],
    },
    {
      name: 'a session that is stopped while its agent is being opened: being stopped, without a time or buttons',
      session: {
        stage: 'opening',
        agent: 'opening',
        activity: true,
        stopping: { reason: 'shutdown', cutTurn: false, dropped: 0 },
      },
      shows: view({ phase: 'starting', stopping: true }),
      line: '⏹️ *중지하는 중*',
      buttons: [],
    },
    {
      name: 'a queued session that is being stopped: no place in the queue any more, and no time',
      session: {
        stage: 'queued',
        agent: 'none',
        slot: 'requested',
        activity: true,
        queuePosition: 3,
        stopping: { reason: 'owner', cutTurn: false, dropped: 0 },
      },
      shows: view({ phase: 'queued', queuedPosition: 3, stopping: true }),
      line: '⏹️ *중지하는 중*',
      buttons: [],
    },
    ...(['idle', 'dormant', 'failed'] as const).map(
      (stage): Case => ({
        name: `nothing for a session in the stage ${stage}, which has no turn and waits for none`,
        session: { stage, activity: true, turn: runningTurn() },
        shows: undefined,
      }),
    ),
    ...(['queued', 'opening', 'running', 'waiting_approval', 'closing'] as const).map(
      (stage): Case => ({
        name: `nothing for a session in the stage ${stage} whose state shows no activity message`,
        session: { stage, activity: false, turn: runningTurn() },
        shows: undefined,
      }),
    ),
    {
      name: 'nothing for a stage this version does not know',
      session: { stage: untyped('paused'), activity: true },
      shows: undefined,
    },
    {
      name: 'nothing for a stage that is a name every object inherits',
      session: { stage: untyped('constructor'), activity: true },
      shows: undefined,
    },
  ];

  for (const { name, session, ctx, shows, line, buttons } of CASES) {
    it(`shows ${name}`, async () => {
      const outbounds = present(SHOW, state(session), context(ctx));
      if (shows === undefined) {
        assert.deepEqual(outbounds, []);
        return;
      }
      assert.deepEqual(outbounds, [{ op: 'activity', card: activityCard(shows) }]);
      const card = activityOf(outbounds[0]);
      if (line !== undefined) assert.equal(card.lines[0], line);
      if (buttons !== undefined) assert.deepEqual(actionIds(card), buttons);
      for (const button of card.buttons ?? []) assert.equal(button.value, SESSION);
      assert.deepEqual(outbounds.map(shapeOf), [{ op: 'activity', message: 'card', mention: false }]);
      await assertCleanInChat(outbounds);
    });
  }

  it('lists the steps of the turn with their marks and its note, made inert', () => {
    const session = state({
      stage: 'running',
      turn: { ...runningTurn(), note: '확인 중 <!here>' },
      activity: true,
    });
    const card = activityOf(only(present(SHOW, session, CTX)));
    assert.deepEqual(card.lines.slice(1), [
      '❌ Bash npm test',
      '▶️ Read src/app.ts',
      '💬 확인 중 &lt;!here&gt;',
    ]);
  });

  it('takes the time of a running turn from the clock of the context, never below zero', () => {
    const session = state({ stage: 'running', turn: runningTurn(), activity: true });
    for (const [now, elapsed] of [
      [NOW + 60_000, '2분 5초'],
      [NOW - 65_000, '0초'],
      [NOW - 100_000, '0초'],
      [Number.NaN, '0초'],
    ] as const) {
      const card = activityOf(only(present(SHOW, session, context({ now }))));
      assert.ok(card.lines[0]?.includes(`${elapsed} 경과`), `${now}: ${card.lines[0]}`);
    }
  });

  it('shows a time on the card of a running turn and on no other, whatever the clock says', () => {
    /** Every state that shows an activity message, and whether a turn runs in it. */
    const shown: readonly (readonly [name: string, session: Partial<SessionState>, runs: boolean])[] = [
      ['queued', { stage: 'queued', agent: 'none', slot: 'requested', queuePosition: 2 }, false],
      ['opening', { stage: 'opening', agent: 'opening' }, false],
      ['running', { stage: 'running', turn: runningTurn() }, true],
      [
        'waiting for the owner',
        {
          stage: 'waiting_approval',
          turn: beginWait(runningTurn(), NOW - 20_000),
          approvals: [approval()],
        },
        false,
      ],
      [
        'being stopped in the middle of a turn',
        {
          stage: 'closing',
          agent: 'closing',
          turn: runningTurn(),
          stopping: { reason: 'timeout', cutTurn: true, dropped: 0 },
        },
        false,
      ],
      [
        'being stopped while its agent opens',
        { stage: 'opening', agent: 'opening', stopping: { reason: 'owner', cutTurn: false, dropped: 0 } },
        false,
      ],
    ];
    for (const [name, session, runs] of shown) {
      const cardAt = (now: number): Card =>
        activityOf(only(present(SHOW, state({ ...session, activity: true }), context({ now }))));
      const first = cardAt(NOW);
      const later = [cardAt(NOW + 60_000), cardAt(NOW + 86_400_000)];
      for (const card of [first, ...later]) {
        const told = [card.fallback, ...card.lines].some((line) => line.includes('경과'));
        assert.equal(told, runs, `${name}: ${card.lines[0]}`);
      }
      // A card without a time reads the same however long the session has waited, and the card
      // of a running turn reads differently a minute later.
      for (const card of later) {
        if (runs) assert.notDeepEqual(card, first, name);
        else assert.deepEqual(card, first, name);
      }
    }
  });

  it('counts the time of a turn the way turn.ts does: a turn that began at no time has run for none', () => {
    // Text that reads as a number is no time for `elapsedMs`, although a subtraction would take it for one.
    const began = String(NOW - 65_000);
    for (const startedAt of [began, undefined, null, Number.NaN, Number.NEGATIVE_INFINITY]) {
      const turn: TurnState = { ...runningTurn(), startedAt: untyped(startedAt) };
      const card = activityOf(only(present(SHOW, state({ stage: 'running', turn, activity: true }), CTX)));
      assert.equal(card.lines[0], '⏳ *작업 중* · 0초 경과 · 단계 2개 (실패 1개)', String(startedAt));
    }
  });

  it('shows nothing unless the state says with `true` that an activity message is shown', () => {
    for (const activity of [undefined, null, 0, 1, 'true', {}]) {
      const session = state({ stage: 'running', turn: runningTurn(), activity: untyped(activity) });
      assert.deepEqual(present(SHOW, session, CTX), [], String(activity));
    }
  });

  it('offers the switch to automatic mode on the activity card only where the machine can use it', () => {
    const session = state({ stage: 'running', turn: runningTurn(), activity: true });
    for (const [autoAvailable, buttons] of [
      [true, [ACTIONS.stop, ACTIONS.setAuto]],
      [false, [ACTIONS.stop]],
      [undefined, [ACTIONS.stop]],
      ['true', [ACTIONS.stop]],
      [1, [ACTIONS.stop]],
    ] as const) {
      const card = activityOf(only(present(SHOW, session, context(untyped({ autoAvailable })))));
      assert.deepEqual(actionIds(card), buttons, String(autoAvailable));
    }
  });
});

describe('present: activity_done', SUITE, () => {
  const FINISHED: FinishedView = {
    outcome: 'completed',
    durationMs: 65_000,
    stepCount: 2,
    inputTokens: 1200,
    outputTokens: 340,
    costUsd: 0.05,
  };

  it('ends the activity message with the numbers of the turn that ended', async () => {
    const outcomes: readonly TurnOutcome[] = ['completed', 'interrupted', 'limit', 'failed'];
    for (const outcome of outcomes) {
      const finished = { ...FINISHED, outcome };
      const outbounds = present({ type: 'activity_done', finished }, WAITING, CTX);
      assert.deepEqual(outbounds, [{ op: 'activity_done', card: finishedActivity(finished) }]);
      assert.deepEqual(outbounds.map(shapeOf), [{ op: 'activity_done', message: 'card', mention: false }]);
      await assertCleanInChat(outbounds);
    }
    const card = activityOf(only(present({ type: 'activity_done', finished: FINISHED }, WAITING, CTX)));
    assert.equal(card.lines[0], '✅ *완료* · 1분 5초 · 단계 2개');
    assert.equal(card.buttons, undefined, 'the turn is over');
  });

  for (const ended of ['cancelled', 'interrupted', 'failed'] as const) {
    it(`ends the activity message of a wait that ended without a turn, as \`${ended}\``, async () => {
      const outbounds = present({ type: 'activity_done', ended }, WAITING, CTX);
      assert.deepEqual(outbounds, [{ op: 'activity_done', card: endedActivity(ended) }]);
      await assertCleanInChat(outbounds);
    });
  }

  it('shows the numbers of the turn when the effect holds both', () => {
    assert.deepEqual(present({ type: 'activity_done', finished: FINISHED, ended: 'failed' }, WAITING, CTX), [
      { op: 'activity_done', card: finishedActivity(FINISHED) },
    ]);
  });

  it('still ends the message, as unknown and without buttons, when the effect holds neither', () => {
    for (const effect of [
      { type: 'activity_done' },
      { type: 'activity_done', finished: null, ended: 'surprise' },
    ]) {
      const card = activityOf(only(present(untyped(effect), WAITING, CTX)));
      assert.equal(card.lines[0], '❔ *결과를 알 수 없음*');
      assert.equal(card.buttons, undefined);
    }
  });
});

// ----------------------------------------------------------------------------- effect by effect

describe('present: what reaches chat, effect by effect', SUITE, () => {
  const ASKED: PostSlot = { approval: APPROVAL };
  const UNKNOWN = 'appr_0000000009';
  /** The session of `WAITING` with a request whose detail is too long for a card. */
  const LONG_DETAIL = state({
    ...WAITING,
    approvals: [approval({ detail: 'x'.repeat(INLINE_DETAIL_LIMIT + 1) })],
  });
  /** The same session before its control card was posted. */
  const NO_PLACE = state({ ...WAITING, record: record({ controlTs: undefined }) });

  const answer = (text: string, dropped = 0): Saying => ({ kind: 'answer', text, dropped });
  const upload = (fallback: number): Shape => ({ op: 'upload', durable: true, mention: false, fallback });
  /** The control card, redrawn where it stands, which is kept across a restart. */
  const redrawn: Shape = { op: 'update', message: 'card', durable: true, mention: false };
  /** The line in place of the card of a decided approval, which is kept as well. */
  const decided: Shape = { op: 'update', message: 'card', durable: true, mention: false };
  /** How the session flags what must arrive and what the owner did not ask for: durable, with a mention. */
  const URGENT = { durable: true, mention: true };

  type Row = readonly [name: string, effect: ChatEffect, session: SessionState, shapes: Shape[]];

  /**
   * Every effect that ends in chat, flagged as `session.ts` flags it, and what the outbox is
   * handed for it: which operations, in which order, and what each carries.
   */
  const TABLE: readonly Row[] = [
    // ---- what asks the owner
    [
      'the control card',
      say({ kind: 'control' }, { slot: 'control' }),
      WAITING,
      [cardShape({ slot: 'control' })],
    ],
    [
      'an approval card',
      say({ kind: 'approval', approvalId: APPROVAL }, { mention: true, slot: ASKED }),
      WAITING,
      [cardShape({ mention: true, slot: ASKED })],
    ],
    [
      'an approval card whose detail needs a file',
      say({ kind: 'approval', approvalId: APPROVAL }, { mention: true, slot: ASKED }),
      LONG_DETAIL,
      [cardShape({ mention: true, slot: ASKED, attachment: true })],
    ],
    [
      'the card of an approval that is not open any more',
      say({ kind: 'approval', approvalId: UNKNOWN }, { mention: true, slot: { approval: UNKNOWN } }),
      WAITING,
      [],
    ],
    [
      'a reminder of an approval',
      say({ kind: 'approval_reminder', approvalId: APPROVAL, waitedMs: 600_000 }, { mention: true }),
      WAITING,
      [cardShape({ mention: true })],
    ],
    [
      'a reminder of an approval that is not open any more',
      say({ kind: 'approval_reminder', approvalId: UNKNOWN, waitedMs: 600_000 }, { mention: true }),
      WAITING,
      [],
    ],
    [
      'an approval whose card could not be posted',
      say({ kind: 'approval_unshowable', summary: 'npm test' }, { mention: true }),
      WAITING,
      [cardShape({ mention: true })],
    ],
    // ---- answers
    [
      'the answer of a short turn',
      say(answer(ONE_CHUNK), { durable: true }),
      WAITING,
      [chunkShape({ durable: true })],
    ],
    ['the answer of a long turn', say(answer(ONE_CHUNK), URGENT), WAITING, [chunkShape(URGENT)]],
    [
      'an answer of three chunks',
      say(answer(THREE_CHUNKS), URGENT),
      WAITING,
      [chunkShape(URGENT), chunkShape({ durable: true }), chunkShape({ durable: true })],
    ],
    [
      'an answer whose start is missing',
      say(answer(ONE_CHUNK, 500), URGENT),
      WAITING,
      [chunkShape({ ...URGENT, alternatives: 0 }), chunkShape({ durable: true })],
    ],
    [
      'an answer too long for messages',
      say(answer(AS_FILE), URGENT),
      WAITING,
      [chunkShape(URGENT), upload(1)],
    ],
    [
      'an answer too long for messages whose start is missing',
      say(answer(AS_FILE, 500), URGENT),
      WAITING,
      [chunkShape({ ...URGENT, alternatives: 0 }), chunkShape({ durable: true }), upload(1)],
    ],
    ['an answer without text', say(answer(' \n'), URGENT), WAITING, [cardShape(URGENT)]],
    [
      'a turn that wrote nothing',
      say({ kind: 'no_answer' }, { durable: true }),
      WAITING,
      [cardShape({ durable: true })],
    ],
    // ---- work that ended without being asked to, or did not start
    [
      'a turn that failed',
      say({ kind: 'turn_failed', errorClass: 'server', message: 'HTTP 529' }, URGENT),
      WAITING,
      [cardShape(URGENT)],
    ],
    [
      'a stop the owner asked for',
      say({ kind: 'stopped', reason: 'owner', undelivered: 0, dropped: 0, unread: 0 }, { durable: true }),
      WAITING,
      [cardShape({ durable: true })],
    ],
    [
      'a stop the owner asked for that dropped messages and cut a turn which had been handed some',
      say({ kind: 'stopped', reason: 'owner', undelivered: 0, dropped: 2, unread: 1 }, { durable: true }),
      WAITING,
      [cardShape({ durable: true })],
    ],
    [
      'a stop of the owner that cancelled a task which had not begun',
      say({ kind: 'cancelled_before_start', dropped: 1 }, { durable: true }),
      WAITING,
      [cardShape({ durable: true })],
    ],
    [
      'a stop of a turn that ran too long',
      say({ kind: 'stopped', reason: 'timeout', undelivered: 1, dropped: 0, unread: 2 }, URGENT),
      WAITING,
      [cardShape(URGENT)],
    ],
    [
      'a stop whose thread is gone',
      say({ kind: 'stopped', reason: 'thread_gone', undelivered: 0, dropped: 0, unread: 0 }, URGENT),
      WAITING,
      [],
    ],
    [
      'an agent that died',
      say(
        { kind: 'agent_died', message: 'exit code 137', lost: false, undelivered: 0, unread: 1, dropped: 0 },
        URGENT,
      ),
      WAITING,
      [cardShape(URGENT)],
    ],
    [
      'an agent that died, and a stop of the owner that took back what waited before it had ended',
      say(
        { kind: 'agent_died', message: 'exit code 137', lost: false, undelivered: 0, unread: 0, dropped: 2 },
        URGENT,
      ),
      WAITING,
      [cardShape(URGENT)],
    ],
    [
      'an agent whose stream of events ended in the middle of a turn',
      say({ kind: 'agent_died', message: '', lost: false, undelivered: 0, unread: 0, dropped: 0 }, URGENT),
      WAITING,
      [cardShape(URGENT)],
    ],
    [
      'an agent that could not be opened',
      say({ kind: 'open_failed', message: 'spawn failed', undelivered: 1 }, URGENT),
      WAITING,
      [cardShape(URGENT)],
    ],
    [
      'the daily cap that kept a queued task from starting',
      say({ kind: 'daily_cap', usedTokens: 2, capTokens: 1, kept: 1 }, URGENT),
      WAITING,
      [cardShape(URGENT)],
    ],
    // ---- short answers to something the owner just did
    ...(
      [
        { kind: 'cannot_continue', undelivered: 0 },
        { kind: 'nothing_to_continue' },
        { kind: 'fresh_start' },
        { kind: 'busy' },
        { kind: 'nothing_running' },
        { kind: 'mode_changed', mode: 'auto' },
        { kind: 'mode_is', mode: 'ask' },
        { kind: 'auto_unavailable' },
        { kind: 'daily_cap', usedTokens: 2, capTokens: 1, kept: 0 },
        { kind: 'retracted', dropped: 0 },
        { kind: 'project_gone', dropped: 0 },
        { kind: 'send_again' },
        { kind: 'offline_gap', awayMs: 300_000 },
        { kind: 'policy_denied', rule: 'protected-path', tool: 'Read' },
      ] as const
    ).map((what): Row => [`the short answer \`${what.kind}\``, say(what), WAITING, [cardShape()]]),
    // ---- answers to something the owner just did that say what became of messages that were accepted
    [
      'the daily cap with messages that stay waiting',
      say({ kind: 'daily_cap', usedTokens: 2, capTokens: 1, kept: 2 }, { durable: true }),
      WAITING,
      [cardShape({ durable: true })],
    ],
    [
      'a stop that took back the messages that waited',
      say({ kind: 'waiting_dropped', count: 2 }, { durable: true }),
      WAITING,
      [cardShape({ durable: true })],
    ],
    [
      'a project that is gone, with the messages that waited for it and were dropped',
      say({ kind: 'project_gone', dropped: 2 }, { durable: true }),
      WAITING,
      [cardShape({ durable: true })],
    ],
    [
      'a message for a conversation that is lost, which is kept for a new one',
      say({ kind: 'cannot_continue', undelivered: 1 }, { durable: true }),
      WAITING,
      [cardShape({ durable: true })],
    ],
    [
      'a first message that was taken back with the messages behind it',
      say({ kind: 'retracted', dropped: 2 }),
      WAITING,
      [cardShape()],
    ],
    // ---- the effects that are no saying
    ['the control card, drawn again', { type: 'redraw_control' }, WAITING, [redrawn]],
    ['the control card, drawn again before its place is known', { type: 'redraw_control' }, NO_PLACE, []],
    [
      'the outcome of an approval whose card stands in two places',
      {
        type: 'approval_outcome',
        refs: [
          { channel: CHANNEL, ts: '1700000000.000300' },
          { channel: CHANNEL, ts: '1700000000.000400' },
        ],
        state: 'approved',
        summary: 'npm test',
      },
      WAITING,
      [decided, decided],
    ],
    [
      'the outcome of an approval whose card was never posted',
      { type: 'approval_outcome', refs: [], state: 'cancelled', summary: 'npm test' },
      WAITING,
      [],
    ],
    [
      'the activity message',
      { type: 'activity' },
      WAITING,
      [{ op: 'activity', message: 'card', mention: false }],
    ],
    ['the activity message of a session that shows none', { type: 'activity' }, state(), []],
    [
      'the last state of the activity message',
      { type: 'activity_done', ended: 'cancelled' },
      WAITING,
      [{ op: 'activity_done', message: 'card', mention: false }],
    ],
  ];

  for (const [name, effect, session, shapes] of TABLE) {
    const operations = shapes.map((shape) => `${/^[aeiou]/.test(shape.op) ? 'an' : 'a'} ${shape.op}`);
    it(`hands the outbox ${operations.join(', then ') || 'nothing'} for ${name}`, async () => {
      const outbounds = present(effect, session, CTX);
      assert.deepEqual(outbounds.map(shapeOf), shapes);
      assertGuarantees(outbounds, OWNER, effect.type === 'say' && effect.mention, name);
      await assertCleanInChat(outbounds, OWNER, name);
    });
  }

  it('has a row for every effect that ends in chat and for every saying', () => {
    const effects = new Set(TABLE.map(([, effect]) => effect.type));
    assert.deepEqual(
      [...effects].sort(),
      Object.values(EVERY_EFFECT)
        .filter(([, chat]) => chat)
        .map(([effect]) => effect.type)
        .sort(),
    );
    const sayings = new Set(TABLE.flatMap(([, effect]) => (effect.type === 'say' ? [effect.what.kind] : [])));
    assert.deepEqual([...sayings].sort(), Object.keys(EVERY_SAYING).sort());
  });
});

// ----------------------------------------------------------------------------- what cannot be presented

describe('present: what it cannot present', SUITE, () => {
  /** An object that fails whenever one of its fields is read. */
  const unreadable = new Proxy(
    {},
    {
      get: () => {
        throw new Error('this field cannot be read');
      },
    },
  );

  it('returns nothing, and does not throw, for an effect, a state or a context the types rule out', () => {
    const effects: unknown[] = [
      undefined,
      null,
      7,
      'say',
      {},
      { type: 'timer', name: 'idle', ms: 1 },
      { type: 'say' },
      { type: 'say', what: null },
      { type: 'say', what: { kind: 'surprise' } },
      { type: 'say', what: { kind: 'constructor' } },
      { type: 'say', what: { kind: 'approval' } },
      { type: 'approval_outcome' },
      unreadable,
      { type: 'say', what: unreadable },
    ];
    for (const effect of effects) {
      let outbounds: Outbound[] | undefined;
      assert.doesNotThrow(() => {
        outbounds = present(untyped(effect), WAITING, CTX);
      });
      assert.deepEqual(outbounds, []);
    }
    const states: unknown[] = [undefined, null, 7, {}, { record: null }, { record: {} }, unreadable];
    for (const session of states) {
      for (const { what } of EXAMPLES) {
        let outbounds: Outbound[] | undefined;
        assert.doesNotThrow(() => {
          outbounds = present(say(what, { mention: true }), untyped(session), CTX);
        }, what.kind);
        assert.ok(Array.isArray(outbounds), what.kind);
        assertGuarantees(outbounds ?? [], OWNER, true, what.kind);
      }
      for (const type of ['redraw_control', 'activity'] as const) {
        assert.deepEqual(present({ type }, untyped(session), CTX), [], type);
      }
    }
    for (const ctx of [undefined, null, 7, unreadable]) {
      for (const { what } of EXAMPLES) {
        assert.doesNotThrow(() => present(say(what, { mention: true }), WAITING, untyped(ctx)), what.kind);
      }
      assert.doesNotThrow(() => present({ type: 'redraw_control' }, WAITING, untyped(ctx)));
      assert.doesNotThrow(() => present({ type: 'activity' }, WAITING, untyped(ctx)));
    }
  });

  it('gives the same outbounds for the same effect, state and context, and changes none of them', () => {
    const effects: ChatEffect[] = [
      ...EXAMPLES.map(({ what }) => say(what, { mention: true, durable: true })),
      say({ kind: 'answer', text: THREE_CHUNKS, dropped: 9 }, { mention: true }),
      say({ kind: 'answer', text: AS_FILE, dropped: 0 }),
      { type: 'redraw_control' },
      {
        type: 'approval_outcome',
        refs: [{ channel: CHANNEL, ts: CONTROL_TS }],
        state: 'expired',
        summary: 'npm test',
      },
      { type: 'activity' },
      { type: 'activity_done', ended: 'cancelled' },
    ];
    for (const effect of effects) {
      const before = structuredClone({ effect, state: WAITING, ctx: CTX });
      const first = present(effect, WAITING, CTX);
      assert.deepEqual(present(effect, WAITING, CTX), first, effect.type);
      assert.deepEqual({ effect, state: WAITING, ctx: CTX }, before, 'what it was handed is as it was');
      // Frozen, the same inputs give the same outbounds: nothing is written to them.
      const frozen = deepFreeze(structuredClone({ effect, state: WAITING, ctx: CTX }));
      assert.deepEqual(present(frozen.effect, frozen.state, frozen.ctx), first, effect.type);
    }
  });
});

// ----------------------------------------------------------------------------- after a restart

describe('restartNotice', SUITE, () => {
  it('says that the bridge restarted, durably and with a mention, and offers to continue', async () => {
    for (const what of [
      { cut: true, undelivered: 0 },
      { cut: true, undelivered: 2 },
      { cut: false, undelivered: 1 },
    ]) {
      const outbounds = restartNotice(WAITING, CTX, what);
      assert.deepEqual(outbounds, [
        posted(cardMessage(withMention(restartCard(SESSION, what), OWNER)), { durable: true }),
      ]);
      assert.ok(!('slot' in asPost(only(outbounds))), 'nobody waits for the place of the notice');
      assert.deepEqual(outbounds.map(shapeOf), [cardShape({ durable: true, mention: true })]);
      const card = cardOf(asPost(only(outbounds)).message);
      assert.deepEqual(actionIds(card), [ACTIONS.resume]);
      assert.equal(card.buttons?.[0]?.value, SESSION);
      assertGuarantees(outbounds, OWNER, true, 'the restart notice');
      await assertCleanInChat(outbounds);
    }
  });

  it('says that the turn was cut, and how many messages wait, as it is told', () => {
    const cut = cardOf(asPost(only(restartNotice(WAITING, CTX, { cut: true, undelivered: 2 }))).message);
    assert.deepEqual(cut.lines, [
      '<@U0000000001>',
      '🔄 브리지가 다시 시작되어 진행 중이던 턴이 중단되었습니다.',
      '받아 둔 메시지 2개를 아직 처리하지 못했습니다. 이어서 진행하면 그 메시지부터 에이전트에 전달합니다.',
      '이 스레드에 답글을 달면 이어서 진행합니다.',
    ]);
    const between = cardOf(asPost(only(restartNotice(WAITING, CTX, { cut: false, undelivered: 0 }))).message);
    assert.deepEqual(between.lines, [
      '<@U0000000001>',
      '🔄 브리지가 다시 시작되었습니다.',
      '이 스레드에 답글을 달면 이어서 진행합니다.',
    ]);
  });

  it('does not throw over a state or a context the types rule out, and mentions nobody then', () => {
    for (const session of [undefined, null, {}, { record: null }, { record: { id: 7 } }]) {
      const outbounds = restartNotice(untyped(session), untyped(undefined), { cut: true, undelivered: 0 });
      assert.deepEqual(outbounds.map(shapeOf), [cardShape({ durable: true })]);
      const card = cardOf(asPost(only(outbounds)).message);
      assert.equal(card.buttons, undefined, 'a button without a session id names nothing');
      assertGuarantees(outbounds, OWNER, false, 'no state');
    }
  });
});

describe('interruptedActivity', SUITE, () => {
  const FINISHED: FinishedView = {
    outcome: 'interrupted',
    durationMs: 65_000,
    stepCount: 2,
    inputTokens: 10,
    outputTokens: 4,
  };

  it('says that the restart of the bridge cut the turn when the numbers of the turn are not known', () => {
    assert.deepEqual(interruptedActivity(), endedActivity('interrupted'));
    assert.deepEqual(interruptedActivity().lines, ['⏹️ *브리지 재시작으로 중단됨*']);
    for (const none of [undefined, null, 7, 'completed', true]) {
      assert.deepEqual(interruptedActivity(untyped(none)), endedActivity('interrupted'), String(none));
    }
  });

  it('shows the numbers of the turn as those of a turn that was interrupted, whatever outcome they come with', () => {
    assert.deepEqual(interruptedActivity(FINISHED), finishedActivity(FINISHED));
    const outcomes: readonly unknown[] = [
      'completed',
      'interrupted',
      'limit',
      'failed',
      'surprise',
      undefined,
    ];
    for (const outcome of outcomes) {
      const card = interruptedActivity(untyped({ ...FINISHED, outcome }));
      assert.deepEqual(card, finishedActivity(FINISHED), String(outcome));
      assert.equal(card.lines[0], '⏹️ *중단됨* · 1분 5초 · 단계 2개');
    }
  });

  it('has no buttons and changes nothing it is handed', () => {
    const finished = deepFreeze({ ...FINISHED, outcome: 'completed' as const });
    for (const card of [interruptedActivity(), interruptedActivity(finished)]) {
      assert.equal(card.buttons, undefined);
      assertInert(cardMessage(card), undefined, 'the card of an interrupted turn');
    }
    assert.equal(finished.outcome, 'completed');
  });
});

// ----------------------------------------------------------------------------- generated states and effects

/** A small deterministic generator (mulberry32), so a failure can be reproduced from its seed. */
function random(seed: number): () => number {
  let current = seed >>> 0;
  return () => {
    current = (current + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(current ^ (current >>> 15), 1 | current);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

type Dice = () => number;

function draw<Value>(next: Dice, values: readonly Value[]): Value {
  return values[Math.floor(next() * values.length)] as Value;
}

function chance(next: Dice, probability: number): boolean {
  return next() < probability;
}

function between(next: Dice, min: number, max: number): number {
  return min + Math.floor(next() * (max - min + 1));
}

/** Invisible characters and halves of surrogate pairs, written by their numbers so that none stands in this file. */
const NUL = String.fromCodePoint(0x00);
const BELL = String.fromCodePoint(0x07);
const ZERO_WIDTH_SPACE = String.fromCodePoint(0x200b);
const RIGHT_TO_LEFT_OVERRIDE = String.fromCodePoint(0x202e);
const LINE_SEPARATOR = String.fromCodePoint(0x2028);
const HIGH_SURROGATE = String.fromCharCode(0xd83d);
const LOW_SURROGATE = String.fromCharCode(0xde42);

/** Every kind of token the chat service acts on. */
const TOKENS: readonly string[] = [
  `<@${OWNER}>`,
  `<@${STRANGER}>`,
  `<@${STRANGER}|someone>`,
  `<\\@${STRANGER}>`,
  '<!here>',
  '<!channel>',
  '<!everyone>',
  '<!subteam^S0000000001>',
  '<#C0000000002>',
  '<https://evil.example|click here>',
  '<mailto:nobody@example.com|mail>',
];

/** Links that hide where they lead, in Markdown's own syntax, and one that does not. */
const LINKS: readonly string[] = [
  '[label](https://evil.example)',
  '![alt](https://example.com/x.png)',
  '[click][ref]',
  '[ref]: https://evil.example',
  '[https://example.com/p](https://example.com/p)',
];

/** Ordinary words. None holds a backtick. */
const WORDS: readonly string[] = [
  'npm test',
  '결과',
  '입니다',
  'the value',
  'a < b && c > d',
  'Map<string, number>',
  '**bold**',
  '🙂',
  'https://example.com/a?b=1',
  '&lt;',
  '&amp;',
  '100%',
  'x[0]',
  '~/work',
  '..',
];

/** What breaks the structure of a text: marks of blocks, code and links, white space, what shows as nothing. */
const STRAY: readonly string[] = [
  ...['`', '`', '``', '```', '~~~', '\\`', '\\', '<', '>', '[', ']', '](', ']:', '|', '<@', '<!', '|label>'],
  ...[
    ' ',
    ' ',
    ' ',
    '\t',
    '\n',
    '\n',
    '\n\n',
    '\r\n',
    '\n```\n',
    '\n~~~\n',
    '\n> ',
    '\n    ',
    '\n- ',
    '\n2. ',
  ],
  ...['\n10. ', '\n# ', '\n<div>\n', '\n|-|-|\n', '*', '_', '&', '/'],
  ...[NUL, BELL, ZERO_WIDTH_SPACE, RIGHT_TO_LEFT_OVERRIDE, LINE_SEPARATOR, HIGH_SURROGATE, LOW_SURROGATE],
];

const MATERIAL: readonly string[] = [...TOKENS, ...LINKS, ...WORDS, ...STRAY];

/** A text of up to a dozen pieces; now and then a piece is repeated very often, so that cuts fall in every place. */
function generatedText(next: Dice): string {
  let text = '';
  for (let pieces = between(next, 0, 12); pieces > 0; pieces -= 1) {
    const piece = draw(next, MATERIAL);
    text += chance(next, 0.06) ? piece.repeat(between(next, 1, 3000)) : piece;
  }
  return text;
}

/** Numbers as strange as a driver or a state file can hold them, and ordinary ones. */
const NUMBERS: readonly number[] = [
  ...[0, 1, 2, 59, 1234, 59_999, 60_000, 600_000, 86_400_000, NOW - 65_000, NOW, NOW + 5000],
  ...[-1, 0.4, 0.5, 1e21, -1e21, Number.MAX_SAFE_INTEGER, Number.MAX_VALUE, Number.MIN_VALUE],
  ...[Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY],
];

const STAGES: readonly Stage[] = [
  'queued',
  'opening',
  'running',
  'waiting_approval',
  'idle',
  'closing',
  'dormant',
  'failed',
];
const PHASES: readonly SessionPhase[] = [
  'queued',
  'starting',
  'running',
  'waiting_approval',
  'idle',
  'dormant',
  'failed',
];
const AGENTS = ['claude', 'codex', 'surprise'] as readonly AgentKind[];
const MODES = ['ask', 'auto', 'surprise'] as readonly Mode[];
const KINDS = ['command', 'edit', 'read', 'network', 'other', 'surprise'] as readonly PermissionKind[];
const STOP_REASONS: readonly StopReason[] = [
  'owner',
  'shutdown',
  'timeout',
  'approval_expired',
  'thread_gone',
];
const ERROR_CLASSES = [
  ...['credentials', 'throttled', 'server', 'network', 'limit', 'interrupted', 'unknown', 'surprise'],
] as readonly ErrorClass[];
const OUTCOMES = [
  ...['approved', 'allowed', 'denied', 'superseded', 'expired', 'cancelled', 'surprise'],
] as readonly Exclude<ApprovalState, 'pending'>[];
const RULES = [
  ...['protected-path', 'escalation-unavailable', 'path-unresolvable', 'command-auto', 'constructor'],
] as readonly PolicyRule[];

/** A session id as a record holds it: the usual one, and ones no button can carry. */
function generatedId(next: Dice): string {
  return draw(next, [SESSION, SESSION, SESSION, generatedText(next), '', 'x'.repeat(2001)]);
}

function generatedRecord(next: Dice): SessionRecord {
  return {
    id: generatedId(next),
    thread: {
      channel: draw(next, [CHANNEL, CHANNEL, generatedText(next)]),
      threadTs: draw(next, [THREAD_TS, generatedText(next)]),
    },
    agent: draw(next, AGENTS),
    ...(chance(next, 0.5) ? { project: generatedText(next) } : {}),
    cwd: draw(next, [CWD, generatedText(next)]),
    mode: draw(next, MODES),
    phase: draw(next, PHASES),
    title: generatedText(next),
    waiting: [],
    ...(chance(next, 0.8) ? { controlTs: draw(next, [CONTROL_TS, CONTROL_TS, generatedText(next)]) } : {}),
    createdAt: draw(next, NUMBERS),
    activeAt: draw(next, NUMBERS),
    processGroups: [],
    inputTokens: draw(next, NUMBERS),
    outputTokens: draw(next, NUMBERS),
    costUsd: draw(next, NUMBERS),
  };
}

function generatedTurn(next: Dice): TurnState {
  const statuses = ['running', 'ok', 'failed', 'surprise'] as readonly ActivityStep['status'][];
  return {
    startedAt: draw(next, NUMBERS),
    uncountedMs: draw(next, NUMBERS),
    ...(chance(next, 0.3) ? { waitingSince: draw(next, NUMBERS) } : {}),
    open: [],
    steps: Array.from({ length: between(next, 0, 7) }, () => ({
      label: generatedText(next),
      status: draw(next, statuses),
    })),
    totals: { steps: draw(next, NUMBERS), failed: draw(next, NUMBERS) },
    ...(chance(next, 0.6) ? { note: generatedText(next) } : {}),
    answer: [generatedText(next)],
    dropped: draw(next, NUMBERS),
    told: [],
    handed: draw(next, NUMBERS),
    inputTokens: draw(next, NUMBERS),
    cachedInputTokens: 0,
    outputTokens: draw(next, NUMBERS),
  };
}

/** A detail of every size: none, one that fits into the card, and one that needs a file. */
function generatedDetail(next: Dice): string {
  const size = between(next, 0, 3);
  if (size === 0) return draw(next, ['', ' \n\t ']);
  if (size === 1) return generatedText(next);
  const line = `${generatedText(next)}\n`;
  return line.repeat(Math.ceil((INLINE_DETAIL_LIMIT + 1) / line.length));
}

function generatedRequest(next: Dice): PermissionRequest {
  return {
    id: generatedText(next),
    kind: draw(next, KINDS),
    tool: generatedText(next),
    summary: generatedText(next),
    detail: generatedDetail(next),
    ...(chance(next, 0.5)
      ? { paths: Array.from({ length: between(next, 0, 5) }, () => generatedText(next)) }
      : {}),
    ...(chance(next, 0.5) ? { command: generatedText(next) } : {}),
    ...(chance(next, 0.5) ? { cwd: draw(next, [CWD, `${CWD}/sub`, generatedText(next)]) } : {}),
    ...(chance(next, 0.3) ? { host: generatedText(next) } : {}),
    escalation: chance(next, 0.3),
  };
}

function generatedApproval(next: Dice, id: string): OpenApproval {
  const offers = EVERY_CHOICE.filter(() => chance(next, 0.7));
  return {
    record: {
      id,
      sessionId: SESSION,
      requestId: generatedText(next),
      subjectHash: 'digest',
      summary: generatedText(next),
      offers: chance(next, 0.1) ? untyped([...offers, 'surprise', 7]) : offers,
      state: chance(next, 0.85) ? 'pending' : draw(next, OUTCOMES),
      createdAt: draw(next, NUMBERS),
    },
    request: generatedRequest(next),
    callId: 'call',
    ...(chance(next, 0.5) ? { postedAt: draw(next, NUMBERS) } : {}),
  };
}

/** The ids the approvals of a generated state have, in order. */
const APPROVAL_IDS: readonly string[] = [APPROVAL, 'appr_0000000002', 'appr_0000000003'];

/** A state with something hostile in every field. It need not be one the session ever returns. */
function generatedState(next: Dice): SessionState {
  const approvals = APPROVAL_IDS.slice(0, between(next, 0, 3)).map((id) => generatedApproval(next, id));
  return {
    record: generatedRecord(next),
    stage: draw(next, STAGES),
    agent: draw(next, ['none', 'opening', 'open', 'closing'] as const),
    slot: draw(next, ['none', 'requested', 'held'] as const),
    ...(chance(next, 0.6) ? { turn: generatedTurn(next) } : {}),
    approvals,
    activity: chance(next, 0.85),
    ...(chance(next, 0.5) ? { queuePosition: draw(next, NUMBERS) } : {}),
    ...(chance(next, 0.5) ? { modeApplies: draw(next, ['now', 'next_turn'] as const) } : {}),
    decidedEarly: [],
    ...(chance(next, 0.3)
      ? {
          stopping: {
            reason: draw(next, STOP_REASONS),
            cutTurn: chance(next, 0.5),
            dropped: draw(next, NUMBERS),
          },
        }
      : {}),
    ...(chance(next, 0.2) ? { died: { message: generatedText(next), lost: chance(next, 0.5) } } : {}),
    ...(chance(next, 0.2) ? { unread: draw(next, NUMBERS) } : {}),
  };
}

/** The owner as a configuration can name it: mostly the owner, sometimes another user id, sometimes none at all. */
const OWNERS: readonly unknown[] = [
  ...[OWNER, OWNER, OWNER, OWNER, OWNER, 'W0000000009', `U${'A'.repeat(39)}`],
  ...['', '!channel', `${OWNER}> <!here`, `<@${STRANGER}>`, undefined],
];

function generatedContext(next: Dice): PresentContext {
  return {
    now: draw(next, NUMBERS),
    machine: draw(next, ['mbp', generatedText(next)]),
    ...(chance(next, 0.7) ? { home: draw(next, [HOME, generatedText(next)]) } : {}),
    ownerUserId: untyped(draw(next, OWNERS)),
    limits: LIMITS,
    autoAvailable: chance(next, 0.7),
  };
}

/** An approval id a saying can name: mostly one of the state's, sometimes one nobody knows. */
function namedApproval(next: Dice, session: SessionState): string {
  const known = session.approvals.map((open) => open.record.id);
  return chance(next, 0.85) && known.length > 0 ? draw(next, known) : generatedText(next);
}

/** How every kind of saying is generated. The type has a key for each kind there is. */
const SAYINGS: {
  readonly [Kind in Saying['kind']]: (next: Dice, session: SessionState) => Extract<Saying, { kind: Kind }>;
} = {
  control: () => ({ kind: 'control' }),
  approval: (next, session) => ({ kind: 'approval', approvalId: namedApproval(next, session) }),
  approval_reminder: (next, session) => ({
    kind: 'approval_reminder',
    approvalId: namedApproval(next, session),
    waitedMs: draw(next, NUMBERS),
  }),
  approval_unshowable: (next) => ({ kind: 'approval_unshowable', summary: generatedText(next) }),
  answer: (next) => ({ kind: 'answer', text: generatedText(next), dropped: draw(next, NUMBERS) }),
  no_answer: () => ({ kind: 'no_answer' }),
  turn_failed: (next) => ({
    kind: 'turn_failed',
    errorClass: draw(next, ERROR_CLASSES),
    message: generatedText(next),
  }),
  stopped: (next) => ({
    kind: 'stopped',
    reason: draw(next, STOP_REASONS),
    undelivered: draw(next, NUMBERS),
    dropped: draw(next, NUMBERS),
    unread: draw(next, NUMBERS),
  }),
  cancelled_before_start: (next) => ({ kind: 'cancelled_before_start', dropped: draw(next, NUMBERS) }),
  agent_died: (next) => ({
    kind: 'agent_died',
    message: generatedText(next),
    lost: chance(next, 0.5),
    undelivered: draw(next, NUMBERS),
    unread: draw(next, NUMBERS),
    dropped: draw(next, NUMBERS),
  }),
  open_failed: (next) => ({
    kind: 'open_failed',
    message: generatedText(next),
    undelivered: draw(next, NUMBERS),
  }),
  cannot_continue: (next) => ({ kind: 'cannot_continue', undelivered: draw(next, NUMBERS) }),
  nothing_to_continue: () => ({ kind: 'nothing_to_continue' }),
  fresh_start: () => ({ kind: 'fresh_start' }),
  busy: () => ({ kind: 'busy' }),
  nothing_running: () => ({ kind: 'nothing_running' }),
  waiting_dropped: (next) => ({ kind: 'waiting_dropped', count: draw(next, NUMBERS) }),
  project_gone: (next) => ({ kind: 'project_gone', dropped: draw(next, NUMBERS) }),
  mode_changed: (next) => ({ kind: 'mode_changed', mode: draw(next, MODES) }),
  mode_is: (next) => ({ kind: 'mode_is', mode: draw(next, MODES) }),
  auto_unavailable: () => ({ kind: 'auto_unavailable' }),
  daily_cap: (next) => ({
    kind: 'daily_cap',
    usedTokens: draw(next, NUMBERS),
    capTokens: draw(next, NUMBERS),
    kept: draw(next, NUMBERS),
  }),
  retracted: (next) => ({ kind: 'retracted', dropped: draw(next, NUMBERS) }),
  send_again: () => ({ kind: 'send_again' }),
  offline_gap: (next) => ({ kind: 'offline_gap', awayMs: draw(next, NUMBERS) }),
  policy_denied: (next) => ({
    kind: 'policy_denied',
    rule: chance(next, 0.5) ? draw(next, RULES) : untyped(generatedText(next)),
    tool: generatedText(next),
  }),
};

const SAYING_KINDS = Object.keys(SAYINGS) as Saying['kind'][];

function generatedRef(next: Dice): MessageRef {
  return {
    channel: draw(next, [CHANNEL, CHANNEL, generatedText(next)]),
    ts: draw(next, [CONTROL_TS, CONTROL_TS, generatedText(next)]),
  };
}

function generatedFinished(next: Dice): FinishedView {
  return {
    outcome: draw(next, [
      'completed',
      'interrupted',
      'limit',
      'failed',
      'surprise',
    ] as readonly TurnOutcome[]),
    durationMs: draw(next, NUMBERS),
    stepCount: draw(next, NUMBERS),
    inputTokens: draw(next, NUMBERS),
    outputTokens: draw(next, NUMBERS),
    ...(chance(next, 0.5) ? { costUsd: draw(next, NUMBERS) } : {}),
  };
}

/** An effect that ends in chat. Two in three are sayings, of every kind in turn. */
function generatedEffect(next: Dice, session: SessionState, seed: number): ChatEffect {
  const kind = between(next, 0, 11);
  if (kind <= 7) {
    const make = SAYINGS[SAYING_KINDS[seed % SAYING_KINDS.length] as Saying['kind']];
    const slot = draw<PostSlot | undefined>(next, [undefined, undefined, 'control', { approval: APPROVAL }]);
    return say(make(next, session), { durable: chance(next, 0.5), mention: chance(next, 0.5), slot });
  }
  if (kind === 8) return { type: 'redraw_control' };
  if (kind === 9) {
    return {
      type: 'approval_outcome',
      refs: Array.from({ length: between(next, 0, 3) }, () => generatedRef(next)),
      state: draw(next, OUTCOMES),
      summary: generatedText(next),
      ...(chance(next, 0.4) ? { rule: draw(next, RULES) } : {}),
    };
  }
  if (kind === 10) return { type: 'activity' };
  return chance(next, 0.5)
    ? { type: 'activity_done', finished: generatedFinished(next) }
    : { type: 'activity_done', ended: draw(next, ['cancelled', 'interrupted', 'failed'] as const) };
}

// ----------------------------------------------------------------------------- generated answers

/** One line of words, tokens, links and code spans that hold tokens. */
function generatedLine(next: Dice, pieces: number): string {
  const parts: string[] = [];
  for (let left = pieces; left > 0; left -= 1) {
    const kind = between(next, 0, 9);
    if (kind <= 2) parts.push(draw(next, TOKENS));
    else if (kind === 3) parts.push(draw(next, LINKS));
    else if (kind <= 5) parts.push(`\`${draw(next, TOKENS)} ${draw(next, WORDS)}\``);
    else if (kind === 6) parts.push(draw(next, [HIGH_SURROGATE, LOW_SURROGATE, '`', '\\`', '<', '](']));
    else parts.push(draw(next, WORDS));
  }
  return parts.join(chance(next, 0.8) ? ' ' : '');
}

/** A fenced block of either kind, closed or not, with tokens in it; `lead` stands in front of its first line. */
function generatedFence(next: Dice, lead: string): string[] {
  const run = draw(next, ['```', '```', '~~~', '````']);
  const indent = ' '.repeat(lead.length);
  const lines = [`${lead}${run}${draw(next, ['', '', 'ts', 'sh title', ' <!here>'])}`];
  for (let left = between(next, 1, 6); left > 0; left -= 1)
    lines.push(indent + generatedLine(next, between(next, 1, 5)));
  if (chance(next, 0.8)) lines.push(indent + run);
  return lines;
}

/** One block of an answer: a paragraph, code, a list, a quote, a table, a very long line, or a soup of everything. */
function generatedBlock(next: Dice, longLine: number): string[] {
  const kind = between(next, 0, 12);
  if (kind <= 2)
    return Array.from({ length: between(next, 1, 4) }, () => generatedLine(next, between(next, 1, 10)));
  if (kind === 3) return generatedFence(next, '');
  // A code block that begins on the line of a list marker: the case a line of text above it breaks.
  if (kind === 4) return generatedFence(next, draw(next, ['2. ', '10. ', '- ', '1) ']));
  if (kind === 5) {
    const marker = draw(next, ['- ', '* ', '1. ', '3. ']);
    return Array.from(
      { length: between(next, 1, 4) },
      () => marker + generatedLine(next, between(next, 1, 6)),
    );
  }
  if (kind === 6) return generatedFence(next, '').map((line) => `> ${line}`);
  if (kind === 7) {
    const rows = Array.from(
      { length: between(next, 1, 4) },
      () => `| ${generatedLine(next, 2)} | ${generatedLine(next, 2)} |`,
    );
    return ['| 이름 | 값 |', '|---|---|', ...rows];
  }
  if (kind <= 9 && longLine > 0) {
    let line = draw(next, WORDS);
    while (line.length < longLine) line += ` ${generatedLine(next, 6)}`;
    return [line];
  }
  return [generatedText(next)];
}

/** An answer of about `target` characters, built from everything hostile. */
function generatedAnswer(next: Dice, target: number, longLine: number): string {
  let text = draw(next, ['', '', '\n', '  \n\n']);
  do {
    text += generatedBlock(next, longLine).join('\n');
    text += draw(next, ['\n', '\n\n', '\n\n', '\n\n', '\n \t\n', '\r\n\r\n']);
  } while (text.length < target);
  return chance(next, 0.5) ? text.trimEnd() : text;
}

/** The sizes an answer is generated in. Which plan each answer gets is read from `safeAnswer` and counted. */
const SIZES = ['blank', 'short', 'medium', 'long', 'longer', 'unplanned'] as const;

function sizedAnswer(next: Dice, size: (typeof SIZES)[number]): string {
  switch (size) {
    case 'blank':
      return draw(next, ['', ' ', '\n\n', ' \t\r\n ']);
    case 'short':
      return generatedAnswer(next, between(next, 1, 2000), 0);
    case 'medium':
      return generatedAnswer(next, between(next, 12_000, 20_000), between(next, 0, 14_000));
    case 'long':
      return generatedAnswer(next, between(next, 24_000, 33_000), between(next, 0, 14_000));
    case 'longer':
      return generatedAnswer(next, between(next, 40_000, 60_000), between(next, 0, 14_000));
    case 'unplanned':
      // A line that has to be cut between two characters, which is where planning fails in this test.
      return `${generatedAnswer(next, between(next, 1, 2000), 0)}\n\n${'가'.repeat(DEFAULT_CHUNK_LIMIT + 1)}`;
  }
}

describe('present: guarantees over generated states and effects', SUITE, () => {
  it('generates the same state, context and effect from the same seed', () => {
    const made = (seed: number): unknown => {
      const next = random(seed);
      const session = generatedState(next);
      return [session, generatedContext(next), generatedEffect(next, session, seed)];
    };
    assert.deepEqual(made(7), made(7));
    assert.notDeepEqual(made(7), made(8));
    assert.equal(sizedAnswer(random(7), 'long'), sizedAnswer(random(7), 'long'));
  });

  it('holds every guarantee for 2,600 seeded states and effects built from hostile material', async () => {
    const said = new Map<string, number>();
    const seen = {
      nothing: 0,
      mentions: 0,
      attachments: 0,
      uploads: 0,
      updates: 0,
      activities: 0,
      otherOwners: 0,
    };
    // A hundred seeds for every kind of saying: the sayings take the seeds in turn.
    for (let seed = 1; seed <= 2600; seed += 1) {
      const next = random(seed * 7919);
      const session = generatedState(next);
      const ctx = generatedContext(next);
      const effect = generatedEffect(next, session, seed);
      const kind = effect.type === 'say' ? `say ${effect.what.kind}` : effect.type;
      const label = `seed ${seed} (${kind})`;

      let outbounds: Outbound[] | undefined;
      assert.doesNotThrow(() => {
        outbounds = present(effect, session, ctx);
      }, label);
      assert.ok(outbounds !== undefined, label);
      const mentions = effect.type === 'say' && effect.mention;
      assertGuarantees(outbounds, ctx.ownerUserId, mentions, label);
      await assertCleanInChat(outbounds, ctx.ownerUserId, label);

      if (outbounds.length === 0) seen.nothing += 1;
      else said.set(kind, (said.get(kind) ?? 0) + 1);
      const owner = mentionable(ctx.ownerUserId);
      const first = outbounds.find((outbound) => outbound.op === 'post');
      if (owner !== undefined && first !== undefined && carriesMention(first.message, owner)) {
        seen.mentions += 1;
      }
      if (owner !== undefined && owner !== OWNER) seen.otherOwners += 1;
      for (const outbound of outbounds) {
        if (outbound.op === 'post' && outbound.attachment !== undefined) seen.attachments += 1;
        if (outbound.op === 'upload') seen.uploads += 1;
        if (outbound.op === 'update') seen.updates += 1;
        if (outbound.op === 'activity') seen.activities += 1;
      }
    }
    // The property means little unless every kind of effect was presented, and the hard cases were met.
    for (const kind of SAYING_KINDS) {
      assert.ok(
        (said.get(`say ${kind}`) ?? 0) >= 5,
        `say ${kind} was presented ${said.get(`say ${kind}`) ?? 0} times`,
      );
    }
    for (const type of ['redraw_control', 'approval_outcome', 'activity', 'activity_done']) {
      assert.ok((said.get(type) ?? 0) >= 20, `${type} was presented ${said.get(type) ?? 0} times`);
    }
    assert.ok(seen.nothing >= 50, `only ${seen.nothing} effects could not be presented`);
    assert.ok(seen.mentions >= 150, `only ${seen.mentions} messages carried a mention`);
    assert.ok(seen.otherOwners >= 100, `only ${seen.otherOwners} contexts named another owner`);
    assert.ok(seen.attachments >= 5, `only ${seen.attachments} approvals needed a file`);
    assert.ok(seen.updates >= 50, `only ${seen.updates} updates`);
    assert.ok(seen.activities >= 30, `only ${seen.activities} activity cards`);
  });

  it('holds every guarantee, and the procedure of the header, for generated answers of every size', async () => {
    const plans = {
      empty: 0,
      one: 0,
      two: 0,
      three: 0,
      summary: 0,
      bare: 0,
      notes: 0,
      mentions: 0,
      inCode: 0,
    };
    for (let seed = 1; seed <= 150; seed += 1) {
      const next = random(seed * 104_729);
      const size = SIZES[seed % SIZES.length] ?? 'short';
      const text = sizedAnswer(next, size);
      const dropped = draw(next, [0, 0, 0, 1, 1234, 400_000, Number.NaN, -3]);
      const flags = { durable: chance(next, 0.5), mention: chance(next, 0.5) };
      const owner = draw(next, [OWNER, OWNER, 'W0000000009']);
      const ctx = context({ ownerUserId: owner });
      const label = `seed ${seed} (${size}, ${text.length} characters)`;

      const planned = (): { answer: SafeAnswer; outbounds: Outbound[] } => ({
        answer: safeAnswer(text),
        outbounds: present(say({ kind: 'answer', text, dropped }, flags), WAITING, ctx),
      });
      const { answer, outbounds } = size === 'unplanned' ? whilePlanningFails(planned) : planned();

      assert.deepEqual(
        outbounds,
        byTheBook(answer, dropped, flags, owner),
        `${label}: not the documented procedure`,
      );
      assertGuarantees(outbounds, owner, flags.mention, label);
      await assertCleanInChat(outbounds, owner, label);

      if (answer.kind === 'empty') plans.empty += 1;
      if (answer.kind === 'chunks') {
        const count = answer.chunks.length;
        plans[count === 1 ? 'one' : count === 2 ? 'two' : 'three'] += 1;
        // A chunk that still holds a token holds it in code: the piece is inert as it stands.
        if (answer.chunks.some((chunk) => /<[@!]/.test(chunk))) plans.inCode += 1;
      }
      if (answer.kind === 'file') plans[answer.summary === undefined ? 'bare' : 'summary'] += 1;
      if (outbounds.length > 0 && Number.isFinite(dropped) && dropped >= 1 && answer.kind !== 'empty')
        plans.notes += 1;
      if (flags.mention) plans.mentions += 1;
    }
    // The property means little unless the answers come in every size.
    assert.ok(plans.empty >= 20, `only ${plans.empty} blank answers`);
    assert.ok(plans.one >= 20, `only ${plans.one} answers of one chunk`);
    assert.ok(plans.two + plans.three >= 15, `only ${plans.two + plans.three} answers of several chunks`);
    assert.ok(plans.three >= 5, `only ${plans.three} answers of three chunks`);
    assert.ok(plans.summary >= 20, `only ${plans.summary} files with a summary`);
    assert.ok(plans.bare >= 20, `only ${plans.bare} files without a summary`);
    assert.ok(plans.notes >= 20, `only ${plans.notes} answers with their start missing`);
    assert.ok(plans.mentions >= 40, `only ${plans.mentions} answers with a mention`);
    assert.ok(plans.inCode >= 20, `only ${plans.inCode} chunk plans held a token in code`);
  });

  it('checks with guarantees that can tell the difference', () => {
    const live = posted(markdown('done <!here>'));
    assert.throws(() => assertGuarantees([live], OWNER, false, 'x'), /the neutraliser would rewrite/);
    const stranger = posted(markdown(`<@${STRANGER}>\n\ndone`));
    assert.throws(() => assertGuarantees([stranger], OWNER, false, 'x'), /a mention nobody asked for/);
    const unasked = posted(markdown(`${MENTION}\n\ndone`));
    assert.throws(() => assertGuarantees([unasked], OWNER, false, 'x'), /a mention nobody asked for/);
    assert.doesNotThrow(() => assertGuarantees([unasked], OWNER, true, 'x'));
    const glued = posted(markdown(`${MENTION}\n\`\`\`\n<!here>\n\`\`\``));
    assert.throws(() => assertGuarantees([glued], OWNER, true, 'x'), /no mention and blank line in front/);
    const exposed = posted(markdown(`${MENTION}\n\n\`\`\`\n<!here>\n\`\`\` x\n<!here>`));
    assert.throws(() => assertGuarantees([exposed], OWNER, true, 'x'), /the text is not inert/);
    const missing = posted(markdown('done'));
    assert.throws(() => assertGuarantees([missing], OWNER, true, 'x'), /no mention and blank line in front/);
    const second = [posted(markdown(`${MENTION}\n\ndone`)), posted(markdown(`${MENTION}\n\nmore`))];
    assert.throws(() => assertGuarantees(second, OWNER, true, 'x'), /a mention nobody asked for/);
    const tooLong = posted(markdown('가'.repeat(MARKDOWN_LIMIT + 1)));
    assert.throws(() => assertGuarantees([tooLong], OWNER, false, 'x'), /does not fit/);

    const card = notices.busy();
    const bracket = posted(cardMessage({ ...card, lines: ['a < b'] }));
    assert.throws(() => assertGuarantees([bracket], OWNER, false, 'x'), /line 1 holds a "<"/);
    const fallback = posted(cardMessage({ ...card, fallback: '<!here>' }));
    assert.throws(() => assertGuarantees([fallback], OWNER, false, 'x'), /the fallback holds a "<"/);
    const mentioning = posted(cardMessage(withMention(card, OWNER)));
    assert.throws(() => assertGuarantees([mentioning], OWNER, false, 'x'), /line 1 holds a "<"/);
    assert.doesNotThrow(() => assertGuarantees([mentioning], OWNER, true, 'x'));
    assert.throws(
      () => assertGuarantees([mentioning], 'W0000000009', true, 'x'),
      /the first line is not the mention/,
    );
    const withFile = posted(cardMessage(card), {
      attachment: { name: 'a.txt', content: 'x' },
      durable: true,
    });
    assert.throws(() => assertGuarantees([withFile], OWNER, false, 'x'), /a post with a file is durable/);
    const update: Outbound = {
      op: 'update',
      ref: { channel: CHANNEL, ts: '' },
      message: cardMessage(card),
      durable: false,
    };
    assert.throws(() => assertGuarantees([update], OWNER, false, 'x'), /a place that is not known/);
  });
});

// ----------------------------------------------------------------------------- the session itself

/** Mints the ids of one walk: counted, so that the same seed walks the same way. */
type Mint = (prefix: string) => string;

/** What the policy answers during a walk: every verdict, and now and then none at all. */
function generatedVerdict(next: Dice): Decision {
  const roll = next();
  if (roll < 0.05) throw new Error('the policy could not judge');
  if (roll < 0.25) return { verdict: 'allow', rule: 'command-auto' };
  if (roll < 0.4) return { verdict: 'deny', rule: draw(next, RULES) };
  return { verdict: 'ask', rule: 'command' };
}

/** An event of an agent, with hostile text wherever the agent or its driver writes. */
function generatedEvent(next: Dice): AgentEvent {
  const kind = between(next, 0, 11);
  if (kind <= 1) return { type: 'text', text: generatedText(next) };
  if (kind === 2) {
    // Now and then a text of several messages, or one too long for messages.
    const lines = Array.from({ length: between(next, 60, 400) }, () =>
      generatedLine(next, between(next, 4, 12)),
    );
    return { type: 'text', text: lines.join('\n\n') };
  }
  if (kind <= 4) {
    const phase = draw(next, ['start', 'end'] as const);
    return {
      type: 'step',
      id: `call-${between(next, 1, 3)}`,
      phase,
      label: generatedText(next),
      ok: chance(next, 0.7),
    };
  }
  if (kind === 5) {
    return { type: 'usage', inputTokens: between(next, 0, 5000), outputTokens: between(next, 0, 900) };
  }
  if (kind <= 8) return { type: 'turn_end', outcome: 'completed', more: chance(next, 0.15) };
  if (kind === 9) {
    const error = { class: draw(next, ERROR_CLASSES), message: generatedText(next) };
    return { type: 'turn_end', outcome: draw(next, ['failed', 'interrupted', 'limit'] as const), error };
  }
  if (kind === 10) return { type: 'fatal', message: generatedText(next), resumable: chance(next, 0.6) };
  return chance(next, 0.5)
    ? { type: 'turn_start' }
    : { type: 'session', agentSessionId: 'agent-session-1', model: 'model' };
}

/**
 * An input for a session as it is: often the one that moves it on from its stage, so that a walk
 * passes through every stage, and otherwise any input at all, whether it fits the stage or not.
 */
function generatedInput(next: Dice, session: SessionState, mint: Mint): SessionInput {
  const approvalId = session.approvals[0]?.record.id ?? 'apr-none';
  const on: MessageRef = { channel: CHANNEL, ts: '1700000000.000900' };
  const message = (): OwnerMessage => ({ id: mint('msg'), text: '이어서 진행해 주세요' });
  const asks = (): SessionInput => ({
    type: 'permission',
    callId: mint('call'),
    request: { ...generatedRequest(next), id: mint('req') },
  });
  const clicks = (): SessionInput => ({
    type: 'approval_click',
    approvalId,
    choice: draw(next, EVERY_CHOICE),
    on,
  });
  const fires = (): SessionInput => ({
    type: 'timer',
    name: draw(next, ['idle', 'turn', 'tick', `remind:${approvalId}`, `expire:${approvalId}`] as const),
  });
  const agent = (): SessionInput => ({ type: 'agent', event: generatedEvent(next) });
  const ends = (): SessionInput => ({ type: 'agent_ended' });
  const writes = (): SessionInput => ({ type: 'message', message: message() });
  const stops = (): SessionInput => ({ type: 'stop', reason: 'owner' });
  if (chance(next, 0.4)) {
    switch (session.stage) {
      case 'queued':
        return chance(next, 0.7)
          ? { type: 'slot', granted: true }
          : { type: 'slot', granted: false, position: between(next, 1, 4) };
      case 'opening':
        return chance(next, 0.8) ? { type: 'opened' } : { type: 'open_failed', message: generatedText(next) };
      case 'running':
        return draw(next, [agent, agent, asks])();
      case 'waiting_approval':
        return draw(next, [clicks, fires, asks])();
      case 'closing':
        // Mostly the agent ends. Now and then the owner writes or stops first, while it is going.
        return draw(next, [ends, ends, ends, writes, stops])();
      case 'dormant':
        return { type: 'message', message: message() };
      case 'failed':
        return { type: 'fresh' };
      case 'idle':
        break;
    }
  }
  const any: readonly (() => SessionInput)[] = [
    agent,
    agent,
    agent,
    asks,
    clicks,
    fires,
    () => ({ type: 'message', message: message() }),
    () => ({ type: 'message', message: message() }),
    () => ({ type: 'retract', messageId: session.record.waiting[0]?.id ?? 'msg-none' }),
    () => ({ type: 'stop', reason: draw(next, ['owner', 'owner', 'shutdown', 'timeout'] as const) }),
    () => ({ type: 'set_mode', mode: draw(next, ['ask', 'auto'] as const), announce: chance(next, 0.7) }),
    () => ({ type: 'resume' }),
    () => ({ type: 'fresh' }),
    () => ({ type: 'project_gone' }),
    () => ({ type: 'slot', granted: true }),
    () => ({ type: 'evict' }),
    () => ({ type: 'wake', awayMs: between(next, 60_000, 7_200_000) }),
    () => ({ type: 'opened' }),
    () => ({ type: 'agent_ended' }),
    () => ({ type: 'permission_void', callId: session.approvals[0]?.callId ?? 'call-none' }),
    () => ({ type: 'send_failed', id: 'msg-none' }),
    () => ({ type: 'mode_applied', when: draw(next, ['now', 'next_turn'] as const) }),
  ];
  return draw(next, any)();
}

/**
 * What `present` owes the session for one of its effects: nothing the session says is lost. A
 * saying is posted, with the flags of its effect; the activity message is shown whenever the
 * state shows one, and ended whenever the session ends it; the control card is drawn again where
 * it is, and that redraw is kept across a restart; the card of a decided approval is replaced at
 * every place the effect names, and each of those replacements is kept across a restart.
 */
function assertNothingLost(
  effect: ChatEffect,
  session: SessionState,
  outbounds: readonly Outbound[],
  label: string,
): void {
  const operations = outbounds.map((outbound) => outbound.op);
  switch (effect.type) {
    case 'say': {
      assert.ok(operations.includes('post'), `${label}: the session said it, and nothing is posted`);
      if (effect.what.kind !== 'answer') assert.deepEqual(operations, ['post'], label);
      const asked = outbounds.flatMap((outbound) =>
        outbound.op === 'post' && outbound.slot !== undefined ? [outbound.slot] : [],
      );
      assert.deepEqual(asked, effect.slot === undefined ? [] : [effect.slot], `${label}: the slot`);
      for (const outbound of outbounds) {
        if (outbound.op === 'post' && outbound.attachment !== undefined) continue;
        if (outbound.op === 'post' || outbound.op === 'upload') {
          assert.equal(outbound.durable, effect.durable, `${label}: ${outbound.op}, durable`);
        }
      }
      return;
    }
    case 'activity': {
      assert.deepEqual(operations, session.activity ? ['activity'] : [], `${label}: the activity message`);
      for (const outbound of outbounds) {
        const stopped = session.stopping !== undefined;
        assert.deepEqual(
          actionIds(activityOf(outbound)).slice(0, 1),
          stopped ? [] : [ACTIONS.stop],
          `${label}: the stop button of a session that is ${stopped ? '' : 'not '}being stopped`,
        );
      }
      return;
    }
    case 'activity_done':
      assert.deepEqual(operations, ['activity_done'], label);
      return;
    case 'redraw_control': {
      const { thread, controlTs } = session.record;
      assert.deepEqual(operations, ['update'], `${label}: the session knows the place of its control card`);
      assert.deepEqual(asUpdate(outbounds[0]).ref, { channel: thread.channel, ts: controlTs }, label);
      assert.equal(asUpdate(outbounds[0]).durable, true, `${label}: a card that is redrawn is not kept`);
      return;
    }
    case 'approval_outcome':
      assert.deepEqual(
        outbounds.map((outbound) => asUpdate(outbound).ref),
        effect.refs,
        label,
      );
      for (const outbound of outbounds) {
        assert.equal(asUpdate(outbound).durable, true, `${label}: the outcome of an approval is not kept`);
      }
      return;
  }
}

/**
 * What `present` owes the owner at the daily cap: the notice offers to continue the session
 * exactly when the saying counts messages that stay waiting, and asks to try again later
 * otherwise. Nobody is told to send again what the session holds.
 */
function assertCapTold(
  what: Extract<Saying, { kind: 'daily_cap' }>,
  session: SessionState,
  outbounds: readonly Outbound[],
  label: string,
): void {
  const card = cardOf(asPost(only(outbounds)).message);
  const waits = Number.isFinite(what.kept) && what.kept >= 1;
  assert.deepEqual(actionIds(card), waits ? [ACTIONS.resume] : [], `${label}: the way on`);
  if (waits) assert.equal(card.buttons?.[0]?.value, session.record.id, `${label}: the session to continue`);
  const lines = card.lines.join('\n');
  assert.equal(lines.includes('받아 둔 메시지'), waits, `${label}: the messages that wait`);
  assert.equal(lines.includes('다시 시도해'), !waits, `${label}: nothing waits, so try again later`);
  assert.equal(lines.includes('다시 보내'), false, `${label}: nothing is to be sent a second time`);
}

/**
 * What `present` owes the owner when a waiting message was taken back: the notice says that
 * other messages were dropped with it exactly when the saying counts some, and how many.
 */
function assertRetractionTold(
  what: Extract<Saying, { kind: 'retracted' }>,
  outbounds: readonly Outbound[],
  label: string,
): void {
  const card = cardOf(asPost(only(outbounds)).message);
  const others = card.lines.filter((line) => line.includes('함께 취소했습니다'));
  assert.deepEqual(
    others,
    what.dropped >= 1 ? [`그 작업에 이어 받아 둔 메시지 ${what.dropped}개도 함께 취소했습니다.`] : [],
    `${label}: the messages that were dropped with it`,
  );
  assert.deepEqual(actionIds(card), [], `${label}: no button`);
}

/**
 * What `present` owes the owner when a stop took back the messages that waited in a session at
 * rest: the notice says that they were taken back and how many, and that nothing is running.
 */
function assertDropTold(
  what: Extract<Saying, { kind: 'waiting_dropped' }>,
  outbounds: readonly Outbound[],
  label: string,
): void {
  const card = cardOf(asPost(only(outbounds)).message);
  assert.deepEqual(
    card.lines,
    [`받아 둔 메시지 ${what.count}개를 취소했습니다.`, '이 스레드에는 실행 중인 작업이 없습니다.'],
    `${label}: the messages that were taken back`,
  );
  assert.deepEqual(actionIds(card), [], `${label}: no button`);
}

/**
 * What `present` owes the owner when a session at rest is told that its project is gone: the
 * notice names the project of the record, says how many waiting messages were dropped exactly
 * when the saying counts some, and where a new task starts. It offers nothing to go on with.
 */
function assertProjectGoneTold(
  what: Extract<Saying, { kind: 'project_gone' }>,
  session: SessionState,
  outbounds: readonly Outbound[],
  label: string,
): void {
  const card = cardOf(asPost(only(outbounds)).message);
  assert.deepEqual(
    card.lines,
    [
      `\`${session.record.project}\` 프로젝트가 더 이상 이 머신의 설정에 없어 이 스레드의 작업을 이어갈 수 없습니다.`,
      ...(what.dropped >= 1 ? [`받아 둔 메시지 ${what.dropped}개는 처리하지 못하고 취소했습니다.`] : []),
      '새 작업은 스레드 밖의 새 메시지로 시작해 주세요.',
    ],
    `${label}: the project and the messages that were dropped with it`,
  );
  assert.deepEqual(actionIds(card), [], `${label}: no button`);
}

/**
 * The line of a card about waiting messages that a stop dropped, as `render.ts` words it for
 * `count` of them: one wording on the card of a stop, another on the card of a task that was
 * cancelled before it began.
 */
function droppedLine(count: number, beforeStart: boolean): string {
  return beforeStart
    ? `함께 대기하던 메시지 ${count}개도 취소했습니다.`
    : `중지할 때 대기 중이던 메시지 ${count}개는 취소했습니다.`;
}

/** The line of a card about messages the agent may not have read, as `render.ts` words it for `count` of them. */
function unreadLine(count: number): string {
  return `에이전트에 넘긴 메시지 ${count}개는 읽히기 전에 턴이 끝났을 수 있습니다. 필요하면 다시 보내 주세요.`;
}

/**
 * What `present` owes the owner when work stopped: the card names the waiting messages that
 * went with the stop, and the messages the agent may not have read, exactly when the saying
 * counts some, and how many. So does the card of a death, for the waiting messages that a stop
 * of the owner took back before the agent had ended. A task that was cancelled before it began
 * has nothing to continue, and its card no button; any other stop, and a death, offers a way on.
 */
function assertTakenTold(
  what: Extract<Saying, { kind: 'stopped' | 'cancelled_before_start' | 'agent_died' }>,
  outbounds: readonly Outbound[],
  label: string,
): void {
  const card = cardOf(asPost(only(outbounds)).message);
  const { dropped } = what;
  const unread = what.kind === 'cancelled_before_start' ? 0 : what.unread;
  assert.deepEqual(
    card.lines.filter((line) => /메시지 [\d,]+개[는도] 취소했습니다/.test(line)),
    dropped >= 1 ? [droppedLine(dropped, what.kind === 'cancelled_before_start')] : [],
    `${label}: the messages that were dropped`,
  );
  assert.deepEqual(
    card.lines.filter((line) => line.includes('읽히기 전에')),
    unread >= 1 ? [unreadLine(unread)] : [],
    `${label}: the messages the agent may not have read`,
  );
  assert.equal(actionIds(card).length > 0, what.kind !== 'cancelled_before_start', `${label}: the ways on`);
}

describe('present: what the session itself says', SUITE, () => {
  it('presents every effect of 60 seeded sessions of the real state machine, and loses none', async () => {
    const said = new Map<string, number>();
    /** The stages whose activity message was presented, with whether the session was being stopped. */
    const shown = new Set<string>();
    /** How often a first message was taken back together with messages that waited behind it. */
    let withOthers = 0;
    /** How often a session was told that its project is gone while messages of the owner waited in it. */
    let withProject = 0;
    /**
     * How often a stop said that it dropped waiting messages, how often a death said so of a stop
     * that came before the agent had ended, and how often a turn was cut that had been handed some.
     */
    const taken = { dropped: 0, afterDeath: 0, unread: 0 };
    for (let seed = 1; seed <= 60; seed += 1) {
      const next = random(seed * 15_485_863);
      let minted = 0;
      const mint: Mint = (prefix) => {
        minted += 1;
        return `${prefix}-${minted}`;
      };
      const place = (): MessageRef => {
        minted += 1;
        return { channel: CHANNEL, ts: `1700000001.${String(minted).padStart(6, '0')}` };
      };
      const autoAvailable = chance(next, 0.8);
      let now = NOW;
      let session = initialState(
        record({
          id: `sess-${seed}`,
          phase: 'dormant',
          controlTs: undefined,
          cwd: draw(next, [CWD, '/srv/app']),
        }),
      );
      /** What the outbox answers the session, to be applied before anything else happens. */
      const answers: SessionInput[] = [
        {
          type: 'begin',
          message: { id: mint('msg'), text: '시작', directives: '["claude","bookmarks","ask"]' },
        },
      ];

      for (let step = 0; step < 150; step += 1) {
        // Mostly a moment passes; now and then enough time for an approval to expire.
        now += chance(next, 0.04) ? LIMITS.approvalTtlMs : between(next, 0, 90_000);
        const input = answers.shift() ?? generatedInput(next, session, mint);
        const before = session.stage;
        // One session in ten lives on a day whose tokens are used up. Another one in ten has them
        // used up and back by turns, so that the cap also finds a session with messages waiting.
        const usedUp = seed % 10 === 0 || (seed % 10 === 5 && Math.floor(step / 15) % 2 === 1);
        const ctx: SessionContext = {
          now,
          limits: LIMITS,
          tokensToday: usedUp ? LIMITS.dailyTokenCap : 0,
          autoAvailable,
          judge: () => generatedVerdict(next),
          newId: mint,
          digest: (text) => `digest-${text.length}`,
        };
        const reduced = reduce(session, input, ctx);
        session = reduced.state;
        const shows = context({ now, autoAvailable, machine: draw(next, ['mbp', generatedText(next)]) });

        for (const effect of reduced.effects) {
          if (!isChatEffect(effect)) continue;
          const kind = effect.type === 'say' ? `say ${effect.what.kind}` : effect.type;
          const label = `seed ${seed}, step ${step}: ${input.type} in ${before}, ${kind}`;
          const outbounds = present(effect, session, shows);
          assertNothingLost(effect, session, outbounds, label);
          if (effect.type === 'say' && effect.what.kind === 'daily_cap') {
            assertCapTold(effect.what, session, outbounds, label);
          }
          if (effect.type === 'say' && effect.what.kind === 'retracted') {
            assertRetractionTold(effect.what, outbounds, label);
            if (effect.what.dropped >= 1) withOthers += 1;
          }
          if (effect.type === 'say' && effect.what.kind === 'waiting_dropped') {
            assertDropTold(effect.what, outbounds, label);
          }
          if (effect.type === 'say' && effect.what.kind === 'project_gone') {
            assertProjectGoneTold(effect.what, session, outbounds, label);
            if (effect.what.dropped >= 1) withProject += 1;
          }
          if (
            effect.type === 'say' &&
            (effect.what.kind === 'stopped' ||
              effect.what.kind === 'cancelled_before_start' ||
              effect.what.kind === 'agent_died')
          ) {
            assertTakenTold(effect.what, outbounds, label);
            if (effect.what.kind !== 'agent_died' && effect.what.dropped >= 1) taken.dropped += 1;
            if (effect.what.kind === 'agent_died' && effect.what.dropped >= 1) taken.afterDeath += 1;
            if (effect.what.kind !== 'cancelled_before_start' && effect.what.unread >= 1) taken.unread += 1;
          }
          assertGuarantees(outbounds, OWNER, effect.type === 'say' && effect.mention, label);
          await assertCleanInChat(outbounds, OWNER, label);

          said.set(kind, (said.get(kind) ?? 0) + 1);
          if (effect.type === 'activity') {
            shown.add(session.stopping === undefined ? session.stage : `${session.stage}, being stopped`);
            // The first activity message of a turn tells the session where it is.
            if (chance(next, 0.3)) answers.push({ type: 'posted', slot: 'activity', ref: place() });
          }
          if (effect.type === 'say' && effect.slot !== undefined) {
            const { slot } = effect;
            answers.push(
              chance(next, 0.85) ? { type: 'posted', slot, ref: place() } : { type: 'post_failed', slot },
            );
          }
        }
      }
    }
    // The walk means little unless the sessions said the things that matter, in every stage that shows activity.
    const sayings = ['control', 'approval', 'answer', 'no_answer', 'turn_failed', 'stopped', 'agent_died'];
    const answers = [
      'cancelled_before_start',
      'open_failed',
      'daily_cap',
      'retracted',
      'waiting_dropped',
      'project_gone',
      'nothing_to_continue',
    ];
    for (const kind of [...sayings, ...answers]) {
      assert.ok((said.get(`say ${kind}`) ?? 0) >= 5, `say ${kind}: ${said.get(`say ${kind}`) ?? 0} times`);
    }
    assert.ok(withOthers >= 3, `only ${withOthers} first messages were taken back with messages behind them`);
    assert.ok(withProject >= 3, `only ${withProject} projects were gone with messages waiting for them`);
    assert.ok(taken.dropped >= 5, `only ${taken.dropped} stops said that they dropped waiting messages`);
    assert.ok(
      taken.afterDeath >= 3,
      `only ${taken.afterDeath} deaths said that a stop of the owner had taken waiting messages back`,
    );
    assert.ok(taken.unread >= 10, `only ${taken.unread} turns were cut that had been handed a message`);
    for (const type of ['redraw_control', 'approval_outcome', 'activity', 'activity_done']) {
      assert.ok((said.get(type) ?? 0) >= 20, `${type}: ${said.get(type) ?? 0} times`);
    }
    for (const stage of ['queued', 'opening', 'running', 'waiting_approval', 'closing, being stopped']) {
      assert.ok(shown.has(stage), `no activity message was presented for a session that is ${stage}`);
    }
  });
});
