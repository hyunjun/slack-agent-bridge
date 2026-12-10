/**
 * The pure parts of the pairing of `init --discord` (`src/adapters/discord-pairing.ts`): the
 * permissions the bridge asks for and the address that invites the bot with them, the judgement
 * of a pairing message with its decision table, what a pairing code is, and what the proof names
 * of a step that failed. The connection that waits and the requests of the proof are held by
 * `test/contract/discord-init-pairing.test.ts`, against the stand-in.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DISCORD_INTENTS } from '../../src/adapters/discord.ts';
import { reactionCharacter } from '../../src/adapters/discord-body.ts';
import {
  DEFAULT_TIMING,
  INTENT,
  SESSION_START_PACE,
  sessionStartWait,
} from '../../src/adapters/discord-gateway-state.ts';
import type {
  PairingExpected,
  PairingFailure,
  PairingVerdict,
  PermissionName,
} from '../../src/adapters/discord-pairing.ts';
import {
  BRIDGE_PERMISSION_NUMBER,
  BRIDGE_PERMISSIONS,
  identifyWait,
  inertText,
  invitationAddress,
  isPairingCode,
  judgePairingMessage,
  NAME_SHOWN,
  PAIRING_CODE_DIGITS,
  PAIRING_INTENTS,
  PAIRING_REQUEST_TIMEOUT_MS,
  PAIRING_TRY_LIMIT,
  PairingError,
  PERMISSION,
  PERMISSION_SHOWN,
  PROOF_NEEDS,
  PROOF_REACTION,
  permissionNumber,
  SESSION_STARTS_KEPT,
} from '../../src/adapters/discord-pairing.ts';
import { RECEIPT_EMOJI } from '../../src/core/bridge.ts';
import { discordProfile } from '../../src/core/profile-discord.ts';
import type { Json, MessagePayload } from '../fakes/fake-discord.ts';
import { CHANNEL_TYPE, DiscordWorld, FIRST_MADE_ID, IDS, MESSAGE_TYPE } from '../fakes/fake-discord.ts';

// Nothing here was recorded from Discord. The events are the ones the stand-in's model sends for
// what a person does in its one server (test/fakes/fake-discord-world.ts), with synthetic ids.

/** The moment the clock of every model here stands at. */
const NOW = 1_800_000_000_000;

const CODE = '482913';

/** A synthetic id that the model never makes: it counts up from far below these. */
const far = (n: number): string => String(FIRST_MADE_ID + 900_000n + BigInt(n));
const ANOTHER_GUILD = far(1);

const EXPECTED: PairingExpected = { code: CODE, guildId: IDS.guild, botUserId: IDS.bot };

/** One model of the server, and the pairing judged against it. */
function bench(): {
  world: DiscordWorld;
  /** The channel as GET /channels/{id} answers with it. */
  channelOf(channelId: string): Json;
  /** The verdict on a new message, and on the same message once its channel was looked up. */
  judged(
    message: MessagePayload,
    expected?: PairingExpected,
  ): { first: PairingVerdict; last: PairingVerdict };
} {
  const world = new DiscordWorld({ now: () => NOW });
  const channelOf = (channelId: string): Json => world.channelWithMember(world.channelOrRefuse(channelId));
  return {
    world,
    channelOf,
    judged(message, expected = EXPECTED) {
      const dispatch = { t: 'MESSAGE_CREATE', d: message };
      const first = judgePairingMessage(dispatch, expected);
      if (first.is !== 'look_up') return { first, last: first };
      assert.equal(
        first.channelId,
        message.channel_id,
        'the channel to look up is the channel of the message',
      );
      return { first, last: judgePairingMessage(dispatch, expected, channelOf(first.channelId)) };
    },
  };
}

// ----------------------------------------------------------------------------- permissions

describe('the permissions the bridge asks for', () => {
  /**
   * The value of each permission as the page topics/permissions (Bitwise Permission Flags) of
   * Discord's developer documentation writes it, read on the day this test was written.
   */
  const DOCUMENTED: Readonly<Record<PermissionName, string>> = {
    VIEW_CHANNEL: '0x0000000000000400',
    SEND_MESSAGES: '0x0000000000000800',
    SEND_MESSAGES_IN_THREADS: '0x0000004000000000',
    CREATE_PUBLIC_THREADS: '0x0000000800000000',
    ADD_REACTIONS: '0x0000000000000040',
    ATTACH_FILES: '0x0000000000008000',
    READ_MESSAGE_HISTORY: '0x0000000000010000',
  };

  it('are the seven the bridge works with, each the bit the documentation writes for it', () => {
    assert.deepEqual([...BRIDGE_PERMISSIONS], Object.keys(DOCUMENTED));
    assert.deepEqual(Object.keys(PERMISSION).sort(), Object.keys(DOCUMENTED).sort());
    for (const name of BRIDGE_PERMISSIONS) {
      assert.equal(PERMISSION[name], BigInt(DOCUMENTED[name]), name);
      // One bit each, and no two the same.
      assert.equal(PERMISSION[name] & (PERMISSION[name] - 1n), 0n, name);
    }
    assert.equal(new Set(Object.values(PERMISSION)).size, 7);
  });

  it('add up to the number of the invitation address, which holds no other bit', () => {
    const sum = Object.values(DOCUMENTED).reduce((all, value) => all + BigInt(value), 0n);
    assert.equal(sum, 309_237_746_752n);
    assert.equal(BRIDGE_PERMISSION_NUMBER, '309237746752');
    assert.equal(permissionNumber(BRIDGE_PERMISSIONS), BRIDGE_PERMISSION_NUMBER);
    // Neither the permission that allows everything nor one that manages anything is among them.
    const ADMINISTRATOR = 1n << 3n;
    const MANAGING = [4n, 5n, 13n, 28n, 29n, 34n].reduce((all, bit) => all | (1n << bit), 0n);
    assert.equal(BigInt(BRIDGE_PERMISSION_NUMBER) & (ADMINISTRATOR | MANAGING), 0n);
    // A number of a part is the sum of that part, and the order and a repeat change nothing.
    assert.equal(permissionNumber([]), '0');
    assert.equal(permissionNumber(['ADD_REACTIONS', 'VIEW_CHANNEL', 'ADD_REACTIONS']), String(64 + 1024));
  });

  it('are shown under the name the client of Discord shows for each', () => {
    assert.deepEqual(
      BRIDGE_PERMISSIONS.map((name) => PERMISSION_SHOWN[name]),
      [
        'View Channels',
        'Send Messages',
        'Send Messages in Threads',
        'Create Public Threads',
        'Add Reactions',
        'Attach Files',
        'Read Message History',
      ],
    );
  });
});

