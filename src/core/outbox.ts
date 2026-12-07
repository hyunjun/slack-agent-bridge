/**
 * Everything the bridge sends to chat goes through here. The chat port makes one request per call
 * and reports what went wrong; this module decides when to send, in which order, and what to do
 * about each failure.
 *
 * ## Two lanes
 *
 * The reliable lane carries what the owner must see: answers, approval cards, errors, notices,
 * and the replacement of a card. Items for one thread leave in the order they were handed in,
 * one request at a time per thread. All threads of one conversation share its pace: no two
 * requests into the same conversation start less than `postIntervalMs` apart. A durable item is
 * in the store until it has been sent or given up, so a restart still delivers it (`recover`).
 *
 * The activity lane carries the one message per session that shows a turn in progress. It is
 * edited in place, and every edit carries the state that is the latest when it starts. States in
 * between may be skipped; the latest state is not: edits are made until one that carries it gets
 * through, unless the chat service rejects that state or the message is gone (see the table of
 * failures). Edits of one message are at least
 * `max(activityIntervalMs, activityPerSessionMs x messages being shown)` apart, and all edits
 * together never exceed `activityPerMinute`. The first post of an activity message and its last
 * state travel on the reliable lane of its thread. The distance is kept between edits, and the
 * post is not one: the first edit of a message goes at once after its first post, as far as
 * `activityPerMinute` allows.
 *
 * At most one request is in flight for one message, whichever lane it comes from.
 *
 * A clock that is set back delays a pace by at most one interval of that pace, however far it
 * was set back: the next slot of a conversation is at most `postIntervalMs` away, the next edit
 * of a message at most the distance between two edits, and the edits that count towards
 * `activityPerMinute` count for at most one minute more.
 *
 * ## The activity message
 *
 * `activity` answers with the place of the message once its first post was made, and with
 * nothing when that post was given up. It does not say why: a thread that is gone and a card the
 * chat service refused answer alike, so a caller learns that the thread is gone only from the
 * `Delivery` of the next item it posts there. Every call of one key gets the same answer until
 * `endActivity`, also after `stop()`: a key the outbox knows keeps its answer although nothing
 * more is sent.
 *
 * `endActivity` hands in the last state, which is durable. Its promise resolves when the message
 * shows the last state, when the last state was given up or there is no message to show it in,
 * and when the outbox is stopped.
 *
 * ## What each failure of the chat port means
 *
 * | code           | reliable lane                                                          | activity edits  |
 * | -------------- | ---------------------------------------------------------------------- | --------------- |
 * | `rate_limited` | wait what the service asked for, then the same request                 | edit again      |
 * | `unavailable`  | try again after a delay that doubles from `retryMinMs` to `retryMaxMs` | edit again      |
 * | `rejected`     | try the next alternative; with none left, give the item up             | skip this state |
 * | `gone`         | give the item up                                                       | stop editing    |
 * | `unauthorized` | try again every `unauthorizedRetryMs`; logged once as an error         | edit again      |
 *
 * A rate limit that names a delay is waited out, but never for less than `retryMinMs` and never
 * for more than `retryMaxWaitMs` at a time; one that names none backs off like `unavailable`.
 *
 * `unavailable` and `unauthorized` are retried for as long as nothing gets through. One item must
 * not hold up its thread for ever while the service works for others. A failure of one of these
 * two kinds counts against the request when another request of the outbox, never one of the
 * item's own, got through since the item last failed, in whatever way it failed then. The first
 * failure of an item never counts, and a rate limit never does. A request with `poisonAttempts`
 * failures that count is treated as `rejected`; each alternative of an item has its own count.
 * So an item is given up only while other requests keep getting through between its failures:
 * then the message is the problem, not the service. While the service is down for everybody
 * nothing gets through, so at most one more failure of an item counts, for a request that got
 * through just before; what the item has to send after that is repeated for as long as the
 * outage lasts.
 *
 * The replacement of a message (`update`) is cosmetic unless it is handed in as durable. A
 * cosmetic one is given up after `updateAttempts` failures of any kind and is not kept across a
 * restart, which suits a replacement whose loss leaves nothing wrong behind (the line put on a
 * clicked card whose request is no longer open). It does not suit a replacement that nobody would
 * hand in again: the run that closes an activity message a previous run left open is the last
 * to know where that message is, so when its replacement is lost, the message shows a turn in
 * progress, with its stop button, for good. Such a replacement is handed in as durable. It is
 * then no cosmetic edit, and neither is the last state of an activity message:
 * `updateAttempts` applies to neither. Each is repeated like a post, by a later run as well
 * when this one stops first, and is given up for what a post is given up for: it is `rejected`,
 * its place is `gone`, or its failures count while other requests get through.
 *
 * An edit of the activity lane that fails as `rate_limited`, `unavailable` or `unauthorized` is
 * followed by another edit of that message, which carries the state that is the latest by then:
 * the one that failed, when no newer one was handed in. It waits for the pace of edits like any
 * edit, and after the failure for `retryMinMs`, whichever of the three it was; only a rate limit
 * that names a delay makes it wait for that delay instead, within the bounds given under the
 * table. Such a failure never counts against a state, whatever else gets through meanwhile: the
 * edits go on for as long as the activity lasts.
 *
 * An edit of the activity lane that is `rejected` is not repeated: the chat service refused the
 * card it carried, not the message. The message goes on showing what it showed, and the state
 * that follows the rejected one is sent like any other, when the pace allows.
 *
 * `unauthorized` is logged as an error once until a request gets through again: one line for
 * both lanes and the reactions together, however many requests are refused meanwhile.
 *
 * A place that is `gone` ends the item, whichever of its requests found it so, and its
 * `Delivery` says `gone`. That holds for a message with a file in front of it also when it was
 * the file that found the place gone: `attachment` says that the file itself could not be
 * shared. No fallback of a file is posted into a place that is gone.
 *
 * A failure holds back the items behind it in the same thread and nothing else. An item that is
 * given up is removed from the store and reported to its caller with the reason. Nothing here
 * throws to its caller, no promise it returns rejects, and no request is repeated in a tight loop.
 *
 * A reaction is outside both lanes: it is sent at once and takes no slot. `rate_limited` and
 * `unavailable` are tried again; `reactAttempts` is the number of attempts in all, the first one
 * included, and no attempt starts later than `reactWithinMs` after the call. A reaction that
 * could not be added is logged and nothing else.
 *
 * ## The store
 *
 * Three kinds of item are durable:
 *
 * - a message or a file, when its caller asks for it (`post` and `upload` with `durable`);
 * - the last state of an activity message (`endActivity`), always;
 * - the replacement of a message, when its caller asks for it (`update` with `durable`).
 *
 * A durable item is stored when it is handed in (as part of the caller's `Store.batch`, when
 * there is one) and removed when it was sent or given up. When the store fails, at once or when
 * the caller's batch is written, the item is still sent. A replacement, and a last state whose
 * message exists, are stored with the place of the message they change
 * (`PendingPost.replaces`): the run that finds such an item in the store applies it as an edit
 * of that message, in its place in the order of the store (`recover`).
 *
 * ## Idle, drained, stopped
 *
 * `idle()` resolves when the reliable lane holds nothing that could be sent now: every thread is
 * empty, or what it holds waits for the clock (for the next slot of its conversation, or to be
 * repeated). `drained()` resolves when the reliable lane holds nothing at all: no item is queued,
 * none waits for its slot or to be repeated, none is in flight. The difference is what waits for
 * the clock. After `idle()` it is still to be sent, and a `stop()` at that moment leaves it
 * unsent, the durable items in the store until the next run; after `drained()` there is nothing
 * for `stop()` to leave behind. `drained()` has no deadline: while an item is repeated it goes on
 * waiting, so whoever shuts down sets one. Neither waits for an edit of the activity lane or for
 * a reaction; the first post and the last state of an activity message are items of the reliable
 * lane like any other. `drained()` answers for the moment at which the lane became empty: what a
 * caller hands in on being told of the delivery that emptied it comes after that moment and is
 * not waited for.
 *
 * After `stop()` nothing is sent. What is queued is reported as `stopped`, durable items stay in
 * the store, and every promise of `idle()` and `drained()` resolves: those that were waiting, and
 * at once those asked for later.
 */

