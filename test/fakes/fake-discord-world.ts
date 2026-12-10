/**
 * The stand-in's model of one Discord server: its members, channels, threads, messages, reactions
 * and button clicks, the rules by which the bot may change them, and the people who act in it.
 *
 * It holds state and does no I/O: test/fakes/fake-discord.ts puts HTTP and the gateway in front of
 * it. A test of a pure converter can use it without any server: what a person does comes back as
 * the payload of the dispatch Discord would send, and `emitted` holds every dispatch in order.
 *
 * What is in it:
 * - The owner, the bot, another bot, a stranger and a webhook (`IDS`), the bot's application, one
 *   server with two text channels, a forum and three roles (the one everybody has, one that can be
 *   mentioned, and the one Discord manages for the bot), and the direct-message channel between
 *   the bot and the owner.
 * - What the bot does through the HTTP API (`createMessage`, `editMessage`, `deleteMessage`,
 *   `react`, `typing`, the thread calls, `interactionCallback`) under Discord's rules, refused with
 *   Discord's codes (`DiscordRefusal`). Every change comes back as the dispatch Discord sends for it,
 *   the bot's own posts, edits, deletions and reactions included.
 * - What a person does (`owner`, `stranger`, `otherBot`, `webhook`, or `person(id)`): write in a
 *   channel, a thread or a direct message, reply, edit, delete, attach a file, press a button, react,
 *   start, rename, close and lock a thread, and leave any system message behind. A person is not held
 *   to the bot's limits. What Discord changes by itself, such as the preview of a link, is `amend`.
 *   A click is for the application whose bot wrote the message: this bot is sent a click on a
 *   message of its own, and none on a message of the other bot.
 * - What happens to the roles of the server (`addRole`, `changeRole`, `removeRole`), each as the
 *   dispatch Discord sends for it.
 * - Each message as the bot last sent it: flags, components and `allowed_mentions`, the body of every
 *   request that made it (`sent`), and who it mentions by Discord's rule.
 *
 * Where each rule comes from is said at the rule: "documented: <page>" or "recalled, to be
 * measured". Where the documentation is silent the model takes the reading that is hardest on a
 * client, says "guess", and where it can offers a setting: outside code a mention counts wherever
 * its token stands, a backslash keeps nothing from being read, text is measured in UTF-16 units,
 * the bot may mention everyone, a notice about a new thread always arrives, the application shows
 * its flags, and no name of a thread is blocked. Not modelled:
 * permissions per channel, who may see a private thread (the bot is told of every thread, also of
 * a private one it is no member of), embeds beyond their number, polls, stickers, voice, the
 * quota on edits of old messages, and when a thread archives itself.
 */

import { randomBytes } from 'node:crypto';

import type { DiscordRefusal } from './fake-discord-protocol.ts';
import {
  APPLICATION_FLAG,
  AUTO_ARCHIVE_MINUTES,
  BUTTON_STYLE,
  CALLBACK_TYPE,
  CHANNEL_TYPE,
  COMPONENT_TYPE,
  discordTime,
  FIRST_MADE_ID,
  formRefusal,
  IDS,
  INTENT,
  INTERACTION_CONTEXT,
  INTERACTION_TYPE,
  isRecord,
  LIMITS,
  MESSAGE_FLAG,
  MESSAGE_TYPE,
  refusal,
  snowflakeOf,
} from './fake-discord-protocol.ts';

// ----------------------------------------------------------------------------- records

/** Any JSON object of the protocol. */
export type Json = Record<string, unknown>;

export type FakeUser = {
  id: string;
  username: string;
  globalName: string | null;
  bot: boolean;
  /** True for the author of a webhook's messages, which is no user. */
  webhook: boolean;
};

export type FakeChannel = {
  id: string;
  type: number;
  /** Absent for a direct-message channel. */
  guildId?: string;
  name: string;
  /** The channel a thread is in. */
  parentId?: string;
  /** Who started a thread. */
  ownerId?: string;
  /** The other side of a direct message. */
  recipientId?: string;
  position: number;
  lastMessageId?: string;
  createdAt: number;
  archived: boolean;
  locked: boolean;
  autoArchiveMinutes: number;
  /** When the thread was last created, archived, unarchived or given another duration. */
  archiveChangedAt: number;
  /** Thread members: user id to the time they joined. */
  members: Map<string, number>;
  messageCount: number;
  totalMessageSent: number;
  topic: string | null;
  deleted: boolean;
};

/**
 * A role of the server. documented: topics/permissions (Role Structure): `mentionable`, "whether
 * this role is mentionable", `managed`, "whether this role is managed by an integration", and
 * `tags`, "the tags this role has"; (Role Tags Structure): `bot_id`, "the id of the bot this role
 * belongs to".
 */
export type FakeRole = {
  id: string;
  name: string;
  mentionable: boolean;
  /** The bot the role belongs to, when Discord manages the role for a bot. */
  botId?: string;
};

/** A file as a multipart request carried it. */
export type FakeUpload = { field: string; filename: string; contentType: string; bytes: Uint8Array };

/** A file a person attaches. */
export type FakeFile = { name: string; data: string | Uint8Array; contentType?: string };

export type FakeAttachment = {
  id: string;
  filename: string;
  size: number;
  contentType: string;
  description?: string;
  bytes: Uint8Array;
};

export type FakeMessage = {
  id: string;
  channelId: string;
  author: FakeUser;
  content: string;
  /** Milliseconds since the Unix epoch. */
  createdAt: number;
  editedAt?: number;
  type: number;
  flags: number;
  components: unknown[];
  embeds: unknown[];
  attachments: FakeAttachment[];
  /** Whom the message mentions by Discord's rule: user ids, role ids, and whether everyone. */
  mentions: string[];
  mentionRoles: string[];
  mentionEveryone: boolean;
  pinned: boolean;
  nonce?: string | number;
  reference?: { message_id?: string; channel_id: string; guild_id?: string };
  /** The author of the message this one replies to, when the reply mentions that author. */
  repliedUserId?: string;
  /** Reactions in the order they first appeared: the emoji and who reacted with it. */
  reactions: Map<string, Set<string>>;
  /** The thread that was started from this message; it has the message's id. */
  threadId?: string;
  /** `allowed_mentions` exactly as the last create or edit sent it; undefined when that request had none. */
  allowedMentions: unknown;
  /** The body of every request of the bot that made this message what it is, in order. */
  sent: { kind: 'create' | 'edit' | 'callback'; body: Json }[];
  /** The click this message answers, when it was made by an interaction callback. */
  interactionId?: string;
  deleted: boolean;
};

export type FakeInteraction = {
  id: string;
  token: string;
  /** The application the click is for: the one whose bot wrote the message. */
  applicationId: string;
  messageId: string;
  channelId: string;
  userId: string;
  customId: string;
  componentType: number;
  values?: string[];
  /** When INTERACTION_CREATE was sent: the deadline counts from here. */
  createdAt: number;
  /** The first answer: its callback type, when it came, and its body. */
  answered?: { type: number; at: number; body: Json };
  /** Answers that were refused: late, or after the first. */
  refused: { at: number; code: number }[];
};

/**
 * One dispatch the model produced. `d` is the payload a session with every intent receives; `for`
 * gives the payload a session that identified with `intents` receives, or undefined when it
 * receives nothing.
 */
export type WorldEvent = {
  t: string;
  d: Json;
  /** The intent a session needs to receive it at all; 0 when it needs none. */
  intent: number;
  for(intents: number): Json | undefined;
};

/** A message, or its id. A payload a builder returned can be handed back as it is. */
export type MessageRef = string | { id: string };
export type ChannelRef = string | { id: string };

function idOf(ref: string | { id: string }): string {
  return typeof ref === 'string' ? ref : ref.id;
}

/** A user as Discord writes it. documented: resources/user (User Structure). */
export type UserPayload = Json & {
  id: string;
  username: string;
  discriminator: string;
  global_name: string | null;
  avatar: string | null;
  bot?: boolean;
};

/** A channel or a thread as Discord writes it. documented: resources/channel (Channel Structure). */
export type ChannelPayload = Json & {
  id: string;
  type: number;
  guild_id?: string;
  parent_id?: string | null;
};

/**
 * A message as Discord writes it, with the extra fields of MESSAGE_CREATE and MESSAGE_UPDATE when it
 * is the payload of one. documented: resources/message (Message Structure), events/gateway-events
 * (Message Create).
 */
export type MessagePayload = Json & {
  id: string;
  channel_id: string;
  author: UserPayload;
  content: string;
  timestamp: string;
  edited_timestamp: string | null;
  type: number;
  flags: number;
  components: unknown[];
  attachments: Json[];
  mentions: UserPayload[];
  guild_id?: string;
  channel_type?: number;
};

/** A click as Discord writes it. documented: interactions/receiving-and-responding (Interaction Structure). */
export type InteractionPayload = Json & {
  id: string;
  application_id: string;
  type: number;
  token: string;
  channel_id: string;
  data: Json & { custom_id: string; component_type: number };
  message: MessagePayload;
};

/**
 * Who owns the bot's application.
 *
 * documented: resources/application (Application Structure): `owner?`, "Partial user object for
 * the owner of the app", and `team`, "If the app belongs to a team, this will be a list of the
 * members of that team"; topics/teams (Team Object): `owner_user_id`, "User ID of the current
 * team owner".
 */
export type ApplicationOwner =
  /** A person: the user with this id, whom the model knows. */
  | { user: string }
  /**
   * A team with this id: `owner` is the user who owns the team, and `members` are its other
   * members. The model knows all of them.
   */
  | { team: string; owner: string; members?: readonly string[] }
  /** The answer names no owner and no team. */
  | 'unnamed';

export type WorldOptions = {
  /** The clock of timestamps and of the deadline of a click. Default: the clock of the machine. */
  now?: () => number;
  /**
   * How ids are made. `counting`: one more than the last, from a synthetic start. `time`: an id
   * that carries the present time, as Discord's do.
   */
  snowflakes?: 'counting' | 'time';
};

/** What a person may add to a message they write. */
export type PostOptions = {
  /** The message this one replies to. */
  replyTo?: MessageRef;
  /**
   * Whether the reply of a person mentions the author it answers: it does, unless this is `false`.
   * documented: Help Center (Replies FAQ, Reply Ping Toggle): "Replies will ping the recipient by
   * default. You can toggle this off".
   */
  ping?: boolean;
  files?: FakeFile[];
  /**
   * More of the message as a client sends it: `flags`, `embeds`, `components`, `nonce`, and
   * `allowed_mentions`, which then says alone whom the message mentions: `ping` is not asked.
   */
  body?: Json;
};

const THREAD_TYPES: ReadonlySet<number> = new Set([
  CHANNEL_TYPE.ANNOUNCEMENT_THREAD,
  CHANNEL_TYPE.PUBLIC_THREAD,
  CHANNEL_TYPE.PRIVATE_THREAD,
]);

const SELECT_TYPES: ReadonlySet<number> = new Set([
  COMPONENT_TYPE.STRING_SELECT,
  COMPONENT_TYPE.USER_SELECT,
  COMPONENT_TYPE.ROLE_SELECT,
  COMPONENT_TYPE.MENTIONABLE_SELECT,
  COMPONENT_TYPE.CHANNEL_SELECT,
]);

/** documented: components/reference: what may stand at the top of a message that has the components flag. */
const TOP_LEVEL_WITH_FLAG: ReadonlySet<number> = new Set([
  COMPONENT_TYPE.ACTION_ROW,
  COMPONENT_TYPE.SECTION,
  COMPONENT_TYPE.TEXT_DISPLAY,
  COMPONENT_TYPE.MEDIA_GALLERY,
  COMPONENT_TYPE.FILE,
  COMPONENT_TYPE.SEPARATOR,
  COMPONENT_TYPE.CONTAINER,
]);

/** documented: resources/message (Create Message): the flags a bot may set on a new message. */
const CREATE_FLAGS =
  MESSAGE_FLAG.SUPPRESS_EMBEDS |
  MESSAGE_FLAG.SUPPRESS_NOTIFICATIONS |
  MESSAGE_FLAG.IS_VOICE_MESSAGE |
  MESSAGE_FLAG.IS_COMPONENTS_V2;

/** documented: topics/permissions (Role Structure, Default Role Colors Object): what the roles of the server have in common. */
const ROLE_DEFAULTS = {
  color: 0,
  colors: { primary_color: 0, secondary_color: null, tertiary_color: null },
  hoist: false,
  permissions: '0',
  managed: false,
  flags: 0,
};

/** One emoji as the reaction routes take it: the character itself. */
const ONE_EMOJI = /^\p{RGI_Emoji}$/v;

/** The texts of the Text Display components of a message, wherever they are nested. */
function displayedTexts(components: unknown): string[] {
  const texts: string[] = [];
  if (!Array.isArray(components)) return texts;
  for (const component of components) {
    if (!isRecord(component)) continue;
    if (component.type === COMPONENT_TYPE.TEXT_DISPLAY && typeof component.content === 'string') {
      texts.push(component.content);
    }
    texts.push(...displayedTexts(component.components));
  }
  return texts;
}

/** How many backticks stand in a row from `at` on. */
function backticksAt(text: string, at: number): number {
  let length = 0;
  while (text.charAt(at + length) === '`') length += 1;
  return length;
}

/**
 * Where the run of backticks begins that closes one of `length`, looked for from `from` on: the
 * next run of as many, and for a fence of three and more the next of three and more. -1 when the
 * text holds none.
 */
function closingBackticks(text: string, from: number, length: number): number {
  let at = text.indexOf('`', from);
  while (at !== -1) {
    const found = backticksAt(text, at);
    if (found === length || (found >= 3 && length >= 3)) return at;
    at = text.indexOf('`', at + found);
  }
  return -1;
}