describe('invitationAddress', () => {
  it('is the address of the bot authorization of Discord for the application, with the scope bot and the number of the seven permissions, and nothing else', () => {
    const address = invitationAddress(IDS.application);
    assert.equal(
      address,
      `https://discord.com/oauth2/authorize?client_id=${IDS.application}&scope=bot&permissions=309237746752`,
    );
    const url = new URL(address ?? '');
    assert.deepEqual(
      [url.protocol, url.host, url.pathname, url.username, url.password, url.hash],
      ['https:', 'discord.com', '/oauth2/authorize', '', '', ''],
    );
    assert.deepEqual(
      [...url.searchParams.entries()],
      [
        ['client_id', IDS.application],
        ['scope', 'bot'],
        ['permissions', BRIDGE_PERMISSION_NUMBER],
      ],
    );
  });

  it('is none for what is no id of Discord: nothing else is ever written into an address', () => {
    const none: readonly unknown[] = [
      '',
      '0',
      '1234567890123456',
      '010000000000000001',
      `${IDS.application}&permissions=8`,
      `${IDS.application} `,
      ` ${IDS.application}`,
      `${IDS.application}\n`,
      `${IDS.application}#fragment`,
      'https://example.com/',
      'a.token.of.a.test',
      Number(IDS.application),
      undefined,
      null,
      { toString: () => IDS.application },
    ];
    for (const value of none) {
      assert.equal(invitationAddress(value as string), undefined, JSON.stringify(value) ?? String(value));
    }
  });
});

// ----------------------------------------------------------------------------- the code

describe('a pairing code', () => {
  it('is six decimal digits, and nothing else is one', () => {
    assert.equal(PAIRING_CODE_DIGITS, 6);
    assert.equal(isPairingCode(CODE), true);
    assert.equal(isPairingCode('000000'), true);
    const none: readonly unknown[] = [
      '',
      '48291',
      '4829130',
      '48291x',
      ' 482913',
      '482913 ',
      '482913\n',
      '４８２９１３',
      '48 913',
      482_913,
      undefined,
      null,
      ['482913'],
    ];
    for (const value of none) assert.equal(isPairingCode(value), false, JSON.stringify(value));
  });
});

// ----------------------------------------------------------------------------- the judgement

