/**
 * What one chat service of a machine of several sees of the session runner and of the store:
 * the records of its own and no other, and of the other chat services what the commands about
 * the whole machine show and stop.
 *
 * A machine of several chat services has one session runner and one store, and for each chat
 * service one front: the bridge that takes its events, and the outbox that sends what is said
 * there. A record belongs to the chat service its conversation belongs to. That is worked out
 * from the place of the record each time it is asked (`Owns`), and written nowhere: no record
 * names its chat service.
 *
 * | record                            | its place                                                        |
 * | --------------------------------- | ---------------------------------------------------------------- |
 * | a session                         | the conversation of its thread                                   |
 * | a task that waits for its project | the conversation of its thread                                   |
 * | a message still to be sent        | the conversation it goes to                                      |
 * | an approval                       | the thread of its session; where the session is gone, the conversation of its card; with neither it has no place, and no front is shown it |
 *
 * `ownSessions` and `ownStore` are the runner and the store as a front is handed them. Whatever
 * a front asks through them, by a thread, by a list, or by an id that a button carried, it is
 * answered as if the records of the other chat services were not there: a session, an approval
 * or a waiting task of another chat service is what an id nobody has is. A front cannot hand an
 * input to a session of another chat service, begin a session in a place of another, or write a
 * record there, and what it removes is its own. So an event of one chat service that names a
 * record of another finds none, and nothing of the other is changed by it.
 *
 * What is the machine's is not a front's to do, and is not divided: settling what a previous
 * run left, stopping the runner, the claims of events, the batches, and the values of the
 * store.
 *
 * ## What crosses
 *
 * Three commands are about the whole machine, whichever chat service they are typed on: the
 * status of the machine, a stop outside the thread of a task, and the stop of every task
 * (`bridge.ts`). For them, and for nothing else, a front is told of the tasks of the other chat
 * services (`Elsewhere`, made by `elsewhereOf` over the runner and the store themselves): which
 * sessions they have, each with the name its chat service is shown by, how many of their tasks
 * wait for their project, and it can hand one of their sessions a stop of the owner. That is
 * all: it reads no approval, no waiting task and no message of another chat service, hands over
 * no other input, and writes nothing. Of the chat service that asks it lists nothing, counts
 * nothing and stops nothing: a front sees its own through its views. So a session is shown to a
 * front once, by its view or by this.
 *
 * What a session of another chat service says about a stop it says itself, in its own thread
 * and through its own chat service (`Voices` of `sessions.ts`): nothing is said for it here.
 *
 * The views and what crosses are made where a machine has several chat services. A machine of
 * one has no use for them: every record is its one chat service's.
 *
 * Pure: no I/O, no state, and no chat service is named here.
 */

import type { Store } from '../ports.ts';
import type { Sessions } from './sessions.ts';
import type { ApprovalRecord, SessionRecord } from './types.ts';

/**
 * Whether a conversation is one of a front's own, by its id. It answers for every text, and the
 * fronts of a machine answer between them yes exactly once.
 */
export type Owns = (channel: string) => boolean;

/** What `ownSessions` throws where a front begins a session outside its own places. */
const NO_PLACE_TO_BEGIN = 'the thread of a new session is no place of this chat service';

/** What `ownSessions` throws for what only the machine does with the runner. */
const THE_MACHINES =
  'the session runner is settled, stopped and waited for by the machine, not by one chat service';

/** What `ownStore` throws where a front writes a record outside its own places. */
const NOT_WRITTEN = 'a record that stands in no place of this chat service is not written through it';

/** Whether a value is an object with members: a record, or a place. */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Whether a place is one of a front's own: a thread, a message, or where a message goes. What
 * names no conversation is no place, and nobody's.
 */
function ownsPlace(owns: Owns, place: unknown): boolean {
  if (!isObject(place)) return false;
  const { channel } = place;
  return typeof channel === 'string' && owns(channel) === true;
}

/** Whether a record that stands in a thread stands in a place of a front. What is no record does not. */
function ownsThreadOf(owns: Owns, record: unknown): boolean {
  return isObject(record) && ownsPlace(owns, record.thread);
}

/**
 * The place of an approval: the thread of its session, and where the session is gone, the
 * message of its card. Undefined for an approval that has neither.
 */
function placeOfApproval(approval: ApprovalRecord, session: SessionRecord | undefined): unknown {
  return session === undefined ? approval.message : session.thread;
}