import type {
  ChatErrorCode,
  ChatPort,
  Clock,
  IdGen,
  Logger,
  PendingPost,
  PostTarget,
  Store,
} from '../ports.ts';
import { slackProfile } from './profile.ts';
import type { Card, MessageRef, Outgoing } from './types.ts';

export type OutboxOptions = {
  /** Shortest time between the starts of two requests into the same conversation on the reliable lane. */
  postIntervalMs: number;
  /** Shortest time between two edits of one activity message. */
  activityIntervalMs: number;
  /** The interval between edits of one message is at least this times the number of messages being shown. */
  activityPerSessionMs: number;
  /** Most activity edits per minute, all sessions together. */
  activityPerMinute: number;
  /** Shortest wait before a request is repeated, whatever the chat service said. */
  retryMinMs: number;
  /** Longest wait between two attempts while the service is unavailable. */
  retryMaxMs: number;
  /** Wait between two attempts of an item of the reliable lane while the service does not accept this app. */
  unauthorizedRetryMs: number;
  /** Longest single wait, whatever the chat service asked for. */
  retryMaxWaitMs: number;
  /**
   * Failures after which a request is treated as rejected. A failure is one of them only when
   * another request got through since the item last failed.
   */
  poisonAttempts: number;
  /** Failures after which the replacement of a message is given up, unless it is durable. */
  updateAttempts: number;
  /**
   * Attempts to add a reaction, the first one included, and the time after the call in which
   * each of them starts.
   */
  reactAttempts: number;
  reactWithinMs: number;
};

/**
 * The options of an outbox that is handed none. Its first four are the pace of Slack's chat
 * profile; an outbox for another chat service is handed the pace of its chat profile as options
 * (`createRuntime`). The others say how failures are met and are the same for every service.
 */
export const DEFAULT_OUTBOX_OPTIONS: OutboxOptions = {
  ...slackProfile.pace,
  retryMinMs: 1000,
  retryMaxMs: 30_000,
  unauthorizedRetryMs: 300_000,
  retryMaxWaitMs: 300_000,
  poisonAttempts: 5,
  updateAttempts: 5,
  reactAttempts: 3,
  reactWithinMs: 8000,
};

export type OutboxDeps = {
  chat: ChatPort;
  store: Store;
  clock: Clock;
  ids: IdGen;
  logger: Logger;
  options?: Partial<OutboxOptions>;
};

/** What became of an item on the reliable lane. */
export type Delivery =
  /** A post: where the message is. A file: `ref` is absent. */
  | { ok: true; ref?: MessageRef }
  /**
   * `gone`: the place it was meant for does not exist. `rejected`: the chat service refused it in
   * every form, or kept failing while other requests got through. `attachment`: the file that had
   * to go first could not be shared, so the message was not posted. `stopped`: the outbox was
   * stopped first; a durable item is then still in the store.
   */
  | { ok: false; reason: 'gone' | 'rejected' | 'attachment' | 'stopped' };

export type PostOptions = {
  /** Keep the item in the store until it has been sent or given up. Default false. */
  durable?: boolean;
  /** Tried in order when the chat service rejects the message as it is. Stored with a durable item. */
  alternatives?: readonly Outgoing[];
  /**
   * A file that belongs in front of the message: it is shared first, and the message is posted
   * only when that worked. Not allowed together with `durable`.
   */
  attachment?: { name: string; content: string };
  /** The session the item belongs to, kept with a durable item for whoever reads the store. */
  sessionId?: string;
};

export type UploadOptions = {
  durable?: boolean;
  /** Posted in order, each as a message of its own, when the file cannot be shared. */
  fallback?: readonly Outgoing[];
  sessionId?: string;
};

export type UpdateOptions = {
  /**
   * Keep the replacement in the store until it has been applied or given up, and repeat it like
   * the last state of an activity message: `updateAttempts` does not apply to it. Default false;
   * only `true` asks for it.
   */
  durable?: boolean;
};

export interface Outbox {
  /**
   * Queue a message that must arrive. Resolves when it was posted or given up.
   * A durable message is in the store before this returns.
   */
  post(to: PostTarget, message: Outgoing, options?: PostOptions): Promise<Delivery>;
  /** Queue a file, in order with the posts of its thread. Resolves when it was shared or given up. */
  upload(
    to: PostTarget,
    file: { name: string; content: string; title?: string },
    options?: UploadOptions,
  ): Promise<Delivery>;
  /**
   * Queue the replacement of a message, in order with the items of `thread`. Resolves with
   * whether it was applied: with false when it was given up, and when the outbox was stopped
   * first. Without `durable` it is given up after `updateAttempts` failures and is not kept
   * across a restart. A durable replacement is in the store before this returns, as an item
   * that names the message it replaces; a stop leaves it there for the next run, and so does a
   * call that is made after the stop.
   * @param thread The thread the message is in, so that the replacement keeps its place among
   *   that thread's items; the message's own conversation at top level when absent.
   */
  update(ref: MessageRef, message: Outgoing, thread?: PostTarget, options?: UpdateOptions): Promise<boolean>;
  /**
   * Add a reaction, outside both lanes and at once. A `rate_limited` or `unavailable` answer is
   * tried again: `reactAttempts` attempts in all, the first one included, none of which starts
   * later than `reactWithinMs` after this call. Then the failure is logged.
   */
  react(ref: MessageRef, emoji: string): void;
  /**
   * Show `card` as the activity message of `key`. The first call for a key posts the message on
   * the reliable lane of its thread; later calls edit it in place when the pace allows, and only
   * the latest card is ever sent.
   *
   * @returns Where the message is, once its first post was made; undefined when that post was
   *   given up, whether the place is gone or the card was refused. The same answer for every call
   *   of one key until `endActivity`, also after `stop()`.
   */
  activity(key: string, to: PostTarget, card: Card): Promise<MessageRef | undefined>;
  /**
   * Make `card` the last state of the activity message of `key`. The key is forgotten when this
   * is called: a later `activity` with the same key starts a new message, which is posted after
   * this last state. One message either way: while the first post is still waiting, `card` takes
   * its place; while it is in flight, `card` is applied as an edit once the post has resolved.
   * The last state is durable. Does nothing for a key without activity.
   *
   * Resolves when the message shows `card`, when the last state was given up or there is no
   * message to show it in, and when the outbox is stopped.
   */
  endActivity(key: string, card: Card): Promise<void>;
  /**
   * Queue every item a previous run left in the store, in the order the store lists them. Call
   * once, before anything else is queued. An item that is given up is removed like any other.
   */
  recover(): void;
  /**
   * Resolves when the reliable lane holds nothing that could be sent now: every queue is empty or
   * waits for the clock. What waits for the clock is still to be sent, so this is not the moment
   * to stop (`drained`). For tests, which move the clock themselves.
   */
  idle(): Promise<void>;
  /**
   * Resolves when the reliable lane holds nothing at all: no item is queued, none waits for its
   * slot or to be repeated, none is in flight. Unlike `idle()` it waits for what waits for the
   * clock, so a `stop()` that follows it leaves nothing unsent. It has no deadline of its own:
   * while the chat service takes nothing it waits for as long as the items are repeated, and
   * whoever shuts down races it against one. An edit of the activity lane and a reaction are not
   * waited for.
   *
   * It resolves after the callers of the items were told what became of them, and answers for the
   * moment the last item was done with: what the caller of that item hands in on being told is
   * not waited for. `stop()` resolves it, and after `stop()` it resolves at once. It never rejects.
   */
  drained(): Promise<void>;
  /**
   * Stop sending. Queued items resolve as `stopped`; durable ones stay in the store. Every promise
   * of `idle()` and `drained()` resolves.
   */
  stop(): void;
}

