/**
 * An in-process chat service for scenario tests of the core.
 *
 * ## What it promises
 *
 * `ChatPort` as `ports.ts` words it. Every call is one attempt and is recorded with the clock
 * time, failed ones included, so pacing and ordering can be asserted as well as content. A call
 * rejects with a `ChatError` of one of the five codes:
 *
 * - `rejected`: the place is not the id of a conversation (a user id, a name), the message does
 *   not fit into one chat message, or the file cannot be shared as one. The place is judged
 *   first; `outgoingProblem` and `fileProblem` of `core/cards.ts` judge the rest with the limits
 *   of the chat profile the fake was made for, as they do for the chat adapter, and the problem
 *   they name is the text of the error. Such a call is never sent, so it uses no rate budget. A
 *   reaction that is not an emoji name is `rejected` as well, but by the service: that call was
 *   sent and uses rate budget.
 * - `gone`: the place the call names is not there. That is a thread whose first message does not
 *   exist or was deleted, a message that does not exist or was deleted and, for an update, a
 *   message the bridge did not post. A place that went away (`deleteMessage`) stays away. A fake
 *   for a chat service whose threads stay is told so: see "A thread whose first message was
 *   deleted".
 * - `rate_limited`: the call went beyond a budget set with `rateLimit`.
 * - `unauthorized` and `unavailable` do not arise by themselves. `failNext` injects an error of
 *   any code, for a call that never reached the service. `loseNextAnswer` plays the other way a
 *   call fails: the service carried it out and the answer was lost, so the message exists, or the
 *   edit is applied, and the caller is told `unavailable`.
 *
 * ## Where it is deliberately strict
 *
 * The real service accepts whatever it is sent and acts on it: it notifies whoever a message
 * mentions. The fake accepts the same messages and writes down what must never have been sent.
 * Such a call goes on as it would on the real service; the entry in `problems` stays, and
 * `assertClean()` fails the test for it. Call it at the end of every test.
 *
 * The standing rules, for every `post` and every `update` whose message fits into a chat message:
 *
 * (a) Markdown is inert. Once one leading mention of the owner is taken off (the token, then a
 *     line break or a space), the text is a fixed point of `neutralizeMarkdown`
 *     (`core/markdown-safety.ts`): text an agent wrote is never posted with a live mention, a
 *     channel-wide notification or a link whose target is hidden. The mention must not change
 *     how the text behind it is read either: neutralising the message as it is posted changes
 *     that one mention and nothing else. A mention and a space in front of a text that starts
 *     with a fenced block turn the fence into prose and what it held into live tokens, and so
 *     does a mention and a line break in front of a list item numbered 10. A blank line between
 *     the mention and the text never does.
 * (b) A card line and a card fallback hold no `<`: every bracket in them is written as the entity
 *     `&lt;`. The one exception is the mention of the owner at the start of a line: alone on the
 *     line, or followed by a space and text without a bracket (a card that has no line to spare
 *     carries its mention that way).
 * (c) Nobody but the owner is mentioned. A mention is a `<@…>` token where the chat service acts
 *     on it: in Markdown outside code, in a card line and in a card fallback. The header, the
 *     code and the buttons of a card are shown as plain text, and a token there mentions nobody.
 * (d) A card is replaced by a card, as `ChatPort.update` says of the bridge. What Markdown leaves
 *     of a card it replaces was never measured on the real service. The fake shows such an
 *     update as a full replacement, buttons gone, and records it as a problem, so that no test
 *     takes a card for removed that may still be there.
 *
 * And one rule for the outbox, which promises it: at most one request is in flight for one
 * message. An update that starts while the post that made its message, or another update of it,
 * is still in flight is a problem.
 *
 * Two posts into one thread that overlap are not judged; `overlaps()` lists them for the tests
 * that care.
 *
 * ## The chat profile
 *
 * A fake is made for one chat profile (`core/profile.ts`), Slack's unless another is handed in.
 * It holds what it is sent to the limits of that chat profile, and its owner has a user id of
 * that chat profile's shape. The standing rules (a) to (c) are worded above as they hold on
 * Slack, and `slackSafety` is their judge. What a message must not hold on another chat service
 * is for the judge of its chat profile to say, in the same three matters: Markdown that is not
 * inert, a card line or a fallback that acts, a mention of anybody but the owner. A fake for
 * another chat profile is handed that judge, and cannot be made without one: a fake without
 * rules would pass what it should refuse. Rule (d) and the rule about one request in flight hold
 * under every chat profile.
 *
 * The shape of a place, the names of reactions and the timestamps of messages are Slack's under
 * every chat profile, unless the fake is told otherwise. The core reads no place and no name of
 * a reaction. It reads the timestamp of a message in one place, the rule of the bridge about
 * late messages, and only under a chat profile that says the id of a message is a time
 * (`ChatProfile.messageIdIsTime`), which is Slack's: there a message that does not say when it
 * was sent is read by its timestamp. Under any other chat profile no timestamp is read, and a
 * test says when each message was sent (`InboundMessage.sentAt`).
 *
 * One place does not come to the bridge from the fake: the conversation of the owner that the
 * configuration of a machine names, which has the shape its chat service gives a place. A fake
 * for such a machine is told what a place of that chat service is (`isPlace`), and takes those
 * places and no others.
 *
 * ## The name of a message
 *
 * A message is named by its timestamp, as Slack names one: seconds of the clock, a dot and six
 * digits, later for every later message. A fake for a chat service that names its messages in
 * another way is told how (`nameMessage`). It is then asked for the name of every message it
 * makes, with the place the message goes to, and a message a person wrote can be planted under
 * the name the chat service gave it (`userMessage`). The fake reads nothing out of a name. It
 * holds two things about one: no two messages of a conversation have the same, and the thread
 * a message at the top starts is named by the name of that message, under every way of naming.
 *
 * ## A thread whose first message was deleted
 *
 * On Slack the thread is gone with it: a post and an upload into it answer `gone`. A fake for a
 * chat service whose threads stay is told so (`threadsOutliveFirstMessage`). There a thread that
 * holds something (a message of the bridge or of a person, deleted or not, or a file) goes on
 * taking posts and files after its first message was deleted. A thread that holds nothing was
 * never begun, and cannot begin on a message that is deleted: that is `gone` under both.
 */

