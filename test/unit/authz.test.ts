import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { Authorization, DenyReason, OwnerIdentity } from '../../src/core/authz.ts';
import { authorize } from '../../src/core/authz.ts';
import type { Inbound, InboundAction, InboundMessage } from '../../src/core/types.ts';

const TEAM = 'T0000000003';
const OWNER = 'U0000000001';
const STRANGER = 'U0000000008';
const APP = 'A0000000005';

const owner: OwnerIdentity = { teamId: TEAM, ownerUserId: OWNER, appId: APP };

function message(over: Partial<InboundMessage> = {}): InboundMessage {
  return {
    kind: 'message',
    ref: { channel: 'D0000000004', ts: '1700000000.000100' },
    surface: 'dm',
    teamId: TEAM,
    userId: OWNER,
    text: 'hello',
    mentions: [],
    hasFiles: false,
    ...over,
  };
}

function action(over: Partial<InboundAction> = {}): InboundAction {
  return {
    kind: 'action',
    teamId: TEAM,
    userId: OWNER,
    appId: APP,
    on: { channel: 'D0000000004', ts: '1700000000.000200' },
    actionId: 'approve',
    value: 'approval-1',
    ...over,
  };
}

/** Build values the types forbid, the way a careless adapter or a broken config file could. */
function untyped<T>(value: unknown): T {
  return value as T;
}

/**
 * A copy of `holder` whose field `name` cannot be read: reading it throws `thrown`. The copy is
 * made without reading a field, so a holder that already has such a field can get another.
 */
function withUnreadable<T extends object>(
  holder: T,
  name: string,
  thrown: unknown = new Error('this field cannot be read'),
): T {
  const copy: T = Object.create(Object.getPrototypeOf(holder), Object.getOwnPropertyDescriptors(holder));
  return Object.defineProperty(copy, name, {
    enumerable: true,
    configurable: true,
    get(): never {
      throw thrown;
    },
  });
}

/** Something no field can be read from: every read throws. */
function unreadable<T>(): T {
  return untyped(
    new Proxy(
      {},
      {
        get: () => {
          throw new Error('this field cannot be read');
        },
      },
    ),
  );
}

/** A proxy that was revoked: whatever is done to it throws. */
function revoked<T>(): T {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return untyped(proxy);
}

const ALLOW: Authorization = { ok: true };
const deny = (reason: DenyReason): Authorization => ({ ok: false, reason });

type Case = { name: string; inbound: Inbound; owner?: OwnerIdentity; expect: Authorization };

