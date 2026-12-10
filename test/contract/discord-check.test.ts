import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { after, describe, it } from 'node:test';

import type {
  ApplicationAnswer,
  BotAnswer,
  ChannelAnswer,
  DiscordCheckOptions,
  DiscordRefusal,
} from '../../src/adapters/discord-check.ts';
import {
  askApplication,
  askBot,
  askChannel,
  askGuilds,
  askSessionStarts,
} from '../../src/adapters/discord-check.ts';
import { chatOf, type DiscordRefusalReason } from '../../src/chat.ts';
import { CHAT_SERVICES, readConfigFile } from '../../src/config.ts';
import { type CheckResult, runDoctor } from '../../src/doctor.ts';
import type { FakeDiscordOptions, FakeRequest, FakeResponse } from '../fakes/fake-discord.ts';
import {
  APPLICATION_FLAG,
  answers,
  BOT_TOKEN,
  BOT_TOKEN_PARTS,
  FakeDiscord,
  FIRST_MADE_ID,
  IDS,
  INTENT,
  ROUTES,
} from '../fakes/fake-discord.ts';
import { blockedConnections, installLoopbackGuard } from '../fakes/loopback-guard.ts';

// The questions to Discord that need no connection, with the real REST client, against the
// stand-in Discord on 127.0.0.1. Nothing here may reach the real service: every connection that is
// not loopback is refused and counted, and the count is asserted to be zero when the file is done.
// Nothing here has met Discord either: what passes says that the questions and the stand-in read
// the documentation alike.
installLoopbackGuard();
after(() => {
  assert.deepEqual(blockedConnections, [], 'a question tried to leave the machine');
  // A client that left something behind would keep this process alive. Fail instead of hanging.
  // The timer itself does not keep the process alive.
  setTimeout(() => {
    console.error('the test process could not exit; still active:', process.getActiveResourcesInfo());
    process.exit(1);
  }, 5000).unref();
});

/** Hard limit of one test. Nothing here waits for more than a fraction of a second on purpose. */
const LIMIT = { timeout: 30_000 };

/** The moment the clock of the stand-in stands at: a whole second, as an HTTP date can say it. */
const DISCORD_NOW = 1_800_000_000_000;
/** The moment the clock of this machine stands at for a question: seven seconds ahead of Discord's. */
const MACHINE_NOW = DISCORD_NOW + 7000;

/** An id nothing in the stand-in has. */
const NOWHERE = String(FIRST_MADE_ID + 900_000n);

/** The five questions, each asked of the machine channel of the stand-in where it names a channel. */
const QUESTIONS: readonly {
  name: string;
  route: string;
  ask(token: string, options: DiscordCheckOptions): Promise<{ ok: boolean }>;
}[] = [
  { name: 'askBot', route: ROUTES.currentUser, ask: askBot },
  { name: 'askApplication', route: ROUTES.currentApplication, ask: askApplication },
  {
    name: 'askChannel',
    route: ROUTES.channel,
    ask: (token, options) => askChannel(token, IDS.channel, options),
  },
  { name: 'askSessionStarts', route: ROUTES.gatewayBot, ask: askSessionStarts },
  { name: 'askGuilds', route: ROUTES.currentUserGuilds, ask: askGuilds },
];

/** Fails when a text holds the bot token or one of its parts. */
function assertNoToken(text: string, where: string): void {
  assert.equal(text.includes(BOT_TOKEN), false, `the token is in ${where}`);
  for (const part of BOT_TOKEN_PARTS) {
    assert.equal(text.includes(part), false, `a part of the token is in ${where}`);
  }
}

type Harness = {
  fake: FakeDiscord;
  /** Where the questions go, and the clock of this machine. */
  options: DiscordCheckOptions;
  /** Every answer a question of the test came to. */
  answered: unknown[];
  /** How many session starts the stand-in has left, as the test set it: no question spends one. */
  startsLeft: number;
};

/**
 * A stand-in and what points the questions at it. Teardown stops the stand-in and holds what is
 * true of every question, whatever the test made the stand-in answer: nothing was asked but with
 * a GET without a body, no socket was opened and no session start spent, and the token is in no
 * answer and in nothing the stand-in received outside the Authorization header.
 */
async function setup(t: TestContext, fakeOptions: FakeDiscordOptions = {}): Promise<Harness> {
  const fake = await new FakeDiscord({ now: () => DISCORD_NOW, ...fakeOptions }).start();
  const harness: Harness = {
    fake,
    options: { restBaseUrl: fake.apiUrl, now: () => MACHINE_NOW },
    answered: [],
    startsLeft: fake.sessionStartLimit.remaining,
  };
  t.after(async () => {
    const transcript = fake.transcript();
    await fake.stop();
    assert.deepEqual(fake.failures, [], 'the stand-in itself failed');
    assert.deepEqual(
      fake.requests.filter((request) => request.method !== 'GET' || request.bytes !== 0),
      [],
      'a question sent something else than a GET without a body',
    );
    assert.deepEqual(fake.connections, [], 'a question opened a socket of the gateway');
    assert.deepEqual(fake.refusedUpgrades, [], 'a question tried to open a socket of the gateway');
    assert.deepEqual(fake.identifies, [], 'a question identified');
    assert.equal(fake.sessionStartLimit.remaining, harness.startsLeft, 'a question spent a session start');
    assertNoToken(JSON.stringify(harness.answered), 'an answer');
    assertNoToken(transcript, 'what the stand-in received outside the Authorization header');
  });
  return harness;
}

/** Ask, and keep the answer for the teardown. */
async function noted<Answer>(harness: Harness, asking: Promise<Answer>): Promise<Answer> {
  const answer = await asking;
  harness.answered.push(answer);
  return answer;
}