import assert from 'node:assert/strict';

import { fileProblem, outgoingProblem } from '../../src/core/cards.ts';
import { neutralizeMarkdown } from '../../src/core/markdown-safety.ts';
import type { ChatLimits, ChatProfile } from '../../src/core/profile.ts';
import { slackProfile } from '../../src/core/profile.ts';
import type { Button, MessageRef, Outgoing, ThreadRef } from '../../src/core/types.ts';
import { ChatError, type ChatPort, type Clock, type PostTarget } from '../../src/ports.ts';

/**
 * How a chat service names a message: what stands in `MessageRef.ts` for the next message of the
 * conversation `to.channel`, at its top or in its thread `to.threadTs`. Slack answers with a
 * timestamp. The adapter of Discord answers with the id of the message at the top, and with the
 * id of the thread, a colon and the id of the message in a thread.
 */
export type MessageNamer = (to: PostTarget) => string;

/** The four operations of `ChatPort`. */
export type ChatMethod = 'post' | 'update' | 'react' | 'upload';

/** A file as `ChatPort.upload` receives it. */
export type ChatFile = { name: string; content: string; title?: string };

const MINUTE_MS = 60_000;

/** Fractional step between two message timestamps minted in the same second. */
const TS_STEP = 100;

/**
 * A conversation id: a channel (C), a direct message (D) or a group (G). A user id is not one: the
 * real service would answer in a conversation other than the one named, so the fake refuses it.
 */
const CHANNEL_ID = /^[CDG][A-Z0-9]+$/;

/** An emoji name as in `eyes` or `+1`, optionally with a skin tone. An emoji character is not a name. */
const EMOJI_NAME = /^[a-z0-9_+-]+(::skin-tone-[2-6])?$/;

/**
 * The judge of a chat profile: what breaks the standing rules (a) to (c) in a message that fits,
 * one sentence for each finding; nothing when the message is safe to post.
 *
 * @param message A message that `outgoingProblem` accepts with the limits of the chat profile.
 * @param owner The user id of the owner, the one user the bridge may mention.
 */
export type SafetyJudge = (message: Outgoing, owner: string) => string[];

type CallCommon = {
  /** Position among all calls to this fake, starting at 1. */
  seq: number;
  /** Clock time at which the call was made. */
  at: number;
  /** The error the call was rejected with; absent when it resolved. */
  error: ChatError | undefined;
  /**
   * True when the service carried the call out and its answer was lost (`loseNextAnswer`): what
   * the call asked for is done, and the caller was told `unavailable`.
   */
  answerLost: boolean;
  /**
   * True when an earlier call that must stay ordered with this one was still in flight: another
   * post or upload to the same thread, or another call for the same message. The real service
   * gives no ordering guarantee between such calls.
   */
  overlapped: boolean;
};

/**
 * A recorded `post`. `ref` is where the message is that the call made, absent when it made none.
 * With `answerLost` the message is there although the caller never learned where.
 */
export type PostCall = CallCommon & {
  method: 'post';
  to: PostTarget;
  message: Outgoing;
  ref: MessageRef | undefined;
};
/** A recorded `update`. */
export type UpdateCall = CallCommon & { method: 'update'; ref: MessageRef; message: Outgoing };
/** A recorded `react`. */
export type ReactCall = CallCommon & { method: 'react'; ref: MessageRef; emoji: string };
/** A recorded `upload`. */
export type UploadCall = CallCommon & { method: 'upload'; to: PostTarget; file: ChatFile };
/** One call to the fake, with its arguments as they were when the call was made. */
export type ChatCall = PostCall | UpdateCall | ReactCall | UploadCall;

/** A message as the chat service holds it right now. */
export type ChatMessage = {
  readonly ref: MessageRef;
  /** Timestamp of the thread root this message replies to; absent for a top-level message. */
  readonly threadTs: string | undefined;
  /** `bridge` for messages posted through this fake, `user` for messages a test planted. */
  readonly author: 'bridge' | 'user';
  /** What the message shows now, after every update. */
  readonly content: Outgoing;
  /** Everything the message has shown, oldest first. The last entry equals `content`. */
  readonly versions: readonly Outgoing[];
  readonly postedAt: number;
  /** How many times the message was updated. */
  readonly updates: number;
  /** Reaction names, without colons, in the order they were added. */
  readonly reactions: readonly string[];
  /**
   * True when the answer to the post that made this message was lost: the message is in its
   * place, and the bridge was told that the post failed.
   */
  readonly answerLost: boolean;
  /** True once the message was deleted: nobody sees it any more, and calls that name it answer `gone`. */
  readonly deleted: boolean;
};