/** What a backslash keeps from being read when it stands in front of it: anything but a letter, a digit and white space. */
const KEPT_BY_BACKSLASH = /^[^0-9A-Za-z\s]$/;

/**
 * A text without its code: what stands between a run of backticks and the run that closes it
 * gives way to one space, the backticks with it. A run that finds no partner is text.
 *
 * recalled, to be measured: Discord lists no mention that stands in code.
 * guess: what it takes for code when it looks for mentions, which no page says: a block between
 * two fences of three backticks and more, and inline code between two runs of one backtick or of
 * two, over as many lines as it runs. A backslash is not read: a backtick behind one opens and
 * closes code like any other.
 *
 * @param backslashKeepsBacktick The other reading, for a test that asks for it
 *   (`DiscordWorld.backslashKeepsBacktick`): outside code a backslash keeps the sign behind it
 *   from being read, so that a backtick behind one opens no code. Inside code nothing is read, a
 *   backslash neither.
 */
function outsideCode(text: string, backslashKeepsBacktick: boolean): string {
  let kept = '';
  let at = 0;
  while (at < text.length) {
    const char = text.charAt(at);
    if (char === '`') {
      const length = backticksAt(text, at);
      const close = closingBackticks(text, at + length, length);
      kept += close === -1 ? text.slice(at, at + length) : ' ';
      at = close === -1 ? at + length : close + backticksAt(text, close);
    } else if (char === '\\' && backslashKeepsBacktick && KEPT_BY_BACKSLASH.test(text.charAt(at + 1))) {
      kept += text.slice(at, at + 2);
      at += 2;
    } else {
      kept += char;
      at += 1;
    }
  }
  return kept;
}

/** Buttons and selects of a message's components, wherever they are nested. */
export function interactiveComponents(components: unknown): Json[] {
  const found: Json[] = [];
  if (!Array.isArray(components)) return found;
  for (const component of components) {
    if (!isRecord(component)) continue;
    if (typeof component.custom_id === 'string') found.push(component);
    found.push(...interactiveComponents(component.components));
    if (isRecord(component.accessory)) found.push(...interactiveComponents([component.accessory]));
  }
  return found;
}

// ----------------------------------------------------------------------------- the world

/** One Discord server with one bot in it. Holds state only; nothing here talks to anybody. */
export class DiscordWorld {
  readonly bot: FakeUser = {
    id: IDS.bot,
    username: 'bridge-bot',
    globalName: null,
    bot: true,
    webhook: false,
  };
  readonly ownerUser: FakeUser = {
    id: IDS.owner,
    username: 'owner',
    globalName: 'Owner',
    bot: false,
    webhook: false,
  };
  readonly otherBotUser: FakeUser = {
    id: IDS.otherBot,
    username: 'other-bot',
    globalName: null,
    bot: true,
    webhook: false,
  };
  readonly strangerUser: FakeUser = {
    id: IDS.stranger,
    username: 'stranger',
    globalName: 'Stranger',
    bot: false,
    webhook: false,
  };
  readonly webhookUser: FakeUser = {
    id: IDS.webhook,
    username: 'deploy-hook',
    globalName: null,
    bot: true,
    webhook: true,
  };

  /** Everybody the model knows, the webhook included, by id. */
  readonly users = new Map<string, FakeUser>();
  /** The roles of the server, by id, in the order they were made: the one everybody has is the first. */
  readonly roles = new Map<string, FakeRole>();
  /** Every channel, thread and direct-message channel, by id; a deleted one stays, marked. */
  readonly channels = new Map<string, FakeChannel>();
  /** Every click, by the id of its interaction. */
  readonly interactions = new Map<string, FakeInteraction>();
  /** Every dispatch the model produced, in order, whoever was connected. */
  readonly emitted: WorldEvent[] = [];

  /** What a person does in this server. */
  readonly owner: Person;
  readonly stranger: Person;
  readonly otherBot: Person;
  readonly webhook: Person;

  // ---- settings a test may change

  /** The privileged intents switched on in the Developer Portal. documented: events/gateway (Privileged Intents). */
  privilegedIntents: number = INTENT.MESSAGE_CONTENT;
  /**
   * How the application shows its flags: as the number and the text, as `null` in both places, or
   * in neither place. documented: resources/application (Application Structure): `flags?` and
   * `flags_new?` are optional. guess: `null`, which no page names for either; reference (Nullable
   * and Optional Resource Fields) tells the two apart, and the change log (Channel application_id
   * is Now Nullable) tells of an optional field that began to arrive as `null`.
   */
  applicationFlagsShown: 'set' | 'null' | 'missing' = 'set';
  /** The Interactions Endpoint URL of the application; with one set, clicks would not come over the gateway. */
  interactionsEndpointUrl: string | null = null;
  /**
   * The switch Public Bot of the Developer Portal: whether anybody may add the bot to a server.
   * documented: resources/application (Application Structure): `bot_public`, "When `false`, only
   * the app owner can add the app to guilds". Off, as the bot of a bridge is meant to be.
   */
  botPublic = false;
  /**
   * The switch Requires OAuth2 Code Grant of the Developer Portal: whether the bot joins a server
   * only through the full OAuth2 code grant. documented: resources/application (Application
   * Structure): `bot_require_code_grant`, "When `true`, the app's bot will only join upon
   * completion of the full OAuth2 code grant flow". Off, as the bot of a bridge is meant to be.
   */
  botRequiresCodeGrant = false;
  /** Who owns the application: the owner of the bridge, unless a test names somebody else. */
  applicationOwner: ApplicationOwner = { user: IDS.owner };
  /**
   * How long after INTERACTION_CREATE a first answer is still taken.
   * documented: interactions/receiving-and-responding (Interaction Callback): 3 seconds.
   */
  interactionDeadlineMs: number = LIMITS.interactionDeadlineMs;
  /** Discord's sizes; a test may make one small. */
  limits: { -readonly [Key in keyof typeof LIMITS]: number } = { ...LIMITS };
  /** guess: how the characters of a text are counted. No page says; UTF-16 units refuse the sooner. */
  lengthUnit: 'utf16' | 'codepoints' = 'utf16';
  /** Whether the bot holds MENTION_EVERYONE. The agreed invitation does not grant it; a server could. */
  botCanMentionEveryone = true;
  /**
   * guess: whether a backslash in front of a backtick keeps that backtick from opening or closing
   * code when Discord looks for mentions, as it is recalled to do when a client draws the message.
   * No page says. It does not, unless a test says so: a backtick counts wherever it stands, which
   * is the harder reading for a client that writes a backslash in front of a backtick and a
   * mention behind it.
   */
  backslashKeepsBacktick = false;
  /** Whether the bot holds MANAGE_THREADS and MANAGE_MESSAGES. The agreed invitation grants neither. */
  botManagesThreads = false;
  botManagesMessages = false;
  /**
   * guess: a THREAD_CREATED message appears in the parent whenever a public thread is started there.
   * documented: topics/threads names one case, a thread "created from an older message", and says
   * that older is not yet defined; resources/message adds a thread created without a message.
   */
  threadCreatedNotice = true;
  /**
   * The words the automatic moderation of the server blocks in the name of a thread; none unless
   * a test names some. documented: topics/opcodes-and-status-codes (JSON Error Codes): 200001,
   * "Title was blocked by automatic moderation".
   * guess: the name of a thread is such a title; the code comes with the status 400; a name is
   * blocked when it holds one of the words as it is written; and the bot is held to it where a
   * person, who here is the owner of the server or stands for one, is not.
   */
  blockedTitleWords: string[] = [];
  /** Where the address of an attachment points. The server puts its own address here. */
  fileOrigin = 'https://files.fake-discord.invalid';

  readonly #now: () => number;
  readonly #snowflakes: 'counting' | 'time';
  readonly #messages = new Map<string, FakeMessage>();
  readonly #byChannel = new Map<string, FakeMessage[]>();
  readonly #listeners = new Set<(event: WorldEvent) => void>();
  readonly #startedAt: number;
  #made = 0n;

  constructor(options: WorldOptions = {}) {
    this.#now = options.now ?? Date.now;
    this.#snowflakes = options.snowflakes ?? 'counting';
    this.#startedAt = this.#now();
    for (const user of [this.bot, this.ownerUser, this.otherBotUser, this.strangerUser, this.webhookUser]) {
      this.users.set(user.id, user);
    }
    this.owner = new Person(this, this.ownerUser);
    this.stranger = new Person(this, this.strangerUser);
    this.otherBot = new Person(this, this.otherBotUser);
    this.webhook = new Person(this, this.webhookUser);
    // documented: topics/permissions (Role Object): the role everybody has carries the id of the server.
    this.#newRole({ id: IDS.guild, name: '@everyone', mentionable: false });
    this.#newRole({ id: IDS.role, name: 'operators' });
    // recalled, to be measured: a bot that was invited with a permission gets a role of its own
    // name that Discord manages for it, and that nobody may mention who may not mention every role.
    this.#newRole({ id: IDS.botRole, name: this.bot.username, mentionable: false, botId: this.bot.id });
    this.addChannel({ id: IDS.channel, type: CHANNEL_TYPE.GUILD_TEXT, name: 'machine-one' });
    this.addChannel({ id: IDS.otherChannel, type: CHANNEL_TYPE.GUILD_TEXT, name: 'machine-two' });
    this.addChannel({ id: IDS.forum, type: CHANNEL_TYPE.GUILD_FORUM, name: 'tasks' });
    this.#newChannel({ id: IDS.dm, type: CHANNEL_TYPE.DM, name: '', recipientId: IDS.owner });
  }

  // --------------------------------------------------------------------------- reading the model

  /** The clock of the model. */
  now(): number {
    return this.#now();
  }