/** The one request of a route the stand-in received. */
function only(fake: FakeDiscord, route: string): FakeRequest {
  const calls = fake.calls(route);
  assert.equal(calls.length, 1, `${calls.length} requests of ${route}`);
  return calls[0] as FakeRequest;
}

// ----------------------------------------------------------------------------- each question

describe('the questions to Discord: each is one request, and says what Discord said', () => {
  for (const { name, route, ask } of QUESTIONS) {
    it(
      `${name} sends one ${route} with the token of the bot, and a User-Agent Discord takes`,
      LIMIT,
      async (t) => {
        const harness = await setup(t);
        const { fake, options } = harness;

        const answer = await noted(harness, ask(BOT_TOKEN, options));

        assert.equal(answer.ok, true);
        assert.equal(fake.requests.length, 1);
        const request = only(fake, route);
        assert.deepEqual(
          [request.method, request.authScheme, request.tokenKind, request.bytes, request.responded],
          ['GET', 'Bot', 'bot', 0, 200],
        );
        assert.deepEqual(request.query, {});
      },
    );
  }

  it(
    'askBot names the user of the bot, and how far the clock of this machine is from the one of Discord',
    LIMIT,
    async (t) => {
      const harness = await setup(t);

      const answer = await noted(harness, askBot(BOT_TOKEN, harness.options));

      assert.deepEqual(answer, { ok: true, botUserId: IDS.bot, clockSkewMs: 7000 });
      assert.notEqual(IDS.bot, IDS.application, 'the stand-in tells the bot from its application');
    },
  );

  it('askApplication says what the owner switched in the Developer Portal', LIMIT, async (t) => {
    const harness = await setup(t);
    const { fake, options } = harness;
    const asked = (): Promise<ApplicationAnswer> => noted(harness, askApplication(BOT_TOKEN, options));
    const AS_MADE = {
      ok: true,
      applicationId: IDS.application,
      messageContent: true,
      interactionsEndpoint: false,
      publicBot: false,
      requiresCodeGrant: false,
      ownedByTeam: false,
      ownerUserId: IDS.owner,
      clockSkewMs: 7000,
    };

    assert.deepEqual(await asked(), AS_MADE);

    fake.world.privilegedIntents = 0;
    assert.deepEqual(await asked(), { ...AS_MADE, messageContent: false });
    // The other two privileged intents are not the switch for the content of messages.
    fake.world.privilegedIntents = INTENT.GUILD_MEMBERS | INTENT.GUILD_PRESENCES;
    assert.equal(
      fake.world.applicationFlags(),
      APPLICATION_FLAG.GATEWAY_PRESENCE_LIMITED | APPLICATION_FLAG.GATEWAY_GUILD_MEMBERS_LIMITED,
    );
    assert.deepEqual(await asked(), { ...AS_MADE, messageContent: false });
    fake.world.privilegedIntents = INTENT.MESSAGE_CONTENT;
    assert.deepEqual(await asked(), AS_MADE);

    for (const shown of ['null', 'missing'] as const) {
      fake.world.applicationFlagsShown = shown;
      assert.deepEqual(await asked(), { ...AS_MADE, messageContent: false }, shown);
    }
    fake.world.applicationFlagsShown = 'set';

    fake.world.interactionsEndpointUrl = 'https://example.com/interactions';
    assert.deepEqual(await asked(), { ...AS_MADE, interactionsEndpoint: true });
    fake.world.interactionsEndpointUrl = null;

    fake.world.botPublic = true;
    assert.deepEqual(await asked(), { ...AS_MADE, publicBot: true });
    fake.world.botPublic = false;

    fake.world.botRequiresCodeGrant = true;
    assert.deepEqual(await asked(), { ...AS_MADE, requiresCodeGrant: true });
  });

  it(
    'askApplication names who owns the application: a person, the owner of a team, or nobody',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, options } = harness;
      const owned = async (): Promise<unknown> => {
        const answer = await noted(harness, askApplication(BOT_TOKEN, options));
        assert.ok(answer.ok);
        return [answer.ownedByTeam, answer.ownerUserId];
      };
      const team = String(FIRST_MADE_ID + 700n);

      assert.deepEqual(await owned(), [false, IDS.owner]);
      fake.world.applicationOwner = { user: IDS.stranger };
      assert.deepEqual(await owned(), [false, IDS.stranger]);
      fake.world.applicationOwner = { team, owner: IDS.stranger, members: [IDS.owner] };
      assert.deepEqual(await owned(), [true, IDS.stranger]);
      fake.world.applicationOwner = 'unnamed';
      assert.deepEqual(await owned(), [false, undefined]);
    },
  );

  it(
    'askChannel says what a channel is: a text channel of the server, or something else',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, options } = harness;
      const thread = fake.owner.startThread(fake.owner.post(IDS.channel, 'a task'), 'a thread');
      const asked = (channelId: string): Promise<ChannelAnswer> =>
        noted(harness, askChannel(BOT_TOKEN, channelId, options));

      assert.deepEqual(await asked(IDS.channel), {
        ok: true,
        channelId: IDS.channel,
        text: true,
        guildId: IDS.guild,
        clockSkewMs: 7000,
      });
      assert.deepEqual(await asked(IDS.otherChannel), {
        ok: true,
        channelId: IDS.otherChannel,
        text: true,
        guildId: IDS.guild,
        clockSkewMs: 7000,
      });
      assert.deepEqual(await asked(IDS.forum), {
        ok: true,
        channelId: IDS.forum,
        text: false,
        guildId: IDS.guild,
        clockSkewMs: 7000,
      });
      assert.deepEqual(await asked(thread.id), {
        ok: true,
        channelId: thread.id,
        text: false,
        guildId: IDS.guild,
        clockSkewMs: 7000,
      });
      // The channel of the direct messages with the owner belongs to no server.
      assert.deepEqual(await asked(IDS.dm), { ok: true, channelId: IDS.dm, text: false, clockSkewMs: 7000 });
      assert.deepEqual(
        fake.calls(ROUTES.channel).map((request) => request.params.channel),
        [IDS.channel, IDS.otherChannel, IDS.forum, thread.id, IDS.dm],
      );
    },
  );

  it('askChannel tells a channel that is not there from one the bot may not see', LIMIT, async (t) => {
    const harness = await setup(t);
    const { fake, options } = harness;

    const unknown = await noted(harness, askChannel(BOT_TOKEN, NOWHERE, options));
    assert.deepEqual(unknown, { ok: false, problem: 'not_found', status: 404, code: 10003 });

    // The model has no channel that is hidden from the bot: Discord's refusal for one is scripted.
    fake.script(ROUTES.channel, () => answers.error(403, 50001));
    const hidden = await noted(harness, askChannel(BOT_TOKEN, IDS.channel, options));
    assert.deepEqual(hidden, { ok: false, problem: 'not_visible', status: 403, code: 50001 });
    fake.script(ROUTES.channel, () => answers.error(403, 50013));
    const notAllowed = await noted(harness, askChannel(BOT_TOKEN, IDS.channel, options));
    assert.deepEqual(notAllowed, { ok: false, problem: 'not_visible', status: 403, code: 50013 });
  });

  it(
    'askSessionStarts says how many session starts are left and when the limit resets, and spends none',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, options } = harness;
      fake.setSessionStarts({ remaining: 437, resetAfterMs: 3_600_000 });
      harness.startsLeft = 437;

      const answer = await noted(harness, askSessionStarts(BOT_TOKEN, options));
      const again = await noted(harness, askSessionStarts(BOT_TOKEN, options));

      assert.deepEqual(answer, {
        ok: true,
        remaining: 437,
        total: 1000,
        resetAfterMs: 3_600_000,
        // On the clock of this machine: the moment the answer arrived, and what Discord said.
        resetsAt: MACHINE_NOW + 3_600_000,
        clockSkewMs: 7000,
      });
      assert.deepEqual(again, answer, 'asking spends nothing');
      assert.equal(fake.sessionStartLimit.remaining, 437);
      assert.equal(
        JSON.stringify(answer).includes('127.0.0.1'),
        false,
        'the address of the gateway is handed on',
      );
    },
  );

  it('askGuilds lists the servers the bot is in', LIMIT, async (t) => {
    const harness = await setup(t);
    const { fake, options } = harness;

    const answer = await noted(harness, askGuilds(BOT_TOKEN, options));
    assert.deepEqual(answer, { ok: true, guilds: [{ id: IDS.guild, name: 'machines' }], clockSkewMs: 7000 });

    // A bot nobody has added yet is in no server, and one that was added twice is in two.
    fake.script(ROUTES.currentUserGuilds, () => answers.json(200, []));
    assert.deepEqual(await noted(harness, askGuilds(BOT_TOKEN, options)), {
      ok: true,
      guilds: [],
      clockSkewMs: 7000,
    });
    const other = String(FIRST_MADE_ID + 701n);
    fake.script(ROUTES.currentUserGuilds, (_request, next) =>
      next().then((answer_) => ({
        ...answer_,
        json: [...(answer_.json as unknown[]), { id: other, name: 'the other\nserver' }],
      })),
    );
    assert.deepEqual(await noted(harness, askGuilds(BOT_TOKEN, options)), {
      ok: true,
      guilds: [
        { id: IDS.guild, name: 'machines' },
        { id: other, name: 'the other server' },
      ],
      clockSkewMs: 7000,
    });
  });
});

