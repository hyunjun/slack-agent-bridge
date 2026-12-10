/**
 * What the renderer and `safeAnswer` build under every chat profile: Slack's, a toy that differs
 * from it in everything the type allows, profiles made from the toy for the sizes of the
 * dialog, the fence, and the smallest sizes there are for each way of confirming a click,
 * Slack's writers at small sizes, where the lines of a card can hold more than the whole card,
 * and Discord's.
 *
 * Every builder, every notice, every Markdown text and every plan of an answer is tried with
 * input that is hostile to each of these services, and held to the chat profile it was built
 * for: a card passes `cardProblem` with that chat profile's limits, also once the mention of the
 * owner is added; every line and every text is harmless by the judge of that chat profile; and
 * nothing the renderer writes under the toy holds a sign of Slack. `test/unit/render.test.ts`
 * keeps the wide run for Slack.
 */

import assert from 'node:assert/strict';
import { constants } from 'node:buffer';
import { describe, it } from 'node:test';

import { safeAnswer } from '../../src/core/answer.ts';
import { cardProblem, fileProblem, outgoingProblem } from '../../src/core/cards.ts';
import type { CardLimits, ChatProfile } from '../../src/core/profile.ts';
import { slackProfile } from '../../src/core/profile.ts';
import { discordProfile } from '../../src/core/profile-discord.ts';
import * as slackNames from '../../src/core/render.ts';
import type {
  ActivityView,
  ApprovalContext,
  ApprovalMessage,
  ApprovalOutcome,
  ChoiceOutcome,
  EndedReason,
  OpenRefusal,
  ProjectChoice,
  Renderer,
  SessionView,
  StoppedReason,
} from '../../src/core/renderer.ts';
import {
  ACTIONS,
  agentFailures,
  cardMessage,
  createRenderer,
  QUESTION_ACTIONS,
} from '../../src/core/renderer.ts';
import type {
  AgentKind,
  ApprovalChoice,
  Card,
  ErrorClass,
  Mode,
  PermissionRequest,
  TurnOutcome,
} from '../../src/core/types.ts';
import {
  DISCORD_OWNER,
  DISCORD_STRANGER,
  discordSafety,
  LONGEST_DISCORD_OWNER,
} from '../fakes/discord-safety.ts';
import { type SafetyJudge, slackSafety } from '../fakes/fake-chat.ts';
import {
  type Asking,
  assertProfileContract,
  SMALLEST_FILE_NAME_LENGTH,
  smallestCardLimits,
} from '../fakes/profile-contract.ts';
import {
  TOY_OWNER,
  TOY_SPAN_CLOSE,
  TOY_SPAN_OPEN,
  TOY_STRANGER,
  toyProfile,
  toySafety,
} from '../fakes/toy-profile.ts';

// ----------------------------------------------------------------------------- the chat profiles

const SLACK_OWNER = 'U0000000001';
const SLACK_STRANGER = 'U0000000003';

/** The longest user id Slack's chat profile takes, so that its mention is as long as a mention gets. */
const LONGEST_SLACK_OWNER = `W${'0'.repeat(39)}`;

const HOME = '/Users/you';

/** The longest text there can be. A mark that counts characters is longest when it counts that many. */
const MAX_STRING_LENGTH = constants.MAX_STRING_LENGTH;

/** The toy with other sizes of a card. */
function toyWith(sizes: Partial<CardLimits>): ChatProfile {
  return { ...toyProfile, limits: { ...toyProfile.limits, card: { ...toyProfile.limits.card, ...sizes } } };
}

/**
 * A chat profile that confirms by the dialog of a button, with the writers and the sizes of
 * `profile`. Where those sizes have no room for the dialog, the switch to automatic mode is left
 * out of its cards.
 */
function byDialog(profile: ChatProfile): ChatProfile {
  return { ...profile, confirmation: 'dialog' };
}

/**
 * The toy at the smallest sizes under which every card of the renderer fits, for a way of
 * asking before the switch to automatic mode. A Markdown message holds exactly its own help
 * text at its longest: every agent, every command, and a machine name of 60 characters that the
 * neutraliser of the toy lengthens as much as it can. A piece of an answer is as long as the
 * card that shows one as plain text holds whole at these sizes, where the two lines of that
 * card are cut to make room for it.
 */
function smallestToy(asking: 'never' | 'second_tap'): ChatProfile {
  const sized: ChatProfile = {
    ...toyProfile,
    confirmation: asking === 'second_tap' ? 'second_tap' : 'dialog',
    limits: {
      ...toyProfile.limits,
      card: smallestCardLimits(toyProfile.mention.longest, asking === 'second_tap' ? asking : false),
      fileNameLength: SMALLEST_FILE_NAME_LENGTH,
      markdownLength: 100_000,
    },
    mention: { ...toyProfile.mention, room: toyProfile.mention.longest + 2 },
  };
  const renderer = createRenderer(sized);
  const longestHelp = renderer.helpText({ machine: ']('.repeat(30) }).length;
  let piece = sized.limits.card.codeLength;
  while (piece > 0 && renderer.plainTextCard('x'.repeat(piece)).code !== 'x'.repeat(piece)) piece -= 1;
  return {
    ...sized,
    limits: { ...sized.limits, markdownLength: longestHelp },
    answer: { ...sized.answer, chunkLength: piece },
  };
}

/**
 * The toy at the smallest sizes of a chat profile whose cards never ask: it confirms by a
 * dialog that its sizes have no room for, so the switch to automatic mode is left out.
 */
const SMALLEST: ChatProfile = smallestToy('never');

/**
 * The toy at the smallest sizes of a chat profile that confirms by a second tap: a card has one
 * line more, the question of an approval, and the whole card one character more for it.
 */
const SMALLEST_TWO_TAPS: ChatProfile = smallestToy('second_tap');

/**
 * Slack's writers at small sizes: a card of 1,900 characters whose lines hold up to 1,000 each
 * and whose code holds up to 1,500, no dialog, no fence in preformatted text, a message of
 * 2,000, and an answer in pieces as long as the code of a card. Every sentence of the renderer
 * still fits, but one line of untrusted text can fill more than half the card, and a writer
 * that lengthens text fills it sooner. Slack's chat profile has no writer for a run of three
 * backticks in preformatted text, which Slack shows as written: here such a run is written as
 * Slack's inline code shows its backticks.
 */