  /** A person who acts as the user with this id. */
  person(userId: string): Person {
    return new Person(this, this.#user(userId));
  }

  /** The message with this id, deleted or not; undefined when there never was one. */
  message(ref: MessageRef): FakeMessage | undefined {
    return this.#messages.get(idOf(ref));
  }

  /** The messages of a channel that are not deleted, oldest first. */
  messagesIn(channel: ChannelRef): FakeMessage[] {
    return (this.#byChannel.get(idOf(channel)) ?? []).filter((message) => !message.deleted);
  }

  /** Everything the bot posted and did not delete, oldest first, in whatever channel. */
  botMessages(): FakeMessage[] {
    return [...this.#messages.values()].filter(
      (message) => message.author.id === this.bot.id && !message.deleted,
    );
  }

  /** The threads of the server that are not deleted, in the order they were started. */
  threads(): FakeChannel[] {
    return [...this.channels.values()].filter((channel) => this.isThread(channel) && !channel.deleted);
  }

  /** The dispatches with this name, in order. */
  eventsNamed(t: string): WorldEvent[] {
    return this.emitted.filter((event) => event.t === t);
  }

  /** Be told of every dispatch the model produces from now on. Returns the function that ends it. */
  onEvent(listener: (event: WorldEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  isThread(channel: FakeChannel): boolean {
    return THREAD_TYPES.has(channel.type);
  }

  isDm(channel: FakeChannel): boolean {
    return channel.type === CHANNEL_TYPE.DM;
  }

  /** The Message Content switch of the Developer Portal. */
  get messageContentEnabled(): boolean {
    return (this.privilegedIntents & INTENT.MESSAGE_CONTENT) !== 0;
  }

  /** How long a text is, in the unit of `lengthUnit`. */
  lengthOf(text: string): number {
    return this.lengthUnit === 'utf16' ? text.length : [...text].length;
  }

  // --------------------------------------------------------------------------- building the server

  /** Add a text channel, a forum or a category to the server. */
  addChannel(spec: { id?: string; type: number; name: string; topic?: string }): FakeChannel {
    return this.#newChannel({ ...spec, guildId: IDS.guild });
  }

  /**
   * Add a role to the server: one that may be mentioned, unless the test says otherwise, and one
   * that Discord manages for a bot when the test names the bot. Discord sends GUILD_ROLE_CREATE.
   * documented: events/gateway-events (Guild Role Create): `guild_id` and `role`.
   */
  addRole(spec: { id?: string; name: string; mentionable?: boolean; botId?: string }): FakeRole {
    const role = this.#newRole(spec);
    this.#emit('GUILD_ROLE_CREATE', { guild_id: IDS.guild, role: this.roleJson(role) }, INTENT.GUILDS);
    return role;
  }

  /**
   * Change the name of a role, or whether it may be mentioned. Discord sends GUILD_ROLE_UPDATE.
   * documented: events/gateway-events (Guild Role Update): `guild_id` and `role`.
   */
  changeRole(roleId: string, change: { name?: string; mentionable?: boolean }): FakeRole {
    const role = this.#role(roleId);
    if (change.name !== undefined) role.name = change.name;
    if (change.mentionable !== undefined) role.mentionable = change.mentionable;
    this.#emit('GUILD_ROLE_UPDATE', { guild_id: IDS.guild, role: this.roleJson(role) }, INTENT.GUILDS);
    return role;
  }

  /**
   * Delete a role of the server: from then on no message mentions it. Discord sends
   * GUILD_ROLE_DELETE. documented: events/gateway-events (Guild Role Delete): `guild_id` and
   * `role_id`.
   */
  removeRole(roleId: string): void {
    const role = this.#role(roleId);
    this.roles.delete(role.id);
    this.#emit('GUILD_ROLE_DELETE', { guild_id: IDS.guild, role_id: role.id }, INTENT.GUILDS);
  }

  #newRole(spec: { id?: string; name: string; mentionable?: boolean; botId?: string }): FakeRole {
    const role: FakeRole = {
      id: spec.id ?? this.nextId(),
      name: spec.name,
      mentionable: spec.mentionable ?? true,
    };
    if (spec.botId !== undefined) role.botId = spec.botId;
    this.roles.set(role.id, role);
    return role;
  }

  #role(roleId: string): FakeRole {
    const role = this.roles.get(roleId);
    if (role === undefined) throw new Error(`the stand-in has no role ${roleId}`);
    return role;
  }

  /** Add a member to the server. */
  addMember(spec: { id?: string; username: string; bot?: boolean }): Person {
    const user: FakeUser = {
      id: spec.id ?? this.nextId(),
      username: spec.username,
      globalName: null,
      bot: spec.bot ?? false,
      webhook: false,
    };
    this.users.set(user.id, user);
    return new Person(this, user);
  }

  /**
   * The direct-message channel between the bot and a user, made when there is none.
   * documented: resources/user (Create DM): "if one already exists, it will be returned instead".
   */
  dmWith(userId: string): FakeChannel {
    const user = this.#user(userId);
    const existing = [...this.channels.values()].find(
      (channel) => this.isDm(channel) && channel.recipientId === user.id,
    );
    return existing ?? this.#newChannel({ type: CHANNEL_TYPE.DM, name: '', recipientId: user.id });
  }

  /** A new id: one more than the last, or one that carries the present time. */
  nextId(): string {
    this.#made += 1n;
    if (this.#snowflakes === 'time') return snowflakeOf(this.#now(), Number(this.#made % 4096n));
    return String(FIRST_MADE_ID + this.#made - 1n);
  }

  #newChannel(spec: Partial<FakeChannel> & { type: number; name: string }): FakeChannel {
    const now = this.#now();
    const channel: FakeChannel = {
      position: [...this.channels.values()].filter((other) => !this.isThread(other)).length,
      createdAt: now,
      archived: false,
      locked: false,
      autoArchiveMinutes: 4320,
      archiveChangedAt: now,
      members: new Map(),
      messageCount: 0,
      totalMessageSent: 0,
      topic: null,
      deleted: false,
      ...spec,
      id: spec.id ?? this.nextId(),
    };
    this.channels.set(channel.id, channel);
    this.#byChannel.set(channel.id, []);
    return channel;
  }

  #user(userId: string): FakeUser {
    const user = this.users.get(userId);
    if (user === undefined) throw new Error(`the stand-in knows no user ${userId}`);
    return user;
  }

  // --------------------------------------------------------------------------- lookups that refuse

  /** The channel, or the refusal Discord answers for one that is not there. */
  channelOrRefuse(channelId: string): FakeChannel {
    const channel = this.channels.get(channelId);
    if (channel === undefined || channel.deleted) throw refusal(10003);
    return channel;
  }

  /** The message of that channel, or the refusal Discord answers for one that is not there. */
  messageOrRefuse(channelId: string, messageId: string): FakeMessage {
    const message = this.#messages.get(messageId);
    if (message === undefined || message.deleted || message.channelId !== channelId) throw refusal(10008);
    return message;
  }

  // --------------------------------------------------------------------------- JSON

  userJson(user: FakeUser): UserPayload {
    // recalled, to be measured: the author of a webhook's message carries discriminator "0000" and bot: true.
    const json: UserPayload = {
      id: user.id,
      username: user.username,
      discriminator: user.webhook ? '0000' : '0',
      global_name: user.globalName,
      avatar: null,
    };
    if (user.bot) json.bot = true;
    return json;
  }

  /** documented: resources/guild (Guild Member Structure). */
  memberJson(user: FakeUser, withUser: boolean): Json {
    const json: Json = {
      nick: null,
      avatar: null,
      roles: [],
      joined_at: discordTime(this.#startedAt),
      premium_since: null,
      deaf: false,
      mute: false,
      flags: 0,
      pending: false,
    };
    return withUser ? { user: this.userJson(user), ...json } : json;
  }

  /** documented: resources/channel (Thread Member Structure). */
  threadMemberJson(thread: FakeChannel, userId: string): Json {
    return {
      id: thread.id,
      user_id: userId,
      join_timestamp: discordTime(thread.members.get(userId) ?? this.#now()),
      flags: 1,
    };
  }

  /** documented: resources/channel (Channel Structure and its examples). */
  channelJson(channel: FakeChannel): ChannelPayload {
    if (this.isDm(channel)) {
      const recipient = this.users.get(channel.recipientId ?? '');
      return {
        id: channel.id,
        type: channel.type,
        last_message_id: channel.lastMessageId ?? null,
        flags: 0,
        recipients: recipient === undefined ? [] : [this.userJson(recipient)],
      };
    }
    const json: ChannelPayload = {
      id: channel.id,
      type: channel.type,
      name: channel.name,
      last_message_id: channel.lastMessageId ?? null,
      flags: 0,
      rate_limit_per_user: 0,
    };
    if (channel.guildId !== undefined) json.guild_id = channel.guildId;
    if (this.isThread(channel)) {
      json.parent_id = channel.parentId ?? null;
      json.owner_id = channel.ownerId;
      json.message_count = channel.messageCount;
      json.member_count = Math.min(50, channel.members.size);
      json.total_message_sent = channel.totalMessageSent;
      json.thread_metadata = {
        archived: channel.archived,
        auto_archive_duration: channel.autoArchiveMinutes,
        archive_timestamp: discordTime(channel.archiveChangedAt),
        locked: channel.locked,
        create_timestamp: discordTime(channel.createdAt),
      };
      if (this.channels.get(channel.parentId ?? '')?.type === CHANNEL_TYPE.GUILD_FORUM)
        json.applied_tags = [];
      return json;
    }
    json.position = channel.position;
    json.parent_id = null;
    json.permission_overwrites = [];
    json.topic = channel.topic;
    json.nsfw = false;
    if (channel.type === CHANNEL_TYPE.GUILD_FORUM) {
      json.available_tags = [];
      json.default_reaction_emoji = null;
      json.default_sort_order = null;
      json.default_forum_layout = 0;
    }
    return json;
  }

  /** A channel as Get Channel shows it: a thread carries the bot's own membership. documented: resources/channel (Get Channel). */
  channelWithMember(channel: FakeChannel): ChannelPayload {
    const json = this.channelJson(channel);
    if (this.isThread(channel) && channel.members.has(this.bot.id)) {
      json.member = this.threadMemberJson(channel, this.bot.id);
    }
    return json;
  }

  #attachmentJson(attachment: FakeAttachment, channelId: string): Json {
    const address = `${this.fileOrigin}/attachments/${channelId}/${attachment.id}/${encodeURIComponent(attachment.filename)}`;
    const json: Json = {
      id: attachment.id,
      filename: attachment.filename,
      size: attachment.size,
      url: address,
      proxy_url: address,
      content_type: attachment.contentType,
    };
    if (attachment.description !== undefined) json.description = attachment.description;
    return json;
  }

  /** A message as the HTTP API writes it. documented: resources/message (Message Structure). */
  messageJson(message: FakeMessage, nested = false): MessagePayload {
    const json: MessagePayload = {
      id: message.id,
      channel_id: message.channelId,
      author: this.userJson(message.author),
      content: message.content,
      timestamp: discordTime(message.createdAt),
      edited_timestamp: message.editedAt === undefined ? null : discordTime(message.editedAt),
      tts: false,
      mention_everyone: message.mentionEveryone,
      mentions: message.mentions.flatMap((id) => {
        const user = this.users.get(id);
        return user === undefined ? [] : [this.userJson(user)];
      }),
      mention_roles: [...message.mentionRoles],
      attachments: message.attachments.map((attachment) =>
        this.#attachmentJson(attachment, message.channelId),
      ),
      embeds: structuredClone(message.embeds),
      pinned: message.pinned,
      type: message.type,
      flags: message.flags,
      components: structuredClone(message.components),
    };
    if (message.nonce !== undefined) json.nonce = message.nonce;
    if (message.author.webhook) json.webhook_id = message.author.id;
    if (message.reference !== undefined) {
      json.message_reference = { ...message.reference };
      // documented: resources/message: referenced_message comes with types 19 and 21, null when it was deleted.
      const resolves =
        message.type === MESSAGE_TYPE.REPLY || message.type === MESSAGE_TYPE.THREAD_STARTER_MESSAGE;
      if (resolves && !nested) {
        const referenced = this.#messages.get(message.reference.message_id ?? '');
        json.referenced_message =
          referenced === undefined || referenced.deleted ? null : this.messageJson(referenced, true);
      }
    }
    if (message.reactions.size > 0) {
      json.reactions = [...message.reactions.entries()].map(([emoji, who]) => ({
        count: who.size,
        count_details: { burst: 0, normal: who.size },
        me: who.has(this.bot.id),
        me_burst: false,
        emoji: { id: null, name: emoji },
        burst_colors: [],
      }));
    }
    const thread = this.channels.get(message.threadId ?? '');
    if (thread !== undefined && !thread.deleted) json.thread = this.channelWithMember(thread);
    if (message.interactionId !== undefined) {
      // documented: resources/message (Message Component Interaction Metadata Structure).
      const interaction = this.interactions.get(message.interactionId);
      const clicker = this.users.get(interaction?.userId ?? '');
      json.application_id = IDS.application;
      if (interaction !== undefined && clicker !== undefined) {
        json.interaction_metadata = {
          id: interaction.id,
          type: INTERACTION_TYPE.MESSAGE_COMPONENT,
          user: this.userJson(clicker),
          authorizing_integration_owners: { '0': this.channels.get(message.channelId)?.guildId ?? '0' },
          interacted_message_id: interaction.messageId,
        };
      }
    }
    return json;
  }

  /**
   * A message as the HTTP API shows it to this bot. documented: resources/message (Message
   * Structure): without the Message Content switch content, embeds, attachments and components are
   * empty, except in the bot's own messages, in direct messages and where the bot is mentioned.
   */
  messageForBot(message: FakeMessage): MessagePayload {
    const json = this.messageJson(message);
    return this.messageContentEnabled || this.#contentVisible(message) ? json : blanked(json);
  }

  /**
   * A role as Discord writes it: its position is its place among the roles of the server, and a
   * role that Discord manages for a bot says so, and names the bot in its tags. A role that
   * belongs to nobody carries no tags.
   * documented: topics/permissions (Role Structure, Role Tags Structure).
   */
  roleJson(role: FakeRole): Json {
    const json: Json = {
      ...ROLE_DEFAULTS,
      id: role.id,
      name: role.name,
      mentionable: role.mentionable,
      position: [...this.roles.keys()].indexOf(role.id),
    };
    if (role.botId === undefined) return json;
    return { ...json, managed: true, tags: { bot_id: role.botId } };
  }

  /** documented: resources/guild (Guild Structure). */
  guildJson(withCounts = false): Json {
    const json: Json = {
      id: IDS.guild,
      name: 'machines',
      icon: null,
      splash: null,
      discovery_splash: null,
      owner_id: IDS.owner,
      afk_channel_id: null,
      afk_timeout: 300,
      verification_level: 0,
      default_message_notifications: 0,
      explicit_content_filter: 0,
      roles: [...this.roles.values()].map((role) => this.roleJson(role)),
      emojis: [],
      features: [],
      mfa_level: 0,
      application_id: null,
      system_channel_id: IDS.channel,
      system_channel_flags: 0,
      rules_channel_id: null,
      vanity_url_code: null,
      description: null,
      banner: null,
      premium_tier: 0,
      preferred_locale: 'en-US',
      public_updates_channel_id: null,
      nsfw_level: 0,
      premium_progress_bar_enabled: false,
      safety_alerts_channel_id: null,
      incidents_data: null,
    };
    if (withCounts) {
      json.approximate_member_count = this.guildMembers().length;
      json.approximate_presence_count = 1;
    }
    return json;
  }

  /** The members of the server: everybody the model knows but the webhook. */
  guildMembers(): FakeUser[] {
    return [...this.users.values()].filter((user) => !user.webhook);
  }

  /** The channels of the server that are no threads and not deleted, as Get Guild Channels lists them. */
  guildChannels(): FakeChannel[] {
    return [...this.channels.values()].filter(
      (channel) => channel.guildId !== undefined && !this.isThread(channel) && !channel.deleted,
    );
  }

  /**
   * The application's public flags. documented: resources/application (Application Flags): a bot
   * in under 100 servers, as this one is, shows each privileged intent that is switched on in the
   * Developer Portal as the flag whose name ends in LIMITED.
   */
  applicationFlags(): number {
    let flags = 0;
    if ((this.privilegedIntents & INTENT.GUILD_PRESENCES) !== 0)
      flags |= APPLICATION_FLAG.GATEWAY_PRESENCE_LIMITED;
    if ((this.privilegedIntents & INTENT.GUILD_MEMBERS) !== 0)
      flags |= APPLICATION_FLAG.GATEWAY_GUILD_MEMBERS_LIMITED;
    if (this.messageContentEnabled) flags |= APPLICATION_FLAG.GATEWAY_MESSAGE_CONTENT_LIMITED;
    return flags;
  }

  /**
   * The flags as an application object carries them. documented: resources/application
   * (Application Structure, Application Flags): `flags` is a number that holds the bits up to
   * bit 30, and `flags_new` "a string-serialized integer containing the full set of flag bits".
   * A test may have them shown as `null`, or left out (`applicationFlagsShown`).
   */
  applicationFlagsJson(): { flags?: number | null; flags_new?: string | null } {
    if (this.applicationFlagsShown === 'missing') return {};
    if (this.applicationFlagsShown === 'null') return { flags: null, flags_new: null };
    const flags = this.applicationFlags();
    return { flags, flags_new: String(flags) };
  }

  /**
   * Who owns the application, as an application object says it: `owner`, which is left out when
   * nobody is named, and `team`, which is `null` unless a team owns the application.
   *
   * documented: topics/teams (Team Object, Team Member Object): a team names the user who owns it
   * as `owner_user_id` and lists its members, each with a `membership_state`, 2 for one who
   * accepted, and a `role`; "The owner role is not represented in the `role` field". resources/user
   * (User Flags): `1 << 10`, "User is a team".
   * guess: the `owner` of an application of a team is that team written as a user, with the id of
   * the team and that flag, and the member who owns the team carries the role `admin`. No page
   * says either; the example of resources/application shows an owner with the flag 1024.
   */
  #applicationOwnerJson(): { owner?: Json; team: Json | null } {
    const owner = this.applicationOwner;
    if (owner === 'unnamed') return { team: null };
    if ('user' in owner) return { owner: this.userJson(this.#user(owner.user)), team: null };
    const member = (userId: string, role: string): Json => ({
      membership_state: 2,
      team_id: owner.team,
      user: this.userJson(this.#user(userId)),
      role,
    });
    return {
      owner: {
        id: owner.team,
        username: `team${owner.team}`,
        discriminator: '0000',
        global_name: null,
        avatar: null,
        flags: 1 << 10,
      },
      team: {
        icon: null,
        id: owner.team,
        members: [
          member(owner.owner, 'admin'),
          ...(owner.members ?? []).map((userId) => member(userId, 'developer')),
        ],
        name: 'a team',
        owner_user_id: owner.owner,
      },
    };
  }

  /** documented: resources/application (Application Structure). */
  applicationJson(): Json {
    const { owner, team } = this.#applicationOwnerJson();
    return {
      id: IDS.application,
      name: 'bridge',
      icon: null,
      description: '',
      bot_public: this.botPublic,
      bot_require_code_grant: this.botRequiresCodeGrant,
      bot: this.userJson(this.bot),
      ...(owner === undefined ? {} : { owner }),
      verify_key: '0'.repeat(64),
      team,
      ...this.applicationFlagsJson(),
      interactions_endpoint_url: this.interactionsEndpointUrl,
      integration_types_config: { '0': {} },
      approximate_guild_count: 1,
    };
  }

  /**
   * The payload of GUILD_CREATE. documented: events/gateway-events (Guild Create): the guild, which
   * lists its roles (resources/guild, Guild Structure), with its channels, its active threads and,
   * without the presences intent, the bot as its only member;
   * resources/channel: `guild_id` may be missing on the channels of a guild dispatch (left out
   * here), and the member inside a thread comes without `id` and `user_id`.
   */
  guildCreateJson(): Json {
    const withoutGuild = (channel: FakeChannel): Json => {
      const { guild_id: _guild, ...rest } = this.channelJson(channel);
      return rest;
    };
    return {
      ...this.guildJson(),
      joined_at: discordTime(this.#startedAt),
      large: false,
      unavailable: false,
      member_count: this.guildMembers().length,
      voice_states: [],
      members: [this.memberJson(this.bot, true)],
      channels: this.guildChannels().map(withoutGuild),
      threads: this.threads()
        .filter((thread) => !thread.archived)
        .map((thread) => {
          const json = withoutGuild(thread);
          const joined = thread.members.get(this.bot.id);
          return joined === undefined
            ? json
            : { ...json, member: { join_timestamp: discordTime(joined), flags: 1 } };
        }),
      presences: [],
      stage_instances: [],
      guild_scheduled_events: [],
      soundboard_sounds: [],
    };
  }

  /**
   * The bot's own user as READY and Get Current User show it. documented: resources/user (User
   * Structure): the fields. recalled, to be measured: which of the optional ones a bot is shown.
   */
  botUserJson(): UserPayload {
    return { ...this.userJson(this.bot), verified: true, mfa_enabled: false, email: null, flags: 0 };
  }

  // --------------------------------------------------------------------------- events

  #emit(t: string, d: Json, intent: number, render?: (intents: number) => Json | undefined): WorldEvent {
    const event: WorldEvent = {
      t,
      d,
      intent,
      for: (intents) => {
        if (intent !== 0 && (intents & intent) === 0) return undefined;
        return render === undefined ? d : render(intents);
      },
    };
    this.emitted.push(event);
    for (const listener of [...this.#listeners]) listener(event);
    return event;
  }

  /** documented: events/gateway (Message Content Intent): what an app without the intent still reads. */
  #contentVisible(message: FakeMessage): boolean {
    const place = this.channels.get(message.channelId);
    return (
      message.author.id === this.bot.id ||
      (place !== undefined && this.isDm(place)) ||
      message.mentions.includes(this.bot.id)
    );
  }

  #guildOf(channel: FakeChannel): Json {
    return channel.guildId === undefined ? {} : { guild_id: channel.guildId };
  }

  #messageIntent(channel: FakeChannel): number {
    return this.isDm(channel) ? INTENT.DIRECT_MESSAGES : INTENT.GUILD_MESSAGES;
  }

  /**
   * MESSAGE_CREATE or MESSAGE_UPDATE. documented: events/gateway-events (Message Create): the
   * message with `guild_id`, `member` (without its user; none for a webhook) and `channel_type`.
   * An ephemeral message comes under the intent of direct messages, without `guild_id` and `member`.
   */
  #emitMessage(t: 'MESSAGE_CREATE' | 'MESSAGE_UPDATE', message: FakeMessage): WorldEvent {
    const place = this.channels.get(message.channelId);
    if (place === undefined) throw new Error(`message ${message.id} is in no channel`);
    const ephemeral = (message.flags & MESSAGE_FLAG.EPHEMERAL) !== 0;
    const json = this.messageJson(message);
    json.channel_type = place.type;
    if (place.guildId !== undefined && !ephemeral) {
      json.guild_id = place.guildId;
      if (!message.author.webhook) json.member = this.memberJson(message.author, false);
      json.mentions = json.mentions.map((user) => {
        const mentioned = this.users.get(user.id);
        return mentioned === undefined ? user : { ...user, member: this.memberJson(mentioned, false) };
      });
    }
    const visible = this.#contentVisible(message);
    const intent = ephemeral ? INTENT.DIRECT_MESSAGES : this.#messageIntent(place);
    return this.#emit(t, json, intent, (intents) =>
      visible || (intents & INTENT.MESSAGE_CONTENT) !== 0 ? json : blanked(json),
    );
  }

  /**
   * THREAD_MEMBERS_UPDATE. documented: events/gateway-events (Thread Members Update): without the
   * members intent it is sent only when the bot itself was added or removed.
   */
  #emitThreadMembers(thread: FakeChannel, added: string[], removed: string[]): void {
    const payload = (addedIds: string[], removedIds: string[]): Json | undefined => {
      if (addedIds.length === 0 && removedIds.length === 0) return undefined;
      const d: Json = {
        id: thread.id,
        guild_id: thread.guildId,
        member_count: Math.min(50, thread.members.size),
      };
      if (addedIds.length > 0) {
        d.added_members = addedIds.map((id) => {
          const user = this.users.get(id);
          const member = user === undefined ? {} : { member: this.memberJson(user, true), presence: null };
          return { ...this.threadMemberJson(thread, id), ...member };
        });
      }
      if (removedIds.length > 0) d.removed_member_ids = removedIds;
      return d;
    };
    const full = payload(added, removed);
    if (full === undefined) return;
    const own = (ids: string[]): string[] => ids.filter((id) => id === this.bot.id);
    this.#emit('THREAD_MEMBERS_UPDATE', full, INTENT.GUILDS, (intents) =>
      (intents & INTENT.GUILD_MEMBERS) !== 0 ? full : payload(own(added), own(removed)),
    );
  }