describe('judgePairingMessage: the decision table', () => {
  it('makes the writer the owner and the channel the machine channel: a person writes exactly the code at the top of a text channel of the server', () => {
    const b = bench();
    const message = b.world.owner.post(IDS.channel, CODE);

    const { first, last } = b.judged(message);

    // Where the message stands is asked of Discord before anybody is made the owner.
    assert.deepEqual(first, { is: 'look_up', channelId: IDS.channel, messageId: message.id });
    assert.deepEqual(last, {
      is: 'owner',
      userId: IDS.owner,
      channelId: IDS.channel,
      messageId: message.id,
      name: 'Owner',
      username: 'owner',
    });
  });

  it('takes the code in any text channel of the server, with white space around it, and as a reply', () => {
    const b = bench();
    const other = b.world.owner.post(IDS.otherChannel, CODE);
    assert.deepEqual(b.judged(other).last, {
      is: 'owner',
      userId: IDS.owner,
      channelId: IDS.otherChannel,
      messageId: other.id,
      name: 'Owner',
      username: 'owner',
    });

    for (const text of [`  ${CODE}`, `${CODE}\n`, `\t${CODE} \r\n`]) {
      const spaced = b.world.owner.post(IDS.channel, text);
      assert.equal(b.judged(spaced).last.is, 'owner', JSON.stringify(text));
    }

    const earlier = b.world.stranger.post(IDS.channel, 'hello');
    const reply = b.world.owner.reply(earlier, CODE);
    assert.equal(reply.type, MESSAGE_TYPE.REPLY);
    assert.equal(b.judged(reply).last.is, 'owner');
  });

  it('makes whoever writes the code the owner: it is told nobody to expect', () => {
    const b = bench();
    const message = b.world.stranger.post(IDS.channel, CODE);
    assert.deepEqual(b.judged(message).last, {
      is: 'owner',
      userId: IDS.stranger,
      channelId: IDS.channel,
      messageId: message.id,
      name: 'Stranger',
      username: 'stranger',
    });
  });

  it('tells the code in a thread apart: it makes nobody the owner, and no thread is ever a machine channel', () => {
    const b = bench();
    const task = b.world.owner.post(IDS.channel, 'a task');
    const onMessage = b.world.owner.startThread(task, 'a thread on a message');
    const loose = b.world.owner.startThreadWithoutMessage(IDS.channel, 'a thread on nothing');
    const hidden = b.world.owner.startThreadWithoutMessage(IDS.channel, 'a private thread', {
      private: true,
    });
    const announcements = b.world.addChannel({ type: CHANNEL_TYPE.GUILD_ANNOUNCEMENT, name: 'news' });
    const news = b.world.owner.post(announcements.id, 'news');
    const onNews = b.world.owner.startThread(news, 'a thread on news');
    assert.deepEqual(
      [onMessage.type, loose.type, hidden.type, onNews.type],
      [
        CHANNEL_TYPE.PUBLIC_THREAD,
        CHANNEL_TYPE.PUBLIC_THREAD,
        CHANNEL_TYPE.PRIVATE_THREAD,
        CHANNEL_TYPE.ANNOUNCEMENT_THREAD,
      ],
    );

    for (const thread of [onMessage, loose, hidden, onNews]) {
      const message = b.world.owner.post(thread.id, CODE);
      const { first, last } = b.judged(message);
      assert.deepEqual(first, { is: 'look_up', channelId: thread.id, messageId: message.id });
      assert.deepEqual(last, { is: 'in_thread', messageId: message.id }, String(thread.name));
    }
    // A post in a forum is a thread as well.
    const post = b.world.owner.startPost(IDS.forum, 'a post', CODE);
    assert.deepEqual(b.judged(post.message).last, { is: 'in_thread', messageId: post.message.id });
  });

  it('tells the code in a direct message apart: it makes nobody the owner, and nothing is looked up for it', () => {
    const b = bench();
    const message = b.world.owner.dm(CODE);
    assert.equal(Object.hasOwn(message, 'guild_id'), false);

    const { first, last } = b.judged(message);
    assert.deepEqual(first, { is: 'in_dm', messageId: message.id });
    assert.deepEqual(last, first);
    // Whatever the channel is said to be: a message that names no server stands in none.
    assert.deepEqual(
      judgePairingMessage({ t: 'MESSAGE_CREATE', d: message }, EXPECTED, b.channelOf(IDS.channel)),
      first,
    );
    // And `null` in the place of the server is no server either.
    assert.deepEqual(
      judgePairingMessage({ t: 'MESSAGE_CREATE', d: { ...message, guild_id: null } }, EXPECTED),
      first,
    );
  });

  it('tells the code in a channel that is no text channel apart: none of them can be a machine channel', () => {
    const b = bench();
    const announcements = b.world.addChannel({ type: CHANNEL_TYPE.GUILD_ANNOUNCEMENT, name: 'news' });
    const message = b.world.owner.post(announcements.id, CODE);

    assert.deepEqual(b.judged(message).last, { is: 'elsewhere', messageId: message.id });
    // Every type of channel but the text channel of a server and the three threads.
    const dispatch = { t: 'MESSAGE_CREATE', d: message };
    for (const type of [1, 2, 3, 4, 5, 13, 14, 15, 16, 99]) {
      const channel = { ...b.channelOf(announcements.id), type };
      assert.equal(judgePairingMessage(dispatch, EXPECTED, channel).is, 'elsewhere', `type ${type}`);
    }
  });

  it('makes nobody the owner over a channel Discord does not show to be the text channel the message stands in', () => {
    const b = bench();
    const message = b.world.owner.post(IDS.channel, CODE);
    const dispatch = { t: 'MESSAGE_CREATE', d: message };
    const channel = b.channelOf(IDS.channel);
    assert.equal(judgePairingMessage(dispatch, EXPECTED, channel).is, 'owner');

    const notThatChannel: readonly (readonly [what: string, channel: unknown])[] = [
      ['another channel', b.channelOf(IDS.otherChannel)],
      ['a channel of another server', { ...channel, guild_id: ANOTHER_GUILD }],
      ['a channel that names no server', { ...channel, guild_id: undefined }],
      ['a channel whose server is null', { ...channel, guild_id: null }],
      ['a channel without an id', { ...channel, id: undefined }],
      ['a channel whose id is a number', { ...channel, id: Number(IDS.channel) }],
      ['a channel without a type', { ...channel, type: undefined }],
      ['a channel whose type is a text', { ...channel, type: '0' }],
      ['a channel whose type is null', { ...channel, type: null }],
      ['no object', null],
      ['a list', [channel]],
      ['a text', IDS.channel],
      ['true', true],
    ];
    for (const [what, given] of notThatChannel) {
      assert.deepEqual(
        judgePairingMessage(dispatch, EXPECTED, given),
        { is: 'elsewhere', messageId: message.id },
        what,
      );
    }
  });

  it('counts a message of a person in the server that holds another code as a wrong try, wherever it stands', () => {
    const b = bench();
    const thread = b.world.owner.startThread(b.world.owner.post(IDS.channel, 'a task'), 'a thread');
    for (const guess of ['482914', '000000', '999999', ` 123456\n`]) {
      for (const place of [IDS.channel, IDS.otherChannel, thread.id]) {
        const message = b.world.stranger.post(place, guess);
        const { first } = b.judged(message);
        assert.deepEqual(first, { is: 'wrong', messageId: message.id }, `${guess} in ${place}`);
        // Nothing is looked up for it: no channel makes it right.
        assert.deepEqual(
          judgePairingMessage({ t: 'MESSAGE_CREATE', d: message }, EXPECTED, b.channelOf(IDS.channel)),
          first,
        );
      }
    }
  });

  it('ignores a text that is no code: talk in the server is no try', () => {
    const b = bench();
    const texts = [
      '',
      'hello',
      `the code is ${CODE}`,
      `${CODE}!`,
      `${CODE} ${CODE}`,
      `${CODE}\n${CODE}`,
      CODE.slice(0, 5),
      `${CODE}0`,
      `\`${CODE}\``,
      `**${CODE}**`,
      '４８２９１３',
      '48291３',
      `<@${IDS.bot}> ${CODE}`,
      // The digits of the code with white space between them, and with a sign nobody sees.
      `${CODE.slice(0, 3)} ${CODE.slice(3)}`,
      [...CODE].join(' '),
      `${CODE.slice(0, 3)}\n${CODE.slice(3)}`,
      `${CODE}${String.fromCodePoint(0x200b)}`,
      `${String.fromCodePoint(0x202e)}${CODE}`,
      // The digits of the code as other scripts write them: Arabic-Indic, Devanagari, Thai.
      ...[0x0660, 0x06f0, 0x0966, 0x0e50].map((zero) =>
        [...CODE].map((digit) => String.fromCodePoint(zero + Number(digit))).join(''),
      ),
    ];
    for (const text of texts) {
      const message = b.world.owner.post(IDS.channel, text);
      assert.deepEqual(b.judged(message).first, { is: 'ignored' }, JSON.stringify(text));
    }
    // Another code in a direct message could never have paired, and is no try.
    assert.deepEqual(b.judged(b.world.owner.dm('482914')).first, { is: 'ignored' });
  });

  it('reads the text of the message and nothing else of it: the code in the name of a file, in an embed or in a message that was forwarded makes nobody the owner', () => {
    const b = bench();
    const named = b.world.owner.postFile(IDS.channel, { name: CODE, data: 'a file' });
    const beside = b.world.owner.postFile(
      IDS.channel,
      { name: `${CODE}.txt`, data: CODE },
      'the code is attached',
    );
    assert.equal((named.attachments[0] as Json | undefined)?.filename, CODE);
    const typed = b.world.owner.post(IDS.channel, 'x');
    const elsewhere: readonly (readonly [what: string, message: Json])[] = [
      ['a file that is named like the code, without a text', named],
      ['a file that holds the code, beside another text', beside],
      [
        'an embed that shows the code',
        { ...typed, content: '', embeds: [{ title: CODE, description: CODE }] },
      ],
      [
        'a message with the code that was forwarded',
        {
          ...typed,
          content: '',
          message_reference: { type: 1, message_id: typed.id, channel_id: IDS.otherChannel },
          message_snapshots: [{ message: { type: MESSAGE_TYPE.DEFAULT, content: CODE } }],
        },
      ],
      ['a poll that asks for the code', { ...typed, content: '', poll: { question: { text: CODE } } }],
    ];
    for (const [what, message] of elsewhere) {
      const dispatch = { t: 'MESSAGE_CREATE', d: message };
      assert.deepEqual(judgePairingMessage(dispatch, EXPECTED), { is: 'ignored' }, what);
      assert.deepEqual(
        judgePairingMessage(dispatch, EXPECTED, b.channelOf(IDS.channel)),
        { is: 'ignored' },
        what,
      );
    }
    // The text decides alone: the code beside a file is the code.
    const withFile = b.world.owner.postFile(IDS.channel, { name: 'notes.txt', data: 'notes' }, CODE);
    assert.equal(b.judged(withFile).last.is, 'owner');
  });

  it('ignores the code from anybody who is no person: a bot, this bot, a webhook, an application', () => {
    const b = bench();
    const fromOtherBot = b.world.otherBot.post(IDS.channel, CODE);
    const fromWebhook = b.world.webhook.post(IDS.channel, CODE);
    const own = b.world.createMessage(IDS.channel, b.world.bot, { content: CODE });
    const fromItself = b.world.emitted.findLast((event) => event.d.id === own.id)?.d as MessagePayload;
    const typed = b.world.owner.post(IDS.channel, CODE);
    const notAPerson: readonly (readonly [what: string, message: Json])[] = [
      ['another bot', fromOtherBot],
      ['a webhook', fromWebhook],
      ['the bot itself', fromItself],
      ['the user of the bot, not marked as a bot', { ...typed, author: { ...typed.author, id: IDS.bot } }],
      ['a message that names a webhook', { ...typed, webhook_id: IDS.webhook }],
      ['a message that names an application', { ...typed, application_id: IDS.otherApplication }],
      ['an author whose mark cannot be read', { ...typed, author: { ...typed.author, bot: 'false' } }],
      ['an author whose mark is a number', { ...typed, author: { ...typed.author, bot: 1 } }],
      ['a webhook that cannot be read', { ...typed, webhook_id: 'a webhook' }],
      ['an application that cannot be read', { ...typed, application_id: 0 }],
    ];
    assert.equal(b.judged(typed).last.is, 'owner', 'the message these are made of pairs');
    for (const [what, message] of notAPerson) {
      const dispatch = { t: 'MESSAGE_CREATE', d: message };
      assert.deepEqual(judgePairingMessage(dispatch, EXPECTED), { is: 'ignored' }, what);
      assert.deepEqual(
        judgePairingMessage(dispatch, EXPECTED, b.channelOf(IDS.channel)),
        { is: 'ignored' },
        what,
      );
    }
    // A mark that says no, or is left out or null, is the mark of a person.
    for (const bot of [false, null, undefined]) {
      const marked = { ...typed, author: { ...typed.author, bot } };
      assert.equal(judgePairingMessage({ t: 'MESSAGE_CREATE', d: marked }, EXPECTED).is, 'look_up');
    }
  });

  it('ignores a message of a type no person types, whatever it holds', () => {
    const b = bench();
    const typed = b.world.owner.post(IDS.channel, CODE);
    // The name of a thread, a pin, a member who joined: Discord writes them, with a person as their author.
    const named = b.world.owner.system(IDS.channel, MESSAGE_TYPE.THREAD_CREATED, { content: CODE });
    assert.equal(named.content, CODE);
    assert.deepEqual(b.judged(named).first, { is: 'ignored' });
    for (const type of [1, 2, 3, 4, 6, 7, 8, 18, 20, 21, 23, 46, -1, 0.5, '0', null, undefined]) {
      const dispatch = { t: 'MESSAGE_CREATE', d: { ...typed, type } };
      assert.deepEqual(judgePairingMessage(dispatch, EXPECTED), { is: 'ignored' }, `type ${String(type)}`);
    }
    for (const type of [MESSAGE_TYPE.DEFAULT, MESSAGE_TYPE.REPLY]) {
      const dispatch = { t: 'MESSAGE_CREATE', d: { ...typed, type } };
      assert.equal(judgePairingMessage(dispatch, EXPECTED).is, 'look_up', `type ${type}`);
    }
  });

  it('ignores every event that is no new message: an edit to the code, a deletion, a reaction, a click', () => {
    const b = bench();
    const typo = b.world.owner.post(IDS.channel, 'a typo');
    const edited = b.world.owner.edit(typo, CODE);
    assert.equal(edited.content, CODE);
    const typed = b.world.owner.post(IDS.channel, CODE);
    const names = [
      'MESSAGE_UPDATE',
      'MESSAGE_DELETE',
      'MESSAGE_REACTION_ADD',
      'INTERACTION_CREATE',
      'READY',
      'GUILD_CREATE',
      'message_create',
      'MESSAGE_CREATE ',
      '',
      undefined,
      null,
      0,
    ];
    for (const name of names) {
      for (const data of [edited, typed]) {
        assert.deepEqual(
          judgePairingMessage({ t: name, d: data }, EXPECTED),
          { is: 'ignored' },
          String(name),
        );
      }
    }
  });

  it('tells the code in another server than the one the owner chose apart: it makes nobody the owner, and nothing is looked up for it', () => {
    const b = bench();
    const message = b.world.owner.post(IDS.channel, CODE);
    const elsewhere = { t: 'MESSAGE_CREATE', d: { ...message, guild_id: ANOTHER_GUILD } };
    const told: PairingVerdict = { is: 'in_other_server', messageId: message.id };
    assert.deepEqual(judgePairingMessage(elsewhere, EXPECTED), told);
    // Whatever the channel is said to be: the message names another server.
    assert.deepEqual(judgePairingMessage(elsewhere, EXPECTED, b.channelOf(IDS.channel)), told);
    assert.deepEqual(
      judgePairingMessage(elsewhere, EXPECTED, { ...b.channelOf(IDS.channel), guild_id: ANOTHER_GUILD }),
      told,
    );
    // With white space around it the code is the code there as well.
    const spaced = { t: 'MESSAGE_CREATE', d: { ...message, content: ` ${CODE}\n`, guild_id: ANOTHER_GUILD } };
    assert.deepEqual(judgePairingMessage(spaced, EXPECTED), told);
    // And the same message is the owner's for a pairing that expects that server.
    const there = judgePairingMessage(elsewhere, { ...EXPECTED, guildId: ANOTHER_GUILD });
    assert.deepEqual(there, { is: 'look_up', channelId: IDS.channel, messageId: message.id });
  });

  it('ignores another code in another server, and the code there from anybody who is no person: whoever writes in another server ends no pairing', () => {
    const b = bench();
    const message = b.world.owner.post(IDS.channel, CODE);
    for (const guess of ['482914', '000000', '999999']) {
      const dispatch = { t: 'MESSAGE_CREATE', d: { ...message, content: guess, guild_id: ANOTHER_GUILD } };
      assert.deepEqual(judgePairingMessage(dispatch, EXPECTED), { is: 'ignored' }, guess);
      assert.deepEqual(
        judgePairingMessage(dispatch, EXPECTED, b.channelOf(IDS.channel)),
        { is: 'ignored' },
        guess,
      );
    }
    const fromABot = b.world.otherBot.post(IDS.channel, CODE);
    const notAPerson: readonly (readonly [what: string, message: Json])[] = [
      ['another bot', { ...fromABot, guild_id: ANOTHER_GUILD }],
      ['a message that names a webhook', { ...message, webhook_id: IDS.webhook, guild_id: ANOTHER_GUILD }],
      ['a message of a type no person types', { ...message, type: 18, guild_id: ANOTHER_GUILD }],
      ['a server that is no id', { ...message, guild_id: 'friends' }],
    ];
    for (const [what, data] of notAPerson) {
      assert.deepEqual(
        judgePairingMessage({ t: 'MESSAGE_CREATE', d: data }, EXPECTED),
        { is: 'ignored' },
        what,
      );
    }
  });

  it('ignores a message it cannot read: a field that must be there is missing or holds what does not belong there', () => {
    const b = bench();
    const typed = b.world.owner.post(IDS.channel, CODE);
    const unreadable: readonly (readonly [what: string, data: unknown])[] = [
      ['no data', undefined],
      ['null', null],
      ['a list', [typed]],
      ['a text', JSON.stringify(typed)],
      ['no id', { ...typed, id: undefined }],
      ['an id that is none', { ...typed, id: 'a message' }],
      ['an id that is a number', { ...typed, id: Number(typed.id) }],
      ['no channel', { ...typed, channel_id: undefined }],
      ['a channel that is no id', { ...typed, channel_id: 'general' }],
      ['a server that is no id', { ...typed, guild_id: 'machines' }],
      ['a server that is a number', { ...typed, guild_id: Number(IDS.guild) }],
      ['no author', { ...typed, author: undefined }],
      ['an author that is a text', { ...typed, author: IDS.owner }],
      ['an author without an id', { ...typed, author: { ...typed.author, id: undefined } }],
      ['an author whose id is none', { ...typed, author: { ...typed.author, id: '42' } }],
      ['no content', { ...typed, content: undefined }],
      ['content that is null', { ...typed, content: null }],
      ['content that is a number', { ...typed, content: Number(CODE) }],
      ['content that is a list', { ...typed, content: [CODE] }],
    ];
    for (const [what, data] of unreadable) {
      const dispatch = { t: 'MESSAGE_CREATE', d: data };
      assert.deepEqual(judgePairingMessage(dispatch, EXPECTED), { is: 'ignored' }, what);
      assert.deepEqual(
        judgePairingMessage(dispatch, EXPECTED, b.channelOf(IDS.channel)),
        { is: 'ignored' },
        what,
      );
    }
  });

  it('never pairs for a pairing that expects no code, no server or no bot', () => {
    const b = bench();
    const typed = b.world.owner.post(IDS.channel, CODE);
    const empty = b.world.owner.post(IDS.channel, 'x');
    // A direct message names no server, and is told apart only by a pairing that expects one.
    const direct = b.world.owner.dm(CODE);
    const channel = b.channelOf(IDS.channel);
    const expectations: readonly PairingExpected[] = [
      { ...EXPECTED, code: '' },
      { ...EXPECTED, code: ' ' },
      { ...EXPECTED, code: '48291' },
      { ...EXPECTED, code: `${CODE}0` },
      { ...EXPECTED, code: 'abcdef' },
      { ...EXPECTED, code: undefined as unknown as string },
      { ...EXPECTED, guildId: '' },
      { ...EXPECTED, guildId: 'machines' },
      { ...EXPECTED, guildId: undefined as unknown as string },
      { ...EXPECTED, botUserId: '' },
      { ...EXPECTED, botUserId: 'bridge-bot' },
      { ...EXPECTED, botUserId: undefined as unknown as string },
    ];
    for (const expected of expectations) {
      for (const message of [
        typed,
        direct,
        { ...empty, content: expected.code },
        { ...empty, content: '' },
      ]) {
        const dispatch = { t: 'MESSAGE_CREATE', d: message };
        assert.deepEqual(
          judgePairingMessage(dispatch, expected),
          { is: 'ignored' },
          JSON.stringify(expected),
        );
        assert.deepEqual(
          judgePairingMessage(dispatch, expected, channel),
          { is: 'ignored' },
          JSON.stringify(expected),
        );
      }
    }
  });

  it('pairs in exactly one row of the table, whoever writes what where', () => {
    const b = bench();
    const thread = b.world.owner.startThread(b.world.owner.post(IDS.channel, 'a task'), 'a thread');
    const people = [b.world.owner, b.world.stranger, b.world.otherBot, b.world.webhook];
    const places: readonly (readonly [
      what: string,
      post: (who: (typeof people)[number], text: string) => MessagePayload,
    ])[] = [
      ['the top of a text channel', (who, text) => who.post(IDS.channel, text)],
      ['a thread', (who, text) => who.post(thread.id, text)],
      ['a direct message', (who, text) => who.post(IDS.dm, text)],
    ];
    const texts = [CODE, ` ${CODE} `, '482914', 'hello', ''];
    let pairs = 0;
    for (const who of people) {
      for (const [where, post] of places) {
        for (const text of texts) {
          const { last } = b.judged(post(who, text));
          const person = who === b.world.owner || who === b.world.stranger;
          const pairsHere = person && where === 'the top of a text channel' && text.trim() === CODE;
          assert.equal(
            last.is === 'owner',
            pairsHere,
            `${who.user.username} writes ${JSON.stringify(text)} in ${where}`,
          );
          if (last.is === 'owner') pairs += 1;
        }
      }
    }
    assert.equal(pairs, 4);
  });

  it('changes nothing it is handed, and gives the same verdict every time', () => {
    const b = bench();
    const message = b.world.owner.post(IDS.channel, CODE);
    const dispatch = { t: 'MESSAGE_CREATE', d: message };
    const channel = b.channelOf(IDS.channel);
    const before = JSON.stringify([dispatch, EXPECTED, channel]);
    Object.freeze(dispatch);
    Object.freeze(message);
    Object.freeze(message.author);

    const verdicts = [1, 2, 3].map(() => judgePairingMessage(dispatch, EXPECTED, channel));

    assert.deepEqual(verdicts[0], verdicts[1]);
    assert.deepEqual(verdicts[1], verdicts[2]);
    assert.equal(JSON.stringify([dispatch, EXPECTED, channel]), before);
  });

  it('never throws, whatever it is handed', () => {
    const b = bench();
    const typed = b.world.owner.post(IDS.channel, CODE);
    const throwing = new Proxy(
      {},
      {
        get() {
          throw new Error('a field that throws when it is read');
        },
        has() {
          throw new Error('a field that throws when it is looked for');
        },
        ownKeys() {
          throw new Error('fields that throw when they are listed');
        },
      },
    );
    const handed: readonly unknown[] = [
      undefined,
      null,
      0,
      'MESSAGE_CREATE',
      [],
      {},
      throwing,
      { t: 'MESSAGE_CREATE', d: throwing },
      { t: 'MESSAGE_CREATE', d: { ...typed, author: throwing } },
      { t: 'MESSAGE_CREATE', d: { ...typed, member: throwing } },
      { t: throwing, d: typed },
    ];
    for (const dispatch of handed) {
      for (const channel of [undefined, throwing, b.channelOf(IDS.channel)]) {
        for (const expected of [EXPECTED, throwing as unknown as PairingExpected, undefined as never]) {
          const verdict = judgePairingMessage(dispatch as { t: unknown; d: unknown }, expected, channel);
          assert.notEqual(verdict.is, 'owner');
        }
      }
    }
    // A message whose reading throws is ignored like one that cannot be read, before anything is looked up.
    const withMember = { t: 'MESSAGE_CREATE', d: { ...typed, member: throwing } };
    assert.deepEqual(judgePairingMessage(withMember, EXPECTED), { is: 'ignored' });
  });
});

