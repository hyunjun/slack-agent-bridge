/**
 * Inbound authorization: is this message or button click from the owner of this bridge?
 *
 * One pure function serves live events, button clicks and history scans, so every path into the
 * bridge applies the same rule. It fails closed: each check has to pass positively, and a value
 * that is missing on either side, or cannot be read, is a denial, never a match.
 */

import type { Inbound, InboundMessage } from './types.ts';

/**
 * Who may drive this machine's bridge. The workspace and the owner come from its configuration; the
 * app id is the one the chat service reports for this machine's connection. All three are required.
 */
export type OwnerIdentity = {
  /** The workspace the owner belongs to. */
  teamId: string;
  ownerUserId: string;
  /** This machine's chat app. A click must have been delivered to this app. */
  appId: string;
};

/**
 * Why an inbound event was refused. When several checks fail, the first one in this order is
 * reported: `unconfigured`, `bot`, `subtype`, `no_user`, `wrong_team`, `not_owner`, `wrong_app`.
 * `unreadable` stands in the place of the first check whose field could not be read.
 */
export type DenyReason =
  /** The owner identity is incomplete, so nothing can be compared against it. */
  | 'unconfigured'
  /** A bot or app authored the message (this bridge's own posts included). */
  | 'bot'
  /** Not a plain new message: an edit, a deletion, a join notice, or an event of an unknown kind. */
  | 'subtype'
  /** The event names no user. */
  | 'no_user'
  /** The event comes from another workspace than the owner's, or names none. */
  | 'wrong_team'
  /** The event names a user who is not the owner. */
  | 'not_owner'
  /** The click was delivered to a different app than this machine's. */
  | 'wrong_app'
  /** A field of the event that a check needs cannot be read: reading it throws. */
  | 'unreadable';

/** The verdict on one inbound event. Anything but `ok: true` means the event must be dropped. */
export type Authorization = { ok: true } | { ok: false; reason: DenyReason };

/** Message subtypes that are still a new message typed by a person. Everything else is refused. */
const ACCEPTED_SUBTYPES: ReadonlySet<string> = new Set(['file_share', 'thread_broadcast']);

/**
 * Decide whether an inbound event may be acted on.
 *
 * Guarantees:
 * - `ok: true` only when the owner identity is complete, the event names a user, and both the team
 *   and the user equal the owner's. Empty strings count as missing.
 * - The owner identity is complete only with a team, a user and an app id. While one of them is
 *   missing or empty, every event is refused as `unconfigured`, messages included: a bridge that
 *   does not know its own app cannot tell whose buttons it is answering.
 * - A message is refused when a bot authored it or when it carries any subtype other than
 *   `file_share` and `thread_broadcast` (edits and deletions are therefore refused). A message
 *   carries no app id and is not compared with `owner.appId`.
 * - A click is refused as `wrong_app` unless the app it was delivered to equals `owner.appId`.
 * - Never throws. An owner identity that is not an object, or has a field that cannot be read, is
 *   refused as `unconfigured`; an event that is not an object, or is of a kind this function does
 *   not know, is refused as `subtype`.
 * - An event with a field that cannot be read (reading it throws) is refused as `unreadable` when
 *   a check comes to that field. The fields are read in the order of the checks and only as far
 *   as the checks go: `kind`, then `botId` and `subtype` of a message, then `userId` and `teamId`,
 *   then `appId` of a click. An event that fails an earlier check is refused for that one.
 */
export function authorize(inbound: Inbound, owner: OwnerIdentity): Authorization {
  const reason = firstProblem(inbound, owner);
  return reason === undefined ? { ok: true } : { ok: false, reason };
}

function firstProblem(inbound: Inbound, owner: OwnerIdentity): DenyReason | undefined {
  const identity = identityOf(owner);
  if (identity === undefined) return 'unconfigured';
  // Not reachable through the types. Whatever is not an event object is not a new message from the owner.
  if (!isRecord(inbound)) return 'subtype';
  try {
    return eventProblem(inbound) ?? senderProblem(inbound, identity) ?? appProblem(inbound, identity);
  } catch {
    // Nothing in the checks throws but the read of a field of the event.
    return 'unreadable';
  }
}

function eventProblem(inbound: Inbound): DenyReason | undefined {
  switch (inbound.kind) {
    case 'message':
      return messageProblem(inbound);
    case 'action':
      return undefined;
    default:
      // Not reachable through the types. An adapter that grows a new kind must not be allowed by default.
      return 'subtype';
  }
}

function messageProblem(message: InboundMessage): DenyReason | undefined {
  if (!isAbsent(message.botId)) return 'bot';
  if (!isAbsent(message.subtype) && !ACCEPTED_SUBTYPES.has(message.subtype)) return 'subtype';
  return undefined;
}

function senderProblem(inbound: Inbound, owner: OwnerIdentity): DenyReason | undefined {
  if (!isPresent(inbound.userId)) return 'no_user';
  if (inbound.teamId !== owner.teamId) return 'wrong_team';
  if (inbound.userId !== owner.ownerUserId) return 'not_owner';
  return undefined;
}

function appProblem(inbound: Inbound, owner: OwnerIdentity): DenyReason | undefined {
  if (inbound.kind !== 'action') return undefined;
  return inbound.appId === owner.appId ? undefined : 'wrong_app';
}

/**
 * The owner identity when every field of it is there to compare against, each read once;
 * undefined when it is not an object, or a field is missing, empty or cannot be read.
 */
function identityOf(owner: OwnerIdentity): OwnerIdentity | undefined {
  try {
    if (!isRecord(owner)) return undefined;
    const { teamId, ownerUserId, appId } = owner;
    if (!isPresent(teamId) || !isPresent(ownerUserId) || !isPresent(appId)) return undefined;
    return { teamId, ownerUserId, appId };
  } catch {
    return undefined;
  }
}

/** A usable identifier: a non-empty string. Checked at run time because adapters parse untyped payloads. */
function isPresent(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function isAbsent(value: unknown): value is undefined | null {
  return value === undefined || value === null;
}

/** Something fields can be read from. Checked at run time because adapters and config loaders parse untyped data. */
function isRecord(value: unknown): boolean {
  return typeof value === 'object' && value !== null;
}