/**
 * The session runner as one front sees it.
 *
 * - `find` asks the runner only for a thread of its own, and `get`, `list` and `approval`
 *   answer with records of its own: a record of another front is answered as one that is not
 *   there.
 * - `deliver` hands an input to a session of its own and answers what the runner answers. For a
 *   session of another front it hands nothing over and answers false, as for a session this
 *   machine does not have.
 * - `begin` begins a session in a place of its own, and throws what the runner throws.
 *
 * @throws `begin`, for a record whose thread is no place of the front: nothing is begun.
 *   `recover`, `shutdown` and `settled`, always: they are the machine's to call, on the runner
 *   itself.
 */
export function ownSessions(sessions: Sessions, owns: Owns): Sessions {
  const own = (record: SessionRecord | undefined): SessionRecord | undefined =>
    ownsThreadOf(owns, record) ? record : undefined;
  const refuse = (): never => {
    throw new Error(THE_MACHINES);
  };
  return {
    begin(record, message) {
      if (!ownsThreadOf(owns, record)) throw new Error(NO_PLACE_TO_BEGIN);
      sessions.begin(record, message);
    },
    deliver: (sessionId, input) =>
      own(sessions.get(sessionId)) !== undefined && sessions.deliver(sessionId, input),
    find: (thread) => (ownsPlace(owns, thread) ? own(sessions.find(thread)) : undefined),
    get: (sessionId) => own(sessions.get(sessionId)),
    list: () => sessions.list().filter((record) => ownsThreadOf(owns, record)),
    approval(approvalId) {
      const record = sessions.approval(approvalId);
      if (!isObject(record)) return undefined;
      return ownsPlace(owns, placeOfApproval(record, sessions.get(record.sessionId))) ? record : undefined;
    },
    recover: refuse,
    shutdown: refuse,
    settled: refuse,
  };
}

/**
 * The store as one front sees it.
 *
 * - A session, an approval, a task that waits for its project and a message still to be sent
 *   are read where they are the front's own: by an id, by a thread, and in a list, which keeps
 *   the order of the store. One of another front is answered as one that is not there.
 * - A record is written only where it stands in a place of the front and takes the place of no
 *   record of another front. A session, an approval and a waiting task are removed only where
 *   they are the front's own; the removal of another does nothing.
 * - A message still to be sent is removed by its id alone: an outbox removes what it has stored
 *   or recovered, which it was shown as its own, under an id that was made for it.
 * - `batch` and `claim` are the store's own: a batch a front opens and a batch the runner opens
 *   are one write of the one store, so what a front stores inside the batch of the runner is
 *   part of that write. The key of a claim holds the conversation of its event.
 * - `getValue` and `setValue` are the store's own as well: a front is handed the keys it reads
 *   and writes by name.
 *
 * @throws a write of a record that stands in no place of the front, or that would take the
 *   place of a record of another front: nothing is written. Everything the store throws is
 *   thrown on.
 */
export function ownStore(store: Store, owns: Owns): Store {
  /** A record that stands in a thread, where that thread is a place of the front. */
  const inPlace = <T extends { thread: unknown }>(record: T | undefined): T | undefined =>
    ownsThreadOf(owns, record) ? record : undefined;
  const ownApproval = (record: ApprovalRecord | undefined): ApprovalRecord | undefined => {
    if (!isObject(record)) return undefined;
    return ownsPlace(owns, placeOfApproval(record, store.getSession(record.sessionId))) ? record : undefined;
  };
  /** Throws unless a write is the front's to make. */
  const refuseUnless = (own: boolean): void => {
    if (!own) throw new Error(NOT_WRITTEN);
  };
  return {
    batch: (fn) => store.batch(fn),
    claim: (key, at) => store.claim(key, at),

    getSession: (id) => inPlace(store.getSession(id)),
    findSessionByThread: (thread) =>
      ownsPlace(owns, thread) ? inPlace(store.findSessionByThread(thread)) : undefined,
    listSessions: () => store.listSessions().filter((record) => ownsThreadOf(owns, record)),
    putSession(record) {
      refuseUnless(ownsThreadOf(owns, record));
      // A record the store holds under the same id is replaced by this one.
      const held = store.getSession(record.id);
      refuseUnless(held === undefined || ownsThreadOf(owns, held));
      store.putSession(record);
    },
    removeSession(id) {
      if (inPlace(store.getSession(id)) !== undefined) store.removeSession(id);
    },

    getApproval: (id) => ownApproval(store.getApproval(id)),
    listApprovals: () => store.listApprovals().filter((record) => ownApproval(record) !== undefined),
    putApproval(record) {
      refuseUnless(ownApproval(record) !== undefined);
      const held = store.getApproval(record.id);
      refuseUnless(held === undefined || ownApproval(held) !== undefined);
      store.putApproval(record);
    },
    removeApproval(id) {
      if (ownApproval(store.getApproval(id)) !== undefined) store.removeApproval(id);
    },

    getChoice: (id) => inPlace(store.getChoice(id)),
    findChoiceByThread: (thread) =>
      ownsPlace(owns, thread) ? inPlace(store.findChoiceByThread(thread)) : undefined,
    listChoices: () => store.listChoices().filter((record) => ownsThreadOf(owns, record)),
    putChoice(record) {
      refuseUnless(ownsThreadOf(owns, record));
      const held = store.getChoice(record.id);
      refuseUnless(held === undefined || ownsThreadOf(owns, held));
      store.putChoice(record);
    },
    removeChoice(id) {
      if (inPlace(store.getChoice(id)) !== undefined) store.removeChoice(id);
    },

    listPendingPosts: () => store.listPendingPosts().filter((post) => ownsPlace(owns, post.to)),
    putPendingPost(post) {
      // It is kept under an id that was made for it this moment: it replaces nothing.
      refuseUnless(isObject(post) && ownsPlace(owns, post.to));
      store.putPendingPost(post);
    },
    removePendingPost: (id) => store.removePendingPost(id),

    getValue: (key) => store.getValue(key),
    setValue: (key, value) => store.setValue(key, value),
  };
}

