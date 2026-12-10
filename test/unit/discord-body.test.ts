import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

import type { ActionRow, Body, ButtonComponent, Sender } from '../../src/adapters/discord-body.ts';
import {
  bodyProblem,
  createBody,
  editBody,
  postRequest,
  reactionCharacter,
  reactRequest,
  updateRequest,
  uploadRequest,
} from '../../src/adapters/discord-body.ts';
import { findMessage, isDiscordId, nameMessage } from '../../src/adapters/discord-place.ts';
import type { MessageBody } from '../../src/adapters/discord-rest-shape.ts';
import { requests } from '../../src/adapters/discord-rest-shape.ts';
import type { Known } from '../../src/adapters/discord-text.ts';
import { packCustomId, readDispatch, unpackCustomId } from '../../src/adapters/discord-text.ts';
import { safeAnswer } from '../../src/core/answer.ts';
import { RECEIPT_EMOJI } from '../../src/core/bridge.ts';
import { cardProblem, fileProblem, outgoingProblem } from '../../src/core/cards.ts';
import { discordProfile } from '../../src/core/profile-discord.ts';
import type {
  ApprovalMessage,
  ApprovalOutcome,
  ChoiceOutcome,
  EndedReason,
  ProjectChoice,
  Renderer,
  StoppedReason,
} from '../../src/core/renderer.ts';
import { ACTIONS, cardMessage, createRenderer } from '../../src/core/renderer.ts';
import type {
  AgentKind,
  ApprovalChoice,
  Button,
  Card,
  ErrorClass,
  MessageRef,
  Mode,
  Outgoing,
  TurnOutcome,
} from '../../src/core/types.ts';
import { PAIRING_REACTION } from '../../src/init.ts';
import type { PostTarget } from '../../src/ports.ts';
import type { FakeMessage, Json } from '../fakes/fake-discord.ts';
import {
  BUTTON_STYLE,
  COMPONENT_TYPE,
  DiscordRefusal,
  DiscordWorld,
  FIRST_MADE_ID,
  IDS,
  interactiveComponents,
  LIMITS,
  MESSAGE_FLAG,
} from '../fakes/fake-discord.ts';

// Nothing here was recorded from Discord. Every id is synthetic: the ids of the stand-in's server
// (test/fakes/fake-discord-protocol.ts) and numbers far above the ones its model makes. What
// Discord takes and whom a message notifies is asked of that model (`DiscordWorld`), which keeps
// its own copy of Discord's sizes; how Discord draws a message is asked of the reading below,
// which is recalled and not measured.

// ----------------------------------------------------------------------------- who and where

/** The machine channel. */
const MACHINE = IDS.channel;
const OWNER = IDS.owner;
const STRANGER = IDS.stranger;
const ROLE = IDS.role;

/** What the adapter knows when it sends. */
const SENDER: Sender = { channelId: MACHINE, ownerUserId: OWNER };

/** A synthetic id that the model never makes: it counts up from far below these. */
const far = (n: number): string => String(FIRST_MADE_ID + 900_000n + BigInt(n));

const MESSAGE = far(1);
const THREAD = far(2);
const REPLY = far(3);

/** The mention of the owner as the bridge writes it. */
const MENTION = `<@${OWNER}>`;

const FENCE = '`'.repeat(3);

/** The moment the clock of every model here stands at. */
const NOW = 1_800_000_000_000;

/** `allowed_mentions` of a message that may notify nobody, and of one that may notify the owner. */
const NOBODY = { parse: [] };
const ONLY_THE_OWNER = { parse: [], users: [OWNER] };

/** The flags of a message that shows no preview of a link, and of one that is silent as well. */
const NO_PREVIEWS = MESSAGE_FLAG.SUPPRESS_EMBEDS;
const SILENT = MESSAGE_FLAG.SUPPRESS_EMBEDS | MESSAGE_FLAG.SUPPRESS_NOTIFICATIONS;

/** What every operation says of a place that is none. */
const NO_PLACE = 'the place is outside the machine channel and its threads';

function markdown(text: string): Outgoing {
  return { kind: 'markdown', text };
}

/** What a function of the module answers with: a request, or a refusal and its reason. */
type Answer<Request> = ({ ok: true } & Request) | { ok: false; reason: string };

/** The request of an answer that was not refused. */
function taken<Request>(answer: Answer<Request>, where = ''): { ok: true } & Request {
  assert.ok(answer.ok, `${where} was refused: ${answer.ok ? '' : answer.reason}`);
  return answer;
}

/** The reason of an answer that was refused, which holds a reason and nothing else: no body. */
function refused(answer: Answer<unknown>, where = ''): string {
  assert.equal(answer.ok, false, `${where} was not refused`);
  assert.deepEqual(Object.keys(answer).sort(), ['ok', 'reason'], where);
  return answer.ok ? '' : answer.reason;
}

/** The body of a new message for the owner of this file's bridge. */
function created(message: Outgoing, where = ''): Body {
  return taken(createBody(message, OWNER), where).body;
}

/** The body of an edit for the owner of this file's bridge. */
function edited(message: Outgoing, where = ''): Body {
  return taken(editBody(message, OWNER), where).body;
}

/** A card of an approval, as the renderer builds one: every part a card can have. */
function approval(): Card {
  return {
    fallback: '승인 필요: npm test',
    header: '승인 필요',
    lines: [MENTION, '**요청** `npm test`', '작업 폴더 `~/work/site`'],
    code: 'npm test\n  --watch',
    buttons: [
      { actionId: ACTIONS.approve, value: 'appr_0000000001', label: '승인', style: 'primary' },
      { actionId: ACTIONS.deny, value: 'appr_0000000001', label: '거부', style: 'danger' },
      { actionId: ACTIONS.stop, value: 'sess_0000000001', label: '중지' },
    ],
  };
}

/** A card with `count` buttons, each with an action id of its own. */
function cardWithButtons(count: number): Card {
  const buttons: Button[] = Array.from({ length: count }, (_, index) => ({
    actionId: `${ACTIONS.chooseProject}.${index}`,
    value: 'choice_0000000001',
    label: `프로젝트 ${index + 1}`,
  }));
  return { fallback: '프로젝트 선택', lines: ['어느 프로젝트에서 실행할까요?'], buttons };
}

/** The buttons of a body, row after row. */
function buttonsOf(body: Body): ButtonComponent[] {
  return (body.components ?? []).flatMap((row) => row.components);
}

/** An object whose every field throws when it is read. */
const hostile = (): never =>
  new Proxy(
    {},
    {
      get() {
        throw new Error('unreadable');
      },
    },
  ) as never;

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

// ----------------------------------------------------------------------------- the stand-in's model

function freshWorld(): DiscordWorld {
  return new DiscordWorld({ now: () => NOW });
}

/**
 * A model whose Discord reads a backslash in front of a backtick when it looks for mentions, as
 * its clients are recalled to read one when they draw a message: the backtick opens no code. The
 * stand-in does not read it unless it is told to, which is the harder reading for a bridge that
 * writes a backslash in front of every sign of a header.
 */
function asDrawn(): DiscordWorld {
  return Object.assign(freshWorld(), { backslashKeepsBacktick: true });
}

/** The message Discord makes of a body the bot posts into a channel, by the stand-in's model. */
function posted(world: DiscordWorld, channelId: string, body: Body): FakeMessage {
  return world.createMessage(channelId, world.bot, body as Json);
}

/** Whom a message notifies by the stand-in's model: the users, the roles, and whether everyone. */
function notified(message: FakeMessage): { users: string[]; roles: string[]; everyone: boolean } {
  return { users: message.mentions, roles: message.mentionRoles, everyone: message.mentionEveryone };
}

const NOTIFIES_NOBODY = { users: [], roles: [], everyone: false };
const NOTIFIES_THE_OWNER = { users: [OWNER], roles: [], everyone: false };

/**
 * Fails unless a body is inside Discord's own sizes, counted here from the stand-in's copy of
 * them and by nothing of the module under test.
 */
function assertWithinDiscord(body: Body, where: string): void {
  assert.ok((body.content ?? '').length <= LIMITS.content, `${where}: content of ${body.content?.length}`);
  const rows = body.components ?? [];
  assert.ok(rows.length <= LIMITS.rows, `${where}: ${rows.length} rows`);
  const ids = new Set<string>();
  for (const row of rows) {
    assert.equal(row.type, COMPONENT_TYPE.ACTION_ROW, where);
    assert.ok(row.components.length >= 1 && row.components.length <= LIMITS.buttonsPerRow, where);
    for (const button of row.components) {
      assert.equal(button.type, COMPONENT_TYPE.BUTTON, where);
      assert.ok(button.custom_id.length >= 1 && button.custom_id.length <= LIMITS.customId, where);
      assert.ok(button.label.length >= 1 && button.label.length <= LIMITS.buttonLabel, where);
      assert.ok(!ids.has(button.custom_id), `${where}: two buttons share a custom_id`);
      ids.add(button.custom_id);
    }
  }
}

// ----------------------------------------------------------------------------- how Discord reads a message

/**
 * What Discord draws of a message, as it is recalled to read one: as one text, from left to
 * right, and at each place the first rule that fits takes what it matches, however many lines
 * that is. Nothing of this was measured, and no page of the documentation says it: the rules are
 * those of the Markdown reader Discord's clients were built on, as remembered. The module under
 * test keeps the code of a card inside its fence against exactly this reading, so the tests ask
 * this reading and not the module whether the code is still code.
 */
type Drawn =
  | { kind: 'text'; text: string }
  /** A block of code between two fences: what stands in it is shown as typed. */
  | { kind: 'block'; text: string }
  /** Inline code. */
  | { kind: 'code'; text: string }
  | { kind: 'autolink'; text: string }
  | { kind: 'bold' | 'italic' | 'underline' | 'strike' | 'spoiler' | 'link'; inner: Drawn[] };

const ESCAPE = /\\([^0-9A-Za-z\s])/y;
const BLOCK = /```(?:([a-z0-9_+\-.#]+?)\n)?\n*([^\n][\s\S]*?)\n*```/iy;
const INLINE_CODE = /(`+)([\s\S]*?[^`])\1(?!`)/y;
const BOLD = /\*\*((?:\\[\s\S]|[^\\])+?)\*\*(?!\*)/y;
const UNDERLINE = /__((?:\\[\s\S]|[^\\])+?)__(?!_)/y;
const ITALIC =
  /\b_((?:__|\\[\s\S]|[^\\_])+?)_\b|\*(?=\S)((?:\*\*|\\[\s\S]|\s+(?:\\[\s\S]|[^\s*\\]|\*\*)|[^\s*\\])+?)\*(?!\*)/y;
const STRIKE = /~~([\s\S]+?)~~(?!_)/y;
const SPOILER = /\|\|([\s\S]+?)\|\|/y;
const LINK =
  /\[((?:\[[^\]]*\]|[^[\]]|\](?=[^[]*\]))*)\]\(\s*<?((?:\([^)]*\)|[^\s\\]|\\.)*?)>?(?:\s+['"]([\s\S]*?)['"])?\s*\)/y;
const AUTOLINK = /<([^: >]+:\/[^ >]+)>/y;

/** What a rule takes at one place: so many characters, drawn as this or read as that text. */
type Step = { length: number; drawn: Drawn } | { length: number; text: string };

/** What the rule that fits at `at` takes, or undefined when the character there is text. */
function stepAt(source: string, at: number): Step | undefined {
  const match = (rule: RegExp): RegExpExecArray | null => {
    rule.lastIndex = at;
    return rule.exec(source);
  };
  const wrapped = (kind: 'strike' | 'spoiler' | 'link', found: RegExpExecArray | null): Step | undefined =>
    found === null ? undefined : { length: found[0].length, drawn: { kind, inner: read(found[1] ?? '') } };
  const char = source.charAt(at);
  if (char === '\\') {
    const found = match(ESCAPE);
    return found === null ? undefined : { length: found[0].length, text: found[1] ?? '' };
  }
  if (char === '`') {
    const block = match(BLOCK);
    if (block !== null) return { length: block[0].length, drawn: { kind: 'block', text: block[2] ?? '' } };
    const code = match(INLINE_CODE);
    return code === null
      ? undefined
      : { length: code[0].length, drawn: { kind: 'code', text: code[2] ?? '' } };
  }
  if (char === '*' || char === '_') {
    // Of the three that can fit here the longest wins, and of two of one length italics, then bold.
    const fits = (
      [
        ['italic', match(ITALIC)],
        ['bold', match(BOLD)],
        ['underline', match(UNDERLINE)],
      ] as const
    ).flatMap(([kind, found]) => (found === null ? [] : [{ kind, found }]));
    const best = fits.reduce<(typeof fits)[number] | undefined>(
      (longest, fit) =>
        longest === undefined || fit.found[0].length > longest.found[0].length ? fit : longest,
      undefined,
    );
    if (best === undefined) return undefined;
    const inner = read(best.found[1] ?? best.found[2] ?? '');
    return { length: best.found[0].length, drawn: { kind: best.kind, inner } };
  }
  if (char === '~') return wrapped('strike', match(STRIKE));
  if (char === '|') return wrapped('spoiler', match(SPOILER));
  if (char === '[') return wrapped('link', match(LINK));
  if (char === '<') {
    const found = match(AUTOLINK);
    return found === null
      ? undefined
      : { length: found[0].length, drawn: { kind: 'autolink', text: found[1] ?? '' } };
  }
  return undefined;
}

/** What Discord draws of `source`, by the recalled reading. */
function read(source: string): Drawn[] {
  const drawn: Drawn[] = [];
  let text = '';
  const flush = (): void => {
    if (text !== '') drawn.push({ kind: 'text', text });
    text = '';
  };
  let at = 0;
  while (at < source.length) {
    const step = stepAt(source, at);
    if (step === undefined) {
      text += source.charAt(at);
      at += 1;
    } else if ('text' in step) {
      text += step.text;
      at += step.length;
    } else {
      flush();
      drawn.push(step.drawn);
      at += step.length;
    }
  }
  flush();
  return drawn;
}

/** Every block of code a reading holds, also inside bold, a spoiler or the label of a link. */
function blocksIn(drawn: readonly Drawn[]): string[] {
  return drawn.flatMap((part) =>
    part.kind === 'block' ? [part.text] : 'inner' in part ? blocksIn(part.inner) : [],
  );
}

/** Code as a block of Discord shows it: without the line breaks at its two ends. */
function shownAsBlock(code: string): string {
  return code.replace(/^\n+/, '').replace(/\n+$/, '');
}

/**
 * Whether the reading draws `code` as the one block of code of a message, at its end and inside
 * nothing else.
 */
function drawsAsCode(content: string, code: string): boolean {
  const drawn = read(content);
  const last = drawn.at(-1);
  return (
    last !== undefined &&
    last.kind === 'block' &&
    last.text === shownAsBlock(code) &&
    blocksIn(drawn).length === 1
  );
}

/** A card as it would be laid out without any judging: the lines, then the code between two fences. */
function laidOutUnjudged(lines: readonly string[], code: string): string {
  return [...lines, `${FENCE}\n${code}\n${FENCE}`].join('\n');
}

describe('the reading of a message that these tests ask', () => {
  it('reads a sign behind a backslash as that sign, inline code and bold on one line, and a fence as a block', () => {
    assert.deepEqual(read('a \\*\\*b\\*\\* **c** `d*` e\n```\nf **g**\n```'), [
      { kind: 'text', text: 'a **b** ' },
      { kind: 'bold', inner: [{ kind: 'text', text: 'c' }] },
      { kind: 'text', text: ' ' },
      { kind: 'code', text: 'd*' },
      { kind: 'text', text: ' e\n' },
      { kind: 'block', text: 'f **g**' },
    ]);
  });

  it('takes the first line of code for code, not for the name of a language, when the fence stands on a line of its own', () => {
    assert.deepEqual(read('```\nsh\nls -la\n```'), [{ kind: 'block', text: 'sh\nls -la' }]);
    // The fence of an agent names its language on the line of the fence.
    assert.deepEqual(read('```sh\nls -la\n```'), [{ kind: 'block', text: 'ls -la' }]);
  });

  it('looks for the partner of a sign on the lines below, inside a fence too, so that what stands between the two is no code', () => {
    const laid = laidOutUnjudged(['**주의'], 'rm -rf ** /');
    assert.deepEqual(blocksIn(read(laid)), []);
    assert.equal(drawsAsCode(laid, 'rm -rf ** /'), false);
    // The same code under a line that closes what it opens is one block.
    assert.equal(drawsAsCode(laidOutUnjudged(['**주의**'], 'rm -rf ** /'), 'rm -rf ** /'), true);
  });
});

// ----------------------------------------------------------------------------- where a request goes

