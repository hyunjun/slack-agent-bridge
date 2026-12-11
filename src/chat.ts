/**
 * The chat services of one machine: what the configuration and the secrets files of the machine
 * make of each chat service the configuration names (`config.ts`), which is one, or both.
 *
 * This is the one module outside the adapters and the chat profiles that names a chat service
 * for the daemon. `chatsOf` turns a configuration into one value for each chat service it
 * names, `ChatService`, that holds everything the daemon needs of that chat service, and the
 * modules that put the daemon together (`app.ts`, `runtime.ts`) take it from here and name
 * none. They come in the order of `CHAT_SERVICES`, Slack first, and `chatOf` gives the first of
 * them, which is the only one on a machine of one chat service:
 *
 * |                                             | Slack                                                    | Discord                                             |
 * | ------------------------------------------- | -------------------------------------------------------- | --------------------------------------------------- |
 * | `name`                                      | `slack`                                                  | `discord`                                           |
 * | `shown`, the name as the owner reads it     | `Slack`                                                  | `Discord`                                           |
 * | `conversations`, where it acts              | none named: they are learned from its events             | `discord.channelId` alone, the machine channel      |
 * | `profile`, the chat profile                 | `slackProfile`                                           | `discordProfile`                                    |
 * | `secretsFile`, beside `config.json`         | `slack.env`: `SLACK_BOT_TOKEN` and `SLACK_APP_TOKEN`     | `discord.env`: `DISCORD_BOT_TOKEN`                  |
 * | `ownerUserId`                               | `slack.ownerUserId`                                      | `discord.ownerUserId`                               |
 * | `ownerChannel`                              | none: the conversation the owner's first direct message opens | `discord.channelId`, the machine channel       |
 * | the bot that connected is the configured one | when its workspace is `slack.teamId`                    | when its application is `discord.applicationId`     |
 * | the owner identity: workspace, owner, app   | `slack.teamId`, `slack.ownerUserId`, the app of the bot  | `discord.guildId`, `discord.ownerUserId`, `discord.applicationId` |
 * | `again`, what a try to connect again may cost | nothing, ever                                          | a session start, nothing, or the try is never made  |
 *
 * Whose a place is (`ownerOfPlace`): on a machine of several chat services every conversation
 * belongs to exactly one of them, and with it every message, thread and record that stands in
 * it. A place belongs to the chat service that names its conversation (`conversations`). Every
 * other place belongs to the first chat service that names none of its own, and to the first of
 * all where every one names its own. With Slack and Discord that is: the machine channel of the
 * configuration is Discord's, and every other place is Slack's. Nothing is read off the shape
 * of an id here. What the rule rests on, each adapter does by itself. The adapter of Discord
 * hands on no event of another channel than its machine channel and makes no request for a
 * place that is not below it. The adapter of Slack makes no request for a place whose channel
 * is not the id of a conversation of Slack, which begins with a letter, and an id of Discord
 * is digits. So nothing one chat service is asked to send can leave for a place of the other.
 *
 * The chat profile: the daemon names its chat profiles here and nowhere else, one for each chat
 * service, and everything behind `createRuntime` is handed the one of the chat service it
 * speaks for.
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
 * The tokens: this module reads no file. A machine reads the secrets file of each chat service
 * it is configured for and of no other: the caller loads `secretsFile` with `loadSecrets`,
 * under the rules of every secrets file (the owner's file, mode 600), and hands what it holds
 * to `connector`. A token goes from there to the adapter and nowhere else: into no environment
 * of any process, into no log line and into no error. An error of this module names a file and
 * a variable, or says in one fixed sentence that the bot is not the configured one.
 *
 * The adapter of a chat service is loaded when its connection is made, and only then: a machine
 * loads the adapter of each chat service it is configured for and nothing of one it is not, and
 * a module that asks this one for a chat profile or a name loads no client at all.
 *
 * What a connection says of itself, beside whether it is up (`onConnection`):
 *
 * - why it is not up (`onWait`), which only the connection of Discord says. Few session starts
 *   are left, and its gateway client does not identify before a time (`session_starts`). Or
 *   Discord cannot be reached, and the adapter goes on trying (`unreachable`): a question of
 *   the start got no answer, or an attempt to connect came to nothing, while the connection
 *   starts and after it has started. What it said holds until it says something else, and until
 *   it is connected: a connection that is up waits for nothing, and says so by being up. When
 *   the time it waits until has come, and when Discord has answered while nothing is connected
 *   yet, it says that it waits for nothing it knows of any more: the time it names is never one
 *   that has passed;
 * - that it has ended for good (`onEnded`), once, after it said that it is not connected: with
 *   the reason, and with one sentence that says what happened and what a person does about it.
 *   The sentence is the one a start that such an end rejects is rejected with. Of Discord it is
 *   the words of the gateway client for the end, and behind them the advice of the adapter. The
 *   connection of Slack ends for good for one reason: no socket is open, and Slack refuses the
 *   app-level token for the next one (`adapters/slack.ts`, "The connection");
 * - that it refuses to start (`onRefused`), which only the connection of Discord says, once,
 *   before its start rejects: with the word for what is wrong, and with one sentence that says
 *   it and what a person does about it. The sentence is the adapter's own for the reason
 *   (`StartRefusedError`), or this module's for a bot of another application than the
 *   configured one. It holds nothing Discord wrote: what Discord refused a question with stands
 *   in the error the start rejects with, and nowhere else. A start that ends over anything else
 *   says no such thing: one that was stopped, one whose connection ended for good, which
 *   `onEnded` says, and one that fails for a reason nobody has a sentence for.
 *
 * The connection of Slack says one of the three, the end. While Slack cannot be reached its
 * clients connect again by themselves, and nothing is said of that but that the connection is
 * not up; and a start of it that fails says why in its error alone.
 *
 * Each adapter says what it knows itself: the one of Discord what its connection is through the
 * one listener for its status (`DiscordStatus`), and that it refuses to start through the error
 * its start rejects with, which is this module's own where the start ends over its judgement of
 * the bot; the one of Slack that its connection has ended through its own hook for that. This
 * module hands that on, and reads nothing out of a log: the sentences of a log are the
 * adapter's to change.
 *
 * What a try may cost (`ChatService.again`): the daemon of a machine of several chat services
 * goes on without one that failed and tries it again by itself (`app.ts`). A try is a start of
 * that chat service, from its secrets file on, and what a start may cost is the chat service's
 * to say, by how the last start or connection failed (`ConnectionFailure`):
 *
 * - Slack: nothing (`free`), whatever failed. A start asks Slack over HTTP and opens a socket,
 *   and Slack counts neither.
 * - Discord: a start that reaches the gateway identifies, and Discord allows a bot a number of
 *   those a day (a session start). After a refusal of the start that came before the gateway
 *   was asked (a question over HTTP gave it, or the daemon could not use the secrets file), a
 *   try costs nothing: while the cause is there, the try is refused again in the same place.
 *   After an end the gateway gave, after the one refusal that comes behind an Identify
 *   (`other_bot`) and after a failure the connection had no word for, a try may spend a
 *   session start on a cause that is still there (`costs`): no question shows it repaired.
 *   After an end over a close code that only another version of the bridge mends
 *   (`close_code`), no try is made (`never`): nothing on this machine changes what Discord
 *   answers, and a deploy starts the daemon again.
 */