/**
 * What one front is told of the other chat services of its machine, for the commands that are
 * about the whole machine: see "What crosses" at the top of this file.
 */
export type Elsewhere = {
  /**
   * The sessions of the other chat services, in the order of the runner and in whatever phase
   * they are, each with the name its chat service is shown by.
   */
  sessions(): (SessionRecord & { service: string })[];
  /**
   * How many tasks of the other chat services wait for their project at `now`: the records
   * whose thread holds no session and whose time is not over. Counting changes nothing.
   */
  waitingForProject(now: number): number;
  /**
   * Hand a stop of the owner to a session of another chat service.
   * @returns What the runner answers for it. False, with nothing handed over, for a session of
   *   the chat service that asks and for an id nobody has.
   */
  stop(sessionId: string): boolean;
};

/** What `elsewhereOf` is made with. */
export type ElsewhereDeps = {
  /** The session runner and the store of the machine themselves, not as a front sees them. */
  sessions: Sessions;
  store: Store;
  /**
   * The name the chat service of a conversation is shown by, where that is another chat
   * service than the one that asks, and undefined for a conversation of its own. It answers for
   * every text. What it answers that is no text is no name: such a conversation counts as one
   * of the chat service that asks, and nothing of it crosses.
   */
  shownAt(channel: string): string | undefined;
  /**
   * How long a task waits for its project, in milliseconds. What is no number of more than zero
   * is no time at all: no task waits then.
   */
  choiceTtlMs: number;
};

/**
 * What a front is told of the other chat services of its machine.
 *
 * Nothing is read or handed over while it is made. Every answer is worked out from the runner
 * and the store at the moment it is asked for, and whose a record is from the place of the
 * record: a record that stands in no conversation is nobody's, and is left out. What the runner
 * and the store throw is thrown on.
 */
export function elsewhereOf(deps: ElsewhereDeps): Elsewhere {
  const { sessions, store } = deps;
  /** The name of the other chat service a record that stands in a thread belongs to, if it is one of another. */
  const serviceOf = (record: unknown): string | undefined => {
    if (!isObject(record) || !isObject(record.thread)) return undefined;
    const { channel } = record.thread;
    if (typeof channel !== 'string') return undefined;
    const shown: unknown = deps.shownAt(channel);
    return typeof shown === 'string' ? shown : undefined;
  };
  /** How long a task waits for its project. */
  const lifetime = (): number => {
    const ttl: unknown = deps.choiceTtlMs;
    return typeof ttl === 'number' && Number.isFinite(ttl) && ttl > 0 ? ttl : 0;
  };
  return {
    sessions() {
      const listed: (SessionRecord & { service: string })[] = [];
      for (const record of sessions.list()) {
        const service = serviceOf(record);
        if (service !== undefined) listed.push({ ...record, service });
      }
      return listed;
    },
    waitingForProject: (now) =>
      store
        .listChoices()
        .filter(
          (record) =>
            serviceOf(record) !== undefined &&
            sessions.find(record.thread) === undefined &&
            now - record.createdAt < lifetime(),
        ).length,
    stop: (sessionId) =>
      serviceOf(sessions.get(sessionId)) !== undefined &&
      sessions.deliver(sessionId, { type: 'stop', reason: 'owner' }) === true,
  };
}
