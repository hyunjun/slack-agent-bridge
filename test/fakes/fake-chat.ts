/**
 * An in-process chat service for scenario tests of the core.
 *
 * It refuses what the real service refuses, because a fake that accepts everything lets a test pass
 * with a message the owner would never see. Every call is recorded with the clock time, failed ones
 * included, so pacing and ordering can be asserted as well as content.
 *
 * Errors follow the Slack adapter. A message the service will never accept as it is (too long,
 * malformed) is `rejected`. A target the service does not know (channel, thread, message) is
 * `unavailable`, because that is how the adapter reports every platform error that is not about
 * the content of the message.
 */

import {
  type Button,
  type Card,
  MARKDOWN_LIMIT,
  type MessageRef,
  type Outgoing,
  type ThreadRef,
} from '../../src/core/types.ts';
import { ChatError, type ChatPort, type Clock, type PostTarget } from '../../src/ports.ts';

/** The four operations of `ChatPort`. */
export type ChatMethod = 'post' | 'update' | 'react' | 'upload';

/** A file as `ChatPort.upload` receives it. */
export type ChatFile = { name: string; content: string; title?: string };

/**
 * What the fake accepts. A message beyond any of these is rejected, never truncated.
 * A card header comes on top of the `cardLines` lines and shares `lineChars`.
 */
export const CHAT_LIMITS = {
  markdownChars: MARKDOWN_LIMIT,
  cardLines: 40,
  lineChars: 3000,
  codeChars: 12_000,
  buttons: 5,
  buttonValueChars: 2000,
  actionIdChars: 255,
  confirmTitleChars: 100,
  confirmTextChars: 300,
  confirmButtonChars: 30,
} as const;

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

type CallCommon = {
  /** Position among all calls to this fake, starting at 1. */
  seq: number;
  /** Clock time at which the call was made. */
  at: number;
  /** The error the call was rejected with; absent when it succeeded. */
  error: ChatError | undefined;
  /**
   * True when an earlier call that must stay ordered with this one was still in flight: another
   * post or upload to the same thread, or another update of the same message. The real service
   * gives no ordering guarantee between such calls.
   */
  overlapped: boolean;
};

/** A recorded `post`. `ref` is what the call returned, absent when it was rejected. */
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
};

type Attempt<T> = { ok: true; value: T } | { ok: false; error: ChatError };

// ----------------------------------------------------------------------------- validation

/** The service will never accept this message as it is. */
function refuse(reason: string): never {
  throw new ChatError('rejected', reason);
}

/** The service does not know the channel, thread or message the call names. */
function unknownTarget(reason: string): never {
  throw new ChatError('unavailable', reason);
}

function isBlank(value: unknown): boolean {
  return typeof value !== 'string' || value.trim() === '';
}

/** Text the service shows in a block: a string of at most `limit` characters. */
function checkLength(what: string, value: unknown, limit: number): void {
  if (typeof value !== 'string') refuse(`invalid_blocks: ${what} is not text`);
  if (value.length > limit) {
    refuse(`invalid_blocks: ${what} has ${value.length} characters (limit ${limit})`);
  }
}

/** Text the service refuses when it is empty: a button label, an action id, a confirm dialog. */
function checkRequiredText(what: string, value: unknown, limit: number): void {
  if (isBlank(value)) refuse(`invalid_blocks: ${what} is empty`);
  checkLength(what, value, limit);
}

function checkMarkdown(text: unknown): void {
  if (typeof text !== 'string' || isBlank(text)) refuse('no_text: markdown text is empty');
  if (text.length > CHAT_LIMITS.markdownChars) {
    refuse(`msg_too_long: markdown text has ${text.length} characters (limit ${CHAT_LIMITS.markdownChars})`);
  }
}

function checkConfirm(what: string, confirm: NonNullable<Button['confirm']>): void {
  checkRequiredText(`${what} confirm title`, confirm.title, CHAT_LIMITS.confirmTitleChars);
  checkRequiredText(`${what} confirm text`, confirm.text, CHAT_LIMITS.confirmTextChars);
  checkRequiredText(`${what} confirm button`, confirm.confirm, CHAT_LIMITS.confirmButtonChars);
  checkRequiredText(`${what} deny button`, confirm.deny, CHAT_LIMITS.confirmButtonChars);
}