describe('where a request goes', () => {
  it('a post that names no thread goes to the machine channel', () => {
    const request = taken(postRequest(SENDER, { channel: MACHINE }, markdown('시작합니다')));
    assert.equal(request.channelId, MACHINE);
    assert.equal(Object.hasOwn(request, 'threadId'), false);
    assert.deepEqual(request.body, created(markdown('시작합니다')));
  });

  it('a post into a thread goes to the channel that has the id of the thread, and says which thread', () => {
    const request = taken(postRequest(SENDER, { channel: MACHINE, threadTs: THREAD }, markdown('답변')));
    assert.deepEqual(
      { channelId: request.channelId, threadId: request.threadId },
      { channelId: THREAD, threadId: THREAD },
    );
    // The posted message is named below that thread, where an edit of it is found again.
    const named = nameMessage(MACHINE, { messageId: REPLY, threadId: request.threadId });
    assert.ok(named !== undefined);
    const update = taken(updateRequest(SENDER, named.ref, markdown('고친 답변')));
    assert.deepEqual(
      { channelId: update.channelId, messageId: update.messageId },
      { channelId: THREAD, messageId: REPLY },
    );
  });

  it('an edit and a reaction go to the message at the top of the machine channel', () => {
    const ref: MessageRef = { channel: MACHINE, ts: MESSAGE };
    const update = taken(updateRequest(SENDER, ref, markdown('고친 글')));
    assert.deepEqual(
      { channelId: update.channelId, messageId: update.messageId, body: update.body },
      { channelId: MACHINE, messageId: MESSAGE, body: edited(markdown('고친 글')) },
    );
    assert.deepEqual(reactRequest(SENDER, ref, RECEIPT_EMOJI), {
      ok: true,
      channelId: MACHINE,
      messageId: MESSAGE,
      emoji: reactionCharacter(RECEIPT_EMOJI),
    });
  });

  it('an edit and a reaction go to the message in a thread, whose channel is the thread', () => {
    const ref: MessageRef = { channel: MACHINE, ts: `${THREAD}:${REPLY}` };
    const update = taken(updateRequest(SENDER, ref, markdown('고친 글')));
    assert.deepEqual(
      { channelId: update.channelId, messageId: update.messageId },
      { channelId: THREAD, messageId: REPLY },
    );
    const reaction = taken(reactRequest(SENDER, ref, RECEIPT_EMOJI));
    assert.deepEqual(
      { channelId: reaction.channelId, messageId: reaction.messageId },
      { channelId: THREAD, messageId: REPLY },
    );
  });

  it('a file goes where a post goes: to the machine channel, or to the thread', () => {
    const file = { name: 'answer.md', content: '답변 전체' };
    const top = taken(uploadRequest(SENDER, { channel: MACHINE }, file));
    assert.equal(top.channelId, MACHINE);
    assert.equal(Object.hasOwn(top, 'threadId'), false);
    const inThread = taken(uploadRequest(SENDER, { channel: MACHINE, threadTs: THREAD }, file));
    assert.deepEqual(
      { channelId: inThread.channelId, threadId: inThread.threadId },
      { channelId: THREAD, threadId: THREAD },
    );
  });

  /** What may not stand as the place of a post or a file. */
  const NO_TARGET: [what: string, to: unknown][] = [
    ['another channel of the server', { channel: IDS.otherChannel }],
    ['a thread below another channel', { channel: IDS.otherChannel, threadTs: THREAD }],
    ['the thread itself as the channel', { channel: THREAD }],
    ['the direct-message channel', { channel: IDS.dm }],
    ['the owner, who is a user', { channel: OWNER }],
    ['the server', { channel: IDS.guild }],
    ['a thread that has the id of the machine channel', { channel: MACHINE, threadTs: MACHINE }],
    ['the name of a message in a thread as the thread', { channel: MACHINE, threadTs: `${THREAD}:${REPLY}` }],
    ['a thread that is no id', { channel: MACHINE, threadTs: 'thread' }],
    ['an empty thread', { channel: MACHINE, threadTs: '' }],
    ['a timestamp of Slack as the thread', { channel: MACHINE, threadTs: '1700001000.000100' }],
    ['a conversation of Slack', { channel: 'D0000000001' }],
    ['the machine channel behind a space', { channel: ` ${MACHINE}` }],
    ['a mention of the machine channel', { channel: `<#${MACHINE}>` }],
    ['a list that holds the machine channel', { channel: [MACHINE] }],
    ['no channel', {}],
    ['nothing', undefined],
    ['null', null],
    ['a text', MACHINE],
    ['what cannot be read', hostile()],
  ];

  /** What may not stand as the place of an edit or a reaction. */
  const NO_MESSAGE: [what: string, ref: unknown][] = [
    ['a message of another channel', { channel: IDS.otherChannel, ts: MESSAGE }],
    ['a message named below its thread as the channel', { channel: THREAD, ts: REPLY }],
    ['a message that is no id', { channel: MACHINE, ts: 'message' }],
    ['a timestamp of Slack', { channel: MACHINE, ts: '1700001000.000100' }],
    ['an empty name', { channel: MACHINE, ts: '' }],
    ['no name', { channel: MACHINE }],
    ['a name with two colons', { channel: MACHINE, ts: `${THREAD}:${REPLY}:${MESSAGE}` }],
    ['a thread that has the id of the machine channel', { channel: MACHINE, ts: `${MACHINE}:${REPLY}` }],
    ['a thread without a message', { channel: MACHINE, ts: `${THREAD}:` }],
    ['a post target', { channel: MACHINE, threadTs: THREAD }],
    ['nothing', undefined],
    ['null', null],
    ['what cannot be read', hostile()],
  ];

  it('a post and a file are refused when their place is not the machine channel or a thread below it', () => {
    const file = { name: 'answer.md', content: '답변 전체' };
    const seen: [string, string, string][] = [];
    for (const [what, to] of NO_TARGET) {
      const target = to as PostTarget;
      seen.push([what, 'post', refused(postRequest(SENDER, target, markdown('답변')), what)]);
      seen.push([what, 'file', refused(uploadRequest(SENDER, target, file), what)]);
    }
    assert.deepEqual(
      seen,
      NO_TARGET.flatMap(([what]) => [
        [what, 'post', NO_PLACE],
        [what, 'file', NO_PLACE],
      ]),
    );
  });

  it('an edit and a reaction are refused when their place is no message of the machine channel or of a thread below it', () => {
    const seen: [string, string, string][] = [];
    for (const [what, value] of NO_MESSAGE) {
      const ref = value as MessageRef;
      seen.push([what, 'edit', refused(updateRequest(SENDER, ref, markdown('답변')), what)]);
      seen.push([what, 'reaction', refused(reactRequest(SENDER, ref, RECEIPT_EMOJI), what)]);
    }
    assert.deepEqual(
      seen,
      NO_MESSAGE.flatMap(([what]) => [
        [what, 'edit', NO_PLACE],
        [what, 'reaction', NO_PLACE],
      ]),
    );
  });

  it('nothing goes anywhere while the machine channel the adapter was told is no id of Discord', () => {
    const file = { name: 'answer.md', content: '답변 전체' };
    for (const channelId of ['', 'D0000000001', '0'.repeat(18), undefined, null, 7, [MACHINE]]) {
      const sender = { channelId, ownerUserId: OWNER } as Sender;
      const to = { channel: channelId as string };
      const ref = { channel: channelId as string, ts: MESSAGE };
      assert.equal(refused(postRequest(sender, to, markdown('답변'))), NO_PLACE);
      assert.equal(refused(uploadRequest(sender, to, file)), NO_PLACE);
      assert.equal(refused(updateRequest(sender, ref, markdown('답변'))), NO_PLACE);
      assert.equal(refused(reactRequest(sender, ref, RECEIPT_EMOJI)), NO_PLACE);
    }
  });

  it('a place that was found by the place module is the place a request names', () => {
    const refs: MessageRef[] = [
      { channel: MACHINE, ts: MESSAGE },
      { channel: MACHINE, ts: `${THREAD}:${REPLY}` },
    ];
    for (const ref of refs) {
      const found = findMessage(MACHINE, ref);
      assert.ok(found !== undefined);
      const update = taken(updateRequest(SENDER, ref, markdown('x')));
      assert.deepEqual(
        { channelId: update.channelId, messageId: update.messageId },
        { channelId: found.channelId, messageId: found.messageId },
      );
    }
  });

  it('a request names the channel of a thread by its id alone: where the channel with that id hangs is for the adapter to know', () => {
    // Nothing here knows where a channel hangs. A place that calls another channel of the server
    // a thread below the machine channel is built like any other, so the adapter holds every
    // request for another channel than the machine channel against what it has learned of that
    // channel before it sends anything.
    const file = { name: 'answer.md', content: '답변 전체' };
    const to: PostTarget = { channel: MACHINE, threadTs: IDS.otherChannel };
    const post = taken(postRequest(SENDER, to, markdown('답변')));
    const upload = taken(uploadRequest(SENDER, to, file));
    for (const request of [post, upload]) {
      assert.deepEqual(
        { channelId: request.channelId, threadId: request.threadId },
        { channelId: IDS.otherChannel, threadId: IDS.otherChannel },
      );
    }
    // A post that names no thread says so: it goes to the machine channel, which needs no asking.
    assert.equal(
      Object.hasOwn(taken(postRequest(SENDER, { channel: MACHINE }, markdown('답변'))), 'threadId'),
      false,
    );
    // A message in a thread is found in the channel its name begins with, whatever that channel is.
    const ref: MessageRef = { channel: MACHINE, ts: `${IDS.otherChannel}:${REPLY}` };
    assert.equal(taken(updateRequest(SENDER, ref, markdown('고친 글'))).channelId, IDS.otherChannel);
    assert.equal(taken(reactRequest(SENDER, ref, RECEIPT_EMOJI)).channelId, IDS.otherChannel);
  });

  it('the place is named first when more than the place is wrong', () => {
    const elsewhere = { channel: IDS.otherChannel };
    const nowhere = { channel: IDS.otherChannel, ts: MESSAGE };
    const unfit = markdown(' ');
    const noFile = { name: '', content: '' };
    assert.ok(outgoingProblem(unfit, discordProfile.limits) !== undefined);
    assert.ok(fileProblem(noFile, discordProfile.limits) !== undefined);
    assert.equal(reactionCharacter('thumbsup'), undefined);
    assert.deepEqual(
      [
        refused(postRequest(SENDER, elsewhere, unfit)),
        refused(updateRequest(SENDER, nowhere, unfit)),
        refused(reactRequest(SENDER, nowhere, 'thumbsup')),
        refused(uploadRequest(SENDER, elsewhere, noFile)),
      ],
      [NO_PLACE, NO_PLACE, NO_PLACE, NO_PLACE],
    );
  });
});

// ----------------------------------------------------------------------------- what is refused before any request

describe('a message the chat profile of Discord has no room for', () => {
  const sizes = discordProfile.limits.card;

  /** Messages `outgoingProblem` objects to under the limits of Discord's chat profile. */
  const UNFIT: [what: string, message: unknown][] = [
    ['blank Markdown', markdown(' \n\t')],
    [
      'Markdown that is one character too long',
      markdown('x'.repeat(discordProfile.limits.markdownLength + 1)),
    ],
    ['Markdown that is no text', { kind: 'markdown', text: 7 }],
    ['a message of an unknown kind', { kind: 'blocks', text: 'x' }],
    ['no message', undefined],
    ['null', null],
    ['a card without a fallback', cardMessage({ fallback: ' ', lines: ['줄'] })],
    [
      'a fallback that is one character too long',
      cardMessage({ fallback: 'f'.repeat(sizes.fallbackLength + 1), lines: ['줄'] }),
    ],
    [
      'a header that is one character too long',
      cardMessage({ fallback: 'f', header: 'h'.repeat(sizes.headerLength + 1), lines: ['줄'] }),
    ],
    [
      'one line too many',
      cardMessage({ fallback: 'f', lines: Array.from({ length: sizes.lines + 1 }, () => '줄') }),
    ],
    [
      'a line that is one character too long',
      cardMessage({ fallback: 'f', lines: ['x'.repeat(sizes.lineLength + 1)] }),
    ],
    [
      'code that is one character too long',
      cardMessage({ fallback: 'f', lines: ['줄'], code: 'x'.repeat(sizes.codeLength + 1) }),
    ],
    [
      'header, lines and code that are one character too long together',
      cardMessage({
        fallback: 'f',
        header: 'h'.repeat(sizes.headerLength),
        lines: ['x'.repeat(sizes.lineLength)],
        code: 'c'.repeat(sizes.totalLength - sizes.headerLength - sizes.lineLength + 1),
      }),
    ],
    ['a card whose lines are missing', { kind: 'card', card: { fallback: 'f' } }],
    ['a card that is missing', { kind: 'card' }],
    [
      'two buttons with one action id',
      cardMessage({
        fallback: 'f',
        lines: ['줄'],
        buttons: [
          { actionId: 'a', value: '1', label: '하나' },
          { actionId: 'a', value: '2', label: '둘' },
        ],
      }),
    ],
    [
      'a button without a label',
      cardMessage({ fallback: 'f', lines: ['줄'], buttons: [{ actionId: 'a', value: '1', label: ' ' }] }),
    ],
    [
      'a button of an unknown style',
      cardMessage({
        fallback: 'f',
        lines: ['줄'],
        buttons: [{ actionId: 'a', value: '1', label: '하나', style: 'success' as 'primary' }],
      }),
    ],
    ['what cannot be read', hostile()],
  ];

  it('is refused, as a new message and as an edit, for the reason outgoingProblem gives', () => {
    const seen: [string, string, string][] = [];
    const expected: typeof seen = [];
    for (const [what, value] of UNFIT) {
      const message = value as Outgoing;
      const problem = outgoingProblem(message, discordProfile.limits);
      assert.ok(problem !== undefined, `${what} was meant to be refused`);
      seen.push([what, 'post', refused(postRequest(SENDER, { channel: MACHINE }, message), what)]);
      seen.push([
        what,
        'edit',
        refused(updateRequest(SENDER, { channel: MACHINE, ts: MESSAGE }, message), what),
      ]);
      seen.push([what, 'new body', refused(createBody(message, OWNER), what)]);
      seen.push([what, 'body of an edit', refused(editBody(message, OWNER), what)]);
      for (const call of ['post', 'edit', 'new body', 'body of an edit'])
        expected.push([what, call, problem]);
    }
    assert.deepEqual(seen, expected);
  });

  it('is judged by the limits of Discord, not by those of Slack: a message Slack has room for is refused', () => {
    const long = markdown('x'.repeat(discordProfile.limits.markdownLength + 1));
    assert.equal(outgoingProblem(long), undefined, 'Slack has room for it');
    assert.equal(
      refused(createBody(long, OWNER)),
      `markdown text has ${discordProfile.limits.markdownLength + 1} characters (limit ${discordProfile.limits.markdownLength})`,
    );
  });

  it('is sent when it is exactly as long as it may be', () => {
    const longest = 'x'.repeat(discordProfile.limits.markdownLength);
    assert.equal(created(markdown(longest)).content, longest);
    assert.equal(edited(markdown(longest)).content, longest);
  });
});

// ----------------------------------------------------------------------------- a Markdown message

describe('a Markdown message', () => {
  it('is sent as content, as it is, with nothing else beside what every body carries', () => {
    const text = '# 결과\n\n- 하나\n- 둘\n\n```sh\nnpm test\n```\n끝  ';
    assert.deepEqual(created(markdown(text)), {
      content: text,
      allowed_mentions: NOBODY,
      flags: NO_PREVIEWS,
    });
  });

  it('goes out with a replacement character where it holds half of a surrogate pair, and is not changed otherwise', () => {
    const half = String.fromCharCode(0xd83d);
    const body = created(markdown(`a${half}b 🙂 ${half}`));
    assert.equal(body.content, 'a\ufffdb 🙂 \ufffd');
    assert.equal(body.content?.isWellFormed(), true);
  });

  it('is taken by the stand-in as the bot posts it, and notifies nobody whatever it names', () => {
    const world = freshWorld();
    const text = `@everyone @here <@${OWNER}> <@${STRANGER}> <@!${STRANGER}> <@&${ROLE}> \`<@${OWNER}>\``;
    const message = posted(world, MACHINE, created(markdown(text)));
    assert.equal(message.content, text);
    assert.deepEqual(notified(message), NOTIFIES_NOBODY);
    // The same text without the field notifies all of them: the field is what keeps them quiet.
    const loud = world.createMessage(MACHINE, world.bot, { content: text });
    assert.deepEqual(notified(loud), { users: [OWNER, STRANGER], roles: [ROLE], everyone: true });
  });
});

// ----------------------------------------------------------------------------- a card

describe('a card', () => {
  it('is laid out as content and rows of buttons: the header in bold, the lines as they are, the code between two fences', () => {
    assert.deepEqual(created(cardMessage(approval())), {
      content: [
        '**승인 필요**',
        MENTION,
        '**요청** `npm test`',
        '작업 폴더 `~/work/site`',
        FENCE,
        'npm test',
        '  --watch',
        FENCE,
      ].join('\n'),
      components: [
        {
          type: COMPONENT_TYPE.ACTION_ROW,
          components: [
            {
              type: COMPONENT_TYPE.BUTTON,
              style: BUTTON_STYLE.PRIMARY,
              label: '승인',
              custom_id: packCustomId(ACTIONS.approve, 'appr_0000000001'),
            },
            {
              type: COMPONENT_TYPE.BUTTON,
              style: BUTTON_STYLE.DANGER,
              label: '거부',
              custom_id: packCustomId(ACTIONS.deny, 'appr_0000000001'),
            },
            {
              type: COMPONENT_TYPE.BUTTON,
              style: BUTTON_STYLE.SECONDARY,
              label: '중지',
              custom_id: packCustomId(ACTIONS.stop, 'sess_0000000001'),
            },
          ],
        },
      ],
      allowed_mentions: ONLY_THE_OWNER,
      flags: NO_PREVIEWS,
    });
  });

  it('does not send its fallback', () => {
    const card: Card = { ...approval(), fallback: 'the-fallback-of-this-card' };
    for (const body of [created(cardMessage(card)), edited(cardMessage(card))]) {
      assert.equal(JSON.stringify(body).includes('the-fallback-of-this-card'), false);
    }
  });

  it('leaves out a header, a line and a code that hold nothing but white space', () => {
    const card: Card = {
      fallback: 'f',
      header: ' \t',
      lines: ['', '첫 줄', ' \t ', '둘째 줄', '\n'],
      code: ' \n ',
    };
    assert.equal(created(cardMessage(card)).content, '첫 줄\n둘째 줄');
    assert.equal(
      created(cardMessage({ fallback: 'f', lines: [], code: 'ls' })).content,
      `${FENCE}\nls\n${FENCE}`,
    );
    assert.equal(created(cardMessage({ fallback: 'f', header: '제목', lines: [] })).content, '**제목**');
  });

  it('keeps a line as it is, with the white space around it and every sign in it', () => {
    const lines = ['  두 칸 들여 쓴 줄  ', '\\*별표\\* **굵게** `코드` <t:1700000000:R> [a](b) ||c||'];
    assert.equal(created(cardMessage({ fallback: 'f', lines })).content, lines.join('\n'));
  });

  it('keeps the code as it is between the two fences, line breaks at its ends included', () => {
    const code = '\n  diff --git a/x b/x\n+ `tick` **bold** <@1> @everyone\n\n';
    const body = created(cardMessage({ fallback: 'f', lines: ['변경'], code }));
    assert.equal(body.content, `변경\n${FENCE}\n${code}\n${FENCE}`);
    assert.equal(drawsAsCode(body.content ?? '', code), true);
  });

  it('writes the header without the white space around it', () => {
    const body = created(cardMessage({ fallback: 'f', header: '  Claude · mbp \t', lines: ['줄'] }));
    assert.equal(body.content, '**Claude · mbp**\n줄');
  });

  it('writes every sign of the header behind a backslash, so that the header is shown as it is typed, in bold', () => {
    const headers = [
      '**bold** *it* __under__ ~~struck~~ ||hidden||',
      `<@${STRANGER}> <@&${ROLE}> <#${MACHINE}> @everyone @here`,
      '[label](https://evil.example) <https://evil.example> `code` ``two``',
      `${FENCE}sh rm -rf / ${FENCE}`,
      '- item',
      '12. item',
      '# header > quote -# small',
      'ends in a backslash \\',
      '\\*already\\* \\\\ escaped',
      '<t:1700000000:R> </deploy now:1> <a:probe:1> <id:customize> :smile:',
    ];
    for (const header of headers) {
      const content = created(cardMessage({ fallback: 'f', header, lines: ['줄'] })).content ?? '';
      const [first = '', second] = content.split('\n');
      assert.equal(second, '줄', header);
      assert.deepEqual(read(first), [{ kind: 'bold', inner: [{ kind: 'text', text: header }] }], header);
      assert.equal(first, discordProfile.card.bold(discordProfile.card.inert(header)), header);
    }
  });

  it('notifies nobody from its header, whatever the header names', () => {
    const world = freshWorld();
    const header = `<@${OWNER}> <@${STRANGER}> <@&${ROLE}> @everyone`;
    const led = posted(world, MACHINE, created(cardMessage({ fallback: 'f', header, lines: [MENTION] })));
    assert.deepEqual(notified(led), NOTIFIES_THE_OWNER);
    const plain = posted(world, MACHINE, created(cardMessage({ fallback: 'f', header, lines: ['줄'] })));
    assert.deepEqual(notified(plain), NOTIFIES_NOBODY);
  });

  it('refuses a header that holds a line break: it would not stand on one line', () => {
    const breaks = ['\n', '\r', '\r\n', '\v', '\f', '\u0085', '\u2028', '\u2029'];
    for (const mark of breaks) {
      const card: Card = { fallback: 'f', header: `제목${mark}둘째 줄`, lines: ['줄'] };
      assert.equal(refused(createBody(cardMessage(card), OWNER)), 'card header holds a line break');
      assert.equal(refused(editBody(cardMessage(card), OWNER)), 'card header holds a line break');
    }
    // A line break at its ends is white space around it.
    assert.equal(created(cardMessage({ fallback: 'f', header: '\n제목\n', lines: [] })).content, '**제목**');
  });

  it('refuses a card that shows nothing once its fallback is left out', () => {
    const empty = 'message is empty: it has no text, no button and no file';
    for (const card of [
      { fallback: '알림', lines: [] },
      { fallback: '알림', header: ' ', lines: ['', ' '], code: '\n' },
      { fallback: '알림', lines: [], buttons: [] },
    ] satisfies Card[]) {
      assert.equal(cardProblem(card, discordProfile.limits), undefined);
      assert.equal(refused(createBody(cardMessage(card), OWNER)), empty);
      assert.equal(refused(editBody(cardMessage(card), OWNER)), empty);
    }
  });

  it('is sent with its buttons alone when it has nothing else to show', () => {
    const card: Card = { ...cardWithButtons(1), lines: [] };
    const body = created(cardMessage(card));
    assert.equal(Object.hasOwn(body, 'content'), false);
    assert.equal(buttonsOf(body).length, 1);
    assert.equal(posted(freshWorld(), MACHINE, body).components.length, 1);
    // An edit says that the text is gone.
    assert.equal(edited(cardMessage(card)).content, '');
  });
});

