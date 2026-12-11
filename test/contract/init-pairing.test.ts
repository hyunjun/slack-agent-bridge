import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { TestContext } from 'node:test';
import { after, describe, it } from 'node:test';

import { askAppToken, askBotToken } from '../../src/adapters/slack-check.ts';
import { CHAT_SERVICES, loadSecrets, readConfigFile } from '../../src/config.ts';
import type { InitResult, PairingFailure, PairingOptions, Prompter } from '../../src/init.ts';
import {
  PAIRING_CODE_DIGITS,
  PAIRING_REACTION,
  PAIRING_WRONG_LIMIT,
  PairingError,
  pairWithOwner,
  runInit,
} from '../../src/init.ts';
import type { FakeFrame } from '../fakes/fake-slack.ts';
import {
  APP_TOKEN,
  answers,
  BOT_TOKEN,
  blockActions,
  blockedConnections,
  botMessage,
  eventCallback,
  FakeSlack,
  fileShare,
  IDS,
  installLoopbackGuard,
  legacyBotMessage,
  messageChanged,
  messageDeleted,
  threadReply,
  userMessage,
} from '../fakes/fake-slack.ts';

// The real Bolt, Socket Mode client and Web API client behind `pairWithOwner`, against a fake
// Slack on 127.0.0.1. Nothing here may reach the real service: every connection that is not
// loopback is refused and counted, and the count is asserted to be zero when the file is done.
installLoopbackGuard();
after(() => {
  assert.deepEqual(blockedConnections, [], 'a client tried to leave the machine');
  // A pairing that left its connection open keeps trying to reconnect, and this process would
  // never end. Fail instead of hanging. The timer itself does not keep the process alive.
  setTimeout(() => {
    console.error('the test process could not exit; still active:', process.getActiveResourcesInfo());
    process.exit(1);
  }, 5000).unref();
});

/** Hard limit of one test: a pairing that never settles fails its test instead of hanging. */
const LIMIT = { timeout: 20_000 };

const CODE = '48151623';
const OTHER_TEAM = 'T0000000099';

type Event = Record<string, unknown>;

type Pairing = {
  fake: FakeSlack;
  /** What `pairWithOwner` returned. */
  result: Promise<{ userId: string }>;
  /** How the promise stands right now. */
  state(): 'pending' | 'resolved' | 'rejected';
  /** How often the pairing has said that it listens. */
  listened(): number;
  /** Fires the signal the pairing was started with. */
  abort(): void;
  /**
   * Delivers a message event and resolves with its acknowledgement, which the adapter sends
   * once the pairing has taken the message; undefined when none came.
   * @param envelope Fields of the envelope around the event, such as another `team_id`.
   */
  deliver(event: Event, envelope?: Event): Promise<FakeFrame | undefined>;
  /** Delivers a click on a button the same way. */
  click(payload: Event): Promise<FakeFrame | undefined>;
};

