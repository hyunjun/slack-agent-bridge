/**
 * The key under which a bridge keeps the conversation of the owner's direct messages
 * (`BridgeDeps.ownerDmKey` of `src/core/bridge.ts`). A bridge that is handed none keeps it under
 * `OWNER_DM_KEY`: `test/unit/bridge.test.ts` holds what such a bridge does. A bridge of a machine
 * of several chat services is handed the key of its chat service, and reads and writes that one
 * key and no other, so that two bridges over one store each keep their own conversation.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { Bridge, BridgeDeps } from '../../src/core/bridge.ts';
import { createBridge, OWNER_DM_KEY } from '../../src/core/bridge.ts';
import type { Outbox } from '../../src/core/outbox.ts';
import type { Sessions } from '../../src/core/sessions.ts';
import type { InboundMessage } from '../../src/core/types.ts';
import { ManualClock, settle } from '../fakes/clock.ts';
import { CounterIds } from '../fakes/ids.ts';
import type { StoreMethod } from '../fakes/memory-store.ts';
import { MemoryStore } from '../fakes/memory-store.ts';

/** The owner on the first chat service, in the workspace of this machine, and the bot there. */
const TEAM = 'T0000000001';
const OWNER = 'U0000000001';
const SELF = 'U0000000002';
const APP = 'A0000000001';
const DM = 'D0000000001';
const OTHER_DM = 'D0000000002';

/** The owner on the second chat service, and the one conversation there. */
const SERVER = '100000000000000201';
const MACHINE_CHANNEL = '100000000000000202';
const SECOND_OWNER = '100000000000000203';
const APPLICATION = '100000000000000204';
const SECOND_SELF = '100000000000000205';

/** The key a machine of several chat services hands the bridge of its second one. */
const SECOND_KEY = `${OWNER_DM_KEY}.second`;

/** A session runner that has no session, and an outbox that takes everything and sends nothing. */
const NO_SESSIONS: Sessions = {
  begin: () => {},
  deliver: () => false,
  find: () => undefined,
  get: () => undefined,
  list: () => [],
  approval: () => undefined,
  recover: async () => {},
  shutdown: async () => 0,
  settled: async () => {},
};
const QUIET_OUTBOX: Outbox = {
  post: async () => ({ ok: true }),
  upload: async () => ({ ok: true }),
  update: async () => true,
  react: () => {},
  activity: async () => undefined,
  endActivity: async () => {},
  recover: () => {},
  idle: async () => {},
  drained: async () => {},
  stop: () => {},
};

type World = {
  clock: ManualClock;
  store: MemoryStore;
  log: { level: string; message: string }[];
  /** A bridge of the first chat service over the store of this world, with the key it is handed. */
  first(ownerDmKey?: string): Bridge;
  /** A bridge of the second chat service over the same store. */
  second(ownerDmKey?: string): Bridge;
};

function world(): World {
  const clock = new ManualClock();
  const store = new MemoryStore(clock);
  const log: World['log'] = [];
  const line = (level: string) => (message: string) => {
    log.push({ level, message });
  };
  const shared: Omit<BridgeDeps, 'owner' | 'selfUserId'> = {
    machine: 'key-machine',
    sessions: NO_SESSIONS,
    outbox: QUIET_OUTBOX,
    store,
    clock,
    ids: new CounterIds(),
    logger: { info: line('info'), warn: line('warn'), error: line('error') },
    projects: { aliases: ['scratch'], defaultAlias: 'scratch', open: () => ({ cwd: '/work/scratch' }) },
    agents: ['claude'],
    defaultAgent: 'claude',
    autoAvailable: true,
    approvalTtlMs: 7_200_000,
  };
  const keyed = (ownerDmKey: string | undefined): { ownerDmKey?: string } =>
    ownerDmKey === undefined ? {} : { ownerDmKey };
  return {
    clock,
    store,
    log,
    first: (ownerDmKey) =>
      createBridge({
        ...shared,
        owner: { teamId: TEAM, ownerUserId: OWNER, appId: APP },
        selfUserId: SELF,
        ...keyed(ownerDmKey),
      }),
    second: (ownerDmKey) =>
      createBridge({
        ...shared,
        owner: { teamId: SERVER, ownerUserId: SECOND_OWNER, appId: APPLICATION },
        selfUserId: SECOND_SELF,
        messageIdIsTime: false,
        ...keyed(ownerDmKey),
      }),
  };
}

let sent = 0;

/**
 * A direct message of an owner, as the adapter of the chat service hands it over: a command, which
 * starts nothing.
 */
function direct(on: World, channel: string, from: { teamId: string; userId: string }): InboundMessage {
  sent += 1;
  return {
    kind: 'message',
    ref: { channel, ts: `message-${sent}` },
    sentAt: on.clock.now(),
    surface: 'dm',
    teamId: from.teamId,
    userId: from.userId,
    text: '!version',
    mentions: [],
    hasFiles: false,
  };
}

const FIRST = { teamId: TEAM, userId: OWNER };
const SECOND = { teamId: SERVER, userId: SECOND_OWNER };