// ----------------------------------------------------------------------------- what is no yes

describe('the questions to Discord: a refusal is told from an answer that did not come', () => {
  for (const { name, route, ask } of QUESTIONS) {
    it(`${name} says that Discord refused the token for a token Discord does not take`, LIMIT, async (t) => {
      const harness = await setup(t, { token: 'another.token.entirely' });
      const { fake, options } = harness;

      const answer = await noted(harness, ask(BOT_TOKEN, options));

      assert.deepEqual(answer, { ok: false, problem: 'token_refused', status: 401 });
      assert.deepEqual([only(fake, route).tokenKind, fake.requests.length], ['other', 1]);
    });

    it(
      `${name} says that Discord could not be reached for what is no word of Discord about the question, and asks once`,
      LIMIT,
      async (t) => {
        const harness = await setup(t);
        const { fake, options } = harness;
        const rows: readonly (readonly [what: string, FakeResponse, status: number | undefined])[] = [
          ['a failure of Discord', answers.serverError(500), 500],
          ['a gateway in front of it that is down', answers.notJson(502), 502],
          ['too many requests', answers.rateLimited({ retryAfter: 0.01 }), 429],
          ['too many requests of everybody', answers.rateLimited({ scope: 'global', retryAfter: 30 }), 429],
          ['a block in front of the API', answers.error(403, 40333), 403],
          ['a redirect', answers.redirect(`${fake.origin}/elsewhere`), 302],
          ['a yes that is no JSON', answers.notJson(200, '<html>welcome</html>'), 200],
          ['an answer that is cut off', answers.cut(answers.json(200, { id: IDS.bot }), 5), undefined],
          ['a connection that is reset', answers.reset(), undefined],
        ];
        for (const [what, response, status] of rows) {
          const before = fake.requests.length;
          fake.script(route, () => response);
          const answer = (await noted(harness, ask(BOT_TOKEN, options))) as DiscordRefusal;
          assert.deepEqual([answer.ok, answer.problem, answer.status], [false, 'unreachable', status], what);
          assert.equal(fake.requests.length - before, 1, `${what}: one request`);
        }
        assert.deepEqual(fake.pendingScripts(), []);
        // Nothing was kept of it: the next question is answered.
        assert.equal((await noted(harness, ask(BOT_TOKEN, options))).ok, true);
      },
    );

    it(`${name} gives up an answer that does not come in the time it is given`, LIMIT, async (t) => {
      const harness = await setup(t);
      const { fake, options } = harness;
      fake.script(route, () => answers.hang());

      const answer = await noted(harness, ask(BOT_TOKEN, { ...options, timeoutMs: 150 }));

      assert.deepEqual(answer, { ok: false, problem: 'unreachable' });
      assert.equal(fake.requests.length, 1);
    });

    it(
      `${name} says that Discord refused for a refusal that is neither about the token nor a failure of Discord`,
      LIMIT,
      async (t) => {
        const harness = await setup(t);
        const { fake, options } = harness;
        fake.script(route, () => answers.error(400, 50035));

        const answer = await noted(harness, ask(BOT_TOKEN, options));

        assert.deepEqual(answer, { ok: false, problem: 'refused', status: 400, code: 50035 });
      },
    );
  }

  it(
    'a request without a User-Agent of the form Discord asks for would be blocked: the questions send one',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, options } = harness;
      assert.equal(fake.requireUserAgent, true);
      for (const { ask } of QUESTIONS) assert.equal((await noted(harness, ask(BOT_TOKEN, options))).ok, true);
      for (const request of fake.requests) {
        assert.match(request.headers['user-agent'] ?? '', /^DiscordBot \(\S+, \S+\)/);
      }
    },
  );
});

