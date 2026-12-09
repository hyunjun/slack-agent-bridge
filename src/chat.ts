/**
 * The chat service of one machine: what the configuration and the secrets file of the machine
 * make of the one chat service the configuration names (`config.ts`).
 *
 * This is the one module outside the adapters and the chat profiles that names a chat service
 * for the daemon. `chatOf` turns a configuration into one value, `ChatService`, that holds
 * everything the daemon needs of its chat service, and the modules that put the daemon together
 * (`app.ts`, `runtime.ts`) take it from here and name none:
 *
 * |                                             | Slack                                                    | Discord                                             |
 * | ------------------------------------------- | -------------------------------------------------------- | --------------------------------------------------- |
 * | `name`                                      | `slack`                                                  | `discord`                                           |
 * | `profile`, the chat profile                 | `slackProfile`                                           | `discordProfile`                                    |
 * | `secretsFile`, beside `config.json`         | `slack.env`: `SLACK_BOT_TOKEN` and `SLACK_APP_TOKEN`     | `discord.env`: `DISCORD_BOT_TOKEN`                  |
 * | `ownerUserId`                               | `slack.ownerUserId`                                      | `discord.ownerUserId`                               |
 * | `ownerChannel`                              | none: the conversation the owner's first direct message opens | `discord.channelId`, the machine channel       |
 * | the bot that connected is the configured one | when its workspace is `slack.teamId`                    | when its application is `discord.applicationId`     |
 * | the owner identity: workspace, owner, app   | `slack.teamId`, `slack.ownerUserId`, the app of the bot  | `discord.guildId`, `discord.ownerUserId`, `discord.applicationId` |
 *
 * The chat profile: the daemon names its chat profile here and nowhere else, one for each chat
 * service, and everything behind `createRuntime` is handed the one of the configured service.
 *
 * The owner identity is what the bridge authorizes every event by (`core/authz.ts`). On Discord
 * the owner's server stands in the place of the workspace: the Discord adapter names it as the
 * team of every message and click it hands on. All three of its members come from the
 * configuration there, so nothing Discord says can widen who is obeyed. `ownerOf` gives the
 * owner identity only for a bot that is the configured one, and throws for any other: until it
 * has answered, the bridge says nothing to chat (`runtime.ts`). The connection of Discord asks
 * the same judgement earlier, as soon as Discord has said which application the token belongs
 * to and before its gateway is connected: a session start of Discord is counted, and a daemon
 * that is started again and again with the token of another application spends none.
 *
 * The owner's conversation is where the bridge speaks to the owner outside a task. On Slack that
 * is the conversation of the owner's direct messages with the bot, which the bridge learns from
 * the first of them. On Discord it is the machine channel of the configuration, from the first
 * start on.
 *
 * The tokens: this module reads no file. A machine reads the secrets file of its own chat
 * service and no other: the caller loads `secretsFile` with `loadSecrets`, under the rules of
 * every secrets file (the owner's file, mode 600), and hands what it holds to `connector`. A
 * token goes from there to the adapter and nowhere else: into no environment of any process,
 * into no log line and into no error. An error of this module names a file and a variable, or
 * says in one fixed sentence that the bot is not the configured one.
 *
 * The adapter of a chat service is loaded when its connection is made, and only then: a machine
 * loads the adapter of the chat service it is configured for and nothing of the other one, and
 * a module that asks this one for a chat profile or a name loads no client at all.
 *
 * What a connection says of itself, beside whether it is up (`onConnection`), only the
 * connection of Discord says:
 *
 * - why it is not up (`onWait`). Few session starts are left, and its gateway client does not
 *   identify before a time (`session_starts`). Or Discord could not be asked a question of the
 *   start, and the adapter asks again (`unreachable`). What it said holds until it says
 *   something else, and until it is connected: a connection that is up waits for nothing, and
 *   says so by being up. When the time it waits until has come, and when the gateway client
 *   goes on without a connection, it says that it waits for nothing it knows of any more: the
 *   time it names is never one that has passed;
 * - that it has ended for good (`onEnded`), once, after it said that it is not connected: with
 *   the reason, and with one sentence that says what happened and what a person does about it.
 *   The sentence is the one a start that such an end rejects is rejected with: the words of the
 *   gateway client for the end, and behind them the advice of the adapter.
 *
 * The connection of Slack says neither: its client connects again by itself for as long as it
 * runs, and there is no end of it that a person would have to repair.
 *
 * Of these, the Discord adapter hands on through a callback that its connection ended, and the
 * reason. The rest it says in its log and nowhere else: what a person does about the end, that
 * a question of its start could not be asked, and, in the lines of its gateway client, that the
 * client waits before it identifies and for how long. This module reads those lines where they
 * are said (`DISCORD_LOG`), on their way into the log, which gets every line as it was said. No
 * line says that such a wait is over: this module counts the time the line named, on the clock
 * the adapter counts it on.
 */