// ----------------------------------------------------------------------------- what is sent

/** The window in which `activityPerMinute` is counted. */
const MINUTE_MS = 60_000;

/** What the id of a stored item starts with. */
const STORED_ID_PREFIX = 'post';

/** The options that count something: whole numbers of at least one. The others are times. */
const COUNTS: readonly (keyof OutboxOptions)[] = [
  'activityPerMinute',
  'poisonAttempts',
  'updateAttempts',
  'reactAttempts',
];

const CHAT_ERROR_CODES: readonly ChatErrorCode[] = [
  'rate_limited',
  'rejected',
  'gone',
  'unauthorized',
  'unavailable',
];

/** A file as the chat port shares it. */
type FileContent = { name: string; content: string; title?: string };

/** One call of the chat port on either lane. */
type Request =
  | { op: 'post'; to: PostTarget; message: Outgoing }
  | { op: 'upload'; to: PostTarget; file: FileContent }
  | { op: 'update'; ref: MessageRef; message: Outgoing };

/** What a request came to. `ref` is where the message is that a post made. */
type Outcome = { ok: true; ref: MessageRef | undefined } | { ok: false; error: unknown };

/** Whether an item has another request to make. */
type Progress = 'more' | 'done';

/** Why an item ends although it has not sent all it had. */
type Abandoned = 'gone' | 'rejected' | 'stopped';

/**
 * An item of the reliable lane: one thing a caller handed in, sent as one request or as several,
 * one after the other. The queue of its thread asks the item what to send, tells it what came of
 * that and counts its failures; the item knows what follows what.
 */
type Item = {
  /** What the item is, for log lines. */
  readonly kind: 'post' | 'file' | 'update' | 'activity' | 'last state';
  /**
   * True for a replacement handed in through `update` that is not durable: given up after
   * `updateAttempts` failures.
   */
  readonly cosmetic: boolean;
  /** The id the item has in the store, while it is there. */
  stored: string | undefined;
  /** How many requests of the item failed, for whatever reason. */
  failures: number;
  /** The wait before the request in hand was last repeated; the next one doubles it. */
  wait: number | undefined;
  /**
   * How many requests of the outbox had got through when the item last failed, and with them the
   * requests of the item itself that got through since: what the outbox has beyond this number are
   * requests of others that got through after that failure. Undefined while the item has not failed.
   */
  lastFailure: number | undefined;
  /** Failures of the request in hand that count towards giving it up as poison. */
  strikes: number;
  /**
   * The request to make now, or undefined when the item has nothing to send. It is asked again
   * whenever the item has waited, so a request carries what is current when it starts.
   */
  request(): Request | undefined;
  /** The request was started. */
  started?(): void;
  /** The request got through. */
  succeeded(ref: MessageRef | undefined): Progress;
  /** The chat service will not take the request as it is, however often it is repeated. */
  refused(): Progress;
  /** The item ends here, whatever it had left to send. */
  abandoned(reason: Abandoned): void;
};

/** The items of one thread and what the first of them is doing. */
type Queue = {
  readonly key: string;
  /** The thread, for log lines. */
  readonly to: PostTarget;
  /** In the order they were handed in. The first is the one that is being sent. */
  readonly items: Item[];
  /**
   * `ready`: nothing keeps the first item from being sent. `flying`: its request is in flight.
   * `backoff`: it waits for the clock before the request is repeated. `paced`: it waits for the
   * next slot of its conversation. `blocked`: it waits for another request for the same message
   * to come back.
   */
  state: 'ready' | 'flying' | 'backoff' | 'paced' | 'blocked';
  /** Cancels the timer of `backoff`. */
  cancel: (() => void) | undefined;
};

/** The pace of one conversation, which all its threads share. */
type Conversation = {
  /** The earliest time at which the next request into the conversation may start. */
  nextAt: number;
  /** The queues that wait for a slot. They are served in the order they came. */
  waiting: Queue[];
  /** Cancels the timer for the next slot. */
  cancel: (() => void) | undefined;
};

/** The activity message of one key. */
type Activity = {
  readonly to: PostTarget;
  /** What the message is to show: the latest card handed in, or the last state once the activity has ended. */
  card: Card;
  /**
   * `card` is still to be shown: it is newer than what the message shows and than what a request
   * in flight carries, and the chat service has not rejected it.
   */
  dirty: boolean;
  /** Where the message is, once its first post was made. */
  ref: MessageRef | undefined;
  /** The first post was given up: there is no message and there will be none. */
  dead: boolean;
  /** `endActivity` was called: `card` is the last state. */
  ended: boolean;
  endedAt: number | undefined;
  /** The message shows the last state. */
  final: boolean;
  /** An edit found the message gone: it is not edited any more. */
  frozen: boolean;
  /** True from a state the chat service rejected until an edit of the message gets through: one log line for all of them. */
  rejected: boolean;
  /** An edit of the activity lane is in flight. */
  editing: boolean;
  /** An edit waits for another request for the same message to come back. */
  parked: boolean;
  /** When the last edit started. */
  editedAt: number | undefined;
  /** Cancels the timer an edit waits for: its pace, or the wait after an edit that failed. */
  cancel: (() => void) | undefined;
  /** The item that makes the first post. */
  first: Item | undefined;
  /** The item that applies the last state as an edit, when `endActivity` queued one. */
  last: Item | undefined;
  /** What `activity` returns for this key. */
  readonly posted: Promise<MessageRef | undefined>;
  readonly settle: (ref: MessageRef | undefined) => void;
  /** Resolves what `endActivity` returned. */
  finished: (() => void) | undefined;
};