// ----------------------------------------------------------------------------- the clock

describe('the questions to Discord: the clock', () => {
  for (const { name, ask } of QUESTIONS) {
    it(
      `${name} measures the clock of this machine against the time Discord names in its answer`,
      LIMIT,
      async (t) => {
        let discord = DISCORD_NOW;
        const harness = await setup(t, { now: () => discord });
        const { fake } = harness;
        const skewAt = async (machine: number): Promise<unknown> => {
          const answer = await noted(
            harness,
            ask(BOT_TOKEN, { restBaseUrl: fake.apiUrl, now: () => machine }),
          );
          assert.equal(answer.ok, true);
          return (answer as { clockSkewMs?: number }).clockSkewMs;
        };

        assert.equal(await skewAt(DISCORD_NOW), 0);
        assert.equal(await skewAt(DISCORD_NOW + 25_000), 25_000);
        assert.equal(await skewAt(DISCORD_NOW - 9000), -9000);
        // The clock of Discord has gone on by an hour, and the one of this machine has not.
        discord += 3_600_000;
        assert.equal(await skewAt(DISCORD_NOW), -3_600_000);
        // An answer that names no time says nothing of the clock, and is an answer all the same.
        fake.sendsDate = false;
        assert.equal(await skewAt(DISCORD_NOW), undefined);
      },
    );
  }
});

// ----------------------------------------------------------------------------- the questions and the daemon

/** The interval the stand-in names here: no heartbeat falls into a test. */
const NO_HEARTBEATS_MS = 600_000;

/** What a machine is configured for: the server, the machine channel and the application of its bot. */
type Configured = { guildId: string; channelId: string; applicationId: string };

/**
 * A home directory whose bridge is configured for Discord as a row says, with the token of the
 * stand-in in its `discord.env`. It is removed when the test is over.
 */
function machineFor(t: TestContext, configured: Configured): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-discord-check-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const configDir = join(home, '.config', 'slack-agent-bridge');
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  mkdirSync(join(home, 'scratch'));
  mkdirSync(join(home, 'tmp'));
  const config = {
    machine: { name: 'testbox' },
    discord: { ...configured, ownerUserId: IDS.owner },
    defaults: { agent: 'claude', project: 'scratch' },
    projects: { scratch: { path: '~/scratch' } },
    agents: { claude: { model: 'a-model', region: 'us-east-1' } },
  };
  writeFileSync(join(configDir, 'config.json'), JSON.stringify(config));
  writeFileSync(join(configDir, 'discord.env'), `DISCORD_BOT_TOKEN=${BOT_TOKEN}\n`, { mode: 0o600 });
  writeFileSync(join(configDir, 'agent.env'), 'AWS_BEARER_TOKEN_BEDROCK=a-word-of-a-test\n', {
    mode: 0o600,
  });
  return home;
}

/**
 * What `doctor` says of a machine in its rows about Discord: the real checks on the home
 * directory of the machine, asking the stand-in through the real questions. The clock of the
 * machine is the one of the stand-in, unless the test names another time for it.
 */
async function doctorOver(
  fake: FakeDiscord,
  home: string,
  machineNow: number = DISCORD_NOW,
): Promise<Record<string, CheckResult>> {
  const at: DiscordCheckOptions = { restBaseUrl: fake.apiUrl, now: () => machineNow };
  const report = await runDoctor({
    home,
    base: { path: '/usr/bin:/bin', home, tmpdir: join(home, 'tmp') },
    platform: 'darwin',
    nodeVersion: process.versions.node,
    manifest: undefined,
    sandbox: async () => ({ ok: true }),
    agentVersion: () => ({ pinned: '0.0.0', reported: async () => '0.0.0' }),
    isAlive: () => false,
    isProgram: () => true,
    discord: {
      askBot: (token) => askBot(token, at),
      askApplication: (token) => askApplication(token, at),
      askChannel: (token, channelId) => askChannel(token, channelId, at),
      askSessionStarts: (token) => askSessionStarts(token, at),
    },
  });
  return Object.fromEntries(report.checks.map((result) => [result.id, result]));
}