describe('judgePairingMessage: who wrote the code, as init shows it', () => {
  /** The verdict on the code written by an account with these names. */
  function named(names: { nick?: unknown; globalName?: unknown; username?: unknown }): PairingVerdict {
    const b = bench();
    const typed = b.world.owner.post(IDS.channel, CODE);
    const message = {
      ...typed,
      author: { ...typed.author, global_name: names.globalName, username: names.username },
      member: { ...(typed.member as Json), nick: names.nick },
    };
    return judgePairingMessage({ t: 'MESSAGE_CREATE', d: message }, EXPECTED, b.channelOf(IDS.channel));
  }

  /** The two names of a verdict that pairs. */
  function names(verdict: PairingVerdict): [name: string, username: string] {
    assert.equal(verdict.is, 'owner');
    return verdict.is === 'owner' ? [verdict.name, verdict.username] : ['', ''];
  }

  it('is the name Discord shows for the account: the nickname in the server, else the display name, else the user name; and the user name beside it', () => {
    assert.deepEqual(names(named({ nick: 'Boss', globalName: 'Owner', username: 'owner' })), [
      'Boss',
      'owner',
    ]);
    assert.deepEqual(names(named({ nick: null, globalName: 'Owner', username: 'owner' })), [
      'Owner',
      'owner',
    ]);
    assert.deepEqual(names(named({ globalName: 'Owner', username: 'owner' })), ['Owner', 'owner']);
    assert.deepEqual(names(named({ nick: null, globalName: null, username: 'owner' })), ['owner', 'owner']);
    assert.deepEqual(names(named({ nick: '', globalName: '', username: 'owner' })), ['owner', 'owner']);
    assert.deepEqual(names(named({ nick: '   ', globalName: 'Owner', username: 'owner' })), [
      'Owner',
      'owner',
    ]);
  });

  it('makes nobody the owner whose names it cannot read: init would have nobody to show', () => {
    const unreadable: readonly Parameters<typeof named>[0][] = [
      {},
      { nick: 'Boss', globalName: 'Owner' },
      { nick: 'Boss', globalName: 'Owner', username: null },
      { nick: 'Boss', globalName: 'Owner', username: '' },
      { nick: 'Boss', globalName: 'Owner', username: ' \n\t' },
      { nick: 'Boss', globalName: 'Owner', username: 42 },
      { nick: 42, globalName: 'Owner', username: 'owner' },
      { nick: ['Boss'], globalName: 'Owner', username: 'owner' },
      { nick: 'Boss', globalName: 42, username: 'owner' },
      { nick: 'Boss', globalName: { name: 'Owner' }, username: 'owner' },
    ];
    for (const account of unreadable) {
      assert.deepEqual(named(account), { is: 'ignored' }, JSON.stringify(account));
    }
    // The same where the place of the nickname holds what is no member at all.
    const b = bench();
    const typed = b.world.owner.post(IDS.channel, CODE);
    const channel = b.channelOf(IDS.channel);
    for (const member of ['Boss', 42, true, [{ nick: 'Boss' }]]) {
      const dispatch = { t: 'MESSAGE_CREATE', d: { ...typed, member } };
      assert.deepEqual(judgePairingMessage(dispatch, EXPECTED), { is: 'ignored' }, JSON.stringify(member));
      assert.deepEqual(
        judgePairingMessage(dispatch, EXPECTED, channel),
        { is: 'ignored' },
        JSON.stringify(member),
      );
    }
    // A message that names no member is one of an account without a nickname.
    for (const member of [undefined, null]) {
      const dispatch = { t: 'MESSAGE_CREATE', d: { ...typed, member } };
      assert.deepEqual(names(judgePairingMessage(dispatch, EXPECTED, channel)), ['Owner', 'owner']);
    }
  });

  it('is on one line, without a character a terminal acts on or nobody sees, and no longer than a name is', () => {
    const ESCAPE = String.fromCharCode(27);
    const RIGHT_TO_LEFT = String.fromCharCode(0x202e);
    const ZERO_WIDTH = String.fromCharCode(0x200b);
    const LINE_SEPARATOR = String.fromCharCode(0x2028);
    const nick = `Own${ZERO_WIDTH}er\n${ESCAPE}[2J(the  owner)${RIGHT_TO_LEFT}${LINE_SEPARATOR}\tof it `;
    const [name, username] = names(named({ nick, globalName: 'Owner', username: `ow\r\nner${ESCAPE}` }));
    assert.equal(name, 'Own er [2J(the owner) of it');
    assert.equal(username, 'ow ner');

    const long = 'n'.repeat(NAME_SHOWN + 40);
    const [cut] = names(named({ nick: long, username: 'owner' }));
    assert.equal(cut, `${'n'.repeat(NAME_SHOWN - 1)}…`);
    assert.equal(cut.length, NAME_SHOWN);
    // The cut never leaves half of a character behind.
    const pairs = `${'n'.repeat(NAME_SHOWN - 2)}${String.fromCodePoint(0x1f600)}${'n'.repeat(10)}`;
    const [whole] = names(named({ nick: pairs, username: 'owner' }));
    assert.equal(whole.isWellFormed(), true);
    assert.equal(whole, `${'n'.repeat(NAME_SHOWN - 2)}…`);
    // Half of a pair that Discord sent is no character either.
    const [mended] = names(named({ nick: `Own${String.fromCharCode(0xd83d)}er`, username: 'owner' }));
    assert.equal(mended.isWellFormed(), true);
  });
});

