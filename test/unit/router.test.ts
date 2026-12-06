import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { Command, Task, UnknownCommand } from '../../src/core/directives.ts';
import type { Intent, Notice, RouterContext } from '../../src/core/router.ts';
import { route } from '../../src/core/router.ts';
import type { InboundMessage, ThreadRef } from '../../src/core/types.ts';

// Two machines, each with its own bot, in one workspace. Both bots are members of CHANNEL and
// receive every message posted there. DM_A is the owner's direct-message channel with bot A,
// so only bot A ever receives what is posted in it.
const BOT_A = 'U0000000001';
const BOT_B = 'U0000000002';
const OWNER = 'U0000000007';
const COLLEAGUE = 'U0000000009';
const TEAM = 'T0000000003';
const CHANNEL = 'C0000000002';
const DM_A = 'D0000000004';
const ROOT_TS = '1700000000.000100';
const TS = '1700000000.000200';
const ALIASES = ['scratch', 'bookmarks'];

const A = `<@${BOT_A}>`;
const B = `<@${BOT_B}>`;
const SOMEONE = `<@${COLLEAGUE}>`;

const channelTop: ThreadRef = { channel: CHANNEL, threadTs: TS };
const channelThread: ThreadRef = { channel: CHANNEL, threadTs: ROOT_TS };
const dmTop: ThreadRef = { channel: DM_A, threadTs: TS };
const dmThread: ThreadRef = { channel: DM_A, threadTs: ROOT_TS };

type Shape = { text: string; surface?: 'dm' | 'channel'; reply?: boolean; hasFiles?: boolean };

/** Mentions are derived from the text so the two can never disagree in a fixture. */
function mentionsIn(text: string): string[] {
  return [...text.matchAll(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g)].map((match) => match[1] ?? '');
}

function message({ text, surface = 'channel', reply = false, hasFiles = false }: Shape): InboundMessage {
  return {
    kind: 'message',
    ref: { channel: surface === 'dm' ? DM_A : CHANNEL, ts: TS },
    ...(reply && { threadTs: ROOT_TS }),
    surface,
    teamId: TEAM,
    userId: OWNER,
    text,
    mentions: mentionsIn(text),
    hasFiles,
  };
}

/**
 * What one machine knows: whether the thread is one of its own (it holds one of its sessions, or
 * a task of its waits there for the owner to choose its project), and its channel binding.
 */
type Machine = { owns?: boolean; bound?: string };

function context(selfUserId: string, { owns = false, bound }: Machine = {}): RouterContext {
  return { selfUserId, ownsThread: () => owns, boundProject: () => bound, aliases: ALIASES };
}

const ignore = (reason: string): Intent => ({ kind: 'ignore', reason });
const newTask = (thread: ThreadRef, task: Task, attachmentsIgnored = false): Intent => ({
  kind: 'new_task',
  thread,
  task,
  attachmentsIgnored,
});
const followUp = (thread: ThreadRef, text: string, attachmentsIgnored = false): Intent => ({
  kind: 'follow_up',
  thread,
  text,
  attachmentsIgnored,
});
const command = (scope: 'thread' | 'top', thread: ThreadRef, parsed: Command | UnknownCommand): Intent => ({
  kind: 'command',
  scope,
  thread,
  command: parsed,
});
const notice = (thread: ThreadRef, kind: Notice, detail?: string): Intent =>
  detail === undefined
    ? { kind: 'notice', thread, notice: kind }
    : { kind: 'notice', thread, notice: kind, detail };

const NOT_ADDRESSED = ignore('not_addressed');
const ADDRESSED_TO_OTHER = ignore('addressed_to_other');
const HELP: Command = { name: 'help', args: [] };

const acts = (intent: Intent): boolean => intent.kind !== 'ignore';

type View = Machine & { expect: Intent };

type Row = {
  name: string;
  message: Shape;
  /** Bot A's knowledge and what it must do. */
  a: View;
  /** Bot B's. `not_delivered` when the event never reaches it: a direct message goes to one bot only. */
  b: View | 'not_delivered';
};

const bound = 'bookmarks';

