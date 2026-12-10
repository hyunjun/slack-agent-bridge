/**
 * The dialect of Discord for the scenario harness (`harness.ts`, "The chat service"): what the
 * world of a scenario is made of when its machine is configured for Discord. It runs in process,
 * without a server.
 *
 * Nothing here has met Discord. The dialect puts the real conversions of the Discord adapter
 * between the real runtime and the stand-in's model of the owner's server
 * (`fake-discord-world.ts`): what holds here says that the bridge, the conversions and the
 * stand-in read the documentation alike.
 *
 * ## What comes in
 *
 * A person is a member of the stand-in's server, and what a person does is done in its model
 * with the model's own builders (`Person` of `fake-discord-world.ts`): it comes back as the
 * dispatch Discord's gateway sends for it, with the model's ids and its rules for threads,
 * mentions and clicks. Every dispatch that a session with the intents of the adapter receives is
 * read by `readDispatch` of `discord-text.ts` with what an adapter knows: the server, the
 * machine's channel, the bot and its application, and what the adapter's own memory holds
 * (`discord-known.ts`): which channels are threads below the machine's channel, who wrote the
 * messages it handed on, the first line of a message at the top, the bot's own role and the
 * roles of other bots. What the conversion answers with is done as the adapter does it: a
 * message and a click are handed to the bridge, what is to be remembered, learned or forgotten
 * is, and a channel that is not known is looked up in the model, which is what Discord would
 * answer.
 *
 * - `dm` writes at the top of the machine's channel, where a task is started. A reply is written
 *   in the thread of the message it answers, which is a channel of its own on Discord: the
 *   person starts that thread when the message has none.
 * - A deed the conversion makes nothing of is kept: the action throws (`world.unheard`), with
 *   the word of the conversion for why.
 * - The memory is that of one process. A new process of the bridge starts with an empty one and
 *   is sent the server once more (GUILD_CREATE), which lists the open threads and the roles. So
 *   a deletion of a message that an earlier process handed on names no user: the bridge is
 *   handed it all the same, and lets it take back the message while it still waits.
 * - A click is made on the button as the model holds it, by the `custom_id` the outbound
 *   conversion wrote, and comes back through the inbound conversion. A click that comes back
 *   with another action id or value than its button has is a mishap of the scenario.
 * - The owner in the channel of another machine (`world.outsider`) does nothing in the machine's
 *   own channel: there the same user is the owner.
 *
 * ## What goes out
 *
 * The bridge talks to a `FakeChat` under the chat profile, for the owner and in the one place
 * that `chatOf` of `chat.ts` reads out of the configuration of the machine, with the judge of
 * Discord (`discord-safety.ts`). A message is named as the adapter names it
 * (`discord-place.ts`): by its id at the top of the machine's channel, and by the id of its
 * thread, a colon and its id in a thread. The ids are the model's: they count upwards and hold
 * no time, and every new message a person wrote says when it was sent (`sentAt`).
 *
 * Every call the fake carried out is then made of Discord as the adapter makes it: the request
 * is built by `discord-body.ts`, and the model is sent it. A post or a file for a thread the
 * adapter has not learned starts that thread from the message of its id first, under the first
 * line of that message. What goes wrong on the way is held against the bridge
 * (`DiscordSide.problems`), and the scenario does not end clean:
 *
 * - the conversion refuses what the fake took: the chat profile let something through that the
 *   layout of a card, or Discord's own sizes, do not take;
 * - the body lets Discord find mentions by itself, or lists somebody to notify who is not the
 *   owner;
 * - the model, which keeps Discord's sizes and rules as a reading of the documentation of its
 *   own, refuses the request;
 * - the model finds other mentions in the message than the harness shows: a message that is
 *   written to mention the owner (`Seen.mentionsOwner`) notifies the owner and nobody else, and
 *   every other message nobody.
 *
 * The dispatches Discord sends for what the bridge did come back to the bridge when the answer
 * to the call is back, as the events of Slack do: its own messages, edits and files, the thread
 * it started and the notice of that thread.
 *
 * Whom a message notifies is asked of the message Discord holds, and when is asked of nobody:
 * no page says whether a mention that an edit adds to a message notifies. documented:
 * resources/message (Edit Message): an edit rebuilds whom the message mentions; (Allowed
 * Mentions Object): the field decides "whether users will receive notifications when you
 * include mentions in the message content". recalled, to be measured: a client of Discord
 * notifies for a mention when its message arrives, and not when an edit adds one. guess: so it
 * is taken here, which is the reading that is harder on the bridge. The owner counts as notified
 * of a message that was posted with the mention, and of no other (`Dialect.editsNotify`).
 *
 * ## What is not played
 *
 * The shell of the adapter: the gateway and REST clients, the questions of a start, the
 * acknowledgement of a click (a click is handed on as if Discord had taken it), dispatches that
 * wait for the lookup of their channel, and the opening of an archived thread. The contract and
 * end-to-end tests hold those. `clickStale` is not played either: the model makes no click on a
 * button a message does not show. A message that a scenario plants in the fake chat alone
 * (`world.chat.userMessage`) is not in the model, and neither is a deletion behind the bridge's
 * back (`world.chat.deleteMessage`).
 *
 * ## A thread whose first message was deleted
 *
 * documented: topics/threads: a thread stays when the message it was started from is deleted.
 * So the fake chat of this dialect is told that a thread outlives its first message
 * (`FakeChat.threadsOutliveFirstMessage`): a thread that holds something takes what the bridge
 * posts into it as before, and the task in it goes on. A thread that holds nothing was never
 * started on Discord, and none can be started from a message that is deleted: the adapter
 * answers such a post with `gone` (the unknown message of Start Thread from Message, 10008),
 * and so does the fake chat.
 */

