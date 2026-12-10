/**
 * What the connection of a machine says of itself through `chatOf` (`src/chat.ts`), beside
 * whether it is up: why it is not up, that it has ended for good, and that it refuses to start.
 * The connection of Discord is the real adapter over a stand-in for Discord on 127.0.0.1; the
 * connection of Slack, over a stand-in for Slack, says none of the three. What `chatOf` makes
 * of a configuration is held by `test/unit/chat.test.ts`, and what the daemon does with what a
 * connection says by `test/unit/app-connection.test.ts`.
 *
 * The connection of Discord says all of it through the status of its adapter, and nothing of
 * it is read out of a log. One test holds that as text: no module outside the adapters holds a
 * sentence the Discord adapter or one of its clients writes into the log.
 */

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { after, afterEach, describe, it } from 'node:test';

import {
  type ChatConnection,
  type ChatHooks,
  type ConnectionEnd,
  type ConnectionWait,
  chatOf,
  type StartRefusal,
} from '../../src/chat.ts';
import { CHAT_SERVICES, parseConfig } from '../../src/config.ts';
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
  | { hook: 'ended'; end: ConnectionEnd }
  | { hook: 'refused'; refusal: StartRefusal };

type Line = { level: string; message: string; fields: Record<string, unknown> | undefined };

/**
 * The lines of a log that name the class of an error, each by its level and what it names. In
 * which sentence the adapter says that its listener failed is the adapter's to choose.
 */
function failuresIn(log: readonly Line[]): Pick<Line, 'level' | 'fields'>[] {
  return log
    .filter((line) => line.fields?.error !== undefined)
    .map(({ level, fields }) => ({ level, fields }));
}

type Hooks = Pick<ChatHooks, 'logger' | 'onInbound' | 'onConnection' | 'onWait' | 'onEnded' | 'onRefused'>;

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
      onRefused: (refusal) => this.#note({ hook: 'refused', refusal }),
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
 * @param section What the configuration names in place of the server, the machine channel, the
 *   owner or the application of the stand-in.
 */
