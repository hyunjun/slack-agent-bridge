/**
 * The chat profile: everything the core says or assumes about how a chat service writes text and
 * how much of it fits into one message.
 *
 * One value of the type `ChatProfile` holds it: the sizes of a message, a card and a file name,
 * the functions that write markup, the rule that makes text of an agent harmless, the shape and
 * the writing of a mention, the pace of the outbox, what an agent is told about how chat shows
 * its answers, the sentences that name the place where a task is started, how a click that needs
 * confirmation is confirmed, and three things the bridge is told of the chat service: whether
 * the id of a message is the time it was sent, whether a deletion names the author of the
 * message, and whether a mention that an edit adds notifies. The renderer (`renderer.ts`), the
 * judges of `cards.ts`, `safeAnswer` (`answer.ts`), the outbox, the instructions of an agent and
 * the rules of the bridge about late messages, deletions, the one mention it adds by an edit
 * and the taps of a question (`bridge.ts`) work with the chat profile they are handed, or with
 * the member of it they are handed, so a second chat service is added by writing a second chat
 * profile and an adapter.
 *
 * `slackProfile` is Slack's, and this module is the one place of the core where a size, a sign
 * or a sentence of Slack is written. `types.ts`, `cards.ts`, `chunk.ts`, `answer.ts`,
 * `outbox.ts`, `instructions.ts` and `render.ts` keep the names they had before there was a chat
 * profile, bound to its members. The daemon names the chat profile once, where it is wired
 * (`startApp`), and every other module gets it from what it is handed.
 *
 * "Chat profile", never "profile" alone: that word already means the isolated configuration an
 * agent runs in.
 *
 * This module imports `markdown-safety.ts` and nothing else. The modules that keep Slack's names
 * read their values from here when they are loaded, so a value imported from one of them would
 * be read before it exists.
 *
 * Pure: no I/O, no state.
 */

import { neutralizeMarkdown } from './markdown-safety.ts';

/** What fits into one card. Sizes are counted the way `String.length` counts: in UTF-16 code units. */
export type CardLimits = {
  /** Characters of the fallback. Slack 300. */
  readonly fallbackLength: number;
  /** Characters of the header, before the adapter escapes it. Slack 150. */
  readonly headerLength: number;
  /** Lines of one card. The header is not one of them. Slack 40. */
  readonly lines: number;
  /** Characters of one line, as it is sent. Slack 3000. */
  readonly lineLength: number;
  /** Characters of `code`. Slack 12,000. */
  readonly codeLength: number;
  /** Buttons of one card. Slack 25: what one actions block holds. */
  readonly buttons: number;
  /** Characters of a button's `actionId`. Slack 255. */
  readonly actionIdLength: number;
  /** Characters of a button's `value`. Slack 2000. */
  readonly buttonValueLength: number;
  /**
   * Characters of the parts of the dialog a button can ask before its click is delivered: its
   * title, its text, and each of its two buttons. A service that asks no such question has no
   * room for one: all three are 0, and a card of that chat profile carries no dialog. What needs
   * confirmation there takes a second tap, where the chat profile says so
   * (`ChatProfile.confirmation`). Slack 100, 300 and 30.
   */
  readonly confirmTitleLength: number;
  readonly confirmTextLength: number;
  readonly confirmButtonLength: number;
  /**
   * Characters of header, lines and code together. Slack 16,000: the limits of the parts are the
   * ones Slack documents; how large a whole message may be was not measured, so this stays well
   * below what the parts would add up to.
   */
  readonly totalLength: number;
};

/** What one message and one shared file may hold. The three judges of `cards.ts` read all of it. */
export type ChatLimits = {
  /** Longest Markdown text of one message. Slack 12,000. Longer answers are split by `chunk.ts`. */
  readonly markdownLength: number;
  /**
   * What fits into one card. A card inside these limits fits into one chat message however the
   * adapter lays it out; the renderer keeps to them, and the fake chat of the tests refuses a
   * card that does not.
   */
  readonly card: CardLimits;
  /**
   * Whether preformatted text (`Card.code`) shows a run of three backticks as written. Where it
   * does not, the run ends the preformatted text and what stands behind it is read as markup, so
   * no such run may reach `code`: the renderer keeps it out, and `cardProblem` refuses a card
   * whose code holds one. Such a chat profile says how a run is written that is to be shown
   * there all the same (`card.unfenced`). Slack true.
   */
  readonly fenceInCode: boolean;
  /** Longest name of a file that is shared as text. Slack 255. */
  readonly fileNameLength: number;
};