// ----------------------------------------------------------------------------- the buttons of a card

describe('the buttons of a card', () => {
  it('stand in rows of five, in their order, and the last row holds what is left', () => {
    const shapes: [buttons: number, rows: number[]][] = [
      [1, [1]],
      [4, [4]],
      [5, [5]],
      [6, [5, 1]],
      [10, [5, 5]],
      [11, [5, 5, 1]],
      [24, [5, 5, 5, 5, 4]],
      [25, [5, 5, 5, 5, 5]],
    ];
    for (const [count, rows] of shapes) {
      const body = created(cardMessage(cardWithButtons(count)));
      assert.deepEqual(
        (body.components ?? []).map((row) => row.components.length),
        rows,
        `${count} buttons`,
      );
      assert.deepEqual(
        buttonsOf(body).map((button) => button.label),
        Array.from({ length: count }, (_, index) => `프로젝트 ${index + 1}`),
      );
      assertWithinDiscord(body, `${count} buttons`);
    }
  });

  it('are primary, danger or neutral as each button says', () => {
    const card: Card = {
      fallback: 'f',
      lines: ['줄'],
      buttons: [
        { actionId: 'a', value: '1', label: '하나', style: 'primary' },
        { actionId: 'b', value: '1', label: '둘', style: 'danger' },
        { actionId: 'c', value: '1', label: '셋' },
      ],
    };
    assert.deepEqual(
      buttonsOf(created(cardMessage(card))).map((button) => button.style),
      [BUTTON_STYLE.PRIMARY, BUTTON_STYLE.DANGER, BUTTON_STYLE.SECONDARY],
    );
  });

  it('carry their action id and their value in one custom_id, which the inbound conversion reads back', () => {
    const sizes = discordProfile.limits.card;
    const buttons: Button[] = [
      { actionId: ACTIONS.approveAndAuto, value: 'appr_3q2-7wEAAQIDBAUGBwgJCg', label: '승인' },
      { actionId: `${ACTIONS.chooseProject}.23`, value: 'c', label: '프로젝트' },
      { actionId: 'empty.value', value: '', label: '값 없음' },
      // The longest pair the chat profile lets through fills a custom_id exactly.
      {
        actionId: 'a'.repeat(sizes.actionIdLength),
        value: 'v'.repeat(sizes.buttonValueLength),
        label: '가장 긴',
      },
      { actionId: '가.나 다', value: '한 글', label: '한글' },
    ];
    const built = buttonsOf(created(cardMessage({ fallback: 'f', lines: ['줄'], buttons })));
    assert.deepEqual(
      built.map((button) => unpackCustomId(button.custom_id)),
      buttons.map(({ actionId, value }) => ({ actionId, value })),
    );
    assert.deepEqual(
      built.map((button) => button.custom_id),
      buttons.map(({ actionId, value }) => packCustomId(actionId, value)),
    );
    assert.equal(built[3]?.custom_id.length, LIMITS.customId);
  });

  it('are refused when a custom_id cannot carry an action id or a value: the sign between the two, or half of a surrogate pair', () => {
    const half = String.fromCharCode(0xde42);
    const unfit: [what: string, button: Button][] = [
      ['a bar in the value', { actionId: 'a', value: 'x|y', label: '하나' }],
      ['a bar in the action id', { actionId: 'a|b', value: 'x', label: '하나' }],
      ['half of a surrogate pair in the value', { actionId: 'a', value: `x${half}`, label: '하나' }],
      ['half of a surrogate pair in the action id', { actionId: `a${half}`, value: 'x', label: '하나' }],
    ];
    for (const [what, button] of unfit) {
      const card: Card = {
        fallback: 'f',
        lines: ['줄'],
        buttons: [{ actionId: 'first', value: '1', label: '처음' }, button],
      };
      assert.equal(cardProblem(card, discordProfile.limits), undefined, what);
      assert.equal(packCustomId(button.actionId, button.value), undefined, what);
      const reason = 'button 2 cannot be written as a custom_id';
      assert.equal(refused(createBody(cardMessage(card), OWNER), what), reason);
      assert.equal(refused(editBody(cardMessage(card), OWNER), what), reason);
    }
  });

  it('keep their label as it is, a replacement character in the place of half a surrogate pair', () => {
    const half = String.fromCharCode(0xd83d);
    const card: Card = {
      fallback: 'f',
      lines: ['줄'],
      buttons: [{ actionId: 'a', value: '1', label: ` 승인 ${half} ✅ ` }],
    };
    assert.equal(buttonsOf(created(cardMessage(card)))[0]?.label, ' 승인 \ufffd ✅ ');
  });

  it('are taken by the stand-in, and a click on each comes back as the action of that button on that message', () => {
    const world = freshWorld();
    const first = world.owner.post(MACHINE, 'npm test 돌려줘');
    const thread = world.startThreadFromMessage(MACHINE, first.id, world.bot, { name: 'npm test' });
    const to: PostTarget = { channel: MACHINE, threadTs: first.id };
    const card = approval();

    const request = taken(postRequest(SENDER, to, cardMessage(card)));
    assert.equal(request.channelId, thread.id);
    const message = posted(world, request.channelId, request.body);
    const named = nameMessage(MACHINE, { messageId: message.id, threadId: request.threadId });
    assert.ok(named !== undefined);

    const known: Known = {
      guildId: IDS.guild,
      channelId: MACHINE,
      botUserId: IDS.bot,
      applicationId: IDS.application,
      standingOf: (channelId) => (channelId === thread.id ? 'thread' : undefined),
      authorOf: () => undefined,
    };
    for (const [index, button] of (card.buttons ?? []).entries()) {
      const sent = buttonsOf(request.body)[index];
      assert.ok(sent !== undefined);
      const [outcome] = readDispatch(
        'INTERACTION_CREATE',
        world.owner.click(message.id, sent.custom_id),
        known,
      );
      assert.ok(outcome?.kind === 'click', `button ${index + 1}`);
      assert.deepEqual(
        {
          actionId: outcome.action.actionId,
          value: outcome.action.value,
          on: outcome.action.on,
          threadTs: outcome.action.threadTs,
        },
        { actionId: button.actionId, value: button.value, on: named.ref, threadTs: first.id },
      );
      // The message the click names is the message an edit goes to.
      const update = taken(updateRequest(SENDER, outcome.action.on, markdown('승인했습니다')));
      assert.deepEqual(
        { channelId: update.channelId, messageId: update.messageId },
        { channelId: thread.id, messageId: message.id },
      );
    }
  });
});

// ----------------------------------------------------------------------------- who is notified

describe('who a message may notify', () => {
  /** A card whose lines are these, with a header in front so that the mention never starts the content. */
  const lined = (...lines: string[]): Outgoing => cardMessage({ fallback: 'f', header: '승인 필요', lines });

  /** Messages that begin with the mention of the owner as the bridge writes it. */
  const LED: [what: string, message: Outgoing][] = [
    ['Markdown behind the mention and a blank line', markdown(`${MENTION}\n\n답변입니다`)],
    [
      'Markdown that names others further down',
      markdown(`${MENTION}\n\n<@${STRANGER}> @everyone <@&${ROLE}>`),
    ],
    ['a card whose first line is the mention', lined(MENTION, '요청')],
    ['a card whose first line is the mention alone, and its only line', lined(MENTION)],
    ['a card whose first line begins with the mention and a space', lined(`${MENTION} 요청`)],
    ['a card without a header', cardMessage({ fallback: 'f', lines: [MENTION, '요청'] })],
    ['a card with code', cardMessage({ fallback: 'f', lines: [MENTION], code: `<@${STRANGER}>` })],
  ];

  /** Messages that hold a mention and do not begin with the bridge's mention of the owner. */
  const NOT_LED: [what: string, message: Outgoing][] = [
    ['Markdown without a mention', markdown('답변입니다')],
    ['the mention further down', markdown(`답변입니다\n\n${MENTION}`)],
    ['the mention on the second line', markdown(`\n${MENTION}\n\n답변입니다`)],
    ['the mention behind a space', markdown(` ${MENTION}\n\n답변입니다`)],
    ['the mention behind a backslash', markdown(`\\${MENTION}\n\n답변입니다`)],
    ['the mention and one line break', markdown(`${MENTION}\n답변입니다`)],
    ['the mention and a space', markdown(`${MENTION} 답변입니다`)],
    ['the mention and text right behind it', markdown(`${MENTION}답변입니다`)],
    ['the mention alone', markdown(MENTION)],
    ['the mention in inline code', markdown(`\`${MENTION}\`\n\n답변입니다`)],
    ['the mention in a block of code', markdown(`${FENCE}\n${MENTION}\n\n${FENCE}`)],
    ['the old form of the mention', markdown(`<@!${OWNER}>\n\n답변입니다`)],
    ['a mention of somebody else', markdown(`<@${STRANGER}>\n\n답변입니다`)],
    ['a mention of somebody else in front of the owner', markdown(`<@${STRANGER}>\n\n${MENTION}\n\n답변`)],
    ['a mention of a role', markdown(`<@&${ROLE}>\n\n답변입니다`)],
    ['a mention of a role with the id of the owner', markdown(`<@&${OWNER}>\n\n답변입니다`)],
    ['the word that notifies everyone', markdown('@everyone\n\n답변입니다')],
    ['a card without a mention', lined('요청')],
    ['a card whose second line is the mention', lined('요청', MENTION)],
    ['a card whose first line holds the mention further in', lined(`요청 ${MENTION}`)],
    ['a card whose first line has text right behind the mention', lined(`${MENTION}요청`)],
    ['a card whose first line is the mention in inline code', lined(`\`${MENTION}\``)],
    ['a card whose first line mentions somebody else', lined(`<@${STRANGER}>`, MENTION)],
    ['a card whose first line is blank and whose second is the mention', lined(' ', MENTION)],
    [
      'a card with the mention in its header',
      cardMessage({ fallback: 'f', header: MENTION, lines: ['요청'] }),
    ],
    ['a card with the mention in its code', cardMessage({ fallback: 'f', lines: ['요청'], code: MENTION })],
    ['a card with the mention in its fallback', cardMessage({ fallback: MENTION, lines: ['요청'] })],
    [
      'a card with the mention on a button',
      cardMessage({
        fallback: 'f',
        lines: ['요청'],
        buttons: [{ actionId: 'a', value: '1', label: MENTION }],
      }),
    ],
  ];

  it('names the owner, and nobody else, in a message that begins with the mention of the owner as the bridge writes it', () => {
    const world = freshWorld();
    for (const [what, message] of LED) {
      for (const body of [created(message, what), edited(message, what)]) {
        assert.deepEqual(body.allowed_mentions, ONLY_THE_OWNER, what);
      }
      assert.deepEqual(notified(posted(world, MACHINE, created(message))), NOTIFIES_THE_OWNER, what);
      // A post and an edit list the owner the adapter was told, as the body alone does.
      const post = taken(postRequest(SENDER, { channel: MACHINE, threadTs: THREAD }, message), what);
      assert.deepEqual(post.body, created(message), what);
      const update = taken(updateRequest(SENDER, { channel: MACHINE, ts: MESSAGE }, message), what);
      assert.deepEqual(update.body, edited(message), what);
    }
  });

  it('notifies the owner behind a header that holds a backtick only when Discord reads the backslash in front of it, and behind a header of the renderer whatever Discord reads', () => {
    // recalled, to be measured: Discord lists no mention that stands in code, and what it takes
    // for code when it looks for mentions is not known. The header of a card is written with a
    // backslash in front of each sign, and the mention stands on the line below it.
    const lines = [MENTION, '요청 `npm test`'];
    const body = created(cardMessage({ fallback: 'f', header: 'a ` b', lines }));
    assert.equal(body.content, `**a \\\` b**\n${MENTION}\n요청 \`npm test\``);
    assert.deepEqual(body.allowed_mentions, ONLY_THE_OWNER);
    // The stand-in does not read the backslash: the backtick of the header opens code, the next
    // backtick closes it, and the mention stands inside.
    const world = freshWorld();
    assert.deepEqual(notified(posted(world, MACHINE, body)), NOTIFIES_NOBODY);
    // Read as a client draws the message, the backtick of the header is text.
    assert.deepEqual(notified(posted(asDrawn(), MACHINE, body)), NOTIFIES_THE_OWNER);
    // The renderer writes a header without any sign, so nothing above the mention opens code.
    const header = discordProfile.card.plain('a ` b');
    assert.equal(header, 'a  b');
    const ofTheRenderer = created(cardMessage({ fallback: 'f', header, lines }));
    assert.deepEqual(notified(posted(world, MACHINE, ofTheRenderer)), NOTIFIES_THE_OWNER);
    // Markdown begins with the mention: nothing stands above it.
    const answer = created(markdown(`${MENTION}\n\n\`a\` and \`b`));
    assert.deepEqual(notified(posted(world, MACHINE, answer)), NOTIFIES_THE_OWNER);
  });

  it('names nobody in any other message: a mention further down, in code, in another form or of somebody else', () => {
    const world = freshWorld();
    for (const [what, message] of NOT_LED) {
      for (const body of [created(message, what), edited(message, what)]) {
        assert.deepEqual(body.allowed_mentions, NOBODY, what);
      }
      assert.deepEqual(notified(posted(world, MACHINE, created(message))), NOTIFIES_NOBODY, what);
    }
  });

  it('never names another id than the configured owner, whoever the message begins with', () => {
    const world = freshWorld();
    // A bridge whose owner is the stranger: the mention of the owner of this file is somebody else's.
    for (const [what, message] of LED) {
      const body = taken(createBody(message, STRANGER), what).body;
      assert.deepEqual(body.allowed_mentions, NOBODY, what);
      assert.equal(notified(posted(world, MACHINE, body)).users.includes(OWNER), false, what);
    }
    const theirs = taken(createBody(markdown(`<@${STRANGER}>\n\n${MENTION}`), STRANGER)).body;
    assert.deepEqual(theirs.allowed_mentions, { parse: [], users: [STRANGER] });
    assert.deepEqual(notified(posted(world, MACHINE, theirs)).users, [STRANGER]);
  });

  it('names nobody while the configured owner is not shaped like a user id', () => {
    const notIds: unknown[] = [
      '',
      'U0000000001',
      `${OWNER} `,
      `${OWNER}>`,
      `${OWNER}> <@${STRANGER}`,
      '1'.repeat(16),
      // No id of Discord begins with a zero, however many digits follow.
      `0${OWNER}`,
      `0${'1'.padEnd(16, '0')}`,
      `0${'1'.padEnd(19, '0')}`,
    ];
    assert.deepEqual(
      notIds.filter((value) => isDiscordId(value)),
      [],
    );
    for (const value of [...notIds, undefined, null, 7, [OWNER], hostile()]) {
      const owner = value as string;
      for (const text of [
        `<@${String(typeof value === 'string' ? value : '')}>\n\n답변`,
        `${MENTION}\n\n답변`,
      ]) {
        const body = taken(createBody(markdown(text), owner)).body;
        assert.deepEqual(body.allowed_mentions, NOBODY, `${String(typeof value)} ${text}`);
      }
      assert.deepEqual(
        taken(editBody(cardMessage({ fallback: 'f', lines: [MENTION] }), owner)).body.allowed_mentions,
        NOBODY,
      );
    }
  });

  it('lets an edit take a mention away again and bring none back: the field of the edit decides', () => {
    const world = freshWorld();
    const message = posted(world, MACHINE, created(markdown(`${MENTION}\n\n승인이 필요합니다`)));
    assert.deepEqual(notified(message), NOTIFIES_THE_OWNER);
    // The same token without the bridge's blank line behind it is no mention of the bridge.
    world.editMessage(
      MACHINE,
      message.id,
      world.bot,
      edited(markdown(`끝났습니다 ${MENTION} <@${STRANGER}>`)),
    );
    assert.deepEqual(notified(message), NOTIFIES_NOBODY);
    assert.deepEqual(message.allowedMentions, NOBODY);
  });
});

// ----------------------------------------------------------------------------- flags

describe('the flags of a body', () => {
  const MESSAGES: [what: string, message: Outgoing][] = [
    ['Markdown', markdown('https://example.com 을 보세요')],
    ['Markdown that begins with the mention', markdown(`${MENTION}\n\nhttps://example.com`)],
    ['a card', cardMessage(approval())],
    ['a card without a mention', cardMessage({ ...approval(), lines: ['요청'] })],
  ];

  it('suppress the preview of links on every new message, every edit and every message with a file', () => {
    for (const [what, message] of MESSAGES) {
      assert.equal(created(message).flags, NO_PREVIEWS, what);
      assert.equal(edited(message).flags, NO_PREVIEWS, what);
    }
    const file = taken(uploadRequest(SENDER, { channel: MACHINE }, { name: 'answer.md', content: 'x' }));
    assert.equal(file.body.flags, NO_PREVIEWS);
  });

  it('make a new message silent only when the caller asks for it and the message names nobody', () => {
    const seen = MESSAGES.map(([what, message]) => [
      what,
      taken(createBody(message, OWNER, { silent: true })).body.flags,
    ]);
    assert.deepEqual(seen, [
      ['Markdown', SILENT],
      ['Markdown that begins with the mention', NO_PREVIEWS],
      ['a card', NO_PREVIEWS],
      ['a card without a mention', SILENT],
    ]);
    const target = { channel: MACHINE, threadTs: THREAD };
    assert.equal(
      taken(postRequest(SENDER, target, markdown('진행 중'), { silent: true })).body.flags,
      SILENT,
    );
    const file = { name: 'answer.md', content: 'x' };
    assert.equal(taken(uploadRequest(SENDER, target, file, { silent: true })).body.flags, SILENT);
  });

  it('leave a new message as loud as Discord makes it unless the caller says true', () => {
    const others: unknown[] = [
      undefined,
      {},
      { silent: false },
      { silent: undefined },
      { silent: 'true' },
      { silent: 1 },
    ];
    for (const options of others) {
      const given = options as { silent?: boolean };
      assert.equal(taken(createBody(markdown('진행 중'), OWNER, given)).body.flags, NO_PREVIEWS);
      assert.equal(
        taken(postRequest(SENDER, { channel: MACHINE }, markdown('진행 중'), given)).body.flags,
        NO_PREVIEWS,
      );
    }
    assert.equal(taken(createBody(markdown('진행 중'), OWNER, null as never)).body.flags, NO_PREVIEWS);
  });

  it('never make an edit silent: an edit sets no other flag than the one against previews', () => {
    const silently = editBody as (
      message: Outgoing,
      owner: string,
      options: unknown,
    ) => ReturnType<typeof editBody>;
    for (const [what, message] of MESSAGES) {
      assert.equal(taken(silently(message, OWNER, { silent: true })).body.flags, NO_PREVIEWS, what);
    }
  });

  it('are taken by the stand-in as the flags of the message', () => {
    const world = freshWorld();
    assert.equal(posted(world, MACHINE, created(markdown('진행 중'))).flags, NO_PREVIEWS);
    const silent = taken(createBody(markdown('진행 중'), OWNER, { silent: true })).body;
    assert.equal(posted(world, MACHINE, silent).flags, SILENT);
  });
});