// ----------------------------------------------------------------------------- the wait and the proof

describe('the pairing: what it asks of the gateway', () => {
  it('connects with the intents the adapter uses, and with no other', () => {
    assert.equal(PAIRING_INTENTS, DISCORD_INTENTS);
    assert.equal(PAIRING_INTENTS, INTENT.GUILDS | INTENT.GUILD_MESSAGES | INTENT.MESSAGE_CONTENT);
  });

  it('keeps the session starts the gateway client of the daemon keeps: it does not connect where that would not', () => {
    assert.equal(SESSION_STARTS_KEPT, 100);
    assert.equal(sessionStartWait(SESSION_STARTS_KEPT - 1), 'reset');
    assert.notEqual(sessionStartWait(SESSION_STARTS_KEPT), 'reset');
    assert.equal(SESSION_START_PACE.at(-1)?.atLeast, SESSION_STARTS_KEPT);
  });

  it('ends after as many messages that held a code and did not pair as the Slack pairing takes wrong tries', () => {
    assert.equal(PAIRING_TRY_LIMIT, 5);
  });

  it('gives one request to Discord ten seconds unless the caller says otherwise', () => {
    assert.equal(PAIRING_REQUEST_TIMEOUT_MS, 10_000);
  });

  it('keeps its Identify as far from the beginning of its process as the gateway client keeps two Identifies apart', () => {
    const apart = DEFAULT_TIMING.identifySpacingMs;
    // documented: events/gateway (Rate Limiting): one Identify in five seconds.
    assert.ok(apart > 5000);
    const waits: readonly (readonly [ranFor: unknown, wait: number])[] = [
      [0, apart],
      [1, apart - 1],
      [1500, apart - 1500],
      [apart - 0.5, 0.5],
      [apart, 0],
      [apart + 1, 0],
      [3_600_000, 0],
      [Number.POSITIVE_INFINITY, 0],
      // A process that does not say how long it has run has only just begun.
      [undefined, apart],
      [null, apart],
      [Number.NaN, apart],
      [-1, apart],
      [Number.NEGATIVE_INFINITY, apart],
      ['6000', apart],
      [{ valueOf: () => 6000 }, apart],
    ];
    for (const [ranFor, wait] of waits) assert.equal(identifyWait(apart, ranFor), wait, String(ranFor));
    // Where two Identifies are kept apart by nothing, or by what is no time, there is nothing to wait for.
    for (const none of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, undefined as unknown as number]) {
      assert.equal(identifyWait(none, 0), 0, String(none));
    }
  });
});