function checkButton(what: string, button: Button): void {
  checkRequiredText(`${what} actionId`, button.actionId, CHAT_LIMITS.actionIdChars);
  // The adapter shortens a long label, so only a missing one fails.
  if (isBlank(button.label)) refuse(`invalid_blocks: ${what} label is empty`);
  checkLength(`${what} value`, button.value, CHAT_LIMITS.buttonValueChars);
  if (button.style !== undefined && button.style !== 'primary' && button.style !== 'danger') {
    refuse(`invalid_blocks: ${what} has an unknown style`);
  }
  if (button.confirm !== undefined) checkConfirm(what, button.confirm);
}

function checkButtons(buttons: readonly Button[]): void {
  if (buttons.length > CHAT_LIMITS.buttons) {
    refuse(`invalid_blocks: card has ${buttons.length} buttons (limit ${CHAT_LIMITS.buttons})`);
  }
  const seen = new Set<string>();
  for (const [index, button] of buttons.entries()) {
    const what = `button ${index + 1}`;
    checkButton(what, button);
    if (seen.has(button.actionId)) refuse(`invalid_blocks: ${what} repeats actionId ${button.actionId}`);
    seen.add(button.actionId);
  }
}

/**
 * An empty header, line or code is accepted: the adapter leaves it out instead of sending an empty
 * block. Sizes are what the adapter can fit into the blocks of one message.
 */
function checkCard(card: Card): void {
  if (typeof card !== 'object' || card === null) refuse('invalid_blocks: card is missing');
  if (isBlank(card.fallback)) refuse('no_text: card fallback is empty');
  if (card.header !== undefined) checkLength('card header', card.header, CHAT_LIMITS.lineChars);
  if (!Array.isArray(card.lines)) refuse('invalid_blocks: card lines are missing');
  if (card.lines.length > CHAT_LIMITS.cardLines) {
    refuse(`invalid_blocks: card has ${card.lines.length} lines (limit ${CHAT_LIMITS.cardLines})`);
  }
  for (const [index, line] of card.lines.entries()) {
    checkLength(`card line ${index + 1}`, line, CHAT_LIMITS.lineChars);
  }
  if (card.code !== undefined) checkLength('card code', card.code, CHAT_LIMITS.codeChars);
  if (card.buttons !== undefined) checkButtons(card.buttons);
}

/** Throws `ChatError('rejected')` naming the first limit `message` breaks. */
function checkOutgoing(message: Outgoing): void {
  if (message.kind === 'markdown') checkMarkdown(message.text);
  else if (message.kind === 'card') checkCard(message.card);
  else refuse('invalid message: unknown kind');
}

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
  return `${ref.channel} ${ref.ts}`;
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
 * A `ChatPort` that keeps messages in memory and enforces the limits of the real chat service.
 *
 * Messages a person wrote do not come through `ChatPort`; plant them with `userMessage` so that
 * replies and reactions have something real to point at.
 */
export class FakeChat implements ChatPort {
  /**
   * How long each call stays in flight, in clock milliseconds. With the default of zero a call
   * completes on a later promise turn; with a positive value it completes when the clock passes it.
   * Effects are applied when the call is made, as if the request reached the service at once.
   */
  latencyMs = 0;

  readonly #clock: Clock;
  readonly #calls: ChatCall[] = [];
  readonly #messages = new Map<string, Stored>();
  readonly #ordered: Stored[] = [];
  readonly #failures = new Map<ChatMethod, ChatError[]>();
  readonly #budgets = new Map<ChatMethod, number>();
  readonly #admitted = new Map<ChatMethod, number[]>();
  readonly #inFlight = new Map<string, number>();
  #lastSecond = -1;
  #lastFraction = 0;

  /** @param clock Source of call times, message timestamps and the rate-limit window. */
  constructor(clock: Clock) {
    this.#clock = clock;
  }

  // --------------------------------------------------------------------------- ChatPort

