/**
 * What the connection of a machine says of itself through `chatOf` (`src/chat.ts`), beside
 * whether it is up: why it is not up yet, and that it has ended for good. The connection of
 * Discord is the real adapter over a stand-in for Discord on 127.0.0.1; the connection of Slack,
 * over a stand-in for Slack, says neither. What `chatOf` makes of a configuration is held by
 * `test/unit/chat.test.ts`, and what the daemon does with what a connection says by
 * `test/unit/app-connection.test.ts`.
 */

import assert from 'node:assert/strict';
import { after, afterEach, describe, it } from 'node:test';

import {
  type ChatConnection,
  type ChatHooks,
  type ConnectionEnd,
  type ConnectionWait,
  chatOf,
  readingDiscordLog,
} from '../../src/chat.ts';
import { CHAT_SERVICES, parseConfig } from '../../src/config.ts';
import { ManualClock } from '../fakes/clock.ts';
import { answers, BOT_TOKEN, FakeDiscord, IDS, ROUTES } from '../fakes/fake-discord.ts';
import { APP_TOKEN, FakeSlack, IDS as SLACK, BOT_TOKEN as SLACK_BOT_TOKEN } from '../fakes/fake-slack.ts';
import { blockedConnections, installLoopbackGuard } from '../fakes/loopback-guard.ts';

// The connection is the real client of a chat service. It is pointed at a stand-in on
// 127.0.0.1, and every connection that is not loopback is refused and counted.
installLoopbackGuard();
after(() => {
  assert.deepEqual(blockedConnections, [], 'a client tried to leave the machine');
  // A connection that a stop left open would keep this process from ending. Fail instead of
  // hanging. The timer itself does not keep the process alive.
  setTimeout(() => {
    console.error('the test process could not exit; still active:', process.getActiveResourcesInfo());
    process.exit(1);
  }, 5000).unref();
});

const HOME = '/Users/you';

/** A test here waits for the stand-in on 127.0.0.1, and for the waits of a client between two attempts. */
const LIMIT = { timeout: 60_000 };

/** How long a test waits for a connection to say something. */
const WITHIN_MS = 20_000;

/** How far the time a connection says it waits until may lie from the time the test works out. */
const CLOSE_MS = 2000;

function shared(): Record<string, unknown> {
  return {
    machine: { name: 'connection-machine' },
    defaults: { agent: 'claude', project: 'scratch' },
    projects: { scratch: { path: '~/work/scratch' } },
    agents: { claude: { model: 'connection-model', region: 'us-east-1' } },
  };
}

/** One thing a connection said through a hook. */
type Said =
  | { hook: 'connection'; state: string }
  | { hook: 'wait'; wait: ConnectionWait | undefined }
  | { hook: 'ended'; end: ConnectionEnd };

type Line = { level: string; message: string; fields: Record<string, unknown> | undefined };

type Hooks = Pick<ChatHooks, 'logger' | 'onInbound' | 'onConnection' | 'onWait' | 'onEnded'>;

/** What a connection said through its hooks, in the order it said it, and the lines it wrote into its log. */
class Account {
  readonly said: Said[] = [];
  /** When each of them was said, on the clock of this machine. */
  readonly at: number[] = [];
  readonly log: Line[] = [];
  readonly #waiting = new Set<() => void>();