/**
 * How a card line, a fallback and a header are written, and how the code of a card shows what
 * preformatted text cannot hold as it is.
 */
export type LineMarkup = {
  /** `inner` in bold; `inner` is a piece of a line that is written already. Slack: one asterisk on each side. */
  bold(inner: string): string;
  /**
   * Untrusted text, on one line and clipped already, as text that does nothing wherever it
   * stands in a line or a fallback. It never writes a text shorter than it writes the beginning
   * of that text. Slack: `&`, `<` and `>` as entities.
   */
  inert(text: string): string;
  /**
   * Untrusted text, on one line, clipped and not empty, as inline code that does nothing.
   * Slack: a backtick shown as U+02CB, the three entities, a backtick on each side.
   */
  code(text: string): string;
  /**
   * A written line that was cut to its size and ends in `…`, with nothing in it that the cut
   * left half of: such a half is removed, or closed again where its start can stand as it is.
   * Never longer than `line`; it still ends in `…`; applied twice it gives what it gives once.
   * After it, what `inert` and `code` wrote in front of the cut is as harmless as it was. Slack:
   * an `&` with up to four letters in front of the `…` is removed, since every `&` of a written
   * line starts an entity.
   */
  afterCut(line: string): string;
  /**
   * Text of the configuration for a place the adapter shows as plain text (`Card.header`):
   * `text`, which is one line, without the signs that adapter cannot show as they are there.
   * Applied twice it gives what it gives once. Slack: `&`, `<`, `>`, `*`, `_`, `~` and the
   * backtick are removed, because the adapter sets the header in bold inside one section.
   */
  plain(text: string): string;
  /**
   * Text of several lines for the code of a card, where preformatted text ends at a run of
   * three backticks (`limits.fenceInCode` is false): `text` with every backtick of a run of
   * three or more written as one character that is no backtick and is there to see, and nothing
   * else changed. What it writes is as long as `text`, holds no run of three backticks, and is
   * left as it is when it is written again. The card that shows an answer as plain text is
   * written with it (`plainTextCard` of the renderer), so that a piece of an answer that holds a
   * block of code stands on that card whole. A chat profile whose preformatted text shows such
   * a run as written has no use for it. Slack: none.
   */
  unfenced?(text: string): string;
};

/**
 * How untrusted text is written into a Markdown message. The message itself is standard Markdown
 * by the contract of the chat port, so its bold, its lists and the code spans around fixed words
 * are written by the renderer.
 */
export type MarkdownMarkup = {
  /**
   * Untrusted text, on one line and clipped already, as prose that does nothing. Slack: a
   * backslash in front of Markdown punctuation, then `&`, `<` and `>` as entities.
   */
  inert(text: string): string;
  /**
   * Untrusted text, on one line, clipped and not empty, as a code span. Slack: a backtick shown
   * as U+02CB and a backtick on each side, nothing escaped, because Slack reads no token and
   * decodes no entity inside a code span.
   */
  code(text: string): string;
};

/**
 * The sentences that name the place where a task is started on a chat service, as the help and
 * the list of projects say them (`helpText` and `projectsText` of the renderer). Each is the
 * bridge's own words for the owner, in Korean, on one line and without the mark of a list item.
 * None names a place where no task is started on that chat service.
 */
export type TaskPlace = {
  /** How a task is started. Slack: by a direct message to the bot. */
  readonly starts: string;
  /**
   * What becomes of a message that starts a task and names no project, whatever the machine
   * holds: with one project the task runs there, and with several the owner is asked with
   * buttons, the default project first. The help says it.
   */
  readonly withoutProject: string;
  /** The same on a machine with several projects: the owner is asked with buttons. The list of projects says it. */
  readonly asksForProject: string;
  /** The same on a machine with one project: the task runs in the default project. The list of projects says it. */
  readonly runsInDefault: string;
};

/**
 * How a click that needs confirmation is confirmed before it counts.
 *
 * `dialog`: the button carries the dialog of the chat service (`Button.confirm`), and its click
 * is delivered once the owner has confirmed there. A button whose dialog does not fit the three
 * sizes of a dialog (`CardLimits`) is left out.
 *
 * `second_tap`: the chat service has no such dialog, and its three sizes are 0. The click takes
 * two taps on the card: the first turns the card into the question, and the second, on another
 * button of that card, is the click.
 */
