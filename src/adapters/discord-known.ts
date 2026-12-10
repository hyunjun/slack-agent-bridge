/**
 * What the Discord adapter remembers from one event to the next, and how much of it.
 *
 * It remembers five things, and each of them only as Discord said it:
 *
 * - What a channel is: a thread below the machine channel, or anything else
 *   (`ChannelStanding` of `discord-text.ts`). An event names its channel and not what that
 *   channel is, and a request goes only into a channel that is known to be such a thread.
 * - Who wrote a message the adapter handed on, by the name of the message: a deletion names no
 *   author on Discord, and a deletion that names the owner counts in the core for more than
 *   one that names nobody (`core/bridge.ts`, "A deletion that names no user").
 * - The first line of a message at the top of the machine channel: what the thread is called
 *   that the adapter starts from that message.
 * - Which role of the server is the bot's own: a mention of that role is a mention of the bot
 *   (`discord-text.ts`, "The bot's own role").
 * - Which roles of the server are other bots' own: a mention of such a role calls another bot
 *   (`discord-text.ts`, "The roles of other bots").
 *
 * Bounded: of each kind at most as many entries are held as `MemoryLimits` says. One more
 * pushes out the entry of its kind that was learned the longest ago, and what is learned again
 * counts as learned now. So a kind that is full forgets its oldest first. The bot's own role is
 * one id at the most, and the roles of other bots are `OTHER_BOT_ROLES` at the most, of which
 * one more pushes out the one that was learned the longest ago: they are of none of those
 * kinds and take no place of theirs.
 *
 * Nothing is written anywhere. A memory starts empty, so a process that starts again knows no
 * thread, no author, no first line and no role of the one before it.
 *
 * Total: no function of a memory throws, whatever it is handed. What cannot be remembered is
 * not, and what is not remembered answers as undefined.
 *
 * No I/O, no clock: what is oldest is told by the order in which things were learned.
 */

import type { MessageRef } from '../core/types.ts';
import { isDiscordId } from './discord-place.ts';
import type { ChannelStanding } from './discord-text.ts';

// ----------------------------------------------------------------------------- how much is held

/** How many entries of each kind a memory holds at the most: whole numbers of at least one. */
export type MemoryLimits = {
  /** Channels that are a thread below the machine channel. */
  threads: number;
  /** Channels that are anything else. */
  elsewhere: number;
  /** Authors of messages that were handed on. */
  authors: number;
  /** First lines of messages at the top of the machine channel. */
  firstLines: number;
};

/**
 * What a memory holds unless it is made with other numbers.
 *
 * - `threads`: every thread that is open at one time has to fit, since Discord lists them all
 *   when a session begins. documented: topics/opcodes-and-status-codes (JSON Error Codes): 160006,
 *   "Maximum number of active threads reached"; no page gives the number. recalled, to be
 *   measured: a server holds about a thousand of them. Twice that is held.
 * - `elsewhere`: the same, for the threads below the other channels of the server.
 * - `authors`: a deletion counts for the core only while its message still waits to be carried
 *   out, which is minutes. Five thousand messages are far more than wait at one time.
 * - `firstLines`: a first line is asked for when the first answer is posted into the thread of
 *   its message, moments after the message was handed on.
 */
export const MEMORY_LIMITS: MemoryLimits = { threads: 2000, elsewhere: 2000, authors: 5000, firstLines: 500 };

/**
 * How many roles of other bots a memory holds at the most: as many roles as a server has.
 * documented: topics/opcodes-and-status-codes (JSON Error Codes): 30005, "Maximum number of
 * guild roles reached (250)".
 */
export const OTHER_BOT_ROLES = 250;

// ----------------------------------------------------------------------------- the name of a thread

/** documented: resources/channel (Start Thread from Message): `name` is a "1-100 character channel name". */
export const THREAD_NAME_LENGTH = 100;

/** What a thread is called when the adapter remembers no first line for it: the word for a task. */
export const UNNAMED_THREAD = '작업';

/** Where a reader may see a line end. */
const LINE_END = /[\n\r\v\f\u0085\u2028\u2029]/;

/** White space and control characters: what a name on one line holds as a single space. */
const GAPS = /[\s\p{Cc}]+/gu;

/** A character a person can read: none of white space, a control character or a character that only formats. */
const READABLE = /[^\s\p{Cc}\p{Cf}]/u;

/**
 * The name of the thread that is started from a message with this text: the first line of the
 * text on one line (white space and control characters as single spaces, none at its ends), in
 * well-formed Unicode, at most `THREAD_NAME_LENGTH` characters as `String.length` counts. A
 * longer line ends in `…`, and the cut never splits a surrogate pair.
 *
 * recalled, to be measured: Discord counts no more characters than `String.length` does, and
 * shows the name as it is written, a token for a mention included.
 *
 * @returns undefined when the first line holds nothing a person can read, and for what is no text.
 */
export function threadNameOf(text: string): string | undefined {
  if (typeof text !== 'string') return undefined;
  const first = text.split(LINE_END, 1)[0] ?? '';
  const line = first.toWellFormed().replace(GAPS, ' ').trim();
  if (!READABLE.test(line)) return undefined;
  if (line.length <= THREAD_NAME_LENGTH) return line;
  const last = line.charCodeAt(THREAD_NAME_LENGTH - 2);
  const end = last >= 0xd800 && last <= 0xdbff ? THREAD_NAME_LENGTH - 2 : THREAD_NAME_LENGTH - 1;
  return `${line.slice(0, end).trimEnd()}…`;
}