import type { ChatServiceName, Config, DiscordConfig, SlackConfig } from './config.ts';
import type { OwnerIdentity } from './core/authz.ts';
import { type ChatProfile, slackProfile } from './core/profile.ts';
import { discordProfile } from './core/profile-discord.ts';
import type { Inbound } from './core/types.ts';
import type { ChatPort, Clock, Logger } from './ports.ts';

/** The secrets file of each chat service, by its name beside `config.json`. Frozen. */
export const SECRETS_FILES: Readonly<Record<ChatServiceName, string>> = Object.freeze({
  slack: 'slack.env',
  discord: 'discord.env',
});

/** The two variables `slack.env` holds: the bot token and the app-level token of the machine's app. */
const SLACK_BOT_TOKEN = 'SLACK_BOT_TOKEN';
const SLACK_APP_TOKEN = 'SLACK_APP_TOKEN';

/** The one variable `discord.env` holds: the token of the machine's bot, as Discord issued it. */
export const DISCORD_BOT_TOKEN = 'DISCORD_BOT_TOKEN';

/** Who the bot is that connected, as the connection says it, in the words of the core. */
export type ConnectedBot = {
  /**
   * Where the bot acts: the team of every message and click it hands on. Slack: the workspace its
   * tokens belong to. Discord: the server the adapter was told.
   */
  teamId: string;
  /** The app the bot belongs to: the app of every click it hands on. Discord: the application. */
  appId: string;
  /** The bot's own user. */
  botUserId: string;
};

/** Whether a connection that delivers events is up. */
export type ConnectionState = 'connected' | 'disconnected';

/** Why a connection is not up, as far as its adapter knows why. */
export type ConnectionWait =
  /** Few session starts are left: nothing is connected before `until`, in epoch milliseconds. */
  | { kind: 'session_starts'; until: number }
  /** The chat service cannot be reached, and the adapter keeps trying. */
  | { kind: 'unreachable' };

/** A connection that has ended for good: none is made again before a person has repaired something. */
export type ConnectionEnd = {
  /** The word of the adapter for why the connection ended. */
  reason: string;
  /**
   * What happened and what a person does about it: one English sentence of the adapter's own,
   * which holds no token and no id.
   */
  sentence: string;
};

/**
 * Where the clients of a chat service go in place of the real service. Production names none; a
 * test of the whole bridge names a stand-in on this machine.
 */
export type ChatOverrides = {
  /** A local stand-in for the Slack API. */
  slackApiUrl?: string;
  /**
   * The REST base of a local stand-in for Discord. The gateway is reached at the address that
   * stand-in hands out, as the real one is.
   */
  discordRestBaseUrl?: string;
};

/** What a connection is made with, beside the tokens. */
export type ChatHooks = {
  logger: Logger;
  /**
   * Receives every event the adapter hands on, whoever wrote it: authorization is left to the
   * core.
   */
  onInbound(inbound: Inbound): Promise<void>;
  /** Called when the connection state changes. */
  onConnection(state: ConnectionState): void;
  /**
   * Called when the connection says why it is not up, and with nothing when what it said last
   * holds no longer while it is still not up. Never called with the same thing twice in a row,
   * and not for a connection that comes up: `onConnection` says that. What it throws changes
   * nothing of what the connection does. See the top of this file for which connection says it.
   */
  onWait?(wait: ConnectionWait | undefined): void;
  /**
   * Called once when the connection has ended for good, after `onConnection` heard that it is
   * not connected. An end that comes while `start()` is under way rejects that start as well,
   * with the sentence of the end. See the top of this file for which connection says it.
   */
  onEnded?(end: ConnectionEnd): void;
  overrides?: ChatOverrides;
};