describe('PairingError', () => {
  it('names its reason in one fixed sentence, and says nothing else', () => {
    const reasons: readonly PairingFailure[] = [
      'aborted',
      'tries',
      'few_starts',
      'token_refused',
      'intents',
      'connection',
    ];
    const sentences = new Set<string>();
    for (const reason of reasons) {
      const error = new PairingError(reason);
      assert.equal(error.reason, reason);
      assert.equal(error.name, 'PairingError');
      assert.equal(error.cause, undefined);
      assert.equal(error.resetAfterMs, undefined);
      assert.match(error.message, /^the pairing /);
      assert.doesNotMatch(error.message, /\d/);
      sentences.add(error.message);
    }
    assert.equal(sentences.size, reasons.length);
  });

  it('carries after how long the session starts are there again, as a whole number of milliseconds of a day at the most', () => {
    assert.equal(new PairingError('few_starts', 3_600_000).resetAfterMs, 3_600_000);
    assert.equal(new PairingError('few_starts', 0).resetAfterMs, 0);
    assert.equal(new PairingError('few_starts', 1234.9).resetAfterMs, 1234);
    assert.equal(new PairingError('few_starts', 25 * 3_600_000).resetAfterMs, 24 * 3_600_000);
    for (const none of [-1, Number.NaN, Number.POSITIVE_INFINITY, '60000', null, undefined]) {
      assert.equal(new PairingError('few_starts', none as number).resetAfterMs, undefined, String(none));
    }
    // No other reason carries a time.
    assert.equal(new PairingError('aborted', 60_000).resetAfterMs, undefined);
    assert.doesNotMatch(new PairingError('few_starts', 3_600_000).message, /\d/);
  });
});