/**
 * What a start of the daemon's connection comes to: it connects, it asks again because Discord
 * cannot be reached, or it refuses to go on, for the reason it names.
 */
type StartOutcome = 'started' | 'asks again' | DiscordRefusalReason;

/**
 * Start the connection of the daemon of a machine against the stand-in, as the daemon makes it
 * from the configuration and the token of the machine (`chat.ts`), and say what the start came
 * to. The connection is stopped before this returns, and its socket is closed.
 */
async function startOfTheDaemon(fake: FakeDiscord, home: string): Promise<StartOutcome> {
  const file = join(home, '.config', 'slack-agent-bridge', 'config.json');
  const chat = chatOf(readConfigFile(file, { home }, CHAT_SERVICES));
  let refusedFor: string | undefined;
  let cannotBeReached: () => void = () => {};
  const unreachable = new Promise<'asks again'>((resolve) => {
    cannotBeReached = () => resolve('asks again');
  });
  const connection = await chat.connector(
    { DISCORD_BOT_TOKEN: BOT_TOKEN },
    'discord.env',
  )({
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    onInbound: async () => {},
    onConnection: () => {},
    onWait: (wait) => {
      if (wait?.kind === 'unreachable') cannotBeReached();
    },
    onRefused: (refusal) => {
      refusedFor = refusal.reason;
    },
    overrides: { discordRestBaseUrl: fake.apiUrl },
  });
  const start = connection.start().then(
    (): StartOutcome => 'started',
    (error: unknown): StartOutcome => {
      if (refusedFor === undefined) throw error;
      return refusedFor as DiscordRefusalReason;
    },
  );
  // A start that only rejects because it was stopped below has said what it came to already.
  start.catch(() => {});
  const outcome = await Promise.race([start, unreachable]);
  await connection.stop();
  assert.equal(await fake.waitForNoConnections(), true, 'the connection left a socket open');
  return outcome;
}