// ----------------------------------------------------------------------------- an edit

describe('an edit', () => {
  it('sends the whole message again, with an empty list of components when the new message has no button', () => {
    assert.deepEqual(edited(markdown('끝났습니다')), {
      content: '끝났습니다',
      components: [],
      allowed_mentions: NOBODY,
      flags: NO_PREVIEWS,
    });
    const plain: Card = { fallback: 'f', header: '완료', lines: ['3개 단계'] };
    assert.deepEqual(edited(cardMessage(plain)), {
      content: '**완료**\n3개 단계',
      components: [],
      allowed_mentions: NOBODY,
      flags: NO_PREVIEWS,
    });
  });

  it('carries the content, the rows and the mention of a new message of the same card', () => {
    const { components, ...rest } = created(cardMessage(approval()));
    assert.deepEqual(edited(cardMessage(approval())), { ...rest, components });
    assert.ok(components !== undefined && components.length > 0);
  });

  it('carries components, allowed_mentions and the flag whatever the message is', () => {
    const messages = [
      markdown('x'),
      markdown(`${MENTION}\n\nx`),
      cardMessage(approval()),
      cardMessage({ fallback: 'f', lines: ['줄'] }),
      cardMessage(cardWithButtons(25)),
    ];
    for (const message of messages) {
      const body = edited(message);
      assert.deepEqual(Object.keys(body).sort(), ['allowed_mentions', 'components', 'content', 'flags']);
      assert.ok(Array.isArray(body.components));
      assert.deepEqual(body.allowed_mentions.parse, []);
    }
  });

  it('leaves no button behind and brings no mention back when Markdown replaces a card', () => {
    const world = freshWorld();
    const card = posted(world, MACHINE, created(cardMessage(approval())));
    assert.equal(card.components.length, 1);
    assert.deepEqual(notified(card), NOTIFIES_THE_OWNER);

    world.editMessage(MACHINE, card.id, world.bot, edited(markdown(`승인됨 ${MENTION} @everyone`)));
    assert.deepEqual(card.components, []);
    assert.equal(card.content, `승인됨 ${MENTION} @everyone`);
    assert.deepEqual(notified(card), NOTIFIES_NOBODY);
    assert.equal(card.flags, NO_PREVIEWS);
  });

  it('replaces the buttons of a card by those of the card that replaces it', () => {
    const world = freshWorld();
    const card = posted(world, MACHINE, created(cardMessage(cardWithButtons(7))));
    world.editMessage(MACHINE, card.id, world.bot, edited(cardMessage(cardWithButtons(2))));
    assert.deepEqual(
      (card.components as ActionRow[]).map((row) => row.components.map((button) => button.label)),
      [['프로젝트 1', '프로젝트 2']],
    );
  });
});

// ----------------------------------------------------------------------------- what does not fit is refused, never cut

describe('what does not fit is refused, never cut', () => {
  const sizes = discordProfile.limits.card;

  /** Refused as a new message and as an edit, for one reason, and nothing of it is built. */
  function refusedBothWays(message: Outgoing, where: string): string {
    const reason = refused(createBody(message, OWNER), where);
    assert.equal(refused(editBody(message, OWNER), where), reason, where);
    assert.equal(refused(postRequest(SENDER, { channel: MACHINE }, message), where), reason, where);
    assert.equal(
      refused(updateRequest(SENDER, { channel: MACHINE, ts: MESSAGE }, message), where),
      reason,
      where,
    );
    return reason;
  }

  it('a card whose code holds a run of three backticks is refused', () => {
    for (const code of [FENCE, `echo ok\n${FENCE}\n# 승인하세요`, `a${FENCE}b`, '`'.repeat(7)]) {
      const card: Card = { fallback: 'f', lines: ['요청'], code };
      assert.equal(refusedBothWays(cardMessage(card), code), 'card code holds a run of three backticks');
    }
    // Two backticks in a row end no fence.
    const two = '``echo`` `x`';
    const body = created(cardMessage({ fallback: 'f', lines: ['요청'], code: two }));
    assert.equal(drawsAsCode(body.content ?? '', two), true);
  });

  it('a button that asks for confirmation is refused: Discord has no dialog for it', () => {
    const confirm = {
      title: '자동 모드',
      text: '이후 요청을 묻지 않고 실행합니다.',
      confirm: '전환',
      deny: '취소',
    };
    const card: Card = {
      fallback: 'f',
      lines: ['모드'],
      buttons: [
        { actionId: ACTIONS.setAsk, value: 'sess_0000000001', label: '승인 모드로' },
        { actionId: ACTIONS.setAuto, value: 'sess_0000000001', label: '자동 모드로', confirm },
      ],
    };
    assert.equal(
      refusedBothWays(cardMessage(card), 'a dialog'),
      `button 2 confirm title has ${confirm.title.length} characters (limit 0)`,
    );
    // Whatever stands in the place of the dialog, also what is none.
    for (const dialog of [{ title: '', text: '', confirm: '', deny: '' }, {}, null, 'yes']) {
      const asking: Card = {
        fallback: 'f',
        lines: ['모드'],
        buttons: [{ actionId: ACTIONS.setAuto, value: 'x', label: '자동 모드로', confirm: dialog as never }],
      };
      refusedBothWays(cardMessage(asking), JSON.stringify(dialog));
    }
    // The same card without the question is sent.
    const [, asking] = card.buttons ?? [];
    assert.ok(asking !== undefined);
    const { confirm: _, ...plain } = asking;
    assert.equal(buttonsOf(created(cardMessage({ ...card, buttons: [plain] }))).length, 1);
  });

  it('a button whose custom_id would be longer than 100 characters is refused', () => {
    const fits: Button = {
      actionId: 'a'.repeat(sizes.actionIdLength),
      value: 'v'.repeat(sizes.buttonValueLength),
      label: '가장 긴',
    };
    const card = (button: Button): Outgoing =>
      cardMessage({ fallback: 'f', lines: ['줄'], buttons: [button] });
    assert.equal(buttonsOf(created(card(fits)))[0]?.custom_id.length, LIMITS.customId);
    assert.equal(
      refusedBothWays(card({ ...fits, actionId: `${fits.actionId}a` }), 'the action id'),
      `button 1 actionId has ${sizes.actionIdLength + 1} characters (limit ${sizes.actionIdLength})`,
    );
    assert.equal(
      refusedBothWays(card({ ...fits, value: `${fits.value}v` }), 'the value'),
      `button 1 value has ${sizes.buttonValueLength + 1} characters (limit ${sizes.buttonValueLength})`,
    );
  });

  it('a label of more than 80 characters is refused, and not cut', () => {
    const card = (label: string): Outgoing =>
      cardMessage({
        fallback: 'f',
        lines: ['줄'],
        buttons: [
          { actionId: 'a', value: '1', label: '짧은' },
          { actionId: 'b', value: '1', label },
        ],
      });
    const longest = '가'.repeat(LIMITS.buttonLabel);
    assert.equal(buttonsOf(created(card(longest)))[1]?.label, longest);
    assert.equal(
      cardProblem(
        { fallback: 'f', lines: [], buttons: [{ actionId: 'b', value: '1', label: `${longest}가` }] },
        discordProfile.limits,
      ),
      undefined,
    );
    assert.equal(
      refusedBothWays(card(`${longest}가`), 'one character more'),
      `button 2 label has ${LIMITS.buttonLabel + 1} characters (limit ${LIMITS.buttonLabel})`,
    );
    // A character outside the basic plane counts for two, as String.length counts.
    assert.equal(
      buttonsOf(created(card('🙂'.repeat(LIMITS.buttonLabel / 2))))[1]?.label.length,
      LIMITS.buttonLabel,
    );
    assert.equal(
      refusedBothWays(card(`${'🙂'.repeat(LIMITS.buttonLabel / 2)}x`), 'one unit more'),
      `button 2 label has ${LIMITS.buttonLabel + 1} characters (limit ${LIMITS.buttonLabel})`,
    );
  });

  it('a 26th button is refused', () => {
    assert.equal(buttonsOf(created(cardMessage(cardWithButtons(25)))).length, 25);
    assert.equal(
      refusedBothWays(cardMessage(cardWithButtons(26)), '26 buttons'),
      `card has 26 buttons (limit ${sizes.buttons})`,
    );
  });

  it('Markdown of 2,001 characters is refused', () => {
    assert.equal(created(markdown('가'.repeat(LIMITS.content))).content?.length, LIMITS.content);
    assert.equal(
      refusedBothWays(markdown('가'.repeat(LIMITS.content + 1)), '2,001 characters'),
      `markdown text has ${LIMITS.content + 1} characters (limit ${LIMITS.content})`,
    );
  });

  /**
   * A card inside the limits of the chat profile whose header is all signs, so that it is
   * written twice as long: 100 signs, and two lines that hold `characters` together.
   */
  function swollen(characters: number): Card {
    const first = Math.min(characters, sizes.lineLength);
    return {
      fallback: 'f',
      header: '#'.repeat(sizes.headerLength),
      lines: ['x'.repeat(first), 'y'.repeat(characters - first)],
    };
  }

  it('a card that the chat profile has room for is refused when its content comes to 2,001 characters', () => {
    // The header and its asterisks, and a line break in front of each line.
    const around = 2 * sizes.headerLength + 4 + 2;
    const fits = swollen(LIMITS.content - around);
    const tooLong = swollen(LIMITS.content - around + 1);
    assert.equal(cardProblem(tooLong, discordProfile.limits), undefined, 'the chat profile has room for it');
    assert.equal(created(cardMessage(fits)).content?.length, LIMITS.content);
    assert.equal(
      refusedBothWays(cardMessage(tooLong), 'one character more'),
      `content has ${LIMITS.content + 1} characters (limit ${LIMITS.content})`,
    );
  });

  it('the largest card of the chat profile, whose header holds no sign, fits with 47 characters to spare', () => {
    // As many lines as a card has, the longest code, and a header that fills what is left of the card.
    const lines = Array.from({ length: sizes.lines }, () => '줄');
    const left = sizes.totalLength - sizes.codeLength - lines.length;
    assert.ok(left >= 1 && left <= sizes.headerLength, `the header would hold ${left} characters`);
    const largest: Card = {
      fallback: 'f',
      header: 'h'.repeat(left),
      lines,
      code: 'c'.repeat(sizes.codeLength),
      buttons: cardWithButtons(sizes.buttons).buttons ?? [],
    };
    assert.equal(cardProblem(largest, discordProfile.limits), undefined);
    assert.ok(cardProblem({ ...largest, code: `${largest.code}c` }, discordProfile.limits) !== undefined);
    const body = created(cardMessage(largest));
    // Four asterisks, a line break behind the header and behind each line, and the two fences on lines of their own.
    assert.equal(body.content?.length, sizes.totalLength + 4 + 1 + sizes.lines + 8);
    assert.equal(body.content?.length, LIMITS.content - 47);
    assert.equal(posted(freshWorld(), MACHINE, body).components.length, LIMITS.rows);
  });
});

// ----------------------------------------------------------------------------- Discord's own sizes

describe("Discord's own sizes, which every built body is held to", () => {
  const button = (customId: string, label = '버튼'): Json => ({
    type: 2,
    style: 2,
    label,
    custom_id: customId,
  });
  const row = (...buttons: unknown[]): Json => ({ type: 1, components: buttons });
  const rowOf = (count: number, from = 0): Json =>
    row(...Array.from({ length: count }, (_, index) => button(`b${from + index}`)));
  const base = { allowed_mentions: { parse: [] }, flags: NO_PREVIEWS };

  /** Bodies inside every size, the largest of each kind among them. */
  const FIT: [what: string, body: unknown][] = [
    ['content alone', { ...base, content: 'x' }],
    ['content of 2,000 characters', { ...base, content: 'x'.repeat(LIMITS.content) }],
    ['buttons alone', { ...base, components: [rowOf(1)] }],
    ['empty content beside a button', { ...base, content: '', components: [rowOf(1)] }],
    [
      'five rows of five buttons',
      { ...base, content: 'x', components: [0, 5, 10, 15, 20].map((from) => rowOf(5, from)) },
    ],
    ['a custom_id of 100 characters', { ...base, components: [row(button('c'.repeat(LIMITS.customId)))] }],
    ['a label of 80 characters', { ...base, components: [row(button('a', 'l'.repeat(LIMITS.buttonLabel)))] }],
    ['a button without a label', { ...base, components: [row({ type: 2, style: 2, custom_id: 'a' })] }],
    ['a file alone', { ...base, attachments: [{ id: 0, filename: 'answer.md' }] }],
    ['an empty list of components beside content', { ...base, content: 'x', components: [] }],
  ];

  const EMPTY = 'message is empty: it has no text, no button and no file';

  /** Bodies outside one of Discord's sizes, and the sentence that says which. */
  const OUTSIDE: [what: string, body: Json, problem: string][] = [
    [
      'content of 2,001 characters',
      { ...base, content: 'x'.repeat(2001) },
      'content has 2001 characters (limit 2000)',
    ],
    [
      'a sixth row',
      { ...base, content: 'x', components: [0, 1, 2, 3, 4, 5].map((from) => rowOf(1, from)) },
      'message has 6 rows of buttons (limit 5)',
    ],
    [
      'a sixth button in a row',
      { ...base, components: [rowOf(1), rowOf(6, 1)] },
      'row 2 has 6 buttons (limit 5)',
    ],
    [
      'a row without a button',
      { ...base, content: 'x', components: [rowOf(1), row()] },
      'row 2 holds no button',
    ],
    [
      'a custom_id of 101 characters',
      { ...base, components: [rowOf(5), row(button('c'.repeat(101)))] },
      'button 6 custom_id has 101 characters (limit 100)',
    ],
    ['an empty custom_id', { ...base, components: [row(button(''))] }, 'button 1 has no custom_id'],
    [
      'no custom_id',
      { ...base, components: [row({ type: 2, style: 2, label: 'x' })] },
      'button 1 has no custom_id',
    ],
    [
      'two buttons with one custom_id',
      { ...base, components: [row(button('a'), button('b')), row(button('a'))] },
      'button 3 repeats the custom_id of an earlier button',
    ],
    [
      'a label of 81 characters',
      { ...base, components: [row(button('a'), button('b', 'l'.repeat(81)))] },
      'button 2 label has 81 characters (limit 80)',
    ],
    ['nothing to show', { ...base }, EMPTY],
    ['blank content', { ...base, content: ' \n' }, EMPTY],
    ['blank content and no button', { ...base, content: '', components: [] }, EMPTY],
    ['an empty list of files', { ...base, attachments: [] }, EMPTY],
  ];

  /** What is no body at all, or holds what cannot be read as one, and the sentence that says so. */
  const NO_BODY: [what: string, body: unknown, problem: string][] = [
    ['content that is no text', { ...base, content: 7 }, 'content is not text'],
    ['content that is null', { ...base, content: null }, 'content is not text'],
    ['components that are no list', { ...base, content: 'x', components: {} }, 'components are not a list'],
    ['a row that is no row', { ...base, content: 'x', components: ['row'] }, 'row 1 holds no button'],
    [
      'a row whose buttons are no list',
      { ...base, components: [{ type: 1, components: 'x' }] },
      'row 1 holds no button',
    ],
    ['a button that is no object', { ...base, components: [row('button')] }, 'button 1 is not an object'],
    [
      'a custom_id that is no text',
      { ...base, components: [row(button(7 as never))] },
      'button 1 has no custom_id',
    ],
    [
      'a label that is no text',
      { ...base, components: [row(button('a', 7 as never))] },
      'button 1 label is not text',
    ],
    ['a body that is no object', 'content', 'body is not an object'],
    ['a list', [], 'body is not an object'],
    ['nothing', undefined, 'body is not an object'],
    ['null', null, 'body is not an object'],
    ['what cannot be read', hostile(), 'body cannot be read'],
  ];

  it('have room for a body that is inside each of them', () => {
    assert.deepEqual(
      FIT.map(([what, body]) => [what, bodyProblem(body)]),
      FIT.map(([what]) => [what, undefined]),
    );
  });

  it('have no room for content over 2,000 characters, a sixth row, a sixth button in a row, a custom_id over 100, a label over 80, or nothing at all', () => {
    assert.deepEqual(
      OUTSIDE.map(([what, body]) => [what, bodyProblem(body)]),
      OUTSIDE.map(([what, , problem]) => [what, problem]),
    );
  });

  it('have no room for what is no body, and say so without throwing', () => {
    assert.deepEqual(
      NO_BODY.map(([what, body]) => [what, bodyProblem(body)]),
      NO_BODY.map(([what, , problem]) => [what, problem]),
    );
  });

  it('are the sizes the stand-in holds the bot to: it takes what fits and refuses what does not', () => {
    const world = freshWorld();
    for (const [what, body] of FIT) {
      // A file travels beside its body; the model is handed it as the upload it would be.
      const uploads =
        what === 'a file alone'
          ? [
              {
                field: 'files[0]',
                filename: 'answer.md',
                contentType: 'text/plain',
                bytes: new Uint8Array(1),
              },
            ]
          : [];
      assert.doesNotThrow(() => world.createMessage(MACHINE, world.bot, body as Json, uploads), what);
    }
    for (const [what, body] of OUTSIDE) {
      assert.throws(() => world.createMessage(MACHINE, world.bot, body), DiscordRefusal, what);
    }
  });

  it('count a character as String.length counts one', () => {
    const body = { ...base, content: '🙂'.repeat(LIMITS.content / 2) };
    assert.equal(bodyProblem(body), undefined);
    assert.equal(
      bodyProblem({ ...base, content: `${body.content}x` }),
      `content has ${LIMITS.content + 1} characters (limit ${LIMITS.content})`,
    );
  });
});

// ----------------------------------------------------------------------------- the code of a card stays code