  /**
   * Post a message and return its reference. Timestamps are strictly increasing across the fake.
   * A reply must name a top-level message that exists in the same channel; otherwise the call
   * fails as `unavailable`. A message that breaks a limit is `rejected`.
   */
  async post(to: PostTarget, message: Outgoing): Promise<MessageRef> {
    const key = this.#threadKey(to);
    const call: PostCall = {
      method: 'post',
      to: snapshot(to),
      message: snapshot(message),
      ref: undefined,
      ...this.#stamp(key),
    };
    return this.#finish(call, key, () => {
      this.#checkTarget(to);
      checkOutgoing(message);
      const stored = this.#store(to, call.message, 'bridge');
      call.ref = snapshot(stored.ref);
      return { ...stored.ref };
    });
  }

  /** Replace the content of a message the bridge posted. A missing or foreign message is `unavailable`. */
  async update(ref: MessageRef, message: Outgoing): Promise<void> {
    const key = `message ${messageKey(ref)}`;
    const call: UpdateCall = {
      method: 'update',
      ref: snapshot(ref),
      message: snapshot(message),
      ...this.#stamp(key),
    };
    return this.#finish(call, key, () => {
      const stored = this.#find(ref);
      if (stored.author !== 'bridge') {
        unknownTarget(`cant_update_message: ${ref.ts} was not posted by the bridge`);
      }
      checkOutgoing(message);
      stored.content = call.message;
      stored.versions.push(call.message);
      stored.updates += 1;
    });
  }

  /**
   * Add a reaction to an existing message. `emoji` is a name such as `eyes`, with or without the
   * surrounding colons; an emoji character is `rejected`. Repeating a reaction succeeds and changes
   * nothing, because the adapter treats "already there" as done.
   */
  async react(ref: MessageRef, emoji: string): Promise<void> {
    const call: ReactCall = { method: 'react', ref: snapshot(ref), emoji, ...this.#stamp(undefined) };
    return this.#finish(call, undefined, () => {
      const stored = this.#find(ref);
      const name = typeof emoji === 'string' ? emoji.replace(/^:|:$/g, '') : '';
      if (!EMOJI_NAME.test(name)) refuse('invalid_name: a reaction is an emoji name such as eyes');
      if (!stored.reactions.includes(name)) stored.reactions.push(name);
    });
  }

  /** Record a file upload. The target follows the same rules as `post`; a file needs a name and content. */
  async upload(to: PostTarget, file: ChatFile): Promise<void> {
    const key = this.#threadKey(to);
    const call: UploadCall = {
      method: 'upload',
      to: snapshot(to),
      file: snapshot(file),
      ...this.#stamp(key),
    };
    return this.#finish(call, key, () => {
      this.#checkTarget(to);
      if (isBlank(file.name)) refuse('invalid file: name is empty');
      if (typeof file.content !== 'string' || file.content === '') refuse('invalid file: content is empty');
    });
  }

  // --------------------------------------------------------------------------- test setup

  /**
   * Plant a message written by a person, such as the prompt that starts a thread.
   * The bridge can reply to it and react to it, but cannot update it.
   */
  userMessage(to: PostTarget, text = 'message from a person'): MessageRef {
    try {
      this.#checkTarget(to);
    } catch (error) {
      throw new Error(`FakeChat.userMessage: ${error instanceof Error ? error.message : String(error)}`);
    }
    return { ...this.#store(to, snapshot<Outgoing>({ kind: 'markdown', text }), 'user').ref };
  }

  /**
   * Make the next call of `method` reject with `error`, before anything else is checked.
   * Calling it again queues another failure behind the first.
   */
  failNext(method: ChatMethod, error: ChatError): void {
    if (!(error instanceof ChatError)) throw new TypeError('FakeChat.failNext: error must be a ChatError');
    const queue = this.#failures.get(method) ?? [];
    queue.push(error);
    this.#failures.set(method, queue);
  }

  /** Injected failures that no call has consumed yet. A test that injects one should end with zero. */
  pendingFailures(): number {
    let count = 0;
    for (const queue of this.#failures.values()) count += queue.length;
    return count;
  }

  /**
   * Allow at most `perMinute` calls of `method` in any 60 seconds of clock time. A call beyond the
   * budget rejects with `rate_limited` and a `retryAfterMs` after which it would be admitted.
   * A call the limiter or `failNext` turned away uses no budget; a call refused for its content does.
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

  /** Every call in the order it was made, or only the calls of one method. */
  calls(): ChatCall[];
  calls<M extends ChatMethod>(method: M): Extract<ChatCall, { method: M }>[];
  calls(method?: ChatMethod): ChatCall[] {
    return method === undefined ? [...this.#calls] : this.#calls.filter((call) => call.method === method);
  }

  /**
   * Messages the bridge posted as replies in a thread, oldest first. Accepts the thread or its root
   * message. Throws when the root does not exist, so a wrong reference cannot look like silence.
   */
  thread(thread: ThreadRef | MessageRef): ChatMessage[] {
    const { channel, threadTs } = toThreadRef(thread);
    this.#known({ channel, ts: threadTs });
    return this.#ordered
      .filter((m) => m.author === 'bridge' && m.ref.channel === channel && m.threadTs === threadTs)
      .map(view);
  }

  /** Messages the bridge posted at the top level of a channel, oldest first. */
  topLevel(channel: string): ChatMessage[] {
    return this.#ordered
      .filter((m) => m.author === 'bridge' && m.ref.channel === channel && m.threadTs === undefined)
      .map(view);
  }

  /** The message as it is now. Throws when there is no such message. */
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

  /** Uploads that succeeded, oldest first. */
  uploads(): UploadCall[] {
    return this.calls('upload').filter((call) => call.error === undefined);
  }

  /**
   * The largest number of calls of `method` made within any 60 seconds of clock time.
   * Rejected calls count: the service counts requests, not successes.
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

  /** Stamp a new call and count it as in flight under `key`. */
  #stamp(key: string | undefined): CallCommon {
    const flying = key === undefined ? 0 : (this.#inFlight.get(key) ?? 0);
    if (key !== undefined) this.#inFlight.set(key, flying + 1);
    return { seq: this.#calls.length + 1, at: this.#clock.now(), error: undefined, overlapped: flying > 0 };
  }

  #land(key: string | undefined): void {
    if (key === undefined) return;
    const flying = (this.#inFlight.get(key) ?? 1) - 1;
    if (flying > 0) this.#inFlight.set(key, flying);
    else this.#inFlight.delete(key);
  }

  /** Record the call, apply it, keep it in flight for the configured latency, then settle it. */
  async #finish<T>(call: ChatCall, key: string | undefined, effect: () => T): Promise<T> {
    this.#calls.push(call);
    let attempt: Attempt<T>;
    try {
      attempt = this.#attempt(call, effect);
    } catch (error) {
      this.#land(key);
      throw error;
    }
    await this.#flight();
    this.#land(key);
    if (!attempt.ok) throw attempt.error;
    return attempt.value;
  }

  /** Run the service side of a call. Refusals are part of the outcome; anything else is a bug and throws. */
  #attempt<T>(call: ChatCall, effect: () => T): Attempt<T> {
    try {
      this.#admit(call.method);
      return { ok: true, value: effect() };
    } catch (error) {
      if (!(error instanceof ChatError)) throw error;
      call.error = error;
      return { ok: false, error };
    }
  }

  /** Injected failures first, then the rate budget. */
  #admit(method: ChatMethod): void {
    const injected = this.#failures.get(method)?.shift();
    if (injected !== undefined) throw injected;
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

  /** Ordering key of a post or upload: replies in one thread must not overlap. */
  #threadKey(to: PostTarget): string | undefined {
    return to.threadTs === undefined ? undefined : `thread ${to.channel} ${to.threadTs}`;
  }

  #checkTarget(to: PostTarget): void {
    if (typeof to.channel !== 'string' || !CHANNEL_ID.test(to.channel)) {
      unknownTarget('channel_not_found: channel is not a conversation id');
    }
    if (to.threadTs === undefined) return;
    const root = this.#messages.get(messageKey({ channel: to.channel, ts: to.threadTs }));
    if (root === undefined) unknownTarget(`thread_not_found: no message ${to.threadTs} in ${to.channel}`);
    if (root.threadTs !== undefined) {
      unknownTarget(`thread_not_found: ${to.threadTs} is a reply, not a thread root`);
    }
  }

  #find(ref: MessageRef): Stored {
    const stored = this.#messages.get(messageKey(ref));
    if (stored === undefined) unknownTarget(`message_not_found: no message ${ref.ts} in ${ref.channel}`);
    return stored;
  }

  /** Like `#find`, for assertion helpers: a wrong reference is a mistake in the test, not a chat error. */
  #known(ref: MessageRef): Stored {
    const stored = this.#messages.get(messageKey(ref));
    if (stored === undefined) throw new Error(`FakeChat: no message ${ref.ts} in ${ref.channel}`);
    return stored;
  }

  #store(to: PostTarget, content: Outgoing, author: Stored['author']): Stored {
    const stored: Stored = {
      ref: { channel: to.channel, ts: this.#mintTs() },
      threadTs: to.threadTs,
      author,
      content,
      versions: [content],
      postedAt: this.#clock.now(),
      updates: 0,
      reactions: [],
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