const cases: Case[] = [
  // ------------------------------------------------------------------ allowed
  { name: 'a message from the owner', inbound: message(), expect: ALLOW },
  {
    name: 'a message with a file',
    inbound: message({ subtype: 'file_share', hasFiles: true }),
    expect: ALLOW,
  },
  {
    name: 'a thread reply also sent to the channel',
    inbound: message({ subtype: 'thread_broadcast', threadTs: '1700000000.000050' }),
    expect: ALLOW,
  },
  { name: 'a message in a channel', inbound: message({ surface: 'channel' }), expect: ALLOW },
  { name: 'a click delivered to this app', inbound: action(), expect: ALLOW },
  {
    // A message carries no app id, so there is nothing to compare with the owner's.
    name: 'a message that claims another app id',
    inbound: untyped({ ...message(), appId: 'A0000000099' }),
    expect: ALLOW,
  },
  {
    // Only the fields the checks of a message need are read.
    name: 'a message whose app id cannot be read',
    inbound: withUnreadable(message(), 'appId'),
    expect: ALLOW,
  },
  {
    name: 'a click whose bot id and subtype cannot be read',
    inbound: withUnreadable(withUnreadable(action(), 'botId'), 'subtype'),
    expect: ALLOW,
  },

  // ------------------------------------------------------------------ unconfigured
  {
    name: 'empty owner team',
    inbound: message(),
    owner: { ...owner, teamId: '' },
    expect: deny('unconfigured'),
  },
  {
    name: 'empty owner user',
    inbound: message(),
    owner: { ...owner, ownerUserId: '' },
    expect: deny('unconfigured'),
  },
  {
    name: 'missing owner team',
    inbound: message(),
    owner: untyped({ ownerUserId: OWNER }),
    expect: deny('unconfigured'),
  },
  {
    name: 'missing owner user',
    inbound: action(),
    owner: untyped({ teamId: TEAM }),
    expect: deny('unconfigured'),
  },
  {
    name: 'a missing owner user never matches a missing sender',
    inbound: message({ userId: undefined }),
    owner: untyped({ teamId: TEAM, ownerUserId: undefined }),
    expect: deny('unconfigured'),
  },
  {
    name: 'a missing owner team never matches a missing team',
    inbound: untyped({ ...message(), teamId: undefined }),
    owner: untyped({ teamId: undefined, ownerUserId: OWNER }),
    expect: deny('unconfigured'),
  },
  {
    name: 'a null owner user',
    inbound: untyped({ ...message(), userId: null }),
    owner: untyped({ teamId: TEAM, ownerUserId: null }),
    expect: deny('unconfigured'),
  },
  // The app id is required: without it no click could be tied to this machine's app.
  ...[
    { name: 'missing', appId: undefined },
    { name: 'empty', appId: '' },
    { name: 'null', appId: null },
    { name: 'not a string', appId: 5 },
  ].flatMap(({ name, appId }): Case[] => {
    const identity: OwnerIdentity = untyped({ teamId: TEAM, ownerUserId: OWNER, appId });
    return [
      {
        name: `an owner app id that is ${name} refuses a message from the owner`,
        inbound: message(),
        owner: identity,
        expect: deny('unconfigured'),
      },
      {
        name: `an owner app id that is ${name} refuses a click`,
        inbound: action(),
        owner: identity,
        expect: deny('unconfigured'),
      },
      {
        name: `an owner app id that is ${name} never matches a click with the same value`,
        inbound: untyped({ ...action(), appId }),
        owner: identity,
        expect: deny('unconfigured'),
      },
    ];
  }),
  {
    name: 'an owner identity without an app id, as it was written before the id became required',
    inbound: action(),
    owner: untyped({ teamId: TEAM, ownerUserId: OWNER }),
    expect: deny('unconfigured'),
  },
  {
    name: 'a missing app id is reported before a message from a bot',
    inbound: message({ botId: 'B0000000006' }),
    owner: untyped({ teamId: TEAM, ownerUserId: OWNER }),
    expect: deny('unconfigured'),
  },
  {
    name: 'an owner identity whose user cannot be read',
    inbound: message(),
    owner: withUnreadable(owner, 'ownerUserId'),
    expect: deny('unconfigured'),
  },
  {
    name: 'an owner identity none of whose fields can be read',
    inbound: action(),
    owner: unreadable(),
    expect: deny('unconfigured'),
  },
  {
    name: 'an owner identity that is a revoked proxy',
    inbound: message(),
    owner: revoked(),
    expect: deny('unconfigured'),
  },
  {
    name: 'an incomplete owner identity is reported before an event that cannot be read',
    inbound: unreadable(),
    owner: { ...owner, appId: '' },
    expect: deny('unconfigured'),
  },

  // ------------------------------------------------------------------ bot
  { name: 'a message from another bot', inbound: message({ botId: 'B0000000006' }), expect: deny('bot') },
  {
    name: 'a bot message that claims the owner as its user',
    inbound: message({ botId: 'B0000000006', userId: OWNER }),
    expect: deny('bot'),
  },
  {
    name: 'a bot message with the bot_message subtype and no user',
    inbound: message({ botId: 'B0000000006', subtype: 'bot_message', userId: undefined }),
    expect: deny('bot'),
  },
  { name: 'an empty bot id still marks a bot', inbound: message({ botId: '' }), expect: deny('bot') },

  // ------------------------------------------------------------------ subtype
  ...[
    'message_changed',
    'message_deleted',
    'message_replied',
    'bot_message',
    'channel_join',
    'channel_topic',
    'me_message',
    'FILE_SHARE',
    '',
  ].map(
    (subtype): Case => ({
      name: `subtype ${JSON.stringify(subtype)}`,
      inbound: message({ subtype }),
      expect: deny('subtype'),
    }),
  ),
  {
    name: 'an edit is refused as a subtype even though it names no user',
    inbound: message({ subtype: 'message_changed', userId: undefined }),
    expect: deny('subtype'),
  },
  {
    name: 'a subtype that is not a string',
    inbound: untyped({ ...message(), subtype: 7 }),
    expect: deny('subtype'),
  },
  {
    name: 'an event of an unknown kind',
    inbound: untyped({ ...message(), kind: 'reaction' }),
    expect: deny('subtype'),
  },

  // ------------------------------------------------------------------ no_user
  { name: 'a message without a user', inbound: message({ userId: undefined }), expect: deny('no_user') },
  { name: 'a message with an empty user', inbound: message({ userId: '' }), expect: deny('no_user') },
  { name: 'a click without a user', inbound: action({ userId: undefined }), expect: deny('no_user') },
  {
    name: 'a user that is not a string',
    inbound: untyped({ ...message(), userId: null }),
    expect: deny('no_user'),
  },
  {
    name: 'a file message without a user',
    inbound: message({ subtype: 'file_share', userId: undefined }),
    expect: deny('no_user'),
  },

  // ------------------------------------------------------------------ wrong_team
  {
    name: 'the owner id in another workspace',
    inbound: message({ teamId: 'T0000000009' }),
    expect: deny('wrong_team'),
  },
  { name: 'a message without a team', inbound: message({ teamId: '' }), expect: deny('wrong_team') },
  {
    name: 'a click from another workspace',
    inbound: action({ teamId: 'T0000000009' }),
    expect: deny('wrong_team'),
  },
  {
    name: 'a stranger in another workspace',
    inbound: message({ teamId: 'T0000000009', userId: STRANGER }),
    expect: deny('wrong_team'),
  },

  // ------------------------------------------------------------------ not_owner
  { name: 'a message from someone else', inbound: message({ userId: STRANGER }), expect: deny('not_owner') },
  { name: 'a click from someone else', inbound: action({ userId: STRANGER }), expect: deny('not_owner') },
  {
    name: 'a user id that only differs in case',
    inbound: message({ userId: OWNER.toLowerCase() }),
    expect: deny('not_owner'),
  },
  {
    name: 'a user id that only starts with the owner id',
    inbound: message({ userId: `${OWNER}1` }),
    expect: deny('not_owner'),
  },
  {
    name: 'a click from someone else in the wrong app',
    inbound: action({ userId: STRANGER, appId: 'A0000000099' }),
    expect: deny('not_owner'),
  },

  // ------------------------------------------------------------------ wrong_app
  {
    name: 'a click delivered to another app',
    inbound: action({ appId: 'A0000000099' }),
    expect: deny('wrong_app'),
  },
  {
    name: 'a click without an app id',
    inbound: action({ appId: '' }),
    expect: deny('wrong_app'),
  },
  {
    name: 'a click whose app id is missing',
    inbound: untyped({ ...action(), appId: undefined }),
    expect: deny('wrong_app'),
  },
  {
    name: 'a click whose app id is null',
    inbound: untyped({ ...action(), appId: null }),
    expect: deny('wrong_app'),
  },
  {
    name: 'a click whose app id only differs in case',
    inbound: action({ appId: APP.toLowerCase() }),
    expect: deny('wrong_app'),
  },
  {
    name: 'a click whose app id only starts with the owner app id',
    inbound: action({ appId: `${APP}1` }),
    expect: deny('wrong_app'),
  },

  // ------------------------------------------------------------------ unreadable
  {
    name: 'a message of the owner whose user cannot be read',
    inbound: withUnreadable(message(), 'userId'),
    expect: deny('unreadable'),
  },
  {
    name: 'a click of the owner whose app id cannot be read',
    inbound: withUnreadable(action(), 'appId'),
    expect: deny('unreadable'),
  },
  { name: 'an event none of whose fields can be read', inbound: unreadable(), expect: deny('unreadable') },
  { name: 'an event that is a revoked proxy', inbound: revoked(), expect: deny('unreadable') },

  // ------------------------------------------------------------------ a field that cannot be read, behind a check that fails
  {
    name: 'a bot message whose user cannot be read',
    inbound: withUnreadable(message({ botId: 'B0000000006' }), 'userId'),
    expect: deny('bot'),
  },
  {
    name: 'an edit whose user cannot be read',
    inbound: withUnreadable(message({ subtype: 'message_changed' }), 'userId'),
    expect: deny('subtype'),
  },
  {
    name: 'an event of an unknown kind whose user cannot be read',
    inbound: withUnreadable(untyped<Inbound>({ ...message(), kind: 'reaction' }), 'userId'),
    expect: deny('subtype'),
  },
  {
    name: 'a message without a user whose team cannot be read',
    inbound: withUnreadable(message({ userId: undefined }), 'teamId'),
    expect: deny('no_user'),
  },
  {
    name: 'a click from another workspace whose app id cannot be read',
    inbound: withUnreadable(action({ teamId: 'T0000000009' }), 'appId'),
    expect: deny('wrong_team'),
  },
  {
    name: 'a click from someone else whose app id cannot be read',
    inbound: withUnreadable(action({ userId: STRANGER }), 'appId'),
    expect: deny('not_owner'),
  },
];