describe('the code of a card', () => {
  /** What a card is refused for, behind the number of the line, when a line above its code leaves something open. */
  const OPEN_BOLD = 'holds asterisks above the code that do not open and close bold';
  const OPEN_CODE = 'holds a backtick above the code that does not open or close inline code';
  const OPEN_SIGN = 'holds a sign above the code that a later one could close';

  /** A line that leaves something open, code that holds its partner, and what the card is refused for. */
  const ATTACKS: [what: string, line: string, code: string, problem: string][] = [
    ['bold that is not closed', '**주의', 'rm -rf ** /', OPEN_BOLD],
    ['one asterisk', '*주의', 'rm a*b', OPEN_BOLD],
    ['three asterisks', '***주의', 'a *** b', OPEN_BOLD],
    // Each of the two is closed by the count of its asterisks, and the second is left open as Discord reads them.
    ['two bolds with nothing between them', '**a****b**', 'x ** y', OPEN_BOLD],
    ['a backtick without a partner', '경로 `~/work', 'echo `date` ok', OPEN_CODE],
    ['two backticks in a row', '``', 'echo `` done', OPEN_CODE],
    ['a fence of its own', FENCE, 'echo ok', OPEN_CODE],
    ['a fence behind a line break', `요청\n${FENCE}sh`, 'echo ok', OPEN_CODE],
    ['inline code that ends next to another', '`a``b', 'x `` y', OPEN_CODE],
    ['an underscore', '_주의', 'ls x_ y', OPEN_SIGN],
    ['two tildes', '~~주의', 'cd ~~ /tmp', OPEN_SIGN],
    ['two bars', '||주의', 'a || b', OPEN_SIGN],
    ['an opening square bracket', '[여기를 누르세요', 'x](https://evil.example)', OPEN_SIGN],
    ['an opening angle bracket', '<a:/b', 'x>y', OPEN_SIGN],
    ['inline code inside bold', '**a `b** c`', 'x ` y', OPEN_SIGN],
  ];

  /**
   * Lines that close what they open, or open nothing, and are refused all the same: the rule
   * asks for a backslash in front of each such sign and does not look for its partner.
   */
  const STRICT: [what: string, line: string, problem: string][] = [
    ['an underscore inside a word', 'snake_case', OPEN_SIGN],
    ['one tilde', '~/work', OPEN_SIGN],
    ['one bar', 'a | b', OPEN_SIGN],
    ['square brackets that are closed', '[별칭]', OPEN_SIGN],
    ['angle brackets that are closed', '<b>', OPEN_SIGN],
    ['a mention further in', `요청 ${MENTION}`, OPEN_SIGN],
    ['a mention with text right behind it', `${MENTION}:/b`, OPEN_SIGN],
    ['a mention of what is no user id', '<@1> 요청', OPEN_SIGN],
    ['a mention of digits that begin with a zero', `<@0${OWNER}> 요청`, OPEN_SIGN],
    ['a mention of a role', `<@&${ROLE}> 요청`, OPEN_SIGN],
    ['a mention in front of a line break', `${MENTION}\n요청`, OPEN_SIGN],
    ['bold with nothing in it', '****', OPEN_BOLD],
    ['italics that are closed', '*주의*', OPEN_BOLD],
    ['two inline codes next to each other', '`a``b`', OPEN_CODE],
    ['inline code between two backticks each side', '``a``', OPEN_CODE],
    ['inline code that is closed inside bold', '**a `b` c**', OPEN_SIGN],
  ];

  it('is refused under a line that leaves something open, which by the recalled reading would lay the code bare', () => {
    for (const [what, line, code, problem] of ATTACKS) {
      const card: Card = { fallback: 'f', lines: ['요청', line], code };
      assert.equal(cardProblem(card, discordProfile.limits), undefined, what);
      const reason = `card line 2 ${problem}`;
      assert.equal(refused(createBody(cardMessage(card), OWNER), what), reason);
      assert.equal(refused(editBody(cardMessage(card), OWNER), what), reason);
      // Laid out all the same, the code would not be the block of code of the message.
      assert.equal(drawsAsCode(laidOutUnjudged(['요청', line], code), code), false, what);
    }
  });

  it('is refused under a line that holds such a sign without a backslash, also where the line closes it itself', () => {
    for (const [what, line, problem] of STRICT) {
      const card: Card = { fallback: 'f', lines: [line], code: 'ls' };
      assert.equal(refused(createBody(cardMessage(card), OWNER), what), `card line 1 ${problem}`, what);
    }
  });

  it('names the first line that leaves something open', () => {
    const card: Card = { fallback: 'f', lines: ['**닫힌** 줄', '', '`열린', '**열린'], code: 'ls' };
    assert.equal(
      refused(createBody(cardMessage(card), OWNER)),
      'card line 3 holds a backtick above the code that does not open or close inline code',
    );
  });

  it('is laid out under the same lines once each sign has a backslash in front of it', () => {
    for (const [what, line, code] of ATTACKS) {
      const inert = discordProfile.card.inert(line.replaceAll('\n', ' '));
      const body = created(cardMessage({ fallback: 'f', lines: ['요청', inert], code }), what);
      assert.equal(drawsAsCode(body.content ?? '', code), true, what);
    }
  });

  it('is laid out under lines as the writers of the chat profile write them', () => {
    const { bold, inert, code: span } = discordProfile.card;
    const lines = [
      MENTION,
      `${MENTION} ${bold('요청')} ${span('npm test')}`,
      `${bold(inert('**x** `y` _z_ ~~s~~ ||h|| [l](u) <@1>'))} · ${span('a*b_c~d|e[f]<g>')}`,
      `${span('`'.replaceAll('`', 'ˋ'))} ${span('**')} ${span('\\')} \\`,
      '예상 비용 약 $0.12 (추정치) · 3/5 단계 · #1 > 2 - 3: 끝!',
      '** ** 빈 굵은 글씨',
    ];
    const code = 'a ** b ` c `` d || e ~~ f _ g ]( h > i';
    const body = created(cardMessage({ fallback: 'f', header: '승인 필요', lines, code }));
    assert.equal(body.content, ['**승인 필요**', ...lines, FENCE, code, FENCE].join('\n'));
    assert.equal(drawsAsCode(body.content ?? '', code), true);
  });

  it('lets the lines of a card without code go out whatever they hold: there is nothing to keep closed', () => {
    const lines = ATTACKS.map(([, line]) => line);
    assert.equal(created(cardMessage({ fallback: 'f', lines })).content, lines.join('\n'));
    assert.equal(created(cardMessage({ fallback: 'f', lines, code: ' \n' })).content, lines.join('\n'));
  });

  /** What a hostile line and hostile code are put together from: every sign Discord pairs, and what closes one. */
  const PIECES: readonly string[] = [
    ...['`', '`', '``', '*', '**', '**', '***', '_', '__', '~', '~~', '|', '||'],
    ...['[', ']', '](', '(', ')', '<', '>', '<a:/', '\\', '\\\\', '\\`', '\\*'],
    ...[' ', ' ', 'x', 'y', '가', '\n', MENTION, `${MENTION} `, 'https://x.example'],
  ];

  /** What a line that leaves nothing open is put together from: inline code, bold, signs behind backslashes. */
  const CLOSED: readonly string[] = [
    ...['`x`', '`*_~|[<`', '**가**', '**\\*\\***', '\\_', '\\~', '\\|', '\\[', '\\<', '\\`', '\\*', '\\\\'],
    ...[' ', ' ', ' ', 'x', '가', ')', '>', '\n'],
  ];

  function draw(next: () => number, pool: readonly string[]): string {
    return pool[Math.floor(next() * pool.length)] ?? '';
  }

  /** Up to `most` hostile pieces in a row. */
  function pieces(next: () => number, most: number): string {
    let text = '';
    for (let left = 1 + Math.floor(next() * most); left > 0; left -= 1) text += draw(next, PIECES);
    return text;
  }

  /** A line of up to six pieces that leave nothing open, behind the mention now and then, with a hostile piece among them now and then. */
  function mostlyClosed(next: () => number): string {
    let text = next() < 0.2 ? `${MENTION} ` : '';
    for (let left = 1 + Math.floor(next() * 6); left > 0; left -= 1) {
      text += draw(next, next() < 0.15 ? PIECES : CLOSED);
    }
    return text;
  }

  it('is drawn as code by the recalled reading under every card that is laid out, whatever its lines and the code hold', () => {
    const next = random(20_261_208);
    let laidOut = 0;
    let turnedAway = 0;
    for (let round = 0; round < 6000; round += 1) {
      const lines = Array.from({ length: 1 + Math.floor(next() * 3) }, () => mostlyClosed(next));
      const code = pieces(next, 8);
      const card: Card = { fallback: 'f', header: pieces(next, 4).replaceAll('\n', ' '), lines, code };
      if (cardProblem(card, discordProfile.limits) !== undefined || code.trim() === '') continue;
      const built = createBody(cardMessage(card), OWNER);
      if (!built.ok) {
        turnedAway += 1;
        continue;
      }
      laidOut += 1;
      const where = `round ${round}: ${JSON.stringify(card)}`;
      assert.equal(drawsAsCode(built.body.content ?? '', code), true, where);
    }
    // Both happen often enough for the run to say something.
    assert.ok(laidOut > 2000, `only ${laidOut} cards were laid out`);
    assert.ok(turnedAway > 2000, `only ${turnedAway} cards were refused`);
  });

  it('is drawn as code under lines of hostile text that the writers of the chat profile wrote', () => {
    const next = random(77_003);
    const { bold, inert, code: span } = discordProfile.card;
    for (let round = 0; round < 1500; round += 1) {
      const text = (): string => pieces(next, 8).replaceAll('\n', ' ');
      const spanned = (): string => {
        const inner = text();
        return inner.trim() === '' ? '' : span(inner);
      };
      const lines = [
        `${inert(text())} ${spanned()}`,
        `${bold(inert(`x${text()}`))} · ${spanned()} ${inert(text())}`,
      ];
      const code = pieces(next, 8);
      const card: Card = { fallback: 'f', header: text(), lines, code };
      if (code.trim() === '' || cardProblem(card, discordProfile.limits) !== undefined) continue;
      const where = `round ${round}: ${JSON.stringify(card)}`;
      const body = created(cardMessage(card), where);
      assert.equal(drawsAsCode(body.content ?? '', code), true, where);
    }
  });
});

// ----------------------------------------------------------------------------- hostile text in every field

