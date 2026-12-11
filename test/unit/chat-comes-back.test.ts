/**
 * What `src/chat.ts` says for a chat service that the daemon of a machine of several goes on
 * without and tries again: what such a try may cost the chat service (`ChatService.again`), by
 * how its last start or connection failed; and that the connection of Slack says that it has
 * ended for good, through the hook the connection of Discord says it through, when Slack refuses
 * the app-level token as the connection is made again.
 *
 * The connection of Slack is the real adapter over a stand-in for Slack on 127.0.0.1. What the
 * adapter itself does there is held by `test/contract/slack.test.ts`, and what the daemon does
 * with what a connection says by the tests of `src/app.ts`.
 */

import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import type { DiscordStatus } from '../../src/adapters/discord.ts';
import {
  type ChatHooks,
  type ChatService,
  type ConnectionEnd,
  type ConnectionFailure,
  type ConnectionWait,
  chatsOf,
  type DiscordRefusalReason,
  type StartRefusal,
  type TryCost,
} from '../../src/chat.ts';
import { CHAT_SERVICES, parseConfig } from '../../src/config.ts';
import { APP_TOKEN, answers, BOT_TOKEN, FakeSlack, IDS as SLACK } from '../fakes/fake-slack.ts';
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

/** A test here waits for the Socket Mode client, which asks for a new connection five seconds after it lost one. */
const LIMIT = { timeout: 60_000 };
const WITHIN_MS = 20_000;

/** The chat services of a machine of both, by their names. */
function services(): Record<'slack' | 'discord', ChatService> {
  const config = parseConfig(
    {
      machine: { name: 'again-machine' },
      slack: { teamId: SLACK.team, ownerUserId: SLACK.owner },
      discord: {
        guildId: '100000000000000301',
        channelId: '100000000000000302',
        ownerUserId: '100000000000000303',
        applicationId: '100000000000000304',
      },
      defaults: { agent: 'claude', project: 'scratch' },
      projects: { scratch: { path: '~/work/scratch' } },
      agents: { claude: { model: 'again-model', region: 'us-east-1' } },
    },
    { home: HOME },
    CHAT_SERVICES,
  );
  const [slack, discord] = chatsOf(config);
  assert.ok(slack?.name === 'slack' && discord?.name === 'discord');
  return { slack, discord };
}

const ended = (reason: string): ConnectionFailure => ({
  ended: { reason, sentence: 'what happened: what to do' },
});
const refused = (reason: string): ConnectionFailure => ({
  refused: { reason, sentence: 'what is wrong: what to do' },
});

/** The reasons for which the gateway client of Discord ends for good, each with what a try after it may cost. */
const AFTER_AN_END: Record<Extract<DiscordStatus, { state: 'ended' }>['reason'], TryCost> = {
  token_refused: 'costs',
  intents_not_allowed: 'costs',
  close_code: 'never',
  no_token: 'costs',
  no_identity: 'costs',
};

/** The reasons for which the connection of Discord refuses a start, each with what a try after it may cost. */
const AFTER_A_REFUSAL: Record<DiscordRefusalReason, TryCost> = {
  token_refused: 'free',
  no_token: 'free',
  no_bot: 'free',
  no_application: 'free',
  message_content_off: 'free',
  no_machine_channel: 'free',
  other_bot: 'costs',
  other_application: 'free',
};

