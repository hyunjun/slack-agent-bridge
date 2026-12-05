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