/**
 * One machine's connection to its chat service: the outbound port and the lifecycle, as the
 * adapter of either chat service offers them.
 */
export type ChatConnection = {
  /** Outbound operations. Usable before `start()` and after `stop()`. */
  chat: ChatPort;
  /**
   * Connect and report who the bot is. While the chat service cannot be reached it stays
   * pending. It rejects when a person has to repair something first, and when `stop()` is called
   * before it is done. It can be called once.
   */
  start(): Promise<ConnectedBot>;
  /** Close the connection for good. A `start()` that is under way rejects. Does nothing before `start()`. */
  stop(): Promise<void>;
};

/** What the daemon needs of the chat service of its machine. See the table at the top of this file. */
export type ChatService = {
  /** The name of the chat service: its section of `config.json`, and the word of a log line. */
  name: ChatServiceName;
  /** The chat profile the bridge writes for. */
  profile: ChatProfile;
  /** The name of the secrets file that holds the tokens, beside `config.json`. */
  secretsFile: string;
  /** The owner: the one person the bridge obeys, and the one it mentions. */
  ownerUserId: string;
  /**
   * The conversation in which the bridge speaks to the owner outside a task, where the
   * configuration names it. Undefined where it is the conversation the owner's first direct
   * message opens, which the bridge learns from that message.
   */
  ownerChannel: string | undefined;
  /**
   * The owner identity the bridge authorizes events by, for the bot that connected.
   * @throws when that bot is not the one the configuration names. The message is one fixed
   *   sentence that holds no id.
   */
  ownerOf(bot: ConnectedBot): OwnerIdentity;
  /**
   * What makes the connection, from the content of the secrets file (`loadSecrets` of
   * `secretsFile`). The adapter is loaded and made when the function it returns is called.
   * @param file The path the content was read from: an error names it.
   * @throws when the file does not set a variable the chat service needs, or sets it to nothing:
   *   `<file> does not set <variable>`. The first such variable is named.
   */
  connector(
    secrets: Readonly<Record<string, string>>,
    file: string,
  ): (hooks: ChatHooks) => Promise<ChatConnection>;
};

function required(secrets: Readonly<Record<string, string>>, name: string, file: string): string {
  const value = secrets[name];
  if (typeof value !== 'string' || value === '') throw new Error(`${file} does not set ${name}`);
  return value;
}

function slackOf(config: SlackConfig): ChatService {
  const { teamId, ownerUserId } = config.slack;
  return {
    name: 'slack',
    profile: slackProfile,
    secretsFile: SECRETS_FILES.slack,
    ownerUserId,
    ownerChannel: undefined,
    ownerOf(bot) {
      if (bot.teamId !== teamId) {
        throw new Error('the Slack tokens belong to another workspace than the configuration names');
      }
      return { teamId, ownerUserId, appId: bot.appId };
    },
    connector(secrets, file) {
      const botToken = required(secrets, SLACK_BOT_TOKEN, file);
      const appToken = required(secrets, SLACK_APP_TOKEN, file);
      return async ({ logger, onInbound, onConnection, overrides }) => {
        const { createSlackAdapter } = await import('./adapters/slack.ts');
        return createSlackAdapter({
          botToken,
          appToken,
          logger,
          ...(overrides?.slackApiUrl === undefined ? {} : { slackApiUrl: overrides.slackApiUrl }),
          onInbound,
          onConnection,
        });
      };
    },
  };
}

/**
 * The lines of the log in which the Discord adapter and its gateway client say what they hand on
 * through no callback (see the top of this file), each by its sentence.
 */
