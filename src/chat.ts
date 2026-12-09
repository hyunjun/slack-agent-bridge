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
 */

import type { ChatServiceName, Config, DiscordConfig, SlackConfig } from './config.ts';
import type { OwnerIdentity } from './core/authz.ts';
import { type ChatProfile, slackProfile } from './core/profile.ts';
import { discordProfile } from './core/profile-discord.ts';
import type { Inbound } from './core/types.ts';
import type { ChatPort, Logger } from './ports.ts';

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
      return async ({ logger, onInbound, onConnection, overrides }) => {
        const { createDiscordAdapter } = await import('./adapters/discord.ts');
        const adapter = createDiscordAdapter({
          token: () => token,
          guildId,
          channelId,
          ownerUserId,
          logger,
          ...(overrides?.discordRestBaseUrl === undefined
            ? {}
            : { restBaseUrl: overrides.discordRestBaseUrl }),
          onInbound,
          onConnection,
          // The same judgement as `ownerOf`, made before the gateway is connected: a start with
          // the token of another application spends no session start, however often it is made.
          judgeBot: (bot) => {
            ownerOf({ teamId: guildId, appId: bot.applicationId, botUserId: bot.botUserId });
          },
        });
        return {
          chat: adapter.chat,
          async start() {
            const bot = await adapter.start();
            return { teamId: bot.guildId, appId: bot.applicationId, botUserId: bot.botUserId };
          },
          stop: () => adapter.stop(),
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