  #note(said: Said): void {
    this.said.push(said);
    this.at.push(Date.now());
    for (const look of [...this.#waiting]) look();
  }

  /** What `probe` returns once it returns something, or undefined after `WITHIN_MS`. */
  until<T>(probe: () => T | undefined): Promise<T | undefined> {
    const ready = probe();
    if (ready !== undefined) return Promise.resolve(ready);
    return new Promise((resolve) => {
      const look = (): void => {
        const value = probe();
        if (value === undefined) return;
        clearTimeout(timer);
        this.#waiting.delete(look);
        resolve(value);
      };
      const timer = setTimeout(() => {
        this.#waiting.delete(look);
        resolve(probe());
      }, WITHIN_MS);
      this.#waiting.add(look);
    });
  }

  /** Resolves once the connection has said `count` things, or after `WITHIN_MS`. */
  async reach(count: number): Promise<void> {
    await this.until(() => (this.said.length >= count ? true : undefined));
  }

  /** The hooks of a connection that write into this account. */
  hooks(): Hooks {
    const line =
      (level: string) =>
      (message: string, fields?: Record<string, unknown>): void => {
        this.log.push({ level, message, fields });
        for (const look of [...this.#waiting]) look();
      };
    return {
      logger: { info: line('info'), warn: line('warn'), error: line('error') },
      onInbound: async () => {},
      onConnection: (state) => this.#note({ hook: 'connection', state }),
      onWait: (wait) => this.#note({ hook: 'wait', wait }),
      onEnded: (end) => this.#note({ hook: 'ended', end }),
    };
  }
}

const fakes: FakeDiscord[] = [];
const connections: ChatConnection[] = [];

afterEach(async () => {
  for (const connection of connections.splice(0)) await connection.stop().catch(() => {});
  for (const fake of fakes.splice(0)) {
    const closed = await fake.waitForNoConnections();
    await fake.stop();
    assert.equal(closed, true, 'a connection was still open after the stop');
    assert.deepEqual(fake.failures, [], 'the stand-in itself failed');
  }
});

/**
 * The connection of a machine whose Discord is a stand-in, made and not started.
 * @param change What the connection is made with in place of the hooks of the account.
 */
async function discord(
  change: (hooks: Hooks) => Partial<Hooks> = () => ({}),
): Promise<{ fake: FakeDiscord; account: Account; connection: ChatConnection }> {
  const fake = await new FakeDiscord({ identifyWindowMs: 0 }).start();
  fakes.push(fake);
  const config = parseConfig(
    {
      ...shared(),
      discord: {
        guildId: IDS.guild,
        channelId: IDS.channel,
        ownerUserId: IDS.owner,
        applicationId: IDS.application,
      },
    },
    { home: HOME },
    CHAT_SERVICES,
  );
  const account = new Account();
  const hooks = account.hooks();
  const connect = chatOf(config).connector({ DISCORD_BOT_TOKEN: BOT_TOKEN }, 'discord.env');
  const connection = await connect({
    ...hooks,
    ...change(hooks),
    overrides: { discordRestBaseUrl: fake.apiUrl },
  });
  connections.push(connection);
  return { fake, account, connection };
}

/**
 * Have Discord say once, where the gateway address is asked for next, that too few session starts
 * are left and that the limit resets in `resetAfterMs`: the client waits for that, and a second
 * more. The question after it is answered as the stand-in answers it, with every session start
 * there again. So the wait does not depend on how soon after this call the client asks.
 */
function fewSessionStartsOnce(fake: FakeDiscord, resetAfterMs: number): void {
  fake.script(ROUTES.gatewayBot, async (_request, next) => {
    const own = await next();
    const body = own.json as { session_start_limit: Record<string, number> };
    const limit = { ...body.session_start_limit, remaining: 50, reset_after: resetAfterMs };
    return { ...own, json: { ...body, session_start_limit: limit } };
  });
}

/** A close code that forbids a reconnect, the reason it stands for, and the one sentence about it. */
type End = readonly [close: number, reason: string, sentence: string];

/** What the gateway client says of a token Discord refuses, and what the adapter tells a person to do about it. */
const TOKEN_REFUSED: End = [
  4004,
  'token_refused',
  'Discord refused the bot token (close code 4004): give the bridge a valid token of the bot and start it again',
];

const ENDS: readonly End[] = [
  TOKEN_REFUSED,
  [
    4014,
    'intents_not_allowed',
    'Discord does not allow an intent the bot asks for: it is not switched on for the application (close code 4014): switch on Message Content Intent on the Bot page of the application in the Developer Portal and start the bridge again',
  ],
  [
    4010,
    'close_code',
    'Discord closed the gateway connection with a code that forbids a reconnect (close code 4010): update the bridge: Discord no longer takes the way it connects',
  ],
  [
    4013,
    'close_code',
    'Discord closed the gateway connection with a code that forbids a reconnect (close code 4013): update the bridge: Discord no longer takes the way it connects',
  ],
];

describe('the connection of a machine of Discord, when it ends for good', LIMIT, () => {
  it('says so once, after it said that it is no longer connected, with the reason and one sentence that says what happened and what a person does about it', async () => {
    for (const [close, reason, sentence] of ENDS) {
      const { fake, account, connection } = await discord();
      await connection.start();

      fake.closeConnection(close);
      await account.reach(3);
      await fake.barrier();

      assert.deepEqual(
        account.said,
        [
          { hook: 'connection', state: 'connected' },
          { hook: 'connection', state: 'disconnected' },
          { hook: 'ended', end: { reason, sentence } },
        ],
        `close ${close}`,
      );
      assert.doesNotMatch(sentence, /\n|\d{17,}/, 'the sentence is one line and names no id');
      assert.equal(sentence.includes(BOT_TOKEN), false);
      // Nothing is connected again: the one connection is the one that was closed.
      assert.equal(fake.connections.length, 1, `close ${close}`);
    }
  });

  it('says so as well when the end comes while it starts: the start rejects with the same sentence', async () => {
    const [close, reason, sentence] = TOKEN_REFUSED;
    const { fake, account, connection } = await discord();
    fake.nextIdentify({ close });

    await assert.rejects(connection.start(), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, sentence);
      return true;
    });

    // It was never connected, so there is no change of the connection to report.
    assert.deepEqual(account.said, [{ hook: 'ended', end: { reason, sentence } }]);
  });

  it('goes on although the hook for it throws, and writes every line of its log as the adapter said it', async () => {
    const { fake, account, connection } = await discord((hooks) => ({
      onEnded: (end) => {
        hooks.onEnded?.(end);
        throw new RangeError('nobody is listening');
      },
    }));
    await connection.start();

    fake.closeConnection(4004);
    await account.until(() =>
      account.log.some((line) => line.message.endsWith('the callback for the end of the connection failed'))
        ? true
        : undefined,
    );

    assert.deepEqual(
      account.log.filter((line) => line.message.startsWith('discord: ')),
      [
        {
          level: 'error',
          message: 'discord: the connection has ended for good and is not made again',
          fields: {
            reason: 'token_refused',
            closeCode: 4004,
            repair: 'give the bridge a valid token of the bot and start it again',
          },
        },
        {
          level: 'error',
          message: 'discord: the callback for the end of the connection failed',
          fields: { error: 'RangeError' },
        },
      ],
    );
    assert.equal(account.said.filter((said) => said.hook === 'ended').length, 1);
  });
});

describe('the connection of a machine of Discord, while it is not up', LIMIT, () => {
  /** The time a connection first said that it waits until for session starts, once it has said one. */
  const waitsUntil = (account: Account): Promise<number | undefined> =>
    account.until(() => {
      for (const said of account.said) {
        if (said.hook === 'wait' && said.wait?.kind === 'session_starts') return said.wait.until;
      }
      return undefined;
    });

  it('says that it waits for session starts, with the time it waits until, and nothing more while it waits', async () => {
    // How many session starts are left, and how long the client waits with them: its own pace
    // above a hundred, and below that until the limit resets, as Discord says, and a second more.
    const resetAfterMs = 3_600_000;
    const rows: readonly (readonly [left: number, waitMs: number])[] = [
      [899, 30_000],
      [499, 300_000],
      [99, resetAfterMs + 1000],
      [0, resetAfterMs + 1000],
    ];
    for (const [left, waitMs] of rows) {
      const { fake, account, connection } = await discord();
      fake.setSessionStarts({ remaining: left, resetAfterMs });
      const before = Date.now();
      const starting = connection.start();
      starting.catch(() => {});

      const until = await waitsUntil(account);
      const after = Date.now();
      assert.ok(until !== undefined, `${left} left: the connection did not say that it waits`);
      assert.ok(
        until >= before + waitMs - CLOSE_MS && until <= after + waitMs + CLOSE_MS,
        `${left} left: it waits until ${until - before} ms after its start`,
      );
      await fake.barrier();
      assert.deepEqual(
        account.said,
        [{ hook: 'wait', wait: { kind: 'session_starts', until } }],
        `${left} left`,
      );
      assert.equal(fake.identifies.length, 0, `${left} left: no session start is spent`);

      await connection.stop();
      await assert.rejects(starting);
      assert.equal(account.said.length, 1, `${left} left: a stop is not reported`);
    }
  });

  it('says that it waits no longer when the time it named has come, and then that it is connected', async () => {
    const { fake, account, connection } = await discord();
    // The limit resets in a moment: the client waits for that, asks again and identifies.
    fewSessionStartsOnce(fake, 300);

    await connection.start();

    const [first, ...rest] = account.said;
    assert.ok(first?.hook === 'wait' && first.wait?.kind === 'session_starts');
    assert.deepEqual(rest, [
      { hook: 'wait', wait: undefined },
      { hook: 'connection', state: 'connected' },
    ]);
    assert.equal(fake.identifies.length, 1);
  });

  it('says so at that time although nothing is connected yet: a connection that is being made is not one that waits for session starts', async () => {
    const { fake, account, connection } = await discord();
    fewSessionStartsOnce(fake, 300);
    // Discord takes the socket the client opens when its wait is over, and says nothing on it.
    fake.helloOnConnect = false;
    const starting = connection.start();

    const until = await waitsUntil(account);
    assert.ok(until !== undefined, 'the connection did not say that it waits');
    await account.reach(2);
    assert.equal(await fake.waitForConnections(1, WITHIN_MS), true, 'the client opened no socket');

    assert.deepEqual(account.said.slice(1), [{ hook: 'wait', wait: undefined }]);
    const [, saidAt] = account.at;
    assert.ok(
      saidAt !== undefined && saidAt >= until - 50 && saidAt <= until + CLOSE_MS,
      `it said so ${(saidAt ?? 0) - until} ms after the time it had named`,
    );
    assert.equal(fake.identifies.length, 0, 'no session start is spent yet');

    fake.sendHello();
    await starting;
    assert.deepEqual(account.said.slice(2), [{ hook: 'connection', state: 'connected' }]);
  });

  it('says that it waits no longer when the wait is over and the gateway client goes on without a connection', async () => {
    const { fake, account, connection } = await discord();
    fewSessionStartsOnce(fake, 300);
    const starting = connection.start();
    assert.ok((await waitsUntil(account)) !== undefined, 'the connection did not say that it waits');
    // When the wait is over, the question for the gateway address fails once, and is asked again.
    fake.script(ROUTES.gatewayBot, () => answers.serverError(503));

    await starting;

    const [first, ...rest] = account.said;
    assert.ok(first?.hook === 'wait' && first.wait?.kind === 'session_starts');
    assert.deepEqual(rest, [
      { hook: 'wait', wait: undefined },
      { hook: 'connection', state: 'connected' },
    ]);
    assert.equal(fake.calls(ROUTES.gatewayBot).length, 3);
  });

  it('says once that Discord cannot be reached while a question of its start is not answered, however often it asks', async () => {
    const { fake, account, connection } = await discord();
    // Discord fails twice before it says who the bot is: the start asks a third time.
    fake.script(ROUTES.currentUser, () => answers.serverError(503));
    fake.script(ROUTES.currentUser, () => answers.reset());

    await connection.start();

    assert.equal(fake.calls(ROUTES.currentUser).length, 3);
    assert.deepEqual(account.said, [
      { hook: 'wait', wait: { kind: 'unreachable' } },
      { hook: 'connection', state: 'connected' },
    ]);
    assert.equal(
      account.log.filter(
        (line) => line.message === 'discord: Discord could not be asked; the start goes on trying',
      ).length,
      2,
      'the log has a line for each question that failed',
    );
  });

  it('says what it waits for next when one wait follows another: Discord cannot be reached, and then few session starts are left', async () => {
    const { fake, account, connection } = await discord();
    fake.script(ROUTES.currentUser, () => answers.serverError(503));
    fake.setSessionStarts({ remaining: 600, resetAfterMs: 3_600_000 });
    const starting = connection.start();
    starting.catch(() => {});

    const until = await waitsUntil(account);
    await fake.barrier();

    assert.ok(until !== undefined, 'the connection did not say that it waits for session starts');
    assert.deepEqual(account.said, [
      { hook: 'wait', wait: { kind: 'unreachable' } },
      { hook: 'wait', wait: { kind: 'session_starts', until } },
    ]);
    await connection.stop();
    await assert.rejects(starting);
  });

  it('says nothing more once it was stopped while it waits, also when the time it had named has come', async () => {
    const { fake, account, connection } = await discord();
    fewSessionStartsOnce(fake, 300);
    const starting = connection.start();
    starting.catch(() => {});
    const until = await waitsUntil(account);
    assert.ok(until !== undefined, 'the connection did not say that it waits');

    await connection.stop();
    await assert.rejects(starting);
    // The time comes and goes.
    await new Promise((resolve) => setTimeout(resolve, until - Date.now() + 300));

    assert.deepEqual(account.said, [{ hook: 'wait', wait: { kind: 'session_starts', until } }]);
    assert.equal(fake.calls(ROUTES.gatewayBot).length, 1, 'a client that was stopped asks nothing more');
  });

  it('is not stopped by a stop that comes before its start: started afterwards, it says what it waits for', async () => {
    const { fake, account, connection } = await discord();
    fake.setSessionStarts({ remaining: 600, resetAfterMs: 3_600_000 });

    await connection.stop();
    const starting = connection.start();
    starting.catch(() => {});

    const until = await waitsUntil(account);
    assert.ok(until !== undefined, 'the connection did not say that it waits');
    assert.deepEqual(account.said, [{ hook: 'wait', wait: { kind: 'session_starts', until } }]);
    await connection.stop();
    await assert.rejects(starting);
  });

  it('goes on although the hook for it throws, when it says that it waits and when it says that it waits no longer: one fixed line says so each time, the line it read is in the log as it was said, and the connection is made', async () => {
    const { fake, account, connection } = await discord((hooks) => ({
      onWait: (wait) => {
        hooks.onWait?.(wait);
        throw new Error('the health file is not writable');
      },
    }));
    fewSessionStartsOnce(fake, 300);

    const bot = await connection.start();

    assert.equal(bot.botUserId, IDS.bot);
    assert.deepEqual(
      account.said.filter((said) => said.hook === 'wait').map((said) => said.wait?.kind),
      ['session_starts', undefined],
    );
    assert.equal(
      account.log.filter(
        (line) => line.message === 'discord: the callback for a wait of the connection failed',
      ).length,
      2,
      'once for the wait, and once for its end',
    );
    const at = account.log.findIndex((line) => /too few session starts are left/.test(line.message));
    const [waited, failed] = account.log.slice(at, at + 2);
    assert.deepEqual(
      [waited?.level, waited?.message, waited?.fields?.remaining, typeof waited?.fields?.waitMs],
      [
        'warn',
        'discord gateway: too few session starts are left; waiting for the limit to reset',
        50,
        'number',
      ],
    );
    assert.deepEqual(failed, {
      level: 'error',
      message: 'discord: the callback for a wait of the connection failed',
      fields: undefined,
    });
    assert.equal(JSON.stringify(account.log).includes('not writable'), false);
  });

  it('is made and started without those two hooks as well: a caller that listens for neither is told neither', async () => {
    const { fake, account, connection } = await discord(() => ({ onWait: undefined, onEnded: undefined }));
    fewSessionStartsOnce(fake, 300);

    await connection.start();
    fake.closeConnection(4004);
    await account.reach(2);
    await fake.barrier();

    assert.deepEqual(account.said, [
      { hook: 'connection', state: 'connected' },
      { hook: 'connection', state: 'disconnected' },
    ]);
  });
});

describe('the connection of a machine of Slack', LIMIT, () => {
  it('says whether it is up, and nothing else: neither what it waits for nor that it has ended for good', async () => {
    const fake = await new FakeSlack().start();
    try {
      const config = parseConfig(
        { ...shared(), slack: { teamId: SLACK.team, ownerUserId: SLACK.owner } },
        { home: HOME },
        CHAT_SERVICES,
      );
      const account = new Account();
      const connect = chatOf(config).connector({ SLACK_BOT_TOKEN, SLACK_APP_TOKEN: APP_TOKEN }, 'slack.env');
      const connection = await connect({ ...account.hooks(), overrides: { slackApiUrl: fake.apiUrl } });
      try {
        await connection.start();
        fake.terminateConnection();
        await account.reach(2);
      } finally {
        await connection.stop();
      }
      assert.equal(await fake.waitForNoConnections(), true, 'a connection was still open after the stop');
      assert.deepEqual(account.said, [
        { hook: 'connection', state: 'connected' },
        { hook: 'connection', state: 'disconnected' },
      ]);
    } finally {
      await fake.stop();
    }
  });
});

// ----------------------------------------------------------------------------- the lines themselves

describe('what is read out of the log of the Discord adapter', () => {
  const NOT_ASKED = 'discord: Discord could not be asked; the start goes on trying';
  const ENDED = 'discord: the connection has ended for good and is not made again';
  const WAITS_FOR_RESET = 'discord gateway: too few session starts are left; waiting for the limit to reset';
  const WAITS_A_WHILE = 'discord gateway: session starts are running low; waiting before the Identify';
  const CONNECTED = 'discord gateway: connected';

  type Heard = ConnectionWait | undefined;

  /** A reading of a log into which every line goes, with what the listener for a wait heard, on a clock the test moves. */
  function reading(listen: (wait: Heard) => void = () => {}): {
    log: Line[];
    heard: Heard[];
    clock: ManualClock;
    read: ReturnType<typeof readingDiscordLog>;
  } {
    const log: Line[] = [];
    const heard: Heard[] = [];
    const clock = new ManualClock();
    const line =
      (level: string) =>
      (message: string, fields?: Record<string, unknown>): void => {
        log.push({ level, message, fields });
      };
    const read = readingDiscordLog(
      { info: line('info'), warn: line('warn'), error: line('error') },
      (wait) => {
        heard.push(wait);
        listen(wait);
      },
      clock,
    );
    return { log, heard, clock, read };
  }

  it('hands every line on into the log as it was said, with its level and its fields, whether or not it says anything of a wait', () => {
    const { log, read } = reading();
    const fields = { remaining: 50, waitMs: 1300 };
    read.logger.warn(WAITS_FOR_RESET, fields);
    read.logger.info(CONNECTED, { resumed: false });
    read.logger.error(ENDED, { reason: 'token_refused', repair: 'repair it' });
    read.logger.info('discord: a line without fields');
    read.logger.warn('a line of somebody else', { a: 1 });

    assert.deepEqual(log, [
      { level: 'warn', message: WAITS_FOR_RESET, fields },
      { level: 'info', message: CONNECTED, fields: { resumed: false } },
      { level: 'error', message: ENDED, fields: { reason: 'token_refused', repair: 'repair it' } },
      { level: 'info', message: 'discord: a line without fields', fields: undefined },
      { level: 'warn', message: 'a line of somebody else', fields: { a: 1 } },
    ]);
    assert.equal(log[0]?.fields, fields, 'the very fields it was given');
  });

  it('hears a wait for session starts in either line of the gateway client that says so, until the time the line was said and the time it names', () => {
    for (const [level, message] of [
      ['warn', WAITS_FOR_RESET],
      ['info', WAITS_A_WHILE],
    ] as const) {
      for (const waitMs of [0, 1300, 30_000, 3_601_000]) {
        const { heard, clock, read } = reading();
        clock.advance(4321);
        read.logger[level](message, { remaining: 50, waitMs });
        assert.deepEqual(
          heard,
          [{ kind: 'session_starts', until: clock.now() + waitMs }],
          `${message} ${waitMs}`,
        );
      }
    }
  });

  it('says that nothing is waited for any more when the time such a wait named has come, once, although no line says so', () => {
    for (const waitMs of [1300, 30_000, 300_000, 86_401_000, 2 ** 31 + 1000]) {
      const { heard, clock, read } = reading();
      const until = clock.now() + waitMs;
      read.logger.info(WAITS_A_WHILE, { remaining: 600, waitMs });
      clock.advance(waitMs - 1);
      assert.deepEqual(heard, [{ kind: 'session_starts', until }], `${waitMs}: a moment before the time`);
      clock.advance(1);
      assert.deepEqual(heard, [{ kind: 'session_starts', until }, undefined], `${waitMs}: at the time`);
      // The wait is over: the next line of the gateway client finds nothing to end, and no timer is left.
      clock.advance(waitMs);
      read.logger.warn('discord gateway: the socket did not say Hello in time', { opened: true });
      assert.equal(heard.length, 2, String(waitMs));
      assert.equal(clock.pending(), 0, String(waitMs));
    }
  });

  it('counts the time of the wait that was said last: a wait that something else has overtaken says nothing when its time comes', () => {
    // Another wait for session starts: the time of the first one is given up, and that of the second counts.
    const later = reading();
    later.read.logger.info(WAITS_A_WHILE, { waitMs: 30_000 });
    later.clock.advance(10_000);
    later.read.logger.warn(WAITS_FOR_RESET, { waitMs: 3_600_000 });
    later.clock.advance(3_599_999);
    assert.deepEqual(
      later.heard.map((wait) => wait?.kind),
      ['session_starts', 'session_starts'],
    );
    later.clock.advance(1);
    assert.deepEqual(
      later.heard.map((wait) => wait?.kind),
      ['session_starts', 'session_starts', undefined],
    );

    // What takes the place of the wait before its time has come, and what was heard by the time it would have come.
    const overtaken: readonly (readonly [
      string,
      (read: ReturnType<typeof readingDiscordLog>) => void,
      Heard[],
    ])[] = [
      [
        'Discord cannot be reached',
        (read) => read.logger.warn(NOT_ASKED),
        [{ kind: 'session_starts', until: 1_700_000_030_000 }, { kind: 'unreachable' }],
      ],
      [
        'the gateway client has gone on',
        (read) => read.logger.warn('discord gateway: GET /gateway/bot failed', { code: 'unavailable' }),
        [{ kind: 'session_starts', until: 1_700_000_030_000 }, undefined],
      ],
      [
        'the connection is up',
        (read) => read.connected(),
        [{ kind: 'session_starts', until: 1_700_000_030_000 }],
      ],
      [
        'the connection was stopped',
        (read) => read.stopped(),
        [{ kind: 'session_starts', until: 1_700_000_030_000 }],
      ],
    ];
    for (const [what, happen, heard] of overtaken) {
      const reader = reading();
      reader.read.logger.info(WAITS_A_WHILE, { waitMs: 30_000 });
      reader.clock.advance(10_000);
      happen(reader.read);
      assert.equal(reader.clock.pending(), 0, `${what}: the time of the wait is not counted any more`);
      reader.clock.advance(60_000);
      assert.deepEqual(reader.heard, heard, what);
    }
  });

  it('says nothing more of a wait once it is told that the connection was stopped: a line that comes afterwards goes into the log, is heard by nobody, and sets no timer', () => {
    const { log, heard, clock, read } = reading();
    read.logger.warn(NOT_ASKED);
    read.stopped();
    read.logger.info(WAITS_A_WHILE, { waitMs: 30_000 });
    read.logger.info(CONNECTED, { resumed: false });
    clock.advance(60_000);

    assert.deepEqual(heard, [{ kind: 'unreachable' }]);
    assert.deepEqual(
      log.map((line) => line.message),
      [NOT_ASKED, WAITS_A_WHILE, CONNECTED],
    );
    assert.equal(clock.pending(), 0);
  });

  it('takes such a line that names no time it can read for a line that says the client has gone on', () => {
    for (const fields of [
      undefined,
      {},
      { waitMs: '1300' },
      { waitMs: -1 },
      { waitMs: Number.NaN },
      { waitMs: null },
    ]) {
      const { heard, read } = reading();
      read.logger.warn(NOT_ASKED, { failure: 'GET /users/@me: no answer' });
      read.logger.warn(WAITS_FOR_RESET, fields as Record<string, unknown> | undefined);
      assert.deepEqual(heard, [{ kind: 'unreachable' }, undefined], JSON.stringify(fields));
    }
  });

  it('hears that Discord cannot be reached in the line of the adapter about a question of its start, and in no other line of the adapter', () => {
    const { heard, read } = reading();
    read.logger.warn('discord: an event is not acted on', { t: 'MESSAGE_CREATE' });
    read.logger.error('discord: connection callback failed', { error: 'Error' });
    read.logger.warn(`${NOT_ASKED} `);
    read.logger.warn(`x${NOT_ASKED}`);
    assert.deepEqual(heard, []);

    read.logger.warn(NOT_ASKED, { failure: 'GET /users/@me: no answer' });
    assert.deepEqual(heard, [{ kind: 'unreachable' }]);
  });

  it('hears the same thing once, however often it is said, and each thing that is another', () => {
    const { heard, read } = reading();
    read.logger.warn(NOT_ASKED);
    read.logger.warn(NOT_ASKED);
    read.logger.warn(NOT_ASKED);
    read.logger.warn(WAITS_FOR_RESET, { waitMs: 3_600_000 });
    read.logger.warn(NOT_ASKED);
    assert.deepEqual(
      heard.map((wait) => wait?.kind),
      ['unreachable', 'session_starts', 'unreachable'],
    );
  });

  it('hears that nothing is waited for any more in every other line of the gateway client, once, and nothing in such a line when nothing was said before', () => {
    const others: readonly (readonly [level: 'info' | 'warn' | 'error', message: string])[] = [
      ['info', CONNECTED],
      ['warn', 'discord gateway: GET /gateway/bot failed'],
      ['info', 'discord gateway: the connection closed'],
      ['warn', 'discord gateway: the socket did not say Hello in time'],
      ['error', 'discord gateway: ended for good'],
      ['info', 'discord gateway: a line of a later release'],
    ];
    for (const [level, message] of others) {
      const quiet = reading();
      quiet.read.logger[level](message, { code: 1006 });
      assert.deepEqual(quiet.heard, [], message);

      for (const first of [NOT_ASKED, WAITS_A_WHILE]) {
        const { heard, read } = reading();
        read.logger.warn(first, { waitMs: 30_000 });
        read.logger[level](message, { code: 1006 });
        read.logger[level](message, { code: 1006 });
        assert.deepEqual(
          heard.map((wait) => wait?.kind),
          [first === NOT_ASKED ? 'unreachable' : 'session_starts', undefined],
          `${first}, then ${message}`,
        );
      }
    }
    // A line that only looks like one of the gateway client is none.
    const { heard, read } = reading();
    read.logger.warn(NOT_ASKED);
    read.logger.info('discord gateway');
    read.logger.info('the discord gateway: connected');
    read.logger.info('discord: gateway: connected');
    assert.deepEqual(heard, [{ kind: 'unreachable' }]);
  });

  it('says nothing more of a wait once it is told that the connection is up, and hears the same wait again when it is said afterwards', () => {
    const { heard, read } = reading();
    read.logger.warn(NOT_ASKED);
    read.connected();
    // The line of the gateway client that follows a connection finds nothing to end.
    read.logger.info(CONNECTED, { resumed: false });
    assert.deepEqual(heard, [{ kind: 'unreachable' }]);

    read.logger.warn(NOT_ASKED);
    assert.deepEqual(heard, [{ kind: 'unreachable' }, { kind: 'unreachable' }]);
  });

  it('says of an end what happened and, behind it, what the adapter told a person to do in its line about the end; and what happened alone while the adapter has said nothing of that', () => {
    const { heard, read } = reading();
    const happened = 'Discord refused the bot token (close code 4004)';
    assert.equal(read.endSentence(happened), happened);
    for (const fields of [undefined, {}, { repair: '' }, { repair: 7 }, { reason: 'token_refused' }]) {
      read.logger.error(ENDED, fields as Record<string, unknown> | undefined);
      assert.equal(read.endSentence(happened), happened, JSON.stringify(fields));
    }

    read.logger.error(ENDED, {
      reason: 'token_refused',
      closeCode: 4004,
      repair: 'give the bridge a valid token',
    });
    assert.equal(read.endSentence(happened), `${happened}: give the bridge a valid token`);
    // Only the line about the end names it: the same field of another line is nothing.
    read.logger.error('discord: another line', { repair: 'do something else' });
    assert.equal(read.endSentence(happened), `${happened}: give the bridge a valid token`);
    assert.deepEqual(heard, [], 'the line about the end says nothing of a wait');
  });

  it('says in one fixed line of the log, behind the line it read, that the listener for a wait threw, and goes on reading', () => {
    const { log, heard, read } = reading(() => {
      throw new Error('the health file is not writable');
    });
    assert.doesNotThrow(() => read.logger.warn(NOT_ASKED, { failure: 'no answer' }));
    assert.doesNotThrow(() => read.logger.info(WAITS_A_WHILE, { waitMs: 30_000 }));

    assert.deepEqual(
      log.map((line) => [line.level, line.message, line.fields]),
      [
        ['warn', NOT_ASKED, { failure: 'no answer' }],
        ['error', 'discord: the callback for a wait of the connection failed', undefined],
        ['info', WAITS_A_WHILE, { waitMs: 30_000 }],
        ['error', 'discord: the callback for a wait of the connection failed', undefined],
      ],
    );
    assert.equal(heard.length, 2);
  });

  it('reads on although the log takes no line about a listener that threw', () => {
    const taken: string[] = [];
    const read = readingDiscordLog(
      {
        info: (message) => taken.push(message),
        warn: (message) => taken.push(message),
        error: (message) => {
          if (message.includes('callback')) throw new Error('the log is full');
          taken.push(message);
        },
      },
      () => {
        throw new Error('the health file is not writable');
      },
      new ManualClock(),
    );
    assert.doesNotThrow(() => read.logger.warn(NOT_ASKED));
    assert.deepEqual(taken, [NOT_ASKED]);
  });

  it('reads a line although the log fails to take it: the failure reaches whoever wrote the line, and the wait is heard', () => {
    const heard: Heard[] = [];
    const full = (): void => {
      throw new RangeError('the log is full');
    };
    const read = readingDiscordLog(
      { info: full, warn: full, error: full },
      (wait) => heard.push(wait),
      new ManualClock(),
    );

    assert.throws(() => read.logger.warn(NOT_ASKED), RangeError);
    assert.throws(() => read.logger.error(ENDED, { repair: 'repair it' }), RangeError);

    assert.deepEqual(heard, [{ kind: 'unreachable' }]);
    assert.equal(read.endSentence('it ended'), 'it ended: repair it');
  });
});