describe('what a try to connect a chat service again may cost', () => {
  it('is nothing on Slack, however its start or its connection failed: a try asks Slack over HTTP, and Slack counts no start', () => {
    const { slack } = services();
    const failures: ConnectionFailure[] = [
      {},
      ended('app_token_refused'),
      ended('close_code'),
      ended('a_reason_of_a_later_release'),
      refused('secrets_unusable'),
      refused('other_bot'),
      { ...ended('close_code'), ...refused('other_bot') },
    ];
    for (const failure of failures) assert.equal(slack.again(failure), 'free', JSON.stringify(failure));
  });

  it('is never paid on Discord after an end over a close code that only another version of the bridge mends, and may be a session start after every other end the gateway gave: a reason of a later release among them', () => {
    const { discord } = services();
    for (const [reason, cost] of Object.entries(AFTER_AN_END)) {
      assert.equal(discord.again(ended(reason)), cost, reason);
    }
    assert.equal(discord.again(ended('a_reason_of_a_later_release')), 'costs');
    assert.deepEqual(
      Object.entries(AFTER_AN_END).filter(([, cost]) => cost === 'never'),
      [['close_code', 'never']],
      'one end is never tried again',
    );
  });

  it('is nothing on Discord after a start that a question over HTTP refused, before the gateway was asked, and may be a session start after the one refusal that comes behind an Identify: a gateway that names another bot', () => {
    const { discord } = services();
    for (const [reason, cost] of Object.entries(AFTER_A_REFUSAL)) {
      assert.equal(discord.again(refused(reason)), cost, reason);
    }
    // A secrets file that cannot be used, which the daemon says itself, and a word of a later release.
    assert.equal(discord.again(refused('secrets_unusable')), 'free');
    assert.equal(discord.again(refused('a_word_of_a_later_release')), 'free');
    assert.deepEqual(
      Object.entries(AFTER_A_REFUSAL).filter(([, cost]) => cost !== 'free'),
      [['other_bot', 'costs']],
    );
  });

  it('may be a session start on Discord after a failure its connection had no word for: nothing says that the gateway was not asked; and an end counts before a refusal where a failure names both', () => {
    const { discord } = services();
    assert.equal(discord.again({}), 'costs');
    assert.equal(discord.again({ ...ended('close_code'), ...refused('token_refused') }), 'never');
    assert.equal(discord.again({ ...ended('token_refused'), ...refused('token_refused') }), 'costs');
  });
});

/** One thing a connection said through a hook. */
type Said =
  | { hook: 'connection'; state: string }
  | { hook: 'wait'; wait: ConnectionWait | undefined }
  | { hook: 'ended'; end: ConnectionEnd }
  | { hook: 'refused'; refusal: StartRefusal };

describe('the connection of a machine of Slack, when it ends for good', LIMIT, () => {
  it('says so once, after it said that it is no longer connected, with the reason and one sentence that says what happened and what a person does about it, and says nothing of a wait or of a refused start', async () => {
    const fake = await new FakeSlack().start();
    try {
      const said: Said[] = [];
      let heard: () => void = () => {};
      const over = new Promise<void>((resolve) => {
        heard = resolve;
      });
      const hooks: ChatHooks = {
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        onInbound: async () => {},
        onConnection: (state) => said.push({ hook: 'connection', state }),
        onWait: (wait) => said.push({ hook: 'wait', wait }),
        onEnded: (end) => {
          said.push({ hook: 'ended', end });
          heard();
        },
        onRefused: (refusal) => said.push({ hook: 'refused', refusal }),
        overrides: { slackApiUrl: fake.apiUrl },
      };
      const connect = services().slack.connector(
        { SLACK_BOT_TOKEN: BOT_TOKEN, SLACK_APP_TOKEN: APP_TOKEN },
        'slack.env',
      );
      const connection = await connect(hooks);
      try {
        await connection.start();
        // As after the app-level token was revoked: Slack refuses it for the next connection.
        fake.handle('apps.connections.open', () => answers.error('invalid_auth'));
        fake.terminateConnection();
        let late: NodeJS.Timeout | undefined;
        await Promise.race([
          over,
          new Promise((resolve) => {
            late = setTimeout(resolve, WITHIN_MS);
          }),
        ]);
        clearTimeout(late);
      } finally {
        await connection.stop();
      }
      assert.equal(await fake.waitForNoConnections(), true, 'a connection was still open after the stop');
      const sentence =
        'Slack refused the app-level token when the connection was made again (invalid_auth): give the bridge a valid app-level token of an app that is installed and enabled in its workspace, and start it again';
      assert.deepEqual(said, [
        { hook: 'connection', state: 'connected' },
        { hook: 'connection', state: 'disconnected' },
        { hook: 'ended', end: { reason: 'app_token_refused', sentence } },
      ]);
      const [, , last] = said;
      assert.ok(last?.hook === 'ended');
      assert.deepEqual(Object.keys(last.end), ['reason', 'sentence'], 'an end is a reason and a sentence');
      assert.match(sentence, /^[^\n]+: [^\n]+$/, 'what happened, and what to do');
    } finally {
      await fake.stop();
    }
  });
});