import type { DiscordAdapterOptions, DiscordStatus, StartRefusalReason } from './adapters/discord.ts';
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

/** A start the connection itself refuses: none can work before a person has repaired something. */
export type StartRefusal = {
  /** The word of the connection for what is wrong: small letters and underscores. */
  reason: string;
  /**
   * What is wrong and what a person does about it: one English sentence in fixed words of the
   * connection, which holds no token, no id and nothing the chat service wrote.
   */
  sentence: string;
};

/**
 * The words the connection of Discord has for why it refuses a start (`StartRefusal.reason`):
 * those of its adapter, and the one of this module for a bot that belongs to another application
 * than the configuration names.
 */
export type DiscordRefusalReason = StartRefusalReason | 'other_application';

/**
 * How a start or a connection of a chat service failed, as its connection said it: that it
 * ended for good, that it refused to start, or neither, where the connection had no word for
 * the failure.
 */
export type ConnectionFailure = { ended?: ConnectionEnd; refused?: StartRefusal };

/**
 * What a try to connect a chat service again may cost that chat service: nothing (`free`),
 * something the chat service counts and allows only so much of (`costs`), or the try is not to
 * be made at all (`never`). See "What a try may cost" at the top of this file.
 */
export type TryCost = 'free' | 'costs' | 'never';