const DISCORD_LOG = Object.freeze({
  /** `adapters/discord.ts`: the connection ended for good. Its field `repair` says what a person does about it. */
  ended: 'discord: the connection has ended for good and is not made again',
  /** `adapters/discord.ts`: a question of the start could not be asked, and is asked again. */
  notAsked: 'discord: Discord could not be asked; the start goes on trying',
  /**
   * `adapters/discord-gateway-state.ts`: the gateway client waits before it identifies. The field
   * `waitMs` of either line says for how long, from the moment the line is said.
   */
  waits: Object.freeze([
    'discord gateway: too few session starts are left; waiting for the limit to reset',
    'discord gateway: session starts are running low; waiting before the Identify',
  ]),
  /** How every line of the gateway client begins. */
  gatewayClient: 'discord gateway: ',
});

/** What `chat.ts` says in the log itself when the listener for a wait throws. */
const WAIT_LISTENER_FAILED = 'discord: the callback for a wait of the connection failed';

/** What is read out of the log of the Discord adapter, for the connection this module makes of it. */
export type DiscordLog = {
  /** The logger the adapter is handed: every line goes on into the log as it was said. */
  logger: Logger;
  /** The connection is up. Whatever it waited for is over, and it says so by being up. */
  connected(): void;
  /** The connection was stopped. Nothing is said of a wait any more, and no time is counted. */
  stopped(): void;
  /**
   * The one sentence about an end of the connection: `happened`, and behind it what the adapter
   * told a person to do about the end, once its line about the end has said so. Until then it is
   * `happened` alone.
   */
  endSentence(happened: string): string;
};

/**
 * Read what the Discord adapter says in its log and through no callback, by the rules at the top
 * of this file, on the way into `logger`. The connection of Discord is made with it
 * (`ChatService.connector`).
 *
 * `onWait` hears why the connection is not up: that Discord cannot be reached when the adapter
 * says that a question of its start could not be asked, and the time the gateway client waits
 * until when it says that it waits before it identifies, which is the time the line is said
 * and the wait it names. When that time has come, `onWait` hears that nothing is waited for any
 * more: the gateway client goes on then, and says so in no line. Any other line of the gateway
 * client says that the client has gone on as well. `onWait` never hears the same thing twice in
 * a row, and nothing once the connection was stopped. What it throws is said in the log in one
 * fixed line, behind the line that was read, and changes nothing else. A line is read also when
 * the log fails to take it: that failure reaches whoever wrote the line, as it would without
 * the reading.
 *
 * @param clock Tells the time a wait is said at, and counts the time it names: the clock the
 *   adapter counts its own waits on. No timer of it is left once the connection is up, was
 *   stopped, or waits for nothing.
 */
export function readingDiscordLog(
  logger: Logger,
  onWait: (wait: ConnectionWait | undefined) => void,
  clock: Pick<Clock, 'now' | 'after'>,
): DiscordLog {
  /** What `onWait` heard last, as text; the empty text for nothing. */
  let heard = '';
  let repair: string | undefined;
  let stopped = false;
  /** Gives up the timer that counts the time of the wait that was said last, while one does. */
  let giveUp: (() => void) | undefined;

  /** Count the time of a wait no longer: something else has taken the place of that wait. */
  const stopCounting = (): void => {
    giveUp?.();
    giveUp = undefined;
  };

  /**
   * @param forMs For how long what is said holds, where it names a time: when that has passed,
   *   nothing is waited for any more.
   */
  const say = (wait: ConnectionWait | undefined, forMs?: number): void => {
    if (stopped) return;
    const text = wait === undefined ? '' : JSON.stringify(wait);
    if (text === heard) return;
    stopCounting();
    heard = text;
    if (forMs !== undefined) {
      giveUp = clock.after(forMs, () => {
        giveUp = undefined;
        say(undefined);
      });
    }
    try {
      onWait(wait);
    } catch {
      try {
        logger.error(WAIT_LISTENER_FAILED);
      } catch {
        // There is nowhere left to say it.
      }
    }
  };

  const read = (message: string, fields: Record<string, unknown> | undefined): void => {
    if (message === DISCORD_LOG.ended) {
      if (typeof fields?.repair === 'string' && fields.repair !== '') repair = fields.repair;
      return;
    }
    if (message === DISCORD_LOG.notAsked) {
      say({ kind: 'unreachable' });
      return;
    }
    if (!message.startsWith(DISCORD_LOG.gatewayClient)) return;
    const waitMs = DISCORD_LOG.waits.includes(message) ? fields?.waitMs : undefined;
    if (typeof waitMs === 'number' && Number.isFinite(waitMs) && waitMs >= 0) {
      say({ kind: 'session_starts', until: clock.now() + waitMs }, waitMs);
      return;
    }
    // The gateway client has gone on: what kept the connection waiting no longer does.
    say(undefined);
  };

  const line =
    (level: 'info' | 'warn' | 'error') =>
    (message: string, fields?: Record<string, unknown>): void => {
      try {
        logger[level](message, fields);
      } finally {
        // Read also when the log did not take the line: what the adapter said, it said.
        read(message, fields);
      }
    };

  return {
    logger: { info: line('info'), warn: line('warn'), error: line('error') },
    connected() {
      stopCounting();
      heard = '';
    },
    stopped() {
      stopCounting();
      stopped = true;
    },
    endSentence: (happened) => (repair === undefined ? happened : `${happened}: ${repair}`),
  };
}