export type Confirmation = 'dialog' | 'second_tap';

/** Everything the core needs to know of one chat service to write for it. See the top of this file. */
export type ChatProfile = {
  readonly limits: ChatLimits;

  /**
   * An answer as messages: the longest piece, and the number of pieces above which the answer
   * goes out as a file. A piece is no longer than the code of the card that shows it as plain
   * text can hold beside the two lines of that card and the line of a mention (`plainTextCard`
   * of the renderer): where the chat service refuses a piece as Markdown, that card takes its
   * place, and no end of the piece is cut off for its length. None is cut off for a block of
   * code in the piece either: where preformatted text ends at a run of three backticks, the
   * card shows the fences of the block as `card.unfenced` writes them. Slack 11,500 and 3.
   */
  readonly answer: { readonly chunkLength: number; readonly maxChunks: number };

  readonly card: LineMarkup;
  readonly markdown: MarkdownMarkup;

  /**
   * Makes Markdown an agent wrote harmless. Applied twice it gives what it gives once; it never
   * throws; a value that is no text gives an empty text; and what it leaves of a text that stands
   * behind `mention.write(id)` and a blank line is what it leaves of that text alone. Slack:
   * `neutralizeMarkdown`.
   */
  neutralize(text: string): string;

  readonly mention: {
    /** Whether a value is shaped like a user id of the service. Slack: `U` or `W`, then 1 to 39 capital letters and digits. */
    isUserId(id: string): boolean;
    /** The token that mentions the user with this id. Slack: `<@`, the id, `>`. */
    write(id: string): string;
    /** Characters of the longest mention. Every card keeps that much and a space free. Slack 43. */
    readonly longest: number;
    /**
     * Characters kept free in the first Markdown message of an answer for the mention and the
     * blank line behind it: at least `longest` + 2. Slack 64.
     */
    readonly room: number;
  };

  /** The pace of the outbox, as `OutboxOptions` names its four members. Slack 1000, 3000, 2000 and 30. */
  readonly pace: {
    readonly postIntervalMs: number;
    readonly activityIntervalMs: number;
    readonly activityPerSessionMs: number;
    readonly activityPerMinute: number;
  };

  /**
   * What an agent is told about how chat shows what it writes: one rule of the chat rules
   * (`instructions.ts`), on one line, without the mark of a list item.
   */
  readonly formattingRule: string;

  /** The sentences that name the place where a task is started. Slack: a direct message to the bot. */
  readonly taskPlace: TaskPlace;

  /**
   * How a click that needs confirmation is confirmed. One thing needs it: the switch of a task
   * to automatic mode, by its own button or together with the approval of a request. The
   * renderer builds the buttons of that switch by it, and the bridge takes the taps of a
   * question only under `second_tap` (`renderer.ts`, "A click that needs confirmation"). What
   * is there and is not `second_tap` is taken for `dialog`: nothing that needs confirmation is
   * offered without one. Slack `dialog`.
   */
  readonly confirmation: Confirmation;

  /**
   * Whether the id of a message (`MessageRef.ts`) is the time the message was sent, written as a
   * decimal number of seconds since the epoch. Where it is, a new message that does not say when
   * it was sent (`InboundMessage.sentAt`) is read by its id. Where it is not, no id is ever read
   * as a time, whatever it looks like: the adapter says when every new message was sent, and one
   * that does not say counts as late (`bridge.ts`, "The time a message was sent"). Slack true.
   */
  readonly messageIdIsTime: boolean;

  /**
   * Whether the chat service says who wrote a message when it reports that the message was
   * deleted. Where it does, a deletion counts only when it names the owner. Where it does not,
   * the adapter hands a deletion on without a user (`InboundMessage.userId`) where it does not
   * remember the author itself, and the bridge lets such a deletion do one thing: take back the
   * message of that id while it still waits (`bridge.ts`, "A deletion that names no user").
   * Slack true.
   */
  readonly deletionNamesAuthor: boolean;

  /**
   * Whether a mention that an edit adds to a message notifies the user it names, as a mention in
   * a new message does. The bridge adds a mention by an edit in one place: the line that says
   * that nobody chose the project of a task in time takes the place of the card that asked.
   * Where such an edit does not notify, that line takes the place of the card without the
   * mention, and the line with the mention is a new message (`bridge.ts`, "Where the line
   * goes"). Slack true: whether such an edit notifies there was not measured, and it is taken to.
   */
  readonly editNotifies: boolean;
};