/**
 * Where the clients of a chat service go in place of the real service, and what they wait by in
 * place of their own times. Production names none; a test of the whole bridge names a stand-in
 * on this machine, and the waits it would otherwise have to sit out.
 */
export type ChatOverrides = {
  /** A local stand-in for the Slack API. */
  slackApiUrl?: string;
  /**
   * The REST base of a local stand-in for Discord. The gateway is reached at the address that
   * stand-in hands out, as the real one is.
   */
  discordRestBaseUrl?: string;
  /**
   * Times of the gateway client of Discord in place of its defaults, as the adapter takes them
   * (`DiscordAdapterOptions.timing`): each one that is named stands in the place of the default,
   * and the others stay. A test names the waits between two attempts to connect and between
   * two Identifies, so that it does not sit out a time whose length shows nothing: they change
   * how long the connection waits, and nothing of what it does.
   */
  discordTiming?: DiscordAdapterOptions['timing'];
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
  /**
   * Called once when the connection refuses to start, before `start()` rejects over it. What it
   * throws changes nothing of that. See the top of this file for which connection says it.
   */
  onRefused?(refusal: StartRefusal): void;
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
   * pending. It rejects when a person has to repair something first, which `onRefused` or
   * `onEnded` has heard by then where the connection says such a thing, and when `stop()` is
   * called before it is done. It can be called once.
   */
  start(): Promise<ConnectedBot>;
  /** Close the connection for good. A `start()` that is under way rejects. Does nothing before `start()`. */
  stop(): Promise<void>;
};

/** What the daemon needs of one chat service of its machine. See the table at the top of this file. */
export type ChatService = {
  /** The name of the chat service: its section of `config.json`, and the word of a log line. */
  name: ChatServiceName;
  /** The name of the chat service as the owner reads it. */
  shown: string;
  /**
   * The conversations the chat service acts in, where the configuration names every one of
   * them: its adapter hands on no event of another conversation and makes no request for a
   * place outside them. Frozen. Undefined where the conversations are learned from the events
   * of the chat service.
   */
  conversations: readonly string[] | undefined;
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
  /**
   * What a try to connect this chat service again may cost it, after a start or a connection
   * of it failed in this way. Nothing is asked of anybody: the answer is read off the failure.
   */
  again(failure: ConnectionFailure): TryCost;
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
    shown: 'Slack',
    conversations: undefined,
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
      return async ({ logger, onInbound, onConnection, onEnded, overrides }) => {
        const { createSlackAdapter } = await import('./adapters/slack.ts');
        return createSlackAdapter({
          botToken,
          appToken,
          logger,
          ...(overrides?.slackApiUrl === undefined ? {} : { slackApiUrl: overrides.slackApiUrl }),
          onInbound,
          onConnection,
          // The end as the adapter says it: its word for the reason, and its sentence.
          onEnded: ({ reason, sentence }) => onEnded?.({ reason, sentence }),
        });
      };
    },
    again: () => 'free',
  };
}

/** The end of the gateway of Discord after which no try is made: only another version of the bridge mends it. */
const NEVER_TRIED_AGAIN: Extract<DiscordStatus, { state: 'ended' }>['reason'] = 'close_code';

/** The refusal of a start of Discord that comes behind an Identify: the start had spent a session start. */
const REFUSED_BEHIND_AN_IDENTIFY: StartRefusalReason = 'other_bot';