describe('the proof that the bot can work in the channel', () => {
  it('reacts with the receipt of the bridge, which the Discord adapter has a character for', () => {
    assert.equal(PROOF_REACTION, RECEIPT_EMOJI);
    assert.equal(reactionCharacter(PROOF_REACTION), String.fromCodePoint(0x1f440));
  });

  it('writes what a person typed into its line as the chat profile of Discord writes text that does nothing', () => {
    const typed = [
      'studio',
      '*st*udio_1',
      '@everyone <@1> [x](y)',
      '`code` ~~no~~ ||hidden||',
      '- item',
      '# 작업실',
      '',
    ];
    for (const text of typed) assert.equal(inertText(text), discordProfile.markdown.inert(text), text);
    assert.equal(inertText('@everyone <@1>'), '\\@everyone \\<\\@1\\>');
  });

  it('names for each step the permissions the documentation asks of it', () => {
    assert.deepEqual(PROOF_NEEDS, {
      react: ['READ_MESSAGE_HISTORY', 'ADD_REACTIONS'],
      thread: ['CREATE_PUBLIC_THREADS'],
      post: ['SEND_MESSAGES_IN_THREADS'],
    });
    for (const needs of Object.values(PROOF_NEEDS)) {
      for (const name of needs) assert.ok(BRIDGE_PERMISSIONS.includes(name), name);
    }
  });
});