/** How Slack's mrkdwn wants the three characters it reads as markup control written. */
const ENTITIES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };

function escapeMarkup(text: string): string {
  return text.replace(/[&<>]/g, (char) => ENTITIES[char] ?? char);
}

/**
 * What a Slack user id looks like: `U` or `W`, then capital letters and digits, 40 characters at
 * most. With `<@` and `>` around it that is the longest mention, 43 characters.
 */
const USER_ID = /^[UW][A-Z0-9]{1,39}$/;

/** Slack's chat profile: the one place where a Slack size, sign or sentence of the core is written. */
export const slackProfile = {
  limits: {
    markdownLength: 12_000,
    card: {
      fallbackLength: 300,
      headerLength: 150,
      lines: 40,
      lineLength: 3000,
      codeLength: 12_000,
      buttons: 25,
      actionIdLength: 255,
      buttonValueLength: 2000,
      confirmTitleLength: 100,
      confirmTextLength: 300,
      confirmButtonLength: 30,
      totalLength: 16_000,
    },
    fenceInCode: true,
    fileNameLength: 255,
  },

  answer: { chunkLength: 11_500, maxChunks: 3 },

  card: {
    bold: (inner: string): string => `*${inner}*`,
    inert: escapeMarkup,
    code: (text: string): string => `\`${escapeMarkup(text.replaceAll('`', 'ˋ'))}\``,
    afterCut: (line: string): string => line.replace(/&[a-z]{0,4}…$/, '…'),
    plain: (text: string): string => text.replace(/[&<>*_~`]/g, ''),
  },

  markdown: {
    // Measured on the real service (docs/probes.md): the entities are what keeps a mention, a
    // channel-wide notification and a link with a label from acting inside Markdown text, and a
    // backslash does not. Markdown punctuation is escaped as well, parentheses included, so that
    // a link cannot hide its target whether or not the service honours the escapes.
    inert: (text: string): string => escapeMarkup(text.replace(/[\\`*_[\]()~|]/g, '\\$&')),
    code: (text: string): string => `\`${text.replaceAll('`', 'ˋ')}\``,
  },

  neutralize: neutralizeMarkdown,

  mention: {
    isUserId: (id: string): boolean => typeof id === 'string' && USER_ID.test(id),
    write: (id: string): string => `<@${id}>`,
    longest: 43,
    room: 64,
  },

  pace: { postIntervalMs: 1000, activityIntervalMs: 3000, activityPerSessionMs: 2000, activityPerMinute: 30 },

  formattingRule:
    'Use standard Markdown: headings, lists, tables and fenced code blocks. Mentions of people and channels do not work from your text, and a link is shown with its address.',

  // A task is started by a direct message to the bot.
  taskPlace: {
    starts: '봇에게 DM을 보내면 새 작업이 시작됩니다.',
    withoutProject:
      '프로젝트를 고르지 않은 DM은 등록된 프로젝트가 하나면 그 프로젝트에서 실행하고, 여러 개면 어느 프로젝트에서 실행할지 버튼으로 묻습니다(기본 프로젝트가 첫 버튼).',
    asksForProject: '프로젝트를 고르지 않은 DM에는 어느 프로젝트에서 실행할지 버튼으로 묻습니다.',
    runsInDefault: '프로젝트를 고르지 않은 DM은 기본 프로젝트에서 실행합니다.',
  },

  // A button of Slack carries a dialog, and its click is delivered once the owner confirmed there.
  confirmation: 'dialog',

  // The timestamp of a Slack message is its id and the time it was sent, in seconds.
  messageIdIsTime: true,

  // The event of a deleted message carries the message as it was, with its author.
  deletionNamesAuthor: true,

  // Not measured: an edit that adds a mention is taken to notify, as a new message does.
  editNotifies: true,
} as const satisfies ChatProfile;

/**
 * The chat profile a caller works with: the one it names, or Slack's where it names none. Every
 * caller that was written before there was a chat profile names none; the wiring of the daemon
 * always names one (`startApp`).
 */
export function profileOr(profile: ChatProfile | undefined): ChatProfile {
  return profile ?? slackProfile;
}