describe('authorize', () => {
  for (const { name, inbound, owner: identity = owner, expect } of cases) {
    it(`${expect.ok ? 'allows' : `refuses (${expect.reason})`}: ${name}`, () => {
      assert.deepEqual(authorize(inbound, identity), expect);
    });
  }

  it('covers every reason it can give', () => {
    const covered = new Set(cases.flatMap(({ expect }) => (expect.ok ? [] : [expect.reason])));
    const all: Record<DenyReason, true> = {
      unconfigured: true,
      bot: true,
      subtype: true,
      no_user: true,
      wrong_team: true,
      not_owner: true,
      wrong_app: true,
      unreadable: true,
    };
    assert.deepEqual([...covered].sort(), Object.keys(all).sort());
  });

  it('allows only when every identity field matches exactly', () => {
    const teams = [TEAM, 'T0000000009', ''];
    const users = [OWNER, STRANGER, '', undefined];
    const apps = [APP, 'A0000000099', ''];
    for (const teamId of teams) {
      for (const userId of users) {
        for (const appId of apps) {
          const expected = teamId === TEAM && userId === OWNER;
          assert.equal(authorize(message({ teamId, userId }), owner).ok, expected);
          assert.equal(authorize(action({ teamId, userId, appId }), owner).ok, expected && appId === APP);
        }
      }
    }
  });

  it('refuses, without throwing, what is not an event or not an owner identity at all', () => {
    const notObjects = [null, undefined, 'message', 7, true, []];
    for (const value of notObjects) {
      const label = JSON.stringify(value) ?? 'undefined';
      assert.deepEqual(authorize(untyped(value), owner), deny('subtype'), `inbound ${label}`);
      assert.deepEqual(authorize(message(), untyped(value)), deny('unconfigured'), `owner ${label}`);
      assert.deepEqual(authorize(action(), untyped(value)), deny('unconfigured'), `owner ${label}`);
      assert.deepEqual(authorize(untyped(value), untyped(value)), deny('unconfigured'), `both ${label}`);
    }
  });

  it('allows nothing while any field of the owner identity is missing or empty', () => {
    const fields: (keyof OwnerIdentity)[] = ['teamId', 'ownerUserId', 'appId'];
    for (const field of fields) {
      for (const value of [undefined, '', null]) {
        const identity: OwnerIdentity = untyped({ ...owner, [field]: value });
        // The event carries the same missing value, so a loose comparison would call it a match.
        const mirrored = field === 'ownerUserId' ? 'userId' : field;
        const inbounds: Inbound[] = [
          message(),
          action(),
          untyped({ ...message(), [mirrored]: value }),
          untyped({ ...action(), [mirrored]: value }),
        ];
        for (const inbound of inbounds) {
          const label = `${field}=${JSON.stringify(value)} ${inbound.kind}`;
          assert.deepEqual(authorize(inbound, identity), deny('unconfigured'), label);
        }
      }
    }
  });

  it('does not change what it is given', () => {
    const inbound = Object.freeze(message());
    const identity = Object.freeze({ ...owner });
    assert.deepEqual(authorize(inbound, identity), ALLOW);
    assert.deepEqual(authorize(Object.freeze(action()), identity), ALLOW);
  });
});

