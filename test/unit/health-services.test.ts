/**
 * What the health file holds of a machine of several chat services (`src/health.ts`): the member
 * `services`, with what the daemon says of each chat service under its name, and the state the
 * chat services come to together (`wholeOf`). What a record holds beside that member, and
 * everything about writing and reading the file, is held by `test/unit/health.test.ts`: a record
 * without the member is the record of a machine of one chat service, and nothing of it changes.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  type Health,
  type HealthState,
  healthFile,
  readHealth,
  type ServiceHealth,
  wholeOf,
  writeHealth,
} from '../../src/health.ts';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bridge-health-services-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const STATES: readonly HealthState[] = ['starting', 'connected', 'disconnected', 'stopping', 'failed'];

const health = (fields: Partial<Health> = {}): Health => ({
  pid: 4242,
  version: '0.1.0+abc1234',
  startedAt: '2026-01-01T00:00:00.000Z',
  state: 'connected',
  updatedAt: '2026-01-01T00:00:05.000Z',
  ...fields,
});

/** The one sentence of a start that was refused: what is wrong, and what a person does about it. */
const SENTENCE = 'Discord refused the bot token: give the bridge a valid one';

/** A time a daemon that waits for session starts waits until, as the file holds a time. */
const UNTIL = '2026-01-01T00:05:00.000Z';

