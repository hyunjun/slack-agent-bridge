/**
 * An in-process chat service for scenario tests of the core.
 *
 * It refuses what the real chat adapter refuses, because a fake that accepts everything lets a test
 * pass with a message the owner would never see. Every call is recorded with the clock time, failed
 * ones included, so pacing and ordering can be asserted as well as content.
 *
 * Errors carry the codes of `ChatPort`:
 *
 * - `rejected`: the message does not fit into one chat message. `outgoingProblem` of
 *   `core/cards.ts` decides that, as it does for the chat adapter, and the problem it names is the
 *   text of the error. Such a message is never sent, so it uses no rate budget, and the same goes
 *   for a file without a name or without content. A reaction that is not an emoji name is
 *   `rejected` as well, but by the service: that call was sent and uses rate budget.
 * - `gone`: the place the call names is not there. That is a channel that is not a conversation, a
 *   thread whose first message does not exist, a message that does not exist and, for an update,
 *   a message the bridge did not post.
 * - `rate_limited`: the call went beyond a budget set with `rateLimit`.
 * - `unauthorized` and `unavailable` do not arise by themselves. A test injects them with
 *   `failNext`, which takes an error of any code.
 */

import { outgoingProblem } from '../../src/core/cards.ts';
import type { Button, MessageRef, Outgoing, ThreadRef } from '../../src/core/types.ts';
import { ChatError, type ChatPort, type Clock, type PostTarget } from '../../src/ports.ts';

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

/** The two steps of a call that can refuse it, apart from injected failures and the rate budget. */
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

/** The conversation, the thread or the message the call names is not there. */
function notThere(reason: string): never {
  throw new ChatError('gone', reason);
}

function isBlank(value: unknown): boolean {
  return typeof value !== 'string' || value.trim() === '';
}

/** Throws `ChatError('rejected')` with the problem `outgoingProblem` finds in `message`, if it finds one. */
function checkOutgoing(message: Outgoing): void {
  const problem = outgoingProblem(message);
  if (problem !== undefined) refuse(problem);
}

/** A file needs a name and content. */
function checkFile(file: ChatFile): void {
  if (typeof file !== 'object' || file === null) refuse('invalid file: file is missing');
  if (isBlank(file.name)) refuse('invalid file: name is empty');
  if (typeof file.content !== 'string' || file.content === '') refuse('invalid file: content is empty');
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
 * A `ChatPort` that keeps messages in memory and refuses what the real chat adapter refuses.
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
   * A message that does not fit is `rejected`. `to.channel` must be a conversation id, and a reply
   * must name a top-level message that exists in the same channel; otherwise the call fails as `gone`.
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
    return this.#finish(call, key, {
      content: () => checkOutgoing(message),
      service: () => {
        this.#checkTarget(to);
        const stored = this.#store(to, call.message, 'bridge');
        call.ref = snapshot(stored.ref);
        return { ...stored.ref };
      },
    });
  }

  /**
   * Replace a message the bridge posted. The new message takes the place of the old one as a
   * whole: buttons, header, lines or code the new one lacks are gone. A message that does not
   * exist, or that a person wrote, is `gone`.
   */
  async update(ref: MessageRef, message: Outgoing): Promise<void> {
    const key = `message ${messageKey(ref)}`;
    const call: UpdateCall = {
      method: 'update',
      ref: snapshot(ref),
      message: snapshot(message),
      ...this.#stamp(key),
    };
    return this.#finish(call, key, {
      content: () => checkOutgoing(message),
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
   * nothing. A message that does not exist is `gone`.
   */
  async react(ref: MessageRef, emoji: string): Promise<void> {
    const call: ReactCall = { method: 'react', ref: snapshot(ref), emoji, ...this.#stamp(undefined) };
    return this.#finish(call, undefined, {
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
   * the same rules as `post`; a file needs a name and content.
   */
  async upload(to: PostTarget, file: ChatFile): Promise<void> {
    const key = this.#threadKey(to);
    const call: UploadCall = {
      method: 'upload',
      to: snapshot(to),
      file: snapshot(file),
      ...this.#stamp(key),
    };
    return this.#finish(call, key, {
      content: () => checkFile(file),
      service: () => this.#checkTarget(to),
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
   *
   * @param error An error of any code, as an adapter can produce it: `retryAfterMs` only with
   *   `rate_limited`, where it may be absent, zero or any other time that is not negative.
   */
  failNext(method: ChatMethod, error: ChatError): void {
    checkInjected(error);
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
   * A call that `failNext` or the limiter turned away, or whose message or file was refused before
   * it was sent, uses no budget. A call the service refused does: one that names a place that is
   * not there, and a reaction that is not an emoji name. Pass `undefined` to lift the limit.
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
  async #finish<T>(call: ChatCall, key: string | undefined, steps: Steps<T>): Promise<T> {
    this.#calls.push(call);
    let attempt: Attempt<T>;
    try {
      attempt = this.#attempt(call, steps);
    } catch (error) {
      this.#land(key);
      throw error;
    }
    await this.#flight();
    this.#land(key);
    if (!attempt.ok) throw attempt.error;
    return attempt.value;
  }

  /**
   * Run a call through everything that can refuse it, in the order a real call meets it: an
   * injected failure, the content (which the adapter judges before it sends anything), the rate
   * budget of the service, then the service itself. Refusals are part of the outcome; anything
   * else is a bug and throws.
   */
  #attempt<T>(call: ChatCall, steps: Steps<T>): Attempt<T> {
    try {
      const injected = this.#failures.get(call.method)?.shift();
      if (injected !== undefined) throw injected;
      steps.content?.();
      this.#spend(call.method);
      return { ok: true, value: steps.service() };
    } catch (error) {
      if (!(error instanceof ChatError)) throw error;
      call.error = error;
      return { ok: false, error };
    }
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

  /** Ordering key of a post or upload: replies in one thread must not overlap. */
  #threadKey(to: PostTarget): string | undefined {
    return to.threadTs === undefined ? undefined : `thread ${to.channel} ${to.threadTs}`;
  }

  #checkTarget(to: PostTarget): void {
    if (typeof to.channel !== 'string' || !CHANNEL_ID.test(to.channel)) {
      notThere('channel_not_found: channel is not a conversation id');
    }
    if (to.threadTs === undefined) return;
    const root = this.#messages.get(messageKey({ channel: to.channel, ts: to.threadTs }));
    if (root === undefined) notThere(`thread_not_found: no message ${to.threadTs} in ${to.channel}`);
    if (root.threadTs !== undefined) {
      notThere(`thread_not_found: ${to.threadTs} is a reply, not a thread root`);
    }
  }

  #find(ref: MessageRef): Stored {
    const stored = this.#messages.get(messageKey(ref));
    if (stored === undefined) notThere(`message_not_found: no message ${ref.ts} in ${ref.channel}`);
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