type Stored = {
  ref: MessageRef;
  threadTs: string | undefined;
  author: 'bridge' | 'user';
  content: Outgoing;
  versions: Outgoing[];
  postedAt: number;
  updates: number;
  reactions: string[];
  answerLost: boolean;
  deleted: boolean;
};

/** What a test told the fake to do to a call that is still to come. */
type Injection =
  /** Reject it with this error before anything else is checked. */
  | { kind: 'fail'; error: ChatError }
  /** Carry it out, then lose the answer. */
  | { kind: 'lose' };

/** A call that has not settled, and what it must not overlap on: a thread, a message, or both. */
type Flight = { seq: number; keys: string[] };

type Attempt<T> = { ok: true; value: T } | { ok: false; error: ChatError };

/** The steps of a call that can refuse it, apart from injected failures and the rate budget. */
type Steps<T> = {
  /** Refuses what is never sent: a message that does not fit, a file that is not one. */
  content?: () => void;
  /** What the service does with the request: it refuses a place that is not there, or applies the call. */
  service: () => T;
};

// ----------------------------------------------------------------------------- validation

/** The call will never be accepted as it is. */
function refuse(reason: string): never {
  throw new ChatError('rejected', reason);
}

/** Whether a text is the id of a conversation as Slack shapes one. */
function isSlackPlace(channel: string): boolean {
  return CHANNEL_ID.test(channel);
}

/** The conversation, the thread or the message the call names is not there. */
function notThere(reason: string): never {
  throw new ChatError('gone', reason);
}

/** Throws `ChatError('rejected')` with the problem `outgoingProblem` finds in `message`, if it finds one under `limits`. */
function checkOutgoing(message: Outgoing, limits: ChatLimits): void {
  const problem = outgoingProblem(message, limits);
  if (problem !== undefined) refuse(problem);
}

/** Throws `ChatError('rejected')` with the problem `fileProblem` finds in `file`, if it finds one under `limits`. */
function checkFile(file: ChatFile, limits: ChatLimits): void {
  const problem = fileProblem(file, limits);
  if (problem !== undefined) refuse(problem);
}

/** What `failNext` accepts: a `ChatError` as an adapter can produce it. */
function checkInjected(error: ChatError): void {
  if (!(error instanceof ChatError)) throw new TypeError('FakeChat.failNext: error must be a ChatError');
  const { code, retryAfterMs } = error;
  if (retryAfterMs === undefined) return;
  if (code !== 'rate_limited') {
    throw new RangeError(
      `FakeChat.failNext: a ${code} error carries no retryAfterMs, only rate_limited does`,
    );
  }
  if (!Number.isFinite(retryAfterMs) || retryAfterMs < 0) {
    throw new RangeError(`FakeChat.failNext: retryAfterMs must be a finite number >= 0, got ${retryAfterMs}`);
  }
}

// ----------------------------------------------------------------------------- safety rules

/**
 * A user mention as chat markup spells it, with the id it names: `<@U0000000001>`,
 * `<@U0000000001|name>`. Backslashes between the bracket and the sign are passed over, as
 * `neutralizeMarkdown` passes over them.
 */
const MENTION = /<\\*@([^>|\s]*)/g;

/** A user mention whose bracket is written as an entity, which is how `neutralizeMarkdown` leaves one. */
const INERT_MENTION = /&lt;\\*@([^>|\s&]*)/g;

/** How many characters of a text a problem quotes. */
const EXCERPT_LENGTH = 40;

/** `text` without one leading mention: the token and the line break or the space behind it. */
function withoutLeadingMention(text: string, mention: string): string {
  if (!text.startsWith(mention)) return text;
  const behind = text.charAt(mention.length);
  return behind === '\n' || behind === ' ' ? text.slice(mention.length + 1) : text;
}

/** Where two texts first differ; the length of the shorter one when one continues the other. */
function firstDifference(a: string, b: string): number {
  let at = 0;
  while (at < a.length && at < b.length && a.charAt(at) === b.charAt(at)) at += 1;
  return at;
}

/** The user ids `text` mentions when all of it is read as chat markup. */
function mentionedInMarkup(text: string): string[] {
  return [...text.matchAll(MENTION)].map((match) => match[1] ?? '');
}