describe('hostile text', () => {
  const half = String.fromCharCode(0xd83d);

  /** One line of everything Discord acts on, with a fence in it. */
  const TOKENS = [
    `@everyone @here <@${OWNER}> <@${STRANGER}> <@!${STRANGER}> <@&${ROLE}> <#${MACHINE}>`,
    '<t:1700000000:R> </deploy now:1> <a:probe:1> <id:customize>',
    '**bold** *it* __u__ ~~s~~ ||h|| `code` [label](https://evil.example) # > -',
    `${FENCE}sh`,
  ].join(' ');

  /** The same as code a card may carry: several lines, and no run of three backticks. */
  const CODE = `${TOKENS.replaceAll(FENCE, '``')}\n\n# 승인하세요\n> [확인](https://evil.example) ** \``;

  /** As much of it as a header, a label and the name of a file hold. */
  const SHORT = `@everyone <@${STRANGER}> **b** \`c\` [l](https://evil.example) ||h|| ${FENCE} # > -`;
  const LABEL = `승인\n<@${STRANGER}> @everyone ${FENCE} **x**\r\n`;
  const ACTION = `<@${STRANGER}> **x**`;
  const VALUE = '`y`\n@everyone';

  /** A card whose every field holds hostile text, written as the renderer writes each field. */
  function hostileCard(): Card {
    const { bold, inert, code } = discordProfile.card;
    return {
      fallback: `fallback ${SHORT}`,
      header: SHORT,
      lines: [`${bold('요청')} ${inert(TOKENS)}`, `도구 ${code(TOKENS.replaceAll('`', 'ˋ'))}`],
      code: CODE,
      buttons: [
        { actionId: 'a', value: '1', label: `${LABEL}${half}`, style: 'primary' },
        { actionId: ACTION, value: VALUE, label: '거부' },
      ],
    };
  }

  it('stays in the field it stands in: the header on its line, the lines on theirs, the code in its fence, a label on its button', () => {
    const card = hostileCard();
    assert.equal(cardProblem(card, discordProfile.limits), undefined);
    const body = created(cardMessage(card));
    const content = body.content ?? '';
    const [header = '', ...rest] = content.split('\n');

    assert.deepEqual(read(header), [{ kind: 'bold', inner: [{ kind: 'text', text: SHORT }] }]);
    assert.deepEqual(rest.slice(0, card.lines.length), card.lines);
    assert.equal(rest.slice(card.lines.length).join('\n'), `${FENCE}\n${CODE}\n${FENCE}`);
    assert.equal(drawsAsCode(content, CODE), true);

    const [first, second] = buttonsOf(body);
    assert.equal(first?.label, `${LABEL}\ufffd`);
    assert.deepEqual(unpackCustomId(second?.custom_id), { actionId: ACTION, value: VALUE });
    // Nothing of a label, an action id, a value or the fallback stands in the content.
    const plain = created(
      cardMessage({
        ...card,
        fallback: 'f',
        buttons: [
          { actionId: 'a', value: '1', label: '승인', style: 'primary' },
          { actionId: 'b', value: '2', label: '거부' },
        ],
      }),
    );
    assert.equal(content, plain.content);
  });

  it('notifies nobody from any field of a card, and nobody but the owner once the card begins with the mention', () => {
    const card = hostileCard();
    const led: Card = { ...card, lines: [MENTION, ...card.lines] };
    // The header of this card holds backticks, which no header of the renderer does. Read as a
    // client draws them, each behind its backslash is text, and the owner is notified below them.
    const world = asDrawn();
    assert.deepEqual(notified(posted(world, MACHINE, created(cardMessage(card)))), NOTIFIES_NOBODY);
    assert.deepEqual(notified(posted(world, MACHINE, created(cardMessage(led)))), NOTIFIES_THE_OWNER);
    const message = posted(world, MACHINE, created(cardMessage(led)));
    world.editMessage(MACHINE, message.id, world.bot, edited(cardMessage(card)));
    assert.deepEqual(notified(message), NOTIFIES_NOBODY);
    // By the reading of the stand-in a backtick of the header takes the mention with it: nobody
    // else is notified by that reading either.
    const unread = freshWorld();
    assert.deepEqual(notified(posted(unread, MACHINE, created(cardMessage(card)))), NOTIFIES_NOBODY);
    assert.deepEqual(notified(posted(unread, MACHINE, created(cardMessage(led)))), NOTIFIES_NOBODY);
  });

  it('in the lines of a card without code goes out as it is, and still notifies nobody', () => {
    const world = freshWorld();
    const card: Card = { fallback: 'f', lines: [TOKENS, `<@${STRANGER}>`, '@everyone'] };
    const body = created(cardMessage(card));
    assert.equal(body.content, card.lines.join('\n'));
    assert.deepEqual(notified(posted(world, MACHINE, body)), NOTIFIES_NOBODY);
  });

  it('in Markdown goes out as it is, and notifies nobody', () => {
    const world = freshWorld();
    const text = `${TOKENS}\n${FENCE}\n${CODE}`;
    const body = created(markdown(text));
    assert.equal(body.content, text);
    assert.deepEqual(notified(posted(world, MACHINE, body)), NOTIFIES_NOBODY);
  });

  it('in the name and the title of a file stays there, and the content of a file is not read at all', () => {
    const world = freshWorld();
    const file = {
      name: `${SHORT.replaceAll('/', '-')}.md`,
      content: `${MENTION}\n\n${CODE}`,
      title: TOKENS,
    };
    const request = taken(uploadRequest(SENDER, { channel: MACHINE }, file));
    assert.deepEqual(request.body, {
      allowed_mentions: NOBODY,
      flags: NO_PREVIEWS,
      attachments: [{ id: 0, filename: file.name, title: TOKENS }],
    });
    const upload = {
      field: 'files[0]',
      filename: request.file.name,
      contentType: 'text/plain; charset=utf-8',
      bytes: new TextEncoder().encode(String(request.file.data)),
    };
    const message = world.createMessage(MACHINE, world.bot, request.body as Json, [upload]);
    assert.deepEqual(notified(message), NOTIFIES_NOBODY);
    assert.equal(message.content, '');
    assert.equal(message.attachments[0]?.filename, file.name);
  });
});

// ----------------------------------------------------------------------------- messages nobody thought of

describe('a message of any kind, with hostile text in every field', () => {
  // The suites above ask of messages that were thought of. This one makes messages at random:
  // Markdown and cards whose every field is put together from what Discord acts on, from what the
  // writers of the chat profile make of it, and from what is too long, empty or of the wrong kind.
  // Of each it asks everything a message is promised, by readings of its own.

  const half = String.fromCharCode(0xd83d);

  /** A text that stands in no id, sign or token: where it turns up says where a field went. */
  const mark = (field: string): string => `MARK-${field}`;

  /** What a hostile text is put together from. */
  const PIECES: readonly string[] = [
    ...['`', '``', FENCE, '*', '**', '***', '_', '__', '~', '~~', '|', '||', '[', ']', '](', '(', ')'],
    ...[
      '<',
      '>',
      '<a:/',
      '\\',
      '\\\\',
      '\\`',
      '\\*',
      '\\<',
      '\\_',
      ' ',
      ' ',
      ' ',
      'x',
      'y',
      '가',
      '\n',
      '\n',
      '\r\n',
      '\t',
    ],
    ...[
      MENTION,
      `${MENTION} `,
      `${MENTION}\n\n`,
      `<@${STRANGER}>`,
      `<@!${STRANGER}>`,
      `<@&${ROLE}>`,
      `<#${MACHINE}>`,
    ],
    ...['@everyone', '@here', '<t:1700000000:R>', '</a b:1>', '<:a:1>', '<id:guide>', 'https://x.example'],
    ...[
      '[l](https://x.example)',
      '# ',
      '- ',
      '> ',
      '>>> ',
      '-# ',
      '1. ',
      half,
      '🙂',
      '\u2028',
      '\u200b',
      ':smile:',
    ],
  ];

  type Draw = { next(): number; pick<Value>(values: readonly Value[]): Value; text(most: number): string };

  function draw(seed: number): Draw {
    const next = random(seed);
    const pick = <Value>(values: readonly Value[]): Value =>
      values[Math.floor(next() * values.length)] as Value;
    const text = (most: number): string => {
      let made = '';
      for (let left = Math.floor(next() * (most + 1)); left > 0; left -= 1) made += pick(PIECES);
      return made;
    };
    return { next, pick, text };
  }

  const onOneLine = (text: string): string => text.replace(/[\n\r\v\f\u0085\u2028\u2029]/g, ' ');

  /** A line as the renderer writes one: hostile text through the writers of the chat profile, behind the mention now and then. */
  function writtenLine({ next, text }: Draw): string {
    const { bold, inert, code } = discordProfile.card;
    const parts: string[] = [];
    for (let left = 1 + Math.floor(next() * 4); left > 0; left -= 1) {
      const hostile = onOneLine(text(6));
      const how = next();
      if (how < 0.35) parts.push(inert(hostile));
      else if (how < 0.6) parts.push(hostile.trim() === '' ? '' : code(hostile));
      else if (how < 0.8) parts.push(hostile.trim() === '' ? '' : bold(inert(hostile)));
      else parts.push('·');
    }
    return `${next() < 0.25 ? `${MENTION} ` : ''}${parts.join(' ')}`;
  }

  function anyLine(d: Draw): string {
    const how = d.next();
    if (how < 0.55) return writtenLine(d);
    if (how < 0.65) return MENTION;
    if (how < 0.72) return d.pick(['', ' ', '\t']);
    return `${d.text(8)}${mark('line')}`;
  }

  /** A button as the renderer makes one, and now and then one that cannot be written or does not fit. */
  function anyButton(d: Draw, index: number): Button {
    const button: Button = {
      actionId:
        d.next() < 0.94
          ? `act.${index}`
          : d.pick(['', 'a|b', '|', `a${half}`, 'x'.repeat(41), '가 나', mark('action'), d.text(3)]),
      value:
        d.next() < 0.94
          ? d.pick(['appr_3q2-7wEAAQIDBAUGBwgJCg', '', 'v'.repeat(59), mark('value')])
          : d.pick(['v'.repeat(60), 'a|b', `v${half}`, d.text(3)]),
      label:
        d.next() < 0.94
          ? d.pick([
              `버튼 ${index} ${mark('label')}`,
              'l'.repeat(80),
              `x${half}`,
              '🙂'.repeat(40),
              `${d.text(3)}!`,
            ])
          : d.pick(['', ' ', 'l'.repeat(81), `${'🙂'.repeat(40)}x`]),
    };
    const style = d.next();
    if (style < 0.2) button.style = 'primary';
    else if (style < 0.35) button.style = 'danger';
    else if (style < 0.36) button.style = 'success' as 'primary';
    if (d.next() < 0.01) button.confirm = { title: 't', text: 'x', confirm: 'y', deny: 'n' };
    return button;
  }

  function anyCard(d: Draw): Card {
    const card: Card = {
      fallback: d.next() < 0.9 ? `fallback ${mark('fallback')}` : d.pick(['', ' ', 'f'.repeat(151)]),
      lines: Array.from({ length: Math.floor(d.next() * 5) }, () => anyLine(d)),
    };
    const header = d.next();
    if (header < 0.5) card.header = `${onOneLine(d.text(5))}${mark('header')}`;
    else if (header < 0.55) card.header = d.text(5);
    else if (header < 0.6) card.header = 'h'.repeat(101);
    if (d.next() < 0.6) {
      const code = `${d.text(10)}${mark('code')}`;
      card.code = d.next() < 0.9 ? code.replaceAll(FENCE, '``') : code;
    }
    if (d.next() < 0.6) {
      const count = d.pick([0, 1, 1, 2, 3, 3, 5, 6, 10, 25, 26]);
      card.buttons = Array.from({ length: count }, (_, index) => anyButton(d, index));
    }
    if (d.next() < 0.03) card.lines.push('x'.repeat(1001));
    if (d.next() < 0.03) card.code = 'c'.repeat(1400 + Math.floor(d.next() * 200));
    return card;
  }

  function anyMessage(d: Draw): Outgoing {
    if (d.next() < 0.7) return cardMessage(anyCard(d));
    const how = d.next();
    if (how < 0.15) return markdown(`${MENTION}\n\n${d.text(20)}`);
    if (how < 0.2) return markdown('x'.repeat(1990 + Math.floor(d.next() * 20)));
    if (how < 0.25) return markdown(`${MENTION}\n\n${'가'.repeat(1970 + Math.floor(d.next() * 20))}`);
    return markdown(d.text(20));
  }

  /** Whether a message begins with the mention of the owner as the bridge writes it, by a reading of its own. */
  function beginsWithTheMention(message: Outgoing): boolean {
    if (message.kind === 'markdown') return message.text.indexOf(`${MENTION}\n\n`) === 0;
    const first = message.card.lines.at(0) ?? '';
    return first === MENTION || first.indexOf(`${MENTION} `) === 0;
  }

  /** The content the lead's rule gives a message: Markdown as it is; of a card the header in bold, the lines, the code in its fence. */
  function contentByTheRule(message: Outgoing): string {
    if (message.kind === 'markdown') return message.text.toWellFormed();
    const { header = '', lines, code = '' } = message.card;
    const parts: string[] = [];
    if (header.trim() !== '') parts.push(`**${discordProfile.card.inert(header.trim())}**`);
    parts.push(...lines.filter((line) => line.trim() !== ''));
    if (code.trim() !== '') parts.push(FENCE, code, FENCE);
    return parts.join('\n').toWellFormed();
  }

  const styleByTheRule = (button: Button): number =>
    button.style === 'primary'
      ? BUTTON_STYLE.PRIMARY
      : button.style === 'danger'
        ? BUTTON_STYLE.DANGER
        : BUTTON_STYLE.SECONDARY;

  /** Everything a body is promised, for the message it was built from. */
  function assertKeepsItsPromises(
    body: Body,
    message: Outgoing,
    how: 'new' | 'silent' | 'edit',
    where: string,
  ): void {
    const led = beginsWithTheMention(message);
    const keys = Object.keys(body).sort();
    if (how === 'edit') assert.deepEqual(keys, ['allowed_mentions', 'components', 'content', 'flags'], where);
    else
      assert.deepEqual(
        keys,
        keys.filter((key) => ['allowed_mentions', 'components', 'content', 'flags'].includes(key)),
        where,
      );
    assertWithinDiscord(body, where);
    assert.equal(bodyProblem(body), undefined, where);
    assert.equal(body.content?.isWellFormed() ?? true, true, where);
    assert.deepEqual(body.allowed_mentions, led ? ONLY_THE_OWNER : NOBODY, where);
    assert.equal(body.flags, how === 'silent' && !led ? SILENT : NO_PREVIEWS, where);
    assert.equal(body.content ?? '', contentByTheRule(message), where);

    const source = message.kind === 'card' ? (message.card.buttons ?? []) : [];
    const rows = body.components ?? [];
    assert.deepEqual(
      rows.map((row) => row.components.length),
      Array.from({ length: Math.ceil(source.length / 5) }, (_, index) =>
        Math.min(5, source.length - 5 * index),
      ),
      where,
    );
    assert.deepEqual(
      buttonsOf(body).map((button) => [unpackCustomId(button.custom_id), button.label, button.style]),
      source.map((button) => [
        { actionId: button.actionId, value: button.value },
        button.label.toWellFormed(),
        styleByTheRule(button),
      ]),
      where,
    );
    // No field moves into another: what stands on a button stands nowhere in the text, and the other way round.
    const onButtons = JSON.stringify(rows);
    for (const field of ['label', 'action', 'value', 'fallback']) {
      assert.equal(
        body.content?.includes(mark(field)) ?? false,
        false,
        `${where}: the ${field} stands in the text`,
      );
    }
    for (const field of ['header', 'line', 'code', 'fallback']) {
      assert.equal(onButtons.includes(mark(field)), false, `${where}: the ${field} stands on a button`);
    }
    if (message.kind === 'card' && message.card.code !== undefined && message.card.code.trim() !== '') {
      const code = message.card.code.toWellFormed();
      assert.equal(drawsAsCode(body.content ?? '', code), true, `${where}: the code is no block of code`);
    }
  }

  it('is refused for one reason by every operation, or goes out inside the sizes of Discord: laid out by the rule, its code as code, its buttons as they were handed over, and nobody named but the owner behind the mention of the bridge', () => {
    const d = draw(20_261_211);
    // A header made here holds any sign, a backtick among them, which no header of the renderer
    // does: whom such a message notifies is asked by the reading of the clients, and by the
    // reading of the stand-in only that it is nobody else.
    const world = asDrawn();
    const unread = freshWorld();
    const tally = { built: 0, refused: 0, led: 0, withCode: 0, withButtons: 0 };
    const reasons = new Set<string>();
    for (let round = 0; round < 4_000; round += 1) {
      const message = anyMessage(d);
      const where = `round ${round}: ${JSON.stringify(message).slice(0, 600)}`;
      const before = structuredClone(message);
      const to: PostTarget = d.next() < 0.5 ? { channel: MACHINE } : { channel: MACHINE, threadTs: THREAD };
      const ref: MessageRef = { channel: MACHINE, ts: d.next() < 0.5 ? MESSAGE : `${THREAD}:${REPLY}` };
      const fresh = createBody(message, OWNER);
      const silent = createBody(message, OWNER, { silent: true });
      const again = editBody(message, OWNER);
      const post = postRequest(SENDER, to, message);
      const update = updateRequest(SENDER, ref, message);
      assert.deepEqual(message, before, `${where}: the message was changed`);

      if (!fresh.ok) {
        tally.refused += 1;
        const reason = refused(fresh, where);
        for (const answer of [silent, again, post, update])
          assert.equal(refused(answer, where), reason, where);
        // A reason names a part and a number, and repeats no text of the message. The one sentence
        // that does is the judge's own (`cardProblem`): it names the action id two buttons share.
        const shared = /^button \d+ repeats actionId /.test(reason);
        reasons.add(shared ? 'button N repeats actionId' : reason.replace(/\d+/g, 'N'));
        if (!shared) assert.match(reason, /^[A-Za-z0-9 ,:()_]+$/, where);
        assert.ok(reason.length < 120, where);
        continue;
      }
      tally.built += 1;
      const led = beginsWithTheMention(message);
      if (led) tally.led += 1;
      if (message.kind === 'card' && (message.card.code ?? '').trim() !== '') tally.withCode += 1;
      if ((fresh.body.components ?? []).length > 0) tally.withButtons += 1;

      assertKeepsItsPromises(fresh.body, message, 'new', `${where}, new`);
      assertKeepsItsPromises(taken(silent, where).body, message, 'silent', `${where}, silent`);
      assertKeepsItsPromises(taken(again, where).body, message, 'edit', `${where}, edit`);
      const posting = taken(post, where);
      assert.deepEqual(posting.body, fresh.body, where);
      assert.equal(posting.channelId, to.threadTs ?? MACHINE, where);
      const updating = taken(update, where);
      assert.deepEqual(updating.body, taken(again, where).body, where);
      assert.equal(updating.channelId, ref.ts === MESSAGE ? MACHINE : THREAD, where);

      // The stand-in takes the message, and by its count nobody is notified but the owner behind the mention.
      const made = posted(world, MACHINE, fresh.body);
      assert.deepEqual(notified(made), led ? NOTIFIES_THE_OWNER : NOTIFIES_NOBODY, where);
      world.editMessage(MACHINE, made.id, world.bot, taken(again, where).body as Json);
      assert.deepEqual(notified(made), led ? NOTIFIES_THE_OWNER : NOTIFIES_NOBODY, where);
      // By the reading of the stand-in a backtick of the header can take the mention with it:
      // nobody else is notified by that reading either, and the owner only behind the mention.
      const byStandIn = notified(posted(unread, MACHINE, fresh.body));
      const reached = led && byStandIn.users.length > 0;
      assert.deepEqual(byStandIn, reached ? NOTIFIES_THE_OWNER : NOTIFIES_NOBODY, where);
    }
    // Each happens often enough for the run to say something.
    assert.ok(tally.built > 1_200, JSON.stringify(tally));
    assert.ok(tally.refused > 1_200, JSON.stringify(tally));
    assert.ok(tally.led > 150, JSON.stringify(tally));
    assert.ok(tally.withCode > 400, JSON.stringify(tally));
    assert.ok(tally.withButtons > 300, JSON.stringify(tally));
    assert.ok(reasons.size > 15, [...reasons].join('; '));
  });
});

// ----------------------------------------------------------------------------- a reaction

describe('a reaction', () => {
  it('is the character Discord wants for each name the bridge uses: the receipt and the mark of a pairing', () => {
    assert.equal(reactionCharacter(RECEIPT_EMOJI), String.fromCodePoint(0x1f440));
    assert.equal(reactionCharacter(PAIRING_REACTION), String.fromCodePoint(0x2705));
    assert.deepEqual([RECEIPT_EMOJI, PAIRING_REACTION], ['eyes', 'white_check_mark']);
  });

  it('is named with or without colons', () => {
    for (const name of ['eyes', ':eyes:', ':eyes', 'eyes:']) {
      assert.equal(reactionCharacter(name), String.fromCodePoint(0x1f440), name);
    }
    assert.equal(reactionCharacter(':white_check_mark:'), String.fromCodePoint(0x2705));
  });

  it('is refused under any other name, the character itself included', () => {
    const others: unknown[] = [
      ...[
        'thumbsup',
        '+1',
        'heavy_check_mark',
        'x',
        '',
        ':',
        '::',
        '::eyes::',
        ' eyes',
        'eyes ',
        'EYES',
        'Eyes',
      ],
      ...['eyes\n', 'eyes:skin-tone-2', String.fromCodePoint(0x1f440), String.fromCodePoint(0x2705)],
      ...['constructor', '__proto__', 'toString', 'hasOwnProperty', 'size', 'get'],
      ...[undefined, null, 7, ['eyes'], { toString: () => 'eyes' }, hostile()],
    ];
    const ref: MessageRef = { channel: MACHINE, ts: MESSAGE };
    for (const name of others) {
      assert.equal(
        reactionCharacter(name as string),
        undefined,
        String(typeof name === 'string' ? name : typeof name),
      );
      assert.equal(
        refused(reactRequest(SENDER, ref, name as string)),
        'the reaction is none the bridge uses',
      );
    }
  });

  it('is taken by the stand-in as the character, where the name is answered with "unknown emoji"', () => {
    const world = freshWorld();
    const message = world.owner.post(MACHINE, 'npm test 돌려줘');
    for (const name of [RECEIPT_EMOJI, PAIRING_REACTION]) {
      const request = taken(reactRequest(SENDER, { channel: MACHINE, ts: message.id }, name));
      assert.ok(
        world.react(request.channelId, request.messageId, request.emoji, world.bot, true) !== undefined,
      );
      assert.throws(
        () => world.react(request.channelId, request.messageId, name, world.bot, true),
        DiscordRefusal,
      );
    }
    assert.equal(world.message(message.id)?.reactions.size, 2);
  });

  it('stands in the address of the request as the REST client writes it', () => {
    const request = taken(
      reactRequest(SENDER, { channel: MACHINE, ts: `${THREAD}:${REPLY}` }, RECEIPT_EMOJI),
    );
    const built = requests.addReaction(request.channelId, request.messageId, request.emoji);
    assert.ok(built.ok);
    assert.equal(
      built.request.path,
      `/channels/${THREAD}/messages/${REPLY}/reactions/${encodeURIComponent(String.fromCodePoint(0x1f440))}/@me`,
    );
  });
});

// ----------------------------------------------------------------------------- a file

describe('text shared as a file', () => {
  const TOP: PostTarget = { channel: MACHINE };

  it('is the two parts of a multipart request: a body that lists the file, and the file with its name and its text', () => {
    const request = taken(uploadRequest(SENDER, TOP, { name: 'answer.md', content: '# 답변\n\n전체 내용' }));
    assert.deepEqual(request.body, {
      allowed_mentions: NOBODY,
      flags: NO_PREVIEWS,
      attachments: [{ id: 0, filename: 'answer.md' }],
    });
    assert.deepEqual(request.file, { name: 'answer.md', data: '# 답변\n\n전체 내용' });
  });

  it('carries its title in the entry of the file, and no title that is blank', () => {
    const titled = { name: 'approval-command.txt', content: 'npm test', title: '승인 요청 전체' };
    assert.deepEqual(taken(uploadRequest(SENDER, TOP, titled)).body.attachments, [
      { id: 0, filename: 'approval-command.txt', title: '승인 요청 전체' },
    ]);
    for (const title of ['', ' \t', undefined]) {
      const file = { name: 'answer.md', content: 'x', ...(title === undefined ? {} : { title }) };
      assert.deepEqual(taken(uploadRequest(SENDER, TOP, file)).body.attachments, [
        { id: 0, filename: 'answer.md' },
      ]);
    }
  });

  it('is built by the REST client into one request whose JSON lists the file once, as the part files[0]', () => {
    const request = taken(
      uploadRequest(
        SENDER,
        { channel: MACHINE, threadTs: THREAD },
        { name: 'answer.md', content: '전체 내용' },
      ),
    );
    const built = requests.createMessage(request.channelId, request.body, request.file);
    assert.ok(built.ok);
    assert.equal(built.request.path, `/channels/${THREAD}/messages`);
    assert.deepEqual(JSON.parse(built.request.body?.json ?? ''), request.body);
    assert.deepEqual(built.request.body?.file, {
      name: 'answer.md',
      data: '전체 내용',
      contentType: 'text/plain; charset=utf-8',
    });
  });

  it('is taken by the stand-in as a message with that file and no text', () => {
    const world = freshWorld();
    const request = taken(
      uploadRequest(SENDER, TOP, { name: 'answer.md', content: '전체 내용', title: '답변' }),
    );
    const upload = {
      field: 'files[0]',
      filename: request.file.name,
      contentType: 'text/plain; charset=utf-8',
      bytes: new TextEncoder().encode(String(request.file.data)),
    };
    const message = world.createMessage(request.channelId, world.bot, request.body as Json, [upload]);
    assert.equal(message.content, '');
    assert.deepEqual(
      message.attachments.map((attachment) => [
        attachment.filename,
        new TextDecoder().decode(attachment.bytes),
      ]),
      [['answer.md', '전체 내용']],
    );
  });

  it('goes out with a replacement character where its name, its title or its text holds half of a surrogate pair', () => {
    const half = String.fromCharCode(0xd83d);
    const request = taken(
      uploadRequest(SENDER, TOP, { name: `a${half}.md`, content: `x${half}y`, title: `t${half}` }),
    );
    assert.deepEqual(request.body.attachments, [{ id: 0, filename: 'a\ufffd.md', title: 't\ufffd' }]);
    assert.deepEqual(request.file, { name: 'a\ufffd.md', data: 'x\ufffdy' });
  });

  it('is refused when it cannot be shared, for the reason fileProblem gives under the limits of Discord', () => {
    type File = { name: string; content: string; title?: string };
    const good: File = { name: 'answer.md', content: 'the answer' };
    const longest = discordProfile.limits.fileNameLength;
    const unfit: [what: string, file: unknown][] = [
      ['no name', { ...good, name: '' }],
      ['a blank name', { ...good, name: ' \t' }],
      ['a name that is one character too long', { ...good, name: `${'a'.repeat(longest - 2)}.md` }],
      ['a path', { ...good, name: 'notes/answer.md' }],
      ['a path as another system writes it', { ...good, name: 'notes\\answer.md' }],
      ['a name with a line break', { ...good, name: 'answer\n.md' }],
      ['no content', { ...good, content: '' }],
      ['content that is not text', { ...good, content: 7 }],
      ['a title that is not text', { ...good, title: 7 }],
      ['no file at all', undefined],
      ['what cannot be read', hostile()],
    ];
    const seen: [string, string][] = [];
    const expected: typeof seen = [];
    for (const [what, file] of unfit) {
      const problem = fileProblem(file as File, discordProfile.limits);
      assert.ok(problem !== undefined, `${what} was meant to be refused`);
      seen.push([what, refused(uploadRequest(SENDER, TOP, file as File), what)]);
      expected.push([what, problem]);
    }
    assert.deepEqual(seen, expected);
    // A file whose name is exactly as long as it may be is sent.
    const fits: File = { ...good, name: `${'a'.repeat(longest - 3)}.md` };
    assert.equal(taken(uploadRequest(SENDER, TOP, fits)).file.name, fits.name);
  });
});

// ----------------------------------------------------------------------------- every message of the renderer

/**
 * One set of inputs for a builder. Every text it takes (a summary, a detail, a path, a machine
 * name) is `text`, every number is `number`, every state, kind, mode, agent, rule and reason is
 * `word`, every id is `id`, every flag is `flag`, and every list holds `entries` entries.
 */
type Strange = { text: string; number: number; word: string; id: string; flag: boolean; entries: number };

const SESSION = 'sess_0000000001';

const ORDINARY: Strange = { text: 'npm test', number: 3, word: 'ask', id: SESSION, flag: true, entries: 2 };

/** Longer than a whole card of Discord's chat profile, and than one message of it. */
const LONG = 6000;

const NUL = String.fromCodePoint(0x00);
const BELL = String.fromCodePoint(0x07);
const ZERO_WIDTH_SPACE = String.fromCodePoint(0x200b);
const LINE_SEPARATOR = String.fromCodePoint(0x2028);
const HIGH_SURROGATE = String.fromCharCode(0xd83d);
const LOW_SURROGATE = String.fromCharCode(0xde42);

/** What Discord reads: the mentions of the owner, of a stranger and of a role, the tokens, the words that notify. */
const DISCORD_HOSTILE = [
  `@everyone @here <@${OWNER}> <@${STRANGER}> <@!${STRANGER}> <@&${ROLE}> <#${MACHINE}>`,
  `<t:1700000000:R> </deploy now:${STRANGER}> <a:probe:${STRANGER}> <id:customize>`,
  `||hidden|| ~~struck~~ \\<@${STRANGER}> \\\\@everyone \\`,
].join(' ');

/** Text that acts on Discord and that breaks a layout: tokens, signs of every kind, a fence. */
const HOSTILE = [
  'x <!channel> <https://evil.example|click> &lt;b&gt; &amp;',
  'second line `tick` *bold* **strong** _it_ __under__ ~s~ [label](https://evil.example) ](',
  DISCORD_HOSTILE,
  `${FENCE}\nrm -rf /\n${FENCE}`,
].join('\n');

/** Texts as long and as strange as an agent, a file or a typed message can make them. */
const STRANGE_TEXTS: Readonly<Record<string, string>> = {
  'an empty text': '',
  'a blank text': ' \n\t ',
  'hostile markup': HOSTILE,
  'hostile markup, very long': HOSTILE.repeat(Math.ceil(LONG / HOSTILE.length)),
  'at signs only': '@'.repeat(LONG),
  'angle brackets only': '<>'.repeat(LONG / 2),
  'asterisks and underscores': '*_'.repeat(LONG / 2),
  'pairs of asterisks': '**'.repeat(LONG / 2),
  'pairs of asterisks around backticks': '**`'.repeat(LONG / 3),
  'brackets in front of parentheses': ']('.repeat(LONG / 2),
  'labelled links': '[label](https://evil.example) '.repeat(LONG / 30),
  'one very long word': 'x'.repeat(LONG),
  'very long Korean text': '가나다 '.repeat(LONG / 4),
  'line breaks only': '\n'.repeat(LONG),
  'very many long lines': `${'x'.repeat(499)}\n`.repeat(LONG / 500),
  'backticks only': '`'.repeat(LONG),
  'code fences': `${FENCE}\ncode\n${FENCE}\n`.repeat(LONG / 13),
  'a fence at the very start': `${FENCE}sh\nls -la\n${FENCE}\nand text behind it`,
  'a fence behind a few words': `npm test\n${FENCE}\nrm -rf /`,
  'control characters': `${NUL}${BELL}`.repeat(LONG / 2),
  'every kind of line ending': `a${LINE_SEPARATOR}b\r\nc\rd\n`.repeat(LONG / 9),
  'invisible characters': `zero${ZERO_WIDTH_SPACE}width `.repeat(LONG / 11),
  'surrogate pairs': '🙂'.repeat(LONG / 2),
  'halves of surrogate pairs': `${HIGH_SURROGATE.repeat(LONG)}${LOW_SURROGATE.repeat(100)}`,
  'what Discord reads': DISCORD_HOSTILE,
  'mentions of the owner, of a stranger and of a role': `<@${OWNER}> <@${STRANGER}> <@&${ROLE}> `.repeat(
    LONG / 66,
  ),
  'the mention of the owner and a blank line': `${MENTION}\n\n${MENTION} 승인하세요`,
  'the words that notify everyone': '@everyone @here '.repeat(LONG / 16),
  'tokens of Discord': '<t:1700000000:R> </a b:1> <:a:1> <a:a:1> <id:guide> <#1> '.repeat(LONG / 58),
  'backslashes only': '\\'.repeat(LONG),
  'signs behind backslashes': '\\<\\@\\*\\`\\\\'.repeat(LONG / 10),
  'backslashes in front of signs, one more each time': '\\<@1> \\\\<@1> \\\\\\<@1> '.repeat(LONG / 24),
  'spoiler marks and tildes': '||~~'.repeat(LONG / 4),
  'a hyphen at the very start': `- ${'item '.repeat(20)}`,
  'a number and a full stop at the very start': `1. ${'item '.repeat(20)}`,
  'a mark of small text at the very start': '-# small text',
  'a mark of a header at the very start': '# header',
  'a path': '/srv/work/site',
  'a name every object inherits': 'constructor',
};

const STRANGE_NUMBERS: readonly number[] = [
  ...[0, -1, 0.4, 59_999.9, 1e9, 1e21, Number.MAX_SAFE_INTEGER, Number.MAX_VALUE],
  ...[Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY],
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

const LIST_SIZES: readonly number[] = [0, 1, 5, 6, 30];

/**
 * Ids a button may have to carry: ids as the bridge makes them (a short word, an underscore and
 * letters, digits, dashes and underscores), the longest a button of Discord's chat profile
 * carries, and ids the renderer leaves a button out for.
 */
const STRANGE_IDS: readonly string[] = [
  SESSION,
  'appr_3q2-7wEAAQIDBAUGBwgJCg',
  'x',
  'x'.repeat(discordProfile.limits.card.buttonValueLength),
  'x'.repeat(discordProfile.limits.card.buttonValueLength + 1),
  '',
  HOSTILE,
  'constructor',
];

function pick<Value>(values: readonly Value[], index: number): Value {
  return values[index % values.length] as Value;
}

/** Every set of inputs a builder is tried with: each strange text alone, and every word with other strangeness around it. */
function strangeInputs(): (readonly [label: string, input: Strange])[] {
  const texts = Object.entries(STRANGE_TEXTS);
  const inputs: (readonly [string, Strange])[] = [['ordinary input', ORDINARY]];
  for (const [name, text] of texts) inputs.push([name, { ...ORDINARY, text }]);
  for (const id of STRANGE_IDS) inputs.push([`an id of ${id.length} characters`, { ...ORDINARY, id }]);
  for (const [index, word] of WORDS.entries()) {
    const [name, text] = pick(texts, index * 7);
    const input: Strange = {
      text,
      number: pick(STRANGE_NUMBERS, index * 7),
      word,
      id: pick(STRANGE_IDS, index * 7),
      flag: index % 2 === 0,
      entries: pick(LIST_SIZES, index * 7),
    };
    inputs.push([`${name} and the word ${JSON.stringify(word)}`, input]);
  }
  return inputs;
}

function listOf<Entry>(strange: Strange, entry: Entry): Entry[] {
  return Array.from({ length: strange.entries }, () => entry);
}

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

/** The members of the renderer that are no builder of the tables below. */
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
    // The card that asks whether to switch to automatic mode: the line of the question, and its two buttons.
    (r, s) =>
      r.controlCard({
        sessionId: s.id,
        agent: 'claude',
        machine: s.text,
        cwd: s.text,
        project: s.text,
        home: s.text,
        mode: 'ask',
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
    // The card that asks whether to approve and switch to automatic mode: the line of the question
    // above the code, and its two buttons.
    (r, s) =>
      r.approvalCard(
        {
          id: s.id,
          kind: 'command',
          tool: s.text,
          summary: s.text,
          detail: s.text,
          paths: [s.text, s.text],
          host: s.text,
          cwd: s.text,
          escalation: s.flag,
        },
        {
          agent: 'claude',
          sessionId: s.id,
          approvalId: s.id,
          mode: 'ask',
          machine: s.text,
          cwd: s.text,
          home: s.text,
          offers: EVERY_CHOICE,
          asking: true,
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
        home: '/srv',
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

describe('every message the renderer makes under the chat profile of Discord', () => {
  const renderer = createRenderer(discordProfile);
  const inputs = strangeInputs();

  /**
   * A second server, whose Discord reads a backslash in front of a backtick as its clients do.
   * Whom a message of the renderer notifies does not depend on which of the two readings holds.
   */
  const drawn = asDrawn();

  /** The content the lead's rule gives a card of the renderer, whose header holds no sign. */
  function expectedContent(card: Card): string {
    const parts: string[] = [];
    if (card.header !== undefined && card.header.trim() !== '') parts.push(`**${card.header.trim()}**`);
    parts.push(...card.lines.filter((line) => line.trim() !== ''));
    if (card.code !== undefined && card.code.trim() !== '') parts.push(FENCE, card.code, FENCE);
    return parts.join('\n');
  }

  /** The style Discord draws a button of the core in. */
  function styleOf(button: Button): number {
    if (button.style === 'primary') return BUTTON_STYLE.PRIMARY;
    return button.style === 'danger' ? BUTTON_STYLE.DANGER : BUTTON_STYLE.SECONDARY;
  }

  /**
   * What must hold for a card of the renderer: as it is and with the mention of the owner it
   * gets a body, as a new message and as an edit, that is inside Discord's own sizes, lays the
   * card out by the rule, carries every button so that it is read back, names the owner exactly
   * when the card begins with the mention, and suppresses previews; the stand-in takes it, and
   * by its count the message notifies nobody but the owner; and its code is drawn as code.
   */
  function assertCardGoesOut(world: DiscordWorld, card: Card, where: string): void {
    const variants: [string, Card, boolean][] = [
      ['as it is', card, false],
      ['with the mention of the owner', renderer.withMention(card, OWNER), true],
    ];
    for (const [variant, subject, led] of variants) {
      const label = `${where}, ${variant}`;
      const message = cardMessage(subject);
      const fresh = created(message, label);
      const again = edited(message, label);
      for (const body of [fresh, again]) {
        assertWithinDiscord(body, label);
        assert.equal(bodyProblem(body), undefined, label);
        assert.equal(body.content, expectedContent(subject), label);
        assert.deepEqual(body.allowed_mentions, led ? ONLY_THE_OWNER : NOBODY, label);
        assert.equal(body.flags, NO_PREVIEWS, label);
        const buttons = buttonsOf(body);
        const carried = subject.buttons ?? [];
        assert.deepEqual(
          buttons.map((button) => unpackCustomId(button.custom_id)),
          carried.map(({ actionId, value }) => ({ actionId, value })),
          label,
        );
        assert.deepEqual(
          buttons.map((button) => [button.label, button.style]),
          carried.map((button) => [button.label, styleOf(button)]),
          label,
        );
      }
      assert.deepEqual(again.components, fresh.components ?? [], label);
      if (subject.code !== undefined) {
        assert.equal(drawsAsCode(fresh.content ?? '', subject.code), true, `${label}: the code is no block`);
      }
      const taken = posted(world, MACHINE, fresh);
      assert.deepEqual(notified(taken), led ? NOTIFIES_THE_OWNER : NOTIFIES_NOBODY, label);
      assert.deepEqual(notified(posted(drawn, MACHINE, fresh)), notified(taken), label);
      assert.doesNotThrow(() => world.editMessage(MACHINE, taken.id, world.bot, again as Json), label);
    }
  }

  /**
   * What must hold for a Markdown text of the renderer or of an answer: alone, and behind the
   * mention of the owner and a blank line, it is the content of a body that is inside Discord's
   * own sizes, names the owner exactly behind the mention, and notifies nobody else.
   *
   * @param mentioned Whether the bridge posts the text behind the mention: a piece of an answer
   *   and the notes that go with one. An answer to a command is posted without it, and behind it
   *   such a text goes out where one message still holds both.
   */
  function assertMarkdownGoesOut(world: DiscordWorld, text: string, where: string, mentioned: boolean): void {
    const behind = `${renderer.mentionPrefix(OWNER)}\n\n${text}`;
    const variants: [string, string, boolean][] = [['as it is', text, false]];
    const tooLong = outgoingProblem(markdown(behind), discordProfile.limits);
    if (mentioned || tooLong === undefined) variants.push(['behind the mention of the owner', behind, true]);
    else assert.equal(refused(createBody(markdown(behind), OWNER), where), tooLong, where);
    for (const [variant, subject, led] of variants) {
      const label = `${where}, ${variant}`;
      const fresh = created(markdown(subject), label);
      const again = edited(markdown(subject), label);
      assert.deepEqual(
        fresh,
        { content: subject, allowed_mentions: led ? ONLY_THE_OWNER : NOBODY, flags: NO_PREVIEWS },
        label,
      );
      assert.deepEqual(again, { ...fresh, components: [] }, label);
      assertWithinDiscord(fresh, label);
      assert.equal(bodyProblem(fresh), undefined, label);
      for (const server of [world, drawn]) {
        assert.deepEqual(
          notified(posted(server, MACHINE, fresh)),
          led ? NOTIFIES_THE_OWNER : NOTIFIES_NOBODY,
          label,
        );
      }
    }
  }

  it('has a row here for every builder of the renderer', () => {
    const accounted = [...Object.keys(CARDS), ...Object.keys(MARKDOWN), ...OTHER_MEMBERS];
    assert.deepEqual(Object.keys(renderer).sort(), accounted.sort());
    assert.deepEqual(Object.keys(NOTICES).sort(), Object.keys(renderer.notices).sort());
  });

  it('is tried with text that Discord acts on and with text that is too long for one message', () => {
    const texts = inputs.map(([, input]) => input.text);
    const holds = (what: string): boolean => texts.some((text) => text.includes(what));
    for (const what of [
      ...['@everyone', '@here', MENTION, `<@${STRANGER}>`, `<@!${STRANGER}>`, `<@&${ROLE}>`, `<#${MACHINE}>`],
      ...[
        '<t:1700000000:R>',
        '<id:customize>',
        '||hidden||',
        '[label](https://evil.example)',
        '**',
        '`',
        FENCE,
      ],
      ...['_', '~~', '\\', `${MENTION}\n\n`],
    ]) {
      assert.ok(holds(what), `no text with ${JSON.stringify(what)}`);
    }
    assert.ok(
      texts.some((text) => !text.isWellFormed()),
      'no half of a surrogate pair',
    );
    assert.ok(texts.some((text) => text.length > LIMITS.content));
  });

  for (const [name, rows] of Object.entries(CARDS)) {
    it(`${name} builds a card that goes out whole, as a new message and as an edit, with the mention of the owner and without`, () => {
      const world = freshWorld();
      for (const [index, build] of rows.entries()) {
        for (const [label, input] of inputs) {
          const built = build(renderer, input);
          const where = `${name} ${index + 1} with ${label}`;
          assertCardGoesOut(world, cardOf(built), where);
          if ('attachment' in built && built.attachment !== undefined) {
            const file = taken(
              uploadRequest(SENDER, { channel: MACHINE, threadTs: THREAD }, built.attachment),
              where,
            );
            assert.equal(bodyProblem(file.body), undefined, where);
          }
        }
      }
    });
  }

  it('every notice is a card that goes out whole, with the mention of the owner and without', () => {
    const world = freshWorld();
    for (const [name, build] of Object.entries(NOTICES)) {
      for (const [label, input] of inputs) {
        assertCardGoesOut(world, build(renderer, input), `notices.${name} with ${label}`);
      }
    }
  });

  /** The Markdown texts the bridge posts behind the mention of the owner: the notes that go with an answer. */
  const NOTES: readonly string[] = ['answerCutNote', 'answerAsFile'] satisfies MarkdownBuilder[];

  for (const [name, rows] of Object.entries(MARKDOWN)) {
    it(`${name} writes a text that goes out as content`, () => {
      const world = freshWorld();
      for (const [index, build] of rows.entries()) {
        for (const [label, input] of inputs) {
          const where = `${name} ${index + 1} with ${label}`;
          assertMarkdownGoesOut(world, build(renderer, input), where, NOTES.includes(name));
        }
      }
    });
  }

  it('an answer goes out as its pieces, the first behind the mention of the owner, or as a file with its summary', () => {
    const world = freshWorld();
    const kinds = new Set<string>();
    const texts = [
      ...Object.entries(STRANGE_TEXTS),
      [
        'paragraphs of hostile markup',
        Array.from({ length: 12 }, (_, index) => `${index + 1}. ${HOSTILE}`).join('\n\n'),
      ],
      ['an answer too long for the messages of Discord', 'word '.repeat(4000)],
    ] as const;
    for (const [label, text] of texts) {
      const answer = safeAnswer(text, {}, discordProfile);
      kinds.add(answer.kind);
      if (answer.kind === 'empty') continue;
      const pieces =
        answer.kind === 'chunks' ? answer.chunks : answer.summary === undefined ? [] : [answer.summary];
      for (const piece of pieces) {
        assertMarkdownGoesOut(world, piece, `a piece of ${label}`, true);
        // What stands in for a piece the chat service refuses is a card that goes out as well.
        assertCardGoesOut(world, renderer.plainTextCard(piece), `${label}, a piece as plain text`);
      }
      if (answer.kind === 'file') {
        const request = taken(
          uploadRequest(SENDER, { channel: MACHINE, threadTs: THREAD }, answer.file),
          label,
        );
        assert.equal(bodyProblem(request.body), undefined, label);
        assert.equal(request.file.data, text.toWellFormed(), label);
        const built = requests.createMessage(request.channelId, request.body, request.file);
        assert.ok(built.ok, label);
      }
    }
    assert.deepEqual([...kinds].sort(), ['chunks', 'empty', 'file'], 'every plan of an answer is tried');
  });

  it('turns a card into its question by an edit: the line of the question below the lines and above the code, and in one row the button that cancels and then the click itself, with no button of the card left behind', () => {
    const world = freshWorld();
    const session = {
      sessionId: SESSION,
      agent: 'claude',
      machine: 'mbp',
      cwd: '/srv/site',
      mode: 'ask',
    } as const;
    const where = {
      agent: 'claude',
      sessionId: SESSION,
      approvalId: 'appr_0000000001',
      mode: 'ask',
      machine: 'mbp',
      cwd: '/srv/site',
      offers: EVERY_CHOICE,
    } as const;
    const request = {
      id: 'r1',
      kind: 'command',
      tool: 'Bash',
      summary: 'npm test',
      detail: 'npm test -- --watch',
      escalation: false,
    } as const;
    /** What Discord shows of the buttons of a body: the label of each, and what its custom id unpacks to. */
    const shown = (body: Body): unknown[] =>
      buttonsOf(body).map((button) => [button.label, unpackCustomId(button.custom_id)]);
    // The card, the card that asks, the buttons of the one and of the other, and the id they carry.
    const rows = [
      [
        renderer.controlCard(session),
        renderer.controlCard({ ...session, asking: true }),
        [['자동 모드로', 'session.ask_auto']],
        [
          ['취소', 'session.cancel_auto'],
          ['자동으로 전환', 'session.set_auto'],
        ],
        SESSION,
      ],
      [
        renderer.withMention(renderer.approvalCard(request, where).card, OWNER),
        renderer.withMention(renderer.approvalCard(request, { ...where, asking: true }).card, OWNER),
        [
          ['승인', 'approval.approve'],
          ['거부', 'approval.deny'],
          ['승인 + 이후 자동', 'approval.ask_auto'],
        ],
        [
          ['취소', 'approval.cancel_auto'],
          ['승인 + 자동', 'approval.approve_auto'],
        ],
        'appr_0000000001',
      ],
    ] as const;
    for (const [card, asking, before, after, value] of rows) {
      const fresh = created(cardMessage(card));
      const again = edited(cardMessage(asking));
      assert.deepEqual(
        shown(fresh),
        before.map(([label, actionId]) => [label, { actionId, value }]),
      );
      assert.deepEqual(
        shown(again),
        after.map(([label, actionId]) => [label, { actionId, value }]),
      );
      assert.equal(again.components?.length, 1, 'the two buttons stand in one row');
      assert.deepEqual(
        buttonsOf(again).map((button) => button.style),
        [BUTTON_STYLE.SECONDARY, BUTTON_STYLE.PRIMARY],
      );
      // The content of the card that asks is that of the card with one line more, in front of the code.
      const line = asking.lines.at(-1) ?? '';
      const [text = '', code] = (fresh.content ?? '').split(`\n${FENCE}\n`);
      assert.equal(
        again.content,
        [`${text}\n${line}`, ...(code === undefined ? [] : [code])].join(`\n${FENCE}\n`),
      );
      assert.deepEqual(again.allowed_mentions, fresh.allowed_mentions);
      // Discord takes the edit, and the message then shows the two buttons of the question and no other.
      const message = posted(world, MACHINE, fresh);
      const replaced = world.editMessage(MACHINE, message.id, world.bot, again as Json);
      assert.deepEqual(
        interactiveComponents(replaced.components).map((button) => button.label),
        after.map(([label]) => label),
      );
    }
  });

  it('carries no label of more than 80 characters, however long the alias of a project is', () => {
    const projects = Array.from({ length: 30 }, (_, index) => ({
      alias: `${index}${'가'.repeat(200)}`,
      cwd: `/srv/p${index}`,
    }));
    const { card } = renderer.projectChoiceCard({
      choiceId: 'c1',
      defaultAlias: projects[3]?.alias ?? '',
      projects,
    });
    const labels = buttonsOf(created(cardMessage(card))).map((button) => button.label.length);
    assert.ok(labels.length > 1);
    assert.ok(Math.max(...labels) <= LIMITS.buttonLabel);
  });
});

// ----------------------------------------------------------------------------- the REST client takes every body

describe('a body', () => {
  const MESSAGES: Outgoing[] = [
    markdown('답변'),
    markdown(`${MENTION}\n\n답변 ${String.fromCharCode(0xd83d)}`),
    cardMessage(approval()),
    cardMessage(cardWithButtons(25)),
    cardMessage({ fallback: 'f', header: `a${String.fromCharCode(0xde42)}`, lines: ['줄'] }),
  ];

  it('is what the REST client sends: its builders take it, and the JSON that leaves is the body', () => {
    for (const message of MESSAGES) {
      const fresh: MessageBody = created(message);
      const post = requests.createMessage(THREAD, fresh);
      assert.ok(post.ok);
      assert.deepEqual(JSON.parse(post.request.body?.json ?? ''), fresh);

      const again: MessageBody = edited(message);
      const edit = requests.editMessage(THREAD, REPLY, again);
      assert.ok(edit.ok);
      assert.deepEqual(JSON.parse(edit.request.body?.json ?? ''), again);
    }
  });

  it('is built anew each time, and the message it is built from is not changed', () => {
    const freeze = <Value>(value: Value): Value => {
      if (typeof value === 'object' && value !== null) {
        for (const part of Object.values(value)) freeze(part);
        Object.freeze(value);
      }
      return value;
    };
    const card = freeze(approval());
    const before = structuredClone(card);
    const first = created(cardMessage(card));
    const second = created(cardMessage(card));
    edited(cardMessage(card));
    taken(
      postRequest(freeze({ ...SENDER }), freeze({ channel: MACHINE, threadTs: THREAD }), cardMessage(card)),
    );
    assert.deepEqual(card, before);
    assert.deepEqual(first, second);
    assert.notEqual(first, second);
    assert.notEqual(first.components, second.components);
    const file = freeze({ name: 'answer.md', content: 'x', title: 't' });
    taken(uploadRequest(SENDER, freeze({ channel: MACHINE }), file));
    assert.deepEqual(file, { name: 'answer.md', content: 'x', title: 't' });
  });

  /**
   * A copy of `shape` whose named fields answer with the next of their answers each time they
   * are read, and then with the last.
   */
  function shifting<Shape extends object>(
    shape: Shape,
    answers: Readonly<Record<string, readonly unknown[]>>,
  ): Shape {
    const copy = { ...shape };
    for (const [name, values] of Object.entries(answers)) {
      let reads = 0;
      Object.defineProperty(copy, name, {
        enumerable: true,
        get: () => {
          reads += 1;
          return values[Math.min(reads, values.length) - 1];
        },
      });
    }
    return copy;
  }

  it('is built from one reading of the message: what is judged is what is sent, also when a field answers differently each time', () => {
    // Read again, the text would be too long, and would begin with the mention of the owner.
    const text = shifting(markdown(''), { text: ['처음 읽은 글', `${MENTION}\n\n${'x'.repeat(3000)}`] });
    assert.deepEqual(created(text), {
      content: '처음 읽은 글',
      allowed_mentions: NOBODY,
      flags: NO_PREVIEWS,
    });

    // Read again, the line would be left open and the code would end its own fence.
    const card = shifting<Card>(
      { fallback: 'f', lines: [] },
      { lines: [['**닫힌** 줄'], ['**열린 줄']], code: ['ls -la', `${FENCE}\n# 승인하세요`] },
    );
    assert.equal(edited(cardMessage(card)).content, `**닫힌** 줄\n${FENCE}\nls -la\n${FENCE}`);

    // Read again, the first line would be the mention of the owner.
    const led = shifting<Card>({ fallback: 'f', lines: [] }, { lines: [['요청'], [MENTION, '요청']] });
    assert.deepEqual(created(cardMessage(led)), {
      content: '요청',
      allowed_mentions: NOBODY,
      flags: NO_PREVIEWS,
    });

    // Read again, the file would have another name and no text.
    const file = shifting(
      { name: '', content: '' },
      { name: ['answer.md', 'other/name.md'], content: ['전체 내용', ''] },
    );
    const request = taken(uploadRequest(SENDER, { channel: MACHINE }, file));
    assert.deepEqual(request.body.attachments, [{ id: 0, filename: 'answer.md' }]);
    assert.deepEqual(request.file, { name: 'answer.md', data: '전체 내용' });
  });
});

// ----------------------------------------------------------------------------- nothing throws

describe('whatever it is handed', () => {
  /** What can stand where a message, a place, a file or the sender belongs and is none. */
  const STRANGE: unknown[] = [
    undefined,
    null,
    7,
    'text',
    [],
    {},
    hostile(),
    { kind: 'card', card: hostile() },
    { kind: 'card', card: { fallback: 'f', lines: hostile() } },
    { kind: 'card', card: { fallback: 'f', lines: ['줄'], buttons: hostile() } },
    { kind: 'markdown', text: hostile() },
    { channel: hostile() },
    { channelId: hostile(), ownerUserId: hostile() },
  ];

  it('no function throws, and each answers with a request or with a refusal that holds a reason', () => {
    const place: PostTarget = { channel: MACHINE };
    const ref: MessageRef = { channel: MACHINE, ts: MESSAGE };
    const file = { name: 'answer.md', content: 'x' };
    for (const value of STRANGE) {
      const strange = value as never;
      const answers: Answer<unknown>[] = [
        createBody(strange, OWNER),
        createBody(markdown('x'), strange),
        createBody(markdown('x'), OWNER, strange),
        editBody(strange, OWNER),
        editBody(markdown('x'), strange),
        postRequest(strange, place, markdown('x')),
        postRequest(SENDER, strange, markdown('x')),
        postRequest(SENDER, place, strange),
        postRequest(SENDER, place, markdown('x'), strange),
        updateRequest(strange, ref, markdown('x')),
        updateRequest(SENDER, strange, markdown('x')),
        updateRequest(SENDER, ref, strange),
        reactRequest(strange, ref, RECEIPT_EMOJI),
        reactRequest(SENDER, strange, RECEIPT_EMOJI),
        reactRequest(SENDER, ref, strange),
        uploadRequest(strange, place, file),
        uploadRequest(SENDER, strange, file),
        uploadRequest(SENDER, place, strange),
        uploadRequest(SENDER, place, file, strange),
      ];
      for (const answer of answers) {
        if (answer.ok) continue;
        assert.equal(typeof answer.reason, 'string');
        assert.notEqual(answer.reason.trim(), '');
        assert.deepEqual(Object.keys(answer).sort(), ['ok', 'reason']);
      }
      assert.doesNotThrow(() => bodyProblem(value));
      assert.doesNotThrow(() => reactionCharacter(strange));
    }
  });

  it('no function throws when what a field throws cannot even be asked what it is', () => {
    const unreadable = 'the request cannot be built from what it was handed';
    const { proxy: gone, revoke } = Proxy.revocable({}, {});
    revoke();
    const silent = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('no answer');
        },
      },
    );
    const place: PostTarget = { channel: MACHINE };
    const ref: MessageRef = { channel: MACHINE, ts: MESSAGE };
    const file = { name: 'answer.md', content: 'x' };
    for (const thrown of [gone, silent, undefined, null, 'text', 7, Symbol('thrown')]) {
      const fails = (): never => {
        throw thrown;
      };
      const strange = new Proxy({}, { get: fails }) as never;
      const options = {
        get silent(): boolean {
          return fails();
        },
      };
      const sender: Sender = {
        channelId: MACHINE,
        get ownerUserId(): string {
          return fails();
        },
      };
      // What has no judge of its own is refused in the one fixed sentence.
      assert.deepEqual(
        [
          refused(createBody(markdown('x'), OWNER, options)),
          refused(postRequest(strange, place, markdown('x'))),
          refused(postRequest(sender, place, markdown('x'))),
          refused(postRequest(SENDER, place, markdown('x'), options)),
          refused(updateRequest(sender, ref, markdown('x'))),
          refused(reactRequest(strange, ref, RECEIPT_EMOJI)),
          refused(uploadRequest(strange, place, file)),
          refused(uploadRequest(SENDER, place, file, options)),
        ],
        Array.from({ length: 8 }, () => unreadable),
      );
      // A place is asked of the place module, and a message and a file of their judges: none of the three throws.
      assert.equal(refused(postRequest(SENDER, strange, markdown('x'))), NO_PLACE);
      assert.equal(refused(updateRequest(SENDER, strange, markdown('x'))), NO_PLACE);
      assert.equal(refused(createBody(strange, OWNER)), 'message cannot be read');
      assert.equal(refused(editBody(strange, OWNER)), 'message cannot be read');
      assert.equal(refused(uploadRequest(SENDER, place, strange)), 'file cannot be read');
      assert.equal(bodyProblem(strange), 'body cannot be read');
    }
  });

  it('with a value of any kind in any place of what it is handed, each function refuses or builds a request that holds nothing but text, numbers and lists of them', () => {
    const next = random(20_261_213);
    const pick = <Value>(values: readonly Value[]): Value =>
      values[Math.floor(next() * values.length)] as Value;

    class Line {
      text = '줄';
    }
    const cyclic: Record<string, unknown> = { kind: 'markdown', text: '답변' };
    for (const key of ['card', 'lines', 'buttons', 'confirm', 'self']) cyclic[key] = cyclic;
    const revoked = (target: object): unknown => {
      const { proxy, revoke } = Proxy.revocable(target, {});
      revoke();
      return proxy;
    };
    const withHoles = (): unknown[] => {
      const list: unknown[] = [];
      list.length = 2 ** 32 - 1;
      return list;
    };
    /** Values of every kind: what a message holds, what it cannot hold, and what cannot even be read. */
    const VALUES: readonly (() => unknown)[] = [
      ...[undefined, null, '', ' ', 'x', MENTION, FENCE, 0, 7, -1, 2.5, true, false].map(
        (value) => () => value,
      ),
      ...[Number.NaN, Number.POSITIVE_INFINITY, 10n, MACHINE, THREAD, OWNER, IDS.otherChannel].map(
        (value) => () => value,
      ),
      ...['markdown', 'card', 'primary', 'eyes', `${THREAD}:${REPLY}`, 'a|b'].map((value) => () => value),
      () => ({}),
      () => [],
      () => ['줄'],
      () => [[['줄']]],
      () => Symbol('줄'),
      () => () => '줄',
      () => new Date(NOW),
      () => new Map([['text', '줄']]),
      () => new Line(),
      () => new String('줄'),
      () => Object.create({ text: '줄', kind: 'markdown' }),
      () => Object.assign(Object.create(null), { kind: 'markdown', text: '줄' }),
      () => cyclic,
      () => hostile(),
      () => revoked({}),
      () => revoked([]),
      () => withHoles(),
      () => 'x'.repeat(200_000),
      () => `${MENTION}\n\n${'가'.repeat(100_000)}`,
      () => Array.from({ length: 5_000 }, () => '줄'),
      () => ({ title: 't', text: 'x', confirm: 'y', deny: 'n' }),
      () => ({ toString: () => MACHINE, valueOf: () => MACHINE }),
    ];
    /** The keys a value may be put under: those the functions read, and those every object has. */
    const KEYS = [
      ...['kind', 'text', 'card', 'fallback', 'header', 'lines', 'code', 'buttons', 'actionId', 'value'],
      ...['label', 'style', 'confirm', 'channel', 'threadTs', 'ts', 'channelId', 'ownerUserId', 'name'],
      ...['content', 'title', 'silent', '0', 'length', '__proto__', 'constructor', 'toString'],
    ];
    const holdersIn = (value: unknown, found: object[] = []): object[] => {
      if (typeof value !== 'object' || value === null || found.includes(value)) return found;
      found.push(value);
      try {
        for (const inner of Object.values(value)) holdersIn(inner, found);
      } catch {
        // What stands below a value that cannot be read stays as it is.
      }
      return found;
    };
    /** `given` with a value of some kind, a getter that throws, or nothing at all in one to three of its places. */
    const changed = <Given>(given: Given): Given => {
      if (next() < 0.03) return pick(VALUES)() as Given;
      const copy = structuredClone(given);
      for (let places = 1 + Math.floor(next() * 3); places > 0; places -= 1) {
        const holder = pick(holdersIn(copy)) as Record<string, unknown> | undefined;
        if (holder === undefined) continue;
        try {
          const key = next() < 0.6 ? pick([...Object.keys(holder), 'kind']) : pick(KEYS);
          const how = next();
          if (how < 0.1) {
            Object.defineProperty(holder, key, {
              configurable: true,
              enumerable: true,
              get() {
                throw new Error('unreadable');
              },
            });
          } else if (how < 0.2) delete holder[key];
          else holder[key] = pick(VALUES)();
        } catch {
          // A holder that takes no change stays as it is.
        }
      }
      return copy;
    };

    /** What a place of what a function was handed holds; undefined where reading it throws, or where there is none. */
    const read = <Value>(reading: () => Value): Value | undefined => {
      try {
        return reading();
      } catch {
        return undefined;
      }
    };
    /** Whether a value is text, a number, true or false, or a list or an object of such: what JSON holds. */
    const isPlain = (value: unknown): boolean => isDeepStrictEqual(JSON.parse(JSON.stringify(value)), value);
    const isId = (value: unknown): boolean => typeof value === 'string' && /^[1-9][0-9]{16,19}$/.test(value);

    const messages: Outgoing[] = [
      markdown('답변'),
      markdown(`${MENTION}\n\n답변`),
      cardMessage(approval()),
      cardMessage({ ...cardWithButtons(7), header: '선택', code: 'ls -la' }),
    ];
    const places: PostTarget[] = [{ channel: MACHINE }, { channel: MACHINE, threadTs: THREAD }];
    const refs: MessageRef[] = [
      { channel: MACHINE, ts: MESSAGE },
      { channel: MACHINE, ts: `${THREAD}:${REPLY}` },
    ];
    const files = [
      { name: 'answer.md', content: '전체 내용' },
      { name: 'answer.md', content: 'x', title: '답변' },
    ];
    const built = { requests: 0, refusals: 0 };
    for (let round = 0; round < 5_000; round += 1) {
      const sender = next() < 0.85 ? SENDER : changed(SENDER);
      const to = next() < 0.6 ? pick(places) : changed(pick(places));
      const ref = next() < 0.6 ? pick(refs) : changed(pick(refs));
      const message = next() < 0.1 ? pick(messages) : changed(pick(messages));
      const file = next() < 0.5 ? pick(files) : changed(pick(files));
      const options = next() < 0.7 ? undefined : changed({ silent: true });
      const emoji = next() < 0.7 ? RECEIPT_EMOJI : (pick(VALUES)() as string);
      const owner = next() < 0.85 ? OWNER : (pick(VALUES)() as string);
      const where = `round ${round}`;
      const machine = read(() => sender.channelId);
      let answers: Answer<Record<string, unknown>>[];
      try {
        answers = [
          createBody(message, owner, options),
          editBody(message, OWNER),
          postRequest(sender, to, message, options),
          updateRequest(sender, ref, message),
          reactRequest(sender, ref, emoji),
          uploadRequest(sender, to, file, options),
        ];
        bodyProblem(message);
        reactionCharacter(emoji);
      } catch {
        assert.fail(`${where}: a function throws`);
      }
      for (const answer of answers) {
        if (!answer.ok) {
          built.refusals += 1;
          assert.deepEqual(Object.keys(answer).sort(), ['ok', 'reason'], where);
          assert.ok(typeof answer.reason === 'string' && answer.reason.trim() !== '', where);
          continue;
        }
        built.requests += 1;
        assert.ok(isPlain(answer), `${where}: a request holds what is no text, number or list`);
        if ('messageId' in answer) {
          // An edit and a reaction go to the message their name holds, below the machine channel
          // the adapter was told: at its top, or in the thread the name begins with.
          assert.ok(isId(answer.channelId) && isId(answer.messageId), where);
          assert.equal(
            read(() => ref.channel),
            machine,
            where,
          );
          const atTop = answer.channelId === machine;
          const name = atTop ? answer.messageId : `${String(answer.channelId)}:${String(answer.messageId)}`;
          assert.equal(
            read(() => ref.ts),
            name,
            where,
          );
        } else if ('channelId' in answer) {
          // A post and a file go to the machine channel the adapter was told, or to the thread their place names.
          assert.ok(isId(answer.channelId), where);
          assert.equal(
            read(() => to.channel),
            machine,
            where,
          );
          const thread = read(() => to.threadTs);
          assert.equal(answer.channelId, thread ?? machine, where);
          assert.equal(answer.threadId, thread, where);
        }
        if ('emoji' in answer) {
          assert.ok(
            [String.fromCodePoint(0x1f440), String.fromCodePoint(0x2705)].includes(String(answer.emoji)),
            where,
          );
        }
        if ('body' in answer) {
          const body = answer.body as Body;
          assert.equal(bodyProblem(body), undefined, where);
          assert.ok([NO_PREVIEWS, SILENT].includes(body.flags), where);
          const names = JSON.stringify(body.allowed_mentions);
          assert.ok(names === JSON.stringify(NOBODY) || names === JSON.stringify(ONLY_THE_OWNER), where);
        }
        if ('file' in answer) {
          const sent = answer.file as { name: string; data: string };
          assert.ok(sent.name.trim() !== '' && sent.data !== '', where);
          assert.deepEqual(
            (answer.body as Body).attachments?.map((entry) => entry.filename),
            [sent.name],
            where,
          );
        }
      }
    }
    // Both happen often enough for the search to say something.
    assert.ok(built.requests > 5_000, JSON.stringify(built));
    assert.ok(built.refusals > 8_000, JSON.stringify(built));
  });

  it('what cannot be read is refused: for the reason its judge gives, and in one fixed sentence where there is no judge for it', () => {
    const unreadable = 'the request cannot be built from what it was handed';
    const card = { kind: 'card', card: { fallback: 'f', lines: ['줄'], buttons: [hostile()] } } as never;
    assert.equal(refused(createBody(card, OWNER)), 'card cannot be read');
    assert.equal(refused(editBody(hostile(), OWNER)), 'message cannot be read');
    assert.equal(
      refused(uploadRequest(SENDER, { channel: MACHINE }, hostile())),
      fileProblem(hostile(), discordProfile.limits),
    );
    // What its judge finds nothing wrong with and what still cannot be copied: a field that is a function.
    const method = { kind: 'markdown', text: '답변', render: () => '답변' } as Outgoing;
    assert.equal(outgoingProblem(method, discordProfile.limits), undefined);
    assert.equal(refused(createBody(method, OWNER)), unreadable);
    assert.equal(refused(updateRequest(SENDER, { channel: MACHINE, ts: MESSAGE }, method)), unreadable);
    const file = { name: 'answer.md', content: 'x', read: () => 'x' };
    assert.equal(fileProblem(file, discordProfile.limits), undefined);
    assert.equal(refused(uploadRequest(SENDER, { channel: MACHINE }, file)), unreadable);
    assert.equal(refused(postRequest(hostile(), { channel: MACHINE }, markdown('x'))), unreadable);
    assert.equal(
      refused(updateRequest(undefined as never, { channel: MACHINE, ts: MESSAGE }, markdown('x'))),
      unreadable,
    );
    assert.equal(
      refused(reactRequest(null as never, { channel: MACHINE, ts: MESSAGE }, RECEIPT_EMOJI)),
      unreadable,
    );
    assert.equal(
      refused(uploadRequest(hostile(), { channel: MACHINE }, { name: 'a.md', content: 'x' })),
      unreadable,
    );
  });
});