describe('the questions to Discord, doctor and the start of the daemon read an answer alike', () => {
  type Asked = { bot: BotAnswer; application: ApplicationAnswer; channel: ChannelAnswer };

  type Row = {
    what: string;
    /** What the stand-in is made to answer, to the questions and to the daemon alike. */
    arrange?(fake: FakeDiscord): void;
    /** What the machine is configured for, where that is not the server, the channel and the application of the stand-in. */
    configured?: Partial<Configured>;
    /** What the start of the daemon comes to. */
    daemon: StartOutcome;
    /** What the questions say. */
    says(asked: Asked, configured: Configured): void;
  };

  /**
   * What `doctor` says of a machine the daemon refuses to start on, by the reason of the daemon:
   * the row that fails, and how what it says begins.
   */
  const DOCTOR_SAYS: Readonly<Partial<Record<StartOutcome, readonly [id: string, detail: RegExp]>>> = {
    token_refused: ['discord.bot', /^Discord가 봇 토큰을 거부했습니다\.$/],
    no_bot: ['discord.bot', /^Discord가 봇이 누구인지 알려 주지 않았습니다/],
    no_application: ['discord.bot', /^Discord가 봇이 어느 애플리케이션에 속하는지 알려 주지 않았습니다/],
    message_content_off: ['discord.bot', /^애플리케이션의 Message Content Intent가 꺼져 있어/],
    other_application: ['discord.bot', /^봇 토큰이 설정에 적힌 애플리케이션의 것이 아닙니다\.$/],
    no_machine_channel: ['discord.channel', /머신 채널/],
  };

  /** What a row of `doctor` says where Discord gave no answer it could use. */
  const NOT_REACHED =
    /^Discord(?:에서 쓸 수 있는 답을 받지 못했습니다|가 요청이 너무 많다며 답해 주지 않았습니다)/;

  /** Answer every request of a route with the same answer. */
  const always =
    (route: string, response: FakeResponse) =>
    (fake: FakeDiscord): void => {
      fake.handle(route, () => response);
    };

  /** Answer every question about the application with the application of the stand-in in other flags. */
  const flagged =
    (flags: Record<string, unknown>) =>
    (fake: FakeDiscord): void => {
      fake.handle(ROUTES.currentApplication, async (_request, next) => {
        const answer = await next();
        const { flags: _flags, flags_new: _whole, ...rest } = answer.json as Record<string, unknown>;
        return { ...answer, json: { ...rest, ...flags } };
      });
    };

  const problemOf = (answer: { ok: boolean }): string =>
    answer.ok ? 'yes' : (answer as DiscordRefusal).problem;

  /** Every question was answered with a yes. */
  const allYes = ({ bot, application, channel }: Asked): void => {
    assert.deepEqual([bot.ok, application.ok, channel.ok], [true, true, true]);
  };

  /** The channel is the machine's: a text channel of the configured server. */
  const isMachineChannel = (channel: ChannelAnswer, guildId: string): boolean =>
    channel.ok && channel.text && channel.guildId === guildId;

  const CONTENT = APPLICATION_FLAG.GATEWAY_MESSAGE_CONTENT;
  const LIMITED = APPLICATION_FLAG.GATEWAY_MESSAGE_CONTENT_LIMITED;

  const rows: readonly Row[] = [
    {
      what: 'a machine on which all is in place',
      daemon: 'started',
      says: (asked, { guildId }) => {
        allYes(asked);
        assert.equal(asked.application.ok && asked.application.messageContent, true);
        assert.equal(isMachineChannel(asked.channel, guildId), true);
      },
    },

    // ---- who the bot is
    {
      what: 'a token Discord does not take',
      arrange: (fake) => {
        fake.botToken = 'another.token.entirely';
      },
      daemon: 'token_refused',
      says: ({ bot, application, channel }) => {
        assert.deepEqual([bot, application, channel].map(problemOf), [
          'token_refused',
          'token_refused',
          'token_refused',
        ]);
      },
    },
    {
      what: 'a 401 with the page of something in front of the API',
      arrange: always(ROUTES.currentUser, answers.notJson(401, '<html>401</html>')),
      daemon: 'token_refused',
      says: ({ bot }) => assert.equal(problemOf(bot), 'token_refused'),
    },
    {
      what: 'the code for an invalid token under another status',
      arrange: always(ROUTES.currentUser, answers.error(403, 50014)),
      daemon: 'token_refused',
      says: ({ bot }) => assert.equal(problemOf(bot), 'token_refused'),
    },
    {
      what: 'a failure of Discord where the bot is asked for',
      arrange: always(ROUTES.currentUser, answers.serverError(503)),
      daemon: 'asks again',
      says: ({ bot }) => assert.equal(problemOf(bot), 'unreachable'),
    },
    {
      what: 'too many requests where the bot is asked for',
      arrange: always(ROUTES.currentUser, answers.rateLimited({ retryAfter: 0.01 })),
      daemon: 'asks again',
      says: ({ bot }) => assert.equal(problemOf(bot), 'unreachable'),
    },
    {
      what: 'a block in front of the API',
      arrange: always(ROUTES.currentUser, answers.error(403, 40333)),
      daemon: 'asks again',
      says: ({ bot }) => assert.equal(problemOf(bot), 'unreachable'),
    },
    {
      what: 'a yes that is no answer of the API where the bot is asked for',
      arrange: always(ROUTES.currentUser, answers.notJson(200, '<html>welcome</html>')),
      daemon: 'asks again',
      says: ({ bot }) => assert.equal(problemOf(bot), 'unreachable'),
    },
    {
      what: 'a refusal that is not about the token where the bot is asked for',
      arrange: always(ROUTES.currentUser, answers.error(403, 50001)),
      daemon: 'no_bot',
      says: ({ bot }) => assert.equal(problemOf(bot), 'refused'),
    },
    {
      what: 'a bot under what is no id of Discord',
      arrange: always(ROUTES.currentUser, answers.json(200, { id: '7', username: 'bridge-bot', bot: true })),
      daemon: 'no_bot',
      says: ({ bot }) => assert.deepEqual(bot, { ok: false, problem: 'refused' }),
    },

    // ---- which application it is, and its switch for the content of messages
    {
      what: 'a failure of Discord where the application is asked for',
      arrange: always(ROUTES.currentApplication, answers.serverError(500)),
      daemon: 'asks again',
      says: ({ bot, application }) => {
        assert.deepEqual([problemOf(bot), problemOf(application)], ['yes', 'unreachable']);
      },
    },
    {
      what: 'a refusal where the application is asked for',
      arrange: always(ROUTES.currentApplication, answers.error(403, 50001)),
      daemon: 'no_application',
      says: ({ application }) => assert.equal(problemOf(application), 'refused'),
    },
    {
      what: 'an application under what is no id of Discord',
      arrange: always(ROUTES.currentApplication, answers.json(200, { id: '7', flags: LIMITED })),
      daemon: 'no_application',
      says: ({ application }) => assert.deepEqual(application, { ok: false, problem: 'refused' }),
    },
    ...(
      [
        [
          'the switch for the content of messages switched off',
          (fake: FakeDiscord) => {
            fake.world.privilegedIntents = 0;
          },
        ],
        [
          'flags that are shown as null',
          (fake: FakeDiscord) => {
            fake.world.applicationFlagsShown = 'null';
          },
        ],
        [
          'flags that are not shown',
          (fake: FakeDiscord) => {
            fake.world.applicationFlagsShown = 'missing';
          },
        ],
        ['the switch as a text where the number belongs', flagged({ flags: String(LIMITED) })],
        ['the switch as a number where the text belongs', flagged({ flags_new: LIMITED })],
        ['a number below zero in the place of the flags', flagged({ flags: -1 })],
        ['a number that is no whole number in the place of the flags', flagged({ flags: LIMITED + 0.5 })],
        [
          'a text that is longer than a set of flags is written',
          flagged({ flags_new: `1${'0'.repeat(34)}${LIMITED}` }),
        ],
        ['a text with a sign in front of the flags', flagged({ flags_new: `+${LIMITED}` })],
        [
          'the flags next to the switch alone',
          flagged({ flags: (1 << 17) | (1 << 20), flags_new: String(1 << 20) }),
        ],
      ] as const
    ).map(
      ([what, arrange]): Row => ({
        what,
        arrange,
        daemon: 'message_content_off',
        says: ({ application }) => {
          assert.ok(application.ok, what);
          assert.equal(application.messageContent, false, what);
        },
      }),
    ),
    ...(
      [
        ['the switch in the number alone', flagged({ flags: LIMITED })],
        ['the switch in the text alone', flagged({ flags_new: String(LIMITED) })],
        ['the switch of a bot in many servers', flagged({ flags: CONTENT, flags_new: String(CONTENT) })],
        [
          'the switch in the text, and null where the number belongs',
          flagged({ flags: null, flags_new: String(LIMITED) }),
        ],
        [
          'the switch beside a flag beyond the 31 bits of the number',
          flagged({ flags_new: String((1n << 40n) | BigInt(LIMITED)) }),
        ],
      ] as const
    ).map(
      ([what, arrange]): Row => ({
        what,
        arrange,
        daemon: 'started',
        says: (asked) => {
          allYes(asked);
          assert.equal(asked.application.ok && asked.application.messageContent, true, what);
        },
      }),
    ),

    {
      what: 'the token of another application than the configured one',
      configured: { applicationId: IDS.otherApplication },
      daemon: 'other_application',
      says: (asked, { applicationId }) => {
        allYes(asked);
        assert.notEqual(asked.application.ok && asked.application.applicationId, applicationId);
      },
    },

    // ---- the machine channel
    {
      what: 'a forum where the machine channel is meant to be',
      configured: { channelId: IDS.forum },
      daemon: 'no_machine_channel',
      says: ({ channel }, { guildId }) => {
        assert.equal(channel.ok && !channel.text, true);
        assert.equal(isMachineChannel(channel, guildId), false);
      },
    },
    {
      what: 'the channel of the direct messages where the machine channel is meant to be',
      configured: { channelId: IDS.dm },
      daemon: 'no_machine_channel',
      says: ({ channel }, { guildId }) => assert.equal(isMachineChannel(channel, guildId), false),
    },
    {
      what: 'a text channel of another server than the configured one',
      configured: { guildId: IDS.otherBot },
      daemon: 'no_machine_channel',
      says: ({ channel }, { guildId }) => {
        assert.equal(channel.ok && channel.text, true);
        assert.equal(isMachineChannel(channel, guildId), false);
      },
    },
    {
      what: 'a machine channel that is not there',
      configured: { channelId: NOWHERE },
      daemon: 'no_machine_channel',
      says: ({ channel }) => assert.equal(problemOf(channel), 'not_found'),
    },
    {
      what: 'a machine channel the bot may not see',
      arrange: always(ROUTES.channel, answers.error(403, 50001)),
      daemon: 'no_machine_channel',
      says: ({ channel }) => assert.equal(problemOf(channel), 'not_visible'),
    },
    {
      what: 'another channel in the answer than the one that was asked for',
      arrange: (fake) => {
        fake.handle(ROUTES.channel, () =>
          answers.json(200, { id: IDS.otherChannel, type: 0, guild_id: IDS.guild }),
        );
      },
      daemon: 'no_machine_channel',
      says: ({ channel }) => assert.deepEqual(channel, { ok: false, problem: 'refused' }),
    },
    {
      what: 'a failure of Discord where the machine channel is asked for',
      arrange: always(ROUTES.channel, answers.serverError(502)),
      daemon: 'asks again',
      says: ({ bot, application, channel }) => {
        assert.deepEqual([bot, application, channel].map(problemOf), ['yes', 'yes', 'unreachable']);
      },
    },
  ];

  for (const row of rows) {
    it(
      `${row.what}: the daemon ${row.daemon === 'started' ? 'starts' : row.daemon === 'asks again' ? 'asks again' : `refuses to start (${row.daemon})`}`,
      LIMIT,
      async (t) => {
        const fake = await new FakeDiscord({
          now: () => DISCORD_NOW,
          heartbeatIntervalMs: NO_HEARTBEATS_MS,
          identifyWindowMs: 0,
        }).start();
        t.after(async () => {
          await fake.stop();
          assert.deepEqual(fake.failures, [], 'the stand-in itself failed');
        });
        row.arrange?.(fake);
        const configured: Configured = {
          guildId: IDS.guild,
          channelId: IDS.channel,
          applicationId: IDS.application,
          ...row.configured,
        };
        const home = machineFor(t, configured);
        const options: DiscordCheckOptions = { restBaseUrl: fake.apiUrl, now: () => MACHINE_NOW };

        const asked: Asked = {
          bot: await askBot(BOT_TOKEN, options),
          application: await askApplication(BOT_TOKEN, options),
          channel: await askChannel(BOT_TOKEN, configured.channelId, options),
        };
        const doctor = await doctorOver(fake, home);
        const spent = fake.identifies.length;
        const daemon = await startOfTheDaemon(fake, home);

        assert.equal(daemon, row.daemon);
        assert.equal(spent, 0, 'the questions and doctor spent no session start');
        row.says(asked, configured);
        // What the questions call unreachable is what the daemon asks again, and nothing else.
        const unreachable = Object.values(asked).some((answer) => problemOf(answer) === 'unreachable');
        assert.equal(unreachable, row.daemon === 'asks again');
        // And only a machine about which every question says yes is one the daemon starts on.
        const refused = Object.values(asked).some((answer) => !answer.ok);
        if (row.daemon === 'started') assert.equal(refused, false);

        // What doctor passes, the daemon starts on; what the daemon refuses to start over, doctor
        // fails for, in the row and the words of that reason.
        const rowsOfTheStart = [doctor['discord.bot'], doctor['discord.channel']];
        const passes = rowsOfTheStart.every((result) => result?.status === 'ok');
        assert.equal(passes, row.daemon === 'started', JSON.stringify(rowsOfTheStart));
        if (row.daemon === 'asks again') {
          assert.ok(
            rowsOfTheStart.some(
              (result) => result?.status === 'fail' && NOT_REACHED.test(result.detail ?? ''),
            ),
            JSON.stringify(rowsOfTheStart),
          );
        } else if (row.daemon !== 'started') {
          const [id, detail] = DOCTOR_SAYS[row.daemon] ?? ['', /^$/];
          assert.equal(doctor[id]?.status, 'fail', JSON.stringify(doctor[id]));
          assert.match(doctor[id]?.detail ?? '', detail);
        }
      },
    );
  }
});