/** What the store holds under each key that names a conversation of an owner. */
function kept(on: World): Record<string, string | undefined> {
  return { [OWNER_DM_KEY]: on.store.getValue(OWNER_DM_KEY), [SECOND_KEY]: on.store.getValue(SECOND_KEY) };
}

/** The values the bridge wrote, each as its key and what was written. */
function written(on: World): [string, string][] {
  return on.store.writes.flatMap((write) =>
    write.changes.flatMap((change): [string, string][] =>
      change.op === 'setValue' ? [[change.key, change.value]] : [],
    ),
  );
}

describe('bridge: the key of the conversation of the owner’s direct messages', () => {
  it('keeps the conversation under OWNER_DM_KEY when it is handed no key', async () => {
    const on = world();
    await on.first().handle(direct(on, DM, FIRST));
    await settle();
    assert.deepEqual(kept(on), { [OWNER_DM_KEY]: DM, [SECOND_KEY]: undefined });
    assert.equal(OWNER_DM_KEY, 'owner.dm');
  });

  it('keeps the conversation under the key it is handed, and neither reads nor writes OWNER_DM_KEY', async () => {
    const on = world();
    // Every call of the store that names a key, by the method and the key.
    const asked: string[] = [];
    const store = on.store;
    for (const method of ['getValue', 'setValue'] as const) {
      const real = store[method].bind(store) as (...given: string[]) => unknown;
      Object.assign(store, {
        [method]: (...given: string[]) => {
          asked.push(`${method} ${given[0]}`);
          return real(...given);
        },
      });
    }
    await on.second(SECOND_KEY).handle(direct(on, MACHINE_CHANNEL, SECOND));
    await settle();
    assert.deepEqual(asked, [`getValue ${SECOND_KEY}`, `setValue ${SECOND_KEY}`]);
    assert.deepEqual(kept(on), { [OWNER_DM_KEY]: undefined, [SECOND_KEY]: MACHINE_CHANNEL });
  });

  it('writes it once, with the first direct message, and again only when the stored conversation is another', async () => {
    const on = world();
    on.store.setValue(OWNER_DM_KEY, MACHINE_CHANNEL);
    const bridge = on.second(SECOND_KEY);
    await bridge.handle(direct(on, MACHINE_CHANNEL, SECOND));
    await bridge.handle(direct(on, MACHINE_CHANNEL, SECOND));
    await settle();
    assert.deepEqual(written(on), [
      [OWNER_DM_KEY, MACHINE_CHANNEL],
      [SECOND_KEY, MACHINE_CHANNEL],
    ]);

    // What stands under the key of a bridge that is handed none is not what this bridge goes by.
    on.store.setValue(SECOND_KEY, 'a conversation of another day');
    await bridge.handle(direct(on, MACHINE_CHANNEL, SECOND));
    await settle();
    assert.equal(on.store.getValue(SECOND_KEY), MACHINE_CHANNEL);
    assert.equal(on.store.getValue(OWNER_DM_KEY), MACHINE_CHANNEL, 'the other key is as it was');
  });

  it('lets two bridges over one store each keep the conversation of their own owner', async () => {
    const on = world();
    const first = on.first();
    const second = on.second(SECOND_KEY);
    await second.handle(direct(on, MACHINE_CHANNEL, SECOND));
    await first.handle(direct(on, DM, FIRST));
    await second.handle(direct(on, MACHINE_CHANNEL, SECOND));
    await first.handle(direct(on, OTHER_DM, FIRST));
    await settle();
    assert.deepEqual(kept(on), { [OWNER_DM_KEY]: OTHER_DM, [SECOND_KEY]: MACHINE_CHANNEL });
    assert.deepEqual(written(on), [
      [SECOND_KEY, MACHINE_CHANNEL],
      [OWNER_DM_KEY, DM],
      [OWNER_DM_KEY, OTHER_DM],
    ]);
  });

  it('takes the key of a bridge that is handed none for the same key when it is handed by name', async () => {
    const on = world();
    await on.first(OWNER_DM_KEY).handle(direct(on, DM, FIRST));
    await settle();
    assert.deepEqual(kept(on), { [OWNER_DM_KEY]: DM, [SECOND_KEY]: undefined });
  });

  for (const method of ['getValue', 'setValue'] as const satisfies readonly StoreMethod[]) {
    it(`carries a message out all the same when ${method} fails for the key it is handed, and keeps the conversation with the next one`, async () => {
      const on = world();
      const bridge = on.second(SECOND_KEY);
      on.store.failNext(method);
      await bridge.handle(direct(on, MACHINE_CHANNEL, SECOND));
      await settle();
      assert.deepEqual(kept(on), { [OWNER_DM_KEY]: undefined, [SECOND_KEY]: undefined });
      assert.deepEqual(
        on.log.filter((entry) => entry.level !== 'info'),
        [{ level: 'warn', message: 'bridge: the conversation of the owner could not be stored' }],
      );
      await bridge.handle(direct(on, MACHINE_CHANNEL, SECOND));
      await settle();
      assert.equal(on.store.getValue(SECOND_KEY), MACHINE_CHANNEL);
    });
  }
});