  /**
   * Somebody becomes a member of a thread: by starting it, by writing in it, by joining it or by
   * being added to it.
   *
   * documented: events/gateway-events (Thread Create): the thread is "Sent when a thread is
   * created, relevant to the current user, or when the current user is added to a thread": with
   * `newly_created` when it is created, and with a thread member object "When being added to an
   * existing private thread"; topics/threads (Gaining Access to Public Threads): "the Gateway will
   * send a Thread Create event when a user is added to _any_ thread"; (Thread Membership): Thread
   * Members Update "is always sent when the current user is added to or removed from a thread".
   * guess: the thread comes before the membership, and a bot that starts a thread is told of the
   * thread once, by the event of its creation.
   *
   * @param how `starting` for whoever starts the thread, in the same act that created it.
   */
  #join(thread: FakeChannel, userId: string, how: 'starting' | 'added' = 'added'): void {
    if (thread.members.has(userId)) return;
    thread.members.set(userId, this.#now());
    if (userId === this.bot.id && how === 'added') {
      const json = this.channelJson(thread);
      if (thread.type === CHANNEL_TYPE.PRIVATE_THREAD) json.member = this.threadMemberJson(thread, userId);
      this.#emit('THREAD_CREATE', json, INTENT.GUILDS);
    }
    this.#emitThreadMembers(thread, [userId], []);
  }