describe('what a daemon of several chat services says of each, in the health file', () => {
  /** What a daemon says of its chat services, each beside the state they come to together. */
  const SAID: readonly (readonly [HealthState, Record<string, ServiceHealth>])[] = [
    ['starting', { slack: { state: 'starting' }, discord: { state: 'starting' } }],
    ['connected', { slack: { state: 'connected' }, discord: { state: 'connected' } }],
    [
      'disconnected',
      { slack: { state: 'disconnected' }, discord: { state: 'disconnected', why: { kind: 'unreachable' } } },
    ],
    [
      'starting',
      {
        slack: { state: 'connected' },
        discord: { state: 'starting', why: { kind: 'session_starts', until: UNTIL } },
      },
    ],
    [
      'disconnected',
      {
        slack: { state: 'connected' },
        discord: { state: 'failed', why: { kind: 'ended', reason: 'token_refused' } },
      },
    ],
    [
      'disconnected',
      {
        slack: { state: 'connected' },
        discord: { state: 'failed', why: { kind: 'refused', reason: 'token_refused', sentence: SENTENCE } },
      },
    ],
    ['stopping', { slack: { state: 'stopping' }, discord: { state: 'failed' } }],
    ['failed', { slack: { state: 'failed' }, discord: { state: 'failed' } }],
  ];

  it('reads back what was written of each chat service: its state, and the reason beside it where there is one', () => {
    const file = healthFile(dir);
    for (const [state, services] of SAID) {
      writeHealth(file, health({ state, services }));
      assert.deepEqual(readHealth(file), health({ state, services }), JSON.stringify(services));
    }
    // Beside every other member a record can hold.
    const full = health({
      state: 'failed',
      sandbox: 'no sandbox here',
      why: { kind: 'ended', reason: 'token_refused' },
      services: {
        slack: { state: 'failed' },
        discord: { state: 'failed', why: { kind: 'ended', reason: 'token_refused' } },
      },
    });
    writeHealth(file, full);
    assert.deepEqual(readHealth(file), full);
  });

  it('is a member of its own behind the others: a record with it holds each of the others as the record without it does, byte for byte in front of it', () => {
    const file = healthFile(dir);
    for (const [state, services] of SAID) {
      writeHealth(file, health({ state }));
      const without = readFileSync(file, 'utf8');
      writeHealth(file, health({ state, services }));
      const text = readFileSync(file, 'utf8');
      // The record without the member, and behind its last member the one more.
      assert.equal(text, `${without.slice(0, -2)},"services":${JSON.stringify(services)}}\n`);
      // What a reader that does not know the member reads: the members it knows, each unchanged.
      const { services: written, ...known } = JSON.parse(text);
      assert.deepEqual(written, services);
      assert.deepEqual(known, health({ state }));
    }
  });

  it('reads a record without the member as a record without it: no member is made up', () => {
    const file = healthFile(dir);
    for (const state of STATES) {
      writeHealth(file, health({ state }));
      const read = readHealth(file);
      assert.deepEqual(read, health({ state }));
      assert.deepEqual(Object.keys(read ?? {}), ['pid', 'version', 'startedAt', 'state', 'updatedAt']);
    }
  });

  it('leaves the member out when it is not that, and reads the rest of the record as it is', () => {
    const file = healthFile(dir);
    const said = { state: 'connected' };
    const none: readonly unknown[] = [
      null,
      7,
      true,
      'connected',
      [],
      [{ slack: said }],
      // Nothing is said of any chat service.
      {},
      // What is said of a chat service is no object with a state a daemon can be in.
      { slack: null },
      { slack: 'connected' },
      { slack: ['connected'] },
      { slack: {} },
      { slack: { state: 7 } },
      { slack: { state: '' } },
      { slack: { state: 'fine' } },
      { slack: { state: 'Connected' } },
      { slack: { state: 'toString' } },
      { slack: { state: ['connected'] } },
      { slack: { why: { kind: 'unreachable' } } },
      // One entry that is none spoils the member: what it says of the others is not taken alone.
      { slack: said, discord: null },
      { slack: said, discord: { state: 'fine' } },
      // A member that is not named as a chat service is.
      { '': said },
      { Slack: said },
      { 'slack ': said },
      { 'a b': said },
      { '1slack': said },
      { _slack: said },
      { 'slack.bot': said },
      { 'slack-bot': said },
      { slack: said, 'discord\n': said },
      { [`s${'x'.repeat(40)}`]: said },
    ];
    for (const services of none) {
      for (const state of ['starting', 'disconnected', 'failed', 'connected'] as const) {
        writeFileSync(file, JSON.stringify({ ...health({ state }), services }));
        assert.deepEqual(readHealth(file), health({ state }), `${state} ${JSON.stringify(services)}`);
      }
    }
    // A member under the name of what every object has is no entry either, however it is written.
    writeFileSync(
      file,
      JSON.stringify(health()).replace(/}$/, ',"services":{"__proto__":{"state":"connected"}}}'),
    );
    assert.deepEqual(readHealth(file), health());
  });

  it('takes the name of any chat service: a short word of small letters, digits and underscores that begins with a letter', () => {
    const file = healthFile(dir);
    const said: ServiceHealth = { state: 'connected' };
    for (const name of ['slack', 'discord', 'a', 'chat2', 'some_chat', `s${'x'.repeat(39)}`, 'constructor']) {
      writeFileSync(file, JSON.stringify({ ...health(), services: { [name]: said } }));
      const read = readHealth(file);
      assert.deepEqual(Object.keys(read?.services ?? {}), [name], name);
      assert.equal(Object.hasOwn(read?.services ?? {}, name), true, name);
      assert.deepEqual(read?.services?.[name], said, name);
    }
  });

  it('keeps of what is said of a chat service only what a daemon says of one: the state, and a reason of a kind it knows', () => {
    const file = healthFile(dir);
    const rows: readonly (readonly [written: Record<string, unknown>, read: ServiceHealth])[] = [
      [{ state: 'connected', token: 'x', extra: { a: 1 }, pid: 7 }, { state: 'connected' }],
      [{ state: 'connected', why: null }, { state: 'connected' }],
      [{ state: 'failed', why: 'token_refused' }, { state: 'failed' }],
      [{ state: 'failed', why: { kind: 'waiting' } }, { state: 'failed' }],
      [{ state: 'failed', why: { kind: 'ended' } }, { state: 'failed' }],
      [
        { state: 'failed', why: { kind: 'ended', reason: 'close_code', closeCode: 4013, sentence: 'x' } },
        { state: 'failed', why: { kind: 'ended', reason: 'close_code' } },
      ],
      [
        { state: 'starting', why: { kind: 'session_starts', until: UNTIL, remaining: 99 }, since: UNTIL },
        { state: 'starting', why: { kind: 'session_starts', until: UNTIL } },
      ],
    ];
    for (const [written, read] of rows) {
      writeFileSync(
        file,
        JSON.stringify({ ...health(), services: { slack: { state: 'connected' }, discord: written } }),
      );
      assert.deepEqual(
        readHealth(file),
        health({ services: { slack: { state: 'connected' }, discord: read } }),
        JSON.stringify(written),
      );
    }
  });

  it('keeps the chat services in the order the record names them', () => {
    const file = healthFile(dir);
    const services = { discord: { state: 'connected' }, slack: { state: 'starting' } } as const;
    writeFileSync(file, JSON.stringify({ ...health({ state: 'starting' }), services }));
    assert.deepEqual(Object.keys(readHealth(file)?.services ?? {}), ['discord', 'slack']);
  });

  it('does not check that the state of the record is what its chat services come to: it reads what the daemon wrote', () => {
    const file = healthFile(dir);
    const services = { slack: { state: 'failed' }, discord: { state: 'failed' } } as const;
    writeHealth(file, health({ state: 'connected', services }));
    assert.deepEqual(readHealth(file), health({ state: 'connected', services }));
  });
});