// ----------------------------------------------------------------------------- the memory

/** What the adapter remembers. See the top of this file. */
export type Memory = {
  /** What a channel was learned to be; undefined when nothing is known of it. */
  standingOf(channelId: string): ChannelStanding | undefined;
  /**
   * This is what the channel is from now on. It counts as learned now, also when the same was
   * known before. What is no id of Discord, or no standing, teaches nothing.
   */
  learn(channelId: string, standing: ChannelStanding): void;
  /** The channel is gone: nothing is known of it any more. */
  forget(channelId: string): void;
  /** Who wrote the message with this name; undefined when that is not remembered. */
  authorOf(ref: MessageRef): string | undefined;
  /** The message with this name was handed on, and this user wrote it. What is no id of Discord is no user. */
  rememberAuthor(ref: MessageRef, userId: string): void;
  /**
   * The message with this id stands at the top of the machine channel and holds this text now.
   * A text whose first line gives no name (`threadNameOf`) leaves none remembered for the message.
   * What is no id of Discord is no message.
   */
  rememberFirstLine(messageId: string, text: string): void;
  /** What the thread on the message with this id is called: its first line, or `UNNAMED_THREAD`. */
  threadNameFor(messageId: string): string;
  /** The role of the server that is the bot's own; undefined while none is known. */
  botRole(): string | undefined;
  /**
   * This is the bot's own role from now on, in the place of the one that was known. Undefined,
   * and what is no id of Discord, says that the bot has none.
   */
  setBotRole(roleId: string | undefined): void;
  /** Whether the role was learned to be another bot's own. */
  isOtherBotRole(roleId: string): boolean;
  /**
   * The role is another bot's own from now on (`is` is `true`), or is none any more (anything
   * else). It counts as learned now, also when the same was known before. What is no id of
   * Discord teaches nothing.
   */
  learnOtherBotRole(roleId: string, is: boolean): void;
  /** How many entries of each kind are held now. */
  held(): MemoryLimits;
};

/** Whether a value can be a limit: a whole number of at least one. */
function isLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

/** Put an entry in as the newest of its kind, and push the oldest out while the kind holds too many. */
function hold<Value>(kind: Map<string, Value>, key: string, value: Value, limit: number): void {
  kind.delete(key);
  kind.set(key, value);
  for (const oldest of kind.keys()) {
    if (kind.size <= limit) break;
    kind.delete(oldest);
  }
}

/** What a message is remembered under: its name, both halves of it. Undefined for what is no name. */
function keyOf(ref: MessageRef): string | undefined {
  try {
    const { channel, ts } = ref;
    return typeof channel === 'string' && typeof ts === 'string' ? `${channel}\n${ts}` : undefined;
  } catch {
    return undefined;
  }
}

/**
 * An empty memory.
 *
 * Throws when a limit is no whole number of at least one: a memory that holds nothing of a kind
 * would forget what it was told in the same breath.
 */
export function createMemory(limits: Partial<MemoryLimits> = {}): Memory {
  const most: MemoryLimits = { ...MEMORY_LIMITS, ...limits };
  for (const kind of Object.keys(MEMORY_LIMITS) as (keyof MemoryLimits)[]) {
    if (!isLimit(most[kind])) throw new Error(`the limit of ${kind} must be a whole number of at least one`);
  }
  const threads = new Map<string, true>();
  const elsewhere = new Map<string, true>();
  const authors = new Map<string, string>();
  const firstLines = new Map<string, string>();
  const otherBotRoles = new Map<string, true>();
  let botRole: string | undefined;

  return {
    standingOf(channelId) {
      if (threads.has(channelId)) return 'thread';
      return elsewhere.has(channelId) ? 'elsewhere' : undefined;
    },

    learn(channelId, standing) {
      if (!isDiscordId(channelId)) return;
      if (standing === 'thread') {
        elsewhere.delete(channelId);
        hold(threads, channelId, true, most.threads);
      } else if (standing === 'elsewhere') {
        threads.delete(channelId);
        hold(elsewhere, channelId, true, most.elsewhere);
      }
    },

    forget(channelId) {
      threads.delete(channelId);
      elsewhere.delete(channelId);
    },

    authorOf(ref) {
      const key = keyOf(ref);
      return key === undefined ? undefined : authors.get(key);
    },

    rememberAuthor(ref, userId) {
      const key = keyOf(ref);
      if (key !== undefined && isDiscordId(userId)) hold(authors, key, userId, most.authors);
    },

    rememberFirstLine(messageId, text) {
      if (!isDiscordId(messageId)) return;
      const name = threadNameOf(text);
      if (name === undefined) firstLines.delete(messageId);
      else hold(firstLines, messageId, name, most.firstLines);
    },

    threadNameFor(messageId) {
      return firstLines.get(messageId) ?? UNNAMED_THREAD;
    },

    botRole() {
      return botRole;
    },

    setBotRole(roleId) {
      botRole = isDiscordId(roleId) ? roleId : undefined;
    },

    isOtherBotRole(roleId) {
      return otherBotRoles.has(roleId);
    },

    learnOtherBotRole(roleId, is) {
      if (!isDiscordId(roleId)) return;
      if (is === true) hold(otherBotRoles, roleId, true, OTHER_BOT_ROLES);
      else otherBotRoles.delete(roleId);
    },

    held() {
      return {
        threads: threads.size,
        elsewhere: elsewhere.size,
        authors: authors.size,
        firstLines: firstLines.size,
      };
    },
  };
}