import {
  type Body,
  postRequest,
  reactRequest,
  type Sender,
  updateRequest,
  uploadRequest,
} from '../../src/adapters/discord-body.ts';
import { createMemory, threadNameOf, UNNAMED_THREAD } from '../../src/adapters/discord-known.ts';
import { nameMessage } from '../../src/adapters/discord-place.ts';
import { type Known, readChannel, readDispatch } from '../../src/adapters/discord-text.ts';
import { chatOf } from '../../src/chat.ts';
import { CHAT_SERVICES, parseConfig } from '../../src/config.ts';
import type { Inbound, InboundAction, InboundMessage, MessageRef, Outgoing } from '../../src/core/types.ts';
import { discordSafety } from '../fakes/discord-safety.ts';
import { type ChatCall, FakeChat } from '../fakes/fake-chat.ts';
import { DiscordRefusal, INTENT, IDS as SERVER } from '../fakes/fake-discord-protocol.ts';
import {
  DiscordWorld,
  type FakeMessage,
  interactiveComponents,
  type Person as Member,
} from '../fakes/fake-discord-world.ts';
import type { Actor, Dialect, Heard, Identity, Seen, WorldOptions } from './harness.ts';

/**
 * The events a session of the adapter is sent: those of the intents it asks for
 * (`DISCORD_INTENTS` of `adapters/discord.ts`, which a test of the dialect holds this to), and
 * the ones that need none.
 */
export const ADAPTER_INTENTS = INTENT.GUILDS | INTENT.GUILD_MESSAGES | INTENT.MESSAGE_CONTENT;

/**
 * How long Discord keeps a thread open that nobody writes in, as the adapter asks for it when it
 * starts one: the longest time Discord offers, in minutes.
 */
const THREAD_KEPT_MINUTES = 10_080;

/** One dispatch of the gateway: its name and its data. */
type Dispatch = { t: string; d: unknown };

/** What the adapter makes of one dispatch: what is for the bridge, and the word for why nothing is. */
type Taken = { inbound: Inbound[]; reason: string | undefined };

/** Something the bridge sent that Discord would not have taken as it was meant. */
class Amiss extends Error {}