// ----------------------------------------------------------------------------- doctor

describe('doctor, asking the stand-in Discord through the questions', () => {
  /** A time as the rows of doctor show it: the date and the time of day of this machine. */
  const shown = (ms: number): string => {
    const at = new Date(ms);
    const two = (part: number): string => String(part).padStart(2, '0');
    return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`;
  };

  it(
    'passes a machine on which all is in place, counts the session starts as Discord counts them, and judges the clock of the machine by the time Discord names',
    LIMIT,
    async (t) => {
      const fake = await new FakeDiscord({ now: () => DISCORD_NOW }).start();
      t.after(async () => {
        await fake.stop();
        assert.deepEqual(fake.failures, [], 'the stand-in itself failed');
        assert.deepEqual(fake.connections, [], 'doctor opened a socket of the gateway');
        assert.deepEqual(
          fake.requests.filter((request) => request.method !== 'GET'),
          [],
          'doctor sent something else than a GET',
        );
      });
      const home = machineFor(t, {
        guildId: IDS.guild,
        channelId: IDS.channel,
        applicationId: IDS.application,
      });
      const rowsOf = (rows: Record<string, CheckResult>): unknown[] =>
        ['discord.bot', 'discord.channel', 'discord.starts', 'discord.clock'].map((id) => [
          rows[id]?.status,
          rows[id]?.detail,
          rows[id]?.hint,
        ]);

      assert.deepEqual(rowsOf(await doctorOver(fake, home)), [
        ['ok', '봇 토큰과 애플리케이션 설정을 확인했습니다.', undefined],
        ['ok', '설정에 적힌 서버의 텍스트 채널이고 봇이 볼 수 있습니다.', undefined],
        ['ok', 'Discord가 하루에 허용하는 세션 시작 1000번 중 1000번이 남았습니다.', undefined],
        ['ok', '이 머신의 시계가 Discord의 시계와 맞습니다.', undefined],
      ]);
      assert.deepEqual(
        fake.requests.map((request) => request.route),
        [ROUTES.currentUser, ROUTES.currentApplication, ROUTES.channel, ROUTES.gatewayBot],
        'each question was asked once, and the clock was read off their answers',
      );

      // Few session starts are left, and the clock of the machine runs 25 seconds ahead.
      fake.setSessionStarts({ remaining: 99, resetAfterMs: 3_600_000 });
      const ahead = DISCORD_NOW + 25_000;
      assert.deepEqual(rowsOf(await doctorOver(fake, home, ahead)).slice(2), [
        [
          'fail',
          `Discord가 하루에 허용하는 세션 시작 횟수가 99번 남았습니다. 100번 아래에서는 데몬이 횟수가 다시 채워지는 ${shown(ahead + 3_600_000)}까지 새로 연결하지 않습니다.`,
          '그 시각이 지나면 데몬이 스스로 연결합니다. 그때까지 서비스를 다시 시작하거나 배포하지 말아 주세요.',
        ],
        [
          'fail',
          '이 머신의 시계가 Discord보다 25초 빨라 메시지가 늦게 도착한 것으로 보여 실행되지 않습니다.',
          '이 머신의 시계를 자동으로 맞추도록 설정해 주세요.',
        ],
      ]);

      fake.setSessionStarts({ remaining: 499, resetAfterMs: 60_000 });
      const [starts, clock] = rowsOf(await doctorOver(fake, home, DISCORD_NOW - 9000)).slice(2);
      assert.deepEqual(starts, [
        'warn',
        'Discord가 하루에 허용하는 세션 시작 횟수가 499번 남았습니다. 500번 아래에서는 데몬이 새로 연결할 때마다 5분을 기다려, 배포가 새 릴리스를 기다리다 이전 릴리스로 돌아갑니다.',
        `횟수가 다시 채워지는 ${shown(DISCORD_NOW - 9000 + 60_000)} 뒤에 배포해 주세요.`,
      ]);
      assert.deepEqual(clock, [
        'warn',
        '이 머신의 시계가 Discord보다 9초 느립니다.',
        '이 머신의 시계를 자동으로 맞추도록 설정해 주세요.',
      ]);
      assert.equal(fake.sessionStartLimit.remaining, 499, 'doctor spent no session start');
    },
  );

  it(
    'warns in the row about the bot when the application requires the full OAuth2 code grant, and fails nothing over it',
    LIMIT,
    async (t) => {
      const fake = await new FakeDiscord({ now: () => DISCORD_NOW }).start();
      t.after(async () => {
        await fake.stop();
        assert.deepEqual(fake.failures, [], 'the stand-in itself failed');
        assert.deepEqual(fake.connections, [], 'doctor opened a socket of the gateway');
      });
      const home = machineFor(t, {
        guildId: IDS.guild,
        channelId: IDS.channel,
        applicationId: IDS.application,
      });
      fake.world.botRequiresCodeGrant = true;

      const rows = await doctorOver(fake, home);

      assert.deepEqual(
        [rows['discord.bot']?.status, rows['discord.bot']?.detail, rows['discord.bot']?.hint],
        [
          'warn',
          '애플리케이션의 Requires OAuth2 Code Grant가 켜져 있어 봇을 서버에 추가하는 주소로는 봇을 추가할 수 없습니다.',
          'Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Requires OAuth2 Code Grant를 꺼 주세요.',
        ],
      );
      assert.deepEqual(
        ['discord.channel', 'discord.starts', 'discord.clock'].map((id) => rows[id]?.status),
        ['ok', 'ok', 'ok'],
      );
    },
  );
});