/** What `ownerOf` says of a bot of Discord that belongs to another application than the configured one. */
const OTHER_APPLICATION = 'the Discord bot token belongs to another application than the configuration names';

/** What a person does about that, as a start that is refused over it says behind the sentence. */
const OTHER_APPLICATION_REPAIR =
  'give the bridge the token of the application the configuration names, or name the application of the token in the configuration';

/** What `chat.ts` says in the log itself when the hook for a refused start throws. */
const REFUSAL_HOOK_FAILED = 'discord: the callback for a refused start failed';

/**
 * What the hooks of a connection hear of the statuses the Discord adapter says, by the rules at
 * the top of this file. The function this returns is the one listener of the adapter.
 *
 * `onConnection` hears `connected` for the status of that name and `disconnected` for the first
 * status after it that is another, never the same twice in a row; the connection starts out as
 * disconnected. `onWait` hears why the connection is not up: the time of a status that waits
 * for session starts, that Discord cannot be reached, and nothing for a status that is only
 * connecting, never the same twice in a row and nothing for a connection that is up. `onEnded`
 * hears the end, after `onConnection` heard that the connection is gone.
 *
 * Every hook hears what is its to hear of a status, also when one before it throws. The first
 * thing a hook throws goes on to the adapter, which says in its log that its listener failed.
 */
function hearing(
  hooks: Pick<ChatHooks, 'onConnection' | 'onWait' | 'onEnded'>,
): (status: DiscordStatus) => void {
  let up = false;
  /** What `onWait` heard last, as text; the empty text for nothing. */
  let heard = '';

  /** What a status says of why the connection is not up. Undefined for one that says nothing of it. */
  const waitOf = (status: DiscordStatus): ConnectionWait | undefined => {
    if (status.state === 'waiting') return { kind: 'session_starts', until: status.until };
    return status.state === 'unreachable' ? { kind: 'unreachable' } : undefined;
  };

  return (status) => {
    /** What the hooks are told of this status, in this order. */
    const told: (() => void)[] = [];
    const isUp = status.state === 'connected';
    if (isUp !== up) {
      up = isUp;
      told.push(() => hooks.onConnection(isUp ? 'connected' : 'disconnected'));
    }
    if (status.state === 'ended') {
      const { reason, sentence } = status;
      told.push(() => hooks.onEnded?.({ reason, sentence }));
    } else if (isUp) {
      // A connection that is up waits for nothing, and says so by being up.
      heard = '';
    } else {
      const wait = waitOf(status);
      const text = wait === undefined ? '' : JSON.stringify(wait);
      if (text !== heard) {
        heard = text;
        told.push(() => hooks.onWait?.(wait));
      }
    }
    let failed = false;
    let thrown: unknown;
    for (const tell of told) {
      try {
        tell();
      } catch (error) {
        if (!failed) thrown = error;
        failed = true;
      }
    }
    if (failed) throw thrown;
  };
}