describe('when a daemon of several chat services tries one of them again, in the health file', () => {
  /** The time of a try, as the file holds a time. */
  const AT = '2026-01-01T00:00:35.000Z';
  const ENDED = { kind: 'ended', reason: 'token_refused' } as const;

  it('reads back the time of the next try beside a chat service that failed, with the reason and without one, and writes it behind the reason', () => {
    const file = healthFile(dir);
    const said: readonly ServiceHealth[] = [
      { state: 'failed', retryAt: AT },
      { state: 'failed', why: ENDED, retryAt: AT },
      { state: 'failed', why: { kind: 'refused', reason: 'token_refused', sentence: SENTENCE }, retryAt: AT },
    ];
    for (const discord of said) {
      const record = health({ state: 'disconnected', services: { slack: { state: 'connected' }, discord } });
      writeHealth(file, record);
      assert.deepEqual(readHealth(file), record, JSON.stringify(discord));
      assert.deepEqual(
        Object.keys(readHealth(file)?.services?.discord ?? {}),
        Object.keys(discord),
        'the members in the order a daemon writes them',
      );
      assert.equal(Object.keys(discord).at(-1), 'retryAt');
    }
    // A chat service that failed and is not tried again says no time.
    const never = health({
      state: 'disconnected',
      services: { slack: { state: 'connected' }, discord: { state: 'failed', why: ENDED } },
    });
    writeHealth(file, never);
    assert.deepEqual(Object.keys(readHealth(file)?.services?.discord ?? {}), ['state', 'why']);
  });

  it('leaves the time out when it is no text, or an empty one, and keeps what else the record says of that chat service', () => {
    const file = healthFile(dir);
    for (const retryAt of [null, 0, 1_767_225_635_000, true, '', [AT], { at: AT }]) {
      writeFileSync(
        file,
        JSON.stringify({
          ...health({ state: 'disconnected' }),
          services: { slack: { state: 'connected' }, discord: { state: 'failed', why: ENDED, retryAt } },
        }),
      );
      assert.deepEqual(
        readHealth(file),
        health({
          state: 'disconnected',
          services: { slack: { state: 'connected' }, discord: { state: 'failed', why: ENDED } },
        }),
        JSON.stringify(retryAt),
      );
    }
  });

  it('does not check what the text says, nor which state it stands beside: whoever shows the time takes care of that', () => {
    const file = healthFile(dir);
    for (const retryAt of ['soon', '2026-13-45T99:00:00Z', ' ']) {
      for (const state of STATES) {
        const services = { slack: { state: 'connected' }, discord: { state, retryAt } } as const;
        writeFileSync(file, JSON.stringify({ ...health({ state }), services }));
        assert.deepEqual(readHealth(file)?.services?.discord, { state, retryAt }, `${state} ${retryAt}`);
      }
    }
  });

  it('knows no such time of a daemon as a whole: beside the state of the record it is not read', () => {
    const file = healthFile(dir);
    writeFileSync(file, JSON.stringify({ ...health({ state: 'failed' }), retryAt: AT }));
    assert.deepEqual(readHealth(file), health({ state: 'failed' }));
  });
});

describe('wholeOf: what the chat services of a machine come to together', () => {
  it('is what the one chat service of a machine says, whatever it says', () => {
    for (const state of STATES) assert.equal(wholeOf([state]), state, state);
  });

  /** Every pair of states, with what the two come to. */
  const PAIRS: Readonly<Record<HealthState, Readonly<Record<HealthState, HealthState>>>> = {
    starting: {
      starting: 'starting',
      connected: 'starting',
      disconnected: 'starting',
      stopping: 'stopping',
      failed: 'starting',
    },
    connected: {
      starting: 'starting',
      connected: 'connected',
      disconnected: 'disconnected',
      stopping: 'stopping',
      failed: 'disconnected',
    },
    disconnected: {
      starting: 'starting',
      connected: 'disconnected',
      disconnected: 'disconnected',
      stopping: 'stopping',
      failed: 'disconnected',
    },
    stopping: {
      starting: 'stopping',
      connected: 'stopping',
      disconnected: 'stopping',
      stopping: 'stopping',
      failed: 'stopping',
    },
    failed: {
      starting: 'starting',
      connected: 'disconnected',
      disconnected: 'disconnected',
      stopping: 'stopping',
      failed: 'failed',
    },
  };

  it('is, of two: stopping where one stops; failed where both failed; else starting where one starts; connected where both are; and disconnected for anything else', () => {
    for (const first of STATES) {
      for (const second of STATES) {
        assert.equal(wholeOf([first, second]), PAIRS[first][second], `${first}, ${second}`);
      }
    }
  });

  it('says connected only where every chat service is connected, and failed only where every one failed', () => {
    for (const first of STATES) {
      for (const second of STATES) {
        for (const third of STATES) {
          const states = [first, second, third];
          const whole = wholeOf(states);
          assert.equal(
            whole === 'connected',
            states.every((state) => state === 'connected'),
            states.join(', '),
          );
          assert.equal(
            whole === 'failed',
            states.every((state) => state === 'failed'),
            states.join(', '),
          );
          // The order in which the chat services are named changes nothing.
          assert.equal(wholeOf([third, first, second]), whole, states.join(', '));
        }
      }
    }
  });

  it('does not change the list it is handed', () => {
    const states: HealthState[] = ['connected', 'failed'];
    assert.equal(wholeOf(Object.freeze(states)), 'disconnected');
    assert.deepEqual(states, ['connected', 'failed']);
  });
});