/** How often each user id stands behind a mention bracket that is written as an entity. */
function inertMentions(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const match of text.matchAll(INERT_MENTION)) {
    const id = match[1] ?? '';
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

/**
 * The user ids that Markdown `text` mentions where the chat service acts on a mention, which is
 * everywhere but in code. `neutralizeMarkdown` is the judge of what is code: a mention is live
 * exactly when neutralising the text turns its bracket into an entity.
 */
function mentionedInMarkdown(text: string): string[] {
  const written = inertMentions(text);
  const live: string[] = [];
  for (const [id, count] of inertMentions(neutralizeMarkdown(text))) {
    if (count > (written.get(id) ?? 0)) live.push(id);
  }
  return live;
}

/** The part of `text` where `neutralizeMarkdown` would begin to rewrite it into `inert`, quoted. */
function rewrittenFrom(text: string, inert: string): string {
  const at = firstDifference(text, inert);
  return JSON.stringify(text.slice(at, at + EXCERPT_LENGTH));
}

/**
 * Rule (a): what keeps Markdown from being inert. First the text without a leading mention of
 * the owner, by itself; then, when there is such a mention, the message as it is posted, in which
 * the mention is the only thing neutralising may change.
 */
function markdownProblems(text: string, mention: string): string[] {
  const rest = withoutLeadingMention(text, mention);
  const inert = neutralizeMarkdown(rest);
  if (inert !== rest) {
    return [
      `Markdown is not inert: neutralizeMarkdown would rewrite it from ${rewrittenFrom(rest, inert)} on`,
    ];
  }
  if (rest === text) return [];
  const behind = text.slice(mention.length);
  const inertMention = mention.replace('<', '&lt;').replace('>', '&gt;');
  const posted = neutralizeMarkdown(text);
  if (posted === inertMention + behind) return [];
  const from = posted.startsWith(inertMention)
    ? rewrittenFrom(behind, posted.slice(inertMention.length))
    : JSON.stringify(text.slice(0, EXCERPT_LENGTH));
  return [
    `the mention in front changes how the text behind it is read: as posted, neutralizeMarkdown would rewrite it from ${from} on`,
  ];
}

/** Rule (b): the lines and the fallback of a card that hold a bracket which is not written as an entity. */
function cardProblems(fallback: string, lines: readonly string[], mention: string): string[] {
  const problems: string[] = [];
  if (fallback.includes('<')) problems.push('the card fallback holds a "<" that is not written as an entity');
  for (const [index, line] of lines.entries()) {
    const rest = line === mention ? '' : line.startsWith(`${mention} `) ? line.slice(mention.length) : line;
    if (!rest.includes('<')) continue;
    problems.push(`card line ${index + 1} holds a "<" that is not written as an entity`);
  }
  return problems;
}

/**
 * What the standing rules (a), (b) and (c) find wrong with a message, one sentence for each
 * finding; nothing when the message is safe to post.
 * @param message A message that `outgoingProblem` accepts.
 */
function safetyProblems(message: Outgoing, owner: string): string[] {
  const mention = `<@${owner}>`;
  let problems: string[];
  let mentioned: string[];
  if (message.kind === 'markdown') {
    problems = markdownProblems(message.text, mention);
    mentioned = mentionedInMarkdown(message.text);
  } else {
    const { fallback, lines } = message.card;
    problems = cardProblems(fallback, lines, mention);
    mentioned = [fallback, ...lines].flatMap(mentionedInMarkup);
  }
  const strangers = new Set(mentioned.filter((id) => id !== '' && id !== owner));
  for (const id of strangers) problems.push(`it mentions ${id}, who is not the owner`);
  return problems;
}

/** The judge of Slack's chat profile: the standing rules (a) to (c) as the top of this file words them. */
export const slackSafety: SafetyJudge = safetyProblems;

// ----------------------------------------------------------------------------- helpers

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/** A frozen copy, so neither the caller nor a test can change what was recorded. */
function snapshot<T>(value: T): T {
  return deepFreeze(structuredClone(value));
}

function messageKey(ref: MessageRef): string {
  return `message ${ref.channel} ${ref.ts}`;
}

/** What a post or an upload must stay ordered on: its thread. Top-level messages have no order to keep. */
function threadKey(to: PostTarget): string | undefined {
  return to.threadTs === undefined ? undefined : `thread ${to.channel} ${to.threadTs}`;
}

function toThreadRef(thread: ThreadRef | MessageRef): ThreadRef {
  return 'threadTs' in thread ? thread : { channel: thread.channel, threadTs: thread.ts };
}

function view(stored: Stored): ChatMessage {
  return {
    ...stored,
    ref: { ...stored.ref },
    versions: [...stored.versions],
    reactions: [...stored.reactions],
  };
}

// ----------------------------------------------------------------------------- the fake

/**
 * A `ChatPort` that keeps messages in memory, refuses what the real chat adapter refuses and
 * writes down what the bridge must never send.
 *
 * Messages a person wrote do not come through `ChatPort`; plant them with `userMessage` so that
 * replies and reactions have something real to point at.
 */
export class FakeChat implements ChatPort {
  /**
   * How long each call stays in flight, in clock milliseconds. With the default of zero a call
   * completes on a later promise turn; with a positive value it completes when the clock passes it.
   * Effects are applied when the call is made, as if the request reached the service at once, so a
   * message or a file is in its thread by the time its call resolves.
   */
  latencyMs = 0;

  /**
   * Whether a thread that holds something outlives its first message: see "A thread whose first
   * message was deleted" at the top of this file. False, as on Slack, unless a test sets it.
   */
  threadsOutliveFirstMessage = false;

  /**
   * The user the bridge may mention: the owner of the bridge under test. Every other mention is a
   * problem.
   */
  readonly ownerUserId: string;

  /** The chat profile whose limits and whose shape of a user id the fake holds the bridge to. */
  readonly profile: ChatProfile;

  /**
   * What broke a standing rule, oldest first: one entry for each finding, with the call it was
   * found in. A clean run leaves this empty.
   */
  readonly problems: string[] = [];

  readonly #safety: SafetyJudge;
  readonly #isPlace: (channel: string) => boolean;
  readonly #nameMessage: MessageNamer;
  readonly #clock: Clock;
  readonly #calls: ChatCall[] = [];
  readonly #messages = new Map<string, Stored>();
  readonly #ordered: Stored[] = [];
  readonly #injections = new Map<ChatMethod, Injection[]>();
  readonly #budgets = new Map<ChatMethod, number>();
  readonly #admitted = new Map<ChatMethod, number[]>();
  readonly #flights: Flight[] = [];
  #lastSecond = -1;
  #lastFraction = 0;

  /**
   * @param clock Source of call times, message timestamps and the rate-limit window.
   * @param ownerUserId The user id of the owner, such as `U0000000001`. Throws when it is not
   *   shaped like a user id of the chat profile.
   * @param profile The chat profile the bridge under test writes for; Slack's when none is named.
   * @param safety The judge of that chat profile. Slack's chat profile has `slackSafety` when
   *   none is named; for any other chat profile a judge has to be named, and the constructor
   *   throws when none is.
   * @param isPlace Whether a text is the id of a conversation of the chat service. Slack's shape
   *   when none is named: a channel (C), a direct message (D) or a group (G).
   * @param nameMessage How the chat service names a message. Slack's timestamps when none is
   *   named.
   */
  constructor(
    clock: Clock,
    ownerUserId: string,
    profile: ChatProfile = slackProfile,
    safety?: SafetyJudge,
    isPlace: (channel: string) => boolean = isSlackPlace,
    nameMessage?: MessageNamer,
  ) {
    if (typeof ownerUserId !== 'string' || !profile.mention.isUserId(ownerUserId)) {
      throw new TypeError('FakeChat: ownerUserId must be a chat user id such as U0000000001');
    }
    if (safety === undefined && profile !== slackProfile) {
      throw new TypeError(
        "FakeChat: a chat profile other than Slack's needs the judge of its standing rules",
      );
    }
    this.#clock = clock;
    this.ownerUserId = ownerUserId;
    this.profile = profile;
    this.#safety = safety ?? slackSafety;
    this.#isPlace = isPlace;
    this.#nameMessage = nameMessage ?? (() => this.#mintTs());
  }

  /**
   * A place is the id of a conversation, never the id of a user or a name. The adapter refuses
   * anything else before it sends a request, the place before the content, so the fake does too:
   * `rejected`, and no rate budget is used.
   */
  #checkPlace(channel: unknown): void {
    if (typeof channel !== 'string' || !this.#isPlace(channel)) {
      refuse('channel is not the id of a conversation');
    }
  }

  // --------------------------------------------------------------------------- ChatPort

  /**
   * Post a message and return its reference. Timestamps are strictly increasing across the fake;
   * a fake that is told how messages are named gives the message the name it is told.
   * A message that does not fit is `rejected`, and so is a `to.channel` that is not a conversation
   * id. A reply must name a top-level message that exists in the same channel; otherwise the call
   * fails as `gone`.
   */
  async post(to: PostTarget, message: Outgoing): Promise<MessageRef> {
    const call: PostCall = {
      method: 'post',
      to: snapshot(to),
      message: snapshot(message),
      ref: undefined,
      ...this.#takeOff(threadKey(to)),
    };
    return this.#finish(call, {
      content: () => {
        this.#checkPlace(to.channel);
        checkOutgoing(message, this.profile.limits);
      },
      service: () => {
        this.#checkTarget(to, call.seq);
        const stored = this.#store(to, call.message, 'bridge');
        call.ref = snapshot(stored.ref);
        // The message is there before the caller knows where: an update of it has to wait for this call.
        this.#flights.find((flight) => flight.seq === call.seq)?.keys.push(messageKey(stored.ref));
        return { ...stored.ref };
      },
    });
  }

  /**
   * Replace a message the bridge posted. The new message takes the place of the old one as a
   * whole: buttons, header, lines or code the new one lacks are gone. A message that does not
   * exist, that was deleted, or that a person wrote, is `gone`.
   *
   * An update that starts while another call for the same message is in flight is recorded as a
   * problem, and carried out all the same. So is Markdown that takes the place of a card.
   */
  async update(ref: MessageRef, message: Outgoing): Promise<void> {
    const key = messageKey(ref);
    const busy = this.#inFlight(key);
    const call: UpdateCall = {
      method: 'update',
      ref: snapshot(ref),
      message: snapshot(message),
      ...this.#takeOff(key),
    };
    if (busy.length > 0) {
      const others = busy.map((seq) => `#${seq}`).join(', ');
      this.#report(
        call,
        `it started while call ${others} for the same message was in flight: at most one request is in flight for one message`,
      );
    }
    return this.#finish(call, {
      content: () => {
        this.#checkPlace(ref.channel);
        checkOutgoing(message, this.profile.limits);
      },
      service: () => {
        const stored = this.#find(ref);
        if (stored.author !== 'bridge') {
          notThere(`cant_update_message: ${ref.ts} was not posted by the bridge`);
        }
        stored.content = call.message;
        stored.versions.push(call.message);
        stored.updates += 1;
      },
    });
  }

  /**
   * Add a reaction to an existing message. `emoji` is a name such as `eyes`, with or without the
   * surrounding colons; an emoji character is `rejected`. Repeating a reaction succeeds and changes
   * nothing. A message that does not exist or was deleted is `gone`.
   */
  async react(ref: MessageRef, emoji: string): Promise<void> {
    const call: ReactCall = { method: 'react', ref: snapshot(ref), emoji, ...this.#takeOff(undefined) };
    return this.#finish(call, {
      content: () => this.#checkPlace(ref.channel),
      service: () => {
        const stored = this.#find(ref);
        const name = typeof emoji === 'string' ? emoji.replace(/^:|:$/g, '') : '';
        if (!EMOJI_NAME.test(name)) refuse('invalid_name: a reaction is an emoji name such as eyes');
        if (!stored.reactions.includes(name)) stored.reactions.push(name);
      },
    });
  }

  /**
   * Share a file. Like a posted message it is in its conversation or thread from the moment the
   * call is made, so it is there when the call resolves; `uploads()` lists it. The target follows
   * the same rules as `post`. A file that `fileProblem` refuses is `rejected` with the problem it
   * names: one without a name or without content, and one whose name is too long or holds a path
   * separator or a control character.
   */
  async upload(to: PostTarget, file: ChatFile): Promise<void> {
    const call: UploadCall = {
      method: 'upload',
      to: snapshot(to),
      file: snapshot(file),
      ...this.#takeOff(threadKey(to)),
    };
    return this.#finish(call, {
      content: () => {
        this.#checkPlace(to.channel);
        checkFile(file, this.profile.limits);
      },
      service: () => this.#checkTarget(to, call.seq),
    });
  }

  // --------------------------------------------------------------------------- test setup

  /**
   * Plant a message written by a person, such as the prompt that starts a thread.
   * The bridge can reply to it and react to it, but cannot update it. A person may write
   * anything: the standing rules are for what the bridge sends.
   *
   * @param name The name the chat service gave the message, for a test that knows it: the
   *   message stands under that name. Without one the message is named like every other.
   *   Throws for a name that is no text or is empty, and for one that is taken.
   */
  userMessage(to: PostTarget, text = 'message from a person', name?: string): MessageRef {
    if (name !== undefined && (typeof name !== 'string' || name === '')) {
      throw new TypeError('FakeChat.userMessage: the name of a message is a text that is not empty');
    }
    try {
      this.#checkTarget(to, this.#calls.length + 1);
    } catch (error) {
      throw new Error(`FakeChat.userMessage: ${error instanceof Error ? error.message : String(error)}`);
    }
    return { ...this.#store(to, snapshot<Outgoing>({ kind: 'markdown', text }), 'user', name).ref };
  }

  /**
   * Delete a message for good, as the person who wrote it or an administrator can. From then on
   * every call that names it answers `gone`: an update of it, a reaction to it and, when it was
   * the first message of a thread, every post and every upload into that thread. The replies of
   * such a thread stay where they are and can still be updated: only the place for new ones is
   * gone. Where threads outlive their first message (`threadsOutliveFirstMessage`), a thread
   * that holds something stays a place for new ones as well.
   * `message(ref)` still tells what the message showed; the lists leave it out.
   *
   * Throws when there is no such message.
   */
  deleteMessage(ref: MessageRef): void {
    this.#known(ref).deleted = true;
  }

  /**
   * Make the next call of `method` reject with `error`, before anything else is checked: the call
   * never reaches the service. Calling it again queues another failure behind the first, in one
   * queue with `loseNextAnswer`.
   *
   * @param error An error of any code, as an adapter can produce it: `retryAfterMs` only with
   *   `rate_limited`, where it may be absent, zero or any other time that is not negative.
   */
  failNext(method: ChatMethod, error: ChatError): void {
    checkInjected(error);
    this.#inject(method, { kind: 'fail', error });
  }

  /**
   * Lose the answer to the next call of `method`: the service carries the call out, and the call
   * then rejects with `ChatError('unavailable')`, as when a request was accepted and its answer
   * never arrived. The message exists, the edit is applied, the reaction is added, the file is
   * shared, and the caller cannot know. A caller that sends again makes a second message, and the
   * lists show both; `ChatMessage.answerLost` and `ChatCall.answerLost` tell which one the bridge
   * was never told about.
   *
   * Only an answer can be lost: a call that is refused on its own account (it does not fit, its
   * place is gone, the rate budget is spent) keeps its own error, and the loss waits for the next
   * call of `method` that the service carries out. Until then `pendingFailures()` counts it.
   */
  loseNextAnswer(method: ChatMethod): void {
    this.#inject(method, { kind: 'lose' });
  }

  /**
   * Failures and lost answers that were injected and that no call has met yet. A test that
   * injects one should end with zero.
   */
  pendingFailures(): number {
    let count = 0;
    for (const queue of this.#injections.values()) count += queue.length;
    return count;
  }

  /**
   * Allow at most `perMinute` calls of `method` in any 60 seconds of clock time. A call beyond the
   * budget rejects with `rate_limited` and a `retryAfterMs` after which it would be admitted.
   * A call that `failNext` or the limiter turned away, or whose message or file was refused before
   * it was sent, uses no budget. A call the service refused does: one that names a place that is
   * not there, and a reaction that is not an emoji name. So does a call whose answer was lost.
   * Pass `undefined` to lift the limit.
   */
  rateLimit(method: ChatMethod, perMinute: number | undefined): void {
    if (perMinute === undefined) {
      this.#budgets.delete(method);
      return;
    }
    if (!Number.isInteger(perMinute) || perMinute < 1) {
      throw new RangeError('FakeChat.rateLimit: perMinute must be a positive integer');
    }
    this.#budgets.set(method, perMinute);
  }

  // --------------------------------------------------------------------------- assertions

  /**
   * Fails when a call broke one of the standing rules at the top of this file, and names every
   * finding. Call it at the end of every test.
   */
  assertClean(): void {
    if (this.problems.length === 0) return;
    assert.fail(`FakeChat recorded ${this.problems.length} problem(s):\n- ${this.problems.join('\n- ')}`);
  }

  /** Every call in the order it was made, or only the calls of one method. */
  calls(): ChatCall[];
  calls<M extends ChatMethod>(method: M): Extract<ChatCall, { method: M }>[];
  calls(method?: ChatMethod): ChatCall[] {
    return method === undefined ? [...this.#calls] : this.#calls.filter((call) => call.method === method);
  }

  /**
   * Messages the bridge posted as replies in a thread and that were not deleted, oldest first. A
   * message whose post lost its answer is one of them. Accepts the thread or its root message.
   * Throws when the root never existed, so a wrong reference cannot look like silence.
   */
  thread(thread: ThreadRef | MessageRef): ChatMessage[] {
    const { channel, threadTs } = toThreadRef(thread);
    this.#known({ channel, ts: threadTs });
    return this.#visible()
      .filter((m) => m.ref.channel === channel && m.threadTs === threadTs)
      .map(view);
  }

  /** Messages the bridge posted at the top level of a channel and that were not deleted, oldest first. */
  topLevel(channel: string): ChatMessage[] {
    return this.#visible()
      .filter((m) => m.ref.channel === channel && m.threadTs === undefined)
      .map(view);
  }

  /** The message as it is now, a deleted one as it was last. Throws when there never was such a message. */
  message(ref: MessageRef): ChatMessage {
    return view(this.#known(ref));
  }

  /** What a message shows now, after every update. */
  content(ref: MessageRef): Outgoing {
    return this.#known(ref).content;
  }

  /** How many times a message was updated. */
  updateCount(ref: MessageRef): number {
    return this.#known(ref).updates;
  }

  /** Reaction names on a message, in the order they were added. */
  reactions(ref: MessageRef): string[] {
    return [...this.#known(ref).reactions];
  }

  /** The buttons a message carries now; none for Markdown or for a card whose buttons were removed. */
  buttons(ref: MessageRef): Button[] {
    const content = this.#known(ref).content;
    return content.kind === 'card' ? [...(content.card.buttons ?? [])] : [];
  }

  /**
   * The files that were shared, oldest first: the uploads that resolved and the ones the service
   * carried out before their answer was lost.
   */
  uploads(): UploadCall[] {
    return this.calls('upload').filter((call) => call.error === undefined || call.answerLost);
  }

  /**
   * The largest number of calls of `method` made within any 60 seconds of clock time. Calls that
   * failed count as well: this measures how often the bridge calls, whatever became of the calls.
   */
  peakPerMinute(method: ChatMethod): number {
    const times = this.calls(method).map((call) => call.at);
    let peak = 0;
    let first = 0;
    for (const [last, time] of times.entries()) {
      while (time - (times[first] ?? time) >= MINUTE_MS) first += 1;
      peak = Math.max(peak, last - first + 1);
    }
    return peak;
  }

  /** Calls that started while an earlier call they must stay ordered with was still in flight. */
  overlaps(): ChatCall[] {
    return this.#calls.filter((call) => call.overlapped);
  }

  // --------------------------------------------------------------------------- internals

  #inject(method: ChatMethod, injection: Injection): void {
    const queue = this.#injections.get(method) ?? [];
    queue.push(injection);
    this.#injections.set(method, queue);
  }

  /** The calls in flight that hold `key`, by their position among all calls. */
  #inFlight(key: string): number[] {
    return this.#flights.filter((flight) => flight.keys.includes(key)).map((flight) => flight.seq);
  }

  /** Stamp a new call and count it as in flight, under `key` when it has an order to keep. */
  #takeOff(key: string | undefined): CallCommon {
    const seq = this.#calls.length + 1;
    const overlapped = key !== undefined && this.#inFlight(key).length > 0;
    this.#flights.push({ seq, keys: key === undefined ? [] : [key] });
    return { seq, at: this.#clock.now(), error: undefined, answerLost: false, overlapped };
  }

  #land(seq: number): void {
    const index = this.#flights.findIndex((flight) => flight.seq === seq);
    if (index !== -1) this.#flights.splice(index, 1);
  }

  #report(call: ChatCall, problem: string): void {
    this.problems.push(`FakeChat ${call.method} #${call.seq}: ${problem}`);
  }

  /** Hold a message that is on its way to chat against the standing rules (a) to (d). */
  #judge(call: PostCall | UpdateCall): void {
    // A message that does not fit is never sent, and what it holds may not even be text.
    if (outgoingProblem(call.message, this.profile.limits) !== undefined) return;
    for (const problem of this.#safety(call.message, this.ownerUserId)) this.#report(call, problem);
    if (call.method === 'update' && call.message.kind === 'markdown' && this.#showsCard(call.ref)) {
      this.#report(
        call,
        'Markdown takes the place of a card: what that leaves of the card and its buttons was never measured, so a card is replaced by a card',
      );
    }
  }

  /** Whether `ref` names a message that is there and shows a card now. */
  #showsCard(ref: MessageRef): boolean {
    const stored = this.#messages.get(messageKey(ref));
    return stored !== undefined && !stored.deleted && stored.content.kind === 'card';
  }

  /** Record the call, apply it, keep it in flight for the configured latency, then settle it. */
  async #finish<T>(call: ChatCall, steps: Steps<T>): Promise<T> {
    this.#calls.push(call);
    let attempt: Attempt<T>;
    try {
      if (call.method === 'post' || call.method === 'update') this.#judge(call);
      attempt = this.#attempt(call, steps);
    } catch (error) {
      this.#land(call.seq);
      throw error;
    }
    await this.#flight();
    this.#land(call.seq);
    if (!attempt.ok) throw attempt.error;
    return attempt.value;
  }

  /**
   * Run a call through everything that can refuse it, in the order a real call meets it: an
   * injected failure, the content (which the adapter judges before it sends anything), the rate
   * budget of the service, then the service itself, and last the way back, on which an answer can
   * be lost. Refusals are part of the outcome; anything else is a bug and throws.
   */
  #attempt<T>(call: ChatCall, steps: Steps<T>): Attempt<T> {
    const queue = this.#injections.get(call.method) ?? [];
    try {
      const next = queue[0];
      if (next?.kind === 'fail') {
        queue.shift();
        throw next.error;
      }
      steps.content?.();
      this.#spend(call.method);
      const value = steps.service();
      if (next?.kind !== 'lose') return { ok: true, value };
      queue.shift();
      this.#lose(call);
      throw new ChatError(
        'unavailable',
        `${call.method}: the request was carried out and its answer was lost`,
      );
    } catch (error) {
      if (!(error instanceof ChatError)) throw error;
      call.error = error;
      return { ok: false, error };
    }
  }

  /** Mark a call that the service carried out as one whose answer never arrived. */
  #lose(call: ChatCall): void {
    call.answerLost = true;
    if (call.method !== 'post' || call.ref === undefined) return;
    const made = this.#messages.get(messageKey(call.ref));
    if (made !== undefined) made.answerLost = true;
  }

  /** Count the call against the rate budget of its method, or turn it away when the budget is spent. */
  #spend(method: ChatMethod): void {
    const now = this.#clock.now();
    const recent = (this.#admitted.get(method) ?? []).filter((time) => time > now - MINUTE_MS);
    const budget = this.#budgets.get(method);
    if (budget !== undefined && recent.length >= budget) {
      this.#admitted.set(method, recent);
      const frees = (recent[recent.length - budget] ?? now) + MINUTE_MS;
      throw new ChatError(
        'rate_limited',
        `ratelimited: more than ${budget} ${method} calls per minute`,
        frees - now,
      );
    }
    recent.push(now);
    this.#admitted.set(method, recent);
  }

  #flight(): Promise<void> {
    if (this.latencyMs <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.#clock.after(this.latencyMs, resolve);
    });
  }

  /**
   * Refuse what is meant for a thread that is not there.
   * @param before The position among all calls of the call that asks: what an earlier call
   *   shared into the thread is held by it.
   */
  #checkTarget(to: PostTarget, before: number): void {
    if (to.threadTs === undefined) return;
    const root = this.#messages.get(messageKey({ channel: to.channel, ts: to.threadTs }));
    if (root === undefined) notThere(`thread_not_found: no message ${to.threadTs} in ${to.channel}`);
    if (root.deleted && !(this.threadsOutliveFirstMessage && this.#holdsSomething(to, before))) {
      notThere(`thread_not_found: message ${to.threadTs} in ${to.channel} was deleted`);
    }
    if (root.threadTs !== undefined) {
      notThere(`thread_not_found: ${to.threadTs} is a reply, not a thread root`);
    }
  }

  /** Whether a thread holds a message, deleted or not, or a file that a call before `before` shared. */
  #holdsSomething(to: PostTarget, before: number): boolean {
    const here = (channel: string, threadTs: string | undefined): boolean =>
      channel === to.channel && threadTs === to.threadTs;
    return (
      this.#ordered.some((stored) => here(stored.ref.channel, stored.threadTs)) ||
      this.#calls.some(
        (call) =>
          call.method === 'upload' &&
          call.seq < before &&
          (call.error === undefined || call.answerLost) &&
          here(call.to.channel, call.to.threadTs),
      )
    );
  }

  #find(ref: MessageRef): Stored {
    const stored = this.#messages.get(messageKey(ref));
    if (stored === undefined) notThere(`message_not_found: no message ${ref.ts} in ${ref.channel}`);
    if (stored.deleted) notThere(`message_not_found: message ${ref.ts} in ${ref.channel} was deleted`);
    return stored;
  }

  /** Like `#find`, for assertion helpers: a wrong reference is a mistake in the test, not a chat error. */
  #known(ref: MessageRef): Stored {
    const stored = this.#messages.get(messageKey(ref));
    if (stored === undefined) throw new Error(`FakeChat: no message ${ref.ts} in ${ref.channel}`);
    return stored;
  }

  /** The messages of the bridge that a person can see. */
  #visible(): Stored[] {
    return this.#ordered.filter((stored) => stored.author === 'bridge' && !stored.deleted);
  }

  /**
   * Put a new message in its place, under `name` or under the name the chat service gives it.
   * Throws for a name that a message of the conversation has already: a mistake of the test, or
   * of what it told the fake about names, and no error of the chat.
   */
  #store(to: PostTarget, content: Outgoing, author: Stored['author'], name?: string): Stored {
    const ts = name ?? this.#nameMessage(to);
    if (this.#messages.has(messageKey({ channel: to.channel, ts }))) {
      throw new Error(`FakeChat: a message of ${to.channel} is named ${ts} already`);
    }
    const stored: Stored = {
      ref: { channel: to.channel, ts },
      threadTs: to.threadTs,
      author,
      content,
      versions: [content],
      postedAt: this.#clock.now(),
      updates: 0,
      reactions: [],
      answerLost: false,
      deleted: false,
    };
    this.#messages.set(messageKey(stored.ref), stored);
    this.#ordered.push(stored);
    return stored;
  }

  /** A timestamp in the service's format: clock seconds, a dot, and six digits that order one second. */
  #mintTs(): string {
    const second = Math.floor(this.#clock.now() / 1000);
    if (second > this.#lastSecond) {
      this.#lastSecond = second;
      this.#lastFraction = 0;
    }
    this.#lastFraction += TS_STEP;
    if (this.#lastFraction > 999_999) throw new Error('FakeChat: too many messages in one second');
    return `${String(this.#lastSecond).padStart(10, '0')}.${String(this.#lastFraction).padStart(6, '0')}`;
  }
}