function discordOf(config: DiscordConfig): ChatService {
  const { guildId, channelId, ownerUserId, applicationId } = config.discord;
  const ownerOf = (bot: ConnectedBot): OwnerIdentity => {
    if (bot.appId !== applicationId) throw new Error(OTHER_APPLICATION);
    return { teamId: guildId, ownerUserId, appId: applicationId };
  };
  return {
    name: 'discord',
    shown: 'Discord',
    conversations: Object.freeze([channelId]),
    profile: discordProfile,
    secretsFile: SECRETS_FILES.discord,
    ownerUserId,
    ownerChannel: channelId,
    ownerOf,
    connector(secrets, file) {
      const token = required(secrets, DISCORD_BOT_TOKEN, file);
      return async ({ logger, onInbound, onConnection, onWait, onEnded, onRefused, overrides }) => {
        const { createDiscordAdapter, StartRefusedError } = await import('./adapters/discord.ts');
        /** What the judgement of the bot threw, once it has refused one. */
        let notTheConfiguredOne: unknown;
        const adapter = createDiscordAdapter({
          token: () => token,
          guildId,
          channelId,
          ownerUserId,
          logger,
          ...(overrides?.discordRestBaseUrl === undefined
            ? {}
            : { restBaseUrl: overrides.discordRestBaseUrl }),
          ...(overrides?.discordTiming === undefined ? {} : { timing: overrides.discordTiming }),
          onInbound,
          onStatus: hearing({ onConnection, onWait, onEnded }),
          // The same judgement as `ownerOf`, made before the gateway is connected: a start with
          // the token of another application spends no session start, however often it is made.
          judgeBot: (bot) => {
            try {
              ownerOf({ teamId: guildId, appId: bot.applicationId, botUserId: bot.botUserId });
            } catch (error) {
              notTheConfiguredOne = error;
              throw error;
            }
          },
        });

        /** What the connection says of an error its start rejected with, where it is a refusal. */
        const refusalOf = (error: unknown): StartRefusal | undefined => {
          if (error instanceof StartRefusedError) return { reason: error.reason, sentence: error.sentence };
          if (notTheConfiguredOne === undefined || error !== notTheConfiguredOne) return undefined;
          const reason: DiscordRefusalReason = 'other_application';
          return { reason, sentence: `${OTHER_APPLICATION}: ${OTHER_APPLICATION_REPAIR}` };
        };

        /** Tell the hook of a refused start. What it throws is said in the log in one fixed line. */
        const refused = (refusal: StartRefusal): void => {
          try {
            onRefused?.(refusal);
          } catch {
            try {
              logger.error(REFUSAL_HOOK_FAILED);
            } catch {
              // There is nowhere left to say it.
            }
          }
        };

        return {
          chat: adapter.chat,
          async start() {
            try {
              const bot = await adapter.start();
              return { teamId: bot.guildId, appId: bot.applicationId, botUserId: bot.botUserId };
            } catch (error) {
              const refusal = refusalOf(error);
              if (refusal !== undefined) refused(refusal);
              throw error;
            }
          },
          stop: () => adapter.stop(),
        };
      };
    },
    again({ ended, refused }) {
      if (ended !== undefined) return ended.reason === NEVER_TRIED_AGAIN ? 'never' : 'costs';
      // A failure the connection had no word for: nothing says that the gateway was not asked.
      if (refused === undefined) return 'costs';
      return refused.reason === REFUSED_BEHIND_AN_IDENTIFY ? 'costs' : 'free';
    },
  };
}

/**
 * The first chat service of a machine (`chatsOf`): the one its configuration names, and Slack
 * where it names both. Nothing is read, loaded or connected by this: it only says what the
 * configuration says.
 */
export function chatOf(config: Config): ChatService {
  return 'slack' in config ? slackOf(config) : discordOf(config);
}

/**
 * The chat services of a machine, as its configuration names them: Slack first, then Discord,
 * each where the configuration holds its section. The list is the caller's own. Nothing is
 * read, loaded or connected by this: it only says what the configuration says.
 */
export function chatsOf(config: Config): ChatService[] {
  return [
    ...('slack' in config ? [slackOf(config)] : []),
    ...('discord' in config ? [discordOf(config)] : []),
  ];
}

/**
 * Whose a place is on a machine of the chat services `services`: what it returns answers, for
 * the conversation of a place, with the one chat service the place belongs to.
 *
 * A place belongs to the chat service that names its conversation
 * (`ChatService.conversations`), and to the first of them where several name it. Every other
 * place belongs to the first chat service that names none of its own, and to the first of all
 * where every one names its own. So every place has exactly one chat service, whatever is asked
 * for, and the answer is one of `services`, the object itself.
 *
 * @throws when `services` is empty: a machine has at least one chat service.
 */
export function ownerOfPlace(services: readonly ChatService[]): (channel: string) => ChatService {
  const [first] = services;
  if (first === undefined) throw new Error('a machine has at least one chat service');
  const named = new Map<string, ChatService>();
  for (const service of services) {
    for (const conversation of service.conversations ?? []) {
      if (!named.has(conversation)) named.set(conversation, service);
    }
  }
  const rest = services.find((service) => service.conversations === undefined) ?? first;
  return (channel) => named.get(channel) ?? rest;
}