async function discord(
  change: (hooks: Hooks) => Partial<Hooks> = () => ({}),
  section: Record<string, string> = {},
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
        ...section,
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

  it('goes on although the hook for it throws: the log says so by the class of the error, in one line of the adapter', async () => {
    const { fake, account, connection } = await discord((hooks) => ({
      onEnded: (end) => {
        hooks.onEnded?.(end);
        throw new RangeError('nobody is listening');
      },
    }));
    await connection.start();

    fake.closeConnection(4004);
    await account.until(() => (failuresIn(account.log).length > 0 ? true : undefined));

    assert.deepEqual(failuresIn(account.log), [{ level: 'error', fields: { error: 'RangeError' } }]);
    assert.equal(JSON.stringify(account.log).includes('nobody is listening'), false);
    assert.equal(account.said.filter((said) => said.hook === 'ended').length, 1);
  });

  it('says that it has ended although the hook that hears before it that the connection is gone throws', async () => {
    const [close, reason, sentence] = TOKEN_REFUSED;
    const { fake, account, connection } = await discord((hooks) => ({
      onConnection: (state) => {
        hooks.onConnection(state);
        if (state === 'disconnected') throw new Error('the health file is not writable');
      },
    }));
    await connection.start();

    fake.closeConnection(close);
    await account.reach(3);
    await fake.barrier();

    assert.deepEqual(account.said, [
      { hook: 'connection', state: 'connected' },
      { hook: 'connection', state: 'disconnected' },
      { hook: 'ended', end: { reason, sentence } },
    ]);
    assert.equal(JSON.stringify(account.log).includes('not writable'), false);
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

  it('says that it waits no longer when the wait is over, and that Discord cannot be reached when the gateway client then goes on without a connection', async () => {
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
      { hook: 'wait', wait: { kind: 'unreachable' } },
      { hook: 'connection', state: 'connected' },
    ]);
    assert.equal(fake.calls(ROUTES.gatewayBot).length, 3);
  });

  it('says once that Discord cannot be reached while a question of its start is not answered, however often it asks, and no longer once Discord answers', async () => {
    const { fake, account, connection } = await discord();
    // Discord fails twice before it says who the bot is: the start asks a third time.
    fake.script(ROUTES.currentUser, () => answers.serverError(503));
    fake.script(ROUTES.currentUser, () => answers.reset());

    await connection.start();

    assert.equal(fake.calls(ROUTES.currentUser).length, 3);
    assert.deepEqual(account.said, [
      { hook: 'wait', wait: { kind: 'unreachable' } },
      { hook: 'wait', wait: undefined },
      { hook: 'connection', state: 'connected' },
    ]);
  });

  it('says what it waits for next when one wait follows another: Discord cannot be reached, is reached, and then few session starts are left', async () => {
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
      { hook: 'wait', wait: undefined },
      { hook: 'wait', wait: { kind: 'session_starts', until } },
    ]);
    await connection.stop();
    await assert.rejects(starting);
  });

  it('says that Discord cannot be reached after its start as well, once the attempt to have a lost connection again has come to nothing, and nothing of it once it is connected again', async () => {
    const { fake, account, connection } = await discord();
    await connection.start();

    // Discord ends the session, and the question for the address of a new one fails once.
    fake.script(ROUTES.gatewayBot, () => answers.serverError(503));
    fake.closeConnection(4009);
    await account.reach(4);
    await fake.barrier();

    assert.deepEqual(account.said, [
      { hook: 'connection', state: 'connected' },
      { hook: 'connection', state: 'disconnected' },
      { hook: 'wait', wait: { kind: 'unreachable' } },
      { hook: 'connection', state: 'connected' },
    ]);
    assert.equal(fake.calls(ROUTES.gatewayBot).length, 3);

    // A connection that is up waits for nothing: when it drops again it is one that is being
    // made again, and nothing is said of what kept the one before it.
    fake.cutConnection();
    await account.reach(5);
    await fake.barrier();
    assert.deepEqual(account.said.slice(4), [{ hook: 'connection', state: 'disconnected' }]);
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

  it('goes on although the hook for it throws, when it says that it waits and when it says that it waits no longer: the log says so each time by the class of the error, and the connection is made', async () => {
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
      account.said.map((said) => (said.hook === 'wait' ? said.wait?.kind : said.hook)),
      ['session_starts', undefined, 'connection'],
    );
    assert.deepEqual(
      failuresIn(account.log),
      [
        { level: 'error', fields: { error: 'Error' } },
        { level: 'error', fields: { error: 'Error' } },
      ],
      'once for the wait, and once for its end',
    );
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

/** What the connection says when its bot belongs to another application than the configuration names. */
const OTHER_APPLICATION = 'the Discord bot token belongs to another application than the configuration names';

/** The one sentence each refusal of the adapter of Discord carries: what is wrong, and what a person does about it. */
const REFUSED = {
  token_refused:
    'Discord refused the bot token: give the bridge a valid one; Reset Token on the Bot page of the application in the Developer Portal makes a new one',
  message_content_off:
    'the application may not read what a message holds: its Message Content Intent is switched off, so every message would arrive empty; switch it on on the Bot page of the application in the Developer Portal',
  no_machine_channel:
    "the machine's channel is not a text channel of the configured server that the bot can see: check the channel id and the server id the bridge was given, and that the bot may view the channel",
  other_application: `${OTHER_APPLICATION}: give the bridge the token of the application the configuration names, or name the application of the token in the configuration`,
} as const;

describe('the connection of a machine of Discord, when it refuses to start', LIMIT, () => {
  /** What makes a start refuse, the word for it, and what the start rejects with behind its sentence. */
  type Row = readonly [
    what: string,
    arrange: (fake: FakeDiscord) => void,
    section: Record<string, string>,
    reason: keyof typeof REFUSED,
    message: string,
  ];

  /** What Discord answers the question for a channel with that it does not show the bot. */
  const NOT_SHOWN = 'a channel that is kept from this bot';

  const ROWS: readonly Row[] = [
    [
      'Discord takes another token than the machine holds',
      (fake) => {
        fake.botToken = 'the token Discord made when it reset the one of this machine';
      },
      {},
      'token_refused',
      REFUSED.token_refused,
    ],
    [
      'the switch for the content of messages is off',
      (fake) => {
        fake.world.privilegedIntents = 0;
      },
      {},
      'message_content_off',
      REFUSED.message_content_off,
    ],
    [
      'Discord does not show the bot the machine channel',
      (fake) => fake.script(ROUTES.channel, () => answers.error(403, 50001, NOT_SHOWN)),
      {},
      'no_machine_channel',
      `${REFUSED.no_machine_channel} (GET /channels/:channel: refused with status 403 and code 50001: ${NOT_SHOWN})`,
    ],
    [
      'the configuration names another application than the token belongs to',
      () => {},
      { applicationId: IDS.otherApplication },
      'other_application',
      OTHER_APPLICATION,
    ],
  ];

  it('says why, once, before the start rejects: the word for what is wrong and one sentence that says it and what a person does about it, in which nothing of what Discord wrote stands', async () => {
    for (const [what, arrange, section, reason, message] of ROWS) {
      const { fake, account, connection } = await discord(undefined, section);
      arrange(fake);
      const heard: Said[][] = [];

      await assert.rejects(
        connection.start().catch((error: unknown) => {
          // What the connection had said by the time the start rejected.
          heard.push([...account.said]);
          throw error;
        }),
        (error: unknown) => {
          assert.ok(error instanceof Error, what);
          assert.deepEqual([error.name, error.message], ['Error', message], what);
          return true;
        },
        what,
      );
      await fake.barrier();

      const refused: Said = { hook: 'refused', refusal: { reason, sentence: REFUSED[reason] } };
      assert.deepEqual(heard, [[refused]], what);
      assert.deepEqual(account.said, [refused], what);
      assert.equal(REFUSED[reason].includes(NOT_SHOWN), false, what);
      assert.match(REFUSED[reason], /^[^\n]+: [^\n]+$/, `${what}: what is wrong, and what to do`);
      assert.doesNotMatch(REFUSED[reason], /\d{17,}/, `${what}: the sentence names no id`);
      assert.equal(REFUSED[reason].includes(BOT_TOKEN), false, what);
      assert.equal(fake.identifies.length, 0, `${what}: a session start was spent`);
    }
  });

  it('says so after it said that Discord cannot be reached, and that it is reached, as it says it at once', async () => {
    const { fake, account, connection } = await discord();
    fake.script(ROUTES.currentUser, () => answers.serverError(503));
    fake.script(ROUTES.currentUser, () => answers.error(401, 0, '401: Unauthorized'));

    await assert.rejects(connection.start());

    assert.deepEqual(account.said, [
      { hook: 'wait', wait: { kind: 'unreachable' } },
      { hook: 'wait', wait: undefined },
      { hook: 'refused', refusal: { reason: 'token_refused', sentence: REFUSED.token_refused } },
    ]);
  });

  it('says nothing of a refusal when its start ends otherwise: when it is stopped while it starts, and when its connection ends for good', async () => {
    const stopped = await discord();
    const answer = stopped.fake.hold(ROUTES.currentUser);
    const starting = stopped.connection.start();
    starting.catch(() => {});
    await stopped.fake.waitForCalls(ROUTES.currentUser);
    const stopping = stopped.connection.stop();
    answer();
    await stopping;
    await assert.rejects(starting, /^Error: the Discord adapter was stopped$/);
    assert.deepEqual(stopped.account.said, []);

    const [close, reason, sentence] = TOKEN_REFUSED;
    const ended = await discord();
    ended.fake.nextIdentify({ close });
    await assert.rejects(ended.connection.start());
    assert.deepEqual(ended.account.said, [{ hook: 'ended', end: { reason, sentence } }]);
  });

  it('rejects the start with its sentence although the hook for it throws, and without that hook', async () => {
    const throwing = await discord((hooks) => ({
      onRefused: (refusal) => {
        hooks.onRefused?.(refusal);
        throw new Error('the health file is not writable');
      },
    }));
    throwing.fake.world.privilegedIntents = 0;
    await assert.rejects(throwing.connection.start(), {
      name: 'Error',
      message: REFUSED.message_content_off,
    });
    assert.equal(throwing.account.said.length, 1);
    // One fixed line says that the hook failed, and nothing of what it threw.
    assert.deepEqual(
      throwing.account.log.filter((line) => line.message.includes('callback')),
      [{ level: 'error', message: 'discord: the callback for a refused start failed', fields: undefined }],
    );
    assert.equal(JSON.stringify(throwing.account.log).includes('not writable'), false);

    const without = await discord(() => ({ onRefused: undefined }));
    without.fake.world.privilegedIntents = 0;
    await assert.rejects(without.connection.start(), { name: 'Error', message: REFUSED.message_content_off });
    assert.deepEqual(without.account.said, []);
  });
});

/** Where the modules of the bridge are. */
const SRC = join(import.meta.dirname, '..', '..', 'src');

/** Every `.ts` file below a directory of `src/`, as a path from `src/`. */
function modulesBelow(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(join(SRC, directory), { withFileTypes: true })) {
    const path = posix.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...modulesBelow(path));
    else if (entry.name.endsWith('.ts')) files.push(path);
  }
  return files.sort();
}

describe('what the Discord adapter and its clients write into the log', () => {
  it('is read by no module outside the adapters: none holds a sentence of theirs, nor how the lines of the gateway client begin', () => {
    const text = (file: string): string => readFileSync(join(SRC, file), 'utf8');
    /** A sentence of the log as the adapter and its clients write one out: it says who speaks. */
    const sentence = /'(discord(?: gateway)?: [^'\n]+)'/g;
    const said = new Set(
      modulesBelow('adapters')
        .filter((file) => posix.basename(file).startsWith('discord'))
        .flatMap((file) => [...text(file).matchAll(sentence)].map(([, line = '']) => line)),
    );
    // The adapter, its gateway client and its REST client say what they do in dozens of sentences.
    assert.ok(said.size >= 30, `${said.size} sentences were found`);

    const others = modulesBelow('.').filter((file) => !file.startsWith('adapters/'));
    assert.ok(others.includes('chat.ts') && others.includes('app.ts'), others.join(' '));
    for (const file of others) {
      const code = text(file);
      assert.deepEqual(
        [...said].filter((line) => code.includes(line)),
        [],
        `${file} holds a sentence of the log of the Discord adapter`,
      );
      assert.equal(
        code.includes('discord gateway: '),
        false,
        `${file} names the lines of the gateway client`,
      );
    }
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