/** The options as they are used: the defaults, with every value of `given` that is usable in their place. */
function resolveOptions(given: Partial<OutboxOptions> | undefined): OutboxOptions {
  const options = { ...DEFAULT_OUTBOX_OPTIONS };
  for (const name of Object.keys(options) as (keyof OutboxOptions)[]) {
    const value = given?.[name];
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    // A time is a wait for the clock, which takes no negative one; a count of none would stop a lane.
    if (COUNTS.includes(name) ? Number.isInteger(value) && value >= 1 : value >= 0) options[name] = value;
  }
  return options;
}

/**
 * What a failed call of the chat port means. Anything that is not one of the five codes (an error
 * of another kind, a value that is no error) counts as `unavailable`: it says nothing about the
 * message, so the same request may work later.
 */
function codeOf(error: unknown): ChatErrorCode {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  return CHAT_ERROR_CODES.find((known) => known === code) ?? 'unavailable';
}

/** The delay a `rate_limited` answer names, or undefined when it names none that can be waited out. */
function namedDelay(error: unknown): number | undefined {
  const delay =
    typeof error === 'object' && error !== null
      ? (error as { retryAfterMs?: unknown }).retryAfterMs
      : undefined;
  return typeof delay === 'number' && Number.isFinite(delay) && delay >= 0 ? delay : undefined;
}