function discordOf(config: DiscordConfig): ChatService {
  const { guildId, channelId, ownerUserId, applicationId } = config.discord;
  const ownerOf = (bot: ConnectedBot): OwnerIdentity => {
    if (bot.appId !== applicationId) {
      throw new Error('the Discord bot token belongs to another application than the configuration names');
    }
    return { teamId: guildId, ownerUserId, appId: applicationId };
  };
  return {
    name: 'discord',
    profile: discordProfile,
    secretsFile: SECRETS_FILES.discord,
    ownerUserId,
    ownerChannel: channelId,
    ownerOf,
    connector(secrets, file) {
      const token = required(secrets, DISCORD_BOT_TOKEN, file);
      return async ({ logger, onInbound, onConnection, onWait, onEnded, overrides }) => {
        const { createDiscordAdapter } = await import('./adapters/discord.ts');
        const { GatewayEndedError } = await import('./adapters/discord-gateway.ts');
        const { systemClock } = await import('./adapters/system.ts');
        // The clock the adapter counts its waits on, where it is handed none.
        const said = readingDiscordLog(logger, (wait) => onWait?.(wait), systemClock());
        const adapter = createDiscordAdapter({
          token: () => token,
          guildId,
          channelId,
          ownerUserId,
          logger: said.logger,
          ...(overrides?.discordRestBaseUrl === undefined
            ? {}
            : { restBaseUrl: overrides.discordRestBaseUrl }),
          onInbound,
          onConnection: (state) => {
            if (state === 'connected') said.connected();
            onConnection(state);
          },
          onEnded: (end) => {
            // The sentence a start that this end rejects is rejected with: what the gateway client
            // says of the end, and behind it what the adapter tells a person to do.
            const happened = new GatewayEndedError(end.reason, end.closeCode).message;
            onEnded?.({ reason: end.reason, sentence: said.endSentence(happened) });
          },
          // The same judgement as `ownerOf`, made before the gateway is connected: a start with
          // the token of another application spends no session start, however often it is made.
          judgeBot: (bot) => {
            ownerOf({ teamId: guildId, appId: bot.applicationId, botUserId: bot.botUserId });
          },
        });
        let started = false;
        return {
          chat: adapter.chat,
          async start() {
            started = true;
            const bot = await adapter.start();
            return { teamId: bot.guildId, appId: bot.applicationId, botUserId: bot.botUserId };
          },
          stop() {
            // A stop before the start does nothing: a connection that is started after it says
            // what it waits for.
            if (started) said.stopped();
            return adapter.stop();
          },
        };
      };
    },
  };
}

/**
 * The chat service of a machine, as its configuration names it. Nothing is read, loaded or
 * connected by this: it only says what the configuration says.
 */
export function chatOf(config: Config): ChatService {
  return 'discord' in config ? discordOf(config) : slackOf(config);
}