const rows: Record<string, Row[]> = {
  'rule 1: direct message, top level': [
    {
      name: 'plain text starts a task in the thread the message opens',
      message: { surface: 'dm', text: 'fix it' },
      a: { expect: newTask(dmTop, { prompt: 'fix it' }) },
      b: 'not_delivered',
    },
    {
      name: 'directives are parsed',
      message: { surface: 'dm', text: 'auto: codex: [bookmarks] run' },
      a: { expect: newTask(dmTop, { agent: 'codex', mode: 'auto', project: 'bookmarks', prompt: 'run' }) },
      b: 'not_delivered',
    },
    {
      name: 'a keyword glued to prose is prompt: the task does not start in mode auto',
      message: { surface: 'dm', text: 'auto:complete 기능 설명해줘' },
      a: { expect: newTask(dmTop, { prompt: 'auto:complete 기능 설명해줘' }) },
      b: 'not_delivered',
    },
    {
      name: 'an agent keyword glued to prose is prompt: the task runs with the default agent',
      message: { surface: 'dm', text: 'codex:fix' },
      a: { expect: newTask(dmTop, { prompt: 'codex:fix' }) },
      b: 'not_delivered',
    },
    {
      name: 'glued directives count when the last one is properly ended',
      message: { surface: 'dm', text: 'auto:codex:[bookmarks] run' },
      a: { expect: newTask(dmTop, { agent: 'codex', mode: 'auto', project: 'bookmarks', prompt: 'run' }) },
      b: 'not_delivered',
    },
    {
      name: 'no project is filled in: what a direct message without one runs in is for the bridge to say',
      message: { surface: 'dm', text: 'fix it' },
      a: { bound, expect: newTask(dmTop, { prompt: 'fix it' }) },
      b: 'not_delivered',
    },
    {
      name: 'a command',
      message: { surface: 'dm', text: '!상태' },
      a: { expect: command('top', dmTop, { name: 'status', args: [] }) },
      b: 'not_delivered',
    },
    {
      name: 'an unknown command stays a command',
      message: { surface: 'dm', text: '!frobnicate now' },
      a: { expect: command('top', dmTop, { unknown: 'frobnicate' }) },
      b: 'not_delivered',
    },
    {
      name: 'an unknown project is asked about',
      message: { surface: 'dm', text: '[bookmark] fix it' },
      a: { expect: notice(dmTop, 'unknown_project', 'bookmark') },
      b: 'not_delivered',
    },
    {
      name: 'a bracketed prose tag is not a project',
      message: { surface: 'dm', text: '[긴급] 서버가 죽었어' },
      a: { expect: newTask(dmTop, { prompt: '[긴급] 서버가 죽었어' }) },
      b: 'not_delivered',
    },
    {
      name: 'files without text are refused',
      message: { surface: 'dm', text: '', hasFiles: true },
      a: { expect: notice(dmTop, 'attachments_unsupported') },
      b: 'not_delivered',
    },
    {
      name: 'files with text: the task starts and the files are reported as ignored',
      message: { surface: 'dm', text: 'look at this', hasFiles: true },
      a: { expect: newTask(dmTop, { prompt: 'look at this' }, true) },
      b: 'not_delivered',
    },
    {
      name: 'files with only directives are refused like files without text',
      message: { surface: 'dm', text: 'claude:', hasFiles: true },
      a: { expect: notice(dmTop, 'attachments_unsupported') },
      b: 'not_delivered',
    },
    {
      name: 'a leading mention of the bot is stripped',
      message: { surface: 'dm', text: `${A} fix it` },
      a: { expect: newTask(dmTop, { prompt: 'fix it' }) },
      b: 'not_delivered',
    },
    {
      name: 'a mention of someone else does not matter here',
      message: { surface: 'dm', text: `${B} fix it` },
      a: { expect: newTask(dmTop, { prompt: `${B} fix it` }) },
      b: 'not_delivered',
    },
    {
      name: 'only directives: nothing to run, so help',
      message: { surface: 'dm', text: 'claude:' },
      a: { expect: command('top', dmTop, HELP) },
      b: 'not_delivered',
    },
    {
      name: 'a command behind directives is a command, never a prompt',
      message: { surface: 'dm', text: 'claude: !stop' },
      a: { expect: command('top', dmTop, { name: 'stop', args: [] }) },
      b: 'not_delivered',
    },
    {
      name: 'an unknown command behind a mode directive does not start an automatic task',
      message: { surface: 'dm', text: 'auto: !frobnicate now' },
      a: { expect: command('top', dmTop, { unknown: 'frobnicate' }) },
      b: 'not_delivered',
    },
    {
      name: 'a command behind a bracket without a space is still a command',
      message: { surface: 'dm', text: '[bookmarks]!stop' },
      a: { expect: command('top', dmTop, { name: 'stop', args: [] }) },
      b: 'not_delivered',
    },
    {
      // "auto:" is no directive here (nothing behind the colon makes it one), so no mode is chosen.
      // The command behind it is still a command: it stops, and no agent is started with "auto:!stop".
      name: 'a command glued to a keyword is a command, and the keyword switches nothing on',
      message: { surface: 'dm', text: 'auto:!stop' },
      a: { expect: command('top', dmTop, { name: 'stop', args: [] }) },
      b: 'not_delivered',
    },
    {
      name: 'a command glued to several keywords and an alias',
      message: { surface: 'dm', text: 'auto:codex:scratch:！중지 all' },
      a: { expect: command('top', dmTop, { name: 'stop', args: ['all'] }) },
      b: 'not_delivered',
    },
    {
      name: 'a command glued to a keyword behind a directive that counts',
      message: { surface: 'dm', text: 'claude: auto:!status' },
      a: { expect: command('top', dmTop, { name: 'status', args: [] }) },
      b: 'not_delivered',
    },
    {
      name: 'an unknown command glued to a keyword is answered, not run as a task',
      message: { surface: 'dm', text: 'auto:!frobnicate now' },
      a: { expect: command('top', dmTop, { unknown: 'frobnicate' }) },
      b: 'not_delivered',
    },
    {
      name: 'a command behind a keyword and an invisible character',
      message: { surface: 'dm', text: 'auto:\u200B!stop' },
      a: { expect: command('top', dmTop, { name: 'stop', args: [] }) },
      b: 'not_delivered',
    },
    {
      name: 'a command behind a keyword and a mention',
      message: { surface: 'dm', text: `auto:${B} !stop` },
      a: { expect: command('top', dmTop, { name: 'stop', args: [] }) },
      b: 'not_delivered',
    },
    {
      name: 'a keyword glued to prose is prose, also when a command mark comes later',
      message: { surface: 'dm', text: 'auto:complete !stop' },
      a: { expect: newTask(dmTop, { prompt: 'auto:complete !stop' }) },
      b: 'not_delivered',
    },
    {
      name: 'a word that is no keyword glued to a command mark is prose',
      message: { surface: 'dm', text: 'note:!stop' },
      a: { expect: newTask(dmTop, { prompt: 'note:!stop' }) },
      b: 'not_delivered',
    },
    {
      name: 'a command behind an unknown project is still a command',
      message: { surface: 'dm', text: '[bookmark] !중지' },
      a: { expect: command('top', dmTop, { name: 'stop', args: [] }) },
      b: 'not_delivered',
    },
    {
      name: 'a command behind a mention of someone else is a command, never a prompt',
      message: { surface: 'dm', text: `${B} !stop all` },
      a: { expect: command('top', dmTop, { name: 'stop', args: ['all'] }) },
      b: 'not_delivered',
    },
  ],

  'rule 2: reply in a channel thread': [
    {
      name: 'no mention, in the thread of A',
      message: { reply: true, text: 'one more thing' },
      a: { owns: true, expect: followUp(channelThread, 'one more thing') },
      b: { expect: NOT_ADDRESSED },
    },
    {
      name: 'no mention, in the thread of B',
      message: { reply: true, text: 'one more thing' },
      a: { expect: NOT_ADDRESSED },
      b: { owns: true, expect: followUp(channelThread, 'one more thing') },
    },
    {
      name: 'the owner of the thread is addressed',
      message: { reply: true, text: `${A} one more thing` },
      a: { owns: true, expect: followUp(channelThread, 'one more thing') },
      b: { expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'a command needs no mention inside the own thread',
      message: { reply: true, text: '!stop' },
      a: { owns: true, expect: command('thread', channelThread, { name: 'stop', args: [] }) },
      b: { expect: NOT_ADDRESSED },
    },
    {
      name: 'a command with a mention',
      message: { reply: true, text: `${A} !mode auto` },
      a: { owns: true, expect: command('thread', channelThread, { name: 'mode', args: ['auto'] }) },
      b: { expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'an unknown command is not forwarded as a follow-up',
      message: { reply: true, text: '!frobnicate' },
      a: { owns: true, expect: command('thread', channelThread, { unknown: 'frobnicate' }) },
      b: { expect: NOT_ADDRESSED },
    },
    {
      name: 'the other bot is addressed in the thread of A: A stays silent, B explains',
      message: { reply: true, text: `${B} what do you think` },
      a: { owns: true, expect: ADDRESSED_TO_OTHER },
      b: { expect: notice(channelThread, 'foreign_thread') },
    },
    {
      name: 'a person is addressed in the thread of A',
      message: { reply: true, text: `${SOMEONE} fyi` },
      a: { owns: true, expect: ADDRESSED_TO_OTHER },
      b: { expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'a bot is addressed in a thread nobody owns',
      message: { reply: true, text: `${A} continue` },
      a: { expect: notice(channelThread, 'foreign_thread') },
      b: { expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'a command addressed to a bot in a thread it does not own',
      message: { reply: true, text: `${A} !status` },
      a: { expect: notice(channelThread, 'foreign_thread') },
      b: { expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'no mention in a thread nobody owns',
      message: { reply: true, text: 'continue' },
      a: { expect: NOT_ADDRESSED },
      b: { expect: NOT_ADDRESSED },
    },
    {
      name: 'a command without a mention in a thread nobody owns',
      message: { reply: true, text: '!status' },
      a: { expect: NOT_ADDRESSED },
      b: { expect: NOT_ADDRESSED },
    },
    {
      name: 'directives are not parsed in a reply',
      message: { reply: true, text: 'codex: auto: [bookmarks] run' },
      a: { owns: true, expect: followUp(channelThread, 'codex: auto: [bookmarks] run') },
      b: { expect: NOT_ADDRESSED },
    },
    {
      name: 'an unknown project is not looked for in a reply',
      message: { reply: true, text: `${A} [bookmark] todo: fix it` },
      a: { owns: true, expect: followUp(channelThread, '[bookmark] todo: fix it') },
      b: { expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'files without text are refused',
      message: { reply: true, text: '', hasFiles: true },
      a: { owns: true, expect: notice(channelThread, 'attachments_unsupported') },
      b: { expect: NOT_ADDRESSED },
    },
    {
      name: 'files with text: forwarded, files reported as ignored',
      message: { reply: true, text: 'see the screenshot', hasFiles: true },
      a: { owns: true, expect: followUp(channelThread, 'see the screenshot', true) },
      b: { expect: NOT_ADDRESSED },
    },
    {
      name: 'only a mention: nothing to forward, so help',
      message: { reply: true, text: A },
      a: { owns: true, expect: command('thread', channelThread, HELP) },
      b: { expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'a command behind a second mention is a command, not a follow-up',
      message: { reply: true, text: `${A} ${B} !stop` },
      a: { owns: true, expect: command('thread', channelThread, { name: 'stop', args: [] }) },
      b: { expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'a comma after the mention does not turn a command into a follow-up',
      message: { reply: true, text: `${A}, !stop` },
      a: { owns: true, expect: command('thread', channelThread, { name: 'stop', args: [] }) },
      b: { expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'a colon after the mention does not turn a command into a follow-up',
      message: { reply: true, text: `${A}: !mode ask` },
      a: { owns: true, expect: command('thread', channelThread, { name: 'mode', args: ['ask'] }) },
      b: { expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'punctuation after the mention is not forwarded',
      message: { reply: true, text: `${A}, one more thing` },
      a: { owns: true, expect: followUp(channelThread, 'one more thing') },
      b: { expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'directives in front of a command are not parsed in a reply either',
      message: { reply: true, text: 'claude: !stop' },
      a: { owns: true, expect: followUp(channelThread, 'claude: !stop') },
      b: { expect: NOT_ADDRESSED },
    },
    {
      name: 'a channel binding plays no part in a reply',
      message: { reply: true, text: 'one more thing' },
      a: { owns: true, bound, expect: followUp(channelThread, 'one more thing') },
      b: { bound, expect: NOT_ADDRESSED },
    },
  ],

  'rule 2: reply in a direct-message thread': [
    {
      name: 'no mention, own thread',
      message: { surface: 'dm', reply: true, text: 'one more thing' },
      a: { owns: true, expect: followUp(dmThread, 'one more thing') },
      b: 'not_delivered',
    },
    {
      name: 'the bot is addressed, own thread',
      message: { surface: 'dm', reply: true, text: `${A} one more thing` },
      a: { owns: true, expect: followUp(dmThread, 'one more thing') },
      b: 'not_delivered',
    },
    {
      name: 'a command in the own thread',
      message: { surface: 'dm', reply: true, text: '!중지' },
      a: { owns: true, expect: command('thread', dmThread, { name: 'stop', args: [] }) },
      b: 'not_delivered',
    },
    {
      name: 'someone else is addressed in the own thread',
      message: { surface: 'dm', reply: true, text: `${B} look` },
      a: { owns: true, expect: ADDRESSED_TO_OTHER },
      b: 'not_delivered',
    },
    {
      name: 'directives are not parsed in a reply',
      message: { surface: 'dm', reply: true, text: 'claude: [scratch] again' },
      a: { owns: true, expect: followUp(dmThread, 'claude: [scratch] again') },
      b: 'not_delivered',
    },
    {
      name: 'no session and no mention',
      message: { surface: 'dm', reply: true, text: 'one more thing' },
      a: { expect: notice(dmThread, 'no_session') },
      b: 'not_delivered',
    },
    {
      // The thread is the bot's own although no session lives in it yet: what the reply leads to
      // there is for the bridge to say, and the router hands it over like any other.
      name: 'a reply in the thread of a task that waits for its project',
      message: { surface: 'dm', reply: true, text: 'and the docs', hasFiles: true },
      a: { owns: true, expect: followUp(dmThread, 'and the docs', true) },
      b: 'not_delivered',
    },
    {
      name: 'a command in the thread of a task that waits for its project',
      message: { surface: 'dm', reply: true, text: '!stop all' },
      a: { owns: true, expect: command('thread', dmThread, { name: 'stop', args: ['all'] }) },
      b: 'not_delivered',
    },
    {
      name: 'no session, the bot is addressed',
      message: { surface: 'dm', reply: true, text: `${A} one more thing` },
      a: { expect: notice(dmThread, 'no_session') },
      b: 'not_delivered',
    },
    {
      name: 'no session, a command',
      message: { surface: 'dm', reply: true, text: '!status' },
      a: { expect: notice(dmThread, 'no_session') },
      b: 'not_delivered',
    },
    {
      name: 'no session, someone else is addressed',
      message: { surface: 'dm', reply: true, text: `${B} one more thing` },
      a: { expect: ADDRESSED_TO_OTHER },
      b: 'not_delivered',
    },
  ],

  'rule 3: channel, top level': [
    {
      name: 'addressed to A in a channel A has bound',
      message: { text: `${A} fix it` },
      a: { bound, expect: newTask(channelTop, { project: 'bookmarks', prompt: 'fix it' }) },
      b: { bound: 'scratch', expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'addressed to B in a channel B has bound',
      message: { text: `${B} fix it` },
      a: { bound, expect: ADDRESSED_TO_OTHER },
      b: { bound: 'scratch', expect: newTask(channelTop, { project: 'scratch', prompt: 'fix it' }) },
    },
    {
      name: 'no binding and no project directive',
      message: { text: `${A} fix it` },
      a: { expect: notice(channelTop, 'needs_binding') },
      b: { bound, expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'a project directive stands in for a binding',
      message: { text: `${A} [scratch] fix it` },
      a: { expect: newTask(channelTop, { project: 'scratch', prompt: 'fix it' }) },
      b: { expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'a project directive beats the binding',
      message: { text: `${A} scratch: fix it` },
      a: { bound, expect: newTask(channelTop, { project: 'scratch', prompt: 'fix it' }) },
      b: { expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'agent and mode directives keep the bound project',
      message: { text: `${A} codex: auto: fix it` },
      a: {
        bound,
        expect: newTask(channelTop, { agent: 'codex', mode: 'auto', project: 'bookmarks', prompt: 'fix it' }),
      },
      b: { expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'an alias glued to prose does not replace the binding',
      message: { text: `${A} scratch:8080 에 서버 띄워줘` },
      a: {
        bound,
        expect: newTask(channelTop, { project: 'bookmarks', prompt: 'scratch:8080 에 서버 띄워줘' }),
      },
      b: { expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'a mode keyword glued to prose leaves the task in its default mode',
      message: { text: `${A} auto:complete 기능 설명해줘` },
      a: {
        bound,
        expect: newTask(channelTop, { project: 'bookmarks', prompt: 'auto:complete 기능 설명해줘' }),
      },
      b: { expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'an unknown project is asked about, bound or not',
      message: { text: `${A} [bookmark] fix it` },
      a: { bound, expect: notice(channelTop, 'unknown_project', 'bookmark') },
      b: { expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'a command addressed to A',
      message: { text: `${A} !status` },
      a: { expect: command('top', channelTop, { name: 'status', args: [] }) },
      b: { expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'a command needs no binding',
      message: { text: `${A} !bind bookmarks` },
      a: { expect: command('top', channelTop, { name: 'bind', args: ['bookmarks'] }) },
      b: { expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'an unknown command addressed to A',
      message: { text: `${A} !frobnicate` },
      a: { bound, expect: command('top', channelTop, { unknown: 'frobnicate' }) },
      b: { expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'no mention',
      message: { text: 'fix it' },
      a: { bound, expect: NOT_ADDRESSED },
      b: { bound, expect: NOT_ADDRESSED },
    },
    {
      name: 'a command without a mention',
      message: { text: '!status' },
      a: { bound, expect: NOT_ADDRESSED },
      b: { bound, expect: NOT_ADDRESSED },
    },
    {
      name: 'a person is addressed',
      message: { text: `${SOMEONE} can you fix it` },
      a: { bound, expect: ADDRESSED_TO_OTHER },
      b: { bound, expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'files without text are refused',
      message: { text: A, hasFiles: true },
      a: { bound, expect: notice(channelTop, 'attachments_unsupported') },
      b: { expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'files with text: the task starts and the files are reported as ignored',
      message: { text: `${A} look at this`, hasFiles: true },
      a: { bound, expect: newTask(channelTop, { project: 'bookmarks', prompt: 'look at this' }, true) },
      b: { expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'only a mention: nothing to run, so help (before any binding is asked for)',
      message: { text: A },
      a: { expect: command('top', channelTop, HELP) },
      b: { expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'a command behind directives is a command and needs no binding',
      message: { text: `${A} auto: [scratch] !status` },
      a: { expect: command('top', channelTop, { name: 'status', args: [] }) },
      b: { expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'a comma after the mention does not turn a command into a task',
      message: { text: `${A}, !stop all` },
      a: { bound, expect: command('top', channelTop, { name: 'stop', args: ['all'] }) },
      b: { bound, expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'directives are read behind a colon after the mention',
      message: { text: `${A}: codex: fix it` },
      a: { bound, expect: newTask(channelTop, { agent: 'codex', project: 'bookmarks', prompt: 'fix it' }) },
      b: { bound, expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'a binding to a project that is no longer configured is no binding',
      message: { text: `${A} fix it` },
      a: { bound: 'removed', expect: notice(channelTop, 'needs_binding') },
      b: { bound, expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'a stale binding does not get in the way of an explicit project',
      message: { text: `${A} [scratch] fix it` },
      a: { bound: 'removed', expect: newTask(channelTop, { project: 'scratch', prompt: 'fix it' }) },
      b: { expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'a mention in the middle still addresses, and is left in the prompt',
      message: { text: `hey ${A} fix it` },
      a: { bound, expect: newTask(channelTop, { project: 'bookmarks', prompt: `hey ${A} fix it` }) },
      b: { expect: ADDRESSED_TO_OTHER },
    },
  ],

  'rule 4: only the first mention counts': [
    {
      name: 'A first, B second, top level',
      message: { text: `${A} ${B} do it` },
      a: { bound, expect: newTask(channelTop, { project: 'bookmarks', prompt: `${B} do it` }) },
      b: { bound, expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'B first, A second, top level',
      message: { text: `${B} ${A} do it` },
      a: { bound, expect: ADDRESSED_TO_OTHER },
      b: { bound, expect: newTask(channelTop, { project: 'bookmarks', prompt: `${A} do it` }) },
    },
    {
      name: 'a person first, A second, top level',
      message: { text: `${SOMEONE} ${A} do it` },
      a: { bound, expect: ADDRESSED_TO_OTHER },
      b: { bound, expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'a command with A mentioned second: B runs it, and no agent ever sees it',
      message: { text: `${B} ${A} !status` },
      a: { expect: ADDRESSED_TO_OTHER },
      b: { bound, expect: command('top', channelTop, { name: 'status', args: [] }) },
    },
    {
      name: 'an unknown command with A mentioned second',
      message: { text: `${B} ${A} ${SOMEONE} !frobnicate` },
      a: { bound, expect: ADDRESSED_TO_OTHER },
      b: { bound, expect: command('top', channelTop, { unknown: 'frobnicate' }) },
    },
    {
      name: 'B first, A second, in the thread of A',
      message: { reply: true, text: `${B} ${A} hi` },
      a: { owns: true, expect: ADDRESSED_TO_OTHER },
      b: { expect: notice(channelThread, 'foreign_thread') },
    },
    {
      name: 'A first, B second, in the thread of A',
      message: { reply: true, text: `${A} ${B} hi` },
      a: { owns: true, expect: followUp(channelThread, `${B} hi`) },
      b: { expect: ADDRESSED_TO_OTHER },
    },
    {
      name: 'A mentioned second in a thread nobody owns',
      message: { reply: true, text: `${SOMEONE} ${A} hi` },
      a: { expect: ADDRESSED_TO_OTHER },
      b: { expect: ADDRESSED_TO_OTHER },
    },
  ],
};

describe('route: every rule, seen by two bots', () => {
  for (const [rule, cases] of Object.entries(rows)) {
    describe(rule, () => {
      for (const row of cases) {
        it(row.name, () => {
          const inbound = message(row.message);
          const intents = [route(inbound, context(BOT_A, row.a))];
          assert.deepEqual(intents[0], row.a.expect, 'bot A');
          if (row.b !== 'not_delivered') {
            intents.push(route(inbound, context(BOT_B, row.b)));
            assert.deepEqual(intents[1], row.b.expect, 'bot B');
          }
          assert.ok(intents.filter(acts).length <= 1, 'more than one bot acts');
        });
      }
    });
  }

  it('describes only situations that can exist', () => {
    for (const row of Object.values(rows).flat()) {
      const direct = row.message.surface === 'dm';
      assert.equal(row.b === 'not_delivered', direct, `${row.name}: a channel reaches both bots, a DM one`);
      const bothOwn = row.b !== 'not_delivered' && row.a.owns === true && row.b.owns === true;
      assert.equal(bothOwn, false, `${row.name}: a thread holds the session of one machine`);
    }
  });
});

describe('route: at most one bot acts, for every combination', () => {
  const bodies = [
    'do it',
    '!status',
    '!frobnicate',
    '',
    'claude:',
    '[bookmark] do it',
    'codex: [scratch] do it',
    'claude: !stop',
    'auto: [scratch] ！frobnicate',
    '[bookmark] !status',
    '\u200B!stop',
    'auto:complete this',
    'auto:codex:[scratch]!stop',
    'auto:!stop',
  ];
  const mentionLists = [
    [],
    [BOT_A],
    [BOT_B],
    [COLLEAGUE],
    [BOT_A, BOT_B],
    [BOT_B, BOT_A],
    [COLLEAGUE, BOT_A],
    [BOT_A, COLLEAGUE],
    [BOT_A, BOT_A],
  ];
  const owners = [undefined, BOT_A, BOT_B];
  const bindings: Record<string, string | undefined>[] = [
    {},
    { [BOT_A]: 'bookmarks' },
    { [BOT_B]: 'scratch' },
    { [BOT_A]: 'bookmarks', [BOT_B]: 'scratch' },
  ];

  type Combination = {
    inbound: InboundMessage;
    owner: string | undefined;
    binding: Record<string, string | undefined>;
  };

  function* combinations(surface: 'dm' | 'channel'): Generator<Combination> {
    for (const body of bodies) {
      for (const mentions of mentionLists) {
        const text = [...mentions.map((id) => `<@${id}>`), body].join(' ').trim();
        for (const reply of [false, true]) {
          for (const hasFiles of [false, true]) {
            const inbound = message({ text, surface, reply, hasFiles });
            for (const owner of owners) for (const binding of bindings) yield { inbound, owner, binding };
          }
        }
      }
    }
  }

  const routeAs = (bot: string, { inbound, owner, binding }: Combination): Intent =>
    route(inbound, context(bot, { owns: owner === bot, bound: binding[bot] }));

  const describeCase = ({ inbound, owner }: Combination): string =>
    JSON.stringify({
      text: inbound.text,
      reply: inbound.threadTs !== undefined,
      files: inbound.hasFiles,
      owner,
    });

  it('in a channel the acting bot is the first mention, or the thread owner when nobody is mentioned', () => {
    let checked = 0;
    for (const combination of combinations('channel')) {
      const { inbound, owner } = combination;
      const first = inbound.mentions[0];
      const reply = inbound.threadTs !== undefined;
      const expected =
        first === undefined ? (reply ? owner : undefined) : [BOT_A, BOT_B].find((bot) => bot === first);
      const acting = [BOT_A, BOT_B].filter((bot) => acts(routeAs(bot, combination)));
      assert.deepEqual(acting, expected === undefined ? [] : [expected], describeCase(combination));
      checked += 1;
    }
    assert.equal(checked, bodies.length * mentionLists.length * 2 * 2 * owners.length * bindings.length);
  });

  it('in a direct message the bot stays silent only when a reply addresses someone else', () => {
    for (const combination of combinations('dm')) {
      const { inbound } = combination;
      const first = inbound.mentions[0];
      const addressedAway = inbound.threadTs !== undefined && first !== undefined && first !== BOT_A;
      assert.equal(acts(routeAs(BOT_A, combination)), !addressedAway, describeCase(combination));
    }
  });

  it('never hands an agent a command, an empty prompt or an unresolved project', () => {
    for (const surface of ['channel', 'dm'] as const) {
      for (const combination of combinations(surface)) {
        for (const bot of [BOT_A, BOT_B]) {
          const intent = routeAs(bot, combination);
          const forwarded =
            intent.kind === 'new_task'
              ? intent.task.prompt
              : intent.kind === 'follow_up'
                ? intent.text
                : undefined;
          if (forwarded === undefined) continue;
          const where = `${bot} ${describeCase(combination)}`;
          assert.notEqual(forwarded.trim(), '', where);
          assert.doesNotMatch(forwarded, /^[\s\p{Cf}]*(?:<@[^<>]*>\s*)*[!！]/u, where);
          if (intent.kind !== 'new_task') continue;
          assert.equal(intent.task.unknownProject, undefined, where);
          if (surface === 'channel') assert.ok(ALIASES.includes(intent.task.project ?? ''), where);
        }
      }
    }
  });

  it('gives the same answer every time', () => {
    for (const combination of combinations('channel')) {
      assert.deepEqual(routeAs(BOT_A, combination), routeAs(BOT_A, combination));
    }
  });
});

describe('route: details', () => {
  it('asks about the thread and the channel of the message', () => {
    const asked: unknown[] = [];
    const ctx: RouterContext = {
      selfUserId: BOT_A,
      ownsThread: (thread) => {
        asked.push({ ownsThread: thread });
        return false;
      },
      boundProject: (channel) => {
        asked.push({ boundProject: channel });
        return undefined;
      },
      aliases: ALIASES,
    };
    route(message({ reply: true, text: 'continue' }), ctx);
    route(message({ text: `${A} fix it` }), ctx);
    assert.deepEqual(asked, [{ ownsThread: channelThread }, { boundProject: CHANNEL }]);
  });

  it('takes the word of the context for which threads are its own, whatever makes them so', () => {
    // The bridge owns a thread that holds a session and one in which a task waits for its
    // project; the router asks once for the thread of a reply and routes by the answer alone.
    const waiting: ThreadRef = { channel: DM_A, threadTs: ROOT_TS };
    const asked: ThreadRef[] = [];
    const ctx: RouterContext = {
      ...context(BOT_A),
      ownsThread: (thread) => {
        asked.push(thread);
        return thread.channel === waiting.channel && thread.threadTs === waiting.threadTs;
      },
    };
    const reply = message({ surface: 'dm', reply: true, text: 'one more thing' });
    assert.deepEqual(route(reply, ctx), followUp(dmThread, 'one more thing'));
    assert.deepEqual(asked, [waiting]);
    // A new message at top level is no reply: nobody is asked whose thread it starts.
    assert.equal(route(message({ surface: 'dm', text: 'fix it' }), ctx).kind, 'new_task');
    assert.deepEqual(asked, [waiting]);
  });

  it('does not look up a binding for a direct message, a command or an explicit project', () => {
    const ctx: RouterContext = {
      ...context(BOT_A),
      boundProject: () => assert.fail('the binding must not be consulted'),
    };
    assert.equal(route(message({ surface: 'dm', text: 'fix it' }), ctx).kind, 'new_task');
    assert.equal(route(message({ text: `${A} !status` }), ctx).kind, 'command');
    assert.equal(route(message({ text: `${A} [scratch] fix it` }), ctx).kind, 'new_task');
    assert.equal(route(message({ text: 'fix it' }), ctx).kind, 'ignore');
  });

  it('treats the first message of a thread as top level even when it carries its own thread id', () => {
    const root: InboundMessage = { ...message({ text: `${A} fix it` }), threadTs: TS };
    const owning = context(BOT_A, { owns: true, bound });
    assert.deepEqual(route(root, owning), newTask(channelTop, { project: 'bookmarks', prompt: 'fix it' }));
    const blank: InboundMessage = { ...message({ surface: 'dm', text: 'fix it' }), threadTs: '' };
    assert.deepEqual(route(blank, context(BOT_A)), newTask(dmTop, { prompt: 'fix it' }));
  });

  it('strips one leading mention of this bot and nothing else', () => {
    const cases: { text: string; prompt: string }[] = [
      { text: `${A} fix it`, prompt: 'fix it' },
      { text: `  ${A}   fix it  `, prompt: 'fix it' },
      { text: `${A}fix it`, prompt: 'fix it' },
      { text: `${A}\nfix it`, prompt: 'fix it' },
      { text: `<@${BOT_A}|bridge> fix it`, prompt: 'fix it' },
      { text: `${A} ${A} fix it`, prompt: `${A} fix it` },
      { text: `${A} fix it ${A}`, prompt: `fix it ${A}` },
      { text: `${A} ${B} fix it`, prompt: `${B} fix it` },
      { text: `${A} auto: fix it`, prompt: 'fix it' },
      { text: `${A}, fix it`, prompt: 'fix it' },
      { text: `${A}: fix it`, prompt: 'fix it' },
      { text: `${A}： fix it`, prompt: 'fix it' },
      { text: `${A}，\nfix it`, prompt: 'fix it' },
      { text: `<@${BOT_A}|bridge>, fix it`, prompt: 'fix it' },
      { text: `${A},fix it`, prompt: ',fix it' },
      { text: `${A}:smile: fix it`, prompt: ':smile: fix it' },
      { text: `${A} , fix it`, prompt: ', fix it' },
      { text: `${A},, fix it`, prompt: ',, fix it' },
      { text: `${A}. fix it`, prompt: '. fix it' },
    ];
    for (const { text, prompt } of cases) {
      const intent = route(message({ text }), context(BOT_A, { bound }));
      assert.equal(intent.kind, 'new_task', text);
      assert.equal(intent.kind === 'new_task' && intent.task.prompt, prompt, text);
    }
  });

  it('does not take a longer user id for its own', () => {
    const longer = `<@${BOT_A}9> fix it`;
    assert.deepEqual(route(message({ text: longer }), context(BOT_A, { bound })), ADDRESSED_TO_OTHER);
    const inbound = message({ surface: 'dm', text: longer });
    assert.deepEqual(route(inbound, context(BOT_A)), newTask(dmTop, { prompt: longer }));
  });

  it('passes a follow-up through exactly as typed when there is no mention to strip', () => {
    const texts = [
      '  indented\n\tcode  ',
      'auto: [scratch] claude: go',
      '[bookmark] hm',
      'todo: later',
      '¡hola!',
    ];
    for (const text of texts) {
      const intent = route(message({ reply: true, text }), context(BOT_A, { owns: true }));
      assert.deepEqual(intent, followUp(channelThread, text));
    }
  });

  it('handles nothing while it does not know its own user id', () => {
    const shapes: Shape[] = [
      { surface: 'dm', text: 'fix it' },
      { surface: 'dm', text: '!status' },
      { surface: 'dm', reply: true, text: 'more' },
      { text: 'fix it' },
      { reply: true, text: 'more' },
    ];
    for (const shape of shapes) {
      const inbound: InboundMessage = { ...message(shape), mentions: [''] };
      const intent = route(inbound, context('', { owns: true, bound }));
      assert.deepEqual(intent, ignore('unconfigured'), JSON.stringify(shape));
    }
  });

  it('counts a binding only when it names a project', () => {
    const inbound = message({ text: `${A} fix it` });
    assert.deepEqual(route(inbound, context(BOT_A, { bound: '' })), notice(channelTop, 'needs_binding'));
  });

  it('resolves a binding against the configured aliases', () => {
    const inbound = message({ text: `${A} fix it` });
    const cases: { binding: unknown; expect: Intent }[] = [
      { binding: 'bookmarks', expect: newTask(channelTop, { project: 'bookmarks', prompt: 'fix it' }) },
      { binding: 'Bookmarks', expect: newTask(channelTop, { project: 'bookmarks', prompt: 'fix it' }) },
      { binding: 'bookmark', expect: notice(channelTop, 'needs_binding') },
      { binding: '/Users/you/elsewhere', expect: notice(channelTop, 'needs_binding') },
      { binding: null, expect: notice(channelTop, 'needs_binding') },
      { binding: 7, expect: notice(channelTop, 'needs_binding') },
      { binding: ['bookmarks'], expect: notice(channelTop, 'needs_binding') },
    ];
    for (const { binding, expect } of cases) {
      const ctx = { ...context(BOT_A), boundProject: () => binding as string | undefined };
      assert.deepEqual(route(inbound, ctx), expect, JSON.stringify(binding));
    }
    const noProjects = { ...context(BOT_A, { bound }), aliases: [] };
    assert.deepEqual(route(inbound, noProjects), notice(channelTop, 'needs_binding'));
  });

  it('finds a command behind leading mentions and nothing else', () => {
    const stop: Command = { name: 'stop', args: [] };
    const cases: { text: string; expect: Intent }[] = [
      { text: `${A} ${A} !stop`, expect: command('thread', channelThread, stop) },
      { text: `${A}\n${B}\n${SOMEONE} !stop`, expect: command('thread', channelThread, stop) },
      { text: `${A} ${B}, !stop`, expect: command('thread', channelThread, stop) },
      { text: `${A} ${B} ！중지`, expect: command('thread', channelThread, stop) },
      { text: `${A} <@${BOT_B}|other> !stop`, expect: command('thread', channelThread, stop) },
      { text: `\u200B${B}\u200B !stop`, expect: command('thread', channelThread, stop) },
      { text: `${A} ${B} stop`, expect: followUp(channelThread, `${B} stop`) },
      { text: `${A} see ${B} !stop`, expect: followUp(channelThread, `see ${B} !stop`) },
      { text: `${A} <#C0000000002> !stop`, expect: followUp(channelThread, '<#C0000000002> !stop') },
      { text: `${A} <@> !stop`, expect: followUp(channelThread, '<@> !stop') },
      { text: `${A} > !stop`, expect: followUp(channelThread, '> !stop') },
    ];
    for (const { text, expect } of cases) {
      // The owner's own thread, with nobody or this bot addressed, whatever the text mentions.
      const inbound: InboundMessage = { ...message({ reply: true, text }), mentions: [BOT_A] };
      assert.deepEqual(route(inbound, context(BOT_A, { owns: true })), expect, text);
    }
  });

  it('owns a thread only on a definite yes', () => {
    const unsure = { ...context(BOT_A), ownsThread: () => undefined as unknown as boolean };
    assert.deepEqual(route(message({ reply: true, text: 'more' }), unsure), NOT_ADDRESSED);
  });

  it('takes any first mention that is not its own id for someone else', () => {
    const inbound: InboundMessage = { ...message({ reply: true, text: 'more' }), mentions: [''] };
    assert.deepEqual(route(inbound, context(BOT_A, { owns: true })), ADDRESSED_TO_OTHER);
    const top: InboundMessage = { ...message({ text: 'fix it' }), mentions: [BOT_A.toLowerCase()] };
    assert.deepEqual(route(top, context(BOT_A, { bound })), ADDRESSED_TO_OTHER);
  });

  it('treats an unknown surface like a channel: it must be addressed', () => {
    const inbound = { ...message({ text: 'fix it' }), surface: 'group' as unknown as 'channel' };
    assert.deepEqual(route(inbound, context(BOT_A, { bound })), NOT_ADDRESSED);
  });

  it('does not change what it is given', () => {
    const inbound = message({ text: `${A} codex: fix it` });
    Object.freeze(inbound);
    Object.freeze(inbound.ref);
    Object.freeze(inbound.mentions);
    const ctx = Object.freeze(context(BOT_A, { bound }));
    assert.equal(route(inbound, ctx).kind, 'new_task');
  });
});