function amiss(what: string): never {
  throw new Amiss(what);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A list of ids for a sentence: `nobody` for an empty one. */
function listed(ids: readonly string[]): string {
  return ids.length === 0 ? 'nobody' : ids.join(', ');
}

/** The id of a message, as the last part of its name: the name is the id alone, or the id of its thread, a colon and the id. */
function messageIdOf(ref: MessageRef): string {
  return ref.ts.split(':').at(-1) ?? '';
}

/**
 * The dialect of Discord for a world with these options.
 * @throws for an option that only a machine of Slack has.
 */
export function discordDialect(options: WorldOptions): Dialect {
  if (options.connectedTeamId !== undefined) {
    throw new Error(
      'createWorld: connectedTeamId is for a machine of Slack. The connection of Discord reports the server it was told; a bot of another application is played with bot.appId.',
    );
  }
  if (options.bot?.userId !== undefined && options.bot.userId !== SERVER.bot) {
    throw new Error("createWorld: under Discord the bot is the one of the stand-in's server");
  }
  const bot = {
    teamId: SERVER.guild,
    appId: options.bot?.appId ?? SERVER.application,
    botUserId: SERVER.bot,
  };

  return {
    name: 'discord',
    section: {
      discord: {
        guildId: SERVER.guild,
        channelId: SERVER.channel,
        ownerUserId: SERVER.owner,
        applicationId: SERVER.application,
      },
    },
    parse: (json, home) => parseConfig(json, { home }, CHAT_SERVICES),
    bot,
    ownerChannel: SERVER.channel,
    editsNotify: false,
    cast: {
      owner: { userId: SERVER.owner, teamId: SERVER.guild, dmChannel: SERVER.channel },
      stranger: { userId: SERVER.stranger, teamId: SERVER.guild },
      outsider: { userId: SERVER.owner, teamId: SERVER.guild, dmChannel: SERVER.otherChannel },
      bot: { userId: SERVER.otherBot, teamId: SERVER.guild, botId: SERVER.otherBot },
    },

    stage(clock, config, backstage) {
      // The chat profile, the owner and the place of the bridge outside a task, as the daemon has them.
      const service = chatOf(config);
      if (service.ownerChannel === undefined) {
        throw new Error('harness: the configuration names no machine channel');
      }
      const machine: string = service.ownerChannel;
      const owner = service.ownerUserId;
      const sender: Sender = { channelId: machine, ownerUserId: owner };
      const model = new DiscordWorld({ now: () => clock.now() });

      /** The name of a message with this id, at the top of a channel or in the thread `threadId`. */
      function nameOf(messageId: string, threadId: string | undefined): string {
        const named = nameMessage(machine, { messageId, threadId });
        if (named === undefined) throw new Error('harness: a message of the stand-in cannot be named');
        return named.ref.ts;
      }

      const chat = new FakeChat(
        clock,
        owner,
        service.profile,
        discordSafety,
        (channel) => channel === machine,
        (to) => nameOf(model.nextId(), to.threadTs),
      );
      // A thread of Discord is a channel of its own, and stays when its first message is deleted.
      chat.threadsOutliveFirstMessage = true;

      /** What Discord would not have taken as it was meant, oldest first. */
      const problems: string[] = [];

      /** The dispatches the model has produced and nobody has taken yet, in order. */
      const sentByDiscord: Dispatch[] = [];
      model.onEvent((event) => {
        const d = event.for(ADAPTER_INTENTS);
        if (d !== undefined) sentByDiscord.push({ t: event.t, d });
      });

      // --------------------------------------------------------------------- what the adapter knows

      /** What the adapter of the process that is up remembers. A new process starts with nothing. */
      let memory = createMemory();
      const known: Known = {
        guildId: SERVER.guild,
        channelId: machine,
        botUserId: bot.botUserId,
        applicationId: bot.appId,
        get botRoleId() {
          return memory.botRole();
        },
        isOtherBotRole: (id) => memory.isOtherBotRole(id),
        standingOf: (id) => memory.standingOf(id),
        authorOf: (ref) => memory.authorOf(ref),
      };

      /** Ask Discord what a channel is, and learn it. False when the model has no such channel. */
      function lookUp(channelId: string): boolean {
        const channel = model.channels.get(channelId);
        if (channel === undefined || channel.deleted) return false;
        const outcome = readChannel(model.channelWithMember(channel), known);
        if (outcome.kind !== 'channel' || outcome.channelId !== channelId) return false;
        memory.learn(channelId, outcome.standing);
        return true;
      }

      /** Do what one dispatch comes to, as the adapter does it, and say what of it is for the bridge. */
      function take(dispatch: Dispatch, lookedUp = false): Taken {
        const taken: Taken = { inbound: [], reason: undefined };
        for (const outcome of readDispatch(dispatch.t, dispatch.d, known)) {
          switch (outcome.kind) {
            case 'message': {
              const { message } = outcome;
              const plain = message.subtype === undefined || message.subtype === 'message_changed';
              // The first line of a message at the top is what its thread is called.
              if (message.threadTs === undefined && message.botId === undefined && plain) {
                memory.rememberFirstLine(message.ref.ts, message.text);
              }
              taken.inbound.push(message);
              break;
            }
            case 'click':
              taken.inbound.push(outcome.action);
              break;
            case 'remember':
              memory.rememberAuthor(outcome.ref, outcome.userId);
              break;
            case 'lookup':
              // The channel is looked up once, and the dispatch is read again.
              if (!lookedUp && lookUp(outcome.channelId)) return take(dispatch, true);
              taken.reason = 'unknown_channel';
              break;
            case 'channel':
              memory.learn(outcome.channelId, outcome.standing);
              break;
            case 'forget':
              memory.forget(outcome.channelId);
              break;
            case 'bot_role':
              memory.setBotRole(outcome.roleId);
              break;
            case 'other_bot_role':
              memory.learnOtherBotRole(outcome.roleId, outcome.is);
              break;
            case 'nothing':
              taken.reason = outcome.reason;
              break;
          }
        }
        return taken;
      }

      /** The dispatches Discord has sent since the last look. */
      function sentSince(): Dispatch[] {
        return sentByDiscord.splice(0);
      }

      /**
       * What the adapter makes of the dispatches of one deed of a person. The deed itself is the
       * last dispatch named `t`; what the others come to stands beside it.
       */
      function hear<Event extends InboundMessage | InboundAction>(
        t: string,
        kind: Event['kind'],
      ): Heard<Event> {
        const dispatches = sentSince();
        const about = dispatches.findLast((dispatch) => dispatch.t === t);
        const beside: Inbound[] = [];
        let event: Event | undefined;
        // Discord sends this bot nothing for a deed it has no intent for.
        let kept = 'not_sent';
        for (const dispatch of dispatches) {
          const taken = take(dispatch);
          for (const inbound of taken.inbound) {
            if (dispatch === about && event === undefined && inbound.kind === kind) event = inbound as Event;
            else beside.push(inbound);
          }
          if (dispatch === about) kept = taken.reason ?? 'other_event';
        }
        return event === undefined ? { kept, beside } : { event, beside };
      }

      // --------------------------------------------------------------------- what the bridge sends

      /**
       * Make sure that a post can go into the thread with this id, as the adapter does: a thread it
       * has not learned is started from the message of that id in the machine's channel, under the
       * first line of that message, or looked up when Discord has it already.
       */
      function reach(threadId: string): void {
        if (memory.standingOf(threadId) === 'thread') return;
        if (!model.channels.has(threadId)) {
          model.startThreadFromMessage(machine, threadId, model.bot, {
            name: memory.threadNameFor(threadId),
            auto_archive_duration: THREAD_KEPT_MINUTES,
          });
        }
        if (!lookUp(threadId) || memory.standingOf(threadId) !== 'thread') {
          amiss('the thread is not below the machine channel');
        }
      }

      /** What a body says of who may be notified that it must not say; undefined when it says nothing of the kind. */
      function wronglyNotifying(body: Body): string | undefined {
        const allowed: unknown = body.allowed_mentions;
        if (!isRecord(allowed)) return 'the body does not say who may be notified';
        const { parse, users, ...more } = allowed;
        if (!Array.isArray(parse) || parse.length > 0 || Object.keys(more).length > 0) {
          return 'the body lets Discord find whom to notify by itself';
        }
        if (users === undefined) return undefined;
        const onlyTheOwner = Array.isArray(users) && users.length === 1 && users[0] === owner;
        return onlyTheOwner ? undefined : 'the body lists somebody to notify who is not the owner';
      }

      /**
       * Hold what Discord makes of a message against what the harness shows of it: a message that
       * is written to mention the owner notifies the owner and nobody else, any other nobody.
       */
      function judgeNotified(held: FakeMessage, content: Outgoing | undefined): void {
        const meant = content !== undefined && backstage.mentionsOwner(content) ? [owner] : [];
        const notified = [
          ...held.mentions,
          ...held.mentionRoles,
          ...(held.mentionEveryone ? ['everyone'] : []),
        ];
        if (notified.join(' ') !== meant.join(' ')) {
          amiss(
            `Discord would notify ${listed(notified)}, and the message is written to notify ${listed(meant)}`,
          );
        }
      }

      /** Hold a body against the rule that it names at most the owner. */
      function judgeBody(body: Body): void {
        const wrong = wronglyNotifying(body);
        if (wrong !== undefined) amiss(wrong);
      }

      /**
       * Make of Discord what the fake chat has just carried out, and answer with what happens when
       * the answer to that call is back: the dispatches Discord sent for it reach the bridge. What
       * goes wrong on the way is written down for the end of the scenario.
       */
      function sendOn(call: ChatCall | undefined, request: () => void): () => void {
        // A call the fake refused never reached Discord.
        if (call === undefined || (call.error !== undefined && !call.answerLost)) return () => {};
        try {
          request();
        } catch (error) {
          let what = `the stand-in could not be sent it (${error instanceof Error ? error.message : String(error)})`;
          if (error instanceof Amiss) what = error.message;
          else if (error instanceof DiscordRefusal) {
            const where = error.body.errors === undefined ? '' : ` at ${JSON.stringify(error.body.errors)}`;
            what = `Discord refuses the request with ${error.code}, ${error.message}${where}`;
          }
          problems.push(`FakeChat ${call.method} #${call.seq}: ${what}`);
        }
        const dispatches = sentSince();
        return () => {
          if (!backstage.up()) return;
          for (const dispatch of dispatches) {
            for (const inbound of take(dispatch).inbound) backstage.echo(inbound);
          }
        };
      }

      // --------------------------------------------------------------------- people

      /** The member of the server a person of the scenario is. One the model does not know joins. */
      function memberOf(name: string, who: Identity): Member {
        if (who.teamId !== SERVER.guild) {
          throw new Error(`${name}: the stand-in of Discord has one server, and nobody writes in another`);
        }
        if (who.botAppId !== undefined || who.clickAppId !== undefined) {
          throw new Error(
            `${name}: botAppId and clickAppId cannot be played under Discord, which sends a click to the application whose bot wrote the message`,
          );
        }
        if (model.users.has(who.userId)) return model.person(who.userId);
        return model.addMember({ id: who.userId, username: name, bot: who.botId !== undefined });
      }

      function actor(name: string, who: Identity): Actor {
        const member = memberOf(name, who);
        const home = who.dmChannel ?? machine;
        if (!model.channels.has(home)) throw new Error(`${name}: the server has no channel ${home}`);
        // The owner whose place is another channel: in the machine's channel the same user is the owner.
        const outside = who.userId === owner && home !== machine;
        const stayOutside = (channel: string): void => {
          if (outside && channel === machine) {
            throw new Error(
              `${name}: under Discord this is the owner outside the machine's channel; in it the same user is the owner`,
            );
          }
        };

        return {
          userId: who.userId,
          teamId: who.teamId,
          dmChannel: home,

          write(where, text, files) {
            stayOutside(where.channel);
            if (!model.channels.has(where.channel)) {
              throw new Error(`${name}: the server has no channel ${where.channel}`);
            }
            const threadId = where.threadTs;
            if (threadId !== undefined && !model.channels.has(threadId)) {
              // The message has no thread yet: whoever answers it in a thread starts one.
              member.startThread(
                threadId,
                threadNameOf(model.message(threadId)?.content ?? '') ?? UNNAMED_THREAD,
              );
            }
            const attached = Array.from({ length: files }, (_, index) => ({
              name: `attachment-${index + 1}.txt`,
              data: 'a file of the scenario\n',
            }));
            const written = member.post(threadId ?? where.channel, text, { files: attached });
            const ref = chat.userMessage(where, text, nameOf(written.id, threadId));
            return { ref, ...hear<InboundMessage>('MESSAGE_CREATE', 'message') };
          },

          edit(note, text) {
            member.edit(messageIdOf(note.ref), text);
            return hear<InboundMessage>('MESSAGE_UPDATE', 'message');
          },

          preview(note) {
            // Discord changes the message by itself, and nobody edited it.
            model.amend(messageIdOf(note.ref), {
              embeds: [{ type: 'link', url: 'https://example.invalid/page', title: 'A page' }],
            });
            return hear<InboundMessage>('MESSAGE_UPDATE', 'message');
          },

          delete(note) {
            chat.deleteMessage(note.ref);
            member.remove(messageIdOf(note.ref));
            return hear<InboundMessage>('MESSAGE_DELETE', 'message');
          },

          press(on, button, stale) {
            stayOutside(on.channel);
            if (stale) {
              throw new Error(
                `${name}: clickStale is not played under Discord: the stand-in makes no click on a button a message does not show`,
              );
            }
            // The button stands on Discord's message where it stands on the card.
            const place = chat.buttons(on).findIndex((each) => each.actionId === button.actionId);
            const held = interactiveComponents(model.message(messageIdOf(on))?.components)[place];
            const customId: unknown = held?.custom_id;
            if (typeof customId !== 'string') {
              throw new Error(
                `${name}: Discord holds no button "${button.label}" on the message at ${on.ts}`,
              );
            }
            member.click(messageIdOf(on), customId);
            const heard = hear<InboundAction>('INTERACTION_CREATE', 'action');
            if (
              heard.event !== undefined &&
              (heard.event.actionId !== button.actionId || heard.event.value !== button.value)
            ) {
              backstage.mishap(
                `harness: the click on "${button.label}" came back as the action ${heard.event.actionId}, which is not that button`,
              );
            }
            return heard;
          },
        };
      }

      // --------------------------------------------------------------------- the play

      return {
        chat,

        post(to, message) {
          const call = chat.calls('post').at(-1);
          return sendOn(call, () => {
            const request = postRequest(sender, to, message);
            if (!request.ok) amiss(`the adapter would refuse the message: ${request.reason}`);
            judgeBody(request.body);
            if (request.threadId !== undefined) reach(request.threadId);
            // The fake has named the message. Discord holds it under the id that name ends in, and
            // the adapter names the message Discord answers with as the fake did.
            const made = call?.ref ?? { channel: '', ts: '' };
            const id = messageIdOf(made);
            const named = nameMessage(machine, { messageId: id, threadId: request.threadId })?.ref;
            if (named?.channel !== made.channel || named.ts !== made.ts) {
              amiss('the message stands under another name than the adapter gives it');
            }
            judgeNotified(
              model.createMessage(request.channelId, model.bot, request.body, [], { id }),
              message,
            );
          });
        },

        update(ref, message) {
          return sendOn(chat.calls('update').at(-1), () => {
            const request = updateRequest(sender, ref, message);
            if (!request.ok) amiss(`the adapter would refuse the message: ${request.reason}`);
            judgeBody(request.body);
            const { channelId, messageId, body } = request;
            judgeNotified(model.editMessage(channelId, messageId, model.bot, body), message);
          });
        },

        react(ref, emoji) {
          return sendOn(chat.calls('react').at(-1), () => {
            const request = reactRequest(sender, ref, emoji);
            if (!request.ok) amiss(`the adapter would refuse the reaction: ${request.reason}`);
            model.react(request.channelId, request.messageId, request.emoji, model.bot, true);
          });
        },

        upload(to, shared) {
          return sendOn(chat.calls('upload').at(-1), () => {
            const request = uploadRequest(sender, to, shared);
            if (!request.ok) amiss(`the adapter would refuse the file: ${request.reason}`);
            judgeBody(request.body);
            if (request.threadId !== undefined) reach(request.threadId);
            const { name, data } = request.file;
            const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
            const upload = {
              field: 'files[0]',
              filename: name,
              contentType: 'text/plain; charset=utf-8',
              bytes,
            };
            judgeNotified(
              model.createMessage(request.channelId, model.bot, request.body, [upload]),
              undefined,
            );
          });
        },

        connected() {
          memory = createMemory();
          // A new session is sent the server: its open threads, and its roles.
          take({ t: 'GUILD_CREATE', d: model.guildCreateJson() });
        },

        actor,

        problems: () => [...problems],

        discord: {
          model,
          problems,
          body(message: Seen | MessageRef): Body {
            const ref = 'by' in message ? message.ref : message;
            const sent = ref === undefined ? undefined : model.message(messageIdOf(ref))?.sent.at(-1);
            if (sent === undefined) throw new Error('Discord was never sent such a message of the bridge');
            return sent.body as Body;
          },
        },
      };
    },
  };
}