// ----------------------------------------------------------------------------- every field it reads

describe('authorize: every field it reads, when it cannot be read, holds the wrong type or is missing', () => {
  /** One field `authorize` reads of an event of one kind. */
  type Read = {
    event: 'message' | 'action';
    field: string;
    /** A text that is at home in the field, to build values of other types around. */
    text: string;
    /** Why the event is refused when the field holds a value of a type it must not have. */
    mistyped: DenyReason;
    /** Why the event is refused when the field is missing; undefined when it is allowed without it. */
    missing: DenyReason | undefined;
  };

  /** In the order of the checks, which is the order `authorize` reads them in. */
  const READS: readonly Read[] = [
    { event: 'message', field: 'kind', text: 'message', mistyped: 'subtype', missing: 'subtype' },
    // A message a person typed names no bot and no subtype.
    { event: 'message', field: 'botId', text: 'B0000000006', mistyped: 'bot', missing: undefined },
    { event: 'message', field: 'subtype', text: 'file_share', mistyped: 'subtype', missing: undefined },
    { event: 'message', field: 'userId', text: OWNER, mistyped: 'no_user', missing: 'no_user' },
    { event: 'message', field: 'teamId', text: TEAM, mistyped: 'wrong_team', missing: 'wrong_team' },
    { event: 'action', field: 'kind', text: 'action', mistyped: 'subtype', missing: 'subtype' },
    { event: 'action', field: 'userId', text: OWNER, mistyped: 'no_user', missing: 'no_user' },
    { event: 'action', field: 'teamId', text: TEAM, mistyped: 'wrong_team', missing: 'wrong_team' },
    { event: 'action', field: 'appId', text: APP, mistyped: 'wrong_app', missing: 'wrong_app' },
  ];

  const OWNER_FIELDS = ['teamId', 'ownerUserId', 'appId'] as const;

  const sound = (event: Read['event']): Inbound => (event === 'message' ? message() : action());
  const named = (event: Read['event']): string => (event === 'message' ? 'a message' : 'a click');

  /** What a read that fails can throw: not only errors, and not only things that can be looked at. */
  function thrownThings(): { name: string; thrown: unknown }[] {
    return [
      { name: 'an error', thrown: new Error('this field cannot be read') },
      { name: 'a type error', thrown: new TypeError('this field cannot be read') },
      { name: 'a text', thrown: 'this field cannot be read' },
      { name: 'a number', thrown: 7 },
      { name: 'nothing', thrown: undefined },
      { name: 'null', thrown: null },
      { name: 'a revoked proxy', thrown: revoked() },
    ];
  }

  /**
   * Values of types none of these fields may have, built around the text that is at home in the
   * field: a comparison that converts its sides would take some of them for that text.
   */
  function mistypedValues(text: string): unknown[] {
    return [7, 0, true, false, 10n, Symbol(text), {}, [], [text], () => text, new String(text)];
  }

  /** Every read of a field of `holder` while `run` has it, in the order the reads are made. */
  function readsOf<T extends object>(holder: T, run: (spied: T) => void): string[] {
    const reads: string[] = [];
    const spied = new Proxy(holder, {
      get(target, key, receiver): unknown {
        reads.push(String(key));
        return Reflect.get(target, key, receiver);
      },
    });
    run(spied);
    return reads;
  }

  it('has a row for every field it reads of an event it allows, in the order it first reads them', () => {
    for (const event of ['message', 'action'] as const) {
      const reads = readsOf(sound(event), (spied) => {
        assert.deepEqual(authorize(spied, owner), ALLOW, event);
      });
      const tabled = READS.filter((row) => row.event === event).map((row) => row.field);
      assert.deepEqual([...new Set(reads)], tabled, event);
    }
  });

  it('reads the three fields of the owner identity, each of them once', () => {
    for (const inbound of [message(), action()]) {
      const reads = readsOf(owner, (spied) => {
        assert.deepEqual(authorize(inbound, spied), ALLOW, inbound.kind);
      });
      assert.deepEqual(reads, OWNER_FIELDS, inbound.kind);
    }
  });

  for (const { event, field } of READS) {
    it(`refuses (unreadable): ${named(event)} whose ${field} cannot be read, whatever the read throws`, () => {
      for (const { name, thrown } of thrownThings()) {
        const inbound = withUnreadable(sound(event), field, thrown);
        assert.deepEqual(authorize(inbound, owner), deny('unreadable'), `the read throws ${name}`);
      }
    });
  }

  for (const { event, field, text, mistyped } of READS) {
    it(`refuses (${mistyped}): ${named(event)} whose ${field} holds a value of the wrong type`, () => {
      for (const value of mistypedValues(text)) {
        const inbound: Inbound = untyped({ ...sound(event), [field]: value });
        assert.deepEqual(authorize(inbound, owner), deny(mistyped), `${field} of type ${typeof value}`);
      }
    });
  }

  for (const { event, field, missing } of READS) {
    const verdict = missing === undefined ? ALLOW : deny(missing);
    it(`${missing === undefined ? 'allows' : `refuses (${missing})`}: ${named(event)} without ${field}`, () => {
      const { [field]: _, ...rest }: Record<string, unknown> = { ...sound(event) };
      assert.deepEqual(authorize(untyped(rest), owner), verdict, 'the field is not there');
      for (const value of [undefined, null]) {
        const inbound: Inbound = untyped({ ...sound(event), [field]: value });
        assert.deepEqual(authorize(inbound, owner), verdict, `${field} is ${String(value)}`);
      }
    });
  }

  for (const field of OWNER_FIELDS) {
    /** The field of an event that is compared with this field of the owner identity. */
    const mirrored = field === 'ownerUserId' ? 'userId' : field;

    it(`refuses (unconfigured): an owner identity whose ${field} cannot be read, whatever the read throws`, () => {
      for (const { name, thrown } of thrownThings()) {
        const identity = withUnreadable(owner, field, thrown);
        // The last event cannot be read at the field that is compared with this one, either.
        for (const inbound of [message(), action(), withUnreadable(action(), mirrored, thrown)]) {
          assert.deepEqual(authorize(inbound, identity), deny('unconfigured'), `the read throws ${name}`);
        }
      }
    });

    it(`refuses (unconfigured): an owner identity whose ${field} holds a value of the wrong type`, () => {
      for (const value of mistypedValues(owner[field])) {
        const identity: OwnerIdentity = untyped({ ...owner, [field]: value });
        // The event carries the very same value, so a comparison alone would call it a match.
        const inbounds: Inbound[] = [
          message(),
          action(),
          untyped({ ...message(), [mirrored]: value }),
          untyped({ ...action(), [mirrored]: value }),
        ];
        for (const inbound of inbounds) {
          assert.deepEqual(
            authorize(inbound, identity),
            deny('unconfigured'),
            `${field} of type ${typeof value}`,
          );
        }
      }
    });
  }
});
