/**
 * How a place of Discord is named for the core, and how such a name is read back.
 *
 * The core names a message `(channel, ts)` and a thread `(channel, threadTs)`, and takes every
 * message of a thread to stand in the channel of that thread. Discord does not: a thread is a
 * channel of its own, and a thread that was started from a message has the id of that message
 * (documented: resources/channel, Start Thread from Message). A machine has one text channel, and
 * a task is a thread on a message of that channel, so every place the bridge acts on is named
 * below the machine channel:
 *
 * | on Discord                                        | for the core                                 |
 * | ------------------------------------------------- | -------------------------------------------- |
 * | the message M at the top of the machine channel C | the message `(C, "M")`                       |
 * | the message M in the thread T below C             | the message `(C, "T:M")`, with `threadTs` T  |
 * | the thread T below C                              | the thread `(C, "T")`                        |
 *
 * So the thread a message at the top starts is `(C, M)`, as the core has it, and that is the
 * thread of Discord once it exists: a post into it goes to the channel with the id M.
 *
 * This module holds the naming and the reading back, and nothing else splits or joins such a
 * name.
 *
 * Strict: a name is one id of Discord, or two with one colon between them, and nothing else. A
 * name with more than one colon, with an empty half or with a half that is no id names no
 * place, and neither does a name below another channel than the machine channel. A thread never
 * has the id of the machine channel itself: the messages of such a thread would have a second
 * name beside the one they have at the top. So every place has one name and every name one place.
 *
 * Total: no function here throws, whatever it is handed. What names no place gives undefined.
 *
 * Pure: no I/O, no state.
 */

import type { MessageRef } from '../core/types.ts';
import type { PostTarget } from '../ports.ts';

/**
 * What an id of Discord looks like: 17 to 20 digits, the first of them no zero.
 *
 * documented: reference (Snowflakes): an id is a number of up to 64 bits, always written as a
 * string, and its bits from 22 up are the milliseconds since the first second of 2015. So an id
 * has 20 digits at most, and one that was made after January of 2015 has 17 at least. A number is
 * written without a zero in front, and a name must not have two spellings.
 */
const ID = /^[1-9][0-9]{16,19}$/;

/** What stands between the id of a thread and the id of a message in it. No id holds it. */
const IN_THREAD = ':';

/**
 * Whether a value is an id of Discord: a text of 17 to 20 digits that does not begin with a zero.
 *
 * This function is the one that says what an id is: of a server, a channel, a thread, a message,
 * a user, a role, an application or an interaction. The conversions of this adapter ask it. The
 * chat profile of Discord, which the core may not take from an adapter, judges the id of a user
 * by a pattern of its own (`mention.isUserId`), and a test holds the two to one answer for every
 * value.
 */
export function isDiscordId(value: unknown): value is string {
  return typeof value === 'string' && ID.test(value);
}

/** A message as the core names it: where it is, and the thread it stands in when it stands in one. */
export type NamedMessage = { ref: MessageRef; threadTs?: string };

/** Where a message is on Discord: the channel it stands in, which is a thread when `threadId` is there. */
export type FoundMessage = { channelId: string; messageId: string; threadId?: string };

/**
 * Where a post goes on Discord. With a `threadId` the channel is that thread, which hangs on the
 * message of the same id in the machine channel when it was started from one.
 */
export type FoundTarget = { channelId: string; threadId?: string };

/** Whether `threadId` can be a thread below the machine channel: an id, and not the channel's own. */
function isThreadBelow(machineChannel: string, threadId: unknown): threadId is string {
  return isDiscordId(threadId) && threadId !== machineChannel;
}

/**
 * The name of a message: of the message `messageId` at the top of the machine channel, or in
 * the thread `threadId` below it. A thread that is named as undefined is no thread.
 *
 * @returns undefined when the machine channel, the message or the thread is no id of Discord,
 *   and when the thread has the id of the machine channel.
 */
export function nameMessage(
  machineChannel: string,
  at: { messageId: string; threadId?: string | undefined },
): NamedMessage | undefined {
  try {
    const { messageId, threadId } = at;
    if (!isDiscordId(machineChannel) || !isDiscordId(messageId)) return undefined;
    if (threadId === undefined) return { ref: { channel: machineChannel, ts: messageId } };
    if (!isThreadBelow(machineChannel, threadId)) return undefined;
    return {
      ref: { channel: machineChannel, ts: `${threadId}${IN_THREAD}${messageId}` },
      threadTs: threadId,
    };
  } catch {
    return undefined;
  }
}

/**
 * The message a name stands for.
 *
 * @returns undefined when the name is not below the machine channel, and when it is neither one
 *   id of Discord nor two with one colon between them, the first of which can be a thread below
 *   the machine channel.
 */
export function findMessage(machineChannel: string, ref: MessageRef): FoundMessage | undefined {
  try {
    const { channel, ts } = ref;
    if (!isDiscordId(machineChannel) || channel !== machineChannel || typeof ts !== 'string')
      return undefined;
    const halves = ts.split(IN_THREAD);
    const [first, second] = halves;
    if (halves.length === 1) {
      return isDiscordId(first) ? { channelId: machineChannel, messageId: first } : undefined;
    }
    if (halves.length !== 2 || !isThreadBelow(machineChannel, first) || !isDiscordId(second)) {
      return undefined;
    }
    return { channelId: first, messageId: second, threadId: first };
  } catch {
    return undefined;
  }
}

/**
 * The channel of Discord a post goes to: the machine channel for a post that names no thread,
 * otherwise the thread with the id the post names. A thread that is named as undefined is no
 * thread.
 *
 * @returns undefined when the post is not for the machine channel, and when the thread it names
 *   is no id of Discord or is the id of the machine channel.
 */
export function findTarget(machineChannel: string, to: PostTarget): FoundTarget | undefined {
  try {
    const { channel, threadTs } = to;
    if (!isDiscordId(machineChannel) || channel !== machineChannel) return undefined;
    if (threadTs === undefined) return { channelId: machineChannel };
    if (!isThreadBelow(machineChannel, threadTs)) return undefined;
    return { channelId: threadTs, threadId: threadTs };
  } catch {
    return undefined;
  }
}