/** How a log line names an error: by its kind, never by its text, which may quote a message. */
function nameOf(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

function isRef(value: unknown): value is MessageRef {
  if (typeof value !== 'object' || value === null) return false;
  const ref = value as Partial<MessageRef>;
  return typeof ref.channel === 'string' && typeof ref.ts === 'string';
}

function threadKey(to: PostTarget): string {
  return `${to.channel}\n${to.threadTs ?? ''}`;
}

function messageKey(ref: MessageRef): string {
  return `${ref.channel}\n${ref.ts}`;
}

/** A place with the fields of `PostTarget` and no others, as the store and the chat port expect it. */
function targetOf(to: PostTarget): PostTarget {
  return to.threadTs === undefined ? { channel: to.channel } : { channel: to.channel, threadTs: to.threadTs };
}

function fileOf(file: FileContent): FileContent {
  const { name, content, title } = file;
  return title === undefined ? { name, content } : { name, content, title };
}

function listOf(messages: readonly Outgoing[] | undefined): Outgoing[] {
  return Array.isArray(messages) ? [...messages] : [];
}

/** A durable item as the store keeps it. What is absent is left out, as a restart would read it back. */
function recordOf(
  to: PostTarget,
  item: PendingPost['item'],
  alternatives: Outgoing[],
  sessionId: string | undefined,
): Omit<PendingPost, 'id' | 'createdAt'> {
  return {
    to,
    item,
    ...(alternatives.length > 0 ? { alternatives } : {}),
    ...(sessionId === undefined ? {} : { sessionId }),
  };
}

function newItem(
  kind: Item['kind'],
  cosmetic: boolean,
  steps: Pick<Item, 'request' | 'started' | 'succeeded' | 'refused' | 'abandoned'>,
): Item {
  return {
    kind,
    cosmetic,
    stored: undefined,
    failures: 0,
    wait: undefined,
    lastFailure: undefined,
    strikes: 0,
    ...steps,
  };
}

/**
 * A message: the file that belongs in front of it first, when it has one, then the message in
 * the first of `forms` that the chat service takes.
 */
function postItem(
  to: PostTarget,
  forms: readonly Outgoing[],
  attachment: FileContent | undefined,
  settle: (delivery: Delivery) => void,
): Item {
  let attached = attachment === undefined;
  let form = 0;
  return newItem('post', false, {
    request: () =>
      attachment !== undefined && !attached
        ? { op: 'upload', to, file: attachment }
        : { op: 'post', to, message: forms[form] as Outgoing },
    succeeded(ref) {
      if (!attached) {
        attached = true;
        return 'more';
      }
      settle(ref === undefined ? { ok: true } : { ok: true, ref });
      return 'done';
    },
    refused() {
      if (!attached) {
        settle({ ok: false, reason: 'attachment' });
        return 'done';
      }
      form += 1;
      if (form < forms.length) return 'more';
      settle({ ok: false, reason: 'rejected' });
      return 'done';
    },
    // A place that is gone is reported as `gone` also when it was the file that found it so: no
    // message can be posted there, and whoever asked has to learn that the thread is gone.
    abandoned: (reason) => settle({ ok: false, reason }),
  });
}

/**
 * A file. When the chat service will not take it, the messages of `fallback` are posted in its
 * place, in order and each on its own: one that is refused does not keep the next from being
 * posted. A place that is gone ends the item at once, because no message can be posted there
 * either.
 */
function fileItem(
  to: PostTarget,
  file: FileContent,
  fallback: readonly Outgoing[],
  settle: (delivery: Delivery) => void,
): Item {
  /** The fallback message that is being posted; -1 while the file itself is tried. */
  let posting = -1;
  const next = (): Progress => {
    posting += 1;
    if (posting < fallback.length) return 'more';
    settle({ ok: false, reason: 'rejected' });
    return 'done';
  };
  return newItem('file', false, {
    request: () =>
      posting < 0 ? { op: 'upload', to, file } : { op: 'post', to, message: fallback[posting] as Outgoing },
    succeeded() {
      if (posting >= 0) return next();
      settle({ ok: true });
      return 'done';
    },
    refused: next,
    abandoned: (reason) => settle({ ok: false, reason }),
  });
}

/** The replacement of the message at `ref` by the first of `forms` that the chat service takes. */
function editItem(
  ref: MessageRef,
  forms: readonly Outgoing[],
  cosmetic: boolean,
  settle: (applied: boolean) => void,
): Item {
  let form = 0;
  return newItem('update', cosmetic, {
    request: () => ({ op: 'update', ref, message: forms[form] as Outgoing }),
    succeeded() {
      settle(true);
      return 'done';
    },
    refused() {
      form += 1;
      if (form < forms.length) return 'more';
      settle(false);
      return 'done';
    },
    abandoned: () => settle(false),
  });
}

/**
 * Create the outbox of one bridge.
 *
 * Guarantees:
 * - No method throws and no returned promise rejects, whatever the chat port and the store do.
 * - Items for one thread leave in the order of the calls, and an item is not sent again after the
 *   chat port resolved for it.
 * - Delivery is at least once: a message can arrive twice when the service accepted it and the
 *   answer was lost, or when the bridge stopped between sending a durable item and removing it
 *   from the store.
 * - Every wait goes through `clock`, so tests drive time by hand.
 */
export function createOutbox(deps: OutboxDeps): Outbox {
  const { chat, store, clock, ids, logger } = deps;
  const options = resolveOptions(deps.options);

  /** The queue of every thread that has items. */
  const queues = new Map<string, Queue>();
  /** The pace of every conversation a request of the reliable lane went into. */
  const conversations = new Map<string, Conversation>();
  /** The activity message of every key, from its first `activity` to its `endActivity`. */
  const activities = new Map<string, Activity>();
  /** The messages a request is in flight for, each with what waits for that request to come back. */
  const flights = new Map<string, (() => void)[]>();
  /** The ids of the stored items that are in a queue of this run. */
  const queuedIds = new Set<string>();
  /** The ids of finished items that the store could not remove yet. */
  const unremoved = new Set<string>();
  /** What cancels the reactions that wait for another attempt. */
  const reactionTimers = new Set<() => void>();
  /** The promises of `idle()` that are not resolved yet. */
  const idleWaiters: (() => void)[] = [];
  /** The promises of `drained()` that are not resolved yet. */
  const drainedWaiters: (() => void)[] = [];
  /** When the activity edits of the last minute started, oldest first. */
  const editStarts: number[] = [];
  /** How many requests got through so far, on either lane and outside them. */
  let successes = 0;
  /** How many queues have a request in flight or wait for one to come back. */
  let busy = 0;
  let stopped = false;
  /** True from a failure of the store until one of its calls works again: one outage, one log line. */
  let storeDown = false;
  /** True from an `unauthorized` answer until a request gets through again. */
  let appRefused = false;

  function log(level: 'warn' | 'error', message: string, fields: Record<string, unknown>): void {
    try {
      logger[level](message, fields);
    } catch {
      // A logger that fails keeps nothing from being sent.
    }
  }

  // --------------------------------------------------------------------------- the store

  function storeFailed(call: string, error: unknown): void {
    if (storeDown) return;
    storeDown = true;
    log('error', 'outbox: the store failed; what is queued is sent all the same', {
      call,
      error: nameOf(error),
    });
  }

  /**
   * Put an item into the store, as part of the caller's batch when there is one.
   * @returns The id it is stored under, or undefined when the store did not take it: the item is
   *   then sent all the same, and a restart does not find it.
   */
  function keep(post: Omit<PendingPost, 'id' | 'createdAt'>): string | undefined {
    try {
      const id = ids.next(STORED_ID_PREFIX);
      store.putPendingPost({ ...post, id, createdAt: clock.now() });
      storeDown = false;
      queuedIds.add(id);
      return id;
    } catch (error) {
      storeFailed('putPendingPost', error);
      return undefined;
    }
  }

  /**
   * Remove a finished item from the store. An item is finished when an answer of the chat service
   * arrives, never inside a call of the outbox, so the removal is a write of its own and no part
   * of a batch its caller may take back. An id the store could not remove is tried again together
   * with the next one, so that an outage of the store does not leave a sent message to be sent
   * again by every later restart.
   */
  function forget(id: string): void {
    queuedIds.delete(id);
    unremoved.add(id);
    for (const each of [...unremoved]) {
      try {
        store.removePendingPost(each);
      } catch (error) {
        storeFailed('removePendingPost', error);
        return;
      }
      storeDown = false;
      unremoved.delete(each);
    }
  }

  // --------------------------------------------------------------------------- the chat port

  /** Make one call of the chat port. Never rejects and never throws, whatever the port does. */
  function attempt(request: Request): Promise<Outcome> {
    let call: Promise<unknown>;
    try {
      call = Promise.resolve(
        request.op === 'post'
          ? chat.post(request.to, request.message)
          : request.op === 'upload'
            ? chat.upload(request.to, request.file)
            : chat.update(request.ref, request.message),
      );
    } catch (error) {
      call = Promise.reject(error);
    }
    return call.then(
      // Of what a post answers only the place is kept: callers and the store take nothing else for one.
      (value): Outcome => ({
        ok: true,
        ref: request.op === 'post' && isRef(value) ? { channel: value.channel, ts: value.ts } : undefined,
      }),
      (error: unknown): Outcome => ({ ok: false, error }),
    );
  }

  function gotThrough(): void {
    successes += 1;
    appRefused = false;
  }

  /** Log that the chat service does not accept this app: once, until a request gets through again. */
  function appWasRefused(request: string): void {
    if (appRefused) return;
    appRefused = true;
    log('error', 'outbox: the chat service does not accept this app; a person has to repair it', { request });
  }

  /** The wait that follows `previous` while a request is repeated: from `retryMinMs`, doubled, up to `retryMaxMs`. */
  function nextBackoff(previous: number | undefined): number {
    if (previous === undefined) return options.retryMinMs;
    return Math.max(options.retryMinMs, Math.min(options.retryMaxMs, previous * 2));
  }

  /** How long a rate limit that names `delay` is waited out in one go. */
  function namedWait(delay: number): number {
    return Math.max(options.retryMinMs, Math.min(delay, options.retryMaxWaitMs));
  }

  // --------------------------------------------------------------------------- one request per message

  /** The request for the message at `ref` came back: whatever waited for it has its turn, in order. */
  function landed(ref: MessageRef): void {
    const key = messageKey(ref);
    const waiters = flights.get(key);
    if (waiters === undefined) return;
    flights.delete(key);
    for (const waiter of waiters) waiter();
  }

  // --------------------------------------------------------------------------- the reliable lane

  function enqueue(to: PostTarget, item: Item): void {
    const key = threadKey(to);
    let queue = queues.get(key);
    if (queue === undefined) {
      queue = { key, to, items: [], state: 'ready', cancel: undefined };
      queues.set(key, queue);
    }
    queue.items.push(item);
    pump(queue);
  }

  /**
   * Send the first item of `queue`, or arrange for what it waits for.
   * @param slot The conversation whose next slot was just handed to this queue, if any.
   */
  function pump(queue: Queue, slot?: Conversation): void {
    if (stopped || queue.state !== 'ready') return;
    for (;;) {
      const item = queue.items[0];
      if (item === undefined) return;
      const request = item.request();
      if (request === undefined) {
        // The item has nothing left to send.
        retire(queue, item);
        continue;
      }
      if (request.op === 'update') {
        // At most one request is in flight for one message, whichever lane it comes from.
        const waiters = flights.get(messageKey(request.ref));
        if (waiters !== undefined) {
          queue.state = 'blocked';
          busy += 1;
          waiters.push(() => {
            busy -= 1;
            queue.state = 'ready';
            pump(queue);
          });
          return;
        }
      }
      // The threads of one conversation take its slots in the order they asked for one.
      const conversation = conversationOf(request);
      const wait = untilSlot(conversation);
      const queuesAhead = conversation !== slot && conversation.waiting.length > 0;
      if (queuesAhead || wait > 0) {
        queue.state = 'paced';
        conversation.waiting.push(queue);
        arm(conversation);
        return;
      }
      send(queue, item, request, conversation);
      return;
    }
  }

  function send(queue: Queue, item: Item, request: Request, conversation: Conversation): void {
    queue.state = 'flying';
    busy += 1;
    conversation.nextAt = clock.now() + options.postIntervalMs;
    if (request.op === 'update') flights.set(messageKey(request.ref), []);
    item.started?.();
    void attempt(request).then((outcome) => answered(queue, item, request, outcome));
  }

  function answered(queue: Queue, item: Item, request: Request, outcome: Outcome): void {
    if (request.op === 'update') landed(request.ref);
    // An answer that arrives after `stop()` changes nothing: its item was reported as stopped,
    // and a durable one stays in the store for the next run.
    if (stopped) return;
    busy -= 1;
    queue.state = 'ready';
    if (outcome.ok) {
      gotThrough();
      // A request of the item itself is not another request: when the item has failed before, it
      // does not count against what the item sends next.
      if (item.lastFailure !== undefined) item.lastFailure += 1;
      goOn(queue, item, item.succeeded(outcome.ref));
    } else {
      failed(queue, item, request, outcome.error);
    }
    pump(queue);
    announceIdle();
  }

  /** Apply the table of failures at the top of this file to the request of `item` that just failed. */
  function failed(queue: Queue, item: Item, request: Request, error: unknown): void {
    const code = codeOf(error);
    // Whether a request of others got through between the failure before this one and this one.
    // The first failure of an item has none before it.
    const othersGotThrough = item.lastFailure !== undefined && successes > item.lastFailure;
    item.lastFailure = successes;
    item.failures += 1;
    if (code === 'gone') {
      abandon(queue, item, 'gone', code);
      return;
    }
    // That the app is not accepted is said whatever becomes of the item, a replacement that ends here included.
    if (code === 'unauthorized') appWasRefused(request.op);
    if (item.cosmetic && item.failures >= options.updateAttempts) {
      abandon(queue, item, 'rejected', code);
      return;
    }
    if (code === 'rejected') {
      refuse(queue, item, code);
      return;
    }
    if (code === 'rate_limited') {
      // The service asked for a pause and the same request will do afterwards: a rate limit is
      // waited out however often it comes and never counts towards giving the item up as poison.
      const delay = namedDelay(error);
      hold(queue, delay === undefined ? backoff(item) : namedWait(delay));
      return;
    }
    // `unavailable` and `unauthorized` say nothing about the message itself, so they are repeated
    // for as long as nothing gets through. Such a failure is a strike against the request only
    // when the service worked for others since the item last failed: that tells a message which
    // is the problem from a service which is down, where nothing gets through and nothing counts.
    if (othersGotThrough) {
      item.strikes += 1;
      if (item.strikes >= options.poisonAttempts) {
        refuse(queue, item, code);
        return;
      }
    }
    hold(queue, code === 'unauthorized' ? options.unauthorizedRetryMs : backoff(item));
  }

  /** The wait before the request in hand is repeated once more, which the item remembers. */
  function backoff(item: Item): number {
    item.wait = nextBackoff(item.wait);
    return item.wait;
  }

  /** Treat the request in hand as `rejected`: the item goes on with what it has left, or is given up. */
  function refuse(queue: Queue, item: Item, code: ChatErrorCode): void {
    const progress = item.refused();
    logGivenUp(
      progress === 'done' ? 'outbox: an item was given up' : 'outbox: a request was given up',
      queue,
      item,
      code,
    );
    goOn(queue, item, progress);
  }

  function abandon(queue: Queue, item: Item, reason: Abandoned, code: ChatErrorCode): void {
    logGivenUp('outbox: an item was given up', queue, item, code);
    item.abandoned(reason);
    retire(queue, item);
  }

  /** A line that says what was given up, where and after what, and nothing of what it held. */
  function logGivenUp(message: string, queue: Queue, item: Item, code: ChatErrorCode): void {
    log('warn', message, {
      item: item.kind,
      code,
      failures: item.failures,
      channel: queue.to.channel,
      thread: queue.to.threadTs,
    });
  }

  /** The request in hand is over. What the item sends next starts with a clean slate of retries. */
  function goOn(queue: Queue, item: Item, progress: Progress): void {
    item.wait = undefined;
    item.strikes = 0;
    if (progress === 'done') retire(queue, item);
  }

  /**
   * Take the first item, which is finished, out of its queue and out of the store. Whoever handed
   * the item in was told what became of it before this, so `drained()` answers after them.
   */
  function retire(queue: Queue, item: Item): void {
    queue.items.shift();
    if (queue.items.length === 0 && queues.get(queue.key) === queue) queues.delete(queue.key);
    if (item.stored !== undefined) forget(item.stored);
    announceDrained();
  }

  /** Keep the first item of `queue`, and with it the items behind it, back for `ms`. */
  function hold(queue: Queue, ms: number): void {
    queue.state = 'backoff';
    queue.cancel = clock.after(ms, () => {
      queue.cancel = undefined;
      queue.state = 'ready';
      pump(queue);
    });
  }

  /** The pace of the conversation a request goes into. */
  function conversationOf(request: Request): Conversation {
    const channel = request.op === 'update' ? request.ref.channel : request.to.channel;
    let conversation = conversations.get(channel);
    if (conversation === undefined) {
      conversation = { nextAt: 0, waiting: [], cancel: undefined };
      conversations.set(channel, conversation);
    }
    return conversation;
  }

  /**
   * How long the next request into `conversation` still has to wait for its slot. Never longer
   * than one interval: when the clock was set back, the slot is taken to be one interval from now
   * instead of where the clock will be once it has caught up.
   */
  function untilSlot(conversation: Conversation): number {
    const now = clock.now();
    if (conversation.nextAt > now + options.postIntervalMs)
      conversation.nextAt = now + options.postIntervalMs;
    return Math.max(0, conversation.nextAt - now);
  }

  /** Make sure a timer runs for the next slot of a conversation that has queues waiting. */
  function arm(conversation: Conversation): void {
    if (conversation.cancel !== undefined) return;
    conversation.cancel = clock.after(untilSlot(conversation), () => {
      conversation.cancel = undefined;
      serve(conversation);
    });
  }

  /**
   * Hand the slot that has come to the queue that waited longest. A queue that cannot use it (its
   * message is busy) leaves it to the next one.
   */
  function serve(conversation: Conversation): void {
    for (;;) {
      if (conversation.waiting.length === 0) return;
      if (untilSlot(conversation) > 0) {
        arm(conversation);
        return;
      }
      const queue = conversation.waiting.shift();
      if (queue === undefined) return;
      queue.state = 'ready';
      pump(queue, conversation);
    }
  }

  function announceIdle(): void {
    if (busy > 0) return;
    for (const resolve of idleWaiters.splice(0)) resolve();
  }

  /** A thread that has an item has a queue, whatever the item waits for: with no queue, nothing is left. */
  function announceDrained(): void {
    if (queues.size > 0) return;
    for (const resolve of drainedWaiters.splice(0)) resolve();
  }

  // --------------------------------------------------------------------------- the activity lane

  /**
   * The first post of an activity message: an item of the reliable lane that posts whatever card
   * is current when it leaves. After `endActivity` that is the last state, which is how the last
   * state takes the place of a first post that is still waiting.
   */
  function firstPost(activity: Activity): Item {
    /** The card of the request in flight. */
    let carried: Card | undefined;
    const givenUp = (): void => {
      activity.dead = true;
      activity.settle(undefined);
      activity.finished?.();
    };
    /**
     * The last state that `endActivity` stored while this post was in flight is done with: the
     * message shows it, or there is no message to show it in. It leaves the store now, not when
     * the item that would have applied it gets to the front of its thread.
     */
    const lastStateSettled = (): void => {
      const last = activity.last;
      if (last?.stored === undefined) return;
      forget(last.stored);
      last.stored = undefined;
    };
    return newItem('activity', false, {
      request: () => ({ op: 'post', to: activity.to, message: { kind: 'card', card: activity.card } }),
      started() {
        carried = activity.card;
        activity.dirty = false;
      },
      succeeded(ref) {
        if (ref === undefined) {
          // The chat port resolved without saying where the message is: it cannot be edited.
          givenUp();
          lastStateSettled();
          return 'done';
        }
        activity.ref = ref;
        activity.settle(ref);
        if (!activity.ended) {
          edit(activity);
          return 'done';
        }
        if (carried === activity.card) {
          activity.final = true;
          activity.finished?.();
          lastStateSettled();
        } else if (activity.last?.stored !== undefined) {
          // The last state was stored as a post while this one was in flight. Now that the
          // message exists, a restart must edit it instead of posting a second one.
          restore(activity.last.stored, activity, ref);
        }
        return 'done';
      },
      refused() {
        givenUp();
        lastStateSettled();
        return 'done';
      },
      abandoned(reason) {
        givenUp();
        // When the outbox stops, the last state stays in the store for the next run.
        if (reason !== 'stopped') lastStateSettled();
      },
    });
  }

  /**
   * The last state of an activity message whose first post was in flight or done when
   * `endActivity` was called: an edit of that message, in the place of the queue where the call
   * put it. It has nothing to send when the first post made no message, or carried the last state
   * itself because it had to be repeated.
   *
   * It is no cosmetic replacement: like a post it is repeated for as long as nothing gets
   * through, so that an outage of the chat service does not leave the message showing a turn in
   * progress for ever.
   */
  function lastState(activity: Activity): Item {
    const over = (): void => activity.finished?.();
    return newItem('last state', false, {
      request: () =>
        activity.ref === undefined || activity.final
          ? undefined
          : { op: 'update', ref: activity.ref, message: { kind: 'card', card: activity.card } },
      succeeded() {
        activity.final = true;
        over();
        return 'done';
      },
      refused() {
        over();
        return 'done';
      },
      abandoned: over,
    });
  }

  /** Store the last state of `activity` again, under the same id, as an edit of the message at `ref`. */
  function restore(id: string, activity: Activity, ref: MessageRef): void {
    try {
      store.putPendingPost({
        id,
        to: activity.to,
        item: { kind: 'card', card: activity.card },
        replaces: ref,
        createdAt: activity.endedAt ?? clock.now(),
      });
      storeDown = false;
    } catch (error) {
      storeFailed('putPendingPost', error);
    }
  }

  /**
   * How long the next edit of an activity message has to wait for its own pace and for everybody's.
   * The pace is a distance between edits: the first edit of a message has none before it, and the
   * post that made the message is not one.
   */
  function editWait(activity: Activity, now: number): number {
    // The messages being shown are the ones that exist and whose activity has not ended.
    let shown = 0;
    for (const each of activities.values()) if (each.ref !== undefined) shown += 1;
    const apart = Math.max(options.activityIntervalMs, options.activityPerSessionMs * shown);
    // When the clock was set back, the edits that lie ahead of it count as made now: the next one
    // keeps its distance from this moment and does not wait for the clock to catch up.
    if (activity.editedAt !== undefined && activity.editedAt > now) activity.editedAt = now;
    for (let index = editStarts.length - 1; index >= 0 && (editStarts[index] ?? now) > now; index -= 1) {
      editStarts[index] = now;
    }
    let at = activity.editedAt === undefined ? now : activity.editedAt + apart;
    while (editStarts.length > 0 && (editStarts[0] ?? now) <= now - MINUTE_MS) editStarts.shift();
    // With a full minute behind it, the next edit waits until the oldest one that counts is a minute old.
    const oldestThatCounts = editStarts[editStarts.length - options.activityPerMinute];
    if (oldestThatCounts !== undefined) at = Math.max(at, oldestThatCounts + MINUTE_MS);
    return Math.max(0, at - now);
  }

  /**
   * Show the latest card of `activity` in its message when it is still to be shown: now when
   * nothing keeps the edit back, otherwise as soon as that is so. What keeps it back is the pace,
   * the wait after an edit that failed, and another request in flight for the message. The card
   * is read when the edit starts, so the states in between are never sent.
   */
  function edit(activity: Activity): void {
    const ref = activity.ref;
    if (stopped || ref === undefined || !activity.dirty || activity.ended || activity.frozen) return;
    if (activity.editing || activity.parked || activity.cancel !== undefined) return;
    const now = clock.now();
    const wait = editWait(activity, now);
    if (wait > 0) {
      activity.cancel = clock.after(wait, () => {
        activity.cancel = undefined;
        edit(activity);
      });
      return;
    }
    const key = messageKey(ref);
    const waiters = flights.get(key);
    if (waiters !== undefined) {
      activity.parked = true;
      waiters.push(() => {
        activity.parked = false;
        edit(activity);
      });
      return;
    }
    flights.set(key, []);
    activity.editing = true;
    activity.dirty = false;
    activity.editedAt = now;
    editStarts.push(now);
    const message: Outgoing = { kind: 'card', card: activity.card };
    void attempt({ op: 'update', ref, message }).then((outcome) => edited(activity, ref, outcome));
  }

  /**
   * An edit came back. One that found the message gone ends its editing. One that the chat service
   * rejected is not repeated: the card was refused, and the next state takes its place. Any other
   * failure says nothing about the state, so the message still has to show the latest one, which
   * is the state that failed when no newer one was handed in: the next edit carries it once the
   * wait after the failure is over and the pace allows.
   */
  function edited(activity: Activity, ref: MessageRef, outcome: Outcome): void {
    activity.editing = false;
    landed(ref);
    if (stopped) return;
    if (outcome.ok) {
      gotThrough();
      activity.rejected = false;
    } else {
      const code = codeOf(outcome.error);
      if (code === 'gone') {
        activity.frozen = true;
        log('warn', 'outbox: an activity message is not edited any more', { code });
      } else if (code === 'rejected') {
        if (!activity.rejected) log('warn', 'outbox: a state of an activity message was rejected', { code });
        activity.rejected = true;
      } else {
        if (code === 'unauthorized') appWasRefused('update');
        // An activity that has ended is not edited: its last state is an item of the reliable lane.
        if (!activity.ended) {
          activity.dirty = true;
          const delay = code === 'rate_limited' ? namedDelay(outcome.error) : undefined;
          const wait = delay === undefined ? options.retryMinMs : namedWait(delay);
          activity.cancel = clock.after(wait, () => {
            activity.cancel = undefined;
            edit(activity);
          });
        }
      }
    }
    edit(activity);
    announceIdle();
  }

  // --------------------------------------------------------------------------- reactions

  /**
   * Try to add a reaction. `attempts` counts this try: `reactAttempts` is the number of tries in
   * all, the first one included. All of them start before `deadline`, so that a reaction which is
   * the receipt of a message arrives in time or not at all. `waited` is the last step of the
   * doubling delay this reaction has waited, if it has waited one.
   */
  function addReaction(
    ref: MessageRef,
    emoji: string,
    attempts: number,
    deadline: number,
    waited: number | undefined,
  ): void {
    let call: Promise<unknown>;
    try {
      call = Promise.resolve(chat.react(ref, emoji));
    } catch (error) {
      call = Promise.reject(error);
    }
    void call.then(
      () => {
        if (!stopped) gotThrough();
      },
      (error: unknown) => {
        if (stopped) return;
        const code = codeOf(error);
        if (code === 'unauthorized') appWasRefused('react');
        if ((code === 'rate_limited' || code === 'unavailable') && attempts < options.reactAttempts) {
          const delay = code === 'rate_limited' ? namedDelay(error) : undefined;
          const wait = delay === undefined ? nextBackoff(waited) : namedWait(delay);
          // Only a wait that was a step of the doubling delay is doubled by the next one.
          const doubledFrom = delay === undefined ? wait : waited;
          if (clock.now() + wait <= deadline) {
            const cancel = clock.after(wait, () => {
              reactionTimers.delete(cancel);
              // The wait can take longer than it was set for, when the machine sleeps meanwhile.
              if (clock.now() > deadline) reactionGivenUp(code, attempts);
              else addReaction(ref, emoji, attempts + 1, deadline, doubledFrom);
            });
            reactionTimers.add(cancel);
            return;
          }
        }
        reactionGivenUp(code, attempts);
      },
    );
  }

  /** A line that says after what a reaction was given up, and nothing of what it was. */
  function reactionGivenUp(code: ChatErrorCode, attempts: number): void {
    log('warn', 'outbox: a reaction could not be added', { code, attempts });
  }

  // --------------------------------------------------------------------------- the outbox

  return {
    post(to, message, given) {
      const target = targetOf(to);
      const alternatives = listOf(given?.alternatives);
      const attachment = given?.attachment === undefined ? undefined : fileOf(given.attachment);
      let durable = given?.durable === true;
      if (durable && attachment !== undefined) {
        // A stored item has no place for a file in front of it. The message is sent as it was
        // handed in, the file first, and is not kept across a restart.
        log(
          'error',
          'outbox: a post with an attachment cannot be durable; it is sent without being stored',
          {},
        );
        durable = false;
      }
      return new Promise<Delivery>((resolve) => {
        const item = postItem(target, [message, ...alternatives], attachment, resolve);
        if (durable) item.stored = keep(recordOf(target, message, alternatives, given?.sessionId));
        if (stopped) {
          resolve({ ok: false, reason: 'stopped' });
          return;
        }
        enqueue(target, item);
      });
    },

    upload(to, file, given) {
      const target = targetOf(to);
      const content = fileOf(file);
      const fallback = listOf(given?.fallback);
      return new Promise<Delivery>((resolve) => {
        const item = fileItem(target, content, fallback, resolve);
        if (given?.durable === true) {
          item.stored = keep(recordOf(target, { kind: 'file', file: content }, fallback, given.sessionId));
        }
        if (stopped) {
          resolve({ ok: false, reason: 'stopped' });
          return;
        }
        enqueue(target, item);
      });
    },

    update(ref, message, thread, given) {
      const target = thread === undefined ? { channel: ref.channel } : targetOf(thread);
      const place: MessageRef = { channel: ref.channel, ts: ref.ts };
      const durable = given?.durable === true;
      return new Promise<boolean>((resolve) => {
        // A durable replacement is no cosmetic one, whether or not the store takes it.
        const item = editItem(place, [message], !durable, resolve);
        if (durable) item.stored = keep({ to: target, item: message, replaces: place });
        if (stopped) {
          resolve(false);
          return;
        }
        enqueue(target, item);
      });
    },

    react(ref, emoji) {
      if (stopped) return;
      addReaction(ref, emoji, 1, clock.now() + options.reactWithinMs, undefined);
    },

    activity(key, to, card) {
      const known = activities.get(key);
      if (known !== undefined) {
        if (!known.dead) {
          known.card = card;
          known.dirty = true;
          edit(known);
        }
        // The same answer for every call of one key, also after `stop()`, which sends nothing more.
        return known.posted;
      }
      if (stopped) return Promise.resolve(undefined);
      let settle: (ref: MessageRef | undefined) => void = () => {};
      const posted = new Promise<MessageRef | undefined>((resolve) => {
        settle = resolve;
      });
      const activity: Activity = {
        to: targetOf(to),
        card,
        dirty: false,
        ref: undefined,
        dead: false,
        ended: false,
        endedAt: undefined,
        final: false,
        frozen: false,
        rejected: false,
        editing: false,
        parked: false,
        editedAt: undefined,
        cancel: undefined,
        first: undefined,
        last: undefined,
        posted,
        settle,
        finished: undefined,
      };
      activity.first = firstPost(activity);
      activities.set(key, activity);
      enqueue(activity.to, activity.first);
      return posted;
    },

    endActivity(key, card) {
      const activity = activities.get(key);
      if (activity === undefined) return Promise.resolve();
      activities.delete(key);
      activity.cancel?.();
      activity.cancel = undefined;
      activity.ended = true;
      activity.endedAt = clock.now();
      activity.card = card;
      activity.dirty = false;
      // The first post was given up: there is no message, so there is nothing to make `card` the
      // last state of.
      if (activity.dead) return Promise.resolve();
      const message: Outgoing = { kind: 'card', card };
      if (stopped) {
        // Nothing is sent any more, but the last state of a message that exists is durable: it
        // waits in the store for the next run.
        if (activity.ref !== undefined) keep({ to: activity.to, item: message, replaces: activity.ref });
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        activity.finished = resolve;
        const queue = queues.get(threadKey(activity.to));
        const flying = queue?.state === 'flying' && queue.items[0] === activity.first;
        if (activity.ref === undefined && !flying) {
          // The first post is still waiting: it will carry `card`, and from now on it is durable.
          if (activity.first !== undefined) activity.first.stored = keep({ to: activity.to, item: message });
          return;
        }
        const last = lastState(activity);
        last.stored = keep(
          activity.ref === undefined
            ? { to: activity.to, item: message }
            : { to: activity.to, item: message, replaces: activity.ref },
        );
        activity.last = last;
        enqueue(activity.to, last);
      });
    },

    recover() {
      if (stopped) return;
      let posts: PendingPost[];
      try {
        posts = store.listPendingPosts();
      } catch (error) {
        storeFailed('listPendingPosts', error);
        return;
      }
      storeDown = false;
      // Whoever handed these items in is gone with the previous run: nobody waits for the outcome.
      const nobody = (): void => {};
      for (const post of posts) {
        // What this run already has in a queue, and what it sent but could not remove from the
        // store yet, is not queued again: a second call therefore does nothing.
        if (queuedIds.has(post.id) || unremoved.has(post.id)) continue;
        queuedIds.add(post.id);
        const target = targetOf(post.to);
        const alternatives = listOf(post.alternatives);
        const item =
          post.item.kind === 'file'
            ? fileItem(target, fileOf(post.item.file), alternatives, nobody)
            : post.replaces === undefined
              ? postItem(target, [post.item, ...alternatives], undefined, nobody)
              : editItem(post.replaces, [post.item, ...alternatives], false, nobody);
        item.stored = post.id;
        enqueue(target, item);
      }
    },

    idle() {
      if (busy === 0) return Promise.resolve();
      return new Promise<void>((resolve) => {
        idleWaiters.push(resolve);
      });
    },

    drained() {
      if (queues.size === 0) return Promise.resolve();
      return new Promise<void>((resolve) => {
        drainedWaiters.push(resolve);
      });
    },

    stop() {
      if (stopped) return;
      stopped = true;
      for (const queue of queues.values()) {
        queue.cancel?.();
        for (const item of queue.items) item.abandoned('stopped');
      }
      queues.clear();
      for (const conversation of conversations.values()) conversation.cancel?.();
      conversations.clear();
      // The activities are kept: `endActivity` still stores the last state of a message that exists.
      for (const activity of activities.values()) {
        activity.cancel?.();
        activity.cancel = undefined;
      }
      for (const cancel of reactionTimers) cancel();
      reactionTimers.clear();
      flights.clear();
      busy = 0;
      announceIdle();
      announceDrained();
    },
  };
}