  /**
   * Archive or unarchive a thread. documented: topics/threads (Unarchiving a Thread): Thread Update,
   * then Thread Member Update for a member of the unarchived thread.
   */
  #setArchived(thread: FakeChannel, archived: boolean): void {
    if (thread.archived === archived) return;
    thread.archived = archived;
    thread.archiveChangedAt = this.#now();
    this.#emit('THREAD_UPDATE', this.channelJson(thread), INTENT.GUILDS);
    if (!archived && thread.members.has(this.bot.id)) {
      this.#emit(
        'THREAD_MEMBER_UPDATE',
        { ...this.threadMemberJson(thread, this.bot.id), guild_id: thread.guildId },
        INTENT.GUILDS,
      );
    }
  }

  // --------------------------------------------------------------------------- mentions

  /**
   * Whom the texts of a message mention: what the message carries as `mentions`, `mention_roles`
   * and `mention_everyone`.
   *
   * documented: resources/message (Message Structure): "users specifically mentioned in the
   * message", "roles specifically mentioned in this message" and "whether this message mentions
   * everyone"; reference (Message Formatting): a user is written `<@USER_ID>` or `<@!USER_ID>`,
   * a role `<@&ROLE_ID>`; resources/message (Allowed Mentions Object): without the field a
   * regular message parses users, roles and everyone, and "in interactions and webhooks, only
   * user mentions are parsed": the answer to a click, and a message of a webhook;
   * `parse` names the kinds to parse, `users` and `roles` the ids that may be mentioned; a role
   * is mentioned when it is mentionable or the author holds MENTION_EVERYONE, which @everyone
   * and @here need as well; components/reference (Text Display): a mention in a Text Display
   * counts as one in the content does.
   * recalled, to be measured: a token that stands in code mentions nobody (`outsideCode`); a
   * token mentions somebody only when the server has a user or a role of its id; a webhook is
   * no user; and what may not be mentioned is not listed.
   * guess: outside code a token counts wherever it stands, behind a backslash too, and the two
   * words count inside a longer word as well. That reading is the harder one for a client that
   * means to notify nobody.
   *
   * @param texts The content of the message and the texts of its Text Displays, each read on its own.
   */
  #mentionsOf(
    texts: readonly string[],
    allowed: unknown,
    author: FakeUser,
    viaInteraction: boolean,
  ): Pick<FakeMessage, 'mentions' | 'mentionRoles' | 'mentionEveryone'> {
    const mayMentionEveryone = author.id === this.bot.id ? this.botCanMentionEveryone : true;
    const listed = (value: unknown): Set<string> =>
      new Set(Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
    const usersOnly = viaInteraction || author.webhook;
    let users: 'all' | Set<string> = 'all';
    let roles: 'all' | Set<string> = usersOnly ? new Set() : 'all';
    let everyone = !usersOnly;
    if (isRecord(allowed)) {
      const parse = Array.isArray(allowed.parse) ? allowed.parse : [];
      users = parse.includes('users') ? 'all' : listed(allowed.users);
      roles = parse.includes('roles') ? 'all' : listed(allowed.roles);
      everyone = parse.includes('everyone');
    }
    const shown = texts.map((text) => outsideCode(text, this.backslashKeepsBacktick)).join('\n');
    const mentions = new Set<string>();
    for (const [, id = ''] of shown.matchAll(/<@!?(\d+)>/g)) {
      const user = this.users.get(id);
      const isUser = user !== undefined && !user.webhook;
      if (isUser && (users === 'all' || users.has(id))) mentions.add(id);
    }
    const mentionRoles = new Set<string>();
    for (const [, id = ''] of shown.matchAll(/<@&(\d+)>/g)) {
      const role = this.roles.get(id);
      const mayBeMentioned = role !== undefined && (role.mentionable || mayMentionEveryone);
      if (mayBeMentioned && (roles === 'all' || roles.has(id))) mentionRoles.add(id);
    }
    return {
      mentions: [...mentions],
      mentionRoles: [...mentionRoles],
      mentionEveryone: everyone && mayMentionEveryone && /@everyone|@here/.test(shown),
    };
  }

  /** documented: resources/message (Allowed Mentions Object): `parse` and the id list of the same kind exclude each other. */
  #checkAllowedMentions(allowed: unknown): void {
    if (allowed === undefined || allowed === null) return;
    if (!isRecord(allowed)) {
      throw formRefusal(
        ['allowed_mentions'],
        'MODEL_TYPE_CONVERT',
        'Only dictionaries may be used in a ModelType',
      );
    }
    const parse = Array.isArray(allowed.parse) ? allowed.parse : [];
    for (const kind of parse) {
      if (kind !== 'users' && kind !== 'roles' && kind !== 'everyone') {
        throw formRefusal(
          ['allowed_mentions', 'parse'],
          'BASE_TYPE_CHOICES',
          "Value must be one of ('roles', 'users', 'everyone').",
        );
      }
    }
    for (const kind of ['users', 'roles'] as const) {
      const ids = allowed[kind];
      if (!Array.isArray(ids)) continue;
      if (ids.length > 100) {
        throw formRefusal(
          ['allowed_mentions', kind],
          'BASE_TYPE_MAX_LENGTH',
          'Must be 100 or fewer in length.',
        );
      }
      if (ids.length > 0 && parse.includes(kind)) {
        throw formRefusal(
          ['allowed_mentions'],
          'MESSAGE_ALLOWED_MENTIONS_PARSE_EXCLUSIVE',
          `parse:["${kind}"] and ${kind}: [ids...] are mutually exclusive.`,
        );
      }
    }
  }

  // --------------------------------------------------------------------------- what a body may hold

  #tooLong(path: (string | number)[], limit: number): DiscordRefusal {
    return formRefusal(path, 'BASE_TYPE_MAX_LENGTH', `Must be ${limit} or fewer in length.`);
  }

  /**
   * documented: components/reference: without the components flag a message takes up to 5 action
   * rows and nothing else at its top; a row takes up to 5 buttons or one select and nothing else;
   * a button that sends a click has a custom_id of 1 to 100 characters that no other component of
   * the message shares, and a label of at most 80; with the flag a message takes up to 40
   * components in all, and its Text Displays up to 4000 characters together.
   */
  #checkComponents(components: unknown, withFlag: boolean): void {
    if (components === undefined || components === null) return;
    if (!Array.isArray(components)) {
      throw formRefusal(['components'], 'LIST_TYPE_CONVERT', 'Only iterables may be used in a ListType');
    }
    if (!withFlag && components.length > this.limits.rows)
      throw this.#tooLong(['components'], this.limits.rows);
    const seen = new Set<string>();
    let total = 0;
    const visit = (component: unknown, path: (string | number)[], top: boolean): void => {
      total += 1;
      if (!isRecord(component)) {
        throw formRefusal(path, 'MODEL_TYPE_CONVERT', 'Only dictionaries may be used in a ModelType');
      }
      const type = component.type;
      const misplaced = withFlag
        ? !TOP_LEVEL_WITH_FLAG.has(type as number)
        : type !== COMPONENT_TYPE.ACTION_ROW;
      if (typeof type !== 'number' || (top && misplaced)) {
        throw formRefusal(
          [...path, 'type'],
          'UNION_TYPE_CHOICES',
          'Value of field "type" is not one this place takes.',
        );
      }
      if (type === COMPONENT_TYPE.ACTION_ROW) {
        const children = Array.isArray(component.components) ? component.components : [];
        if (children.length < 1 || children.length > this.limits.buttonsPerRow) {
          throw formRefusal(
            [...path, 'components'],
            'BASE_TYPE_BAD_LENGTH',
            `Must be between 1 and ${this.limits.buttonsPerRow} in length.`,
          );
        }
        const selects = children.filter((child) => isRecord(child) && SELECT_TYPES.has(child.type as number));
        if (selects.length > 0 && children.length > 1) {
          throw formRefusal(
            [...path, 'components'],
            'COMPONENT_LAYOUT_WIDTH_EXCEEDED',
            'The specified component exceeds the maximum width',
          );
        }
        for (const [index, child] of children.entries()) {
          const held = isRecord(child) ? child.type : undefined;
          if (held !== COMPONENT_TYPE.BUTTON && !SELECT_TYPES.has(held as number)) {
            throw formRefusal(
              [...path, 'components', index, 'type'],
              'UNION_TYPE_CHOICES',
              'Value of field "type" must be one of (2, 3, 5, 6, 7, 8).',
            );
          }
          visit(child, [...path, 'components', index], false);
        }
        return;
      }
      if (type === COMPONENT_TYPE.BUTTON) this.#checkButton(component, path, seen);
      else if (SELECT_TYPES.has(type)) this.#checkSelect(component, path, seen);
      if (Array.isArray(component.components)) {
        for (const [index, child] of component.components.entries())
          visit(child, [...path, 'components', index], false);
      }
      if (component.accessory !== undefined) visit(component.accessory, [...path, 'accessory'], false);
    };
    for (const [index, component] of components.entries()) visit(component, ['components', index], true);
    if (total > this.limits.components) throw this.#tooLong(['components'], this.limits.components);
    const displayed = displayedTexts(components).reduce((sum, text) => sum + this.lengthOf(text), 0);
    if (displayed > this.limits.textDisplay) throw this.#tooLong(['components'], this.limits.textDisplay);
  }

  #checkCustomId(component: Json, path: (string | number)[], seen: Set<string>): void {
    const customId = component.custom_id;
    if (typeof customId !== 'string' || customId.length < 1) {
      throw formRefusal([...path, 'custom_id'], 'BASE_TYPE_REQUIRED', 'This field is required');
    }
    if (this.lengthOf(customId) > this.limits.customId)
      throw this.#tooLong([...path, 'custom_id'], this.limits.customId);
    if (seen.has(customId)) {
      throw formRefusal(
        [...path, 'custom_id'],
        'COMPONENT_CUSTOM_ID_DUPLICATED',
        'Component custom id cannot be duplicated',
      );
    }
    seen.add(customId);
  }

  #checkButton(button: Json, path: (string | number)[], seen: Set<string>): void {
    const style = button.style;
    if (typeof style !== 'number' || style < BUTTON_STYLE.PRIMARY || style > BUTTON_STYLE.PREMIUM) {
      throw formRefusal([...path, 'style'], 'BASE_TYPE_CHOICES', 'Value must be one of {1, 2, 3, 4, 5, 6}.');
    }
    if (typeof button.label === 'string' && this.lengthOf(button.label) > this.limits.buttonLabel) {
      throw this.#tooLong([...path, 'label'], this.limits.buttonLabel);
    }
    if (style === BUTTON_STYLE.LINK) {
      if (typeof button.url !== 'string')
        throw formRefusal([...path, 'url'], 'BASE_TYPE_REQUIRED', 'This field is required');
    } else if (style === BUTTON_STYLE.PREMIUM) {
      if (typeof button.sku_id !== 'string') {
        throw formRefusal([...path, 'sku_id'], 'BASE_TYPE_REQUIRED', 'This field is required');
      }
    } else {
      this.#checkCustomId(button, path, seen);
    }
  }

  #checkSelect(select: Json, path: (string | number)[], seen: Set<string>): void {
    this.#checkCustomId(select, path, seen);
    if (select.type !== COMPONENT_TYPE.STRING_SELECT) return;
    const options = Array.isArray(select.options) ? select.options : [];
    if (options.length < 1 || options.length > this.limits.selectOptions) {
      throw formRefusal(
        [...path, 'options'],
        'BASE_TYPE_BAD_LENGTH',
        `Must be between 1 and ${this.limits.selectOptions} in length.`,
      );
    }
  }

  /**
   * What Discord refuses in the body of a message the bot sends. documented: resources/message
   * (Create Message, Edit Message): content up to 2000 characters, up to 10 embeds, a nonce up to 25
   * characters, with the components flag no content and no embeds; topics/opcodes-and-status-codes:
   * 30015 for more than 10 files. recalled, to be measured: 40005 with status 413 for a file over
   * the size limit.
   */
  #checkBody(body: Json, uploads: FakeUpload[], flagsBefore = 0): void {
    const content = body.content;
    if (content !== undefined && content !== null && typeof content !== 'string') {
      throw formRefusal(['content'], 'STRING_TYPE_CONVERT', 'Could not interpret the value as string.');
    }
    if (typeof content === 'string' && this.lengthOf(content) > this.limits.content) {
      throw this.#tooLong(['content'], this.limits.content);
    }
    const flags = (typeof body.flags === 'number' ? body.flags : 0) | flagsBefore;
    const withFlag = (flags & MESSAGE_FLAG.IS_COMPONENTS_V2) !== 0;
    if (withFlag && typeof content === 'string' && content !== '') {
      throw formRefusal(
        ['content'],
        'MESSAGE_CANNOT_USE_LEGACY_FIELDS_WITH_COMPONENTS_V2',
        'The content field cannot be used with the components flag.',
      );
    }
    if (withFlag && Array.isArray(body.embeds) && body.embeds.length > 0) {
      throw formRefusal(
        ['embeds'],
        'MESSAGE_CANNOT_USE_LEGACY_FIELDS_WITH_COMPONENTS_V2',
        'The embeds field cannot be used with the components flag.',
      );
    }
    this.#checkComponents(body.components, withFlag);
    this.#checkAllowedMentions(body.allowed_mentions);
    if (typeof body.nonce === 'string' && body.nonce.length > this.limits.nonce) {
      throw this.#tooLong(['nonce'], this.limits.nonce);
    }
    if (Array.isArray(body.embeds) && body.embeds.length > this.limits.embeds) {
      throw this.#tooLong(['embeds'], this.limits.embeds);
    }
    if (uploads.length > this.limits.files) throw refusal(30015);
    if (uploads.some((upload) => upload.bytes.byteLength > this.limits.fileBytes)) throw refusal(40005);
  }

  /** documented: resources/message (Create Message): one of content, embeds, sticker_ids, components, files or a poll is required. */
  #isEmpty(parts: {
    content: string;
    embeds: unknown[];
    components: unknown[];
    files: number;
    other?: boolean;
  }): boolean {
    return (
      parts.content.trim() === '' &&
      parts.embeds.length === 0 &&
      parts.components.length === 0 &&
      parts.files === 0 &&
      parts.other !== true
    );
  }

  #storeUploads(body: Json, uploads: FakeUpload[]): FakeAttachment[] {
    // documented: reference (Uploading Files): the `n` of `files[n]` is the id by which `attachments` names a new file.
    const described = new Map<string, Json>();
    if (Array.isArray(body.attachments)) {
      for (const item of body.attachments) if (isRecord(item)) described.set(String(item.id), item);
    }
    return uploads.map((upload) => {
      const meta = described.get(/^files\[(\d+)\]$/.exec(upload.field)?.[1] ?? '');
      const attachment: FakeAttachment = {
        id: this.nextId(),
        filename: typeof meta?.filename === 'string' ? meta.filename : upload.filename,
        size: upload.bytes.byteLength,
        contentType: upload.contentType,
        bytes: upload.bytes,
      };
      if (typeof meta?.description === 'string') attachment.description = meta.description;
      return attachment;
    });
  }

  /** The attachment with this id, for the address a message names it by. */
  attachment(attachmentId: string): FakeAttachment | undefined {
    for (const message of this.#messages.values()) {
      const found = message.attachments.find((attachment) => attachment.id === attachmentId);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  // --------------------------------------------------------------------------- messages

  #insert(
    place: FakeChannel,
    author: FakeUser,
    body: Json,
    uploads: FakeUpload[],
    options: { type?: number; id?: string; interaction?: FakeInteraction } = {},
  ): FakeMessage {
    const content = typeof body.content === 'string' ? body.content : '';
    const byBot = author.id === this.bot.id;
    const viaInteraction = options.interaction !== undefined;
    const flags = typeof body.flags === 'number' ? body.flags : 0;
    const settable = byBot ? CREATE_FLAGS | (viaInteraction ? MESSAGE_FLAG.EPHEMERAL : 0) : ~0;
    const message: FakeMessage = {
      id: options.id ?? this.nextId(),
      channelId: place.id,
      author,
      content,
      createdAt: this.#now(),
      type: options.type ?? MESSAGE_TYPE.DEFAULT,
      flags: flags & settable,
      components: Array.isArray(body.components) ? (structuredClone(body.components) as unknown[]) : [],
      embeds: Array.isArray(body.embeds) ? (structuredClone(body.embeds) as unknown[]) : [],
      attachments: this.#storeUploads(body, uploads),
      ...this.#mentionsOf(
        [content, ...displayedTexts(body.components)],
        body.allowed_mentions,
        author,
        viaInteraction,
      ),
      pinned: false,
      reactions: new Map(),
      allowedMentions:
        body.allowed_mentions === undefined ? undefined : structuredClone(body.allowed_mentions),
      sent: [],
      deleted: false,
    };
    if (typeof body.nonce === 'string' || typeof body.nonce === 'number') message.nonce = body.nonce;
    if (options.interaction !== undefined) message.interactionId = options.interaction.id;
    this.#applyReference(message, place, body, byBot);
    this.#byChannel.get(place.id)?.push(message);
    this.#messages.set(message.id, message);
    place.lastMessageId = message.id;
    if (this.isThread(place)) {
      if (message.id !== place.id) place.messageCount += 1;
      place.totalMessageSent += 1;
    }
    return message;
  }

  /**
   * Make the message a reply when its body names one. documented: resources/message (Message
   * Reference Object, Create Message): a reply has type 19; the message replied to must exist and
   * be no system message, unless fail_if_not_exists is false, which sends an ordinary message;
   * (Allowed Mentions Object): `replied_user` says "For replies, whether to mention the author of
   * the message being replied to, defaults to false", and a regular message without the field is
   * read as one that sends `parse` with the three kinds, which names no `replied_user`. So a
   * reply mentions the author it answers only when its allowed_mentions say `replied_user: true`.
   * recalled, to be measured: such an author stands in `mentions` like a user the text names.
   * guess: also when the author answers a message of its own.
   */
  #applyReference(message: FakeMessage, place: FakeChannel, body: Json, byBot: boolean): void {
    const reference = isRecord(body.message_reference) ? body.message_reference : undefined;
    if (reference === undefined) return;
    const target = this.#messages.get(String(reference.message_id ?? ''));
    const usable = target !== undefined && !target.deleted && target.channelId === place.id;
    if (!usable) {
      if (reference.fail_if_not_exists === false) return;
      throw formRefusal(['message_reference'], 'REPLIES_UNKNOWN_MESSAGE', 'Unknown message');
    }
    const typed = target.type === MESSAGE_TYPE.DEFAULT || target.type === MESSAGE_TYPE.REPLY;
    if (byBot && !typed) {
      throw formRefusal(
        ['message_reference'],
        'REPLIES_CANNOT_REPLY_TO_SYSTEM_MESSAGE',
        'Cannot reply to a system message',
      );
    }
    message.type = MESSAGE_TYPE.REPLY;
    message.reference = {
      message_id: target.id,
      channel_id: target.channelId,
      ...this.#guildOfReference(place),
    };
    const pings = isRecord(body.allowed_mentions) && body.allowed_mentions.replied_user === true;
    if (!pings || target.author.webhook) return;
    message.repliedUserId = target.author.id;
    if (!message.mentions.includes(target.author.id)) message.mentions.push(target.author.id);
  }

  #guildOfReference(place: FakeChannel): { guild_id?: string } {
    return place.guildId === undefined ? {} : { guild_id: place.guildId };
  }

  /**
   * A message arrives in a channel, whoever wrote it, and Discord sends MESSAGE_CREATE for it.
   *
   * documented: resources/message (Create Message); topics/threads: a message cannot be sent
   * directly into a forum (40058), sending into an archived thread unarchives it unless it is
   * locked, and whoever writes in a thread becomes a member of it; resources/message: with
   * enforce_nonce an earlier message of the same author and nonce is returned and none is made.
   */
  createMessage(
    channelId: string,
    author: FakeUser,
    body: Json,
    uploads: FakeUpload[] = [],
    options: { id?: string; interaction?: FakeInteraction } = {},
  ): FakeMessage {
    const place = this.channelOrRefuse(channelId);
    const byBot = author.id === this.bot.id;
    if (place.type === CHANNEL_TYPE.GUILD_FORUM || place.type === CHANNEL_TYPE.GUILD_MEDIA)
      throw refusal(40058);
    if (place.type === CHANNEL_TYPE.GUILD_CATEGORY) throw refusal(50008);
    if (byBot) {
      this.#checkBody(body, uploads);
      const empty = this.#isEmpty({
        content: typeof body.content === 'string' ? body.content : '',
        embeds: Array.isArray(body.embeds) ? body.embeds : [],
        components: Array.isArray(body.components) ? body.components : [],
        files: uploads.length,
        other: (Array.isArray(body.sticker_ids) && body.sticker_ids.length > 0) || body.poll !== undefined,
      });
      if (empty) throw refusal(50006);
    }
    if (this.isThread(place) && place.locked && byBot && !this.botManagesThreads) throw refusal(160005);
    if (byBot && body.enforce_nonce === true && body.nonce !== undefined) {
      const since = this.#now() - this.limits.nonceWindowMs;
      const earlier = this.messagesIn(place).find(
        (message) =>
          message.author.id === author.id && message.nonce === body.nonce && message.createdAt >= since,
      );
      if (earlier !== undefined) return earlier;
    }
    const message = this.#insert(place, author, body, uploads, options);
    // Only a message that was made reopens a thread: a refused one leaves it as it was.
    if (this.isThread(place)) this.#setArchived(place, false);
    if (byBot)
      message.sent.push({
        kind: options.interaction === undefined ? 'create' : 'callback',
        body: structuredClone(body),
      });
    if (this.isThread(place) && !author.webhook) this.#join(place, author.id);
    this.#emitMessage('MESSAGE_CREATE', message);
    return message;
  }

  /**
   * Change a message. documented: resources/message (Edit Message): only the author may change
   * content, embeds and components (50005); when the content changes (under the components flag:
   * the components), the mentions are worked out again from this request's allowed_mentions, and
   * with none in it by the defaults, whatever the message was created with; of the flags only
   * SUPPRESS_EMBEDS can be set and cleared, the components flag can only be set; `attachments`
   * lists the files that stay; Message Update is sent. topics/threads: no edit in an archived
   * thread (50083).
   */
  editMessage(
    channelId: string,
    messageId: string,
    actor: FakeUser,
    body: Json,
    uploads: FakeUpload[] = [],
    viaInteraction = false,
  ): FakeMessage {
    const place = this.channelOrRefuse(channelId);
    const message = this.messageOrRefuse(channelId, messageId);
    const byBot = actor.id === this.bot.id;
    if (message.author.id !== actor.id) throw refusal(50005);
    if (this.isThread(place) && place.archived) throw refusal(50083);
    if (this.isThread(place) && place.locked && byBot && !this.botManagesThreads) throw refusal(160005);
    if (byBot) this.#checkBody(body, uploads, message.flags);
    const next = {
      content: 'content' in body ? (typeof body.content === 'string' ? body.content : '') : message.content,
      embeds: 'embeds' in body ? (Array.isArray(body.embeds) ? body.embeds : []) : message.embeds,
      components:
        'components' in body ? (Array.isArray(body.components) ? body.components : []) : message.components,
    };
    const kept = Array.isArray(body.attachments)
      ? message.attachments.filter((attachment) =>
          (body.attachments as unknown[]).some((item) => isRecord(item) && String(item.id) === attachment.id),
        )
      : message.attachments;
    if (byBot && this.#isEmpty({ ...next, files: kept.length + uploads.length })) throw refusal(50006);
    const flagsAfter = typeof body.flags === 'number' ? message.flags | body.flags : message.flags;
    const withFlag = (flagsAfter & MESSAGE_FLAG.IS_COMPONENTS_V2) !== 0;
    // documented: resources/message (Edit Message): an edit that sets the components flag has to empty content and embeds.
    if (byBot && withFlag && (next.content !== '' || next.embeds.length > 0)) {
      throw formRefusal(
        [next.content !== '' ? 'content' : 'embeds'],
        'MESSAGE_CANNOT_USE_LEGACY_FIELDS_WITH_COMPONENTS_V2',
        'The field cannot be used with the components flag.',
      );
    }
    const shownInComponents = withFlag && 'components' in body;
    if ('content' in body || shownInComponents) {
      // guess: the time of the last edit moves with the text of a message, and with nothing else.
      message.content = next.content;
      message.editedAt = this.#now();
      const shown = [next.content, ...displayedTexts(next.components)];
      Object.assign(message, this.#mentionsOf(shown, body.allowed_mentions, actor, viaInteraction));
      // guess: the mention a reply made of the author it answers stays, whatever an edit says.
      const replied = message.repliedUserId;
      if (replied !== undefined && !message.mentions.includes(replied)) message.mentions.push(replied);
    }
    message.allowedMentions =
      body.allowed_mentions === undefined ? undefined : structuredClone(body.allowed_mentions);
    message.embeds = structuredClone(next.embeds) as unknown[];
    message.components = structuredClone(next.components) as unknown[];
    message.attachments = [...kept, ...this.#storeUploads(body, uploads)];
    if (typeof body.flags === 'number') {
      const toggled =
        (message.flags & ~MESSAGE_FLAG.SUPPRESS_EMBEDS) | (body.flags & MESSAGE_FLAG.SUPPRESS_EMBEDS);
      message.flags = toggled | (body.flags & MESSAGE_FLAG.IS_COMPONENTS_V2);
    }
    if (byBot) message.sent.push({ kind: viaInteraction ? 'callback' : 'edit', body: structuredClone(body) });
    this.#emitMessage('MESSAGE_UPDATE', message);
    return message;
  }

  /**
   * Discord itself changes a message, and nobody edited it: the preview of a link appears, a flag
   * is set. MESSAGE_UPDATE is sent and the time of the last edit stays as it was.
   * documented: events/gateway-events (Message Update): the payload is the message again.
   * recalled, to be measured: that a preview arrives this way.
   */
  amend(ref: MessageRef, fields: Partial<Pick<FakeMessage, 'embeds' | 'flags' | 'pinned'>>): MessagePayload {
    const message = this.#messages.get(idOf(ref));
    if (message === undefined || message.deleted) throw new Error(`there is no message ${idOf(ref)}`);
    Object.assign(message, fields);
    return this.#emitMessage('MESSAGE_UPDATE', message).d as MessagePayload;
  }

  /**
   * Delete a message. documented: resources/message (Delete Message): another's message needs
   * MANAGE_MESSAGES; Message Delete is sent with the ids of the message, the channel and the guild
   * and nothing else. topics/threads: the thread started from a deleted message stays.
   */
  deleteMessage(channelId: string, messageId: string, actor: FakeUser): WorldEvent {
    const place = this.channelOrRefuse(channelId);
    const message = this.messageOrRefuse(channelId, messageId);
    if (actor.id === this.bot.id && message.author.id !== actor.id && !this.botManagesMessages)
      throw refusal(50013);
    message.deleted = true;
    if (this.isThread(place) && message.id !== place.id)
      place.messageCount = Math.max(0, place.messageCount - 1);
    return this.#emit(
      'MESSAGE_DELETE',
      { id: message.id, channel_id: channelId, ...this.#guildOf(place) },
      this.#messageIntent(place),
    );
  }

  /**
   * The messages of a channel as Get Channel Messages lists them. documented: resources/message
   * (Get Channel Messages): newest first, 1 to 100 of them, 50 unless asked, before, after or around
   * an id. recalled, to be measured: a thread started from a message lists a message of type 21 with
   * the thread's own id as its first.
   */
  listMessages(
    channelId: string,
    query: { limit?: number; before?: string; after?: string; around?: string },
  ): FakeMessage[] {
    const place = this.channelOrRefuse(channelId);
    const all = [...this.#starterOf(place), ...this.messagesIn(place)];
    const limit = Math.min(100, Math.max(1, query.limit ?? 50));
    const position = (id: string): bigint => BigInt(id);
    if (query.before !== undefined) {
      const edge = position(query.before);
      return all
        .filter((message) => position(message.id) < edge)
        .reverse()
        .slice(0, limit);
    }
    if (query.after !== undefined) {
      const edge = position(query.after);
      return all
        .filter((message) => position(message.id) > edge)
        .slice(0, limit)
        .reverse();
    }
    if (query.around !== undefined) {
      const index = Math.max(
        0,
        all.findIndex((message) => message.id === query.around),
      );
      const from = Math.max(0, index - Math.floor(limit / 2));
      return all.slice(from, from + limit).reverse();
    }
    return all.reverse().slice(0, limit);
  }

  /** The first message of a thread that was started from a message: type 21, a reference and nothing else. */
  #starterOf(place: FakeChannel): FakeMessage[] {
    const source = this.#messages.get(place.id);
    if (!this.isThread(place) || source === undefined || source.channelId === place.id) return [];
    return [
      {
        id: place.id,
        channelId: place.id,
        author: source.author,
        content: '',
        createdAt: place.createdAt,
        type: MESSAGE_TYPE.THREAD_STARTER_MESSAGE,
        flags: 0,
        components: [],
        embeds: [],
        attachments: [],
        mentions: [],
        mentionRoles: [],
        mentionEveryone: false,
        pinned: false,
        reference: { message_id: source.id, channel_id: source.channelId, ...this.#guildOfReference(place) },
        reactions: new Map(),
        allowedMentions: undefined,
        sent: [],
        deleted: false,
      },
    ];
  }

  // --------------------------------------------------------------------------- reactions, typing, system messages

  /**
   * Add or take back a reaction. documented: resources/message (Create Reaction): the emoji stands
   * in the path, a custom one as name:id, and what is no emoji fails with 10014; Message Reaction Add
   * is sent.
   * topics/opcodes-and-status-codes: at most 20 different reactions (30010). topics/threads: none in
   * an archived thread (50083). guess: a name such as "eyes" is answered with 10014 too, and so is
   * every custom emoji, since the server has none.
   */
  react(
    channelId: string,
    messageId: string,
    emoji: string,
    actor: FakeUser,
    add: boolean,
  ): WorldEvent | undefined {
    const place = this.channelOrRefuse(channelId);
    const message = this.messageOrRefuse(channelId, messageId);
    if (!ONE_EMOJI.test(emoji)) throw refusal(10014);
    if (this.isThread(place) && place.archived) throw refusal(50083);
    const who = message.reactions.get(emoji) ?? new Set<string>();
    if (add) {
      if (who.size === 0 && message.reactions.size >= this.limits.reactions) throw refusal(30010);
      if (who.has(actor.id)) return undefined;
      who.add(actor.id);
      message.reactions.set(emoji, who);
    } else {
      if (!who.delete(actor.id)) return undefined;
      if (who.size === 0) message.reactions.delete(emoji);
    }
    // documented: events/gateway-events (Message Reaction Add, Message Reaction Remove).
    const d: Json = {
      user_id: actor.id,
      channel_id: channelId,
      message_id: messageId,
      ...this.#guildOf(place),
      emoji: { id: null, name: emoji },
      burst: false,
      type: 0,
    };
    if (add) {
      d.message_author_id = message.author.id;
      if (place.guildId !== undefined) d.member = this.memberJson(actor, true);
    }
    const intent = this.isDm(place) ? INTENT.DIRECT_MESSAGE_REACTIONS : INTENT.GUILD_MESSAGE_REACTIONS;
    return this.#emit(add ? 'MESSAGE_REACTION_ADD' : 'MESSAGE_REACTION_REMOVE', d, intent);
  }

  /** documented: resources/channel (Trigger Typing Indicator), events/gateway-events (Typing Start). */
  typing(channelId: string, actor: FakeUser): WorldEvent {
    const place = this.channelOrRefuse(channelId);
    const d: Json = {
      channel_id: channelId,
      ...this.#guildOf(place),
      user_id: actor.id,
      timestamp: Math.floor(this.#now() / 1000),
    };
    if (place.guildId !== undefined) d.member = this.memberJson(actor, true);
    return this.#emit(
      'TYPING_START',
      d,
      this.isDm(place) ? INTENT.DIRECT_MESSAGE_TYPING : INTENT.GUILD_MESSAGE_TYPING,
    );
  }

  /**
   * A system message: one whose author is whoever did something, and that nobody typed.
   * documented: resources/message (Message Types), topics/threads (New Message Types).
   */
  systemMessage(
    channelId: string,
    actor: FakeUser,
    type: number,
    fields: Partial<FakeMessage> = {},
  ): FakeMessage {
    const place = this.channelOrRefuse(channelId);
    const message = this.#insert(place, actor, {}, [], { type });
    Object.assign(message, fields);
    this.#emitMessage('MESSAGE_CREATE', message);
    return message;
  }

  // --------------------------------------------------------------------------- threads

  /**
   * The name a thread gets, or the refusal of a name Discord does not take. documented:
   * resources/channel (Start Thread from Message): a name of 1 to 100 characters; reference
   * (Error Messages): the refusal of a field leads to it by its key; for a name the automatic
   * moderation blocks see `blockedTitleWords`.
   */
  #threadName(name: unknown, actor: FakeUser): string {
    if (typeof name !== 'string' || name.length < 1) {
      throw formRefusal(['name'], 'BASE_TYPE_REQUIRED', 'This field is required');
    }
    if (this.lengthOf(name) > this.limits.threadName) {
      throw formRefusal(
        ['name'],
        'BASE_TYPE_BAD_LENGTH',
        `Must be between 1 and ${this.limits.threadName} in length.`,
      );
    }
    const blocked = this.blockedTitleWords.some((word) => word !== '' && name.includes(word));
    if (blocked && actor.id === this.bot.id) throw refusal(200001);
    return name;
  }

  #archiveMinutes(value: unknown): number {
    if (value === undefined || value === null) return 4320;
    if (typeof value === 'number' && AUTO_ARCHIVE_MINUTES.includes(value)) return value;
    throw formRefusal(
      ['auto_archive_duration'],
      'BASE_TYPE_CHOICES',
      'Value must be one of {60, 1440, 4320, 10080}.',
    );
  }

  #announceThread(thread: FakeChannel, starter: FakeUser, parent: FakeChannel): void {
    // documented: events/gateway-events (Thread Create): the channel with `newly_created`.
    this.#emit('THREAD_CREATE', { ...this.channelJson(thread), newly_created: true }, INTENT.GUILDS);
    this.#join(thread, starter.id, 'starting');
    parent.lastMessageId = parent.type === CHANNEL_TYPE.GUILD_FORUM ? thread.id : parent.lastMessageId;
  }

  /** documented: topics/threads (New Message Types): THREAD_CREATED in the parent, its content the thread's name, its reference the thread. */
  #noticeOfThread(thread: FakeChannel, starter: FakeUser, parent: FakeChannel): void {
    if (!this.threadCreatedNotice) return;
    this.systemMessage(parent.id, starter, MESSAGE_TYPE.THREAD_CREATED, {
      content: thread.name,
      reference: { channel_id: thread.id, ...this.#guildOfReference(thread) },
    });
  }

  /**
   * Start a thread on a message. documented: resources/channel (Start Thread from Message): in a
   * text channel it makes a public thread whose id is the id of the message, so a message has one
   * thread at most (160004); Thread Create and Message Update are sent.
   */
  startThreadFromMessage(channelId: string, messageId: string, starter: FakeUser, body: Json): FakeChannel {
    const place = this.channelOrRefuse(channelId);
    if (place.type !== CHANNEL_TYPE.GUILD_TEXT && place.type !== CHANNEL_TYPE.GUILD_ANNOUNCEMENT)
      throw refusal(50024);
    const source = this.messageOrRefuse(channelId, messageId);
    if (source.threadId !== undefined) throw refusal(160004);
    if (source.type !== MESSAGE_TYPE.DEFAULT && source.type !== MESSAGE_TYPE.REPLY) throw refusal(50021);
    const name = this.#threadName(body.name, starter);
    const thread = this.#newChannel({
      id: source.id,
      type:
        place.type === CHANNEL_TYPE.GUILD_TEXT
          ? CHANNEL_TYPE.PUBLIC_THREAD
          : CHANNEL_TYPE.ANNOUNCEMENT_THREAD,
      name,
      guildId: IDS.guild,
      parentId: place.id,
      ownerId: starter.id,
      autoArchiveMinutes: this.#archiveMinutes(body.auto_archive_duration),
    });
    source.threadId = thread.id;
    source.flags |= MESSAGE_FLAG.HAS_THREAD;
    this.#announceThread(thread, starter, place);
    this.#emitMessage('MESSAGE_UPDATE', source);
    this.#noticeOfThread(thread, starter, place);
    return thread;
  }

  /**
   * Start a thread that hangs on no message, or a post in a forum. documented: resources/channel
   * (Start Thread without Message): the type is a private thread unless the body names another;
   * (Start Thread in Forum or Media Channel): a public thread and a first message of the same id,
   * Thread Create and Message Create are sent.
   */
  startThread(
    channelId: string,
    starter: FakeUser,
    body: Json,
    uploads: FakeUpload[] = [],
  ): { thread: FakeChannel; first?: FakeMessage } {
    const place = this.channelOrRefuse(channelId);
    const name = this.#threadName(body.name, starter);
    const autoArchiveMinutes = this.#archiveMinutes(body.auto_archive_duration);
    const common = { name, guildId: IDS.guild, parentId: place.id, ownerId: starter.id, autoArchiveMinutes };
    if (place.type === CHANNEL_TYPE.GUILD_FORUM || place.type === CHANNEL_TYPE.GUILD_MEDIA) {
      const first = isRecord(body.message) ? body.message : {};
      if (starter.id === this.bot.id) {
        this.#checkBody(first, uploads);
        const empty = this.#isEmpty({
          content: typeof first.content === 'string' ? first.content : '',
          embeds: Array.isArray(first.embeds) ? first.embeds : [],
          components: Array.isArray(first.components) ? first.components : [],
          files: uploads.length,
        });
        if (empty) throw refusal(50006);
      }
      const thread = this.#newChannel({ ...common, type: CHANNEL_TYPE.PUBLIC_THREAD });
      this.#announceThread(thread, starter, place);
      return { thread, first: this.createMessage(thread.id, starter, first, uploads, { id: thread.id }) };
    }
    if (place.type !== CHANNEL_TYPE.GUILD_TEXT) throw refusal(50024);
    const type = body.type === undefined ? CHANNEL_TYPE.PRIVATE_THREAD : body.type;
    if (type !== CHANNEL_TYPE.PUBLIC_THREAD && type !== CHANNEL_TYPE.PRIVATE_THREAD) {
      throw formRefusal(['type'], 'BASE_TYPE_CHOICES', 'Value must be one of {10, 11, 12}.');
    }
    const thread = this.#newChannel({ ...common, type });
    this.#announceThread(thread, starter, place);
    if (type === CHANNEL_TYPE.PUBLIC_THREAD) this.#noticeOfThread(thread, starter, place);
    return { thread };
  }

  /**
   * Rename, archive, unarchive or lock a thread. documented: resources/channel (Modify Channel,
   * Thread) and topics/threads (Editing & Deleting Threads): an archived thread takes no change
   * but being unarchived (50083); a locked one is unarchived only with MANAGE_THREADS; name,
   * archiving and the duration are the starter's or a moderator's to change, locking a moderator's;
   * Thread Update is sent, and a rename leaves a CHANNEL_NAME_CHANGE message in the thread.
   * guess: 160005 for the bot in a locked thread, 50013 for a change that is not its to make.
   */
  modifyChannel(channelId: string, actor: FakeUser, body: Json): FakeChannel {
    const thread = this.channelOrRefuse(channelId);
    const byBot = actor.id === this.bot.id;
    if (!this.isThread(thread)) {
      // The bot manages no channels: the agreed invitation grants no MANAGE_CHANNELS.
      if (byBot) throw refusal(50013);
      if (typeof body.name === 'string') thread.name = body.name;
      this.#emit('CHANNEL_UPDATE', this.channelJson(thread), INTENT.GUILDS);
      return thread;
    }
    const moderator = !byBot || this.botManagesThreads;
    const starter = thread.ownerId === actor.id;
    if (thread.archived && body.archived !== false) throw refusal(50083);
    if (thread.locked && !moderator) throw refusal(160005);
    if ('locked' in body && !moderator) throw refusal(50013);
    const startersToChange = 'name' in body || body.archived === true || 'auto_archive_duration' in body;
    if (startersToChange && !moderator && !starter) throw refusal(50013);
    let changed = false;
    const renamed = typeof body.name === 'string' && body.name !== thread.name;
    if (typeof body.name === 'string') {
      thread.name = this.#threadName(body.name, actor);
      changed = true;
    }
    if (body.auto_archive_duration !== undefined) {
      thread.autoArchiveMinutes = this.#archiveMinutes(body.auto_archive_duration);
      thread.archiveChangedAt = this.#now();
      changed = true;
    }
    if (typeof body.locked === 'boolean' && body.locked !== thread.locked) {
      thread.locked = body.locked;
      changed = true;
    }
    if (typeof body.archived === 'boolean' && body.archived !== thread.archived)
      this.#setArchived(thread, body.archived);
    else if (changed) this.#emit('THREAD_UPDATE', this.channelJson(thread), INTENT.GUILDS);
    if (renamed)
      this.systemMessage(thread.id, actor, MESSAGE_TYPE.CHANNEL_NAME_CHANGE, { content: thread.name });
    return thread;
  }

  /** documented: events/gateway-events (Thread Delete): only id, guild_id, parent_id and type. */
  deleteThread(channelId: string): WorldEvent {
    const thread = this.channelOrRefuse(channelId);
    thread.deleted = true;
    return this.#emit(
      'THREAD_DELETE',
      { id: thread.id, guild_id: thread.guildId, parent_id: thread.parentId, type: thread.type },
      INTENT.GUILDS,
    );
  }

  /**
   * Add somebody to a thread. documented: resources/channel (Join Thread, Add Thread Member): not
   * in an archived thread (50083), nothing happens for a member; topics/threads: RECIPIENT_ADD
   * when somebody is added by someone else.
   */
  addThreadMember(channelId: string, userId: string, actor: FakeUser): void {
    const thread = this.channelOrRefuse(channelId);
    if (!this.isThread(thread)) throw refusal(50024);
    if (thread.archived) throw refusal(50083);
    if (!this.users.has(userId)) throw refusal(10013);
    if (thread.members.has(userId)) return;
    this.#join(thread, userId);
    if (userId !== actor.id)
      this.systemMessage(thread.id, actor, MESSAGE_TYPE.RECIPIENT_ADD, { mentions: [userId] });
  }

  /** documented: resources/channel (Leave Thread, Remove Thread Member). */
  removeThreadMember(channelId: string, userId: string): void {
    const thread = this.channelOrRefuse(channelId);
    if (!this.isThread(thread)) throw refusal(50024);
    if (thread.archived) throw refusal(50083);
    if (thread.members.delete(userId)) this.#emitThreadMembers(thread, [], [userId]);
  }

  // --------------------------------------------------------------------------- clicks

  /**
   * The application a click on a message is for: the one whose bot wrote the message.
   *
   * documented: interactions/receiving-and-responding: "An Interaction is the message that your
   * application receives when a user uses an application command or a message component", and
   * `application_id` is the "ID of the application this interaction is for".
   * recalled, to be measured: a button stands on a message of an application only, and a click
   * on it is for that application. The model knows two applications: this bot's and the other
   * bot's. A message of anybody else carries no button a click could be made on.
   */
  #applicationOf(message: FakeMessage): string {
    if (message.author.id === this.bot.id) return IDS.application;
    if (message.author.id === this.otherBotUser.id) return IDS.otherApplication;
    throw new Error(`no application wrote message ${message.id}: there is nobody to send a click on it to`);
  }

  /**
   * Somebody presses a button or chooses from a menu, and Discord sends INTERACTION_CREATE to the
   * application the click is for (`#applicationOf`): a click on a message of another bot is made
   * and kept, and no session of this bot receives it.
   * documented: interactions/receiving-and-responding (Interaction Structure, Message Component
   * Data Structure): the clicker is `member` with its user in a server and `user` in a direct
   * message; the event needs no intent.
   */
  interact(
    messageRef: MessageRef,
    customId: string,
    clicker: FakeUser,
    values?: string[],
  ): { interaction: FakeInteraction; event: WorldEvent } {
    const message = this.#messages.get(idOf(messageRef));
    if (message === undefined || message.deleted)
      throw new Error(`there is no message ${idOf(messageRef)} to press a button on`);
    const applicationId = this.#applicationOf(message);
    const component = interactiveComponents(message.components).find(
      (candidate) => candidate.custom_id === customId,
    );
    if (component === undefined)
      throw new Error(`message ${message.id} has no component with the custom_id ${customId}`);
    if (component.disabled === true)
      throw new Error(`the component ${customId} of message ${message.id} is disabled`);
    const place = this.channelOrRefuse(message.channelId);
    const interaction: FakeInteraction = {
      id: this.nextId(),
      // recalled, to be measured: a token is a long run of URL-safe characters.
      token: randomBytes(96).toString('base64url'),
      applicationId,
      messageId: message.id,
      channelId: message.channelId,
      userId: clicker.id,
      customId,
      componentType: typeof component.type === 'number' ? component.type : COMPONENT_TYPE.BUTTON,
      createdAt: this.#now(),
      refused: [],
    };
    if (values !== undefined) interaction.values = values;
    this.interactions.set(interaction.id, interaction);
    const d: Json = {
      id: interaction.id,
      application_id: applicationId,
      type: INTERACTION_TYPE.MESSAGE_COMPONENT,
      data: {
        custom_id: customId,
        component_type: interaction.componentType,
        ...(values === undefined ? {} : { values }),
      },
      channel_id: place.id,
      channel: { id: place.id, type: place.type, ...(this.isDm(place) ? {} : { name: place.name }) },
      token: interaction.token,
      version: 1,
      message: this.messageJson(message),
      app_permissions: '0',
      locale: 'en-US',
      entitlements: [],
      authorizing_integration_owners: { '0': place.guildId ?? '0' },
      context: this.isDm(place) ? INTERACTION_CONTEXT.BOT_DM : INTERACTION_CONTEXT.GUILD,
      attachment_size_limit: this.limits.fileBytes,
    };
    if (place.guildId === undefined) d.user = this.userJson(clicker);
    else {
      d.guild_id = place.guildId;
      d.guild = { id: place.guildId, locale: 'en-US', features: [] };
      d.guild_locale = 'en-US';
      d.member = { ...this.memberJson(clicker, true), permissions: '0' };
    }
    // documented: interactions/receiving-and-responding (Receiving an Interaction): an application
    // with an Interactions Endpoint URL gets its interactions there and not over the gateway.
    const overGateway = applicationId === IDS.application && this.interactionsEndpointUrl === null;
    return {
      interaction,
      event: this.#emit('INTERACTION_CREATE', d, 0, overGateway ? undefined : () => undefined),
    };
  }

  /**
   * The first answer to a click. documented: interactions/receiving-and-responding (Interaction
   * Callback, Interaction Callback Type): it must come within 3 seconds of the event, after which
   * the token is invalid; type 6 acknowledges, type 7 changes the message the button is on, type 4
   * posts a new one, type 5 one that is filled in later. topics/opcodes-and-status-codes: 10062
   * unknown interaction, 40060 already acknowledged.
   * recalled, to be measured: that a late answer gets 10062 and a second one 40060, and their statuses.
   */
  interactionCallback(
    interactionId: string,
    token: string,
    body: Json,
    uploads: FakeUpload[] = [],
  ): { interaction: FakeInteraction; message?: FakeMessage } {
    const interaction = this.interactions.get(interactionId);
    if (interaction === undefined || interaction.token !== token) throw refusal(10062);
    const refuse = (code: 10062 | 40060): DiscordRefusal => {
      interaction.refused.push({ at: this.#now(), code });
      return refusal(code);
    };
    if (interaction.answered !== undefined) throw refuse(40060);
    if (this.#now() - interaction.createdAt > this.interactionDeadlineMs) throw refuse(10062);
    const data = isRecord(body.data) ? body.data : {};
    let message: FakeMessage | undefined;
    if (body.type === CALLBACK_TYPE.UPDATE_MESSAGE) {
      const original = this.messageOrRefuse(interaction.channelId, interaction.messageId);
      message = this.editMessage(original.channelId, original.id, original.author, data, uploads, true);
    } else if (body.type === CALLBACK_TYPE.CHANNEL_MESSAGE_WITH_SOURCE) {
      message = this.createMessage(interaction.channelId, this.bot, data, uploads, { interaction });
    } else if (body.type === CALLBACK_TYPE.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE) {
      const ephemeral = typeof data.flags === 'number' ? data.flags & MESSAGE_FLAG.EPHEMERAL : 0;
      message = this.#insert(
        this.channelOrRefuse(interaction.channelId),
        this.bot,
        { flags: ephemeral },
        [],
        { interaction },
      );
      message.flags |= MESSAGE_FLAG.LOADING;
      this.#emitMessage('MESSAGE_CREATE', message);
    } else if (body.type !== CALLBACK_TYPE.DEFERRED_UPDATE_MESSAGE) {
      throw formRefusal(['type'], 'BASE_TYPE_CHOICES', 'Value must be one of {4, 5, 6, 7, 9, 10, 12}.');
    }
    interaction.answered = { type: body.type as number, at: this.#now(), body: structuredClone(body) };
    return message === undefined ? { interaction } : { interaction, message };
  }
}

/** A message whose content the bot may not read. documented: resources/message (Message Structure). */
function blanked(json: MessagePayload): MessagePayload {
  const blank: MessagePayload = { ...json, content: '', embeds: [], attachments: [], components: [] };
  if (isRecord(json.referenced_message))
    blank.referenced_message = blanked(json.referenced_message as MessagePayload);
  return blank;
}

// ----------------------------------------------------------------------------- people

/**
 * Somebody who acts in the server: the owner, a stranger, another bot or a webhook. Each method does
 * what that person's client would do, changes the model, and returns the payload of the dispatch
 * Discord sends for it: with its documented shape and synthetic ids, ready for a converter under
 * test, and with the `id` the next call needs. What else Discord sends for the same act is in
 * `world.emitted`.
 */
export class Person {
  readonly user: FakeUser;
  readonly #world: DiscordWorld;

  constructor(world: DiscordWorld, user: FakeUser) {
    this.#world = world;
    this.user = user;
  }

  get id(): string {
    return this.user.id;
  }

  /** Do something, and return the payload of the last dispatch named `t` that Discord sends for it. */
  #act<Payload extends Json>(t: string, act: () => void): Payload {
    const from = this.#world.emitted.length;
    act();
    const event = this.#world.emitted.slice(from).findLast((candidate) => candidate.t === t);
    if (event === undefined) throw new Error(`Discord sends no ${t} for this`);
    return event.d as Payload;
  }

  #message(ref: MessageRef): FakeMessage {
    const message = this.#world.message(ref);
    if (message === undefined || message.deleted) throw new Error(`there is no message ${idOf(ref)}`);
    return message;
  }

  #uploads(files: FakeFile[]): FakeUpload[] {
    return files.map((file, index) => ({
      field: `files[${index}]`,
      filename: file.name,
      contentType: file.contentType ?? 'text/plain; charset=utf-8',
      bytes: typeof file.data === 'string' ? new TextEncoder().encode(file.data) : file.data,
    }));
  }

  /**
   * Write a message in a channel, a thread or a direct-message channel. Returns the MESSAGE_CREATE
   * payload.
   *
   * recalled, to be measured: the client of a person sends a reply with `allowed_mentions` that
   * parse the three kinds and say with `replied_user` whether the author it answers is mentioned.
   * A bot and a webhook have no such client: their reply carries the field only when the test
   * hands it in.
   */
  post(channel: ChannelRef, content: string, options: PostOptions = {}): MessagePayload {
    const body: Json = { ...options.body, content };
    if (options.replyTo !== undefined) {
      body.message_reference = { message_id: idOf(options.replyTo) };
      if (!this.user.bot) {
        body.allowed_mentions ??= {
          parse: ['users', 'roles', 'everyone'],
          replied_user: options.ping !== false,
        };
      }
    }
    return this.#act('MESSAGE_CREATE', () => {
      this.#world.createMessage(idOf(channel), this.user, body, this.#uploads(options.files ?? []));
    });
  }

  /** Write to the bot directly: a message in the direct-message channel between this person and the bot. */
  dm(content: string, options: PostOptions = {}): MessagePayload {
    return this.post(this.#world.dmWith(this.user.id), content, options);
  }

  /** Reply to a message with Discord's reply feature, in the channel of that message. */
  reply(to: MessageRef, content: string, options: PostOptions = {}): MessagePayload {
    return this.post(this.#message(to).channelId, content, { ...options, replyTo: to });
  }

  /** Send a file, with or without a text beside it. */
  postFile(channel: ChannelRef, file: FakeFile, content = ''): MessagePayload {
    return this.post(channel, content, { files: [file] });
  }

  /** Change the text of a message of one's own. Returns the MESSAGE_UPDATE payload. */
  edit(message: MessageRef, content: string): MessagePayload {
    const target = this.#message(message);
    return this.#act('MESSAGE_UPDATE', () => {
      this.#world.editMessage(target.channelId, target.id, this.user, { content });
    });
  }

  /** Delete a message. Returns the MESSAGE_DELETE payload. */
  remove(message: MessageRef): Json {
    const target = this.#message(message);
    return this.#world.deleteMessage(target.channelId, target.id, this.user).d;
  }

  /** React to a message with an emoji. Returns the MESSAGE_REACTION_ADD payload. */
  react(message: MessageRef, emoji: string): Json {
    const target = this.#message(message);
    const event = this.#world.react(target.channelId, target.id, emoji, this.user, true);
    if (event === undefined) throw new Error(`${this.user.username} has already reacted with ${emoji}`);
    return event.d;
  }

  /** Take a reaction back. Returns the MESSAGE_REACTION_REMOVE payload. */
  unreact(message: MessageRef, emoji: string): Json {
    const target = this.#message(message);
    const event = this.#world.react(target.channelId, target.id, emoji, this.user, false);
    if (event === undefined) throw new Error(`${this.user.username} has not reacted with ${emoji}`);
    return event.d;
  }

  /**
   * Press a button of a message of this bot or of the other bot. Returns the INTERACTION_CREATE
   * payload, with the token an answer needs; this bot is sent it only for a message of its own.
   */
  click(message: MessageRef, customId: string): InteractionPayload {
    return this.#world.interact(message, customId, this.user).event.d as InteractionPayload;
  }

  /** Choose from a menu of a message. Returns the INTERACTION_CREATE payload. */
  select(message: MessageRef, customId: string, values: string[]): InteractionPayload {
    return this.#world.interact(message, customId, this.user, values).event.d as InteractionPayload;
  }

  /** Show as typing. Returns the TYPING_START payload. */
  typing(channel: ChannelRef): Json {
    return this.#world.typing(idOf(channel), this.user).d;
  }

  /** Start a thread on a message. Returns the THREAD_CREATE payload; the thread has the message's id. */
  startThread(message: MessageRef, name: string): ChannelPayload {
    const target = this.#message(message);
    return this.#act('THREAD_CREATE', () => {
      this.#world.startThreadFromMessage(target.channelId, target.id, this.user, { name });
    });
  }

  /** Start a thread that hangs on no message; public unless asked otherwise. Returns the THREAD_CREATE payload. */
  startThreadWithoutMessage(
    channel: ChannelRef,
    name: string,
    options: { private?: boolean } = {},
  ): ChannelPayload {
    const type = options.private === true ? CHANNEL_TYPE.PRIVATE_THREAD : CHANNEL_TYPE.PUBLIC_THREAD;
    return this.#act('THREAD_CREATE', () => {
      this.#world.startThread(idOf(channel), this.user, { name, type });
    });
  }

  /** Start a post in a forum. Returns the THREAD_CREATE payload and the MESSAGE_CREATE payload of its first message. */
  startPost(
    forum: ChannelRef,
    title: string,
    content: string,
  ): { thread: ChannelPayload; message: MessagePayload } {
    const from = this.#world.emitted.length;
    const thread = this.#act<ChannelPayload>('THREAD_CREATE', () => {
      this.#world.startThread(idOf(forum), this.user, { name: title, message: { content } });
    });
    const first = this.#world.emitted.slice(from).findLast((event) => event.t === 'MESSAGE_CREATE');
    if (first === undefined) throw new Error('Discord sends no MESSAGE_CREATE for this');
    return { thread, message: first.d as MessagePayload };
  }

  #modify(thread: ChannelRef, body: Json): ChannelPayload {
    return this.#act('THREAD_UPDATE', () => {
      this.#world.modifyChannel(idOf(thread), this.user, body);
    });
  }

  /** Rename a thread. Returns the THREAD_UPDATE payload; a CHANNEL_NAME_CHANGE message follows in the thread. */
  renameThread(thread: ChannelRef, name: string): ChannelPayload {
    return this.#modify(thread, { name });
  }

  /** Close a thread, as its menu does. Returns the THREAD_UPDATE payload. */
  archive(thread: ChannelRef): ChannelPayload {
    return this.#modify(thread, { archived: true });
  }

  /** Reopen a thread. Returns the THREAD_UPDATE payload. */
  unarchive(thread: ChannelRef): ChannelPayload {
    return this.#modify(thread, { archived: false });
  }

  /** Lock a thread, or unlock it, as a moderator does. Returns the THREAD_UPDATE payload. */
  lock(thread: ChannelRef, locked = true): ChannelPayload {
    return this.#modify(thread, { locked });
  }

  /** Delete a thread. Returns the THREAD_DELETE payload. */
  deleteThread(thread: ChannelRef): Json {
    return this.#world.deleteThread(idOf(thread)).d;
  }

  /** Add somebody to a thread. Returns the MESSAGE_CREATE payload of the RECIPIENT_ADD message. */
  addToThread(thread: ChannelRef, userId: string): MessagePayload {
    return this.#act('MESSAGE_CREATE', () => {
      this.#world.addThreadMember(idOf(thread), userId, this.user);
    });
  }

  /**
   * A system message of any type with this person as its author, as Discord posts one when the
   * person does something. Returns the MESSAGE_CREATE payload.
   */
  system(channel: ChannelRef, type: number, fields: Partial<FakeMessage> = {}): MessagePayload {
    return this.#act('MESSAGE_CREATE', () => {
      this.#world.systemMessage(idOf(channel), this.user, type, fields);
    });
  }
}