/** One turn of the event loop. */
function turn(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/** How long a pairing gets to settle once its signal has fired, before its test gives it up. */
const SETTLE_MS = 8000;

/** Whether a promise settles within `ms`. */
async function settles(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  const settled = promise.then(
    () => true,
    () => true,
  );
  try {
    return await Promise.race([settled, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A fake Slack and a pairing that runs against it. The teardown fires the signal, waits for the
 * pairing to settle and checks what holds in every case: it settles, and no connection is left
 * open. A pairing that does not settle fails its test: waited for without a limit, it would keep
 * this file from ever ending.
 *
 * @param connects Whether to wait for the pairing to open its connection before returning.
 */
async function pair(
  t: TestContext,
  options: Partial<PairingOptions> = {},
  setup: { prepare?: (fake: FakeSlack) => void; connects?: boolean } = {},
): Promise<Pairing> {
  const fake = await new FakeSlack().start();
  setup.prepare?.(fake);
  const giveUp = new AbortController();
  let listened = 0;
  const { listening, ...given } = options;
  const result = pairWithOwner({
    botToken: BOT_TOKEN,
    appToken: APP_TOKEN,
    code: CODE,
    teamId: IDS.team,
    signal: giveUp.signal,
    // Counted first, and then handed to the test that has something to do at that moment.
    listening: () => {
      listened += 1;
      listening?.();
    },
    slackApiUrl: fake.apiUrl,
    ...given,
  });
  let state: 'pending' | 'resolved' | 'rejected' = 'pending';
  result.then(
    () => {
      state = 'resolved';
    },
    () => {
      state = 'rejected';
    },
  );
  t.after(async () => {
    giveUp.abort();
    const settled = await settles(result, SETTLE_MS);
    const closed = await fake.waitForNoConnections();
    await fake.stop();
    assert.equal(settled, true, 'the pairing did not settle once its signal had fired');
    assert.equal(closed, true, 'a connection was still open after the pairing had settled');
  });
  if (setup.connects !== false) {
    assert.equal(await fake.waitForConnections(1), true, 'the pairing never opened a connection');
  }
  return {
    fake,
    result,
    state: () => state,
    listened: () => listened,
    abort: () => giveUp.abort(),
    deliver: (event, envelope = {}) =>
      fake.waitForAck(fake.sendEnvelope('events_api', { ...eventCallback(event), ...envelope })),
    click: (payload) => fake.waitForAck(fake.sendEnvelope('interactive', payload)),
  };
}

/** The `PairingError` a pairing ended with. */
async function failure(result: Promise<unknown>): Promise<PairingError> {
  const error = await result.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  assert.ok(error instanceof PairingError, `expected a PairingError, got ${String(error)}`);
  return error;
}

/** Asserts that a pairing ended for `reason`, with a message that holds neither token. */
async function assertFailed(pairing: Pairing, reason: PairingFailure): Promise<void> {
  const error = await failure(pairing.result);
  assert.equal(error.reason, reason);
  assert.equal(error.cause, undefined);
  for (const token of [BOT_TOKEN, APP_TOKEN]) {
    assert.equal(`${error.message} ${String(error.stack)}`.includes(token), false, 'the error holds a token');
  }
}

/** Asserts what holds after every pairing: the fake Slack saw the connection closed. */
async function assertClosed(fake: FakeSlack): Promise<void> {
  assert.equal(await fake.waitForNoConnections(), true, 'the connection was left open');
}

/** The reactions that were added, each as where and what. */
function reactions(fake: FakeSlack): unknown[] {
  return fake
    .calls('reactions.add')
    .map(({ params, tokenKind }) => [params.channel, params.timestamp, params.name, tokenKind]);
}

/** A fake Slack that opens the connection and does not say hello until the test tells it to. */
const withoutHello = {
  prepare: (fake: FakeSlack): void => {
    fake.helloOnConnect = false;
  },
};

// ----------------------------------------------------------------------------- the owner

describe('pairWithOwner: the code from a person', () => {
  it(
    'makes the sender the owner, marks the message with a reaction and closes the connection',
    LIMIT,
    async (t) => {
      const pairing = await pair(t);
      const event = userMessage(CODE);

      const acknowledged = await pairing.deliver(event);
      const owner = await pairing.result;

      assert.deepEqual(owner, { userId: IDS.owner });
      // The mark is not the `eyes` with which the bridge says that it took a task.
      assert.deepEqual(reactions(pairing.fake), [[IDS.dm, event.ts, 'white_check_mark', 'bot']]);
      assert.equal(PAIRING_REACTION, 'white_check_mark');
      assert.ok(acknowledged !== undefined, 'the message that paired was never acknowledged');
      assert.equal(pairing.listened(), 1);
      await assertClosed(pairing.fake);
      assert.equal(pairing.fake.connections.length, 1);
      assert.deepEqual(
        pairing.fake.calls('apps.connections.open').map(({ tokenKind }) => tokenKind),
        ['app'],
      );
    },
  );

  it('takes the code with whitespace around it', LIMIT, async (t) => {
    const pairing = await pair(t);

    await pairing.deliver(userMessage(`  ${CODE} \n`));

    assert.deepEqual(await pairing.result, { userId: IDS.owner });
    await assertClosed(pairing.fake);
  });

  it('takes the code from a reply in a thread of the direct message', LIMIT, async (t) => {
    const pairing = await pair(t);
    const reply = threadReply('1700000000.000001', CODE);

    await pairing.deliver(reply);

    assert.deepEqual(await pairing.result, { userId: IDS.owner });
    assert.deepEqual(reactions(pairing.fake), [[IDS.dm, reply.ts, PAIRING_REACTION, 'bot']]);
    await assertClosed(pairing.fake);
  });

  it('makes whoever sends the code the owner, not a user it was told to expect', LIMIT, async (t) => {
    const pairing = await pair(t);

    await pairing.deliver(userMessage(CODE, { user: 'U0000000042' }));

    assert.deepEqual(await pairing.result, { userId: 'U0000000042' });
    await assertClosed(pairing.fake);
  });

  it('makes the first sender the owner when the code comes twice', LIMIT, async (t) => {
    const pairing = await pair(t);
    const first = userMessage(CODE, { user: 'U0000000041' });
    const second = userMessage(CODE, { user: 'U0000000042' });

    // Both are on their way before the pairing has taken either.
    pairing.fake.sendEnvelope('events_api', eventCallback(first));
    pairing.fake.sendEnvelope('events_api', eventCallback(second));

    assert.deepEqual(await pairing.result, { userId: 'U0000000041' });
    assert.deepEqual(reactions(pairing.fake), [[IDS.dm, first.ts, PAIRING_REACTION, 'bot']]);
    await assertClosed(pairing.fake);
  });

  it('still pairs when the reaction cannot be added', LIMIT, async (t) => {
    const pairing = await pair(
      t,
      {},
      { prepare: (fake) => fake.handle('reactions.add', () => answers.error('missing_scope')) },
    );

    await pairing.deliver(userMessage(CODE));

    assert.deepEqual(await pairing.result, { userId: IDS.owner });
    assert.equal(pairing.fake.calls('reactions.add').length, 1);
    await assertClosed(pairing.fake);
  });

  it('marks the message first, closes the connection then, and resolves last', LIMIT, async (t) => {
    let answer: () => void = () => {};
    const pairing = await pair(
      t,
      {},
      {
        prepare: (fake) => {
          answer = fake.hold('reactions.add');
        },
      },
    );

    await pairing.deliver(userMessage(CODE));
    const asked = await pairing.fake.waitForCalls('reactions.add');
    await pairing.fake.barrier();
    await turn();
    // Slack has not answered about the reaction yet.
    const whileMarking = [pairing.state(), pairing.fake.openConnections().length];
    answer();

    assert.ok(asked !== undefined, 'the reaction was never asked for');
    assert.deepEqual(whileMarking, ['pending', 1]);
    assert.deepEqual(await pairing.result, { userId: IDS.owner });
    await assertClosed(pairing.fake);
  });

  it(
    'keeps the owner of a message that paired when the signal fires while it is marked',
    LIMIT,
    async (t) => {
      let answer: () => void = () => {};
      const pairing = await pair(
        t,
        {},
        {
          prepare: (fake) => {
            answer = fake.hold('reactions.add');
          },
        },
      );

      await pairing.deliver(userMessage(CODE));
      await pairing.fake.waitForCalls('reactions.add');
      pairing.abort();
      answer();

      assert.deepEqual(await pairing.result, { userId: IDS.owner });
      await assertClosed(pairing.fake);
    },
  );
});

// ----------------------------------------------------------------------------- listening

describe('pairWithOwner: saying that it listens', () => {
  it('says so once, when Slack has said hello to its connection and not before', LIMIT, async (t) => {
    let heard: () => void = () => {};
    const listens = new Promise<void>((resolve) => {
      heard = resolve;
    });
    const pairing = await pair(t, { listening: heard }, withoutHello);

    // The connection is open, and Slack has not said hello yet.
    await pairing.fake.barrier();
    await turn();
    const beforeHello = pairing.listened();
    pairing.fake.sendHello();
    const said = await settles(listens, 5000);
    await pairing.deliver(userMessage(CODE));

    assert.equal(beforeHello, 0, 'the pairing said that it listens before Slack had said hello');
    assert.equal(said, true, 'the pairing never said that it listens');
    assert.deepEqual(await pairing.result, { userId: IDS.owner });
    assert.equal(pairing.listened(), 1);
    await assertClosed(pairing.fake);
  });

  it('takes the code that is sent at the very moment it says that it listens', LIMIT, async (t) => {
    const event = userMessage(CODE);
    let slack: FakeSlack | undefined;
    let envelopeId: string | undefined;
    const pairing = await pair(
      t,
      {
        // Whoever is told that the pairing listens sends the code at once.
        listening: () => {
          envelopeId = slack?.sendEnvelope('events_api', eventCallback(event));
        },
      },
      {
        prepare: (fake) => {
          slack = fake;
        },
      },
    );

    assert.deepEqual(await pairing.result, { userId: IDS.owner });
    assert.ok(envelopeId !== undefined, 'the code was never sent');
    assert.ok(
      (await pairing.fake.waitForAck(envelopeId)) !== undefined,
      'the message was never acknowledged',
    );
    assert.deepEqual(reactions(pairing.fake), [[IDS.dm, event.ts, PAIRING_REACTION, 'bot']]);
    assert.equal(pairing.listened(), 1);
    await assertClosed(pairing.fake);
  });

  it(
    'does not say so once its signal has fired, also when Slack says hello at that moment',
    LIMIT,
    async (t) => {
      // The hello and the end of the pairing race each other: whichever comes first, a pairing
      // that was given up must not ask anybody for a code.
      for (let round = 0; round < 10; round += 1) {
        const pairing = await pair(t, {}, withoutHello);
        await turn();

        pairing.abort();
        pairing.fake.sendHello();

        await assertFailed(pairing, 'aborted');
        await assertClosed(pairing.fake);
        await pairing.fake.barrier();
        assert.equal(pairing.listened(), 0, `round ${round}`);
      }
    },
  );

  it(
    'ends over what listening throws: it closes the connection and rejects with that very error',
    LIMIT,
    async (t) => {
      const failure = new Error('the caller could not go on');
      const pairing = await pair(t, {
        listening: () => {
          throw failure;
        },
      });

      const error = await pairing.result.then(
        () => undefined,
        (reason: unknown) => reason,
      );

      assert.equal(error, failure);
      assert.equal(pairing.listened(), 1);
      assert.deepEqual(reactions(pairing.fake), []);
      await assertClosed(pairing.fake);
      // The connection is gone: a code that comes now makes nobody the owner.
      assert.throws(
        () => pairing.fake.sendEnvelope('events_api', eventCallback(userMessage(CODE))),
        /no open connection/,
      );
    },
  );
});

// ----------------------------------------------------------------------------- wrong tries

describe('pairWithOwner: wrong tries', () => {
  it(
    'counts a direct message with another text as a wrong try, and gives up at the fifth',
    LIMIT,
    async (t) => {
      assert.equal(PAIRING_WRONG_LIMIT, 5);
      const pairing = await pair(t);
      // Also the code inside a longer text is another text.
      const guesses = ['87654321', `the code is ${CODE}`, `${CODE}!`, `${CODE} ${CODE}`, '1234'];

      const acknowledged: (FakeFrame | undefined)[] = [];
      for (const guess of guesses.slice(0, -1)) acknowledged.push(await pairing.deliver(userMessage(guess)));
      await turn();
      const afterFour = pairing.state();
      acknowledged.push(await pairing.deliver(userMessage(guesses.at(-1))));

      assert.equal(afterFour, 'pending');
      await assertFailed(pairing, 'wrong_tries');
      assert.equal(acknowledged.filter((frame) => frame !== undefined).length, guesses.length);
      assert.deepEqual(reactions(pairing.fake), []);
      await assertClosed(pairing.fake);
      // The connection is gone: the code now comes too late.
      assert.throws(
        () => pairing.fake.sendEnvelope('events_api', eventCallback(userMessage(CODE))),
        /no open connection/,
      );
    },
  );

  it('still pairs on the code after four wrong tries', LIMIT, async (t) => {
    const pairing = await pair(t);

    for (let guess = 1; guess < PAIRING_WRONG_LIMIT; guess += 1) {
      await pairing.deliver(userMessage(`guess ${guess}`));
    }
    const event = userMessage(CODE);
    await pairing.deliver(event);

    assert.deepEqual(await pairing.result, { userId: IDS.owner });
    assert.deepEqual(reactions(pairing.fake), [[IDS.dm, event.ts, PAIRING_REACTION, 'bot']]);
    await assertClosed(pairing.fake);
  });

  it('counts a message that Slack delivers again as the one wrong try it is', LIMIT, async (t) => {
    const pairing = await pair(t);
    const guesses = [1, 2, 3, 4].map((guess) => userMessage(`guess ${guess}`));
    assert.equal(guesses.length, PAIRING_WRONG_LIMIT - 1);

    // Slack sends an event again when its acknowledgement was late or lost: the same message
    // arrives three times over, and the same message in another conversation is another message.
    for (const guess of guesses) {
      for (const attempt of [0, 1, 2]) {
        const extra = { retry_attempt: attempt, retry_reason: attempt === 0 ? '' : 'timeout' };
        const envelopeId = pairing.fake.sendEnvelope('events_api', eventCallback(guess), { extra });
        assert.ok(
          (await pairing.fake.waitForAck(envelopeId)) !== undefined,
          'a delivery was not acknowledged',
        );
      }
    }
    await turn();
    const afterTwelveDeliveries = pairing.state();
    await pairing.deliver({ ...guesses[0], channel: 'D0000000013' });

    assert.equal(afterTwelveDeliveries, 'pending');
    await assertFailed(pairing, 'wrong_tries');
    assert.deepEqual(reactions(pairing.fake), []);
    await assertClosed(pairing.fake);
  });
});

// ----------------------------------------------------------------------------- what never pairs

describe('pairWithOwner: the code where it makes nobody the owner', () => {
  it(
    'does not pair on the code in a channel, from a bot, from another workspace, as an edit or with a subtype',
    LIMIT,
    async (t) => {
      const pairing = await pair(t);
      const otherBot = { botUser: IDS.otherBotUser, botId: IDS.otherBot, appId: IDS.otherApp, text: CODE };
      const events: readonly { what: string; event: Event; envelope?: Event }[] = [
        { what: 'in a channel', event: userMessage(CODE, { channel: IDS.channel, channel_type: 'channel' }) },
        {
          what: 'in a private channel',
          event: userMessage(CODE, { channel: 'G0000000011', channel_type: 'group' }),
        },
        {
          what: 'in a group conversation',
          event: userMessage(CODE, { channel: 'G0000000012', channel_type: 'mpim' }),
        },
        {
          what: 'where the kind of conversation is not said',
          event: userMessage(CODE, { channel_type: undefined }),
        },
        { what: 'from the bot itself', event: botMessage({ text: CODE }) },
        { what: 'from another bot', event: botMessage(otherBot) },
        { what: 'from an integration', event: legacyBotMessage(IDS.otherBot, CODE) },
        { what: 'posted through an app', event: userMessage(CODE, { app_id: IDS.otherApp }) },
        { what: 'from the user of the bot', event: userMessage(CODE, { user: IDS.botUser }) },
        { what: 'from nobody', event: userMessage(CODE, { user: undefined }) },
        { what: 'from another workspace', event: userMessage(CODE), envelope: { team_id: OTHER_TEAM } },
        { what: 'as an edit', event: messageChanged(userMessage('a typo'), CODE) },
        { what: 'as a deletion', event: messageDeleted(userMessage(CODE)) },
        { what: 'with a file', event: fileShare(CODE) },
        { what: 'with another subtype', event: userMessage(CODE, { subtype: 'thread_broadcast' }) },
        // Places that cannot be read never pair either.
        { what: 'from a bot that cannot be read', event: userMessage(CODE, { bot_id: null }) },
        { what: 'with a subtype that cannot be read', event: userMessage(CODE, { subtype: 42 }) },
        {
          what: 'from a workspace that cannot be read',
          event: userMessage(CODE),
          envelope: { team_id: null },
        },
      ];
      assert.ok(events.length > PAIRING_WRONG_LIMIT);

      for (const { what, event, envelope } of events) {
        assert.ok((await pairing.deliver(event, envelope)) !== undefined, `never acknowledged: ${what}`);
      }
      assert.ok(
        (await pairing.click(blockActions({ value: CODE }))) !== undefined,
        'the click was never acknowledged',
      );
      await turn();
      const afterAll = pairing.state();
      const reactionsAfterAll = reactions(pairing.fake);
      // None of them counted as a wrong try either: the pairing is still there for the owner.
      const event = userMessage(CODE);
      await pairing.deliver(event);

      assert.equal(afterAll, 'pending');
      assert.deepEqual(reactionsAfterAll, []);
      assert.deepEqual(await pairing.result, { userId: IDS.owner });
      assert.deepEqual(reactions(pairing.fake), [[IDS.dm, event.ts, PAIRING_REACTION, 'bot']]);
      await assertClosed(pairing.fake);
    },
  );
});

// ----------------------------------------------------------------------------- the signal

describe('pairWithOwner: the signal', () => {
  it('rejects when the signal fires, and closes the connection', LIMIT, async (t) => {
    const pairing = await pair(t);
    await pairing.deliver(userMessage('not the code'));

    pairing.abort();

    await assertFailed(pairing, 'aborted');
    await assertClosed(pairing.fake);
    assert.equal(pairing.fake.connections.length, 1);
    assert.deepEqual(reactions(pairing.fake), []);
  });

  it('rejects at once and asks Slack nothing when the signal has fired before', LIMIT, async (t) => {
    const fired = new AbortController();
    fired.abort();
    const pairing = await pair(t, { signal: fired.signal }, { connects: false });

    await assertFailed(pairing, 'aborted');
    await pairing.fake.barrier();
    assert.equal(pairing.fake.requests.length, 0);
    assert.equal(pairing.fake.connections.length, 0);
    assert.equal(pairing.listened(), 0);
  });

  it(
    'opens no connection when the signal fires while Slack is still asked about the bot token',
    LIMIT,
    async (t) => {
      let answer: () => void = () => {};
      const pairing = await pair(
        t,
        {},
        {
          connects: false,
          prepare: (fake) => {
            answer = fake.hold('auth.test');
          },
        },
      );
      const asked = await pairing.fake.waitForCalls('auth.test');

      pairing.abort();
      await assertFailed(pairing, 'aborted');
      answer();
      await pairing.fake.barrier();

      assert.ok(asked !== undefined, 'the pairing never asked about the bot token');
      assert.equal(pairing.fake.calls('apps.connections.open').length, 0);
      assert.equal(pairing.fake.connections.length, 0);
      assert.equal(pairing.listened(), 0);
    },
  );

  it('keeps trying while Slack cannot be reached, until the signal fires', LIMIT, async (t) => {
    const pairing = await pair(
      t,
      {},
      { connects: false, prepare: (fake) => fake.handle('apps.connections.open', () => answers.reset()) },
    );
    const attempts = await pairing.fake.waitForCalls('apps.connections.open', 2, 15_000);
    const stillWaiting = pairing.state();

    const firedAt = performance.now();
    pairing.abort();
    await assertFailed(pairing, 'aborted');
    const took = performance.now() - firedAt;

    assert.ok(attempts !== undefined, 'the pairing did not try again');
    assert.equal(stillWaiting, 'pending');
    assert.ok(took < 8000, `the pairing took ${Math.round(took)}ms to give up`);
    assert.equal(pairing.fake.connections.length, 0);
    assert.equal(pairing.listened(), 0);
  });
});

// ----------------------------------------------------------------------------- no connection

describe('pairWithOwner: tokens and connection', () => {
  it('rejects when Slack refuses the bot token, and opens no connection', LIMIT, async (t) => {
    const pairing = await pair(
      t,
      {},
      { connects: false, prepare: (fake) => fake.handle('auth.test', () => answers.error('invalid_auth')) },
    );

    await assertFailed(pairing, 'connection');
    assert.equal(pairing.fake.connections.length, 0);
    assert.equal(pairing.fake.calls('apps.connections.open').length, 0);
    assert.equal(pairing.listened(), 0);
  });

  it('rejects when Slack refuses the app-level token, and opens no connection', LIMIT, async (t) => {
    const refused = ['xapp', 'refused'].join('-');
    const pairing = await pair(t, { appToken: refused }, { connects: false });

    await assertFailed(pairing, 'connection');
    assert.equal(String((await failure(pairing.result)).stack).includes(refused), false);
    assert.equal(pairing.fake.connections.length, 0);
    assert.deepEqual(
      pairing.fake.calls('apps.connections.open').map(({ tokenKind }) => tokenKind),
      ['other'],
    );
    assert.equal(pairing.listened(), 0);
  });

  it('rejects and closes the connection when Slack does not say who the bot is', LIMIT, async (t) => {
    const pairing = await pair(
      t,
      {},
      {
        connects: false,
        prepare: (fake) => fake.handle('auth.test', () => ({ json: { ok: true, team_id: IDS.team } })),
      },
    );

    await assertFailed(pairing, 'connection');
    await assertClosed(pairing.fake);
    assert.equal(pairing.listened(), 0);
  });

  it(
    'rejects and closes the connection when the bot token belongs to another workspace',
    LIMIT,
    async (t) => {
      const pairing = await pair(t, { teamId: OTHER_TEAM }, { connects: false });

      await assertFailed(pairing, 'connection');
      await assertClosed(pairing.fake);
      assert.deepEqual(reactions(pairing.fake), []);
      // Its connection was open, and no message there could have paired: it never listened.
      assert.equal(pairing.listened(), 0);
    },
  );

  it('takes the code that arrives before Slack has said who the bot is', LIMIT, async (t) => {
    const pairing = await pair(t, {}, withoutHello);
    const event = userMessage(CODE);

    const envelopeId = pairing.fake.sendEnvelope('events_api', eventCallback(event));
    await pairing.fake.barrier();
    await turn();
    const beforeHello = [pairing.state(), pairing.fake.acks(envelopeId).length];
    pairing.fake.sendHello();

    assert.deepEqual(beforeHello, ['pending', 0]);
    assert.deepEqual(await pairing.result, { userId: IDS.owner });
    assert.ok(
      (await pairing.fake.waitForAck(envelopeId)) !== undefined,
      'the message was never acknowledged',
    );
    assert.deepEqual(reactions(pairing.fake), [[IDS.dm, event.ts, PAIRING_REACTION, 'bot']]);
    await assertClosed(pairing.fake);
  });

  it(
    'does not pair on a code that came before it learned that the token is of another workspace',
    LIMIT,
    async (t) => {
      const pairing = await pair(t, { teamId: OTHER_TEAM }, withoutHello);

      // Sent for the workspace that was expected and for the one the token really belongs to.
      pairing.fake.sendEnvelope('events_api', { ...eventCallback(userMessage(CODE)), team_id: OTHER_TEAM });
      pairing.fake.sendEnvelope('events_api', eventCallback(userMessage(CODE)));
      await pairing.fake.barrier();
      pairing.fake.sendHello();

      await assertFailed(pairing, 'connection');
      assert.deepEqual(reactions(pairing.fake), []);
      await assertClosed(pairing.fake);
    },
  );

  it(
    'rejects when its connection is lost while it waits for the code and Slack refuses the app-level token for the next one: it does not wait on for a message that cannot come',
    LIMIT,
    async (t) => {
      let hears: () => void = () => {};
      const heard = new Promise<void>((resolve) => {
        hears = resolve;
      });
      const pairing = await pair(t, { listening: () => hears() });
      await heard;
      // As after the app-level token was revoked, or the app was disabled.
      pairing.fake.handle('apps.connections.open', () => answers.error('invalid_auth'));

      pairing.fake.terminateConnection();
      // The Socket Mode client asks for a new connection five seconds after it lost one.
      const settled = await settles(pairing.result, 12_000);

      assert.equal(settled, true, 'the pairing went on waiting although its connection had ended for good');
      await assertFailed(pairing, 'connection');
      assert.equal(pairing.listened(), 1);
      assert.deepEqual(reactions(pairing.fake), []);
      await assertClosed(pairing.fake);
      assert.equal(pairing.fake.calls('apps.connections.open').length, 2);
    },
  );
});

// ----------------------------------------------------------------------------- refused before anything is sent

describe('pairWithOwner: refused before anything is sent', () => {
  it('rejects a code that is not PAIRING_CODE_DIGITS decimal digits', LIMIT, async () => {
    assert.equal(CODE.length, PAIRING_CODE_DIGITS);
    const fake = await new FakeSlack().start();
    try {
      const codes: readonly unknown[] = [
        '',
        '1234567',
        '123456789',
        '1234567x',
        ' 12345678',
        12_345_678,
        undefined,
      ];
      let listened = 0;
      for (const code of codes) {
        const options: PairingOptions = {
          botToken: BOT_TOKEN,
          appToken: APP_TOKEN,
          code: code as string,
          teamId: IDS.team,
          signal: new AbortController().signal,
          listening: () => {
            listened += 1;
          },
          slackApiUrl: fake.apiUrl,
        };
        await assert.rejects(pairWithOwner(options), TypeError, String(code));
      }
      await fake.barrier();
      assert.equal(fake.requests.length, 0);
      assert.equal(fake.connections.length, 0);
      assert.equal(listened, 0);
    } finally {
      await fake.stop();
    }
  });

  it(
    'rejects an empty token and an address that would carry the tokens to another host unencrypted',
    LIMIT,
    async () => {
      const fake = await new FakeSlack().start();
      try {
        let listened = 0;
        const base = {
          code: CODE,
          teamId: IDS.team,
          signal: new AbortController().signal,
          listening: (): void => {
            listened += 1;
          },
        };
        const refused: readonly PairingOptions[] = [
          { ...base, botToken: '', appToken: APP_TOKEN, slackApiUrl: fake.apiUrl },
          { ...base, botToken: BOT_TOKEN, appToken: '', slackApiUrl: fake.apiUrl },
          { ...base, botToken: BOT_TOKEN, appToken: APP_TOKEN, slackApiUrl: 'http://slack.example.com/api/' },
          { ...base, botToken: BOT_TOKEN, appToken: APP_TOKEN, slackApiUrl: 'not a url' },
        ];
        for (const options of refused) {
          const error = await pairWithOwner(options).then(
            () => undefined,
            (reason: unknown) => reason,
          );
          assert.ok(error instanceof Error, 'the pairing was started');
          assert.equal(error.message.includes(BOT_TOKEN) || error.message.includes(APP_TOKEN), false);
        }
        await fake.barrier();
        assert.equal(fake.requests.length, 0);
        assert.equal(listened, 0);
      } finally {
        await fake.stop();
      }
    },
  );
});

// ----------------------------------------------------------------------------- the whole conversation

describe('runInit: against Slack', () => {
  const KEY = ['not', 'a', 'real', 'bedrock', 'key'].join('-');

  type Conversation = {
    fake: FakeSlack;
    home: string;
    /** Every line and question that was shown, in order. */
    shown: string[];
    /** The message with the code, as the person sent it. */
    event: Event;
    /** How many connections were open when the code appeared; undefined while it has not. */
    openWhenShown(): number | undefined;
    result: Promise<InitResult>;
  };

  /**
   * `init` on a machine whose person types the answers of a fresh setup, reads the pairing code
   * off the terminal and sends it to the bot at the moment it appears there.
   */
  async function conversation(
    t: TestContext,
    prepare: (fake: FakeSlack) => void = () => {},
  ): Promise<Conversation> {
    const fake = await new FakeSlack().start();
    prepare(fake);
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-init-pairing-')));
    t.after(async () => {
      const closed = await fake.waitForNoConnections();
      await fake.stop();
      rmSync(home, { recursive: true, force: true });
      assert.equal(closed, true, 'a connection was still open after init had ended');
    });
    const manifest: unknown = JSON.parse(
      readFileSync(join(import.meta.dirname, '..', '..', 'manifest', 'slack-app.json'), 'utf8'),
    );
    // Slack names the scopes of a token in a header of its answer.
    fake.handle('auth.test', () => ({
      headers: { 'x-oauth-scopes': 'chat:write,files:write,im:history,reactions:write' },
      json: { ok: true, team_id: IDS.team, user_id: IDS.botUser, bot_id: IDS.bot },
    }));
    // Both tokens, Enter for the name, the key, Enter for the region, the model, Enter for the
    // directory of the project and Enter for its alias.
    const typed = [BOT_TOKEN, APP_TOKEN, '', KEY, '', 'test-model', '', ''];
    const shown: string[] = [];
    const event = userMessage(CODE);
    let openWhenShown: number | undefined;
    const prompter: Prompter = {
      say: (line) => {
        shown.push(line);
        if (!line.includes(CODE)) return;
        openWhenShown = fake.openConnections().length;
        fake.sendEnvelope('events_api', eventCallback(event));
      },
      ask: async (question, options = {}) => {
        shown.push(question);
        const answer = typed.shift();
        if (answer === undefined) throw new Error('the input ended');
        return answer === '' && options.default !== undefined ? options.default : answer;
      },
    };

    const result = runInit({
      home,
      prompter,
      hostname: 'studio.local',
      manifest,
      force: false,
      slack: {
        askBotToken: (token) => askBotToken(token, { slackApiUrl: fake.apiUrl }),
        askAppToken: (token) => askAppToken(token, { slackApiUrl: fake.apiUrl }),
      },
      pairingCode: () => CODE,
      pair: (tokens, expected, signal, listening) =>
        pairWithOwner({ ...tokens, ...expected, signal, listening, slackApiUrl: fake.apiUrl }),
      after: (ms, fn) => {
        const timer = setTimeout(fn, ms);
        return () => clearTimeout(timer);
      },
    });
    return { fake, home, shown, event, openWhenShown: () => openWhenShown, result };
  }

  it(
    'sets a machine up: Slack confirms both tokens, and whoever sends the code becomes the owner',
    LIMIT,
    async (t) => {
      const { fake, home, shown, event, openWhenShown, result } = await conversation(t);

      const dir = join(home, '.config', 'slack-agent-bridge');
      assert.deepEqual(await result, {
        outcome: 'configured',
        files: [join(dir, 'slack.env'), join(dir, 'agent.env'), join(dir, 'config.json')],
      });
      const config = readConfigFile(join(dir, 'config.json'), { home });
      assert.deepEqual(config.slack, { teamId: IDS.team, ownerUserId: IDS.owner, logChannelId: null });
      assert.deepEqual(config.machine, { name: 'studio' });
      assert.deepEqual(loadSecrets(join(dir, 'slack.env')), {
        SLACK_BOT_TOKEN: BOT_TOKEN,
        SLACK_APP_TOKEN: APP_TOKEN,
      });
      assert.deepEqual(loadSecrets(join(dir, 'agent.env')), { AWS_BEARER_TOKEN_BEDROCK: KEY });
      // The code was sent the moment it was shown, and somebody was listening by then.
      assert.equal(openWhenShown(), 1);
      assert.deepEqual(reactions(fake), [[IDS.dm, event.ts, PAIRING_REACTION, 'bot']]);
      // Asked once for each token, then connected once to wait for the owner.
      assert.deepEqual(
        fake.calls('apps.connections.open').map(({ tokenKind }) => tokenKind),
        ['app', 'app'],
      );
      assert.equal(fake.connections.length, 1);
      for (const line of shown) {
        assert.equal(line.includes(IDS.owner) || line.includes(IDS.team), false, line);
        assert.equal(line.includes(BOT_TOKEN) || line.includes(APP_TOKEN) || line.includes(KEY), false, line);
      }
    },
  );

  it('shows the code only once Slack has said hello to the connection of the pairing', LIMIT, async (t) => {
    const { fake, home, shown, openWhenShown, result } = await conversation(t, withoutHello.prepare);

    // The pairing has opened its connection, and Slack has not said hello yet.
    const connected = await fake.waitForConnections(1);
    await fake.barrier();
    await turn();
    const beforeHello = [...shown];
    if (connected) fake.sendHello();
    const outcome = (await result).outcome;

    assert.equal(connected, true, 'the pairing never opened a connection');
    assert.equal(
      beforeHello.some((line) => line.includes(CODE)),
      false,
      'the code was shown before anybody listened',
    );
    assert.deepEqual(beforeHello.slice(-2), [
      'Slack에 연결합니다.',
      '지금부터 5분 동안 페어링 코드를 기다립니다.',
    ]);
    assert.equal(outcome, 'configured');
    assert.equal(openWhenShown(), 1);
    const config = readConfigFile(join(home, '.config', 'slack-agent-bridge', 'config.json'), { home });
    assert.equal(config.slack.ownerUserId, IDS.owner);
  });
});

// ----------------------------------------------------------------------------- adding Slack

describe('runInit on a machine of Discord: against Slack', () => {
  /** A token of Discord as a file holds one. Assembled at run time: no token-shaped literal in this file. */
  const DISCORD_TOKEN = ['a', 'token', 'of', 'a', 'test'].join('.');
  /** What the machine names of Discord. Synthetic: no real id holds eight zeros in a row. */
  const DISCORD = {
    guildId: '100000000000000931',
    channelId: '100000000000000932',
    ownerUserId: '100000000000000933',
    applicationId: '100000000000000934',
  };
  /** The configuration of the machine, as its owner keeps it: with a second project, limits, and lines of their own. */
  const BEFORE = `${JSON.stringify(
    {
      machine: { name: 'studio' },
      discord: DISCORD,
      defaults: { agent: 'claude', project: 'notes' },
      projects: { notes: { path: '~/notes' }, site: { path: '~/site', instructions: false } },
      agents: { claude: { model: 'test-model', region: 'us-east-1' } },
      limits: { maxRunningTurns: 2 },
    },
    null,
    4,
  )}\n`;

  it(
    'adds Slack beside Discord: it asks for the two tokens alone, Slack confirms them, whoever sends the code becomes the owner on Slack, and the machine keeps everything it had',
    LIMIT,
    async (t) => {
      const fake = await new FakeSlack().start();
      const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-init-pairing-')));
      t.after(async () => {
        const closed = await fake.waitForNoConnections();
        await fake.stop();
        rmSync(home, { recursive: true, force: true });
        assert.equal(closed, true, 'a connection was still open after init had ended');
      });
      const dir = join(home, '.config', 'slack-agent-bridge');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, 'config.json'), BEFORE, { mode: 0o600 });
      writeFileSync(join(dir, 'discord.env'), `DISCORD_BOT_TOKEN=${DISCORD_TOKEN}\n`, { mode: 0o600 });
      writeFileSync(join(dir, 'agent.env'), 'AWS_BEARER_TOKEN_BEDROCK=not-a-real-key\n', { mode: 0o600 });
      const manifest: unknown = JSON.parse(
        readFileSync(join(import.meta.dirname, '..', '..', 'manifest', 'slack-app.json'), 'utf8'),
      );
      // Slack names the scopes of a token in a header of its answer.
      fake.handle('auth.test', () => ({
        headers: { 'x-oauth-scopes': 'chat:write,files:write,im:history,reactions:write' },
        json: { ok: true, team_id: IDS.team, user_id: IDS.botUser, bot_id: IDS.bot },
      }));
      // The two tokens, and nothing else: the input ends behind them.
      const typed = [BOT_TOKEN, APP_TOKEN];
      const shown: string[] = [];
      const asked: string[] = [];
      const event = userMessage(CODE);
      let openWhenShown: number | undefined;
      const prompter: Prompter = {
        say: (line) => {
          shown.push(line);
          if (!line.includes(CODE)) return;
          openWhenShown = fake.openConnections().length;
          fake.sendEnvelope('events_api', eventCallback(event));
        },
        ask: async (question) => {
          shown.push(question);
          asked.push(question);
          const answer = typed.shift();
          if (answer === undefined) throw new Error('the input ended');
          return answer;
        },
      };

      const result = await runInit({
        home,
        prompter,
        hostname: 'another.local',
        manifest,
        force: false,
        slack: {
          askBotToken: (token) => askBotToken(token, { slackApiUrl: fake.apiUrl }),
          askAppToken: (token) => askAppToken(token, { slackApiUrl: fake.apiUrl }),
        },
        pairingCode: () => CODE,
        pair: (tokens, expected, signal, listening) =>
          pairWithOwner({ ...tokens, ...expected, signal, listening, slackApiUrl: fake.apiUrl }),
        after: (ms, fn) => {
          const timer = setTimeout(fn, ms);
          return () => clearTimeout(timer);
        },
      });

      assert.deepEqual(result, {
        outcome: 'configured',
        files: [join(dir, 'slack.env'), join(dir, 'config.json')],
      });
      assert.equal(
        shown[0],
        'Discord로 설정된 머신에 Slack을 추가합니다. 머신 이름, 에이전트 설정, 프로젝트는 그대로 둡니다.',
      );
      assert.deepEqual(asked, [
        '봇 토큰 (xoxb-로 시작, 입력은 화면에 보이지 않습니다):',
        '앱 토큰 (xapp-로 시작, 입력은 화면에 보이지 않습니다):',
      ]);
      // The machine is one of both now, as the daemon reads it: what it had, and Slack beside it.
      const was = readConfigFile(join(dir, 'config.json.bak'), { home }, ['discord']);
      const now: Record<string, unknown> = readConfigFile(join(dir, 'config.json'), { home }, CHAT_SERVICES);
      assert.deepEqual(now, {
        ...was,
        slack: { teamId: IDS.team, ownerUserId: IDS.owner, logChannelId: null },
      });
      assert.equal(readFileSync(join(dir, 'config.json.bak'), 'utf8'), BEFORE);
      assert.deepEqual(loadSecrets(join(dir, 'slack.env')), {
        SLACK_BOT_TOKEN: BOT_TOKEN,
        SLACK_APP_TOKEN: APP_TOKEN,
      });
      assert.equal((statSync(join(dir, 'slack.env')).mode & 0o777).toString(8), '600');
      assert.deepEqual(loadSecrets(join(dir, 'discord.env')), { DISCORD_BOT_TOKEN: DISCORD_TOKEN });
      assert.deepEqual(readdirSync(dir).sort(), [
        'agent.env',
        'config.json',
        'config.json.bak',
        'discord.env',
        'slack.env',
      ]);
      // The code was sent the moment it was shown, and somebody was listening by then.
      assert.equal(openWhenShown, 1);
      assert.deepEqual(reactions(fake), [[IDS.dm, event.ts, PAIRING_REACTION, 'bot']]);
      // Asked once for each token, then connected once to wait for the owner.
      assert.deepEqual(
        fake.calls('apps.connections.open').map(({ tokenKind }) => tokenKind),
        ['app', 'app'],
      );
      assert.equal(fake.connections.length, 1);
      for (const line of shown) {
        assert.equal(line.includes(IDS.owner) || line.includes(IDS.team), false, line);
        assert.equal(line.includes(BOT_TOKEN) || line.includes(APP_TOKEN), false, line);
        assert.equal(line.includes(DISCORD_TOKEN) || /\d{17,}/.test(line), false, line);
      }
    },
  );
});