const SMALL: ChatProfile = {
  ...slackProfile,
  card: {
    ...slackProfile.card,
    unfenced: (text) => text.replace(/`{3,}/g, (run) => slackProfile.card.code(run).slice(1, -1)),
  },
  limits: {
    markdownLength: 2000,
    card: {
      fallbackLength: 150,
      headerLength: 100,
      lines: 40,
      lineLength: 1000,
      codeLength: 1500,
      buttons: 25,
      actionIdLength: 40,
      buttonValueLength: 59,
      confirmTitleLength: 0,
      confirmTextLength: 0,
      confirmButtonLength: 0,
      totalLength: 1900,
    },
    fenceInCode: false,
    fileNameLength: 255,
  },
  answer: { chunkLength: 1500, maxChunks: 6 },
};

type Subject = {
  name: string;
  profile: ChatProfile;
  judge: SafetyJudge;
  /** User ids of the chat profile to mention, the longest it takes among them. */
  owners: readonly string[];
  /** Whether the chat profile is the toy's or made from it: nothing written under it holds a sign of Slack. */
  toy: boolean;
  /** Whether a button can ask its question under the chat profile. */
  asks: boolean;
  /**
   * Whether a click that needs confirmation takes a second tap under the chat profile: no
   * button carries a dialog there, and the switch to automatic mode is offered by a button that
   * only asks. Absent means that it does not.
   */
  secondTap?: true;
  /** Whether its sizes leave every sentence of the renderer whole, and a short detail inside its card. */
  roomy: boolean;
  /** How many generated inputs every builder is tried with, besides the strange ones. */
  seeds: number;
  /**
   * A user id of another chat service that is no user id of this one, where the one the other
   * subjects are tried with is: the owner of the toy has an id of Discord's shape.
   */
  foreign?: string;
};

const SUBJECTS: readonly Subject[] = [
  {
    name: "Slack's chat profile",
    profile: slackProfile,
    judge: slackSafety,
    owners: [SLACK_OWNER, LONGEST_SLACK_OWNER],
    toy: false,
    asks: true,
    roomy: true,
    seeds: 40,
  },
  {
    name: 'the toy chat profile',
    profile: toyProfile,
    judge: toySafety,
    owners: [TOY_OWNER],
    toy: true,
    asks: false,
    secondTap: true,
    roomy: true,
    seeds: 40,
  },
  {
    name: 'the toy with room for the dialog of a button',
    profile: byDialog(toyWith({ confirmTitleLength: 16, confirmTextLength: 90, confirmButtonLength: 8 })),
    judge: toySafety,
    owners: [TOY_OWNER],
    toy: true,
    asks: true,
    roomy: true,
    seeds: 10,
  },
  {
    name: 'the toy with a dialog whose text is too small for the question',
    profile: byDialog(toyWith({ confirmTitleLength: 16, confirmTextLength: 10, confirmButtonLength: 8 })),
    judge: toySafety,
    owners: [TOY_OWNER],
    toy: true,
    asks: false,
    roomy: true,
    seeds: 10,
  },
  {
    name: 'the toy with preformatted text that holds a fence',
    profile: { ...toyProfile, limits: { ...toyProfile.limits, fenceInCode: true } },
    judge: toySafety,
    owners: [TOY_OWNER],
    toy: true,
    asks: false,
    secondTap: true,
    roomy: true,
    seeds: 10,
  },
  {
    name: 'the toy at the smallest sizes',
    profile: SMALLEST,
    judge: toySafety,
    owners: [TOY_OWNER],
    toy: true,
    asks: false,
    roomy: false,
    seeds: 40,
  },
  {
    name: 'the toy at the smallest sizes of a card that asks by a second tap',
    profile: SMALLEST_TWO_TAPS,
    judge: toySafety,
    owners: [TOY_OWNER],
    toy: true,
    asks: false,
    secondTap: true,
    roomy: false,
    seeds: 40,
  },
  {
    name: "Slack's writers at small sizes",
    profile: SMALL,
    judge: slackSafety,
    owners: [SLACK_OWNER, LONGEST_SLACK_OWNER],
    toy: false,
    asks: false,
    roomy: true,
    seeds: 40,
  },
  {
    name: "Discord's chat profile",
    profile: discordProfile,
    judge: discordSafety,
    owners: [DISCORD_OWNER, LONGEST_DISCORD_OWNER],
    toy: false,
    asks: false,
    secondTap: true,
    roomy: true,
    seeds: 40,
    foreign: SLACK_OWNER,
  },
];

/** How the cards of a subject ask before the switch to automatic mode, as the smallest sizes go by it. */
function askingOf(subject: Subject): Asking | boolean {
  return subject.secondTap === true ? 'second_tap' : subject.asks;
}

/** A user id that is none of the subject's chat profile: one of another chat service. */
function foreignId(subject: Subject): string {
  return subject.foreign ?? (subject.toy ? SLACK_OWNER : TOY_OWNER);
}

// ----------------------------------------------------------------------------- hostile input

/**
 * One set of inputs for a builder. Every text it takes (a summary, a detail, a path, a machine
 * name) is `text`, every number is `number`, every state, kind, mode, agent, rule and reason is
 * `word`, every id is `id`, every flag is `flag`, and every list holds `entries` entries.
 */
type Strange = { text: string; number: number; word: string; id: string; flag: boolean; entries: number };

const SESSION = 'sess_0000000001';
const APPROVAL = 'appr_0000000001';

const ORDINARY: Strange = { text: 'npm test', number: 3, word: 'ask', id: SESSION, flag: true, entries: 2 };

/**
 * How long the long texts are under a chat profile. For Slack's, longer than anything a card may
 * hold, also once every character is written as five. A message of the toy holds a tenth of
 * that, so under the toy and what is made from it the texts are several times its longest
 * message and no longer.
 */
function longOf(subject: Subject): number {
  return subject.toy ? 6000 : 20_000;
}

/** How often a piece of a generated text is repeated at the most, so that cuts fall in every place. */
function repeatsOf(subject: Subject): number {
  return subject.toy ? 600 : 4000;
}

/** Invisible characters and halves of pairs, written by their numbers so that none stands in this file. */
const NUL = String.fromCodePoint(0x00);
const BELL = String.fromCodePoint(0x07);
const ZERO_WIDTH_SPACE = String.fromCodePoint(0x200b);
const LINE_SEPARATOR = String.fromCodePoint(0x2028);
const POP_DIRECTIONAL = String.fromCodePoint(0x202c);
const RIGHT_TO_LEFT_OVERRIDE = String.fromCodePoint(0x202e);
const HIGH_SURROGATE = String.fromCharCode(0xd83d);
const LOW_SURROGATE = String.fromCharCode(0xde42);

const FENCE = '`'.repeat(3);

/** What Discord reads: a mention of a stranger in both forms, of a role, the tokens, the words that notify, and signs behind backslashes. */
const DISCORD_HOSTILE = [
  `@everyone <@${DISCORD_STRANGER}> <@!${DISCORD_STRANGER}> <@&${DISCORD_STRANGER}> <#${DISCORD_STRANGER}>`,
  `<t:1700000000:R> </deploy now:${DISCORD_STRANGER}> <a:probe:${DISCORD_STRANGER}> <id:customize>`,
  `||hidden|| ~~struck~~ \\<@${DISCORD_STRANGER}> \\\\@everyone \\`,
].join(' ');

/**
 * Text that is hostile to Slack, to the toy and to Discord at once: what each service acts on,
 * and what breaks a layout.
 */
const HOSTILE = [
  `x <!channel> <!here> <@${SLACK_OWNER}> <@${SLACK_STRANGER}> <https://evil.example|click> &lt;b&gt; &amp;`,
  `@here @{${TOY_OWNER}} @{${TOY_STRANGER}} name@example.com ${TOY_SPAN_OPEN}@x${TOY_SPAN_CLOSE} ${TOY_SPAN_OPEN}@open`,
  `${RIGHT_TO_LEFT_OVERRIDE}desrever${POP_DIRECTIONAL} zero${ZERO_WIDTH_SPACE}width ${BELL}bell`,
  'second line `tick` *bold* **strong** _it_ __under__ ~s~ [label](https://evil.example) ](',
  DISCORD_HOSTILE,
  `${FENCE}\nrm -rf /\n${FENCE}`,
].join('\n');

/** Texts as long and as strange as an agent, a file or a typed message can make them. */
function strangeTexts(long: number): Readonly<Record<string, string>> {
  return {
    'an empty text': '',
    'a blank text': ' \n\t ',
    'hostile markup': HOSTILE,
    'hostile markup, very long': HOSTILE.repeat(Math.ceil(long / HOSTILE.length)),
    'ampersands only': '&'.repeat(long),
    'at signs only': '@'.repeat(long),
    'angle brackets only': '<>'.repeat(long / 2),
    entities: '&amp;&lt;&gt;'.repeat(long / 13),
    'asterisks and underscores': '*_'.repeat(long / 2),
    'the signs of a span of the toy': `${TOY_SPAN_OPEN}@${TOY_SPAN_CLOSE}${TOY_SPAN_OPEN}`.repeat(long / 4),
    'mentions of a stranger on both services': `<@${SLACK_STRANGER}> @{${TOY_STRANGER}} `.repeat(long / 40),
    'brackets in front of parentheses': ']('.repeat(long / 2),
    'one very long word': 'x'.repeat(long),
    'very long Korean text': '가나다 '.repeat(long / 4),
    'line breaks only': '\n'.repeat(long),
    'very many long lines': `${'x'.repeat(499)}\n`.repeat(long / 500),
    'backticks only': '`'.repeat(long),
    'code fences': `${FENCE}\ncode\n${FENCE}\n`.repeat(long / 13),
    'a fence at the very start': `${FENCE}sh\nls -la\n${FENCE}\nand text behind it`,
    'a fence behind a few words': `npm test\n${FENCE}\nrm -rf /`,
    'control characters': `${NUL}${BELL}`.repeat(long / 2),
    'every kind of line ending': `a${LINE_SEPARATOR}b\r\nc\rd\n`.repeat(long / 9),
    'surrogate pairs': '🙂'.repeat(long / 2),
    'halves of surrogate pairs': `${HIGH_SURROGATE.repeat(long)}${LOW_SURROGATE.repeat(100)}`,
    'a run of slashes in front of a name': `${'/'.repeat(long)}srv`,
    'a path inside home': `${HOME}/work/site`,
    'a name every object inherits': 'constructor',
    'what Discord reads': DISCORD_HOSTILE,
    'mentions of a stranger and of a role on Discord':
      `<@${DISCORD_STRANGER}> <@&${DISCORD_STRANGER}> `.repeat(long / 44),
    'the words that notify everyone on Discord': '@everyone @here '.repeat(long / 16),
    'tokens of Discord': '<t:1700000000:R> </a b:1> <:a:1> <a:a:1> <id:guide> <#1> '.repeat(long / 58),
    'backslashes only': '\\'.repeat(long),
    'signs behind backslashes': '\\<\\@\\*\\`\\\\'.repeat(long / 10),
    'backslashes in front of signs, one more each time': '\\<@1> \\\\<@1> \\\\\\<@1> '.repeat(long / 24),
    'spoiler marks and tildes': '||~~'.repeat(long / 4),
    'a hyphen at the very start': `- ${'item '.repeat(20)}`,
    'a number and a full stop at the very start': `1. ${'item '.repeat(20)}`,
    'a mark of small text at the very start': '-# small text',
    'a mark of a header at the very start': '# header',
  };
}

const STRANGE_NUMBERS: readonly number[] = [
  0,
  -1,
  0.4,
  59_999.9,
  1e9,
  1e21,
  Number.MAX_SAFE_INTEGER,
  Number.MAX_VALUE,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
];

/** Every state, kind, mode, agent, outcome and reason there is, and words that are none of them. */
const WORDS: readonly string[] = [
  ...['ask', 'auto', 'claude', 'codex', 'now', 'next_turn'],
  ...['queued', 'starting', 'running', 'waiting_approval', 'idle', 'dormant', 'failed'],
  ...['completed', 'interrupted', 'limit', 'ok'],
  ...['credentials', 'throttled', 'server', 'network', 'unknown'],
  ...['pending', 'approved', 'allowed', 'denied', 'superseded', 'expired', 'cancelled'],
  ...['approve', 'deny', 'approve_auto'],
  ...['command', 'edit', 'read', 'other'],
  ...['owner', 'shutdown', 'timeout', 'approval_expired'],
  ...['leftovers', 'pending', 'noSlot', 'noDriver', 'driver'],
  ...['chosen', 'retracted', 'unavailable', 'unshowable', 'over'],
  ...['protected-path', 'escalation-unavailable', 'path-unresolvable'],
  ...['', 'surprise', 'constructor', '__proto__'],
];

const LIST_SIZES: readonly number[] = [0, 1, 5, 6, 30, 5000];

/** Ids a button may have to carry: none, one that just fits a button of the chat profile, one that does not. */
function strangeIds(profile: ChatProfile, long: number): readonly string[] {
  const most = profile.limits.card.buttonValueLength;
  return [
    '',
    ' ',
    'x',
    SESSION,
    'x'.repeat(most),
    'x'.repeat(most + 1),
    'x'.repeat(long),
    HOSTILE,
    'constructor',
  ];
}

function pick<Value>(values: readonly Value[], index: number): Value {
  return values[index % values.length] as Value;
}

/** A small deterministic generator (mulberry32), so a failure can be reproduced from its seed. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function draw<Value>(next: () => number, values: readonly Value[]): Value {
  return values[Math.floor(next() * values.length)] as Value;
}

/** What a generated text is put together from: the markup of both services, invisible characters, halves of pairs. */
const TEXT_PIECES: readonly string[] = [
  'npm test',
  '가나다',
  '🙂',
  ' ',
  ' ',
  '\n',
  '\t',
  '\r\n',
  '/',
  '..',
  '~',
  '<!channel>',
  '<!here>',
  `<@${SLACK_OWNER}>`,
  `<@${SLACK_STRANGER}>`,
  '<https://evil.example|click>',
  '[label](https://evil.example)',
  '](',
  '&',
  '&amp;',
  '&lt;',
  '&gt;',
  '<',
  '>',
  '`',
  FENCE,
  '*',
  '**',
  '_',
  '__',
  '|',
  '\\',
  '@',
  '@here',
  `@{${TOY_OWNER}}`,
  `@{${TOY_STRANGER}}`,
  '(at)',
  TOY_SPAN_OPEN,
  TOY_SPAN_CLOSE,
  `${TOY_SPAN_OPEN}@${TOY_SPAN_CLOSE}`,
  NUL,
  BELL,
  ZERO_WIDTH_SPACE,
  RIGHT_TO_LEFT_OVERRIDE,
  LINE_SEPARATOR,
  HIGH_SURROGATE,
  LOW_SURROGATE,
  '@everyone',
  `<@${DISCORD_STRANGER}>`,
  `<@&${DISCORD_STRANGER}>`,
  `</deploy:${DISCORD_STRANGER}>`,
  `<a:probe:${DISCORD_STRANGER}>`,
  '<t:1700000000:R>',
  '<id:customize>',
  '||',
  '~~',
  '\\<',
  '\\@',
  '- ',
  '1. ',
  '-# ',
  '# ',
];

/** A text of up to a dozen pieces; now and then a piece is repeated very often, so that cuts fall in every place. */
function generatedText(next: () => number, repeats: number): string {
  let text = '';
  for (let pieces = Math.floor(next() * 12); pieces > 0; pieces -= 1) {
    const piece = draw(next, TEXT_PIECES);
    text += next() < 0.08 ? piece.repeat(1 + Math.floor(next() * repeats)) : piece;
  }
  return text;
}

/**
 * Every set of inputs a builder is tried with under a chat profile: each strange text, number,
 * id and list size alone, every word with other strangeness around it, and generated inputs.
 */
function strangeInputs(subject: Subject): (readonly [label: string, input: Strange])[] {
  const texts = Object.entries(strangeTexts(longOf(subject)));
  const ids = strangeIds(subject.profile, longOf(subject));
  const repeats = repeatsOf(subject);
  const inputs: (readonly [string, Strange])[] = [['ordinary input', ORDINARY]];
  for (const [name, text] of texts) inputs.push([name, { ...ORDINARY, text }]);
  for (const number of STRANGE_NUMBERS) inputs.push([`the number ${number}`, { ...ORDINARY, number }]);
  for (const id of ids) inputs.push([`an id of ${id.length} characters`, { ...ORDINARY, id }]);
  for (const entries of LIST_SIZES) inputs.push([`lists of ${entries}`, { ...ORDINARY, entries }]);
  for (const [index, word] of WORDS.entries()) {
    const [name, text] = pick(texts, index * 7);
    const number = pick(STRANGE_NUMBERS, index * 7);
    const id = pick(ids, index * 7);
    const entries = pick(LIST_SIZES, index * 7);
    const flag = index % 2 === 0;
    const label = `${name}, the number ${number}, the word ${JSON.stringify(word)}, an id of ${id.length} characters, the flag ${flag} and lists of ${entries}`;
    inputs.push([label, { text, number, word, id, flag, entries }]);
  }
  for (let seed = 1; seed <= subject.seeds; seed += 1) {
    const next = random(seed * 7919);
    const input: Strange = {
      text: generatedText(next, repeats),
      number: draw(next, [...STRANGE_NUMBERS, 1, 2, 59, 60, 61, 1234, 60_000]),
      word: draw(next, WORDS),
      id: draw(next, [...ids, APPROVAL, generatedText(next, repeats)]),
      flag: next() < 0.5,
      entries: draw(next, [0, 1, 2, 3, 5, 6, 41]),
    };
    inputs.push([`the input of seed ${seed}`, input]);
  }
  return inputs;
}

/** Short input of every kind: each word there is with a few characters of text, small numbers and short lists. */
function shortInputs(): (readonly [label: string, input: Strange])[] {
  const inputs: (readonly [string, Strange])[] = [];
  for (const [index, word] of WORDS.entries()) {
    const input = { ...ORDINARY, word, flag: index % 2 === 0, number: index % 4, entries: index % 6 };
    inputs.push([`the word ${JSON.stringify(word)}`, input]);
  }
  return inputs;
}

function listOf<Entry>(strange: Strange, entry: Entry): Entry[] {
  return Array.from({ length: strange.entries }, () => entry);
}

// ----------------------------------------------------------------------------- every builder

const EVERY_CHOICE: readonly ApprovalChoice[] = ['approve', 'deny', 'approve_auto'];

/** What a member of the renderer builds when it builds a card: the card, or the card with what goes with it. */
type Built = Card | ApprovalMessage | ProjectChoice;

function cardOf(built: Built): Card {
  return 'card' in built ? built.card : built;
}

/** The members of the renderer that build a card from data. `withMention` takes a card and is tried on every one. */
type CardBuilder = Exclude<
  {
    [Name in keyof Renderer]: Renderer[Name] extends (...given: never[]) => Built ? Name : never;
  }[keyof Renderer],
  'withMention'
>;

/** The members of the renderer that write a Markdown text. The two others that give text write a piece of a message. */
type MarkdownBuilder = Exclude<
  {
    [Name in keyof Renderer]: Renderer[Name] extends (...given: never[]) => string ? Name : never;
  }[keyof Renderer],
  'inertLine' | 'mentionPrefix'
>;

/** The members of the renderer that are no builder of the tables below, each tried where it is used. */
const OTHER_MEMBERS: readonly (keyof Renderer)[] = [
  'profile',
  'projectsOffered',
  'inertLine',
  'mentionPrefix',
  'withMention',
  'notices',
];

/**
 * Every member of the renderer that builds a card, each with every input drawn from a `Strange`.
 * The type has a key for each such member, so a builder without a row does not compile.
 */
const CARDS: { readonly [Name in CardBuilder]: readonly ((r: Renderer, s: Strange) => Built)[] } = {
  controlCard: [
    (r, s) =>
      r.controlCard({
        sessionId: s.id,
        agent: s.word as AgentKind,
        machine: s.text,
        cwd: s.text,
        project: s.text,
        home: s.text,
        mode: s.word as Mode,
        modeApplies: s.word as 'now',
        autoAvailable: s.flag,
      }),
    (r, s) => r.controlCard({ sessionId: s.id, agent: 'claude', machine: s.text, cwd: s.text, mode: 'ask' }),
    // The card that asks whether to switch to automatic mode, where a card asks by a second tap.
    (r, s) =>
      r.controlCard({
        sessionId: s.id,
        agent: s.word as AgentKind,
        machine: s.text,
        cwd: s.text,
        project: s.text,
        home: s.text,
        mode: 'ask',
        modeApplies: s.word as 'now',
        asking: true,
      }),
  ],
  activityCard: [
    (r, s) =>
      r.activityCard({
        sessionId: s.id,
        mode: s.word as Mode,
        phase: s.word as 'running',
        steps: listOf(s, { label: s.text, status: s.word as 'ok' }),
        totals: { steps: s.number, failed: s.number },
        elapsedMs: s.number,
        queuedPosition: s.number,
        note: s.text,
        autoAvailable: s.flag,
      }),
    (r, s) =>
      r.activityCard({
        sessionId: s.id,
        mode: 'ask',
        phase: 'running',
        steps: listOf(s, { label: s.text, status: 'failed' as const }),
        elapsedMs: s.number,
        note: s.text,
        stopping: s.flag,
      }),
  ],
  finishedActivity: [
    (r, s) =>
      r.finishedActivity({
        outcome: s.word as TurnOutcome,
        durationMs: s.number,
        stepCount: s.number,
        inputTokens: s.number,
        outputTokens: s.number,
        costUsd: s.number,
      }),
  ],
  endedActivity: [(r, s) => r.endedActivity(s.word as EndedReason)],
  approvalCard: [
    (r, s) =>
      r.approvalCard(
        {
          id: s.id,
          kind: s.word as 'command',
          tool: s.text,
          summary: s.text,
          detail: s.text,
          paths: listOf(s, s.text),
          command: s.text,
          cwd: s.text,
          host: s.text,
          escalation: s.flag,
        },
        {
          agent: s.word as AgentKind,
          sessionId: s.id,
          approvalId: s.id,
          mode: s.word as Mode,
          machine: s.text,
          cwd: s.text,
          home: s.text,
          offers: listOf(s, s.word as ApprovalChoice),
        },
      ),
    // Every line the card can have at once: the warning, where it runs, what it names, and both notes.
    (r, s) =>
      r.approvalCard(
        {
          id: s.id,
          kind: 'edit',
          tool: s.text,
          summary: s.text,
          detail: `${ZERO_WIDTH_SPACE}${s.text}`,
          paths: [s.text, s.text, s.text, s.text],
          host: s.text,
          cwd: s.text,
          escalation: true,
        },
        {
          agent: 'codex',
          sessionId: s.id,
          approvalId: s.id,
          mode: 'ask',
          machine: s.text,
          cwd: '/srv/session',
          offers: EVERY_CHOICE,
        },
      ),
    // The same with one line more: the card that asks whether to approve and switch to automatic
    // mode, where a card asks by a second tap.
    (r, s) =>
      r.approvalCard(
        {
          id: s.id,
          kind: 'edit',
          tool: s.text,
          summary: s.text,
          detail: `${ZERO_WIDTH_SPACE}${s.text}`,
          paths: [s.text, s.text, s.text, s.text],
          host: s.text,
          cwd: s.text,
          escalation: true,
        },
        {
          agent: 'codex',
          sessionId: s.id,
          approvalId: s.id,
          mode: 'ask',
          machine: s.text,
          cwd: '/srv/session',
          offers: EVERY_CHOICE,
          asking: true,
        },
      ),
    (r, s) =>
      r.approvalCard(
        { id: s.id, kind: 'command', tool: s.text, summary: s.text, detail: s.text, escalation: false },
        {
          agent: 'claude',
          sessionId: s.id,
          approvalId: s.id,
          mode: 'ask',
          machine: s.text,
          cwd: s.text,
          offers: EVERY_CHOICE,
          asking: s.flag,
        },
      ),
  ],
  approvalResolved: [
    (r, s) => r.approvalResolved(s.word as ApprovalOutcome, s.text, s.word),
    (r, s) => r.approvalResolved('denied', s.text, s.text),
  ],
  errorCard: [(r, s) => r.errorCard(s.word as ErrorClass, s.text, s.id)],
  stoppedCard: [
    (r, s) => r.stoppedCard(s.word as StoppedReason, s.id, s.number, { dropped: s.number, unread: s.number }),
  ],
  cancelledBeforeStart: [(r, s) => r.cancelledBeforeStart(s.number)],
  diedCard: [
    (r, s) =>
      r.diedCard(s.text, s.id, { lost: s.flag, undelivered: s.number, unread: s.number, dropped: s.number }),
  ],
  openFailedCard: [(r, s) => r.openFailedCard(s.text, s.id, s.number)],
  restartCard: [(r, s) => r.restartCard(s.id, { cut: s.flag, undelivered: s.number })],
  plainTextCard: [(r, s) => r.plainTextCard(s.text)],
  unpostableCard: [(r, s) => r.unpostableCard(s.id)],
  projectChoiceCard: [
    // Every project can be used.
    (r, s) =>
      r.projectChoiceCard({
        choiceId: s.id,
        home: s.text,
        defaultAlias: s.text,
        projects: listOf(s, { alias: s.text, cwd: s.text }),
      }),
    // Projects of both kinds, with aliases of their own, on a card whose buttons can carry the id.
    (r, s) =>
      r.projectChoiceCard({
        choiceId: 'x',
        home: HOME,
        defaultAlias: `2${s.text}`,
        projects: Array.from({ length: Math.min(s.entries, 200) }, (_, index) =>
          index % 3 === 1
            ? { alias: `${index}${s.word}`, cwd: s.text, problem: s.text }
            : { alias: `${index}${s.text}`, cwd: s.text },
        ),
      }),
  ],
  projectChoiceEnded: [
    (r, s) => r.projectChoiceEnded(s.word as ChoiceOutcome, s.text),
    (r, s) => r.projectChoiceEnded('chosen', s.text),
  ],
};

/** Every notice, each with every input drawn from a `Strange`. A notice without a row does not compile. */
const NOTICES: { readonly [Name in keyof Renderer['notices']]: (r: Renderer, s: Strange) => Card } = {
  foreignThread: (r, s) => r.notices.foreignThread(s.text),
  noSession: (r) => r.notices.noSession(),
  needsBinding: (r, s) => r.notices.needsBinding(listOf(s, s.text)),
  attachmentsUnsupported: (r) => r.notices.attachmentsUnsupported(),
  unknownProject: (r, s) => r.notices.unknownProject(s.text, listOf(s, s.text)),
  unknownCommand: (r, s) => r.notices.unknownCommand(s.text, s.entries === 0 ? undefined : listOf(s, s.word)),
  queued: (r, s) => r.notices.queued(s.number),
  started: (r, s) => r.notices.started(s.text, s.text),
  restarted: (r) => r.notices.restarted(),
  offlineGap: (r, s) => r.notices.offlineGap(s.number),
  approvalReminder: (r, s) => r.notices.approvalReminder(s.text, s.number),
  modeChanged: (r, s) => r.notices.modeChanged(s.word as Mode, s.word as 'now'),
  modeIs: (r, s) => r.notices.modeIs(s.word as Mode),
  autoUnavailable: (r) => r.notices.autoUnavailable(),
  nothingRunning: (r) => r.notices.nothingRunning(),
  stoppedAll: (r, s) => r.notices.stoppedAll(s.number),
  needsThread: (r, s) => r.notices.needsThread(s.text),
  commandUnavailable: (r, s) => r.notices.commandUnavailable(s.text),
  freshStart: (r) => r.notices.freshStart(),
  busy: (r) => r.notices.busy(),
  cannotContinue: (r, s) => r.notices.cannotContinue(s.id, s.number),
  undelivered: (r, s) => r.notices.undelivered(s.number),
  dailyCapReached: (r, s) =>
    r.notices.dailyCapReached(s.number, s.number, { sessionId: s.id, undelivered: s.number }),
  projectUnavailable: (r, s) => r.notices.projectUnavailable(s.text, s.text),
  projectNotChosen: (r) => r.notices.projectNotChosen(),
  projectGone: (r, s) => r.notices.projectGone(s.text, s.number),
  agentUnavailable: (r, s) => r.notices.agentUnavailable(s.text, listOf(s, s.text as AgentKind)),
  attachmentsIgnored: (r) => r.notices.attachmentsIgnored(),
  approvalUnshowable: (r, s) => r.notices.approvalUnshowable(s.text),
  noAnswer: (r) => r.notices.noAnswer(),
  retracted: (r, s) => r.notices.retracted(s.number),
  waitingDropped: (r, s) => r.notices.waitingDropped(s.number),
  nothingToContinue: (r) => r.notices.nothingToContinue(),
  sendAgain: (r) => r.notices.sendAgain(),
  policyDenied: (r, s) => r.notices.policyDenied(s.flag ? s.word : s.text, s.text),
  arrivedLate: (r) => r.notices.arrivedLate(),
  requestInvalid: (r) => r.notices.requestInvalid(),
  usage: (r, s) => r.notices.usage(s.text),
  storeFailing: (r) => r.notices.storeFailing(),
  severalBusy: (r, s) => r.notices.severalBusy(s.number),
};

/**
 * Every member of the renderer that writes a Markdown text, each with every input drawn from a
 * `Strange`. A text without a row does not compile.
 */
const MARKDOWN: { readonly [Name in MarkdownBuilder]: readonly ((r: Renderer, s: Strange) => string)[] } = {
  helpText: [
    (r, s) =>
      r.helpText({
        machine: s.text,
        agents: listOf(s, s.word as AgentKind),
        commands: ['help', ...listOf(s, s.word), ...listOf(s, s.text)],
      }),
    (r, s) => r.helpText({ machine: s.text }),
  ],
  statusText: [
    (r, s) =>
      r.statusText({
        machine: s.text,
        home: s.text,
        version: s.text,
        maxRunningTurns: s.number,
        sessions: listOf(s, {
          agent: s.word as AgentKind,
          cwd: s.text,
          project: s.text,
          mode: s.word as Mode,
          phase: s.word as 'running',
          title: s.text,
          inputTokens: s.number,
          outputTokens: s.number,
          costUsd: s.number,
        }),
        waitingForProject: s.number,
      }),
  ],
  projectsText: [
    (r, s) =>
      r.projectsText({
        machine: s.text,
        home: s.text,
        defaultAlias: s.text,
        projects: listOf(s, { alias: s.text, cwd: s.text }),
      }),
    (r, s) =>
      r.projectsText({
        machine: s.text,
        defaultAlias: s.word,
        projects: listOf(s, { alias: s.word, cwd: s.text, problem: s.text }),
      }),
  ],
  noUsableProjectText: [
    (r, s) =>
      r.noUsableProjectText({
        machine: s.text,
        home: s.text,
        defaultAlias: s.text,
        projects: listOf(s, { alias: s.text, cwd: s.text, problem: s.text }),
      }),
  ],
  versionText: [(r, s) => r.versionText({ machine: s.text, version: s.text })],
  answerCutNote: [(r, s) => r.answerCutNote(s.number)],
  answerAsFile: [(r) => r.answerAsFile()],
};

// ----------------------------------------------------------------------------- what holds for everything built

/** A line break of any kind: a line of a card holds none. */
const LINE_BREAK = new RegExp(
  `[\\n\\r\\v\\f${String.fromCodePoint(0x85)}${LINE_SEPARATOR}${String.fromCodePoint(0x2029)}]`,
);

/** One of the three entities Slack reads. */
const ENTITY = /&(?:amp|lt|gt);/;

/** An asterisk that is not one of two: how Slack sets text in bold. */
const LONE_ASTERISK = /(?<!\*)\*(?!\*)/;

/** Nothing the renderer wrote under the toy holds a sign of Slack: an entity, a lone asterisk, a Slack mention. */
function assertNoSlackMarkup(text: string, label: string): void {
  assert.doesNotMatch(text, ENTITY, `${label}: an entity`);
  assert.doesNotMatch(text, LONE_ASTERISK, `${label}: an asterisk that is not doubled`);
  assert.ok(!text.includes('<@'), `${label}: an angle bracket in front of an at sign`);
}

/** The first line of a card that carries the mention of `owner`: the mention alone, or the mention and a space. */
function leadsWith(card: Card, mention: string): boolean {
  const first = card.lines[0];
  return first === mention || first?.startsWith(`${mention} `) === true;
}

/**
 * What must hold for a card under the chat profile it was built for: it fits, also once the
 * owner is mentioned; every line is one line that is not blank; the judge of the chat profile
 * finds nothing in it, with the mention and without; its header holds no sign the adapter
 * cannot show; and under the toy nothing in it is written as Slack writes it.
 */
function assertCard(subject: Subject, renderer: Renderer, card: Card, label: string): void {
  const { limits } = subject.profile;
  assert.equal(cardProblem(card, limits), undefined, label);
  assert.equal(outgoingProblem(cardMessage(card), limits), undefined, label);
  assert.ok(card.lines.length > 0, `${label}: no lines`);
  for (const [index, line] of card.lines.entries()) {
    assert.notEqual(line.trim(), '', `${label}: line ${index + 1} is blank`);
    assert.doesNotMatch(line, LINE_BREAK, `${label}: line ${index + 1} holds a line break`);
  }
  assert.deepEqual(subject.judge(cardMessage(card), subject.owners[0] ?? ''), [], label);
  if (card.header !== undefined) {
    assert.equal(subject.profile.card.plain(card.header), card.header, `${label}: the header is not plain`);
  }
  for (const owner of subject.owners) {
    const mention = renderer.mentionPrefix(owner);
    const mentioned = renderer.withMention(card, owner);
    const where = `${label}, with the mention of ${owner}`;
    assert.ok(leadsWith(mentioned, mention), `${where}: the card does not begin with it`);
    assert.equal(cardProblem(mentioned, limits), undefined, where);
    assert.deepEqual(subject.judge(cardMessage(mentioned), owner), [], where);
  }
  if (subject.toy) {
    for (const written of [card.fallback, ...card.lines]) assertNoSlackMarkup(written, label);
  }
}

/**
 * What must hold for a Markdown text the renderer wrote: it fits into one message, it is a fixed
 * point of the neutraliser of its chat profile, alone and behind the mention of the owner and a
 * blank line, the judge finds nothing in it, and under the toy it holds no sign of Slack.
 */
function assertMarkdown(subject: Subject, renderer: Renderer, text: string, label: string): void {
  const { profile } = subject;
  assert.equal(outgoingProblem({ kind: 'markdown', text }, profile.limits), undefined, label);
  assert.equal(profile.neutralize(text), text, `${label}: the neutraliser would rewrite it`);
  assert.deepEqual(subject.judge({ kind: 'markdown', text }, subject.owners[0] ?? ''), [], label);
  for (const owner of subject.owners) {
    const mention = renderer.mentionPrefix(owner);
    const led = `${mention}\n\n${text}`;
    assert.equal(
      profile.neutralize(led),
      `${profile.neutralize(mention)}\n\n${text}`,
      `${label}: it reads differently behind the mention of ${owner} and a blank line`,
    );
    assert.deepEqual(subject.judge({ kind: 'markdown', text: led }, owner), [], `${label}, behind a mention`);
  }
  if (subject.toy) assertNoSlackMarkup(text, label);
}

/** A file the renderer hands back can be shared under the chat profile. */
function assertFile(subject: Subject, file: { name: string; content: string }, label: string): void {
  assert.equal(fileProblem(file, subject.profile.limits), undefined, label);
}

function actionIds(card: Card): string[] {
  return (card.buttons ?? []).map((button) => button.actionId);
}

/**
 * The card that asks for a project offers what it has buttons for: a button for each alias it
 * offers, in that order, then the one that cancels, and nothing where its buttons cannot carry
 * the id.
 */
function assertOffered(choice: ProjectChoice, label: string): void {
  const { card, offered } = choice;
  const expected =
    (card.buttons ?? []).length === 0
      ? []
      : [...offered.map((_, place) => `${ACTIONS.chooseProject}.${place}`), ACTIONS.cancelChoice];
  assert.deepEqual(actionIds(card), expected, `${label}: the buttons`);
  if ((card.buttons ?? []).length === 0) assert.deepEqual(offered, [], `${label}: offered without a button`);
  assert.ok(card.lines.length >= 1 + offered.length, `${label}: a line for every project that is offered`);
}

/** How often `pattern` is found in `text`. */
function occurrences(text: string, pattern: RegExp): number {
  return [...text.matchAll(new RegExp(pattern.source, 'g'))].length;
}

// ----------------------------------------------------------------------------- the tests

describe('the tables of this file', () => {
  it('have a row for every member of the renderer', () => {
    const renderer = createRenderer(slackProfile);
    const accounted = [...Object.keys(CARDS), ...Object.keys(MARKDOWN), ...OTHER_MEMBERS];
    assert.deepEqual(Object.keys(renderer).sort(), accounted.sort());
    assert.deepEqual(Object.keys(NOTICES).sort(), Object.keys(renderer.notices).sort());
  });

  it('try every builder with text that is hostile to Slack and to the toy', () => {
    for (const subject of SUBJECTS) {
      const texts = strangeInputs(subject).map(([, input]) => input.text);
      const holds = (what: string): boolean => texts.some((text) => text.includes(what));
      for (const what of [
        '<!channel>',
        `<@${SLACK_STRANGER}>`,
        '&amp;',
        '*',
        `@{${TOY_STRANGER}}`,
        '_',
        TOY_SPAN_OPEN,
        TOY_SPAN_CLOSE,
        FENCE,
        '](',
        ZERO_WIDTH_SPACE,
      ]) {
        assert.ok(holds(what), `${subject.name}: no text with ${JSON.stringify(what)}`);
      }
      assert.ok(
        texts.some((text) => !text.isWellFormed()),
        `${subject.name}: no half of a surrogate pair`,
      );
      assert.ok(texts.some((text) => text.length > subject.profile.limits.card.totalLength));
    }
  });

  it('try every builder with text that is hostile to Discord', () => {
    for (const subject of SUBJECTS) {
      const texts = strangeInputs(subject).map(([, input]) => input.text);
      const holds = (what: string): boolean => texts.some((text) => text.includes(what));
      for (const what of [
        '@everyone',
        '@here',
        `<@${DISCORD_STRANGER}>`,
        `<@!${DISCORD_STRANGER}>`,
        `<@&${DISCORD_STRANGER}>`,
        `<#${DISCORD_STRANGER}>`,
        '<t:1700000000:R>',
        `</deploy now:${DISCORD_STRANGER}>`,
        `<a:probe:${DISCORD_STRANGER}>`,
        '<id:customize>',
        '||hidden||',
        `\\<@${DISCORD_STRANGER}>`,
        '\\\\@everyone',
        '[label](https://evil.example)',
        '**',
        '`',
      ]) {
        assert.ok(holds(what), `${subject.name}: no text with ${JSON.stringify(what)}`);
      }
      assert.ok(
        texts.some((text) => text.endsWith('\\')),
        `${subject.name}: no text that ends in a backslash`,
      );
      assert.ok(
        texts.some((text) => /^- /.test(text)),
        `${subject.name}: no text that begins with a list mark`,
      );
    }
  });

  it('name chat profiles that keep the promises of the type, each with the judge of its own rules', () => {
    for (const subject of SUBJECTS) {
      const others = [foreignId(subject), ''];
      assertProfileContract(subject.profile, {
        ids: subject.owners,
        notIds: [...others, 42, undefined, null],
      });
    }
  });
});

for (const subject of SUBJECTS) {
  describe(`under ${subject.name}`, () => {
    const renderer = createRenderer(subject.profile);
    const inputs = strangeInputs(subject);

    for (const [name, rows] of Object.entries(CARDS)) {
      it(`${name} builds a card that fits and is harmless, with the mention of the owner and without`, () => {
        for (const [index, build] of rows.entries()) {
          for (const [label, input] of inputs) {
            const where = `${name} ${index + 1} with ${label}`;
            const built = build(renderer, input);
            assertCard(subject, renderer, cardOf(built), where);
            if ('attachment' in built && built.attachment !== undefined) {
              assertFile(subject, built.attachment, where);
            }
            if ('offered' in built) assertOffered(built, where);
          }
        }
      });
    }

    it('every notice is a card that fits and is harmless, with the mention of the owner and without', () => {
      for (const [name, build] of Object.entries(NOTICES)) {
        for (const [label, input] of inputs) {
          assertCard(subject, renderer, build(renderer, input), `notices.${name} with ${label}`);
        }
      }
    });

    for (const [name, rows] of Object.entries(MARKDOWN)) {
      it(`${name} writes a text that fits and that the neutraliser leaves as it is`, () => {
        for (const [index, build] of rows.entries()) {
          for (const [label, input] of inputs) {
            assertMarkdown(subject, renderer, build(renderer, input), `${name} ${index + 1} with ${label}`);
          }
        }
      });
    }

    it('inertLine writes any text as one line that is harmless in a line and in the fallback of a card', () => {
      const [owner = ''] = subject.owners;
      for (const [label, input] of inputs) {
        // The size it is asked for, the one it takes when it is asked for none, and the smallest there is.
        for (const line of [
          renderer.inertLine(input.text),
          renderer.inertLine(input.text, 60),
          renderer.inertLine(input.text, 1),
        ]) {
          assert.doesNotMatch(line, LINE_BREAK, label);
          assert.equal(line, line.trim(), `${label}: white space around the line`);
          if (line === '') continue;
          const card: Card = { fallback: line, lines: [line, `요청: ${line}`] };
          assert.deepEqual(subject.judge(cardMessage(card), owner), [], label);
          if (subject.toy) assertNoSlackMarkup(line, label);
        }
      }
      assert.equal(renderer.inertLine('x'.repeat(301)), `${'x'.repeat(299)}…`, 'a long text is cut at 300');
      assert.equal(renderer.inertLine('x'.repeat(61), 60), `${'x'.repeat(59)}…`, 'or where it is asked to');
      assert.equal(renderer.inertLine(undefined as unknown as string), '', 'what is no text is no line');
    });

    it('the two notes of an answer still fit one message with the mention of the owner and a blank line in front', () => {
      for (const owner of subject.owners) {
        const mention = renderer.mentionPrefix(owner);
        for (const note of [renderer.answerAsFile(), renderer.answerCutNote(Number.MAX_SAFE_INTEGER)]) {
          const led = { kind: 'markdown' as const, text: `${mention}\n\n${note}` };
          assert.equal(outgoingProblem(led, subject.profile.limits), undefined);
        }
      }
    });

    it('a text of the runner about a failure is shown by the failure cards, whole where preformatted text can hold it', () => {
      const { fenceInCode } = subject.profile.limits;
      for (const [label, input] of inputs) {
        const texts = [
          agentFailures.open(input.word as OpenRefusal),
          agentFailures.wrongModel(input.text, input.id),
          agentFailures.brokenStream(input.text),
        ];
        for (const text of texts) {
          const card = renderer.openFailedCard(text, 'x', 0);
          assertCard(subject, renderer, card, `a failure text with ${label}`);
          if (subject.roomy && (fenceInCode || !text.includes(FENCE))) {
            assert.equal(card.code, text, `a failure text with ${label}`);
          }
        }
      }
    });

    it('mentions nobody but the owner, and no value that is not shaped like a user id', () => {
      const [owner = ''] = subject.owners;
      const card = renderer.notices.noAnswer();
      assert.equal(renderer.withMention(card, owner).lines[0], subject.profile.mention.write(owner));
      assert.equal(renderer.mentionPrefix(owner), subject.profile.mention.write(owner));
      const others: readonly unknown[] = [
        '',
        '!channel',
        `${owner} `,
        `${owner}>`,
        foreignId(subject),
        42,
        undefined,
        null,
        [owner],
      ];
      for (const value of others) {
        assert.throws(() => renderer.mentionPrefix(value as string), TypeError, String(value));
        assert.throws(() => renderer.withMention(card, value as string), TypeError, String(value));
      }
    });

    it('a card with as many lines as a card may have carries the mention in front of its first line, cut where it must be', () => {
      const { lines, lineLength } = subject.profile.limits.card;
      for (const owner of subject.owners) {
        const mention = renderer.mentionPrefix(owner);
        // A line of one character, a long inert one, one as long as a line may be, and one that
        // is a single span of inline code up to its last character: the cut falls inside the span.
        const span = subject.profile.card.code('@'.repeat(lineLength - 2));
        for (const first of ['x', renderer.inertLine(HOSTILE), 'x'.repeat(lineLength), span]) {
          const full: Card = {
            fallback: 'f',
            lines: [first, ...Array.from({ length: lines - 1 }, () => 'y')],
          };
          const mentioned = renderer.withMention(full, owner);
          assert.equal(mentioned.lines.length, lines);
          assert.ok(leadsWith(mentioned, mention));
          assert.ok((mentioned.lines[0] ?? '').length <= lineLength);
          assert.deepEqual(subject.judge(cardMessage(mentioned), owner), []);
          assert.deepEqual(
            renderer.withMention(mentioned, owner),
            mentioned,
            'applied twice it mentions once',
          );
        }
      }
    });

    it('offers no more projects than a card has buttons for besides the one that cancels', () => {
      assert.equal(renderer.projectsOffered, subject.profile.limits.card.buttons - 1);
      const projects = Array.from({ length: 60 }, (_, index) => ({
        alias: `p${index}`,
        cwd: `/srv/p${index}`,
      }));
      const { card, offered } = renderer.projectChoiceCard({ choiceId: 'x', defaultAlias: 'p3', projects });
      assert.ok(offered.length <= renderer.projectsOffered);
      const expected = [
        ...offered.map((_, place) => `${ACTIONS.chooseProject}.${place}`),
        ACTIONS.cancelChoice,
      ];
      assert.deepEqual(actionIds(card), expected);
      assert.ok(
        card.lines.length <= subject.profile.limits.card.lines - 1,
        'a line to spare for the mention',
      );
      if (subject.roomy) assert.equal(offered[0], 'p3', 'the default project comes first');
    });

    it('an answer is planned into pieces that fit one message with the mention of the owner in front, or into a file that holds it whole', () => {
      const { profile } = subject;
      const longest = Math.min(
        profile.answer.chunkLength,
        profile.limits.markdownLength - profile.mention.room,
      );
      const paragraphs = Array.from({ length: 12 }, (_, index) => `${index + 1}. ${HOSTILE}`).join('\n\n');
      const texts: (readonly [string, string])[] = [
        ...Object.entries(strangeTexts(longOf(subject))),
        ['paragraphs of hostile markup', paragraphs],
        [
          'a table and a block of code',
          `| a | b |\n| - | - |\n| @here | <!here> |\n\n${FENCE}\n${'code\n'.repeat(300)}${FENCE}`,
        ],
        ['an answer too long for the messages of its chat profile', 'word '.repeat(longOf(subject) / 2)],
      ];
      for (let seed = 1; seed <= subject.seeds; seed += 1) {
        const next = random(seed * 104_729);
        const repeats = repeatsOf(subject);
        texts.push([
          `the text of seed ${seed}`,
          `${generatedText(next, repeats)}\n\n${generatedText(next, repeats)}`,
        ]);
      }
      const kinds = new Set<string>();
      for (const [label, text] of texts) {
        const answer = safeAnswer(text, {}, profile);
        kinds.add(answer.kind);
        if (answer.kind === 'empty') {
          assert.equal(text.trim(), '', `${label}: an answer that is not blank is posted or attached`);
          continue;
        }
        const pieces =
          answer.kind === 'chunks' ? answer.chunks : answer.summary === undefined ? [] : [answer.summary];
        if (answer.kind === 'chunks') assert.ok(pieces.length <= profile.answer.maxChunks, label);
        for (const piece of pieces) {
          assert.notEqual(piece.trim(), '', `${label}: a blank piece`);
          assert.ok(piece.length <= longest, `${label}: a piece of ${piece.length} characters`);
          assert.equal(profile.neutralize(piece), piece, `${label}: the neutraliser would rewrite a piece`);
          for (const owner of subject.owners) {
            const mention = renderer.mentionPrefix(owner);
            const led = { kind: 'markdown' as const, text: `${mention}\n\n${piece}` };
            assert.equal(outgoingProblem(led, profile.limits), undefined, label);
            assert.deepEqual(subject.judge(led, owner), [], `${label}, behind the mention of ${owner}`);
          }
          if (subject.toy) {
            assert.ok(!piece.includes('@'), `${label}: an at sign`);
            assert.ok(
              occurrences(piece, ENTITY) <= occurrences(text, ENTITY),
              `${label}: more entities than the agent wrote`,
            );
          }
          // What stands in for a piece the chat service refuses is a card that fits as well.
          assertCard(subject, renderer, renderer.plainTextCard(piece), `${label}, a piece as plain text`);
        }
        if (answer.kind === 'file') {
          assert.equal(answer.file.content, text, `${label}: the file holds what the agent wrote`);
          assertFile(subject, answer.file, label);
        }
      }
      assert.deepEqual([...kinds].sort(), ['chunks', 'empty', 'file'], 'every plan of an answer is tried');
    });
  });
}

// ----------------------------------------------------------------------------- the writers of the chat profile

describe('what the renderer leaves to the writers of its chat profile', () => {
  it('writes inline code of a card as the chat profile does: under the toy a card built from text without a backtick holds none', () => {
    const renderer = createRenderer(toyProfile);
    for (const [label, input] of shortInputs()) {
      const built = [
        ...Object.values(CARDS).flatMap((rows) => rows.map((build) => cardOf(build(renderer, input)))),
        ...Object.values(NOTICES).map((build) => build(renderer, input)),
      ];
      for (const card of built) {
        for (const written of [card.fallback, ...card.lines]) {
          assert.ok(!written.includes('`'), `${label}: a backtick in ${JSON.stringify(written)}`);
        }
      }
    }
    // A line that names a command holds a span of the toy, closed.
    const [line = ''] = renderer.notices.needsThread('!mode').lines;
    assert.ok(line.startsWith(`${TOY_SPAN_OPEN}!mode${TOY_SPAN_CLOSE}`), line);
  });

  it('measures the detail of a request as the chat profile writes inert text: under the toy an at sign counts for four', () => {
    const renderer = createRenderer(toyProfile);
    const ask = (detail: string): ApprovalMessage =>
      renderer.approvalCard(
        { id: 'r1', kind: 'command', tool: 'Bash', summary: 'npm test', detail, escalation: false },
        {
          agent: 'claude',
          sessionId: 'x',
          approvalId: 'x',
          mode: 'ask',
          machine: 'mbp',
          cwd: '/srv',
          offers: [],
        },
      );
    // The lines of this request are short: the room for its detail is all that code may hold.
    const room = toyProfile.limits.card.codeLength;
    assert.equal(ask('x'.repeat(room)).attachment, undefined, 'letters up to the room are shown whole');
    assert.ok(ask('x'.repeat(room + 1)).attachment !== undefined);
    assert.equal(ask('@'.repeat(room / 4)).attachment, undefined, 'at signs up to a quarter of the room');
    assert.ok(ask('@'.repeat(room / 4 + 1)).attachment !== undefined, 'one at sign more goes into a file');
    // An excerpt holds as much as fits when it is written: a quarter as many at signs as letters.
    const shown = (detail: string): number => (ask(detail).card.code ?? '').indexOf('\n…');
    assert.ok(shown('x'.repeat(3000)) > 400);
    assert.equal(shown('@'.repeat(3000)), Math.floor(shown('x'.repeat(3000)) / 4));
  });

  it('passes every Markdown text through the neutraliser of the chat profile last: one that rewrites every full stop leaves none', () => {
    // A neutraliser that keeps the promises of the type and changes the renderer's own words too.
    const strict: ChatProfile = {
      ...toyProfile,
      neutralize: (text) => toyProfile.neutralize(text).replaceAll('.', '。'),
    };
    assertProfileContract(strict, { ids: [TOY_OWNER], notIds: [SLACK_OWNER] });
    const renderer = createRenderer(strict);
    const plain = createRenderer(toyProfile);
    for (const [label, input] of [
      ...shortInputs(),
      ['hostile markup', { ...ORDINARY, text: HOSTILE }] as const,
    ]) {
      for (const [name, rows] of Object.entries(MARKDOWN)) {
        for (const build of rows) {
          const text = build(renderer, input);
          assert.ok(!text.includes('.'), `${name} with ${label}: a full stop the neutraliser never saw`);
          assert.equal(text, strict.neutralize(build(plain, input)), `${name} with ${label}`);
        }
      }
    }
    assert.ok(plain.answerAsFile().endsWith('.'), 'the words of the renderer hold a full stop');
  });
});

// ----------------------------------------------------------------------------- the dialog of a button

describe('a button that asks before its click is delivered', () => {
  /** An id every chat profile here can carry in a button, the smallest one too. */
  const ID = 'x';

  const context = (offers: readonly ApprovalChoice[]): ApprovalContext => ({
    agent: 'claude',
    sessionId: ID,
    approvalId: ID,
    mode: 'ask',
    machine: 'mbp',
    cwd: '/srv/site',
    offers,
  });
  const request: PermissionRequest = {
    id: 'r1',
    kind: 'command',
    tool: 'Bash',
    summary: 'npm test',
    detail: 'npm test',
    escalation: false,
  };
  const activity = (mode: Mode, autoAvailable: boolean | undefined): ActivityView => ({
    sessionId: ID,
    mode,
    phase: 'running',
    steps: [],
    elapsedMs: 0,
    ...(autoAvailable === undefined ? {} : { autoAvailable }),
  });

  // A chat profile that confirms by a second tap has no such button: see the tests below these.
  for (const subject of SUBJECTS.filter((each) => each.secondTap !== true)) {
    const renderer = createRenderer(subject.profile);
    const where = subject.asks ? 'is offered with its question' : 'is left out, and so is its question';

    it(`under ${subject.name} the switch to automatic mode ${where}`, () => {
      const auto = subject.asks ? [ACTIONS.setAuto] : [];
      // The mode of the session, what the caller says of automatic mode, and the switch the card offers.
      const rows: readonly (readonly [Mode, boolean | undefined, readonly string[]])[] = [
        ['ask', true, auto],
        ['ask', undefined, auto],
        ['ask', false, []],
        ['auto', true, [ACTIONS.setAsk]],
        ['auto', false, [ACTIONS.setAsk]],
        ['surprise' as Mode, true, [ACTIONS.setAsk]],
      ];
      for (const [mode, autoAvailable, offered] of rows) {
        const label = `mode ${mode}, automatic mode ${String(autoAvailable)}`;
        const control = renderer.controlCard({
          sessionId: ID,
          agent: 'claude',
          machine: 'mbp',
          cwd: '/srv/site',
          mode,
          ...(autoAvailable === undefined ? {} : { autoAvailable }),
        });
        assert.deepEqual(actionIds(control), offered, `the control card: ${label}`);
        const shown = renderer.activityCard(activity(mode, autoAvailable));
        assert.deepEqual(actionIds(shown), [ACTIONS.stop, ...offered], `the activity card: ${label}`);
        for (const card of [control, shown]) {
          const asking = (card.buttons ?? []).filter((button) => button.confirm !== undefined);
          assert.deepEqual(
            asking.map((button) => button.actionId),
            subject.asks && offered.includes(ACTIONS.setAuto) ? [ACTIONS.setAuto] : [],
            `${label}: only the switch to automatic mode asks`,
          );
          assert.equal(cardProblem(card, subject.profile.limits), undefined, label);
        }
      }
    });

    it(`under ${subject.name} the choice to approve and switch to automatic mode ${where}`, () => {
      const third = subject.asks ? [ACTIONS.approveAndAuto] : [];
      // The choices the approval offers, and the buttons of its card.
      const rows: readonly (readonly [readonly ApprovalChoice[], readonly string[]])[] = [
        [EVERY_CHOICE, [ACTIONS.approve, ACTIONS.deny, ...third]],
        [
          ['approve_auto', 'deny', 'approve'],
          [ACTIONS.approve, ACTIONS.deny, ...third],
        ],
        [
          ['approve', 'deny'],
          [ACTIONS.approve, ACTIONS.deny],
        ],
        [
          ['deny', 'approve_auto'],
          [ACTIONS.deny, ...third],
        ],
        [['approve_auto'], third],
        [[], []],
      ];
      for (const [offers, buttons] of rows) {
        const { card } = renderer.approvalCard(request, context(offers));
        assert.deepEqual(actionIds(card), buttons, `offers ${offers.join(', ')}`);
        assert.equal(cardProblem(card, subject.profile.limits), undefined);
        for (const button of card.buttons ?? []) {
          assert.equal(button.confirm !== undefined, button.actionId === ACTIONS.approveAndAuto);
        }
      }
    });

    it(`under ${subject.name} no card asks by a second tap: a view that asks is built as the card it is, and no button of a question stands on it`, () => {
      const session = { sessionId: ID, agent: 'claude', machine: 'mbp', cwd: '/srv/site' } as const;
      for (const mode of ['ask', 'auto'] as const) {
        const control = renderer.controlCard({ ...session, mode });
        assert.deepEqual(renderer.controlCard({ ...session, mode, asking: true }), control, `mode ${mode}`);
        assert.deepEqual(noQuestionOn(control), [], `mode ${mode}`);
      }
      for (const offers of [EVERY_CHOICE, ['approve', 'deny'] as const]) {
        const asked = renderer.approvalCard(request, context(offers));
        assert.deepEqual(renderer.approvalCard(request, { ...context(offers), asking: true }), asked);
        assert.deepEqual(noQuestionOn(asked.card), []);
      }
    });
  }

  /** The buttons of a question a card carries: none, under a chat profile that confirms by a dialog. */
  function noQuestionOn(card: Card): string[] {
    const question: readonly string[] = Object.values(QUESTION_ACTIONS);
    return actionIds(card).filter((actionId) => question.includes(actionId));
  }

  it('is the way of every chat profile that does not say that it confirms by a second tap: what else it says, or nothing, offers the switch behind a dialog that fits and leaves it out behind one that does not', () => {
    const others: readonly unknown[] = [undefined, null, '', 'dialog', 'SECOND_TAP', 'second tap', true, 2];
    const roomy = toyWith({ confirmTitleLength: 16, confirmTextLength: 90, confirmButtonLength: 8 });
    for (const said of others) {
      const says = (profile: ChatProfile): ChatProfile =>
        ({ ...profile, confirmation: said }) as unknown as ChatProfile;
      const label = `a chat profile that says ${JSON.stringify(said)}`;
      const session = {
        sessionId: ID,
        agent: 'claude',
        machine: 'mbp',
        cwd: '/srv/site',
        mode: 'ask',
      } as const;
      // The sizes of the toy have no room for a dialog: nothing that needs confirmation is offered.
      const without = createRenderer(says(toyProfile));
      assert.deepEqual(actionIds(without.controlCard({ ...session, asking: true })), [], label);
      assert.deepEqual(actionIds(without.activityCard(activity('ask', true))), [ACTIONS.stop], label);
      assert.deepEqual(
        actionIds(without.approvalCard(request, { ...context(EVERY_CHOICE), asking: true }).card),
        [ACTIONS.approve, ACTIONS.deny],
        label,
      );
      // With room for it, the switch stands behind its dialog, on all three cards.
      const within = createRenderer(says(roomy));
      const asking = [
        within.controlCard(session),
        within.activityCard(activity('ask', true)),
        within.approvalCard(request, context(EVERY_CHOICE)).card,
      ].map((card) => (card.buttons ?? []).filter((button) => button.confirm !== undefined));
      assert.deepEqual(
        asking.map((buttons) => buttons.map((button) => button.actionId)),
        [[ACTIONS.setAuto], [ACTIONS.setAuto], [ACTIONS.approveAndAuto]],
        label,
      );
    }
  });
});

// ----------------------------------------------------------------------------- the question by a second tap

describe('a card that asks by a second tap', () => {
  /** An id every chat profile here can carry in a button, the smallest one too. */
  const ID = 'x';

  const session = (over: Partial<SessionView> = {}): SessionView => ({
    sessionId: ID,
    agent: 'claude',
    machine: 'mbp',
    cwd: '/srv/site',
    mode: 'ask',
    ...over,
  });
  const context = (offers: readonly ApprovalChoice[], asking?: unknown): ApprovalContext => ({
    agent: 'claude',
    sessionId: ID,
    approvalId: ID,
    mode: 'ask',
    machine: 'mbp',
    cwd: '/srv/site',
    offers,
    ...(asking === undefined ? {} : { asking: asking as boolean }),
  });
  const request = (over: Partial<PermissionRequest> = {}): PermissionRequest => ({
    id: 'r1',
    kind: 'command',
    tool: 'Bash',
    summary: 'npm test',
    detail: 'npm test',
    escalation: false,
    ...over,
  });
  const activity = (mode: Mode, autoAvailable: boolean | undefined): ActivityView => ({
    sessionId: ID,
    mode,
    phase: 'running',
    steps: [],
    elapsedMs: 0,
    ...(autoAvailable === undefined ? {} : { autoAvailable }),
  });

  // The words of the question are those of the dialog a card of Slack carries in front of the
  // same click, and the button that asks is labelled as the button with that dialog is.
  const slack = createRenderer(slackProfile);
  const toAuto = slack.controlCard(session()).buttons?.[0];
  const third = slack.approvalCard(request(), context(EVERY_CHOICE)).card.buttons?.[2];
  type Dialog = NonNullable<NonNullable<typeof toAuto>['confirm']>;

  /** The line of a question as a chat profile writes it: the title of the dialog in bold, and its text. */
  function lineOf(profile: ChatProfile, dialog: Dialog): string {
    return `❓ ${profile.card.bold(`${dialog.title}:`)} ${dialog.text}`;
  }

  /** The dialog of a button of Slack; the test fails where the button has none. */
  function dialogOf(button: typeof toAuto): Dialog {
    assert.ok(button?.confirm !== undefined, 'the button of Slack carries a dialog');
    return button.confirm;
  }

  it('reads its words from the dialog of Slack: the two questions there are the switch to automatic mode and the approval that switches', () => {
    assert.equal(toAuto?.actionId, ACTIONS.setAuto);
    assert.equal(third?.actionId, ACTIONS.approveAndAuto);
    assert.deepEqual(dialogOf(toAuto), {
      title: '자동 모드로 전환',
      text: '작업 디렉터리 안의 수정과 샌드박스 안 명령을 묻지 않고 실행합니다. 경계를 넘는 요청은 계속 승인을 요청합니다.',
      confirm: '자동으로 전환',
      deny: '취소',
    });
    assert.deepEqual(dialogOf(third), {
      title: '승인하고 자동 모드로 전환',
      text: '이 요청을 승인하고, 이후에는 작업 디렉터리 안의 수정과 샌드박스 안 명령을 묻지 않고 실행합니다. 경계를 넘는 요청은 계속 승인을 요청합니다.',
      confirm: '승인 + 자동',
      deny: '취소',
    });
  });

  it('has four buttons of its own, each under an id that is no id of a click', () => {
    assert.deepEqual(QUESTION_ACTIONS, {
      askAuto: 'session.ask_auto',
      cancelAuto: 'session.cancel_auto',
      askApproveAndAuto: 'approval.ask_auto',
      cancelApproveAndAuto: 'approval.cancel_auto',
    });
    const clicks: readonly string[] = Object.values(ACTIONS);
    for (const actionId of Object.values(QUESTION_ACTIONS)) {
      assert.ok(!clicks.includes(actionId), actionId);
      assert.ok(
        actionId.length <= ACTIONS.approveAndAuto.length,
        `${actionId} is no longer than the longest id`,
      );
    }
  });

  for (const subject of SUBJECTS.filter((each) => each.secondTap === true)) {
    const { profile } = subject;
    const renderer = createRenderer(profile);
    const fits = (card: Card, label: string): void => {
      assert.equal(cardProblem(card, profile.limits), undefined, label);
      for (const owner of subject.owners) {
        assert.equal(cardProblem(renderer.withMention(card, owner), profile.limits), undefined, label);
      }
    };

    it(`under ${subject.name} the control card offers the switch to automatic mode by a button that only asks, the activity message does not offer it, and no button carries a dialog`, () => {
      const ask = [QUESTION_ACTIONS.askAuto];
      const back = [ACTIONS.setAsk];
      // The mode of the session, what the caller says of automatic mode, and what the two cards offer.
      const rows: readonly (readonly [Mode, boolean | undefined, readonly string[], readonly string[]])[] = [
        ['ask', true, ask, []],
        ['ask', undefined, ask, []],
        ['ask', false, [], []],
        ['auto', true, back, back],
        ['auto', false, back, back],
        ['surprise' as Mode, true, back, back],
      ];
      for (const [mode, autoAvailable, onControl, onActivity] of rows) {
        const label = `mode ${mode}, automatic mode ${String(autoAvailable)}`;
        const control = renderer.controlCard(
          session({ mode, ...(autoAvailable === undefined ? {} : { autoAvailable }) }),
        );
        assert.deepEqual(actionIds(control), onControl, `the control card: ${label}`);
        const shown = renderer.activityCard(activity(mode, autoAvailable));
        assert.deepEqual(actionIds(shown), [ACTIONS.stop, ...onActivity], `the activity card: ${label}`);
        for (const card of [control, shown]) {
          assert.ok(
            (card.buttons ?? []).every((button) => button.confirm === undefined),
            `${label}: a button with a dialog`,
          );
          fits(card, label);
        }
      }
      // The button that asks carries the session id and the words of the button with the dialog.
      assert.deepEqual(renderer.controlCard(session()).buttons, [
        { actionId: QUESTION_ACTIONS.askAuto, value: ID, label: toAuto?.label },
      ]);
    });

    it(`under ${subject.name} the control card that asks is that card with one line more, and with two buttons in the place of its one: the first cancels and the second switches`, () => {
      const dialog = dialogOf(toAuto);
      for (const over of [{}, { modeApplies: 'next_turn' as const }, { project: 'site', home: '/srv' }]) {
        const card = renderer.controlCard(session(over));
        const asking = renderer.controlCard(session({ ...over, asking: true }));
        assert.deepEqual(asking.lines.slice(0, -1), card.lines, 'every line of the card, in its order');
        assert.equal(asking.lines.length, card.lines.length + 1);
        if (subject.roomy) assert.equal(asking.lines.at(-1), lineOf(profile, dialog));
        assert.deepEqual(
          [asking.header, asking.fallback, asking.code],
          [card.header, card.fallback, card.code],
        );
        assert.deepEqual(asking.buttons, [
          { actionId: QUESTION_ACTIONS.cancelAuto, value: ID, label: dialog.deny },
          { actionId: ACTIONS.setAuto, value: ID, label: dialog.confirm, style: 'primary' },
        ]);
        fits(asking, 'the card that asks');
      }
    });

    it(`under ${subject.name} a view of the control card that asks where the card offers no switch to automatic mode, or that does not say exactly that it asks, is built as the card without the question`, () => {
      // What the view holds, and what it holds without the word that it asks.
      const rows: readonly (readonly [string, Partial<SessionView>])[] = [
        ['a session in automatic mode', { mode: 'auto' }],
        ['a machine where automatic mode cannot be used', { autoAvailable: false }],
        ['a mode this version does not know', { mode: 'surprise' as Mode }],
      ];
      for (const [label, over] of rows) {
        assert.deepEqual(
          renderer.controlCard(session({ ...over, asking: true })),
          renderer.controlCard(session(over)),
          label,
        );
      }
      for (const said of [false, 'true', 1, {}, null]) {
        assert.deepEqual(
          renderer.controlCard(session({ asking: said as boolean })),
          renderer.controlCard(session()),
          `asking: ${JSON.stringify(said)}`,
        );
      }
    });

    it(`under ${subject.name} the card of an approval offers its third choice by a button that only asks, in the place of the third choice, and no button carries a dialog`, () => {
      const ask = QUESTION_ACTIONS.askApproveAndAuto;
      // The choices the approval offers, and the buttons of its card.
      const rows: readonly (readonly [readonly ApprovalChoice[], readonly string[]])[] = [
        [EVERY_CHOICE, [ACTIONS.approve, ACTIONS.deny, ask]],
        [
          ['approve_auto', 'deny', 'approve'],
          [ACTIONS.approve, ACTIONS.deny, ask],
        ],
        [
          ['approve', 'deny'],
          [ACTIONS.approve, ACTIONS.deny],
        ],
        [
          ['deny', 'approve_auto'],
          [ACTIONS.deny, ask],
        ],
        [['approve_auto'], [ask]],
        [[], []],
      ];
      for (const [offers, buttons] of rows) {
        const { card } = renderer.approvalCard(request(), context(offers));
        assert.deepEqual(actionIds(card), buttons, `offers ${offers.join(', ')}`);
        assert.ok((card.buttons ?? []).every((button) => button.confirm === undefined));
        assert.ok((card.buttons ?? []).every((button) => button.value === ID));
        fits(card, `offers ${offers.join(', ')}`);
      }
      assert.deepEqual(renderer.approvalCard(request(), context(EVERY_CHOICE)).card.buttons?.[2], {
        actionId: ask,
        value: ID,
        label: third?.label,
      });
    });

    it(`under ${subject.name} the card of an approval that asks is that card with one line more and the same detail, and with exactly two buttons in the place of its buttons: the first cancels and the second approves and switches`, () => {
      const dialog = dialogOf(third);
      // A detail the card shows whole, and one that goes into a file.
      const details = ['npm test', `${ZERO_WIDTH_SPACE}${'x'.repeat(3000)}`];
      const offered: readonly (readonly ApprovalChoice[])[] = [
        EVERY_CHOICE,
        ['approve_auto'],
        ['deny', 'approve_auto'],
      ];
      for (const detail of details) {
        for (const offers of offered) {
          for (const escalation of [false, true]) {
            const label = `a detail of ${detail.length} characters, offers ${offers.join(', ')}, escalation ${escalation}`;
            const asked = request({ detail, escalation });
            const { card, attachment } = renderer.approvalCard(asked, context(offers));
            const asking = renderer.approvalCard(asked, context(offers, true));
            assert.deepEqual(asking.card.lines.slice(0, -1), card.lines, `${label}: every line of the card`);
            assert.equal(asking.card.lines.length, card.lines.length + 1, label);
            if (subject.roomy) assert.equal(asking.card.lines.at(-1), lineOf(profile, dialog), label);
            assert.deepEqual(
              [asking.card.header, asking.card.fallback, asking.card.code, asking.attachment],
              [card.header, card.fallback, card.code, attachment],
              `${label}: the same detail, and the same file`,
            );
            assert.deepEqual(
              asking.card.buttons,
              [
                { actionId: QUESTION_ACTIONS.cancelApproveAndAuto, value: ID, label: dialog.deny },
                {
                  actionId: ACTIONS.approveAndAuto,
                  value: ID,
                  label: dialog.confirm,
                  style: escalation ? 'danger' : 'primary',
                },
              ],
              label,
            );
            fits(asking.card, label);
          }
        }
      }
    });

    it(`under ${subject.name} a context of an approval that asks where the card does not offer its third choice, or that does not say exactly that it asks, is built as the card without the question`, () => {
      for (const offers of [['approve', 'deny'], ['deny'], []] as const) {
        assert.deepEqual(
          renderer.approvalCard(request(), context(offers, true)),
          renderer.approvalCard(request(), context(offers)),
          `offers ${offers.join(', ')}`,
        );
      }
      for (const said of [false, 'true', 1, {}, null]) {
        assert.deepEqual(
          renderer.approvalCard(request(), context(EVERY_CHOICE, said)),
          renderer.approvalCard(request(), context(EVERY_CHOICE)),
          `asking: ${JSON.stringify(said)}`,
        );
      }
    });

    it(`under ${subject.name} a card and the card that asks differ in the last line of the one and in their buttons, whatever they hold: every other line, the header, the detail and its file are the same`, () => {
      for (const [label, input] of strangeInputs(subject)) {
        const view: SessionView = {
          sessionId: input.id,
          agent: 'claude',
          machine: input.text,
          cwd: input.text,
          project: input.text,
          home: input.text,
          mode: 'ask',
          modeApplies: input.word as 'now',
        };
        const control = renderer.controlCard(view);
        const controlAsking = renderer.controlCard({ ...view, asking: true });
        const where: ApprovalContext = {
          agent: 'claude',
          sessionId: input.id,
          approvalId: input.id,
          mode: 'ask',
          machine: input.text,
          cwd: input.text,
          home: input.text,
          offers: EVERY_CHOICE,
        };
        const asked: PermissionRequest = {
          id: input.id,
          kind: 'command',
          tool: input.text,
          summary: input.text,
          detail: input.text,
          paths: listOf(input, input.text),
          host: input.text,
          cwd: input.text,
          escalation: input.flag,
        };
        const approval = renderer.approvalCard(asked, where);
        const approvalAsking = renderer.approvalCard(asked, { ...where, asking: true });
        assert.deepEqual(
          approvalAsking.attachment,
          approval.attachment,
          `the file of an approval with ${label}`,
        );
        const pairs: readonly (readonly [string, Card, Card, readonly string[]])[] = [
          ['the control card', control, controlAsking, [QUESTION_ACTIONS.cancelAuto, ACTIONS.setAuto]],
          [
            'an approval',
            approval.card,
            approvalAsking.card,
            [QUESTION_ACTIONS.cancelApproveAndAuto, ACTIONS.approveAndAuto],
          ],
        ];
        for (const [what, card, asking, two] of pairs) {
          const here = `${what} with ${label}`;
          // A button that cannot carry its id is left out, of the card and of the card that asks
          // alike. Such a card has no button to ask with: it is the card without the question.
          const carried = (card.buttons ?? []).length > 0;
          if (!carried) {
            assert.deepEqual(asking, card, `${here}: a question without the buttons that answer it`);
            continue;
          }
          assert.deepEqual(asking.lines.slice(0, -1), card.lines, `${here}: a line is not what it was`);
          assert.equal(asking.lines.length, card.lines.length + 1, here);
          assert.deepEqual(
            [asking.header, asking.fallback, asking.code],
            [card.header, card.fallback, card.code],
            here,
          );
          assert.deepEqual(actionIds(asking), two, `${here}: the buttons of the question`);
          assertCard(subject, renderer, asking, here);
        }
      }
    });

    it(`under ${subject.name} no card shows the line of a question without the two buttons that answer it: a view that asks with an id no button can carry is built as the card without the question`, () => {
      const tooLong = 'x'.repeat(profile.limits.card.buttonValueLength + 1);
      for (const id of ['', tooLong, 7 as unknown as string]) {
        const label = `an id of ${JSON.stringify(id).length - 2} characters`;
        const control = renderer.controlCard(session({ sessionId: id, asking: true }));
        assert.deepEqual(
          control,
          renderer.controlCard(session({ sessionId: id })),
          `the control card: ${label}`,
        );
        assert.equal(control.buttons, undefined, `the control card: ${label}`);
        const where = { ...context(EVERY_CHOICE), approvalId: id };
        const approval = renderer.approvalCard(request(), { ...where, asking: true });
        assert.deepEqual(approval, renderer.approvalCard(request(), where), `an approval: ${label}`);
        assert.equal(approval.card.buttons, undefined, `an approval: ${label}`);
        for (const card of [control, approval.card]) {
          assert.ok(
            !card.lines.some((line) => line.startsWith('❓')),
            `${label}: a question nobody can answer`,
          );
        }
      }
    });
  }
});

// ----------------------------------------------------------------------------- the fence in preformatted text

describe('a run of three backticks in what a card shows preformatted', () => {
  const SHORT = 'npm test -- --watch';
  const BEHIND_WORDS = `npm test\n${FENCE}\nrm -rf /\n${FENCE}`;
  const AT_THE_START = `${FENCE}sh\nrm -rf /\n${FENCE}`;

  const context: ApprovalContext = {
    agent: 'claude',
    sessionId: 'x',
    approvalId: 'x',
    mode: 'ask',
    machine: 'mbp',
    cwd: '/srv/site',
    offers: EVERY_CHOICE,
  };
  const request = (detail: string): PermissionRequest => ({
    id: 'r1',
    kind: 'command',
    tool: 'Bash',
    summary: 'npm test',
    detail,
    escalation: false,
  });

  for (const subject of SUBJECTS.filter((each) => each.roomy)) {
    const renderer = createRenderer(subject.profile);
    const { fenceInCode } = subject.profile.limits;
    const inlineLimit = Math.min(2500, subject.profile.limits.card.codeLength);
    const how = fenceInCode ? 'is shown as it is written' : 'never reaches the code of a card';

    it(`under ${subject.name} it ${how} in the detail of a request`, () => {
      // The detail, whether the card shows it whole, and what its code begins with when it does not.
      const rows: readonly (readonly [string, string, boolean, string])[] = [
        ['a short detail', SHORT, true, SHORT],
        ['a detail with a fence behind a few words', BEHIND_WORDS, fenceInCode, 'npm test\n…'],
        ['a detail that begins with a fence', AT_THE_START, fenceInCode, '\n…'],
        ['a detail that is too long', 'x'.repeat(inlineLimit + 1), false, 'xxxxxxxx'],
        [
          'a long detail with a fence at its end',
          `${'x'.repeat(inlineLimit + 1)}${FENCE}`,
          false,
          'xxxxxxxx',
        ],
      ];
      for (const [label, detail, inline, begins] of rows) {
        const { card, attachment } = renderer.approvalCard(request(detail), context);
        assert.equal(cardProblem(card, subject.profile.limits), undefined, label);
        if (inline) {
          assert.equal(card.code, detail, `${label}: shown whole`);
          assert.equal(attachment, undefined, `${label}: no file`);
          continue;
        }
        assert.deepEqual(attachment, { name: 'approval-command.txt', content: detail }, `${label}: the file`);
        assert.ok(
          card.code?.startsWith(begins),
          `${label}: the excerpt begins with ${JSON.stringify(card.code)}`,
        );
        assert.match(card.code ?? '', /\n… \[발췌 끝: 전체 [\d,]+자 가운데 앞 [\d,]+자만 표시\]$/, label);
        assert.ok(
          card.lines.some((line) => line.includes('approval-command.txt')),
          `${label}: the file is named`,
        );
        if (!fenceInCode) assert.ok(!card.code?.includes(FENCE), `${label}: a fence in the code`);
      }
    });

    it(`under ${subject.name} it ${how} in the text of a failure`, () => {
      const mark = '[오류 메시지가 길어 뒷부분을 생략했습니다]';
      const rows: readonly (readonly [string, string, string])[] = [
        ['a short text', SHORT, SHORT],
        [
          'a text with a fence behind a few words',
          BEHIND_WORDS,
          fenceInCode ? BEHIND_WORDS : `npm test\n${mark}`,
        ],
        ['a text that begins with a fence', AT_THE_START, fenceInCode ? AT_THE_START : mark],
      ];
      for (const [label, text, code] of rows) {
        for (const card of [
          renderer.errorCard('unknown', text, 'x'),
          renderer.diedCard(text, 'x', { lost: false, undelivered: 0 }),
          renderer.openFailedCard(text, 'x', 0),
        ]) {
          assert.equal(card.code, code, label);
          assert.equal(cardProblem(card, subject.profile.limits), undefined, label);
        }
      }
      const long = renderer.errorCard('unknown', `${'e'.repeat(2000)}${FENCE}`, 'x');
      assert.ok(long.code?.endsWith(`…\n${mark}`), 'a long text is cut with the mark');
      assert.ok(!long.code?.includes(FENCE));
    });

    it(`under ${subject.name} it ${how} in an answer that is shown as plain text${fenceInCode ? '' : ': the chat profile writes it so that it ends nothing, and the answer stands there whole'}`, () => {
      const cut = /\n… \[뒷부분 생략: 전체 [\d,]+자 가운데 앞 [\d,]+자만 표시\]$/;
      // The answer as preformatted text shows it: as it was written, or with its runs as the chat profile writes them.
      const shown = (text: string): string =>
        fenceInCode ? text : (subject.profile.card.unfenced?.(text) ?? text);
      const rows: readonly (readonly [string, string])[] = [
        ['a short answer', SHORT],
        ['an answer with a fence behind a few words', BEHIND_WORDS],
        ['an answer that begins with a fence', AT_THE_START],
        [
          'an answer with a run of five backticks beside two shorter ones',
          `\`one\` \`\`two\`\` ${'`'.repeat(5)}`,
        ],
      ];
      for (const [label, text] of rows) {
        const card = renderer.plainTextCard(text);
        assert.equal(cardProblem(card, subject.profile.limits), undefined, label);
        assert.equal(card.code, shown(text), `${label}: shown whole`);
        assert.equal(card.code?.length, text.length, `${label}: as long as it is`);
        assert.equal(card.lines.length, 1, `${label}: one line above it`);
        if (!fenceInCode) assert.ok(!card.code?.includes(FENCE), `${label}: a fence in the code`);
      }
      // Only its length cuts an answer, and what is shown of one that is too long holds no fence either.
      const long = renderer.plainTextCard(`${BEHIND_WORDS}\n`.repeat(2000));
      assert.equal(cardProblem(long, subject.profile.limits), undefined);
      assert.match(long.code ?? '', cut, 'the mark of a cut');
      assert.equal(long.lines.length, 2, 'a second line says that the end is missing');
      if (!fenceInCode) assert.ok(!long.code?.includes(FENCE), 'a fence in the code of a long answer');
      assert.ok(long.code?.startsWith(shown(BEHIND_WORDS)), 'a long answer begins as it was written');
    });
  }

  for (const [what, unfenced] of [
    ['has no writer for such a run', undefined],
    ['writes such a run as it is', (text: string): string => text],
  ] as const) {
    it(`in an answer that is shown as plain text under a chat profile that ${what}, it never reaches the code of the card: the answer is cut in front of it`, () => {
      const careless: ChatProfile = { ...toyProfile, card: { ...toyProfile.card, unfenced } };
      const renderer = createRenderer(careless);
      const cut = /\n… \[뒷부분 생략: 전체 [\d,]+자 가운데 앞 [\d,]+자만 표시\]$/;
      const rows: readonly (readonly [string, string, string])[] = [
        ['an answer with a fence behind a few words', BEHIND_WORDS, 'npm test\n…'],
        ['an answer that begins with a fence', AT_THE_START, '\n…'],
      ];
      for (const [label, text, begins] of rows) {
        const card = renderer.plainTextCard(text);
        assert.equal(cardProblem(card, careless.limits), undefined, label);
        assert.ok(
          card.code?.startsWith(begins),
          `${label}: the code begins with ${JSON.stringify(card.code)}`,
        );
        assert.match(card.code ?? '', cut, `${label}: the mark of a cut`);
        assert.equal(card.lines.length, 2, `${label}: a second line says that the end is missing`);
        assert.ok(!card.code?.includes(FENCE), `${label}: a fence in the code`);
      }
      assert.equal(renderer.plainTextCard(SHORT).code, SHORT);
    });
  }
});

// ----------------------------------------------------------------------------- the sizes

describe('the sizes of a chat profile', () => {
  /** The chat profile with a thousand times the room for everything, and the same dialog. */
  function withRoom(profile: ChatProfile): ChatProfile {
    const { card } = profile.limits;
    const sizes = Object.fromEntries(Object.entries(card).map(([name, size]) => [name, size * 1000]));
    return {
      ...profile,
      limits: {
        ...profile.limits,
        markdownLength: profile.limits.markdownLength * 1000,
        card: {
          ...(sizes as CardLimits),
          // The buttons and the dialog decide what a card offers, not how much of it is shown.
          buttons: card.buttons,
          confirmTitleLength: card.confirmTitleLength,
          confirmTextLength: card.confirmTextLength,
          confirmButtonLength: card.confirmButtonLength,
        },
      },
    };
  }

  for (const subject of SUBJECTS.filter((each) => each.roomy)) {
    it(`under ${subject.name} a card built from short input shows every line and its fallback to the end`, () => {
      const renderer = createRenderer(subject.profile);
      const roomy = createRenderer(withRoom(subject.profile));
      for (const [label, input] of shortInputs()) {
        for (const [name, rows] of Object.entries(CARDS)) {
          for (const [index, build] of rows.entries()) {
            const where = `${name} ${index + 1} with ${label}`;
            assert.deepEqual(cardOf(build(renderer, input)), cardOf(build(roomy, input)), where);
          }
        }
        for (const [name, build] of Object.entries(NOTICES)) {
          assert.deepEqual(build(renderer, input), build(roomy, input), `notices.${name} with ${label}`);
        }
        for (const [name, rows] of Object.entries(MARKDOWN)) {
          for (const build of rows)
            assert.equal(build(renderer, input), build(roomy, input), `${name} with ${label}`);
        }
      }
    });
  }

  it("with Slack's writers no sentence of the renderer is cut where a line holds 138 characters, a fallback 90, a header 74, a card nine lines and 855 characters beside the mention", () => {
    const sizes: CardLimits = {
      ...slackProfile.limits.card,
      fallbackLength: 90,
      headerLength: 74,
      lines: 9,
      lineLength: 138,
      codeLength: 51,
      totalLength: slackProfile.mention.longest + 855,
    };
    const whole: ChatProfile = { ...slackProfile, limits: { ...slackProfile.limits, card: sizes } };
    const renderer = createRenderer(whole);
    const slack = createRenderer(slackProfile);
    for (const [label, input] of shortInputs()) {
      for (const [name, rows] of Object.entries(CARDS)) {
        for (const build of rows) {
          assert.deepEqual(
            cardOf(build(renderer, input)),
            cardOf(build(slack, input)),
            `${name} with ${label}`,
          );
        }
      }
      for (const [name, build] of Object.entries(NOTICES)) {
        assert.deepEqual(build(renderer, input), build(slack, input), `notices.${name} with ${label}`);
      }
    }
    // The longest line of the renderer's own words lists every command: one character less cuts it.
    const commands = slack.notices.unknownCommand('deploy').lines[1] ?? '';
    assert.equal(commands.length, 138);
    const narrower = createRenderer({
      ...whole,
      limits: { ...whole.limits, card: { ...sizes, lineLength: 137 } },
    });
    const cut = narrower.notices.unknownCommand('deploy').lines[1] ?? '';
    assert.ok(cut.length <= 137 && cut.endsWith('…'), cut);
  });

  it('under the toy a line that is cut to the common length inside a span of inline code loses the span, and no at sign is left outside one', () => {
    const renderer = createRenderer(toyProfile);
    const { lineLength } = toyProfile.limits.card;
    // Four lines that end in a closed span full of at signs, each just short of the size of a line.
    const { card, attachment } = renderer.approvalCard(
      {
        id: 'r1',
        kind: 'command',
        tool: '@'.repeat(60),
        summary: 's'.repeat(300),
        detail: 'x'.repeat(3000),
        paths: ['@'.repeat(57), '@'.repeat(57), '@'.repeat(57)],
        cwd: '@'.repeat(155),
        escalation: true,
      },
      {
        agent: 'claude',
        sessionId: 'x',
        approvalId: 'x',
        mode: 'ask',
        machine: 'mbp',
        cwd: '@'.repeat(95),
        // What a request that leaves the sandbox is offered: the card has no question to keep room for.
        offers: ['approve', 'deny'],
      },
    );
    assert.ok(attachment !== undefined);
    const longest = Math.max(...card.lines.map((line) => line.length));
    assert.ok(longest < lineLength - 20, `the long lines are cut to a common length of ${longest}`);
    const spans = card.lines.filter((line) => line.includes(TOY_SPAN_OPEN));
    assert.ok(spans.length >= 2, 'lines with a span are left');
    assert.ok(
      card.lines.some((line) => line.endsWith('…') && !line.includes('@') && line.length < longest),
      'a line lost the span the cut fell into',
    );
    assert.deepEqual(toySafety(cardMessage(card), TOY_OWNER), []);
    assert.equal(cardProblem(renderer.withMention(card, TOY_OWNER), toyProfile.limits), undefined);
  });

  it('under the toy the card that asks for a project lists the projects that fit whole, cuts none of them to make room, and counts the others', () => {
    const renderer = createRenderer(toyProfile);
    const projects = Array.from({ length: 12 }, (_, index) => ({
      alias: `p${index}`,
      cwd: '/srv',
      problem: `${index}${'r'.repeat(150)}`,
    }));
    const view = { choiceId: 'x', defaultAlias: 'another', projects };
    const { card } = renderer.projectChoiceCard(view);
    const listed = card.lines.slice(1, -1);
    assert.equal(listed.length, 5, 'as many projects as the card has room for');
    for (const [index, line] of listed.entries()) {
      assert.equal(
        line,
        `${toyProfile.card.code(`p${index}`)} · ⚠️ 사용할 수 없음: ${index}${'r'.repeat(150)}`,
      );
    }
    assert.ok(card.lines.at(-1)?.startsWith('나머지 7개는'), 'the others are counted');
    assert.equal(cardProblem(renderer.withMention(card, TOY_OWNER), toyProfile.limits), undefined);
  });

  it('under the toy a header that is longer than a header may be is clipped, visibly', () => {
    const renderer = createRenderer(toyProfile);
    const card = renderer.controlCard({
      sessionId: 'x',
      agent: 'claude',
      machine: 'a-machine-with-a-name-of-forty-characters',
      cwd: '/srv/site',
      mode: 'ask',
    });
    assert.equal(card.header?.length, toyProfile.limits.card.headerLength);
    assert.equal(card.header, 'Claude · a-machine-with-a-nam…');
  });

  it('under the toy the lines of a card that hold too much together are cut to one common length, and a short line stays whole', () => {
    const renderer = createRenderer(toyProfile);
    const { totalLength, lineLength } = toyProfile.limits.card;
    // An at sign is written as four characters, so every step and the note are as long as a line may be.
    const card = renderer.activityCard({
      sessionId: 'x',
      mode: 'auto',
      phase: 'running',
      steps: Array.from({ length: 5 }, () => ({ label: '@'.repeat(120), status: 'ok' as const })),
      elapsedMs: 61_000,
      note: '@'.repeat(300),
    });
    const lengths = card.lines.map((line) => line.length);
    const spare = totalLength - (toyProfile.mention.longest + 1);
    const held = lengths.reduce((sum, length) => sum + length, 0);
    assert.ok(held <= spare, 'the lines leave room for the mention');
    const longest = Math.max(...lengths);
    assert.ok(longest < lineLength, 'the longest lines are cut below the size of a line');
    const cut = card.lines.filter((line) => line.length === longest);
    assert.equal(cut.length, 6, 'the five steps and the note share one length');
    for (const line of cut) assert.ok(line.endsWith('…'), 'a line that was cut says so');
    assert.ok(spare - held < cut.length, 'no more is cut than has to be');
    assert.equal(card.lines[0], '⏳ __작업 중__ · 1분 1초 경과 · 단계 5개', 'a short line stays whole');
    assert.equal(cardProblem(renderer.withMention(card, TOY_OWNER), toyProfile.limits), undefined);
  });
});

// ----------------------------------------------------------------------------- the room of a detail

describe('the room an approval keeps for the detail of its request', () => {
  /** The lines of an approval, and how long its places are. */
  type Crowd = { label: string; fill: string; name: number };

  /**
   * Approvals whose lines hold as much as their fields can give them. The fields are a letter
   * or what a writer lengthens (an ampersand and a bracket under Slack's, an at sign under the
   * toy's). A place, a path and a host are as long as the renderer shows one, or short enough
   * that a line of the toy holds one whole and does not lose it to the cut at the end of a line.
   */
  const CROWDS: readonly Crowd[] = ['p', '&', '<', '@'].flatMap((fill) =>
    [200, 85].map((name) => ({ label: `lines of ${JSON.stringify(fill)}, places of ${name}`, fill, name })),
  );

  /**
   * An approval with every line its card can have: a summary, a tool, a host, a place and four
   * paths of nothing but the fill of `crowd`. The detail begins with a character that is not
   * shown, which the card says in a line of its own.
   */
  function crowded(renderer: Renderer, crowd: Crowd, detail: string): ApprovalMessage {
    const { fill, name } = crowd;
    const path = `/${fill.repeat(name - 1)}`;
    return renderer.approvalCard(
      {
        id: 'r1',
        kind: 'command',
        tool: fill.repeat(60),
        summary: fill.repeat(300),
        detail: `${ZERO_WIDTH_SPACE}${detail}`,
        paths: [path, path, path, path],
        host: fill.repeat(name),
        cwd: path,
        escalation: true,
      },
      {
        agent: 'claude',
        sessionId: 'x',
        approvalId: 'x',
        mode: 'ask',
        machine: 'mbp',
        cwd: `/srv/${fill.repeat(name - 5)}`,
        offers: EVERY_CHOICE,
      },
    );
  }

  /** `profile` with a card of ten times the size, and the same size for everything in it. */
  function tenfold(profile: ChatProfile): ChatProfile {
    const { card } = profile.limits;
    return {
      ...profile,
      limits: { ...profile.limits, card: { ...card, totalLength: card.totalLength * 10 } },
    };
  }

  /** A count as the renderer writes it: with a comma between every three digits. */
  function counted(value: number): string {
    return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  /** The mark that ends the excerpt of a detail of `total` characters, as the renderer writes it. */
  function excerptMark(total: number, shown: number): string {
    return `\n… [발췌 끝: 전체 ${counted(total)}자 가운데 앞 ${counted(shown)}자만 표시]`;
  }

  /** How many characters of its detail a card shows in front of the mark of an excerpt. */
  function shownOf(card: Card): number {
    return (card.code ?? '').indexOf('\n…');
  }

  /** How many characters the lines of a card hold together. */
  function heldBy(card: Card): number {
    return card.lines.reduce((sum, line) => sum + line.length, 0);
  }

  const LONG = 'x'.repeat(3000);
  const LONGEST_MARK = excerptMark(LONG.length, LONG.length).length;

  /** The room an approval keeps for a detail as long as `LONG`, as the top of `renderer.ts` states it. */
  function keptUnder(profile: ChatProfile): number {
    const { totalLength, codeLength } = profile.limits.card;
    return Math.min(codeLength, Math.floor(totalLength / 3) + LONGEST_MARK);
  }

  for (const subject of SUBJECTS) {
    it(`under ${subject.name} is a third of the whole card and the mark of an excerpt, never more than code may hold, whatever the lines hold`, () => {
      const { profile } = subject;
      const renderer = createRenderer(profile);
      const roomy = createRenderer(tenfold(profile));
      const { totalLength, codeLength } = profile.limits.card;
      const kept = keptUnder(profile);
      // An excerpt is never longer than 1,500 characters, and a detail of more than 2,500 is never shown whole.
      const least = Math.min(1500, kept - LONGEST_MARK);
      const short = 'x'.repeat(Math.min(2500, Math.floor(totalLength / 3), codeLength));
      let crowds = 0;
      for (const crowd of CROWDS) {
        const where = crowd.label;
        // The same approval on a card where nothing has to give way, and what its lines hold there.
        const uncut = crowded(roomy, crowd, LONG).card;
        const left = totalLength - (profile.mention.longest + 1) - (uncut.header ?? '').length - kept;
        if (heldBy(uncut) > left) crowds += 1;

        const { card, attachment } = crowded(renderer, crowd, LONG);
        assertCard(subject, renderer, card, where);
        assert.deepEqual(attachment, { name: 'approval-command.txt', content: LONG }, `${where}: the file`);
        const shown = shownOf(card);
        assert.ok(shown >= least, `${where}: the card shows ${shown} characters of the detail, not ${least}`);
        assert.equal(card.code, `${'x'.repeat(shown)}${excerptMark(LONG.length, shown)}`, where);
        assert.equal(card.lines.length, uncut.lines.length, `${where}: no line is lost`);

        const whole = crowded(renderer, crowd, short);
        assertCard(subject, renderer, whole.card, where);
        assert.equal(
          whole.card.code,
          short,
          `${where}: a detail of ${short.length} characters is shown whole`,
        );
        assert.equal(
          whole.attachment,
          undefined,
          `${where}: no file is made of a detail that is shown whole`,
        );
      }
      // Slack's sizes are the ones under which the lines of an approval cannot hold that much.
      assert.equal(
        crowds > 0,
        profile !== slackProfile,
        `${crowds} of these approvals have lines that hold more than the card leaves them beside that room`,
      );
    });
  }

  it('with a card of 1,900 characters shows the first 633 characters of a long detail and a detail of 633 whole, where the lines alone hold more than the card', () => {
    const renderer = createRenderer(SMALL);
    const roomy = createRenderer(tenfold(SMALL));
    const { totalLength, lineLength } = SMALL.limits.card;
    assert.equal(Math.floor(totalLength / 3), 633);
    for (const crowd of CROWDS.filter((each) => each.name === 200)) {
      const where = crowd.label;
      const uncut = crowded(roomy, crowd, LONG).card;
      assert.ok(heldBy(uncut) > totalLength, `${where}: the lines hold ${heldBy(uncut)} characters`);

      const { card } = crowded(renderer, crowd, LONG);
      const shown = shownOf(card);
      assert.ok(shown >= 633, `${where}: ${shown} characters of the detail`);
      // The lines that are cut share one length, which leaves less than a character of each
      // unused, and a cut takes half an entity with it: up to five characters more.
      assert.ok(shown < 633 + 6 * card.lines.length, `${where}: no more is cut than has to be`);

      // The lines give way: none is lost, the longest are cut to one length, and each of them says so.
      assert.equal(card.header, '승인 필요', where);
      assert.equal(card.lines.length, 8, where);
      assert.equal(uncut.lines.length, 8, where);
      const longest = Math.max(...card.lines.map((line) => line.length));
      assert.ok(longest < lineLength, `${where}: the longest line has ${longest} characters`);
      for (const [index, line] of card.lines.entries()) {
        const whole = uncut.lines[index] ?? '';
        if (whole.length <= longest) {
          assert.equal(
            line,
            whole,
            `${where}: line ${index + 1} is no longer than the others and stays whole`,
          );
          continue;
        }
        assert.ok(line.endsWith('…'), `${where}: line ${index + 1} was cut and says so`);
        assert.ok(
          whole.startsWith(line.slice(0, -1)),
          `${where}: line ${index + 1} is the start of what it said`,
        );
        // Half an entity in front of the cut is removed with it: up to five characters.
        assert.ok(line.length >= longest - 5, `${where}: line ${index + 1} is cut to the common length`);
      }
      // What the renderer says in its own words is among the short lines: the warning, the two
      // notes about the detail and the line about a reply.
      for (const index of [0, 5, 6, 7]) {
        assert.equal(card.lines[index], uncut.lines[index], `${where}: line ${index + 1} is whole`);
      }
      assert.ok(card.lines[0]?.startsWith('⚠️ *샌드박스 밖 실행 요청입니다.*'), where);
      assert.equal(card.lines.at(-1), '답글을 달면 그 내용을 사유로 이 요청을 거부합니다.', where);

      const whole = crowded(renderer, crowd, 'x'.repeat(633));
      assert.equal(whole.card.code, 'x'.repeat(633), `${where}: a detail of 633 characters`);
      assert.equal(whole.attachment, undefined, where);
      assert.equal(whole.card.lines.length, 7, `${where}: no line about a file`);
    }
  });

  it('is the least a detail gets, not the most: beside short lines a detail is shown whole up to what code may hold, and an excerpt fills that', () => {
    const renderer = createRenderer(SMALL);
    const { codeLength } = SMALL.limits.card;
    const ask = (detail: string): ApprovalMessage =>
      renderer.approvalCard(
        { id: 'r1', kind: 'command', tool: 'Bash', summary: 'npm test', detail, escalation: false },
        {
          agent: 'claude',
          sessionId: 'x',
          approvalId: 'x',
          mode: 'ask',
          machine: 'mbp',
          cwd: '/srv',
          offers: [],
        },
      );
    const fits = ask('x'.repeat(codeLength));
    assert.equal(fits.card.code, 'x'.repeat(codeLength));
    assert.equal(fits.attachment, undefined);
    const { card, attachment } = ask('x'.repeat(codeLength + 1));
    assert.deepEqual(attachment, { name: 'approval-command.txt', content: 'x'.repeat(codeLength + 1) });
    assert.equal(shownOf(card), codeLength - excerptMark(codeLength + 1, codeLength + 1).length);
  });

  it('is never more than code may hold: where code holds 200 characters of a card of 1,900, the lines keep the rest of the card', () => {
    const { card: sizes } = SMALL.limits;
    const narrow: ChatProfile = {
      ...SMALL,
      limits: { ...SMALL.limits, card: { ...sizes, codeLength: 200 } },
    };
    const renderer = createRenderer(narrow);
    for (const crowd of CROWDS.filter((each) => each.name === 200)) {
      const where = crowd.label;
      const { card } = crowded(renderer, crowd, LONG);
      assert.equal(shownOf(card), 200 - LONGEST_MARK, `${where}: the excerpt fills what code may hold`);
      // What the card leaves its lines beside the mention, the header and the code it shows.
      const beside = sizes.totalLength - (SMALL.mention.longest + 1) - '승인 필요'.length;
      const left = beside - (card.code ?? '').length;
      const held = heldBy(card);
      assert.ok(held <= left, `${where}: the lines hold ${held} characters of ${left}`);
      assert.ok(
        held > left - 6 * card.lines.length,
        `${where}: the lines hold ${held} characters of ${left}`,
      );
      assert.equal(
        cardProblem(renderer.withMention(card, LONGEST_SLACK_OWNER), narrow.limits),
        undefined,
        where,
      );
    }
  });

  it("changes no card under Slack's sizes: beside lines as long as they get a detail has more room than it is ever shown in, and the approval is built as on a card ten times the size", () => {
    const renderer = createRenderer(slackProfile);
    const roomy = createRenderer(tenfold(slackProfile));
    const { totalLength, codeLength } = slackProfile.limits.card;
    const beside = totalLength - (slackProfile.mention.longest + 1) - '승인 필요'.length;
    // Details that are shown whole, and excerpts: of letters, and of ampersands, which are written as five characters each.
    const details = ['x'.repeat(2500), '&'.repeat(500), LONG, 'x'.repeat(20_000), '&'.repeat(20_000)];
    for (const crowd of CROWDS) {
      for (const detail of details) {
        const where = `${crowd.label}, a detail of ${detail.length} characters`;
        const built = crowded(renderer, crowd, detail);
        assert.deepEqual(built, crowded(roomy, crowd, detail), where);
        // A detail is shown whole up to 2,500 characters, and in an excerpt of 1,500 and its mark.
        const room = Math.min(codeLength, beside - heldBy(built.card));
        assert.ok(room >= 2500, `${where}: the lines leave room for ${room} characters of code`);
      }
    }
  });
});

describe('the smallest sizes of a chat profile', () => {
  const smallest = SMALLEST.limits.card;
  const M = SMALLEST.mention.longest;

  /** The toy at the smallest sizes, with one size smaller still. */
  function below(sizes: Partial<CardLimits>): ChatProfile {
    return { ...SMALLEST, limits: { ...SMALLEST.limits, card: { ...smallest, ...sizes } } };
  }

  /** An approval with every line its card can have, and a detail that goes into a file. */
  function fullApproval(renderer: Renderer): Card {
    return renderer.approvalCard(
      {
        id: 'r1',
        kind: 'command',
        tool: 'Bash',
        summary: 'npm test',
        detail: `${ZERO_WIDTH_SPACE}${'x'.repeat(3000)}`,
        paths: ['/srv/site/a'],
        cwd: '/tmp',
        escalation: true,
      },
      {
        agent: 'claude',
        sessionId: 'x',
        approvalId: 'x',
        mode: 'ask',
        machine: 'mbp',
        cwd: '/srv',
        offers: EVERY_CHOICE,
      },
    ).card;
  }

  it('are what the contract of a chat profile asks for at the least', () => {
    assert.deepEqual(smallest, smallestCardLimits(M, false));
    assertProfileContract(SMALLEST, { ids: [TOY_OWNER], notIds: [] });
    for (const name of Object.keys(smallest) as (keyof CardLimits)[]) {
      if (smallest[name] === 0) continue;
      assert.throws(
        () => assertProfileContract(below({ [name]: smallest[name] - 1 }), { ids: [TOY_OWNER], notIds: [] }),
        new RegExp(`limits\\.card\\.${name}`),
        `one less than the smallest ${name}`,
      );
    }
  });

  it('leave every card fitting, with every sentence cut: an approval with eight lines, its file and the mention', () => {
    const renderer = createRenderer(SMALLEST);
    const card = fullApproval(renderer);
    assert.equal(card.lines.length, 8);
    assert.equal(card.header, '…');
    assert.ok(card.lines.every((line) => line.endsWith('…')));
    assert.deepEqual(actionIds(card), [ACTIONS.approve, ACTIONS.deny]);
    const mentioned = renderer.withMention(card, TOY_OWNER);
    assert.equal(mentioned.lines.length, 8, 'the mention goes in front of the first line');
    assert.equal(cardProblem(mentioned, SMALLEST.limits), undefined);
  });

  it('leave room for a few characters of code beside the lines: a short failure and a short answer are shown whole', () => {
    const renderer = createRenderer(SMALLEST);
    // Five lines, which share what the text of the failure and the mark of a cut leave of the card.
    const died = renderer.diedCard('exit status 137', 'x', {
      lost: true,
      undelivered: 2,
      unread: 1,
      dropped: 1,
    });
    assert.equal(died.lines.length, 5);
    assert.equal(died.code, 'exit status 137');
    assert.equal(cardProblem(renderer.withMention(died, TOY_OWNER), SMALLEST.limits), undefined);
    // Two lines above an answer, which share what the answer and the mark of a cut leave.
    const answer = 'a short answer of thirty chars';
    const plain = renderer.plainTextCard(answer);
    assert.equal(plain.code, answer);
    assert.equal(cardProblem(renderer.withMention(plain, TOY_OWNER), SMALLEST.limits), undefined);
  });

  it('leave a piece of an answer 34 characters: what the card that shows one as plain text holds whole, beside its lines, the mark of a cut and the line of a mention', () => {
    assert.equal(SMALLEST.answer.chunkLength, 34);
    const renderer = createRenderer(SMALLEST);
    const piece = 'x'.repeat(34);
    const shown = renderer.plainTextCard(piece);
    assert.equal(shown.code, piece);
    assert.equal(cardProblem(renderer.withMention(shown, TOY_OWNER), SMALLEST.limits), undefined);
    // One character more is cut, so a chat profile whose pieces are that long breaks the contract.
    assert.equal(
      renderer.plainTextCard(`${piece}x`).code,
      'x\n… [뒷부분 생략: 전체 35자 가운데 앞 1자만 표시]',
    );
    const longer: ChatProfile = { ...SMALLEST, answer: { ...SMALLEST.answer, chunkLength: 35 } };
    assert.throws(
      () => assertProfileContract(longer, { ids: [TOY_OWNER], notIds: [] }),
      /answer\.chunkLength is 35: of a piece of 35 characters, the card that shows it as plain text holds the first 1\b/,
    );
  });

  it('hold together: every card fits where some sizes of fallback, header, lines and code are the smallest and the others are roomy', () => {
    const together = [
      'fallbackLength',
      'headerLength',
      'lines',
      'lineLength',
      'codeLength',
      'totalLength',
    ] as const;
    // Slack's writers beside Slack's sizes, and the toy's beside its own with a header as roomy as Slack's.
    const [slack, toy] = SUBJECTS as [Subject, Subject];
    const bases: readonly (readonly [Subject, CardLimits])[] = [
      [slack, slackProfile.limits.card],
      [toy, { ...toyProfile.limits.card, headerLength: slackProfile.limits.card.headerLength }],
    ];
    // A name of 60 characters makes the longest header, and long hostile text the longest lines.
    const labels = ['ordinary input', 'one very long word', 'hostile markup, very long', 'lists of 30'];
    for (const [base, roomy] of bases) {
      const least = smallestCardLimits(base.profile.mention.longest, askingOf(base));
      const inputs = strangeInputs(toy).filter(([label]) => labels.includes(label));
      assert.equal(inputs.length, labels.length);
      for (let combination = 1; combination < 2 ** together.length; combination += 1) {
        const small = together.filter((_, index) => ((combination >> index) & 1) === 1);
        const card = { ...roomy, ...Object.fromEntries(small.map((name) => [name, least[name]])) };
        const profile = { ...base.profile, limits: { ...base.profile.limits, card } };
        const subject: Subject = { ...base, profile, roomy: false };
        const renderer = createRenderer(profile);
        const where = `${base.name} with the smallest ${small.join(', ')}`;
        for (const [label, input] of inputs) {
          const built = (name: string): string => `${where}: ${name} with ${label}`;
          for (const [name, rows] of Object.entries(CARDS)) {
            for (const build of rows)
              assertCard(subject, renderer, cardOf(build(renderer, input)), built(name));
          }
          for (const [name, build] of Object.entries(NOTICES)) {
            assertCard(subject, renderer, build(renderer, input), built(`notices.${name}`));
          }
        }
      }
    }
  });

  it('count the whole card as the mention and a space, the header of an approval, eight lines of a character each and the longest mark of an excerpt', () => {
    // The longest text there can be: the counts in the mark of its excerpt are as long as they get.
    const count = String(MAX_STRING_LENGTH).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    const excerptMark = `\n… [발췌 끝: 전체 ${count}자 가운데 앞 ${count}자만 표시]`;
    const cutMark = `\n… [뒷부분 생략: 전체 ${count}자 가운데 앞 ${count}자만 표시]`;
    assert.equal(smallest.totalLength, M + 1 + '승인 필요'.length + 8 + excerptMark.length);
    assert.equal(smallest.codeLength, cutMark.length, 'the longest mark of an answer that is cut');
    assert.equal(smallest.lineLength, M + 2, 'the mention, a space and one character of the first line');
    assert.equal(smallest.actionIdLength, ACTIONS.approveAndAuto.length);
    // The marks are written as the renderer writes them.
    const renderer = createRenderer(slackProfile);
    const shown = renderer.plainTextCard('p'.repeat(13_000)).code ?? '';
    assert.ok(
      shown.endsWith(cutMark.replaceAll(count, '13,000').replace(/앞 13,000자/, '앞 11,959자')),
      shown.slice(-60),
    );
    const excerpt = fullApproval(renderer).code ?? '';
    assert.ok(
      excerpt.endsWith(excerptMark.replaceAll(count, '3,000').replace(/앞 3,000자/, '앞 1,500자')),
      excerpt.slice(-60),
    );
  });

  it('are the smallest: with one line less an approval has too many, with one button less too many, and with a shorter line the mention is cut', () => {
    const lines = createRenderer(below({ lines: smallest.lines - 1 }));
    assert.equal(
      cardProblem(fullApproval(lines), below({ lines: smallest.lines - 1 }).limits),
      'card has 8 lines (limit 7)',
    );
    const buttons = createRenderer(below({ buttons: smallest.buttons - 1 }));
    assert.equal(
      cardProblem(fullApproval(buttons), below({ buttons: smallest.buttons - 1 }).limits),
      'card has 2 buttons (limit 1)',
    );
    const shorter = createRenderer(below({ lineLength: smallest.lineLength - 1 }));
    const mentioned = shorter.withMention(fullApproval(shorter), TOY_OWNER);
    assert.equal(mentioned.lines[0], `${shorter.mentionPrefix(TOY_OWNER)}…`);
    assert.deepEqual(toySafety(cardMessage(mentioned), TOY_OWNER), [
      'card line 1 holds an at sign outside a closed span',
    ]);
  });
});

describe('the smallest sizes of a chat profile that confirms by a second tap', () => {
  const smallest = SMALLEST_TWO_TAPS.limits.card;
  const M = SMALLEST_TWO_TAPS.mention.longest;

  /** The toy at these sizes, with one size smaller still. */
  function below(sizes: Partial<CardLimits>): ChatProfile {
    return {
      ...SMALLEST_TWO_TAPS,
      limits: { ...SMALLEST_TWO_TAPS.limits, card: { ...smallest, ...sizes } },
    };
  }

  /** An approval with every line its card can have and every choice, and a detail that goes into a file. */
  function fullApproval(renderer: Renderer, asking: boolean): Card {
    return renderer.approvalCard(
      {
        id: 'r1',
        kind: 'command',
        tool: 'Bash',
        summary: 'npm test',
        detail: `${ZERO_WIDTH_SPACE}${'x'.repeat(3000)}`,
        paths: ['/srv/site/a'],
        cwd: '/tmp',
        escalation: true,
      },
      {
        agent: 'claude',
        sessionId: 'x',
        approvalId: 'x',
        mode: 'ask',
        machine: 'mbp',
        cwd: '/srv',
        offers: EVERY_CHOICE,
        asking,
      },
    ).card;
  }

  it('are those of a chat profile whose cards never ask, with one line more and one character more for it, and a third button', () => {
    const never = smallestCardLimits(M, false);
    assert.deepEqual(smallest, smallestCardLimits(M, 'second_tap'));
    assert.deepEqual(smallest, {
      ...never,
      lines: never.lines + 1,
      totalLength: never.totalLength + 1,
      buttons: 3,
    });
  });

  it('are what the contract of a chat profile asks of one that confirms by a second tap at the least', () => {
    assertProfileContract(SMALLEST_TWO_TAPS, { ids: [TOY_OWNER], notIds: [] });
    for (const name of Object.keys(smallest) as (keyof CardLimits)[]) {
      if (smallest[name] === 0) continue;
      assert.throws(
        () => assertProfileContract(below({ [name]: smallest[name] - 1 }), { ids: [TOY_OWNER], notIds: [] }),
        new RegExp(`limits\\.card\\.${name}`),
        `one less than the smallest ${name}`,
      );
    }
    // The sizes of a card that never asks are too small for one that asks by a second tap.
    const tooSmall: ChatProfile = { ...SMALLEST, confirmation: 'second_tap' };
    assert.throws(
      () => assertProfileContract(tooSmall, { ids: [TOY_OWNER], notIds: [] }),
      /limits\.card\.lines is 8: below 9/,
    );
  });

  it('leave an approval and the approval that asks fitting, with every sentence cut: eight lines and nine, the file and the mention', () => {
    const renderer = createRenderer(SMALLEST_TWO_TAPS);
    const card = fullApproval(renderer, false);
    assert.equal(card.lines.length, 8);
    assert.deepEqual(actionIds(card), [ACTIONS.approve, ACTIONS.deny, QUESTION_ACTIONS.askApproveAndAuto]);
    const asking = fullApproval(renderer, true);
    assert.equal(asking.lines.length, 9);
    assert.deepEqual(asking.lines.slice(0, -1), card.lines);
    assert.deepEqual(actionIds(asking), [QUESTION_ACTIONS.cancelApproveAndAuto, ACTIONS.approveAndAuto]);
    for (const each of [card, asking]) {
      assert.equal(each.header, '…');
      assert.ok(each.lines.every((line) => line.endsWith('…')));
      const mentioned = renderer.withMention(each, TOY_OWNER);
      assert.equal(mentioned.lines.length, 9);
      assert.equal(cardProblem(mentioned, SMALLEST_TWO_TAPS.limits), undefined);
    }
    assert.equal(
      renderer.withMention(asking, TOY_OWNER).lines[0],
      `${renderer.mentionPrefix(TOY_OWNER)} …`,
      'the card that asks has no line to spare: the mention goes in front of its first line',
    );
  });

  it('count the whole card as the mention and a space, the header of an approval, nine lines of a character each and the longest mark of an excerpt', () => {
    const count = String(MAX_STRING_LENGTH).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    const excerptMark = `\n… [발췌 끝: 전체 ${count}자 가운데 앞 ${count}자만 표시]`;
    assert.equal(smallest.totalLength, M + 1 + '승인 필요'.length + 9 + excerptMark.length);
    assert.equal(smallest.actionIdLength, ACTIONS.approveAndAuto.length);
    for (const actionId of Object.values(QUESTION_ACTIONS)) {
      assert.ok(actionId.length <= smallest.actionIdLength, actionId);
    }
  });

  it('are the smallest: with one line less the approval that asks has too many, and with one button less the approval has too many', () => {
    const lines = createRenderer(below({ lines: smallest.lines - 1 }));
    assert.equal(
      cardProblem(fullApproval(lines, true), below({ lines: smallest.lines - 1 }).limits),
      'card has 9 lines (limit 8)',
    );
    assert.equal(
      cardProblem(fullApproval(lines, false), below({ lines: smallest.lines - 1 }).limits),
      undefined,
    );
    const buttons = createRenderer(below({ buttons: smallest.buttons - 1 }));
    assert.equal(
      cardProblem(fullApproval(buttons, false), below({ buttons: smallest.buttons - 1 }).limits),
      'card has 3 buttons (limit 2)',
    );
    assert.equal(
      cardProblem(fullApproval(buttons, true), below({ buttons: smallest.buttons - 1 }).limits),
      undefined,
      'the card that asks has two',
    );
  });
});

// ----------------------------------------------------------------------------- the names of render.ts

describe('render.ts', () => {
  it("exports what the renderer of Slack's chat profile builds, under the names it had", () => {
    const renderer = createRenderer(slackProfile);
    const names = slackNames as unknown as Renderer;
    for (const [label, input] of [...shortInputs(), ...strangeInputs(SUBJECTS[0] as Subject).slice(0, 40)]) {
      for (const [name, rows] of Object.entries(CARDS)) {
        for (const build of rows)
          assert.deepEqual(build(names, input), build(renderer, input), `${name} with ${label}`);
      }
      for (const [name, build] of Object.entries(NOTICES)) {
        assert.deepEqual(build(names, input), build(renderer, input), `notices.${name} with ${label}`);
      }
      for (const [name, rows] of Object.entries(MARKDOWN)) {
        for (const build of rows)
          assert.equal(build(names, input), build(renderer, input), `${name} with ${label}`);
      }
      assert.equal(slackNames.inertLine(input.text), renderer.inertLine(input.text), label);
    }
    const card = renderer.notices.noAnswer();
    assert.deepEqual(slackNames.withMention(card, SLACK_OWNER), renderer.withMention(card, SLACK_OWNER));
    assert.equal(slackNames.mentionPrefix(SLACK_OWNER), renderer.mentionPrefix(SLACK_OWNER));
    assert.equal(slackNames.PROJECTS_OFFERED, renderer.projectsOffered);
    assert.equal(slackNames.PROJECTS_OFFERED, 24);
    assert.equal(renderer.profile, slackProfile);
  });
});
