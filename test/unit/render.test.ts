import assert from 'node:assert/strict';
import { posix } from 'node:path';
import { describe, it } from 'node:test';
import { cardProblem, outgoingProblem } from '../../src/core/cards.ts';
import { AVAILABLE_COMMANDS } from '../../src/core/directives.ts';
import { neutralizeMarkdown } from '../../src/core/markdown-safety.ts';
import type { PolicyRule } from '../../src/core/policy.ts';
import * as render from '../../src/core/render.ts';
import {
  ACTIONS,
  ACTIVITY_STEPS_SHOWN,
  type ActivityStep,
  type ActivityView,
  type ApprovalContext,
  type ApprovalOutcome,
  activityCard,
  agentFailures,
  answerAsFile,
  answerCutNote,
  approvalCard,
  approvalResolved,
  type ChoiceOutcome,
  cancelledBeforeStart,
  cardMessage,
  controlCard,
  diedCard,
  type EndedReason,
  endedActivity,
  errorCard,
  finishedActivity,
  type HelpOptions,
  helpText,
  INLINE_DETAIL_LIMIT,
  inertLine,
  type Lost,
  mentionPrefix,
  notices,
  noUsableProjectText,
  type OpenRefusal,
  openFailedCard,
  PROJECTS_OFFERED,
  type ProjectChoice,
  type ProjectChoiceView,
  type ProjectsView,
  plainTextCard,
  projectChoiceCard,
  projectChoiceEnded,
  projectsText,
  restartCard,
  type SessionView,
  type StatusSession,
  type StoppedReason,
  sanitizeCode,
  statusText,
  stoppedCard,
  unpostableCard,
  versionText,
  withMention,
} from '../../src/core/render.ts';
import type {
  AgentKind,
  ApprovalChoice,
  Button,
  Card,
  ErrorClass,
  Mode,
  PermissionRequest,
  TurnOutcome,
} from '../../src/core/types.ts';
import { CARD_LIMITS, MARKDOWN_LIMIT } from '../../src/core/types.ts';

// ----------------------------------------------------------------------------- fixtures and helpers

const SESSION = 'sess_0000000001';
const APPROVAL = 'appr_0000000001';
const OWNER = 'U0000000001';
const HOME = '/Users/you';

const HANGUL = /[가-힣]/;
/** Controls, bidirectional controls, zero-width characters and tags: nothing of the kind may reach a card. */
const INVISIBLE = /[\p{Cc}\p{Cf}\u115F\u1160\u3164\uFFA0]/u;
/** The same, for preformatted text and files, where line feeds and tabs are legitimate. */
const INVISIBLE_EXCEPT_BREAKS = /(?![\n\t])[\p{Cc}\p{Cf}\u115F\u1160\u3164\uFFA0]/u;

/** 12345 as `12,345`, written out so the expectation does not depend on locale data. */
function grouped(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** Text an agent could send to notify people, hide a link target, reorder what is shown, or break the layout. */
const HOSTILE = [
  'x <!channel> <!here> <@U0000000001> <https://evil.example|click> &lt;b&gt;',
  '\u202Edesrever\u202C \u2066iso\u2069 zero\u200Bwidth\u200D\uFEFF \u0007bell',
  'second line `tick` *bold* _it_ ~s~',
].join('\n');

/**
 * The longest button label the chat adapter shows whole; it shortens a longer one. The labels of
 * the renderer are written to be read whole. What else a card may hold is in `CARD_LIMITS`.
 */
const LABEL_SHOWN_WHOLE = 75;

/** The longest fallback the renderer writes: what a notification has room for. */
const FALLBACK_LIMIT = CARD_LIMITS.fallbackLength;

/** Invisible characters, written by their numbers so that none of them stands in this file. */
const NUL = String.fromCodePoint(0x00);
const BELL = String.fromCodePoint(0x07);
const ZERO_WIDTH_SPACE = String.fromCodePoint(0x200b);
const LINE_SEPARATOR = String.fromCodePoint(0x2028);
const POP_DIRECTIONAL = String.fromCodePoint(0x202c);
const RIGHT_TO_LEFT_OVERRIDE = String.fromCodePoint(0x202e);

/**
 * Characters that take two code units, so that a cut between the two leaves half a character: an
 * ordinary one, and the first and the last there are, whose leading units are the ends of their range.
 */
const TWO_UNIT_CHARACTERS: readonly string[] = [
  '🙂',
  String.fromCodePoint(0x10000),
  String.fromCodePoint(0x10ffff),
];

/**
 * One ordinary example of every notice. The type has a key for each notice there is, so a notice
 * without an example does not compile, and what holds for all notices is checked on all of them.
 */
const EVERY_NOTICE: { readonly [Name in keyof typeof notices]: () => Card } = {
  foreignThread: () => notices.foreignThread('mbp'),
  noSession: () => notices.noSession(),
  needsBinding: () => notices.needsBinding(['scratch']),
  attachmentsUnsupported: () => notices.attachmentsUnsupported(),
  unknownProject: () => notices.unknownProject('bookmark', ['scratch']),
  unknownCommand: () => notices.unknownCommand('deploy'),
  queued: () => notices.queued(1),
  started: () => notices.started('mbp', '0.1.0+abc1234'),
  restarted: () => notices.restarted(),
  offlineGap: () => notices.offlineGap(5),
  approvalReminder: () => notices.approvalReminder('npm test', 600_000),
  modeChanged: () => notices.modeChanged('auto', 'next_turn'),
  modeIs: () => notices.modeIs('ask'),
  autoUnavailable: () => notices.autoUnavailable(),
  nothingRunning: () => notices.nothingRunning(),
  stoppedAll: () => notices.stoppedAll(2),
  needsThread: () => notices.needsThread('!stop'),
  commandUnavailable: () => notices.commandUnavailable('diff'),
  freshStart: () => notices.freshStart(),
  busy: () => notices.busy(),
  cannotContinue: () => notices.cannotContinue(SESSION),
  undelivered: () => notices.undelivered(2),
  dailyCapReached: () => notices.dailyCapReached(20_000_123, 20_000_000),
  projectUnavailable: () => notices.projectUnavailable('bookmarks', 'the directory does not exist'),
  projectNotChosen: () => notices.projectNotChosen(),
  projectGone: () => notices.projectGone('website'),
  agentUnavailable: () => notices.agentUnavailable('codex', ['claude']),
  attachmentsIgnored: () => notices.attachmentsIgnored(),
  approvalUnshowable: () => notices.approvalUnshowable('npm test'),
  noAnswer: () => notices.noAnswer(),
  retracted: () => notices.retracted(),
  waitingDropped: () => notices.waitingDropped(2),
  nothingToContinue: () => notices.nothingToContinue(),
  sendAgain: () => notices.sendAgain(),
  policyDenied: () => notices.policyDenied('protected-path', 'Read'),
  arrivedLate: () => notices.arrivedLate(),
  requestInvalid: () => notices.requestInvalid(),
  usage: () => notices.usage('!mode ask|auto'),
  storeFailing: () => notices.storeFailing(),
  severalBusy: () => notices.severalBusy(3),
};

/** Every choice an approval card can offer, in the order of its buttons. */
const EVERY_CHOICE: readonly ApprovalChoice[] = ['approve', 'deny', 'approve_auto'];

/** The action id of the button each choice stands behind. */
const CHOICE_ACTION: Readonly<Record<ApprovalChoice, string>> = {
  approve: ACTIONS.approve,
  deny: ACTIONS.deny,
  approve_auto: ACTIONS.approveAndAuto,
};

/** A user id as long as one may be: the longest mention a card has to have room for. */
const LONGEST_OWNER = `U${'A'.repeat(39)}`;

/**
 * Rules of the policy as the renderer is handed them: the two whose denial has words of its own,
 * and one that has none. Typed as rules, so that a rule that is renamed no longer compiles here.
 */
const PROTECTED: PolicyRule = 'protected-path';
const NO_ESCALATION: PolicyRule = 'escalation-unavailable';
const UNRESOLVABLE: PolicyRule = 'path-unresolvable';

function request(overrides: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    id: 'req_1',
    kind: 'command',
    tool: 'Bash',
    summary: 'npm test',
    detail: 'npm test -- --watch=false',
    command: 'npm test -- --watch=false',
    escalation: false,
    ...overrides,
  };
}

function context(overrides: Partial<ApprovalContext> = {}): ApprovalContext {
  return {
    agent: 'claude',
    sessionId: SESSION,
    approvalId: APPROVAL,
    mode: 'ask',
    machine: 'mbp',
    cwd: `${HOME}/programming/bookmarks`,
    home: HOME,
    offers: EVERY_CHOICE,
    ...overrides,
  };
}

function session(overrides: Partial<SessionView> = {}): SessionView {
  return {
    sessionId: SESSION,
    agent: 'claude',
    machine: 'mbp',
    cwd: `${HOME}/programming/bookmarks`,
    project: 'bookmarks',
    home: HOME,
    mode: 'ask',
    ...overrides,
  };
}

/** The id of a task that waits for its project, as the buttons of its card carry it. */
const CHOICE = 'choice_0000000001';

/** A machine with three projects, registered in another order than the default comes in. */
function choiceView(overrides: Partial<ProjectChoiceView> = {}): ProjectChoiceView {
  return {
    choiceId: CHOICE,
    home: HOME,
    defaultAlias: 'scratch',
    projects: [
      { alias: 'website', cwd: `${HOME}/projects/website` },
      { alias: 'scratch', cwd: `${HOME}/agent-scratch` },
      { alias: 'site', cwd: '/srv/site' },
    ],
    ...overrides,
  };
}

function activity(overrides: Partial<ActivityView> = {}): ActivityView {
  return { sessionId: SESSION, mode: 'ask', phase: 'running', steps: [], elapsedMs: 65_000, ...overrides };
}

function steps(
  count: number,
  label: (index: number) => string = (index) => `Bash npm test ${index}`,
): ActivityStep[] {
  return Array.from({ length: count }, (_, index) => ({ label: label(index + 1), status: 'ok' as const }));
}

function actionIds(card: Card): string[] {
  return (card.buttons ?? []).map((button) => button.actionId);
}

function button(card: Card, actionId: string): Button {
  const found = (card.buttons ?? []).find((candidate) => candidate.actionId === actionId);
  assert.ok(found, `no button ${actionId} among [${actionIds(card).join(', ')}]`);
  return found;
}

function text(card: Card): string {
  return card.lines.join('\n');
}

/** Markup text holds no live angle bracket and no `&` that is not one of the three entities. */
function assertInertMarkup(value: string, label: string): void {
  assert.doesNotMatch(value, /[<>]/, `${label}: a raw angle bracket`);
  assert.doesNotMatch(value, /&(?!amp;|lt;|gt;)/, `${label}: a raw ampersand`);
  assert.doesNotMatch(value, INVISIBLE, `${label}: an invisible character`);
}

/** The action id of a project button: what such an id starts with, a dot, and the place of its project. */
const PROJECT_BUTTON = /^project\.choose\.(?:0|[1-9]\d*)$/;

function assertButton(candidate: Button, label: string): void {
  const names = PROJECT_BUTTON.test(candidate.actionId);
  const fixed = (Object.values(ACTIONS) as string[]).includes(candidate.actionId);
  assert.ok(names || fixed, `${label}: unknown action`);
  assert.notEqual(
    candidate.actionId,
    ACTIONS.chooseProject,
    `${label}: a project button that names no project`,
  );
  assert.ok(candidate.label.trim() !== '' && candidate.label.length <= LABEL_SHOWN_WHOLE, `${label}: label`);
  // A project button is labelled with the alias of its project, as the configuration spells it,
  // on one visible line. Every other label is written by the renderer, in Korean.
  if (names) assert.doesNotMatch(candidate.label, INVISIBLE, `${label}: label holds what cannot be seen`);
  else assert.match(candidate.label, HANGUL, `${label}: label is not Korean`);
  assert.notEqual(candidate.value, '', `${label}: a button without an id`);
  if (candidate.confirm !== undefined) {
    const { title, text: body, confirm, deny } = candidate.confirm;
    for (const part of [title, body, confirm, deny]) assert.match(part, HANGUL, `${label}: confirm text`);
  }
}

/**
 * Everything that must hold for any card the bridge posts: it fits into one chat message, also
 * once a mention is added, and nothing in it is live markup or invisible.
 */
function assertCard(card: Card, label: string): void {
  assert.equal(cardProblem(card), undefined, label);
  assert.equal(outgoingProblem(cardMessage(card)), undefined, label);
  assert.equal(cardProblem(withMention(card, OWNER)), undefined, `${label}, with a mention`);
  assert.equal(
    cardProblem(withMention(card, LONGEST_OWNER)),
    undefined,
    `${label}, with the longest mention`,
  );

  assert.ok(card.fallback.length <= FALLBACK_LIMIT, `${label}: fallback of ${card.fallback.length}`);
  assertInertMarkup(card.fallback, `${label} fallback`);
  assert.ok(card.lines.length > 0, `${label}: no lines`);
  for (const [index, line] of card.lines.entries()) {
    assert.notEqual(line.trim(), '', `${label}: line ${index + 1} is blank`);
    assert.ok(!line.includes('\n'), `${label}: line ${index + 1} holds a line break`);
    assertInertMarkup(line, `${label} line ${index + 1}`);
  }
  if (card.header !== undefined) {
    assert.notEqual(card.header.trim(), '', `${label}: blank header`);
    assertInertMarkup(card.header, `${label} header`);
  }
  if (card.code !== undefined) {
    assert.notEqual(card.code.trim(), '', `${label}: blank code`);
    assert.doesNotMatch(card.code.replace(/[\n\t]/g, ''), INVISIBLE, `${label}: invisible character in code`);
    assert.ok(card.code.isWellFormed(), `${label}: half a surrogate pair in code`);
  }
  for (const candidate of card.buttons ?? [])
    assertButton(candidate, `${label} button ${candidate.actionId}`);
}

/**
 * The switch a card offers, by the mode of the session and by what the caller says of automatic
 * mode on this machine. Only `ask` offers the switch to automatic, and only where it can be used:
 * anything the caller says but `true` is a machine where it cannot.
 */
const MODE_SWITCHES: readonly (readonly [mode: string, autoAvailable: unknown, buttons: string[]])[] = [
  ['ask', undefined, [ACTIONS.setAuto]],
  ['ask', true, [ACTIONS.setAuto]],
  ['ask', false, []],
  ['auto', undefined, [ACTIONS.setAsk]],
  ['auto', true, [ACTIONS.setAsk]],
  ['auto', false, [ACTIONS.setAsk]],
  ['surprise', undefined, [ACTIONS.setAsk]],
  ['surprise', false, [ACTIONS.setAsk]],
  ['ask', null, []],
  ['ask', 0, []],
  ['ask', 1, []],
  ['ask', 'true', []],
  ['ask', '', []],
  ['ask', {}, []],
];

/** A value as it is written, for the name of a test: `2`, `"2"` and `[2]` are three values. */
function written(value: unknown): string {
  return typeof value === 'string' || (typeof value === 'object' && value !== null)
    ? JSON.stringify(value)
    : String(value);
}

/** How a task goes on after it stopped, as the cards with a continue button say it. */
const REPLY_CONTINUES = '이 스레드에 답글을 달면 이어서 진행합니다.';

/** What becomes of messages that wait: when the task goes on, and when it starts afresh. */
const GO_FIRST = '이어서 진행하면 그 메시지부터 에이전트에 전달합니다.';
const START_AFRESH = '새로 시작하면 그 메시지로 새 대화를 시작합니다.';

/** The line of a card about `messages` waiting messages that go to the agent first. */
function heldToGoFirst(messages: number): string {
  return `받아 둔 메시지 ${grouped(messages)}개를 아직 처리하지 못했습니다. ${GO_FIRST}`;
}

/**
 * A number of waiting messages as a caller can hand it over, and the sentence a card has for it.
 * There is none where the number, rounded, is not at least one, and where it is no number.
 */
const HELD_COUNTS: readonly (readonly [undelivered: unknown, sentence: string | undefined])[] = [
  [1, '받아 둔 메시지 1개를 아직 처리하지 못했습니다.'],
  [2, '받아 둔 메시지 2개를 아직 처리하지 못했습니다.'],
  [1234, '받아 둔 메시지 1,234개를 아직 처리하지 못했습니다.'],
  [2.4, '받아 둔 메시지 2개를 아직 처리하지 못했습니다.'],
  [0.5, '받아 둔 메시지 1개를 아직 처리하지 못했습니다.'],
  [0, undefined],
  [0.4, undefined],
  [-3, undefined],
  [Number.NaN, undefined],
  [Number.POSITIVE_INFINITY, undefined],
  [undefined, undefined],
  [null, undefined],
  ['2', undefined],
  [true, undefined],
  [{}, undefined],
  [[2], undefined],
];

// ----------------------------------------------------------------------------- action ids

describe('ACTIONS', () => {
  it('names every button action', () => {
    assert.deepEqual(ACTIONS, {
      approve: 'approval.approve',
      deny: 'approval.deny',
      approveAndAuto: 'approval.approve_auto',
      stop: 'session.stop',
      setAuto: 'session.set_auto',
      setAsk: 'session.set_ask',
      resume: 'session.resume',
      startFresh: 'session.fresh',
      chooseProject: 'project.choose',
      cancelChoice: 'project.cancel',
    });
  });

  it('offers one project less than a card has buttons: the last button cancels', () => {
    assert.equal(CARD_LIMITS.buttons, 25);
    assert.equal(PROJECTS_OFFERED, 24);
  });
});

// ----------------------------------------------------------------------------- sanitising

describe('inertLine', () => {
  const cases: readonly (readonly [name: string, input: string, expected: string])[] = [
    ['plain text is unchanged', 'npm test --watch', 'npm test --watch'],
    ['Korean and emoji are unchanged', '테스트 실행 ✅ ❤️', '테스트 실행 ✅ ❤️'],
    ['a channel broadcast', 'run <!channel> now', 'run &lt;!channel&gt; now'],
    ['a here broadcast', '<!here>', '&lt;!here&gt;'],
    ['a user mention', 'hi <@U0000000001>', 'hi &lt;@U0000000001&gt;'],
    ['a user group mention', '<!subteam^S0000000001>', '&lt;!subteam^S0000000001&gt;'],
    ['a link that hides its target', '<https://evil.example|click>', '&lt;https://evil.example|click&gt;'],
    ['an ampersand', 'a && b', 'a &amp;&amp; b'],
    ['text that is already escaped stays literal', '&lt;!channel&gt;', '&amp;lt;!channel&amp;gt;'],
    ['a bidirectional override', 'abc\u202Etxt.exe\u202C', 'abctxt.exe'],
    ['bidirectional isolates and marks', '\u2066a\u2069\u200Fb\u200E\u061Cc\u202Ad\u202B', 'abcd'],
    ['zero-width characters', 'r\u200Bm\u200C \u200D-\u2060rf\uFEFF', 'rm -rf'],
    ['a soft hyphen', 'pass\u00ADword', 'password'],
    ['Hangul fillers', 'a\u3164b\u115F\u1160c\uFFA0', 'abc'],
    ['tag characters', 'a\u{E0041}\u{E0042}\u{E007F}b', 'ab'],
    ['control characters', 'a\u0000b\u001Bc\u007Fd\u009Be\u0008', 'abcde'],
    [
      'line breaks become one space',
      'one\ntwo\r\n\tthree\u2028four\u2029five\u0085six',
      'one two three four five six',
    ],
    ['runs of spaces collapse and ends are trimmed', '  a \u00A0  b  ', 'a b'],
    ['a lone surrogate becomes the replacement character', 'a\uD83Db', 'a\uFFFDb'],
  ];

  for (const [name, input, expected] of cases) {
    it(name, () => {
      assert.equal(inertLine(input), expected);
    });
  }

  it('cuts long text with a visible ellipsis and never inside a surrogate pair', () => {
    const clipped = inertLine('가'.repeat(400));
    assert.equal(clipped.length, 300);
    assert.ok(clipped.endsWith('…'));
    assert.equal(inertLine('가'.repeat(300)), '가'.repeat(300));
    assert.equal(inertLine('abcdefghij', 5), 'abcd…');
    for (const character of TWO_UNIT_CHARACTERS) {
      for (const max of [10, 11, 12]) {
        const cut = inertLine(character.repeat(50), max);
        assert.ok(cut.isWellFormed() && cut.endsWith('…') && cut.length <= max, `max ${max}: ${cut}`);
      }
    }
  });

  it('cuts before escaping, so an entity is never cut in half', () => {
    assert.equal(inertLine('<<<<<<', 4), '&lt;&lt;&lt;…');
  });

  it('takes a limit that is no number for the usual one, and does not throw over it', () => {
    const long = 'x'.repeat(400);
    const usual = `${'x'.repeat(299)}…`;
    assert.equal(inertLine(long), usual);
    for (const max of [undefined, null, Number.NaN, 'ten', true, {}, [5], 10n, Symbol('max')]) {
      assert.equal(inertLine(long, max as number), usual, written(max));
      assert.equal(inertLine('short', max as number), 'short', written(max));
    }
    // A number is taken as it is, also one that leaves room for nothing but the ellipsis.
    assert.equal(inertLine(long, 0), '…');
    assert.equal(inertLine(long, -5), '…');
    assert.equal(inertLine(long, Number.POSITIVE_INFINITY), long);
  });
});

describe('sanitizeCode', () => {
  it('keeps visible text, line breaks and tabs exactly', () => {
    const code = 'if (a < b && c > d) {\n\treturn `<!channel> <@U0000000001>`;\n}\n';
    assert.deepEqual(sanitizeCode(code), { text: code, hidden: 0 });
  });

  it('removes invisible characters and counts them', () => {
    const { text: visible, hidden } = sanitizeCode(
      'rm -rf bui\u202Edl\u202C/ \u200B\u0000\u001B[31m \u{E0041}',
    );
    assert.equal(visible, 'rm -rf buidl/ [31m ');
    assert.equal(hidden, 6);
  });

  it('turns every kind of line ending into a line feed without counting it', () => {
    assert.deepEqual(sanitizeCode('a\r\nb\rc\u2028d\u2029e\u0085f'), { text: 'a\nb\nc\nd\ne\nf', hidden: 0 });
  });

  it('replaces a lone surrogate', () => {
    assert.equal(sanitizeCode('x\uDC00y').text, 'x\uFFFDy');
  });
});

// ----------------------------------------------------------------------------- control card

describe('controlCard', () => {
  it('shows the agent, the machine, the project, the directory, the mode and the thread hint', () => {
    const card = controlCard(session());
    assert.equal(card.header, 'Claude · mbp');
    assert.match(text(card), /프로젝트 `bookmarks` · `~\/programming\/bookmarks`/);
    assert.match(text(card), /모드: \*승인\*/);
    assert.match(text(card), /이 스레드에 답글을 달면 작업을 이어갑니다/);
    assert.equal(card.fallback, 'mbp · Claude · ~/programming/bookmarks · 승인 모드');
    assert.equal(card.code, undefined);
    assertCard(card, 'control');
  });

  it('shows the directory alone when the session has no project', () => {
    const card = controlCard(session({ project: undefined, agent: 'codex', mode: 'auto' }));
    assert.equal(card.header, 'Codex · mbp');
    assert.equal(card.lines[0], '디렉터리 `~/programming/bookmarks`');
    assert.match(text(card), /모드: \*자동\*/);
  });

  const paths: readonly (readonly [name: string, cwd: string, home: string | undefined, shown: string])[] = [
    ['inside home', '/Users/you/a/b', '/Users/you', '~/a/b'],
    ['home itself', '/Users/you', '/Users/you', '~'],
    ['home written with a trailing slash', '/Users/you/a', '/Users/you/', '~/a'],
    // A home outside /Users keeps the repository's personal-data scan quiet about the sibling's name.
    ['a sibling that only shares a prefix', '/srv/agent-two/a', '/srv/agent', '/srv/agent-two/a'],
    ['outside home', '/srv/app', '/Users/you', '/srv/app'],
    ['no home known', '/Users/you/a', undefined, '/Users/you/a'],
    ['an empty home', '/Users/you/a', '', '/Users/you/a'],
    ['a root home', '/srv/app', '/', '/srv/app'],
    ['a root home and the root directory', '/', '/', '/'],
  ];

  for (const [name, cwd, home, shown] of paths) {
    it(`shows the directory relative to home when possible: ${name}`, () => {
      const card = controlCard(session({ cwd, home, project: undefined }));
      assert.equal(card.lines[0], `디렉터리 \`${shown}\``);
    });
  }

  it('offers the switch to automatic with a confirm dialog while in ask mode', () => {
    const card = controlCard(session({ mode: 'ask' }));
    assert.deepEqual(actionIds(card), [ACTIONS.setAuto]);
    const toAuto = button(card, ACTIONS.setAuto);
    assert.equal(toAuto.value, SESSION);
    assert.match(toAuto.label, /자동/);
    assert.ok(toAuto.confirm, 'switching to automatic must ask for confirmation');
    assert.match(toAuto.confirm.text, /묻지 않고/);
  });

  it('offers the switch to ask without a dialog while in automatic mode', () => {
    const card = controlCard(session({ mode: 'auto' }));
    assert.deepEqual(actionIds(card), [ACTIONS.setAsk]);
    const toAsk = button(card, ACTIONS.setAsk);
    assert.equal(toAsk.value, SESSION);
    assert.match(toAsk.label, /승인/);
    assert.equal(toAsk.confirm, undefined);
  });

  for (const [mode, autoAvailable, expected] of MODE_SWITCHES) {
    const said = autoAvailable === undefined ? 'not said' : JSON.stringify(autoAvailable);
    it(`offers [${expected.join(', ')}] in mode ${mode} with automatic mode available: ${said}`, () => {
      const card = controlCard(session({ mode: mode as Mode, autoAvailable: autoAvailable as boolean }));
      assert.deepEqual(actionIds(card), expected);
      for (const candidate of card.buttons ?? []) assert.equal(candidate.value, SESSION);
      assertCard(card, `control in mode ${mode}`);
    });
  }

  it('changes nothing but the button where automatic mode cannot be used', () => {
    const { buttons, ...rest } = controlCard(session({ mode: 'ask' }));
    assert.deepEqual(actionIds({ ...rest, buttons }), [ACTIONS.setAuto]);
    assert.deepEqual(controlCard(session({ mode: 'ask', autoAvailable: false })), rest);
    assert.deepEqual(
      controlCard(session({ mode: 'auto', autoAvailable: false })),
      controlCard(session({ mode: 'auto' })),
      'the way back to ask does not depend on the machine',
    );
  });

  it('says when a mode change waits for the next turn', () => {
    assert.match(text(controlCard(session({ mode: 'auto', modeApplies: 'next_turn' }))), /다음 턴부터 적용/);
    assert.doesNotMatch(text(controlCard(session({ mode: 'auto', modeApplies: 'now' }))), /다음 턴/);
  });

  it('makes hostile names inert', () => {
    const card = controlCard(session({ machine: HOSTILE, project: HOSTILE, cwd: `/srv/${HOSTILE}` }));
    assertCard(card, 'hostile control');
    assert.match(text(card), /&lt;!channel&gt;/);
    assert.doesNotMatch(card.header ?? '', /[<>&*_~`]/);
  });

  it('reduces the machine name in the header to plain characters, sixty of them at most', () => {
    // The adapter shows the header in bold: a sign of chat markup in it would end the bold or start another.
    assert.equal(controlCard(session({ machine: '*a* _b_ ~c~ `d` <e> &f' })).header, 'Claude · a b c d e f');
    const name = 'm'.repeat(60);
    assert.equal(controlCard(session({ machine: name })).header, `Claude · ${name}`);
    assert.equal(controlCard(session({ machine: `${name}x` })).header, `Claude · ${'m'.repeat(59)}…`);
    for (const blank of ['', ' \n', '*_~`<>&', ZERO_WIDTH_SPACE]) {
      assert.equal(controlCard(session({ machine: blank })).header, 'Claude · ?', JSON.stringify(blank));
    }
  });

  it('prints no broken text and offers only the way back to ask for a mode it does not know', () => {
    for (const mode of ['AUTO', 'constructor', 'toString', '__proto__', '']) {
      const card = controlCard(session({ mode: mode as Mode }));
      assert.equal(card.lines[1], '모드: *알 수 없는*', mode);
      assert.equal(card.fallback, 'mbp · Claude · ~/programming/bookmarks · 알 수 없는 모드', mode);
      assert.doesNotMatch(text(card), /undefined|function|\[object/, mode);
      assert.deepEqual(actionIds(card), [ACTIONS.setAsk], mode);
      assert.equal(button(card, ACTIONS.setAsk).confirm, undefined, mode);
      assertCard(card, `mode ${JSON.stringify(mode)}`);
    }
  });

  it('names an agent it does not know instead of printing a broken value', () => {
    for (const agent of ['other', 'constructor', '__proto__', '']) {
      const card = controlCard(session({ agent: agent as AgentKind }));
      assert.equal(card.header, '알 수 없는 에이전트 · mbp', agent);
      assertCard(card, `agent ${JSON.stringify(agent)}`);
    }
  });

  it('reads a home directory that holds a very long run of slashes without delay', () => {
    // A pattern that strips trailing slashes takes seconds on this home. Read as it should be, the
    // home takes a fraction of a millisecond, so the bound below is far from both.
    const run = '/'.repeat(40_000);
    const started = performance.now();
    const inside = controlCard(session({ cwd: `${run}srv/app`, home: `${run}srv`, project: undefined }));
    const elapsed = performance.now() - started;
    assert.equal(inside.lines[0], '디렉터리 `~/app`');
    assert.ok(elapsed < 500, `it took ${Math.round(elapsed)} ms`);

    const slashesBehind = controlCard(session({ cwd: '/srv/app', home: `/srv${run}`, project: undefined }));
    assert.equal(slashesBehind.lines[0], '디렉터리 `~/app`');
    const onlySlashes = controlCard(session({ cwd: '/srv/app', home: run, project: undefined }));
    assert.equal(onlySlashes.lines[0], '디렉터리 `/srv/app`', 'a home that is the root shortens nothing');
  });
});

// ----------------------------------------------------------------------------- activity card

describe('activityCard', () => {
  it('carries a stop button and the switch to the other mode, both with the session id', () => {
    const asking = activityCard(activity({ mode: 'ask' }));
    assert.deepEqual(actionIds(asking), [ACTIONS.stop, ACTIONS.setAuto]);
    assert.equal(button(asking, ACTIONS.stop).value, SESSION);
    assert.equal(button(asking, ACTIONS.stop).label, '중지');
    assert.equal(button(asking, ACTIONS.setAuto).value, SESSION);
    assert.ok(button(asking, ACTIONS.setAuto).confirm, 'switching to automatic must ask for confirmation');

    const automatic = activityCard(activity({ mode: 'auto' }));
    assert.deepEqual(actionIds(automatic), [ACTIONS.stop, ACTIONS.setAsk]);
    assert.equal(button(automatic, ACTIONS.setAsk).confirm, undefined);
  });

  it('shows the phase, the elapsed time and the counters', () => {
    const list: ActivityStep[] = [
      { label: 'Read src/a.ts', status: 'ok' },
      { label: 'Bash npm run lint', status: 'failed' },
      { label: 'Bash npm test', status: 'running' },
    ];
    const card = activityCard(activity({ steps: list }));
    assert.equal(card.lines[0], '⏳ *작업 중* · 1분 5초 경과 · 단계 3개 (실패 1개)');
    assert.equal(card.fallback, '작업 중 · 1분 5초 경과 · 단계 3개 (실패 1개)');
    assert.deepEqual(card.lines.slice(1), ['✅ Read src/a.ts', '❌ Bash npm run lint', '▶️ Bash npm test']);
    assertCard(card, 'activity');
  });

  it('lists only the last five steps and counts the earlier ones', () => {
    const card = activityCard(activity({ steps: steps(12) }));
    assert.equal(ACTIVITY_STEPS_SHOWN, 5);
    assert.equal(card.lines[1], '… 이전 단계 7개');
    assert.deepEqual(
      card.lines.slice(2),
      [8, 9, 10, 11, 12].map((index) => `✅ Bash npm test ${index}`),
    );
  });

  it('counts a single earlier step, and none when every step is listed', () => {
    assert.equal(activityCard(activity({ steps: steps(6) })).lines[1], '… 이전 단계 1개');
    const five = activityCard(activity({ steps: steps(5) }));
    assert.deepEqual(
      five.lines.slice(1),
      [1, 2, 3, 4, 5].map((index) => `✅ Bash npm test ${index}`),
    );
  });

  it('does not grow with the length of the turn', () => {
    const size = (card: Card): number => JSON.stringify(card).length;
    const after50 = activityCard(activity({ steps: steps(50) }));
    const after500 = activityCard(activity({ steps: steps(500) }));
    const after50000 = activityCard(activity({ steps: steps(50_000) }));
    assert.equal(after500.lines.length, 7);
    assert.equal(after50000.lines.length, after50.lines.length);
    assert.ok(size(after500) - size(after50) <= 10, `${size(after50)} -> ${size(after500)}`);
    assert.ok(size(after50000) - size(after50) <= 30, `${size(after50)} -> ${size(after50000)}`);
    assert.match(after500.lines[0] ?? '', /단계 500개/);
    assert.equal(after500.lines[1], '… 이전 단계 495개');
    assertCard(after50000, 'activity after 50,000 steps');
  });

  it('stays small when every label and the narration are enormous and hostile', () => {
    const card = activityCard(
      activity({
        steps: steps(500, (index) => `${index} ${HOSTILE} ${'&'.repeat(5000)}`),
        note: HOSTILE.repeat(200),
      }),
    );
    assertCard(card, 'hostile activity');
    assert.equal(card.lines.length, 8);
    assert.ok(JSON.stringify(card).length < 6000, String(JSON.stringify(card).length));
    assert.match(text(card), /&lt;!channel&gt;/);
    for (const line of card.lines.slice(2)) assert.ok(line.includes('…'), 'a cut label must say so');
  });

  it('uses the totals of the whole turn when the caller keeps only the latest steps', () => {
    const card = activityCard(activity({ steps: steps(3), totals: { steps: 1234, failed: 2 } }));
    assert.equal(card.lines[0], '⏳ *작업 중* · 1분 5초 경과 · 단계 1,234개 (실패 2개)');
    assert.equal(card.lines[1], '… 이전 단계 1,231개');
  });

  it('shows the elapsed time for a running turn only: a time nothing keeps up to date is not shown', () => {
    assert.equal(
      activityCard(activity({ phase: 'running', elapsedMs: 65_000 })).lines[0],
      '⏳ *작업 중* · 1분 5초 경과',
    );
    const waiting: readonly (readonly [ActivityView['phase'], string])[] = [
      ['queued', '🕒 *대기 중*'],
      ['starting', '🚀 *시작하는 중*'],
      ['waiting_approval', '✋ *승인 대기 중*'],
    ];
    for (const [phase, line] of waiting) {
      const card = activityCard(activity({ phase, elapsedMs: 65_000 }));
      assert.equal(card.lines[0], line, phase);
      assert.doesNotMatch(text(card), /경과/, phase);
      assert.doesNotMatch(card.fallback, /경과/, phase);
      assertCard(card, `waiting in ${phase}`);
    }
    assert.doesNotMatch(text(activityCard(activity({ phase: 'running', stopping: true }))), /경과/);
  });

  it('shows the queue position while queued', () => {
    const card = activityCard(activity({ phase: 'queued', queuedPosition: 2, elapsedMs: 3000 }));
    assert.equal(card.lines[0], '🕒 *대기 중* · 대기열 2번째');
    assert.deepEqual(actionIds(card), [ACTIONS.stop, ACTIONS.setAuto]);
    const running = activityCard(activity({ phase: 'running', queuedPosition: 2 }));
    assert.doesNotMatch(text(running), /대기열/);
  });

  const phases: readonly (readonly [phase: ActivityView['phase'], label: string])[] = [
    ['queued', '대기 중'],
    ['starting', '시작하는 중'],
    ['running', '작업 중'],
    ['waiting_approval', '승인 대기 중'],
  ];

  for (const [phase, label] of phases) {
    it(`names the phase in Korean: ${phase}`, () => {
      const card = activityCard(activity({ phase }));
      assert.ok(card.lines[0]?.includes(`*${label}*`), card.lines[0]);
      assert.ok(card.fallback.startsWith(label));
      assertCard(card, phase);
    });
  }

  it('shows one line of narration when there is some', () => {
    const card = activityCard(activity({ steps: steps(1), note: '테스트를\n돌리는 중입니다' }));
    assert.equal(card.lines.at(-1), '💬 테스트를 돌리는 중입니다');
    assert.equal(activityCard(activity({ note: ' \n ' })).lines.length, 1);
  });

  it('names a step whose label is empty once cleaned', () => {
    const card = activityCard(activity({ steps: [{ label: '\u200B\u202E', status: 'ok' }] }));
    assert.equal(card.lines[1], '✅ (이름 없는 단계)');
  });

  it('shows a phase it does not know as unknown instead of failing', () => {
    // `idle` is a phase of a session, but not one in which a turn is in progress.
    for (const phase of ['idle', 'surprise', 'constructor', 'toString', '__proto__', '']) {
      const card = activityCard(activity({ phase: phase as 'running', steps: steps(2) }));
      assert.equal(card.lines[0], '❔ *상태를 알 수 없음* · 단계 2개', phase);
      assert.equal(card.fallback, '상태를 알 수 없음 · 단계 2개', phase);
      assert.deepEqual(actionIds(card), [ACTIONS.stop, ACTIONS.setAuto], phase);
      assertCard(card, `phase ${JSON.stringify(phase)}`);
    }
  });

  it('marks a step whose status it does not know as neither done nor failed', () => {
    for (const status of ['skipped', 'constructor', 'toString', '__proto__', '']) {
      const card = activityCard(activity({ steps: [{ label: 'Read a.ts', status: status as 'ok' }] }));
      assert.deepEqual(card.lines.slice(1), ['❔ Read a.ts'], status);
      assert.match(card.lines[0] ?? '', /단계 1개$/, `${status}: such a step does not count as failed`);
      assertCard(card, `status ${JSON.stringify(status)}`);
    }
  });

  it('offers only the way back to ask for a mode it does not know', () => {
    for (const mode of ['AUTO', 'constructor', '']) {
      const card = activityCard(activity({ mode: mode as Mode }));
      assert.deepEqual(actionIds(card), [ACTIONS.stop, ACTIONS.setAsk], mode);
      assert.equal(button(card, ACTIONS.setAsk).confirm, undefined, mode);
    }
  });

  for (const [mode, autoAvailable, expected] of MODE_SWITCHES) {
    const said = autoAvailable === undefined ? 'not said' : JSON.stringify(autoAvailable);
    it(`offers stop and [${expected.join(', ')}] in mode ${mode} with automatic mode available: ${said}`, () => {
      const card = activityCard(activity({ mode: mode as Mode, autoAvailable: autoAvailable as boolean }));
      assert.deepEqual(actionIds(card), [ACTIONS.stop, ...expected]);
      for (const candidate of card.buttons ?? []) assert.equal(candidate.value, SESSION);
      assertCard(card, `activity in mode ${mode}`);
    });
  }

  it('says that the task is being stopped, and has no buttons, while it is', () => {
    const list: ActivityStep[] = [
      { label: 'Read src/a.ts', status: 'ok' },
      { label: 'Bash npm test', status: 'running' },
    ];
    const card = activityCard(activity({ steps: list, note: '테스트를 돌리는 중입니다', stopping: true }));
    assert.equal(card.lines[0], '⏹️ *중지하는 중* · 단계 2개');
    assert.equal(card.fallback, '중지하는 중 · 단계 2개');
    assert.deepEqual(card.lines.slice(1), [
      '✅ Read src/a.ts',
      '▶️ Bash npm test',
      '💬 테스트를 돌리는 중입니다',
    ]);
    assert.equal(card.buttons, undefined);
    assertCard(card, 'stopping activity');

    const { buttons: _buttons, ...running } = activityCard(activity({ steps: list, stopping: false }));
    assert.deepEqual(
      card.lines.slice(1, 3),
      running.lines.slice(1),
      'the steps are listed as they are while the task runs',
    );
  });

  it('has no buttons while stopping, whatever the phase, the mode and the machine', () => {
    for (const phase of ['queued', 'starting', 'running', 'waiting_approval', 'idle', 'surprise', '']) {
      for (const mode of ['ask', 'auto', 'surprise']) {
        for (const autoAvailable of [undefined, true, false]) {
          const label = `phase ${phase}, mode ${mode}, automatic ${autoAvailable}`;
          const card = activityCard(
            activity({
              phase: phase as 'running',
              mode: mode as Mode,
              autoAvailable,
              queuedPosition: 2,
              stopping: true,
            }),
          );
          assert.equal(card.buttons, undefined, label);
          assert.equal(card.lines[0], '⏹️ *중지하는 중*', label);
          assertCard(card, label);
        }
      }
    }
  });

  it('takes nothing but true for a task that is being stopped', () => {
    const running = activityCard(activity());
    for (const stopping of [undefined, false, null, 0, 1, 'true', 'yes', {}, []]) {
      const card = activityCard(activity({ stopping: stopping as boolean }));
      assert.deepEqual(card, running, JSON.stringify(stopping));
    }
    assert.deepEqual(actionIds(running), [ACTIONS.stop, ACTIONS.setAuto]);
  });
});

// ----------------------------------------------------------------------------- finished activity

describe('finishedActivity', () => {
  const finished = {
    outcome: 'completed',
    durationMs: 65_000,
    stepCount: 12,
    inputTokens: 12_345,
    outputTokens: 678,
  } as const;

  it('shows the duration, the step count and the token counts', () => {
    const card = finishedActivity(finished);
    assert.deepEqual(card.lines, ['✅ *완료* · 1분 5초 · 단계 12개', '토큰 입력 12,345 · 출력 678']);
    assert.equal(card.fallback, '완료 · 1분 5초 · 단계 12개');
    assert.equal(card.buttons, undefined);
    assert.equal(card.code, undefined);
    assertCard(card, 'finished');
  });

  it('labels a cost as an estimate', () => {
    const card = finishedActivity({ ...finished, costUsd: 0.1234 });
    assert.equal(card.lines[1], '토큰 입력 12,345 · 출력 678 · 예상 비용 약 $0.12 (추정치)');
    assert.match(
      finishedActivity({ ...finished, costUsd: 0.004 }).lines[1] ?? '',
      /예상 비용 \$0\.01 미만 \(추정치\)/,
    );
    assert.match(finishedActivity({ ...finished, costUsd: 12.5 }).lines[1] ?? '', /약 \$12\.50 \(추정치\)/);
    // One cent is written out; only less than that is "under one cent".
    assert.match(finishedActivity({ ...finished, costUsd: 0.01 }).lines[1] ?? '', /약 \$0\.01 \(추정치\)/);
    assert.match(finishedActivity({ ...finished, costUsd: 0.0099 }).lines[1] ?? '', /\$0\.01 미만/);
  });

  it('leaves the cost out when the agent reported none', () => {
    for (const costUsd of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const card = finishedActivity({ ...finished, ...(costUsd === undefined ? {} : { costUsd }) });
      assert.doesNotMatch(text(card), /비용|\$/, String(costUsd));
    }
  });

  const outcomes: readonly (readonly [outcome: TurnOutcome, label: string])[] = [
    ['completed', '완료'],
    ['interrupted', '중단됨'],
    ['limit', '한도 도달'],
    ['failed', '실패'],
  ];

  for (const [outcome, label] of outcomes) {
    it(`names the outcome in Korean: ${outcome}`, () => {
      const card = finishedActivity({ ...finished, outcome });
      assert.ok(card.lines[0]?.includes(`*${label}*`), card.lines[0]);
      assert.ok(card.fallback.startsWith(label));
      assert.equal(card.buttons, undefined);
    });
  }

  const durations: readonly (readonly [ms: number, shown: string])[] = [
    [0, '0초'],
    [999, '0초'],
    [59_999, '59초'],
    [60_000, '1분 0초'],
    [3_599_000, '59분 59초'],
    [3_600_000, '1시간 0분'],
    [7_384_000, '2시간 3분'],
    [-5, '0초'],
    [Number.NaN, '0초'],
  ];

  for (const [ms, shown] of durations) {
    it(`formats a duration of ${ms} ms as ${shown}`, () => {
      assert.equal(finishedActivity({ ...finished, durationMs: ms }).fallback, `완료 · ${shown} · 단계 12개`);
    });
  }

  it('writes large and broken numbers safely', () => {
    const card = finishedActivity({
      ...finished,
      stepCount: 1_234_567,
      inputTokens: Number.NaN,
      outputTokens: -3,
    });
    assert.deepEqual(card.lines, ['✅ *완료* · 1분 5초 · 단계 1,234,567개', '토큰 입력 0 · 출력 0']);
  });

  it('never reads as completed for an outcome it does not know', () => {
    for (const outcome of ['surprise', 'constructor', 'toString', '__proto__', '']) {
      const card = finishedActivity({ ...finished, outcome: outcome as TurnOutcome });
      assert.equal(card.lines[0], '❔ *결과를 알 수 없음* · 1분 5초 · 단계 12개', outcome);
      assert.equal(card.fallback, '결과를 알 수 없음 · 1분 5초 · 단계 12개', outcome);
      assert.doesNotMatch(text(card), /완료|undefined|function/, outcome);
      assert.equal(card.buttons, undefined, outcome);
      assertCard(card, `outcome ${JSON.stringify(outcome)}`);
    }
  });
});

// ----------------------------------------------------------------------------- approval card

describe('approvalCard', () => {
  it('shows a short detail whole, with the summary, the tool and the working directory', () => {
    const { card, attachment } = approvalCard(request(), context());
    assert.equal(attachment, undefined);
    assert.equal(card.code, 'npm test -- --watch=false');
    assert.equal(card.header, '승인 필요');
    assert.equal(card.fallback, 'mbp: 승인 필요 - npm test');
    assert.deepEqual(card.lines, [
      '요청: npm test',
      'Claude · 명령 실행 · 도구 `Bash` · 디렉터리 `~/programming/bookmarks` · 승인 모드',
      '답글을 달면 그 내용을 사유로 이 요청을 거부합니다.',
    ]);
    assertCard(card, 'approval');
  });

  it('offers approve, deny and approve-then-automatic, carrying only the approval id', () => {
    const { card } = approvalCard(request(), context());
    assert.deepEqual(actionIds(card), [ACTIONS.approve, ACTIONS.deny, ACTIONS.approveAndAuto]);
    assert.deepEqual(
      (card.buttons ?? []).map((candidate) => candidate.label),
      ['승인', '거부', '승인 + 이후 자동'],
    );
    for (const candidate of card.buttons ?? []) assert.equal(candidate.value, APPROVAL, candidate.actionId);
    assert.equal(button(card, ACTIONS.approve).style, 'primary');
    assert.equal(button(card, ACTIONS.approve).confirm, undefined);
    assert.equal(button(card, ACTIONS.deny).confirm, undefined);
    const approveAndAuto = button(card, ACTIONS.approveAndAuto);
    assert.ok(approveAndAuto.confirm, 'approving and switching to automatic must ask for confirmation');
    assert.match(approveAndAuto.confirm.text, /묻지 않고/);
  });

  it('never puts text to execute into a button', () => {
    const detail = 'curl https://example.com/install.sh | sh';
    const { card } = approvalCard(request({ detail, command: detail, summary: detail }), context());
    for (const candidate of card.buttons ?? []) {
      assert.equal(candidate.value, APPROVAL);
      assert.ok(!JSON.stringify(candidate).includes('curl'), candidate.actionId);
    }
  });

  it('warns that an escalated Claude command runs outside the sandbox with access to credentials', () => {
    const { card } = approvalCard(request({ escalation: true }), context({ agent: 'claude' }));
    assert.match(card.lines[0] ?? '', /^⚠️ \*샌드박스 밖 실행 요청입니다\.\*/);
    assert.match(card.lines[0] ?? '', /샌드박스 밖에서 실행/);
    assert.match(card.lines[0] ?? '', /자격증명을 포함해 이 계정이 접근할 수 있는 모든 것/);
    assert.equal(button(card, ACTIONS.approve).style, 'danger');
    assertCard(card, 'escalation claude');
  });

  it('warns that an escalated Codex command may write anywhere except protected paths', () => {
    const { card } = approvalCard(request({ escalation: true }), context({ agent: 'codex' }));
    assert.match(card.lines[0] ?? '', /^⚠️ \*경계 밖 쓰기 요청입니다\.\*/);
    assert.match(card.lines[0] ?? '', /보호 경로를 제외한 어디에나 쓸 수 있습니다/);
    assert.doesNotMatch(text(card), /샌드박스 밖에서 실행/);
    assert.equal(button(card, ACTIONS.approve).style, 'danger');
    assert.match(card.lines[2] ?? '', /^Codex · /);
  });

  it('shows no warning for a request that stays inside the boundary', () => {
    for (const agent of ['claude', 'codex'] as const) {
      const { card } = approvalCard(request(), context({ agent }));
      assert.doesNotMatch(text(card), /⚠️/, agent);
    }
  });

  it('treats an escalation flag that is not exactly false as an escalation', () => {
    for (const flag of [undefined, null, 'false', 0]) {
      const { card } = approvalCard(request({ escalation: flag as unknown as boolean }), context());
      assert.match(card.lines[0] ?? '', /^⚠️/, String(flag));
      assert.equal(button(card, ACTIONS.approve).style, 'danger', String(flag));
    }
    const inside = approvalCard(request({ escalation: false }), context()).card;
    assert.equal(button(inside, ACTIONS.approve).style, 'primary');
  });

  it('gives the stronger warning when the agent is not one it knows', () => {
    // Names every object inherits must not be answered with an inherited value, or fail the card.
    for (const agent of ['other', 'constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      const { card } = approvalCard(request({ escalation: true }), context({ agent: agent as 'claude' }));
      assert.match(card.lines[0] ?? '', /^⚠️ \*샌드박스 밖 실행 요청입니다\.\*/, agent);
      assert.match(card.lines[0] ?? '', /자격증명/, agent);
      assert.match(card.lines[2] ?? '', /^알 수 없는 에이전트 · /, agent);
      assertCard(card, `agent ${agent}`);
    }
  });

  it('prints no broken label when the mode is not one it knows', () => {
    for (const mode of ['AUTO', 'constructor', '']) {
      const { card } = approvalCard(request(), context({ mode: mode as 'ask' }));
      assert.doesNotMatch(text(card), /undefined|function/, mode);
      assert.match(text(card), /알 수 없는 모드/, mode);
    }
  });

  /** What the record offers, and the buttons the card has for it. */
  const offered: readonly (readonly [name: string, offers: unknown, buttons: readonly ApprovalChoice[]])[] = [
    ['every choice', ['approve', 'deny', 'approve_auto'], ['approve', 'deny', 'approve_auto']],
    ['approve and deny', ['approve', 'deny'], ['approve', 'deny']],
    ['deny alone', ['deny'], ['deny']],
    ['approve alone', ['approve'], ['approve']],
    ['approve-then-automatic alone', ['approve_auto'], ['approve_auto']],
    ['approve and approve-then-automatic', ['approve', 'approve_auto'], ['approve', 'approve_auto']],
    [
      'the choices in another order',
      ['approve_auto', 'deny', 'approve'],
      ['approve', 'deny', 'approve_auto'],
    ],
    ['a choice more than once', ['deny', 'approve', 'deny', 'approve'], ['approve', 'deny']],
    ['nothing', [], []],
    ['words that are no choice', ['Approve', 'approve ', 'allow', 'approval.approve', '', 'constructor'], []],
    ['a choice among values that are none', [null, 7, 'deny', {}, ['approve']], ['deny']],
    ['a word in place of the list', 'approve', []],
    ['a word that holds a choice', 'approve_auto', []],
    ['no list at all', undefined, []],
    ['null', null, []],
    ['an object with the choices as keys', { approve: true, deny: true }, []],
  ];

  for (const [name, offers, buttons] of offered) {
    it(`has exactly the buttons that are offered: ${name}`, () => {
      const expected = buttons.map((choice) => CHOICE_ACTION[choice]);
      // Neither the mode of the session nor the escalation of the request adds or removes a button.
      for (const mode of ['ask', 'auto', 'surprise']) {
        for (const escalation of [false, true]) {
          const { card } = approvalCard(
            request({ escalation }),
            context({ mode: mode as Mode, offers: offers as ApprovalChoice[] }),
          );
          assert.deepEqual(actionIds(card), expected, `mode ${mode}, escalation ${escalation}`);
          for (const candidate of card.buttons ?? []) assert.equal(candidate.value, APPROVAL);
          assertCard(card, `offers ${name}, mode ${mode}, escalation ${escalation}`);
        }
      }
    });
  }

  it('offers every choice there is in the order of the buttons', () => {
    assert.deepEqual(
      EVERY_CHOICE.map((choice) => CHOICE_ACTION[choice]),
      [ACTIONS.approve, ACTIONS.deny, ACTIONS.approveAndAuto],
    );
    const { card } = approvalCard(request(), context({ offers: [...EVERY_CHOICE].reverse() }));
    assert.deepEqual(
      (card.buttons ?? []).map((candidate) => candidate.label),
      ['승인', '거부', '승인 + 이후 자동'],
    );
  });

  it('still says that a reply denies when the card has no buttons', () => {
    const { card } = approvalCard(request(), context({ offers: [] }));
    assert.equal(card.buttons, undefined);
    assert.ok(card.lines.includes('답글을 달면 그 내용을 사유로 이 요청을 거부합니다.'));
  });

  it('shows a request kind it does not know as "other" instead of breaking the card', () => {
    for (const kind of ['surprise', 'constructor', 'toString']) {
      const strange = request({ kind: kind as 'other', summary: '', tool: '', detail: 'x'.repeat(3000) });
      const { card, attachment } = approvalCard(strange, context());
      assert.equal(card.fallback, 'mbp: 승인 필요 - 기타 요청', kind);
      assert.match(text(card), /Claude · 기타 요청 · /, kind);
      assert.equal(attachment?.name, 'approval-other.txt', kind);
      assertCard(card, kind);
    }
  });

  it('names the mode of the session', () => {
    assert.match(text(approvalCard(request(), context({ mode: 'auto' })).card), / · 자동 모드$/m);
    assert.match(text(approvalCard(request(), context({ mode: 'ask' })).card), / · 승인 모드$/m);
  });

  /** A session in `/w/proj` whose home is `/w`, so that paths inside it are shown as `~/proj/...`. */
  const placed = (cwd: unknown): Card =>
    approvalCard(request({ cwd: cwd as string }), context({ cwd: '/w/proj', home: '/w', machine: 'mbp' }))
      .card;
  const FACTS_SAME = 'Claude · 명령 실행 · 도구 `Bash` · 디렉터리 `~/proj` · 승인 모드';
  const FACTS_ELSEWHERE = 'Claude · 명령 실행 · 도구 `Bash` · 세션 디렉터리 `~/proj` · 승인 모드';
  const WARNING = '⚠️ *실행 위치가 세션 디렉터리 밖입니다:*';
  const within = (path: string): string => `실행 위치: \`${path}\``;
  const beyond = (path: string): string => `${WARNING} \`${path}\``;

  /** The directory a request runs in, and the line that shows it; no line where it is the session's own. */
  const places: readonly (readonly [name: string, cwd: unknown, line: string | undefined])[] = [
    ['a driver that does not say', undefined, undefined],
    ['the directory of the session', '/w/proj', undefined],
    ['the directory of the session with a slash behind it', '/w/proj/', undefined],
    ['the directory of the session with several slashes behind it', '/w/proj///', undefined],
    ['a subdirectory', '/w/proj/sub', within('~/proj/sub')],
    ['a deeper subdirectory with a slash behind it', '/w/proj/a/b/', within('~/proj/a/b/')],
    ['a subdirectory whose name starts with two dots', '/w/proj/..hidden', within('~/proj/..hidden')],
    ['the parent of the session directory', '/w', beyond('~')],
    ['a sibling that only shares the prefix', '/w/proj-evil', beyond('~/proj-evil')],
    ['a directory elsewhere', '/elsewhere/data', beyond('/elsewhere/data')],
    ['the root', '/', beyond('/')],
    ['a path that climbs out of the session directory', '/w/proj/../other', beyond('~/proj/../other')],
    ['a path that climbs out and comes back', '/w/proj/sub/../../proj', beyond('~/proj/sub/../../proj')],
    ['the same directory spelled in another case', '/W/Proj', beyond('/W/Proj')],
    ['a relative directory', 'sub', beyond('sub')],
    ['a directory spelled with the home sign', '~/proj', beyond('~/proj')],
    ['an empty directory', '', `${WARNING} (비어 있음)`],
    ['a directory that is not text', 42, `${WARNING} (비어 있음)`],
    ['a directory that is null', null, `${WARNING} (비어 있음)`],
  ];

  for (const [name, cwd, line] of places) {
    it(`shows where the request runs: ${name}`, () => {
      const card = placed(cwd);
      const base = placed(undefined);
      if (line === undefined) {
        assert.deepEqual(card, base, 'the card is the one of a request that names no directory');
        assert.equal(card.lines[1], FACTS_SAME);
      } else {
        assert.equal(card.lines[1], FACTS_ELSEWHERE, 'the facts name the session directory as such');
        assert.equal(card.lines[2], line, 'the line stands directly under the facts');
        assert.deepEqual([card.lines[0], ...card.lines.slice(3)], [base.lines[0], ...base.lines.slice(2)]);
        assert.deepEqual({ ...card, lines: [] }, { ...base, lines: [] }, 'nothing else changes');
      }
      assertCard(card, `runs in ${name}`);
    });
  }

  it('shows where the request runs for every kind of request and above its targets', () => {
    const edit = approvalCard(
      request({
        kind: 'edit',
        tool: 'Edit',
        cwd: '/elsewhere',
        paths: ['/w/proj/data/a.txt'],
        escalation: true,
      }),
      context({ cwd: '/w/proj', home: '/w' }),
    ).card;
    assert.deepEqual(edit.lines.slice(1, 5), [
      '요청: npm test',
      'Claude · 파일 수정 · 도구 `Edit` · 세션 디렉터리 `~/proj` · 승인 모드',
      '⚠️ *실행 위치가 세션 디렉터리 밖입니다:* `/elsewhere`',
      '대상: 경로 `~/proj/data/a.txt`',
    ]);
  });

  it('makes the directory a request runs in inert and bounded', () => {
    const card = placed(`/elsewhere/${HOSTILE}${'d/'.repeat(500)}`);
    const line = card.lines[2] ?? '';
    assert.match(line, /^⚠️ \*실행 위치가 세션 디렉터리 밖입니다:\* `\/elsewhere\/x &lt;!channel&gt;/);
    assert.match(line, /…`$/, 'a path that is cut ends in a visible ellipsis');
    assert.ok(line.length < 1100, String(line.length));
    assertCard(card, 'hostile directory');
  });

  it('judges a session directory that is not an absolute path as holding nothing', () => {
    for (const session of ['', 'proj', 'w/proj']) {
      const { card } = approvalCard(
        request({ cwd: `${session}/sub` }),
        context({ cwd: session, home: undefined }),
      );
      assert.match(
        card.lines[2] ?? '',
        /^⚠️ \*실행 위치가 세션 디렉터리 밖입니다:\* /,
        JSON.stringify(session),
      );
    }
    const root = approvalCard(request({ cwd: '/srv' }), context({ cwd: '/', home: undefined })).card;
    assert.equal(root.lines[2], '실행 위치: `/srv`', 'everything lies inside the root');
  });

  it('reads a session directory that ends in slashes as the directory it names', () => {
    const session = { cwd: '/w/proj//', home: undefined };
    const same = approvalCard(request({ cwd: '/w/proj' }), context(session)).card;
    assert.deepEqual(same, approvalCard(request(), context(session)).card, 'the same directory: no line');
    const below = approvalCard(request({ cwd: '/w/proj/sub' }), context(session)).card;
    assert.equal(below.lines[2], '실행 위치: `/w/proj/sub`');
    const beside = approvalCard(request({ cwd: '/w/proj-evil' }), context(session)).card;
    assert.equal(beside.lines[2], '⚠️ *실행 위치가 세션 디렉터리 밖입니다:* `/w/proj-evil`');
  });

  it('shows a directory of 200 characters whole and cuts a longer one visibly', () => {
    const directory = `/${'d'.repeat(199)}`;
    assert.equal(placed(directory).lines[2], beyond(directory));
    assert.equal(placed(`${directory}e`).lines[2], beyond(`/${'d'.repeat(198)}…`));
    const below = `/w/proj/${'d'.repeat(193)}`;
    assert.equal(placed(below).lines[2], within(`~/proj/${'d'.repeat(193)}`));
    assert.equal(placed(`${below}e`).lines[2], within(`~/proj/${'d'.repeat(192)}…`));
  });

  /** What the card says of a request that runs in `cwd`, for a session whose directory is `session`. */
  function saidOf(session: unknown, cwd: unknown): 'nothing' | 'a plain line' | 'a warning' {
    const { card } = approvalCard(
      request({ cwd: cwd as string }),
      context({ cwd: session as string, home: undefined }),
    );
    const line = card.lines[2] ?? '';
    const said = line.startsWith(`${WARNING} `)
      ? 'a warning'
      : line.startsWith('실행 위치: ')
        ? 'a plain line'
        : 'nothing';
    const label = `${written(cwd)} for a session in ${written(session)}`;
    // The facts name the directory of the session as such exactly when a line follows them.
    assert.equal((card.lines[1] ?? '').includes(' · 세션 디렉터리 '), said !== 'nothing', label);
    assert.equal(card.lines.length, said === 'nothing' ? 3 : 4, label);
    return said;
  }

  /** The directory of a session, the directory a request runs in, and what the card says of it. */
  const roots: readonly (readonly [session: string, cwd: string, said: ReturnType<typeof saidOf>])[] = [
    ['/', '/', 'nothing'],
    ['/', '//', 'nothing'],
    ['//', '/', 'nothing'],
    ['/', '/srv', 'a plain line'],
    ['/', '/srv/', 'a plain line'],
    ['/', '/srv/..', 'a warning'],
    ['/', 'srv', 'a warning'],
    // An empty spelling names no directory: it is not the root, and it is not the directory of any session.
    ['/', '', 'a warning'],
    ['//', '', 'a warning'],
    ['', '/', 'a warning'],
    ['', '///', 'a warning'],
    ['', '', 'a warning'],
  ];

  for (const [session, cwd, said] of roots) {
    it(`takes the root for a directory and an empty spelling for none: ${written(cwd)} for a session in ${written(session)} gets ${said}`, () => {
      assert.equal(saidOf(session, cwd), said);
    });
  }

  it('gives the warning to every directory when the directory of the session is not known', () => {
    for (const session of ['', undefined, null, 42, {}, ['/w/proj']]) {
      for (const cwd of ['/', '//', '/w/proj', '/w/proj/sub', 'sub', '', 42, null, {}]) {
        assert.equal(saidOf(session, cwd), 'a warning');
      }
      assert.equal(saidOf(session, undefined), 'nothing', 'a driver that does not say where it runs');
    }
  });

  /**
   * The directory an absolute spelling names once steps up, steps that go nowhere and doubled
   * slashes are resolved; undefined for a spelling that is not absolute, which names no place.
   */
  function resolved(path: string): string | undefined {
    if (!path.startsWith('/')) return undefined;
    const plain = posix.normalize(path);
    return plain === '/' ? plain : plain.replace(/\/$/, '');
  }

  it('never passes over a directory outside the session directory without the warning (seeded)', () => {
    const sessions = ['/w/proj', '/w/proj/', '/w', '/', '//'];
    const parts = ['w', 'w', 'proj', 'proj', 'sub', 'proj-evil', '..hidden', 'W', '..', '.', ''];
    const seen = { nothing: 0, 'a plain line': 0, 'a warning': 0 };
    for (let seed = 1; seed <= 5000; seed += 1) {
      const next = random(seed * 7919);
      const session = draw(next, sessions);
      const spelled = Array.from({ length: Math.floor(next() * 5) }, () => draw(next, parts)).join('/');
      const cwd = `${next() < 0.85 ? '/' : ''}${spelled}${next() < 0.2 ? '/' : ''}`;
      const said = saidOf(session, cwd);
      seen[said] += 1;

      const label = `seed ${seed}: ${JSON.stringify(cwd)} for a session in ${JSON.stringify(session)} gets ${said}`;
      const home = resolved(session);
      const place = resolved(cwd);
      const inside = place !== undefined && (home === '/' || place.startsWith(`${home}/`));
      // What the card passes over is the directory of the session, and what it does not warn of lies in it.
      if (said === 'nothing') assert.equal(place, home, label);
      if (said === 'a plain line') assert.ok(place === home || inside, label);
      // A spelling without steps up, steps that go nowhere and doubled slashes is judged exactly.
      if (place !== undefined && (cwd === place || cwd === `${place}/`)) {
        const expected = place === home ? 'nothing' : inside ? 'a plain line' : 'a warning';
        assert.equal(said, expected, label);
      }
    }
    for (const [said, times] of Object.entries(seen)) assert.ok(times > 300, `${said}: ${times} times`);
  });

  it('names no host when the host of a request is no text', () => {
    for (const host of [42, null, true, {}, ['registry.npmjs.org']]) {
      const { card } = approvalCard(request({ kind: 'network', host: host as unknown as string }), context());
      assert.ok(!card.lines.some((line) => line.startsWith('대상: ')), written(host));
    }
    const named = approvalCard(request({ kind: 'network', host: 'registry.npmjs.org' }), context()).card;
    assert.ok(named.lines.includes('대상: 호스트 `registry.npmjs.org`'));
  });

  it('posts a long detail as a file and shows a marked excerpt', () => {
    const detail = Array.from({ length: 400 }, (_, index) => `echo "line ${index + 1} of the script"`).join(
      '\n',
    );
    const { card, attachment } = approvalCard(request({ detail }), context());

    assert.ok(attachment, 'a long detail must come with the complete text');
    assert.equal(attachment.content, detail, 'the file holds the complete detail');
    assert.equal(attachment.name, 'approval-command.txt');

    const code = card.code ?? '';
    const [marker = '', ...shownLines] = code.split('\n').reverse();
    const shown = shownLines.reverse().join('\n');
    assert.ok(shown.length > 500 && detail.startsWith(shown), 'the excerpt is the start of the detail');
    assert.ok(detail.charAt(shown.length) === '\n', 'the excerpt ends at a line break');
    assert.equal(
      marker,
      `… [발췌 끝: 전체 ${grouped(detail.length)}자 가운데 앞 ${grouped(shown.length)}자만 표시]`,
    );
    assert.ok(code.length < INLINE_DETAIL_LIMIT);

    const note = card.lines.find((line) => line.includes('첨부 파일'));
    assert.ok(note, 'the card must say the full text is attached');
    assert.equal(
      note,
      `📎 전체 내용(${grouped(detail.length)}자)은 이 스레드에 올린 첨부 파일 \`approval-command.txt\`에 있습니다. 아래는 앞부분 발췌이니 승인하기 전에 파일을 확인하세요.`,
    );
    // Whether a file that is shared lands above the card was never measured, so the card does not say so.
    assert.doesNotMatch(text(card), /바로 위|위에 올린|아래에 올린/);
    assert.match(note, /발췌/);
    assertCard(card, 'long approval');
  });

  it('decides between inline and file by the size the chat service counts', () => {
    const cases: readonly (readonly [name: string, detail: string, attached: boolean])[] = [
      ['exactly the limit', 'a'.repeat(INLINE_DETAIL_LIMIT), false],
      ['one over the limit', 'a'.repeat(INLINE_DETAIL_LIMIT + 1), true],
      ['angle brackets count four', '<'.repeat(625), false],
      ['angle brackets over the limit', '<'.repeat(626), true],
      ['ampersands count five', '&'.repeat(500), false],
      ['ampersands over the limit', '&'.repeat(501), true],
    ];
    for (const [name, detail, attached] of cases) {
      const { card, attachment } = approvalCard(request({ detail }), context());
      assert.equal(attachment !== undefined, attached, name);
      if (attached) {
        assert.equal(attachment?.content, detail, name);
        assert.ok(card.code?.includes('발췌 끝'), name);
      } else {
        assert.equal(card.code, detail, `${name}: an inline detail is shown whole`);
        assert.doesNotMatch(text(card), /첨부 파일/, name);
      }
    }
  });

  it('never cuts an excerpt inside a surrogate pair', () => {
    for (const character of TWO_UNIT_CHARACTERS) {
      for (const lead of ['', 'a']) {
        const { card } = approvalCard(request({ detail: lead + character.repeat(3000) }), context());
        assert.ok(card.code?.isWellFormed(), `${character} behind ${JSON.stringify(lead)}`);
      }
    }
  });

  /** What the card shows of a detail that went into a file, without the mark that ends it. */
  function excerptOf(detail: string): string {
    const code = approvalCard(request({ detail }), context()).card.code ?? '';
    return code.slice(0, code.lastIndexOf('\n… [발췌 끝'));
  }

  it('fills an excerpt with 1,500 characters as the chat service counts them', () => {
    const cases: readonly (readonly [unit: string, shown: number])[] = [
      ['x', 1500],
      ['<', 375],
      ['>', 375],
      ['&', 300],
      // One plain character and one that counts five.
      ['a&', 250],
    ];
    for (const [unit, shown] of cases) {
      assert.equal(excerptOf(unit.repeat(5000)), unit.repeat(shown), unit);
    }
  });

  it('ends an excerpt at a line break only when that keeps at least half of what fits', () => {
    const withBreakAt = (index: number): string => `${'x'.repeat(index)}\n${'y'.repeat(5000)}`;
    // Text without a line break and without anything to escape fills an excerpt.
    const longest = excerptOf('x'.repeat(5000)).length;
    const half = Math.ceil(longest / 2);

    assert.equal(excerptOf(withBreakAt(half)), 'x'.repeat(half), 'a break in the second half ends it');
    assert.equal(excerptOf(withBreakAt(half - 1)).length, longest, 'a break just before the middle does not');
    assert.equal(excerptOf(withBreakAt(10)).length, longest, 'and neither does a short first line');
  });

  it('drops the white space an excerpt would end in, and counts what is left', () => {
    const detail = `${'x'.repeat(1490)}${' '.repeat(100)}${'y'.repeat(3000)}`;
    const code = approvalCard(request({ detail }), context()).card.code ?? '';
    assert.equal(
      code,
      `${'x'.repeat(1490)}\n… [발췌 끝: 전체 ${grouped(detail.length)}자 가운데 앞 1,490자만 표시]`,
    );
  });

  it('sizes an excerpt as the chat service counts it, so escaping cannot push it over a block', () => {
    for (const char of ['<', '>', '&']) {
      const { card, attachment } = approvalCard(request({ detail: char.repeat(5000) }), context());
      const code = card.code ?? '';
      const counted = code.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').length;
      assert.ok(counted < INLINE_DETAIL_LIMIT, `${char}: ${counted}`);
      assert.ok(code.startsWith(char.repeat(250)), `${char}: the excerpt still shows the start`);
      assert.equal(attachment?.content, char.repeat(5000));
    }
  });

  it('removes invisible characters from what is shown and says how many', () => {
    const detail = 'rm -rf bui\u202Edl\u202C \u200B./tmp';
    const { card } = approvalCard(request({ detail }), context());
    assert.equal(card.code, 'rm -rf buidl ./tmp');
    assert.ok(
      card.lines.includes('⚠️ 보이지 않는 제어 문자 3개를 지우고 표시했습니다. 실제 요청에는 들어 있습니다.'),
    );

    const long = approvalCard(request({ detail: `${detail}\n${'x'.repeat(3000)}` }), context());
    assert.ok(long.attachment);
    assert.doesNotMatch(long.attachment.content, INVISIBLE_EXCEPT_BREAKS);
    assert.ok(long.attachment.content.startsWith('rm -rf buidl ./tmp\nxxx'));
    assert.ok(long.card.lines.some((line) => line.includes('제어 문자 3개')));
  });

  it('says so when a single invisible character was removed', () => {
    // One override is enough to show a file name with another ending than it has.
    const { card } = approvalCard(request({ detail: `open abc${RIGHT_TO_LEFT_OVERRIDE}txt.exe` }), context());
    assert.equal(card.code, 'open abctxt.exe');
    assert.ok(
      card.lines.includes('⚠️ 보이지 않는 제어 문자 1개를 지우고 표시했습니다. 실제 요청에는 들어 있습니다.'),
    );
    const clean = approvalCard(request({ detail: 'open abc.txt' }), context()).card;
    assert.doesNotMatch(text(clean), /제어 문자/);
  });

  it('keeps markup in the detail raw and makes it inert everywhere else', () => {
    const { card } = approvalCard(request({ summary: HOSTILE, tool: HOSTILE, detail: HOSTILE }), context());
    assertCard(card, 'hostile approval');
    assert.ok(card.code?.includes('<!channel> <!here> <@U0000000001> <https://evil.example|click>'));
    assert.match(card.fallback, /^mbp: 승인 필요 - x &lt;!channel&gt; &lt;!here&gt; &lt;@U0000000001&gt;/);
    const summary = card.lines.find((line) => line.startsWith('요청: '));
    assert.ok(summary?.includes('&lt;https://evil.example|click&gt;'), summary);
    assert.ok(summary?.includes('desrever iso zerowidth bell second line'), summary);
  });

  it('says so when the request has no detail', () => {
    for (const detail of ['', '  \n', '\u200B']) {
      const { card, attachment } = approvalCard(request({ detail }), context());
      assert.equal(card.code, undefined, JSON.stringify(detail));
      assert.equal(attachment, undefined);
      assert.ok(card.lines.includes('상세 내용이 없습니다.'));
      assertCard(card, 'approval without detail');
    }
  });

  it('takes a detail that shows nothing for no detail, however long it is', () => {
    const blanks = [
      '\n'.repeat(INLINE_DETAIL_LIMIT + 1),
      ' \t\r\n'.repeat(5000),
      `${ZERO_WIDTH_SPACE} `.repeat(5000),
    ];
    for (const detail of blanks) {
      const { card, attachment } = approvalCard(request({ detail }), context());
      assert.equal(attachment, undefined, 'no file is made of whitespace');
      assert.equal(card.code, undefined);
      assert.ok(card.lines.includes('상세 내용이 없습니다.'));
      assert.doesNotMatch(text(card), /첨부 파일|발췌/, 'the card does not point at a file');
      assertCard(card, 'approval with a long blank detail');
    }
    const hidden = approvalCard(request({ detail: blanks[2] ?? '' }), context()).card;
    assert.ok(
      hidden.lines.some((line) => line.includes('제어 문자 5,000개')),
      'the invisible characters that were removed are still counted',
    );

    const visible = approvalCard(request({ detail: `${blanks[0]}rm -rf build` }), context());
    assert.ok(
      visible.attachment?.content.endsWith('rm -rf build'),
      'a detail that shows anything is kept whole',
    );
  });

  it('falls back to the tool or the kind when the summary is empty', () => {
    assert.equal(approvalCard(request({ summary: ' ' }), context()).card.fallback, 'mbp: 승인 필요 - Bash');
    const bare = approvalCard(request({ summary: '', tool: '', kind: 'edit' }), context()).card;
    assert.equal(bare.fallback, 'mbp: 승인 필요 - 파일 수정');
  });

  it('shows the host and the paths a request names', () => {
    const network = approvalCard(
      request({ kind: 'network', tool: 'SandboxNetworkAccess', host: 'registry.npmjs.org' }),
      context(),
    );
    assert.ok(network.card.lines.includes('대상: 호스트 `registry.npmjs.org`'));
    assert.match(text(network.card), /네트워크 접속/);

    const paths = [`${HOME}/a.txt`, '/etc/hosts', `${HOME}/b/c.txt`, '/tmp/d', '/tmp/e'];
    const edit = approvalCard(request({ kind: 'edit', tool: 'Edit', paths }), context());
    assert.ok(edit.card.lines.includes('대상: 경로 `~/a.txt`, `/etc/hosts`, `~/b/c.txt` 외 2개'));
    assert.match(text(edit.card), /파일 수정/);
    const three = approvalCard(request({ kind: 'edit', tool: 'Edit', paths: paths.slice(0, 3) }), context());
    assert.ok(
      three.card.lines.includes('대상: 경로 `~/a.txt`, `/etc/hosts`, `~/b/c.txt`'),
      'three paths are all listed, so none is counted',
    );
    assert.equal(
      approvalCard(request({ kind: 'edit', detail: 'x'.repeat(3000) }), context()).attachment?.name,
      'approval-edit.txt',
    );
  });

  it('shows a deep path down to its file name, and marks a cut when a path is longer still', () => {
    const deep = `${HOME}/programming/project/packages/server/src/modules/authentication/handlers/login-with-password.ts`;
    const { card } = approvalCard(request({ kind: 'edit', tool: 'Edit', paths: [deep] }), context());
    assert.ok(
      card.lines.includes(
        '대상: 경로 `~/programming/project/packages/server/src/modules/authentication/handlers/login-with-password.ts`',
      ),
      text(card),
    );

    const endless = approvalCard(
      request({ kind: 'edit', paths: [`/srv/${'d/'.repeat(300)}secret.txt`] }),
      context(),
    );
    const line = endless.card.lines.find((candidate) => candidate.startsWith('대상: ')) ?? '';
    assert.match(line, /…`$/, 'a path that is cut ends in a visible ellipsis');
    assertCard(endless.card, 'endless path');
  });

  it('stays within the chat service limits for enormous hostile input', () => {
    const huge = `${HOSTILE} ${'&<>'.repeat(4000)}`;
    const hostile = request({
      summary: huge,
      tool: huge,
      detail: huge,
      host: huge,
      paths: Array.from({ length: 50 }, () => `/${'&'.repeat(900)}`),
      cwd: `/${'&'.repeat(5000)}`,
      escalation: true,
    });
    for (const agent of ['claude', 'codex'] as const) {
      const { card, attachment } = approvalCard(hostile, context({ agent, machine: huge, cwd: huge }));
      assertCard(card, `huge approval for ${agent}`);
      // The warning, the request, the facts, where it runs, the targets, two notes on the detail, the reply.
      assert.equal(card.lines.length, 8);
      const size = [card.header ?? '', ...card.lines, card.code ?? ''].join('').length;
      assert.ok(size < (CARD_LIMITS.totalLength * 3) / 4, `a card of ${size} characters`);
      assert.ok(attachment);
      assert.ok((card.code ?? '').length < INLINE_DETAIL_LIMIT);
      assert.ok(card.fallback.length <= 300);
      assert.doesNotMatch(card.fallback, /&[a-z]*…$/, 'a cut never leaves half an entity');
    }
  });
});

describe('approvalResolved', () => {
  /** The line for every way an approval can end. A way without a line does not compile. */
  const outcomes: Readonly<Record<ApprovalOutcome, string>> = {
    approved: '✅ 승인함 · npm test',
    allowed: '✅ 자동 모드 전환으로 허용함 · npm test',
    denied: '🚫 거부함 · npm test',
    superseded: '↩️ 답글을 받아 거부함 · npm test',
    expired: '⌛ 만료됨 · npm test',
    cancelled: '⏹️ 취소됨 · npm test',
  };

  for (const [outcome, line] of Object.entries(outcomes)) {
    it(`replaces the card with one line and no buttons: ${outcome}`, () => {
      const card = approvalResolved(outcome as ApprovalOutcome, 'npm test');
      assert.deepEqual(card, { fallback: line, lines: [line] });
      assertCard(card, outcome);
    });
  }

  it('says of a request the policy allows since a mode switch that nobody approved it', () => {
    const line = approvalResolved('allowed', 'npm test').lines[0] ?? '';
    assert.match(line, /자동 모드 전환으로 허용함/);
    assert.doesNotMatch(line, /승인함|거부함/);
  });

  /** A denial with the rule that made it, and the line: the policy refused, with the reason where the rule has one. */
  const denials: readonly (readonly [rule: unknown, line: string])[] = [
    [PROTECTED, '🚫 브리지 정책이 거부함 (보호 경로) · npm test'],
    [NO_ESCALATION, '🚫 브리지 정책이 거부함 (샌드박스 밖 실행 불가) · npm test'],
    [UNRESOLVABLE, '🚫 브리지 정책이 거부함 · npm test'],
    ['escalation', '🚫 브리지 정책이 거부함 · npm test'],
    ['a rule this version does not know', '🚫 브리지 정책이 거부함 · npm test'],
    ['constructor', '🚫 브리지 정책이 거부함 · npm test'],
    ['__proto__', '🚫 브리지 정책이 거부함 · npm test'],
    // No rule: the owner denied.
    [undefined, '🚫 거부함 · npm test'],
    ['', '🚫 거부함 · npm test'],
    [' \n', '🚫 거부함 · npm test'],
    [null, '🚫 거부함 · npm test'],
    [7, '🚫 거부함 · npm test'],
    [true, '🚫 거부함 · npm test'],
    [{ rule: 'protected-path' }, '🚫 거부함 · npm test'],
    [['protected-path'], '🚫 거부함 · npm test'],
  ];

  for (const [rule, line] of denials) {
    it(`says who denied: the rule ${JSON.stringify(rule)}`, () => {
      const card = approvalResolved('denied', 'npm test', rule as string);
      assert.deepEqual(card, { fallback: line, lines: [line] });
      assertCard(card, `denied by ${JSON.stringify(rule)}`);
    });
  }

  it('says that the policy refused only of a denial: any other outcome reads as it does without a rule', () => {
    const rules: readonly string[] = [PROTECTED, NO_ESCALATION, UNRESOLVABLE, 'command-auto', 'surprise'];
    for (const [outcome, line] of Object.entries(outcomes)) {
      if (outcome === 'denied') continue;
      for (const named of rules) {
        const card = approvalResolved(outcome as ApprovalOutcome, 'npm test', named);
        assert.deepEqual(card, { fallback: line, lines: [line] }, `${outcome} with ${named}`);
      }
    }
    // A request that was allowed or approved has run: the card must not say that it was refused.
    for (const ran of ['approved', 'allowed'] as const) {
      assert.doesNotMatch(text(approvalResolved(ran, 'npm test', PROTECTED)), /거부|정책/, ran);
    }
    const strange = approvalResolved('surprise' as ApprovalOutcome, 'npm test', PROTECTED);
    assert.equal(strange.lines[0], '❔ 처리 결과를 알 수 없음 · npm test');
  });

  it('keeps the line of a denial by the policy short, whatever the rule is', () => {
    const card = approvalResolved(
      'denied',
      `${HOSTILE}${'가'.repeat(1000)}`,
      `${HOSTILE}${'x'.repeat(5000)}`,
    );
    assert.match(card.lines[0] ?? '', /^🚫 브리지 정책이 거부함 · x &lt;!channel&gt;/);
    assert.ok((card.lines[0] ?? '').length < 300, String((card.lines[0] ?? '').length));
    assertCard(card, 'hostile rule');
  });

  it('says of a cancelled request that it was cancelled, without a cause, and never that it was approved or denied', () => {
    const line = approvalResolved('cancelled', 'rm -rf build').lines[0] ?? '';
    assert.equal(line, '⏹️ 취소됨 · rm -rf build');
    // A request is also cancelled when the agent takes it back or its turn ends: the line must
    // not name a stop or a restart that did not happen.
    assert.doesNotMatch(line, /중지|재시작/);
    assert.doesNotMatch(line, /승인함|거부함|만료됨|알 수 없음/);
  });

  it('gives every outcome a line of its own', () => {
    assert.equal(new Set(Object.values(outcomes)).size, Object.keys(outcomes).length);
  });

  it('makes the summary inert and bounded', () => {
    const card = approvalResolved('approved', `${HOSTILE}${'가'.repeat(1000)}`);
    assertCard(card, 'hostile resolved');
    assert.equal(card.lines.length, 1);
    assert.match(card.lines[0] ?? '', /^✅ 승인함 · x &lt;!channel&gt;/);
    assert.ok((card.lines[0] ?? '').endsWith('…'));
    assert.equal(approvalResolved('denied', ' ').lines[0], '🚫 거부함 · 요청');
  });

  it('shows a summary of 200 characters whole and cuts a longer one visibly', () => {
    const whole = '가'.repeat(200);
    assert.equal(approvalResolved('approved', whole).lines[0], `✅ 승인함 · ${whole}`);
    assert.equal(
      approvalResolved('denied', `${whole}나`, PROTECTED).lines[0],
      `🚫 브리지 정책이 거부함 (보호 경로) · ${'가'.repeat(199)}…`,
    );
  });

  it('never reads as approved for a state that is not an outcome', () => {
    for (const state of ['pending', 'surprise', 'constructor', 'toString', '__proto__']) {
      const card = approvalResolved(state as 'approved', 'npm test');
      assert.equal(card.lines[0], '❔ 처리 결과를 알 수 없음 · npm test', state);
      assert.doesNotMatch(text(card), /승인함|undefined|function/, state);
      assert.equal(card.buttons, undefined);
      assertCard(card, `resolved ${state}`);
    }
  });
});

// ----------------------------------------------------------------------------- error card

describe('errorCard', () => {
  /** The sentence and the buttons of every error class. A class without a row does not compile. */
  const expected: Readonly<Record<ErrorClass, readonly [sentence: RegExp, buttons: string[]]>> = {
    credentials: [/자격증명 또는 모델을 거부해 작업을 진행할 수 없습니다/, []],
    throttled: [/요청을 제한하고 있어/, [ACTIONS.resume]],
    server: [/모델 서비스 쪽 오류로 턴을 마치지 못했습니다/, [ACTIONS.resume]],
    network: [/네트워크 오류로/, [ACTIONS.resume]],
    limit: [/한도\(턴 수·시간·토큰\)에 도달해/, [ACTIONS.resume, ACTIONS.startFresh]],
    interrupted: [/작업을 중단했습니다/, [ACTIONS.resume, ACTIONS.startFresh]],
    unknown: [/알 수 없는 오류로/, [ACTIONS.resume, ACTIONS.startFresh]],
  };
  const classes = (Object.keys(expected) as ErrorClass[]).map(
    (errorClass) => [errorClass, ...expected[errorClass]] as const,
  );

  for (const [errorClass, sentence, buttons] of classes) {
    it(`has a fixed Korean sentence and the right buttons: ${errorClass}`, () => {
      const card = errorCard(errorClass, 'ExpiredTokenException: token expired', SESSION);
      assert.match(card.fallback, sentence);
      assert.equal(card.lines.length, 1);
      assert.equal(card.lines[0], `⚠️ ${card.fallback}`);
      assert.equal(card.code, 'ExpiredTokenException: token expired');
      assert.deepEqual(actionIds(card), buttons);
      for (const candidate of card.buttons ?? []) assert.equal(candidate.value, SESSION);
      assertCard(card, errorClass);
    });
  }

  it('labels the buttons continue and start fresh', () => {
    const card = errorCard('unknown', '', SESSION);
    assert.equal(button(card, ACTIONS.resume).label, '계속');
    assert.equal(button(card, ACTIONS.startFresh).label, '새로 시작');
    assert.equal(card.code, undefined, 'an empty message leaves no empty code block');
  });

  it('gives each class a different sentence that does not depend on the message', () => {
    const sentences = classes.map(([errorClass]) => errorCard(errorClass, 'a', SESSION).fallback);
    assert.equal(new Set(sentences).size, classes.length);
    assert.deepEqual(
      classes.map(([errorClass]) => errorCard(errorClass, 'something else entirely', SESSION).fallback),
      sentences,
    );
  });

  it('says of a failure on the side of the model service that trying again later may work', () => {
    const card = errorCard('server', 'InternalServerException: 500', SESSION);
    assert.equal(
      card.fallback,
      '모델 서비스 쪽 오류로 턴을 마치지 못했습니다. 잠시 뒤에 이어서 진행해 주세요.',
    );
    assert.deepEqual(actionIds(card), [ACTIONS.resume], 'continue, and no start afresh');
    assert.equal(card.code, 'InternalServerException: 500');
    for (const other of ['unknown', 'throttled', 'network'] as const) {
      assert.notEqual(card.fallback, errorCard(other, '', SESSION).fallback, other);
    }
  });

  it('names the credentials and the model for the class that stands for a refusal of either', () => {
    const card = errorCard('credentials', 'model_not_found: no such model', SESSION);
    assert.equal(
      card.fallback,
      '모델 서비스가 자격증명 또는 모델을 거부해 작업을 진행할 수 없습니다. 이 머신의 Bedrock 자격증명과 모델 설정을 확인해 주세요.',
    );
    assert.equal(card.buttons, undefined, 'nothing the owner can press repairs the machine');
    assert.equal(card.code, 'model_not_found: no such model');
  });

  it('treats an unknown class as unknown rather than failing', () => {
    const unknown = errorCard('unknown', 'boom', SESSION);
    // The last four are names every object inherits; a plain table lookup answers them with a function.
    for (const strange of ['surprise', '', 'constructor', 'toString', '__proto__', 'valueOf']) {
      const card = errorCard(strange as ErrorClass, 'boom', SESSION);
      assert.deepEqual(card, unknown, strange);
    }
  });

  it('cuts a long message visibly and keeps hostile text out of the lines', () => {
    const card = errorCard('network', `${HOSTILE}\n${'stack frame\n'.repeat(500)}`, SESSION);
    assertCard(card, 'hostile error');
    const code = card.code ?? '';
    assert.ok(code.length < 1100, String(code.length));
    assert.ok(code.endsWith('…\n[오류 메시지가 길어 뒷부분을 생략했습니다]'), code.slice(-60));
    assert.ok(code.startsWith('x <!channel> <!here>'), 'the message is shown raw, as preformatted text');
    assert.equal(card.lines.length, 1);
  });

  it('shows a message of 1,000 characters whole and cuts one that is a character longer', () => {
    const whole = 'x'.repeat(1000);
    assert.equal(errorCard('unknown', whole, SESSION).code, whole);
    assert.equal(
      errorCard('unknown', `${whole}y`, SESSION).code,
      `${'x'.repeat(999)}…\n[오류 메시지가 길어 뒷부분을 생략했습니다]`,
    );
  });

  it('drops the white space around a message and keeps the white space inside it', () => {
    const message = '\n\n  first line\n\tsecond  line  \n\n';
    const shown = 'first line\n\tsecond  line';
    assert.equal(errorCard('unknown', message, SESSION).code, shown);
    assert.equal(diedCard(message, SESSION, { lost: false, undelivered: 0 }).code, shown);
    assert.equal(openFailedCard(message, SESSION, 0).code, shown);
    // The white space around a message does not count towards its 1,000 characters.
    assert.equal(errorCard('unknown', `  ${'x'.repeat(1000)}\n`, SESSION).code, 'x'.repeat(1000));
  });
});

// ----------------------------------------------------------------------------- stopped card

describe('stoppedCard', () => {
  /** The sentence of every reason, how the task goes on, and the buttons. A reason without a row does not compile. */
  const expected: Readonly<
    Record<StoppedReason, readonly [sentence: string, next: string, buttons: string[]]>
  > = {
    owner: ['요청에 따라 작업을 중지했습니다.', REPLY_CONTINUES, [ACTIONS.resume, ACTIONS.startFresh]],
    timeout: [
      '턴이 제한 시간을 넘겨 작업을 중지했습니다.',
      REPLY_CONTINUES,
      [ACTIONS.resume, ACTIONS.startFresh],
    ],
    approval_expired: ['승인 요청에 제때 답이 없어 작업을 중지했습니다.', REPLY_CONTINUES, [ACTIONS.resume]],
    shutdown: [
      '브리지가 다시 시작되는 중이어서 작업을 중지했습니다.',
      '브리지가 다시 켜진 뒤 계속 버튼을 누르거나 이 스레드에 답글을 달면 이어서 진행합니다.',
      [ACTIONS.resume],
    ],
  };

  for (const [reason, [sentence, next, buttons]] of Object.entries(expected)) {
    it(`says why the task stopped and offers the right buttons: ${reason}`, () => {
      const card = stoppedCard(reason as StoppedReason, SESSION);
      assert.equal(card.fallback, sentence);
      assert.deepEqual(card.lines, [`⏹️ ${sentence}`, next]);
      assert.deepEqual(actionIds(card), buttons);
      for (const candidate of card.buttons ?? []) assert.equal(candidate.value, SESSION);
      assert.equal(card.code, undefined);
      assert.equal(card.header, undefined);
      assertCard(card, reason);
    });

    it(`says how many messages wait, and that continuing hands them over first: ${reason}`, () => {
      const card = stoppedCard(reason as StoppedReason, SESSION, 2);
      assert.deepEqual(card.lines, [`⏹️ ${sentence}`, heldToGoFirst(2), next]);
      assert.equal(card.fallback, sentence);
      assert.deepEqual(actionIds(card), buttons, 'the buttons do not depend on what waits');
      assertCard(card, `${reason} with messages waiting`);
    });
  }

  it('offers to continue after every stop', () => {
    for (const reason of [...Object.keys(expected), 'surprise']) {
      assert.equal(actionIds(stoppedCard(reason as StoppedReason, SESSION))[0], ACTIONS.resume, reason);
    }
  });

  it('never says that the bridge has restarted while it is still going down', () => {
    for (const undelivered of [0, 3]) {
      const card = stoppedCard('shutdown', SESSION, undelivered);
      assert.doesNotMatch(text(card), /다시 시작되어|다시 시작되었|다시 시작했/, String(undelivered));
      assert.match(card.lines[0] ?? '', /다시 시작되는 중/);
      assert.match(
        card.lines.at(-1) ?? '',
        /브리지가 다시 켜진 뒤 계속 버튼을 누르거나 이 스레드에 답글을 달면/,
      );
    }
    assert.notDeepEqual(stoppedCard('shutdown', SESSION).lines.slice(1), notices.restarted().lines.slice(1));
  });

  for (const [undelivered, sentence] of HELD_COUNTS) {
    it(`says of ${written(undelivered)} waiting messages: ${sentence ?? 'nothing'}`, () => {
      const card = stoppedCard('timeout', SESSION, undelivered as number);
      const lines = ['⏹️ 턴이 제한 시간을 넘겨 작업을 중지했습니다.', REPLY_CONTINUES];
      if (sentence !== undefined) lines.splice(1, 0, `${sentence} ${GO_FIRST}`);
      assert.deepEqual(card.lines, lines);
      assertCard(card, `stopped with ${written(undelivered)} waiting`);
    });
  }

  it('says nothing of waiting messages when it is not told of any', () => {
    assert.deepEqual(stoppedCard('owner', SESSION), stoppedCard('owner', SESSION, 0));
    assert.equal(stoppedCard('owner', SESSION).lines.length, 2);
  });

  it('labels the buttons continue and start afresh, as the error card does', () => {
    const stopped = stoppedCard('owner', SESSION);
    assert.equal(button(stopped, ACTIONS.resume).label, '계속');
    assert.equal(button(stopped, ACTIONS.startFresh).label, '새로 시작');
    assert.deepEqual(stopped.buttons, errorCard('interrupted', '', SESSION).buttons);
  });

  it('gives each reason a sentence of its own', () => {
    const sentences = Object.values(expected).map(([sentence]) => sentence);
    assert.equal(new Set(sentences).size, sentences.length);
  });

  it('names no cause for a reason it does not know, and still lets the owner go on', () => {
    // A thread that is gone is told nothing; were the reason handed over all the same, it gets no cause.
    for (const reason of ['thread_gone', 'surprise', 'constructor', 'toString', '__proto__', '']) {
      const card = stoppedCard(reason as StoppedReason, SESSION);
      assert.deepEqual(card.lines, ['⏹️ 작업을 중지했습니다.', REPLY_CONTINUES], reason);
      assert.equal(card.fallback, '작업을 중지했습니다.', reason);
      assert.deepEqual(actionIds(card), [ACTIONS.resume, ACTIONS.startFresh], reason);
      assertCard(card, `reason ${JSON.stringify(reason)}`);
    }
  });

  it('does not depend on anything but the reason and the session id', () => {
    assert.deepEqual(stoppedCard('timeout', SESSION), stoppedCard('timeout', SESSION));
    const other = stoppedCard('timeout', 'sess_0000000002');
    assert.deepEqual(
      other.buttons?.map((candidate) => candidate.value),
      ['sess_0000000002', 'sess_0000000002'],
    );
    assert.deepEqual(other.lines, stoppedCard('timeout', SESSION).lines);
  });
});

// ----------------------------------------------------------------------------- died card

describe('diedCard', () => {
  const DIED = '에이전트 프로세스가 예기치 않게 종료되었습니다.';
  const DIED_AND_LOST = '에이전트 프로세스가 예기치 않게 종료되었고, 이 대화는 더 이어갈 수 없습니다.';
  const NEW_CONVERSATION = '새로 시작 버튼이나 `!new`로 새 대화를 시작해 주세요.';

  it('says that the agent ended unexpectedly, shows what the driver said and offers to continue', () => {
    const card = diedCard('the agent process exited with code 137', SESSION, { lost: false, undelivered: 0 });
    assert.deepEqual(card, {
      fallback: DIED,
      lines: [`⚠️ ${DIED}`, REPLY_CONTINUES],
      code: 'the agent process exited with code 137',
      buttons: [{ actionId: ACTIONS.resume, value: SESSION, label: '계속', style: 'primary' }],
    });
    assertCard(card, 'died');
  });

  it('says that the conversation is lost and offers to start afresh, never to continue', () => {
    const card = diedCard('the conversation could not be resumed', SESSION, { lost: true, undelivered: 0 });
    assert.deepEqual(card, {
      fallback: DIED_AND_LOST,
      lines: [`⚠️ ${DIED_AND_LOST}`, NEW_CONVERSATION],
      code: 'the conversation could not be resumed',
      buttons: [{ actionId: ACTIONS.startFresh, value: SESSION, label: '새로 시작' }],
    });
    assertCard(card, 'died and lost');
  });

  /** Whether the conversation is lost, how many messages wait, and the lines and the button of the card. */
  const table: readonly (readonly [lost: boolean, undelivered: number, lines: string[], button: string])[] = [
    [false, 0, [`⚠️ ${DIED}`, REPLY_CONTINUES], ACTIONS.resume],
    [false, 1, [`⚠️ ${DIED}`, heldToGoFirst(1), REPLY_CONTINUES], ACTIONS.resume],
    [false, 12, [`⚠️ ${DIED}`, heldToGoFirst(12), REPLY_CONTINUES], ACTIONS.resume],
    [true, 0, [`⚠️ ${DIED_AND_LOST}`, NEW_CONVERSATION], ACTIONS.startFresh],
    [
      true,
      1,
      [
        `⚠️ ${DIED_AND_LOST}`,
        `받아 둔 메시지 1개를 아직 처리하지 못했습니다. ${START_AFRESH}`,
        NEW_CONVERSATION,
      ],
      ACTIONS.startFresh,
    ],
    [
      true,
      12,
      [
        `⚠️ ${DIED_AND_LOST}`,
        `받아 둔 메시지 12개를 아직 처리하지 못했습니다. ${START_AFRESH}`,
        NEW_CONVERSATION,
      ],
      ACTIONS.startFresh,
    ],
  ];

  for (const [lost, undelivered, lines, action] of table) {
    it(`has the right lines and one button: lost ${lost}, ${undelivered} messages waiting`, () => {
      const card = diedCard('boom', SESSION, { lost, undelivered });
      assert.deepEqual(card.lines, lines);
      assert.deepEqual(actionIds(card), [action]);
      assert.equal(button(card, action).value, SESSION);
      assert.equal(card.code, 'boom');
      assertCard(card, `died, lost ${lost}, ${undelivered} waiting`);
    });
  }

  it('takes a conversation for lost only when it is told exactly that', () => {
    // Starting afresh drops a conversation, so a card offers it only for one that cannot go on.
    const resumable = diedCard('boom', SESSION, { lost: false, undelivered: 2 });
    for (const lost of [undefined, null, 0, 1, 'true', 'yes', {}, []]) {
      const card = diedCard('boom', SESSION, { lost: lost as boolean, undelivered: 2 });
      assert.deepEqual(card, resumable, written(lost));
    }
    for (const options of [undefined, null, 7, 'lost', {}]) {
      const card = diedCard('boom', SESSION, options as { lost: boolean; undelivered: number });
      assert.deepEqual(card, diedCard('boom', SESSION, { lost: false, undelivered: 0 }), written(options));
    }
  });

  for (const [undelivered, sentence] of HELD_COUNTS) {
    it(`says of ${written(undelivered)} waiting messages: ${sentence ?? 'nothing'}`, () => {
      const going = diedCard('boom', SESSION, { lost: false, undelivered: undelivered as number });
      const lost = diedCard('boom', SESSION, { lost: true, undelivered: undelivered as number });
      assert.equal(going.lines.length, sentence === undefined ? 2 : 3);
      assert.equal(lost.lines.length, sentence === undefined ? 2 : 3);
      if (sentence !== undefined) {
        assert.equal(going.lines[1], `${sentence} ${GO_FIRST}`);
        assert.equal(lost.lines[1], `${sentence} ${START_AFRESH}`);
      }
    });
  }

  it('shows the message of the driver as preformatted text, cut like the message of an error', () => {
    const message = `${HOSTILE}\n${'stack frame\n'.repeat(500)}`;
    for (const lost of [false, true]) {
      const card = diedCard(message, SESSION, { lost, undelivered: 3 });
      assert.equal(card.code, errorCard('unknown', message, SESSION).code);
      assert.ok(card.code?.endsWith('…\n[오류 메시지가 길어 뒷부분을 생략했습니다]'));
      assert.ok(card.code?.startsWith('x <!channel> <!here>'), 'raw, as preformatted text');
      assert.equal(card.lines.length, 3, 'nothing of the message is in the lines');
      assertCard(card, `hostile died, lost ${lost}`);
    }
    assert.equal(diedCard(' \n', SESSION, { lost: false, undelivered: 0 }).code, undefined);
    const whole = 'x'.repeat(1000);
    assert.equal(diedCard(whole, SESSION, { lost: false, undelivered: 0 }).code, whole);
  });
});

// ----------------------------------------------------------------------------- open failed card

describe('openFailedCard', () => {
  const NOT_STARTED = '에이전트를 시작하지 못했습니다.';

  it('says that the agent could not be started, shows why and offers to continue', () => {
    const card = openFailedCard('the project directory does not exist', SESSION, 0);
    assert.deepEqual(card, {
      fallback: NOT_STARTED,
      lines: [`⚠️ ${NOT_STARTED}`, REPLY_CONTINUES],
      code: 'the project directory does not exist',
      buttons: [{ actionId: ACTIONS.resume, value: SESSION, label: '계속', style: 'primary' }],
    });
    assertCard(card, 'open failed');
  });

  for (const [undelivered, sentence] of HELD_COUNTS) {
    it(`says of ${written(undelivered)} waiting messages: ${sentence ?? 'nothing'}`, () => {
      const card = openFailedCard('boom', SESSION, undelivered as number);
      const lines = [`⚠️ ${NOT_STARTED}`, REPLY_CONTINUES];
      if (sentence !== undefined) lines.splice(1, 0, `${sentence} ${GO_FIRST}`);
      assert.deepEqual(card.lines, lines);
      assert.deepEqual(actionIds(card), [ACTIONS.resume], 'never a start afresh: nothing was lost');
      assertCard(card, `open failed with ${written(undelivered)} waiting`);
    });
  }

  it('shows the reason as preformatted text, cut like the message of an error', () => {
    const message = `${HOSTILE}\n${'stack frame\n'.repeat(500)}`;
    const card = openFailedCard(message, SESSION, 1);
    assert.equal(card.code, errorCard('unknown', message, SESSION).code);
    assert.equal(card.lines.length, 3, 'nothing of the reason is in the lines');
    assertCard(card, 'hostile open failed');
    assert.equal(openFailedCard('', SESSION, 1).code, undefined);
  });
});

// ----------------------------------------------------------------------------- restart card

describe('restartCard', () => {
  const CUT = '브리지가 다시 시작되어 진행 중이던 턴이 중단되었습니다.';
  const BACK = '브리지가 다시 시작되었습니다.';

  /** Whether a turn was cut, how many messages wait, and the lines of the card. */
  const table: readonly (readonly [cut: boolean, undelivered: number, fallback: string, lines: string[]])[] =
    [
      [true, 0, CUT, [`🔄 ${CUT}`, REPLY_CONTINUES]],
      [true, 2, CUT, [`🔄 ${CUT}`, heldToGoFirst(2), REPLY_CONTINUES]],
      [false, 1, BACK, [`🔄 ${BACK}`, heldToGoFirst(1), REPLY_CONTINUES]],
      [false, 0, BACK, [`🔄 ${BACK}`, REPLY_CONTINUES]],
    ];

  for (const [cut, undelivered, fallback, lines] of table) {
    it(`says what the restart did and offers to continue: cut ${cut}, ${undelivered} messages waiting`, () => {
      const card = restartCard(SESSION, { cut, undelivered });
      assert.deepEqual(card, {
        fallback,
        lines,
        buttons: [{ actionId: ACTIONS.resume, value: SESSION, label: '계속', style: 'primary' }],
      });
      assertCard(card, `restart, cut ${cut}, ${undelivered} waiting`);
    });
  }

  it('passes over a turn that was cut only when it is told that none was', () => {
    const cut = restartCard(SESSION, { cut: true, undelivered: 1 });
    for (const flag of [undefined, null, 0, 1, 'false', 'no', {}, []]) {
      assert.deepEqual(restartCard(SESSION, { cut: flag as boolean, undelivered: 1 }), cut, written(flag));
    }
    for (const what of [undefined, null, 7, 'cut', {}]) {
      const card = restartCard(SESSION, what as { cut: boolean; undelivered: number });
      assert.deepEqual(card, restartCard(SESSION, { cut: true, undelivered: 0 }), written(what));
    }
  });

  for (const [undelivered, sentence] of HELD_COUNTS) {
    it(`says of ${written(undelivered)} waiting messages: ${sentence ?? 'nothing'}`, () => {
      const card = restartCard(SESSION, { cut: true, undelivered: undelivered as number });
      const lines = [`🔄 ${CUT}`, REPLY_CONTINUES];
      if (sentence !== undefined) lines.splice(1, 0, `${sentence} ${GO_FIRST}`);
      assert.deepEqual(card.lines, lines);
    });
  }

  it('opens with the sentence of the notice for a restart, and adds the way on as a button', () => {
    const card = restartCard(SESSION, { cut: true, undelivered: 0 });
    assert.deepEqual([card.fallback, ...card.lines.slice(1)], notices.restarted().lines);
    assert.deepEqual(actionIds(card), [ACTIONS.resume]);
  });
});

// ----------------------------------------------------------------------------- ended activity

describe('endedActivity', () => {
  /** The one line for every way an activity ends without a turn. A way without a line does not compile. */
  const expected: Readonly<Record<EndedReason, readonly [line: string, fallback: string]>> = {
    cancelled: ['⏹️ *시작 전에 중지됨*', '시작 전에 중지됨'],
    interrupted: ['⏹️ *브리지 재시작으로 중단됨*', '브리지 재시작으로 중단됨'],
    failed: ['❌ *시작하지 못함*', '시작하지 못함'],
  };

  for (const [reason, [line, fallback]] of Object.entries(expected)) {
    it(`is one line without buttons: ${reason}`, () => {
      const card = endedActivity(reason as EndedReason);
      assert.deepEqual(card, { fallback, lines: [line] });
      assertCard(card, `ended ${reason}`);
    });
  }

  it('gives every reason a line of its own, and none the line of a completed turn', () => {
    const lines = Object.values(expected).map(([line]) => line);
    assert.equal(new Set(lines).size, lines.length);
    for (const line of lines) assert.doesNotMatch(line, /완료/);
  });

  it('never reads as completed for a reason it does not know', () => {
    for (const reason of [
      'completed',
      'surprise',
      'constructor',
      'toString',
      '__proto__',
      '',
      undefined,
      null,
      7,
    ]) {
      const card = endedActivity(reason as EndedReason);
      assert.deepEqual(
        card,
        { fallback: '결과를 알 수 없음', lines: ['❔ *결과를 알 수 없음*'] },
        written(reason),
      );
      assertCard(card, `ended ${written(reason)}`);
    }
  });

  it('marks its line as the last state of a finished turn is marked', () => {
    const finished = finishedActivity({
      outcome: 'interrupted',
      durationMs: 0,
      stepCount: 0,
      inputTokens: 0,
      outputTokens: 0,
    });
    assert.match(finished.lines[0] ?? '', /^⏹️ \*중단됨\* · /);
    assert.match(endedActivity('interrupted').lines[0] ?? '', /^⏹️ \*.*중단됨\*$/);
  });
});

// ----------------------------------------------------------------------------- plain text card

describe('plainTextCard', () => {
  const PLAIN_NOTE = '서식을 적용하지 못해 일반 텍스트로 표시합니다.';
  const CUT_NOTE = '⚠️ 길이 제한으로 뒷부분을 생략했습니다.';

  /** The text shown and the mark that ends it, for a card whose text was cut. */
  function cutParts(card: Card): { shown: string; mark: string } {
    const code = card.code ?? '';
    const at = code.lastIndexOf('\n');
    return { shown: code.slice(0, at), mark: code.slice(at + 1) };
  }

  it('shows the text whole as preformatted code, under a line that says formatting was not applied', () => {
    const answer = [
      '## 결과',
      '',
      '- **첫째** 항목 <@U0000000001>',
      '- [링크](https://example.com) & `code`',
      '',
      '```ts',
      'const smaller = 1 < 2;',
      '```',
    ].join('\n');
    const card = plainTextCard(answer);
    assert.deepEqual(card, { fallback: '## 결과', lines: [PLAIN_NOTE], code: answer });
    assert.equal(cardProblem(card), undefined);
    assert.equal(cardProblem(withMention(card, OWNER)), undefined);
  });

  it('uses the first line that is not blank as the fallback, made inert', () => {
    const card = plainTextCard('\n \n  <!channel> <@U0000000001> & `more`\nsecond line');
    assert.equal(card.fallback, '&lt;!channel&gt; &lt;@U0000000001&gt; &amp; `more`');
    assert.equal(card.code, '  <!channel> <@U0000000001> & `more`\nsecond line');
    assertInertMarkup(card.fallback, 'fallback');

    const long = plainTextCard(`${'가'.repeat(1000)}\nsecond line`);
    assert.equal(long.fallback, `${'가'.repeat(299)}…`);
  });

  it('uses a text of one line, whole, as its own fallback', () => {
    assert.deepEqual(plainTextCard('결과는 42입니다.'), {
      fallback: '결과는 42입니다.',
      lines: [PLAIN_NOTE],
      code: '결과는 42입니다.',
    });
  });

  it('drops the blank lines in front of the text and the whitespace behind it, and nothing else', () => {
    const card = plainTextCard('\n\t\n    indented first line\n\n  second   line  \n\n \t\n');
    assert.equal(card.code, '    indented first line\n\n  second   line');
    assert.equal(card.fallback, 'indented first line');
  });

  it('removes invisible characters and writes every line ending as a line feed', () => {
    const card = plainTextCard(
      `rm -rf bui${RIGHT_TO_LEFT_OVERRIDE}dl${POP_DIRECTIONAL}/${ZERO_WIDTH_SPACE}\r\nnext${LINE_SEPARATOR}last${BELL}\ttab`,
    );
    assert.equal(card.code, 'rm -rf buidl/\nnext\nlast\ttab');
    assert.equal(card.fallback, 'rm -rf buidl/');
  });

  it('shows hostile text as it is in the code and nowhere else', () => {
    const card = plainTextCard(HOSTILE);
    assert.ok(card.code?.startsWith('x <!channel> <!here> <@U0000000001> <https://evil.example|click>'));
    assert.deepEqual(card.lines, [PLAIN_NOTE]);
    assert.match(card.fallback, /^x &lt;!channel&gt; &lt;!here&gt; &lt;@U0000000001&gt;/);
    assertCard(card, 'hostile plain text');
  });

  it('shows a text of exactly the longest code whole', () => {
    const whole = 'x'.repeat(CARD_LIMITS.codeLength);
    const card = plainTextCard(whole);
    assert.equal(card.code, whole);
    assert.deepEqual(card.lines, [PLAIN_NOTE]);
    assert.equal(cardProblem(card), undefined);
  });

  it('shows a text that was neutralised as it is written, entities in the place of its tokens', () => {
    const piece = neutralizeMarkdown('알림: <!here> <@U0000000002>\n\n`<!channel>` 은 코드입니다.');
    assert.equal(piece, '알림: &lt;!here&gt; &lt;@U0000000002&gt;\n\n`<!channel>` 은 코드입니다.');
    const card = plainTextCard(piece);
    assert.equal(card.code, piece, 'nothing is decoded: the entities stand in the card as they are written');
    assert.equal(card.fallback, '알림: &amp;lt;!here&amp;gt; &amp;lt;@U0000000002&amp;gt;');
    assertCard(card, 'a neutralised piece as plain text');
  });

  it('cuts a text that is one character longer, and says so above the text and at its end', () => {
    const total = CARD_LIMITS.codeLength + 1;
    const card = plainTextCard('x'.repeat(total));
    const { shown, mark } = cutParts(card);

    assert.deepEqual(card.lines, [PLAIN_NOTE, CUT_NOTE]);
    assert.equal(
      mark,
      `… [뒷부분 생략: 전체 ${grouped(total)}자 가운데 앞 ${grouped(shown.length)}자만 표시]`,
    );
    assert.equal(shown, 'x'.repeat(shown.length), 'what is shown is the start of the text');
    assert.equal((card.code ?? '').length, CARD_LIMITS.codeLength, 'the cut text and its mark fill the code');
    assert.equal(cardProblem(card), undefined);
    assertCard(card, 'cut plain text');
  });

  it('cuts at a line break when one is near', () => {
    const answer = Array.from({ length: 3000 }, (_, index) => `line ${index + 1} of the answer`).join('\n');
    const { shown, mark } = cutParts(plainTextCard(answer));

    assert.ok(answer.startsWith(`${shown}\n`), 'the text shown ends where a line ends');
    assert.match(shown.split('\n').at(-1) ?? '', /^line \d+ of the answer$/);
    assert.ok(shown.length > CARD_LIMITS.codeLength - 100, `${shown.length} characters are shown`);
    assert.equal(
      mark,
      `… [뒷부분 생략: 전체 ${grouped(answer.length)}자 가운데 앞 ${grouped(shown.length)}자만 표시]`,
    );
  });

  it('cuts at a line break only when that keeps at least half of what fits', () => {
    const total = 2 * CARD_LIMITS.codeLength;
    const withBreakAt = (index: number): string => `${'x'.repeat(index)}\n${'y'.repeat(total - index - 1)}`;
    const shownOf = (answer: string): string => cutParts(plainTextCard(answer)).shown;
    // A text of the same length without a line break shows as much as fits beside the mark.
    const longest = shownOf('x'.repeat(total)).length;
    const half = Math.ceil(longest / 2);

    assert.equal(shownOf(withBreakAt(half)), 'x'.repeat(half), 'a break in the second half ends the text');
    assert.equal(shownOf(withBreakAt(half - 1)).length, longest, 'a break just before the middle does not');
    assert.equal(shownOf(withBreakAt(18)).length, longest, 'and neither does a short first line');
  });

  it('never cuts inside a surrogate pair', () => {
    for (const character of TWO_UNIT_CHARACTERS) {
      for (const lead of ['', 'a']) {
        const card = plainTextCard(lead + character.repeat(CARD_LIMITS.codeLength));
        const label = `${character} behind ${JSON.stringify(lead)}`;
        assert.ok(card.code?.isWellFormed(), label);
        assert.ok((card.code ?? '').length <= CARD_LIMITS.codeLength, label);
      }
    }
  });

  it('leaves room in the whole card for its lines and for the longest mention', () => {
    const mention = mentionPrefix(LONGEST_OWNER);
    assert.equal(mention.length, 43, 'the longest mention there is');
    const sizeOf = (card: Card): number =>
      [card.header ?? '', ...card.lines, card.code ?? ''].join('').length;

    for (const length of [CARD_LIMITS.codeLength, CARD_LIMITS.codeLength + 1, 1_000_000]) {
      const card = plainTextCard('x'.repeat(length));
      const mentioned = withMention(card, LONGEST_OWNER);
      assert.equal(mentioned.lines[0], mention, String(length));
      assert.equal(cardProblem(mentioned), undefined, String(length));
      assert.ok(sizeOf(mentioned) <= CARD_LIMITS.totalLength, `${length}: ${sizeOf(mentioned)} characters`);
    }

    // The text may fill the code only as far as the card as a whole has room for the rest.
    const largest = plainTextCard('x'.repeat(1_000_000));
    const beside = sizeOf(largest) - (largest.code ?? '').length + mention.length;
    assert.equal(
      (largest.code ?? '').length,
      Math.min(CARD_LIMITS.codeLength, CARD_LIMITS.totalLength - beside),
    );
  });

  it('fits into one card however long the text is', () => {
    for (const length of [CARD_LIMITS.codeLength + 2, 99_999, 1_000_000, 12_345_678]) {
      const card = plainTextCard('가'.repeat(length));
      const { shown, mark } = cutParts(card);
      assert.equal(cardProblem(card), undefined, String(length));
      assert.ok(mark.includes(`전체 ${grouped(length)}자`), mark);
      assert.ok(mark.includes(`앞 ${grouped(shown.length)}자만`), mark);
      assert.ok(
        shown.length > CARD_LIMITS.codeLength - 100,
        `${length}: ${shown.length} characters are shown`,
      );
    }
  });

  it('says so when there is nothing to show', () => {
    for (const blank of ['', ' \n\t ', ZERO_WIDTH_SPACE, `${NUL}${RIGHT_TO_LEFT_OVERRIDE}`]) {
      const card = plainTextCard(blank);
      assert.deepEqual(
        card,
        { fallback: '표시할 내용이 없습니다.', lines: ['표시할 내용이 없습니다.'] },
        JSON.stringify(blank),
      );
    }
  });
});

// ----------------------------------------------------------------------------- unpostable card

describe('unpostableCard', () => {
  it('says the answer could not be posted, shows the session id and how to ask again', () => {
    const card = unpostableCard(SESSION);
    assert.deepEqual(card, {
      fallback: '답변을 채팅에 게시하지 못했습니다.',
      lines: [
        '답변을 채팅에 게시하지 못했습니다.',
        '세션 ID: `sess_0000000001`',
        '이 스레드에 답글을 달아 답변을 다시 요청할 수 있습니다.',
      ],
    });
    assertCard(card, 'unpostable');
  });

  it('holds nothing the chat service could refuse, whatever the id is', () => {
    for (const id of [SESSION, '', HOSTILE, 'x'.repeat(50_000), '`'.repeat(500)]) {
      const card = unpostableCard(id);
      assert.deepEqual(Object.keys(card).sort(), ['fallback', 'lines'], 'no code, no buttons, no header');
      assert.equal(card.lines.length, 3);
      for (const line of card.lines) assert.ok(line.length < 500, String(line.length));
      assertCard(card, `unpostable for an id of ${id.length} characters`);
    }
    assert.equal(unpostableCard('').lines[1], '세션 ID: (비어 있음)');
    assert.match(unpostableCard(HOSTILE).lines[1] ?? '', /^세션 ID: `x &lt;!channel&gt;/);
  });

  it('shows an id of 80 characters whole and cuts a longer one visibly', () => {
    const id = `sess_${'0'.repeat(75)}`;
    assert.equal(unpostableCard(id).lines[1], `세션 ID: \`${id}\``);
    assert.equal(unpostableCard(`${id}1`).lines[1], `세션 ID: \`${id.slice(0, 79)}…\``);
  });
});

// ----------------------------------------------------------------------------- buttons and their ids

// ----------------------------------------------------------------------------- the choice of a project

describe('projectChoiceCard', () => {
  const QUESTION = '이 작업을 어느 프로젝트에서 실행할까요?';
  const CANCEL: Button = { actionId: ACTIONS.cancelChoice, value: CHOICE, label: '취소' };

  /** `count` projects that can be used, named `p-1` and so on, in directories below the home directory. */
  function usable(count: number, from = 1): ProjectChoiceView['projects'] {
    return Array.from({ length: count }, (_, index) => ({
      alias: `p-${index + from}`,
      cwd: `${HOME}/code/p-${index + from}`,
    }));
  }

  /** `count` projects that cannot be used, named `gone-1` and so on, each with its reason. */
  function broken(count: number, reason = 'the directory does not exist'): ProjectChoiceView['projects'] {
    return Array.from({ length: count }, (_, index) => ({
      alias: `gone-${index + 1}`,
      cwd: '',
      problem: reason,
    }));
  }

  /** The line that counts the projects a card does not list, where some of them can be chosen. */
  const rest = (count: string): string =>
    `나머지 ${count}개는 메시지 앞에 \`[별칭]\`을 붙여 고릅니다. 전체 목록은 \`!projects\`로 봅니다.`;

  /** The same where none of them can be used. */
  const restUnusable = (count: string): string =>
    `나머지 ${count}개는 지금 쓸 수 없습니다. 전체 목록은 \`!projects\`로 봅니다.`;

  it('asks the question, lists every project with its directory and has a button for each, the default first and primary, and a last one that cancels', () => {
    const { card, offered } = projectChoiceCard(choiceView());
    assert.deepEqual(card, {
      fallback: QUESTION,
      lines: [
        QUESTION,
        '`scratch` (기본) · `~/agent-scratch`',
        '`website` · `~/projects/website`',
        '`site` · `/srv/site`',
      ],
      buttons: [
        { actionId: 'project.choose.0', value: CHOICE, label: 'scratch', style: 'primary' },
        { actionId: 'project.choose.1', value: CHOICE, label: 'website' },
        { actionId: 'project.choose.2', value: CHOICE, label: 'site' },
        CANCEL,
      ],
    });
    assert.deepEqual(offered, ['scratch', 'website', 'site']);
    assertCard(card, 'project choice');
  });

  it('names the project of a button by its place among the aliases it offers, never by the alias', () => {
    for (const projects of [usable(1), usable(2), usable(7), [...broken(2), ...usable(3)]]) {
      const { card, offered } = projectChoiceCard(choiceView({ projects, defaultAlias: 'p-2' }));
      const buttons = card.buttons ?? [];
      assert.deepEqual(
        buttons.map((candidate) => candidate.actionId),
        [...offered.map((_, place) => `${ACTIONS.chooseProject}.${place}`), ACTIONS.cancelChoice],
      );
      // The label of a button is the alias at its place, and its line is the line at that place.
      for (const [place, alias] of offered.entries()) {
        assert.equal(buttons[place]?.label, alias);
        assert.ok(card.lines[place + 1]?.startsWith(`\`${alias}\``), card.lines[place + 1]);
      }
      // Every button carries the id of the waiting task and nothing else.
      for (const candidate of buttons) assert.equal(candidate.value, CHOICE);
      assert.equal(new Set(buttons.map((candidate) => candidate.actionId)).size, buttons.length);
    }
  });

  it('offers the others in the order of the configuration, behind the default', () => {
    const projects = usable(5);
    assert.deepEqual(projectChoiceCard(choiceView({ projects, defaultAlias: 'p-4' })).offered, [
      'p-4',
      'p-1',
      'p-2',
      'p-3',
      'p-5',
    ]);
    assert.deepEqual(projectChoiceCard(choiceView({ projects, defaultAlias: 'p-1' })).offered, [
      'p-1',
      'p-2',
      'p-3',
      'p-4',
      'p-5',
    ]);
  });

  it('makes no button primary when the default is none of the projects it offers', () => {
    const cases: readonly (readonly [name: string, view: ProjectChoiceView])[] = [
      ['a default that is no project', choiceView({ defaultAlias: 'nowhere' })],
      ['no default', choiceView({ defaultAlias: '' })],
      [
        'a default that cannot be used',
        choiceView({
          projects: [
            { alias: 'scratch', cwd: '', problem: 'the directory does not exist' },
            { alias: 'site', cwd: '/srv/site' },
          ],
        }),
      ],
    ];
    for (const [name, view] of cases) {
      const { card } = projectChoiceCard(view);
      assert.ok((card.buttons ?? []).length >= 2, name);
      assert.deepEqual(
        (card.buttons ?? []).filter((candidate) => candidate.style !== undefined),
        [],
        name,
      );
    }
  });

  it('lists a project that cannot be used below the ones it offers, with the reason in place of the directory, and gives it no button', () => {
    const { card, offered } = projectChoiceCard(
      choiceView({
        projects: [
          { alias: 'gone', cwd: `${HOME}/gone`, problem: '프로젝트 디렉터리가 없거나 디렉터리가 아닙니다.' },
          { alias: 'site', cwd: '/srv/site' },
          { alias: 'scratch', cwd: '', problem: 'line one\nline two' },
          { alias: 'wordless', cwd: '/srv/wordless', problem: ' \n' },
        ],
      }),
    );
    assert.deepEqual(card.lines, [
      QUESTION,
      '`site` · `/srv/site`',
      '`gone` · ⚠️ 사용할 수 없음: 프로젝트 디렉터리가 없거나 디렉터리가 아닙니다.',
      // The default is marked also where it cannot be used.
      '`scratch` (기본) · ⚠️ 사용할 수 없음: line one line two',
      '`wordless` · ⚠️ 사용할 수 없음',
    ]);
    assert.deepEqual(offered, ['site']);
    assert.deepEqual(card.buttons, [{ actionId: 'project.choose.0', value: CHOICE, label: 'site' }, CANCEL]);
    assert.ok(
      !text(card).includes('/srv/wordless') && !text(card).includes('~/gone'),
      'no directory is shown',
    );
    assertCard(card, 'project choice with unusable projects');
  });

  it('takes only an absent problem for none: a project with any other is not offered', () => {
    const absent = [{ alias: 'site', cwd: '/srv/site', problem: undefined as unknown as string }];
    assert.deepEqual(projectChoiceCard(choiceView({ projects: absent })).offered, ['site']);
    for (const problem of ['', ' ', ZERO_WIDTH_SPACE, null, 0, false, {}, ['broken']]) {
      const projects = [{ alias: 'site', cwd: '/srv/site', problem: problem as string }];
      const { card, offered } = projectChoiceCard(choiceView({ projects }));
      assert.deepEqual(offered, [], written(problem));
      assert.deepEqual(card.lines, [QUESTION, '`site` · ⚠️ 사용할 수 없음'], written(problem));
      assert.deepEqual(card.buttons, [CANCEL], written(problem));
    }
  });

  it('offers as many projects as it has buttons for, and says in one line how many more there are and how they are chosen', () => {
    const fits = projectChoiceCard(choiceView({ projects: usable(PROJECTS_OFFERED), defaultAlias: 'p-1' }));
    assert.equal(fits.offered.length, PROJECTS_OFFERED);
    assert.equal(fits.card.lines.length, 1 + PROJECTS_OFFERED, 'nothing is left to count');
    assert.equal(fits.card.buttons?.length, CARD_LIMITS.buttons);

    const { card, offered } = projectChoiceCard(choiceView({ projects: usable(31), defaultAlias: 'p-30' }));
    assert.equal(offered.length, PROJECTS_OFFERED);
    assert.deepEqual(
      offered.slice(0, 3),
      ['p-30', 'p-1', 'p-2'],
      'the default is offered though it stands late',
    );
    assert.equal(offered.at(-1), 'p-23');
    assert.equal(card.buttons?.length, CARD_LIMITS.buttons);
    assert.equal(card.buttons?.at(-1)?.actionId, ACTIONS.cancelChoice);
    assert.equal(card.lines.length, 1 + PROJECTS_OFFERED + 1);
    assert.equal(card.lines.at(-1), rest('7'));
    assert.ok(!text(card).includes('`p-24`'), 'a project that is not offered is not listed');
    assertCard(card, 'project choice with more projects than buttons');
  });

  it('counts the projects it has no line for with the ones it has no button for', () => {
    // Thirty that can be used and thirty that cannot: 24 are offered, 13 more have a line.
    const { card, offered } = projectChoiceCard(
      choiceView({ projects: [...broken(30), ...usable(30)], defaultAlias: 'p-1' }),
    );
    assert.equal(offered.length, PROJECTS_OFFERED);
    assert.equal(card.lines.length, CARD_LIMITS.lines - 1, 'a line is left for a mention');
    assert.equal(card.lines[PROJECTS_OFFERED], '`p-24` · `~/code/p-24`');
    assert.equal(
      card.lines[PROJECTS_OFFERED + 1],
      '`gone-1` · ⚠️ 사용할 수 없음: the directory does not exist',
    );
    assert.equal(card.lines.at(-2), '`gone-13` · ⚠️ 사용할 수 없음: the directory does not exist');
    assert.equal(card.lines.at(-1), rest('23'), 'six that can be used and seventeen that cannot');
    assertCard(card, 'project choice with more projects than lines');
  });

  it('says of the projects it does not list that they cannot be used when none of them can', () => {
    const { card, offered } = projectChoiceCard(
      choiceView({ projects: [...usable(2), ...broken(40)], defaultAlias: 'p-1' }),
    );
    assert.deepEqual(offered, ['p-1', 'p-2']);
    assert.equal(card.lines.length, CARD_LIMITS.lines - 1);
    assert.equal(card.lines.at(-1), restUnusable('5'));
    assertCard(card, 'project choice with many unusable projects');
  });

  it('stays inside what a card may hold whatever the configuration holds, and counts what it leaves out', () => {
    const long = '<&>'.repeat(5000);
    const configurations: readonly (readonly [name: string, projects: ProjectChoiceView['projects']])[] = [
      [
        'long aliases and paths',
        Array.from({ length: 5000 }, (_, i) => ({ alias: `${i}${long}`, cwd: `/${long}` })),
      ],
      [
        'long reasons',
        Array.from({ length: 5000 }, (_, i) => ({ alias: `${i}${long}`, cwd: '', problem: long })),
      ],
      [
        'both',
        Array.from({ length: 5000 }, (_, i) =>
          i % 2 === 0
            ? { alias: `${i}${long}`, cwd: `/${long}` }
            : { alias: `${i}${long}`, cwd: '', problem: long },
        ),
      ],
    ];
    for (const [name, projects] of configurations) {
      const { card, offered } = projectChoiceCard(choiceView({ projects, defaultAlias: `0${long}` }));
      assertCard(card, name);
      assert.ok(card.lines.length <= CARD_LIMITS.lines - 1, `${name}: ${card.lines.length} lines`);
      assert.ok((card.buttons ?? []).length <= CARD_LIMITS.buttons, name);
      assert.ok(offered.length <= PROJECTS_OFFERED, name);
      // A line is written whole or not at all: none is as long as a line may be, so none was cut to fit.
      for (const line of card.lines)
        assert.ok(line.length < CARD_LIMITS.lineLength / 2, `${name}: ${line.length}`);
      // Every project is listed or counted: the last line names how many the card leaves out.
      const listed = card.lines.length - 2;
      const counted = /^나머지 ([\d,]+)개는 /.exec(card.lines.at(-1) ?? '')?.[1];
      assert.equal(counted, grouped(projects.length - listed), name);
      // Every project that is offered has its line and its button.
      assert.equal((card.buttons ?? []).length, offered.length + 1, name);
    }
  });

  it('shows aliases, directories and reasons as inert text on one line each', () => {
    const { card, offered } = projectChoiceCard(
      choiceView({
        defaultAlias: 'a`b',
        home: undefined,
        projects: [
          { alias: 'a`b', cwd: `/srv/a\`b\n<@U0000000002>${RIGHT_TO_LEFT_OVERRIDE}` },
          { alias: '<!channel>', cwd: '<https://evil.example|click>' },
          { alias: 'odd', cwd: '', problem: `${HOSTILE}\n*bold* \`code\`` },
        ],
      }),
    );
    assert.deepEqual(card.lines.slice(1, 3), [
      '`aˋb` (기본) · `/srv/aˋb &lt;@U0000000002&gt;`',
      '`&lt;!channel&gt;` · `&lt;https://evil.example|click&gt;`',
    ]);
    assert.ok(
      card.lines[3]?.startsWith(
        '`odd` · ⚠️ 사용할 수 없음: x &lt;!channel&gt; &lt;!here&gt; &lt;@U0000000001&gt;',
      ),
    );
    // The aliases are offered as the configuration spells them: the bridge opens a project by that spelling.
    assert.deepEqual(offered, ['a`b', '<!channel>']);
    assertCard(card, 'project choice with hostile names');
  });

  it('labels a project button with the alias on one visible line, cut where it gets long', () => {
    const labelOf = (alias: string): string | undefined =>
      projectChoiceCard(choiceView({ projects: [{ alias, cwd: '/srv/x' }] })).card.buttons?.[0]?.label;
    assert.equal(labelOf('my_app-2'), 'my_app-2', 'an alias is shown as it is spelled');
    assert.equal(labelOf(`web${ZERO_WIDTH_SPACE}site\nnow`), 'website now');
    assert.equal(labelOf('a'.repeat(60)), 'a'.repeat(60));
    assert.equal(labelOf('a'.repeat(61)), `${'a'.repeat(59)}…`);
    assert.equal(labelOf(ZERO_WIDTH_SPACE), '(비어 있음)', 'an alias that shows nothing still has a label');
  });

  it('offers no project without an alias a button could name, and counts it', () => {
    const projects = [
      { alias: '', cwd: '/srv/nameless' },
      { alias: 7 as unknown as string, cwd: '/srv/seven' },
      { alias: 'site', cwd: '/srv/site' },
    ];
    const { card, offered } = projectChoiceCard(choiceView({ projects }));
    assert.deepEqual(offered, ['site']);
    assert.deepEqual(card.lines, [QUESTION, '`site` · `/srv/site`', restUnusable('2')]);
  });

  it('shows whole paths when the home directory is not known', () => {
    const { card } = projectChoiceCard(choiceView({ home: undefined }));
    assert.equal(card.lines[1], `\`scratch\` (기본) · \`${HOME}/agent-scratch\``);
  });

  it('has the cancel button alone when no project can be used, and offers nothing', () => {
    const { card, offered } = projectChoiceCard(choiceView({ projects: broken(2) }));
    assert.deepEqual(offered, []);
    assert.deepEqual(card.buttons, [CANCEL]);
    assert.equal(card.lines.length, 3);
    const none = projectChoiceCard(choiceView({ projects: [] }));
    assert.deepEqual(none.card.lines, [QUESTION]);
    assert.deepEqual(none.offered, []);
  });

  it('has no button and offers nothing without an id a button can carry, and lists the same', () => {
    const complete = projectChoiceCard(choiceView()).card;
    const { buttons: _buttons, ...rest } = complete;
    for (const choiceId of ['', 'x'.repeat(CARD_LIMITS.buttonValueLength + 1), undefined, 7, null]) {
      const { card, offered } = projectChoiceCard(choiceView({ choiceId: choiceId as string }));
      assert.deepEqual(card, rest, written(choiceId));
      assert.deepEqual(offered, [], written(choiceId));
    }
  });

  it('never shows anything of the task: it is built from the configuration and the id alone', () => {
    const view = choiceView();
    assert.deepEqual(Object.keys(view).sort(), ['choiceId', 'defaultAlias', 'home', 'projects']);
    assert.deepEqual(
      projectChoiceCard(view),
      projectChoiceCard(structuredClone(view)),
      'the same card from the same input',
    );
  });

  it('neither changes what it is handed nor hands out what two cards share', () => {
    const freeze = <Value>(value: Value): Value => {
      if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const part of Object.values(value)) freeze(part);
      }
      return value;
    };
    const view = freeze(choiceView());
    const first = projectChoiceCard(view);
    first.offered.push('changed');
    first.card.lines.push('changed');
    first.card.buttons?.pop();
    const second = projectChoiceCard(view);
    assert.deepEqual(second.offered, ['scratch', 'website', 'site']);
    assert.equal(second.card.lines.includes('changed'), false);
    assert.equal(second.card.buttons?.length, 4);
  });
});

describe('projectChoiceEnded', () => {
  const lines: readonly (readonly [outcome: ChoiceOutcome, line: string])[] = [
    ['chosen', '`website` 프로젝트에서 시작합니다.'],
    ['cancelled', '취소했습니다. 작업을 시작하지 않았습니다.'],
    ['retracted', '메시지가 수정되거나 삭제되어 작업을 시작하지 않았습니다.'],
    ['expired', '프로젝트를 고르지 않아 작업을 시작하지 않았습니다. 메시지를 다시 보내 주세요.'],
    ['unavailable', '에이전트를 실행할 수 없어 작업을 시작하지 않았습니다.'],
    [
      'unshowable',
      '프로젝트 선택 카드를 게시하지 못해 작업을 시작하지 않았습니다. 메시지 앞에 `[별칭]`을 붙여 다시 보내 주세요. 별칭은 `!projects`로 봅니다.',
    ],
    ['over', '이 선택은 이미 끝났습니다.'],
  ];

  for (const [outcome, line] of lines) {
    it(`${outcome}: is one line, which is the fallback, without a button`, () => {
      const card = projectChoiceEnded(outcome, 'website');
      assert.deepEqual(card, { fallback: line, lines: [line] });
      assertCard(card, outcome);
      // The one mark a line may hold is the one a command is typed with.
      assert.doesNotMatch(line, /!(?!projects`)/, 'no exclamation mark of its own');
    });
  }

  it('has a line of its own for every way a choice ends', () => {
    // A way to end that is added to the type without a line here does not compile.
    const every: Record<ChoiceOutcome, true> = {
      chosen: true,
      cancelled: true,
      retracted: true,
      expired: true,
      unavailable: true,
      unshowable: true,
      over: true,
    };
    assert.deepEqual(lines.map(([outcome]) => outcome).sort(), Object.keys(every).sort());
    assert.equal(new Set(lines.map(([, line]) => line)).size, lines.length);
    // Only the line of a choice that was made says that the task starts.
    for (const [outcome, line] of lines)
      assert.equal(line.includes('시작합니다'), outcome === 'chosen', outcome);
    // Every other way it ends says that the task was not started, but the line that claims nothing.
    for (const [outcome, line] of lines) {
      const notStarted = outcome !== 'chosen' && outcome !== 'over';
      assert.equal(line.includes('작업을 시작하지 않았습니다'), notStarted, outcome);
    }
  });

  it('names the project only where one was chosen', () => {
    for (const [outcome] of lines) {
      const named = text(projectChoiceEnded(outcome, 'website')).includes('website');
      assert.equal(named, outcome === 'chosen', outcome);
    }
  });

  it('shows the alias of the chosen project as inert code on one line', () => {
    const card = projectChoiceEnded('chosen', 'a`b\n<!channel>');
    assert.equal(card.lines[0], '`aˋb &lt;!channel&gt;` 프로젝트에서 시작합니다.');
    assertCard(card, 'chosen with a hostile alias');
    assert.equal(projectChoiceEnded('chosen').lines[0], '(비어 있음) 프로젝트에서 시작합니다.');
    assert.equal(
      projectChoiceEnded('chosen', 7 as unknown as string).lines[0],
      '(비어 있음) 프로젝트에서 시작합니다.',
    );
  });

  it('reads an outcome it does not know as over, never as chosen', () => {
    const over = projectChoiceEnded('over');
    for (const word of [
      '',
      'surprise',
      'CHOSEN',
      'constructor',
      '__proto__',
      'toString',
      undefined,
      null,
      7,
      {},
    ]) {
      assert.deepEqual(projectChoiceEnded(word as ChoiceOutcome, 'website'), over, written(word));
    }
  });

  it('has room for the mention of the owner that the line of a time that ran out carries', () => {
    const card = withMention(projectChoiceEnded('expired'), LONGEST_OWNER);
    assert.equal(cardProblem(card), undefined);
    assert.deepEqual(card.lines, [
      `<@${LONGEST_OWNER}>`,
      '프로젝트를 고르지 않아 작업을 시작하지 않았습니다. 메시지를 다시 보내 주세요.',
    ]);
  });
});

describe('a button', () => {
  const longest = 'x'.repeat(CARD_LIMITS.buttonValueLength);

  /** Every card with a button, built with `id` as the session id and the approval id. */
  function cardsWithButtons(id: string): Record<string, Card> {
    return {
      control: controlCard(session({ sessionId: id })),
      activity: activityCard(activity({ sessionId: id })),
      approval: approvalCard(request(), context({ approvalId: id })).card,
      error: errorCard('unknown', 'boom', id),
      stopped: stoppedCard('owner', id),
      'stopped by a shutdown': stoppedCard('shutdown', id, 2),
      died: diedCard('boom', id, { lost: false, undelivered: 0 }),
      'died and lost': diedCard('boom', id, { lost: true, undelivered: 0 }),
      'open failed': openFailedCard('boom', id, 0),
      restart: restartCard(id, { cut: true, undelivered: 0 }),
      'cannot continue': notices.cannotContinue(id),
      'daily cap with messages kept': notices.dailyCapReached(2, 1, { sessionId: id, undelivered: 1 }),
      'project choice': projectChoiceCard(choiceView({ choiceId: id })).card,
    };
  }

  it('carries an id as long as a button value may be', () => {
    for (const [name, card] of Object.entries(cardsWithButtons(longest))) {
      assert.ok((card.buttons ?? []).length > 0, `${name} has no buttons`);
      for (const candidate of card.buttons ?? []) assert.equal(candidate.value, longest, name);
      assert.equal(cardProblem(card), undefined, name);
    }
  });

  it('is left out when its id is longer: a cut id would name something else', () => {
    for (const [name, card] of Object.entries(cardsWithButtons(`${longest}x`))) {
      assert.equal(card.buttons, undefined, name);
      assert.equal(cardProblem(card), undefined, name);
      assert.ok(!JSON.stringify(card).includes('xxxxxxxxxx'), `${name} shows a part of the id`);
    }
  });

  it('is left out when there is no id to carry', () => {
    for (const [name, card] of Object.entries(cardsWithButtons(''))) {
      assert.equal(card.buttons, undefined, name);
      assert.equal(cardProblem(card), undefined, name);
    }
  });

  it('takes nothing else of the card with it', () => {
    const complete = cardsWithButtons(SESSION);
    for (const [name, card] of Object.entries(cardsWithButtons(''))) {
      const { buttons: _buttons, ...rest } = complete[name] ?? card;
      assert.deepEqual(card, rest, name);
    }
    const { card } = approvalCard(request(), context({ approvalId: '' }));
    assert.ok(
      card.lines.includes('답글을 달면 그 내용을 사유로 이 요청을 거부합니다.'),
      'a reply still denies',
    );
  });
});

// ----------------------------------------------------------------------------- notices

describe('notices', () => {
  it('foreign thread: says this machine has no task here', () => {
    const card = notices.foreignThread('mbp');
    assert.equal(card.lines.length, 1);
    assert.match(card.fallback, /이 스레드에는 `mbp` 머신의 작업이 없습니다/);
    assert.equal(card.buttons, undefined);
    assertCard(card, 'foreign thread');
  });

  it('no session: says this machine has no task in the thread and where a new one starts', () => {
    const card = notices.noSession();
    assert.equal(card.lines.length, 1);
    assert.match(card.fallback, /이 스레드에는 이 머신의 작업이 없습니다/);
    assert.match(card.fallback, /새 작업은 스레드 밖의 새 메시지로 시작해 주세요/);
    assert.equal(card.buttons, undefined, 'there is no session a button could act on');
    assertCard(card, 'no session');
  });

  it('no session: takes no session id', () => {
    assert.equal(notices.noSession.length, 0);
    const withArgument = notices.noSession as unknown as (sessionId: string) => Card;
    assert.deepEqual(withArgument(SESSION), notices.noSession());
    assert.ok(!JSON.stringify(withArgument(SESSION)).includes(SESSION));
  });

  it('needs binding: explains how to bind and lists the projects', () => {
    const card = notices.needsBinding(['scratch', 'bookmarks']);
    assert.match(card.fallback, /아직 이 머신의 프로젝트에 연결되어 있지 않습니다/);
    assert.match(text(card), /`!bind &lt;별칭&gt;`/);
    assert.match(text(card), /등록된 프로젝트: `scratch`, `bookmarks`/);
    assertCard(card, 'needs binding');
    assert.match(text(notices.needsBinding([])), /등록된 프로젝트가 없습니다/);
  });

  it('attachments unsupported: says files are not read yet', () => {
    const card = notices.attachmentsUnsupported();
    assert.match(card.fallback, /첨부 파일은 아직 지원하지 않습니다/);
    assertCard(card, 'attachments');
  });

  it('unknown project: names what was typed and lists the known aliases', () => {
    const card = notices.unknownProject('bookmark', ['scratch', 'bookmarks']);
    assert.match(card.fallback, /^`bookmark` 프로젝트를 찾을 수 없어 작업을 시작하지 않았습니다/);
    assert.equal(card.lines[1], '등록된 프로젝트: `scratch`, `bookmarks`');
    assertCard(card, 'unknown project');
  });

  it('unknown project: counts the aliases it does not list', () => {
    const aliases = Array.from({ length: 45 }, (_, index) => `project-${index + 1}`);
    const card = notices.unknownProject('x', aliases);
    assert.match(card.lines[1] ?? '', /`project-20` 외 25개$/);
    assert.doesNotMatch(card.lines[1] ?? '', /project-21`/);
    assertCard(card, 'many projects');
  });

  it('unknown project: counts nothing when every alias is listed', () => {
    const aliases = Array.from({ length: 20 }, (_, index) => `project-${index + 1}`);
    const line = notices.unknownProject('x', aliases).lines[1] ?? '';
    assert.match(line, /`project-20`$/);
    assert.doesNotMatch(line, /외/);
  });

  it('unknown command: shows the word and a short help', () => {
    const card = notices.unknownCommand('deploy');
    assert.equal(card.fallback, '모르는 명령입니다: `!deploy`');
    assert.match(
      card.lines[1] ?? '',
      /^쓸 수 있는 명령: `!help` `!status` `!stop \[all\]` `!mode ask\|auto`/,
    );
    assert.match(card.lines[2] ?? '', /`!help`/);
    assert.equal(card.buttons, undefined);
    assertCard(card, 'unknown command');
    assert.equal(notices.unknownCommand('').fallback, '모르는 명령입니다: `!`');
    // Sixty characters of what was typed are shown, the exclamation mark among them.
    const word = 'w'.repeat(59);
    assert.equal(notices.unknownCommand(word).fallback, `모르는 명령입니다: \`!${word}\``);
    assert.equal(notices.unknownCommand(`${word}x`).fallback, `모르는 명령입니다: \`!${'w'.repeat(58)}…\``);
  });

  it('unknown command: lists only the commands the caller says are available', () => {
    const card = notices.unknownCommand('x', ['help', 'stop']);
    assert.equal(card.lines[1], '쓸 수 있는 명령: `!help` `!stop [all]`');
  });

  it('queued: shows the position', () => {
    const card = notices.queued(3);
    assert.match(card.fallback, /^대기열 3번째입니다/);
    assertCard(card, 'queued');
  });

  it('restarted: says the turn was interrupted and that a reply continues it', () => {
    const card = notices.restarted();
    assert.match(card.fallback, /다시 시작되어 진행 중이던 턴이 중단되었습니다/);
    assert.match(text(card), /이 스레드에 답글을 달면 이어서 진행합니다/);
    assertCard(card, 'restarted');
  });

  it('offline gap: says for how long the machine was offline', () => {
    const cases: readonly (readonly [minutes: number, shown: string])[] = [
      [1, '1분간 오프라인'],
      [12, '12분간 오프라인'],
      [59.4, '59분간 오프라인'],
      [60, '1시간 0분간 오프라인'],
      [125, '2시간 5분간 오프라인'],
      [-4, '0분간 오프라인'],
    ];
    for (const [minutes, shown] of cases) {
      const card = notices.offlineGap(minutes);
      assert.ok(card.fallback.startsWith(shown), `${minutes}: ${card.fallback}`);
      assertCard(card, 'offline gap');
    }
  });

  it('makes typed and configured names inert', () => {
    const cards = [
      notices.foreignThread(HOSTILE),
      notices.needsBinding([HOSTILE, HOSTILE]),
      notices.unknownProject(HOSTILE, [HOSTILE]),
      notices.unknownCommand(HOSTILE),
      notices.noSession(),
    ];
    for (const [index, card] of cards.entries()) assertCard(card, `hostile notice ${index + 1}`);
    assert.match(text(notices.unknownCommand(HOSTILE)), /&lt;!channel&gt;/);
    assert.match(text(notices.unknownProject('a`b', [])), /`aˋb`/);
  });

  it('cuts a line that would be too long for the chat service, visibly and not inside an entity', () => {
    const card = notices.unknownProject(
      'x',
      Array.from({ length: 30 }, () => '&'.repeat(100)),
    );
    const line = card.lines[1] ?? '';
    // Cut at the longest line a card may hold, less what is left of an entity the cut went through.
    assert.ok(line.length <= CARD_LIMITS.lineLength, String(line.length));
    assert.ok(line.length > CARD_LIMITS.lineLength - '&amp;'.length, String(line.length));
    assert.match(line, /&amp;…$/);
    assertCard(card, 'long alias line');
  });

  it('cuts a line exactly at the longest line a card may hold', () => {
    // Eleven aliases that are four times as long once escaped make the line too long. The cut then
    // falls among the nine plain ones, where no entity is in its way.
    const aliases = [
      ...Array.from({ length: 11 }, () => '<'.repeat(60)),
      ...Array.from({ length: 9 }, () => 'a'.repeat(60)),
    ];
    const card = notices.unknownProject('x', aliases);
    const line = card.lines[1] ?? '';
    assert.equal(line.length, CARD_LIMITS.lineLength);
    assert.match(line, /a…$/);
    assert.equal(cardProblem(card), undefined);
  });

  it('approval reminder: says how long the request has waited, names it and points at the card', () => {
    const card = notices.approvalReminder('npm test', 10 * 60_000);
    assert.deepEqual(card.lines, [
      '승인 요청이 10분째 답을 기다리고 있습니다.',
      '요청: npm test',
      '위의 승인 카드에서 승인하거나 거부해 주세요.',
    ]);
    assert.equal(card.buttons, undefined, 'the buttons stay on the approval card');
    assertCard(card, 'approval reminder');
  });

  it('approval reminder: shows seconds below a minute and rounds to minutes above', () => {
    const cases: readonly (readonly [waitedMs: number, shown: string])[] = [
      [1000, '승인 요청이 1초째 답을'],
      [59_999, '승인 요청이 59초째 답을'],
      [60_000, '승인 요청이 1분째 답을'],
      [89_000, '승인 요청이 1분째 답을'],
      [90_000, '승인 요청이 2분째 답을'],
      // A timer set for ten minutes fires a little early or late; either way it is ten minutes.
      [599_990, '승인 요청이 10분째 답을'],
      [600_020, '승인 요청이 10분째 답을'],
      [3_600_000, '승인 요청이 1시간 0분째 답을'],
      [7_500_000, '승인 요청이 2시간 5분째 답을'],
    ];
    for (const [waitedMs, shown] of cases) {
      const card = notices.approvalReminder('npm test', waitedMs);
      assert.ok(card.fallback.startsWith(shown), `${waitedMs}: ${card.fallback}`);
    }
  });

  it('approval reminder: leaves out a time that is not positive and a summary that is blank', () => {
    for (const waitedMs of [0, 999, -5000, Number.NaN, Number.POSITIVE_INFINITY]) {
      const card = notices.approvalReminder('npm test', waitedMs);
      assert.equal(card.fallback, '승인 요청이 답을 기다리고 있습니다.', String(waitedMs));
    }
    const bare = notices.approvalReminder(` \n${ZERO_WIDTH_SPACE}`, 60_000);
    assert.deepEqual(bare.lines, [
      '승인 요청이 1분째 답을 기다리고 있습니다.',
      '위의 승인 카드에서 승인하거나 거부해 주세요.',
    ]);
  });

  it('approval reminder: makes the summary inert and bounded', () => {
    const card = notices.approvalReminder(`${HOSTILE}${'가'.repeat(1000)}`, 60_000);
    assertCard(card, 'hostile reminder');
    assert.match(card.lines[1] ?? '', /^요청: x &lt;!channel&gt; &lt;!here&gt; &lt;@U0000000001&gt;/);
    assert.ok((card.lines[1] ?? '').endsWith('…'));
    assert.ok((card.lines[1] ?? '').length < 300);
  });

  it('approval reminder: shows a summary of 200 characters whole and cuts a longer one visibly', () => {
    const whole = '가'.repeat(200);
    assert.equal(notices.approvalReminder(whole, 60_000).lines[1], `요청: ${whole}`);
    assert.equal(notices.approvalReminder(`${whole}나`, 60_000).lines[1], `요청: ${'가'.repeat(199)}…`);
  });

  it('mode changed: names the new mode and what it does', () => {
    assert.deepEqual(notices.modeChanged('auto').lines, [
      '자동 모드로 전환했습니다.',
      '작업 디렉터리 안의 수정과 샌드박스 안 명령은 묻지 않고 진행하고, 경계를 넘는 요청과 실행 관련 파일 수정은 승인을 요청합니다.',
    ]);
    assert.deepEqual(notices.modeChanged('ask', 'now').lines, [
      '승인 모드로 전환했습니다.',
      '수정과 명령 실행 전에 승인을 요청합니다.',
    ]);
    assertCard(notices.modeChanged('auto'), 'mode changed');
  });

  it('mode changed: says so when the mode only applies from the next turn', () => {
    const later = notices.modeChanged('auto', 'next_turn');
    assert.equal(later.fallback, '자동 모드로 전환했습니다. 다음 턴부터 적용됩니다.');
    assert.equal(later.lines[0], later.fallback);
    for (const applies of [undefined, 'now'] as const) {
      assert.doesNotMatch(text(notices.modeChanged('auto', applies)), /다음 턴/, String(applies));
    }
    assertCard(later, 'mode changed later');
  });

  it('mode is: names the mode the session is in, what it does and how to switch', () => {
    assert.deepEqual(notices.modeIs('ask').lines, [
      '현재 승인 모드입니다.',
      '수정과 명령 실행 전에 승인을 요청합니다.',
      '`!mode ask` 또는 `!mode auto`로 바꿀 수 있습니다.',
    ]);
    assert.equal(notices.modeIs('auto').fallback, '현재 자동 모드입니다.');
    assert.equal(notices.modeIs('auto').buttons, undefined);
    assertCard(notices.modeIs('auto'), 'mode is');
  });

  it('mode changed and mode is: print no broken text for a mode they do not know', () => {
    for (const mode of ['AUTO', 'constructor', 'toString', '__proto__', '']) {
      const cards = [notices.modeChanged(mode as Mode, 'next_turn'), notices.modeIs(mode as Mode)];
      for (const card of cards) {
        assert.match(card.fallback, /알 수 없는 모드/, mode);
        assert.doesNotMatch(text(card), /undefined|function|\[object/, mode);
        assertCard(card, `mode ${mode}`);
      }
      assert.equal(notices.modeChanged(mode as Mode).lines.length, 1, `${mode}: no hint to show`);
    }
  });

  it('auto unavailable: says the sandbox does not work and that the session stays in ask mode', () => {
    const card = notices.autoUnavailable();
    assert.deepEqual(card.lines, [
      '이 머신에서는 샌드박스가 동작하지 않아 자동 모드를 쓸 수 없습니다.',
      '승인 모드로 진행합니다.',
    ]);
    assert.equal(card.buttons, undefined);
    assertCard(card, 'auto unavailable');
  });

  it('nothing running: says no task runs in the thread', () => {
    const card = notices.nothingRunning();
    assert.deepEqual(card.lines, ['이 스레드에는 실행 중인 작업이 없습니다.']);
    assert.equal(card.buttons, undefined);
    assertCard(card, 'nothing running');
  });

  it('stopped all: says how many tasks are being stopped, or that none was running', () => {
    const cases: readonly (readonly [stopped: number, shown: string])[] = [
      [0, '이 머신에는 실행 중인 작업이 없습니다.'],
      [1, '실행 중인 작업 1개를 중지합니다.'],
      [3, '실행 중인 작업 3개를 중지합니다.'],
      [1234, '실행 중인 작업 1,234개를 중지합니다.'],
      [-2, '이 머신에는 실행 중인 작업이 없습니다.'],
      [Number.NaN, '이 머신에는 실행 중인 작업이 없습니다.'],
    ];
    for (const [stopped, shown] of cases) {
      const card = notices.stoppedAll(stopped);
      assert.deepEqual(card.lines, [shown], String(stopped));
      assertCard(card, `stopped all ${stopped}`);
    }
  });

  it('needs thread: names the command and says where it works', () => {
    const card = notices.needsThread('!stop');
    assert.deepEqual(card.lines, [
      '`!stop` 명령은 작업 스레드 안에서만 쓸 수 있습니다.',
      '대상 작업의 스레드에 답글로 보내 주세요.',
    ]);
    assert.equal(notices.needsThread('!mode ask|auto').fallback.startsWith('`!mode ask|auto` 명령은'), true);
    assertCard(card, 'needs thread');
  });

  it('command unavailable: names the command and points at the help', () => {
    const card = notices.commandUnavailable('diff');
    assert.deepEqual(card.lines, [
      '`!diff` 명령은 이 버전에서 아직 쓸 수 없습니다.',
      '쓸 수 있는 명령은 `!help`로 볼 수 있습니다.',
    ]);
    assert.equal(card.buttons, undefined);
    assertCard(card, 'command unavailable');
  });

  it('command unavailable: writes one exclamation mark, however the name is handed over', () => {
    for (const name of ['bind', '!bind', '！bind']) {
      assert.equal(
        notices.commandUnavailable(name).fallback,
        '`!bind` 명령은 이 버전에서 아직 쓸 수 없습니다.',
        name,
      );
    }
  });

  it('fresh start: says the next message starts a new conversation without the earlier context', () => {
    const card = notices.freshStart();
    assert.deepEqual(card.lines, [
      '이 스레드의 다음 메시지부터 새 대화로 시작합니다.',
      '이전 대화의 맥락은 이어지지 않습니다.',
    ]);
    assert.equal(card.buttons, undefined);
    assertCard(card, 'fresh start');
  });

  it('busy: says a task is running and how to stop it first', () => {
    const card = notices.busy();
    assert.deepEqual(card.lines, [
      '이 스레드의 작업이 아직 진행 중입니다. 먼저 작업을 중지해 주세요.',
      '중지 버튼이나 `!stop`으로 중지할 수 있습니다.',
    ]);
    assert.equal(card.buttons, undefined, 'the stop button is on the activity message');
    assertCard(card, 'busy');
  });

  it('cannot continue: says so and offers to start afresh, carrying the session id', () => {
    const card = notices.cannotContinue(SESSION);
    assert.deepEqual(card.lines, [
      '이 대화는 더 이어갈 수 없습니다.',
      '새로 시작 버튼이나 `!new`로 새 대화를 시작한 뒤 메시지를 다시 보내 주세요.',
    ]);
    assert.deepEqual(card.buttons, [{ actionId: ACTIONS.startFresh, value: SESSION, label: '새로 시작' }]);
    assertCard(card, 'cannot continue');
  });

  it('cannot continue: says that starting afresh begins the new conversation with the messages that wait', () => {
    const card = notices.cannotContinue(SESSION, 3);
    assert.deepEqual(card.lines, [
      '이 대화는 더 이어갈 수 없습니다.',
      '새로 시작 버튼이나 `!new`를 쓰면 받아 둔 메시지 3개로 새 대화를 시작합니다.',
    ]);
    assert.doesNotMatch(text(card), /다시 보내/, 'the messages are kept, so nothing has to be sent again');
    assert.deepEqual(card.buttons, [{ actionId: ACTIONS.startFresh, value: SESSION, label: '새로 시작' }]);
    assertCard(card, 'cannot continue with messages waiting');
  });

  for (const [undelivered, sentence] of HELD_COUNTS) {
    it(`cannot continue: with ${written(undelivered)} waiting messages ${sentence === undefined ? 'asks to send again' : 'says they start the new conversation'}`, () => {
      const card = notices.cannotContinue(SESSION, undelivered as number);
      const kept = /받아 둔 메시지 [\d,]+개로 새 대화를 시작합니다\.$/;
      if (sentence === undefined) {
        assert.deepEqual(card, notices.cannotContinue(SESSION));
      } else {
        assert.match(card.lines[1] ?? '', kept);
        assert.ok(sentence.startsWith((card.lines[1] ?? '').match(/받아 둔 메시지 [\d,]+개/)?.[0] ?? '-'));
      }
      assert.equal(card.lines.length, 2);
    });
  }

  it('undelivered: says how many messages did not reach the agent and asks to send them again', () => {
    const cases: readonly (readonly [messages: number, shown: string])[] = [
      [1, '메시지 1개가 에이전트에 전달되지 않았습니다. 다시 보내 주세요.'],
      [4, '메시지 4개가 에이전트에 전달되지 않았습니다. 다시 보내 주세요.'],
      [0, '메시지가 에이전트에 전달되지 않았습니다. 다시 보내 주세요.'],
      [Number.NaN, '메시지가 에이전트에 전달되지 않았습니다. 다시 보내 주세요.'],
    ];
    for (const [messages, shown] of cases) {
      const card = notices.undelivered(messages);
      assert.deepEqual(card.lines, [shown], String(messages));
      assertCard(card, `undelivered ${messages}`);
    }
  });

  it('daily cap reached: says nothing was started, shows the numbers and when the cap is lifted', () => {
    const card = notices.dailyCapReached(20_000_123, 20_000_000);
    assert.deepEqual(card.lines, [
      '이 머신의 오늘 토큰 한도를 모두 써서 작업을 시작하지 않았습니다.',
      '오늘 사용량 20,000,123 토큰 · 한도 20,000,000 토큰',
      '한도는 UTC 자정에 다시 채워집니다. 그 뒤에 다시 시도해 주세요.',
    ]);
    assert.equal(card.buttons, undefined, 'no button can lift the cap');
    assertCard(card, 'daily cap');
    assert.equal(
      notices.dailyCapReached(Number.NaN, -1).lines[1],
      '오늘 사용량 0 토큰 · 한도 0 토큰',
      'broken numbers are written as zero',
    );
  });

  it('daily cap reached with messages kept: says how many wait and offers to continue, not to send again', () => {
    const card = notices.dailyCapReached(20_000_123, 20_000_000, { sessionId: 's-1', undelivered: 2 });
    assert.deepEqual(card.lines, [
      '이 머신의 오늘 토큰 한도를 모두 써서 작업을 시작하지 않았습니다.',
      '오늘 사용량 20,000,123 토큰 · 한도 20,000,000 토큰',
      '받아 둔 메시지 2개를 아직 처리하지 못했습니다. 이어서 진행하면 그 메시지부터 에이전트에 전달합니다.',
      '한도는 UTC 자정에 다시 채워집니다. 그 뒤에 계속 버튼을 누르거나 이 스레드에 답글을 달아 주세요.',
    ]);
    assert.deepEqual(card.buttons, [
      { actionId: ACTIONS.resume, value: 's-1', label: '계속', style: 'primary' },
    ]);
    assert.ok(!card.lines.join('\n').includes('다시 보내'), 'nobody is told to send a kept message again');
    assertCard(card, 'daily cap with messages kept');
  });

  it('daily cap reached: counts as nothing kept whatever is no count of at least one', () => {
    const plain = notices.dailyCapReached(1, 2);
    for (const undelivered of [0, -1, 0.4, Number.NaN, Number.POSITIVE_INFINITY, undefined, null, '2', [2]]) {
      const kept = { sessionId: 's-1', undelivered: undelivered as number };
      assert.deepEqual(notices.dailyCapReached(1, 2, kept), plain, String(undelivered));
    }
    for (const kept of [undefined, null, 7, 'kept', []]) {
      assert.deepEqual(notices.dailyCapReached(1, 2, kept as undefined), plain, String(kept));
    }
  });

  for (const [undelivered, sentence] of HELD_COUNTS) {
    it(`daily cap reached: with ${written(undelivered)} messages kept ${sentence === undefined ? 'asks to try again later' : 'says how many wait and offers to continue'}`, () => {
      const card = notices.dailyCapReached(1, 2, { sessionId: SESSION, undelivered: undelivered as number });
      if (sentence === undefined) {
        assert.deepEqual(card, notices.dailyCapReached(1, 2));
        assert.match(card.lines.at(-1) ?? '', /그 뒤에 다시 시도해 주세요\.$/);
        assert.equal(card.buttons, undefined);
        return;
      }
      assert.deepEqual(card.lines, [
        '이 머신의 오늘 토큰 한도를 모두 써서 작업을 시작하지 않았습니다.',
        '오늘 사용량 1 토큰 · 한도 2 토큰',
        `${sentence} ${GO_FIRST}`,
        '한도는 UTC 자정에 다시 채워집니다. 그 뒤에 계속 버튼을 누르거나 이 스레드에 답글을 달아 주세요.',
      ]);
      assert.equal(card.fallback, card.lines[0]);
      assert.deepEqual(card.buttons, [
        { actionId: ACTIONS.resume, value: SESSION, label: '계속', style: 'primary' },
      ]);
      assertCard(card, `daily cap with ${written(undelivered)} kept`);
    });
  }

  it('daily cap reached with messages kept: has no button for a session id that none can carry, and still says how to go on', () => {
    const kept = notices.dailyCapReached(1, 2, { sessionId: SESSION, undelivered: 3 });
    const ids = ['', 'x'.repeat(CARD_LIMITS.buttonValueLength + 1), undefined, null, 7, {}, [SESSION]];
    for (const sessionId of ids) {
      const card = notices.dailyCapReached(1, 2, { sessionId: sessionId as string, undelivered: 3 });
      assert.equal(card.buttons, undefined, written(sessionId));
      assert.deepEqual(card.lines, kept.lines, written(sessionId));
      assert.match(card.lines.at(-1) ?? '', /이 스레드에 답글을 달아 주세요\.$/);
      assertCard(card, `daily cap for the session ${written(sessionId)}`);
    }
    const longest = 'x'.repeat(CARD_LIMITS.buttonValueLength);
    const carried = notices.dailyCapReached(1, 2, { sessionId: longest, undelivered: 3 });
    assert.equal(button(carried, ACTIONS.resume).value, longest);
  });

  it('daily cap reached with messages kept: shows nothing of the session id but on the button', () => {
    const card = notices.dailyCapReached(1, 2, { sessionId: HOSTILE, undelivered: 3 });
    assert.equal(button(card, ACTIONS.resume).value, HOSTILE);
    assert.ok(!JSON.stringify([card.fallback, card.lines]).includes('channel'), 'the id is in no line');
    assertCard(card, 'daily cap for a hostile session id');
  });

  it('project unavailable: names the project and gives the reason the check found', () => {
    const card = notices.projectUnavailable('bookmarks', 'the directory does not exist');
    assert.deepEqual(card.lines, [
      '`bookmarks` 프로젝트의 디렉터리를 쓸 수 없어 작업을 시작하지 않았습니다.',
      '사유: the directory does not exist',
    ]);
    assert.equal(card.buttons, undefined);
    assertCard(card, 'project unavailable');
    assert.equal(notices.projectUnavailable('bookmarks', ' \n').lines.length, 1, 'no reason, no line');
  });

  it('project unavailable: shows a reason with a path and markup as one inert line', () => {
    const reason = `the directory <${HOME}/x|here> is inside a protected path\nfix config.json & restart`;
    const card = notices.projectUnavailable('a`b', reason);
    assert.equal(
      card.lines[1],
      `사유: the directory &lt;${HOME}/x|here&gt; is inside a protected path fix config.json &amp; restart`,
    );
    assert.match(card.fallback, /^`aˋb` 프로젝트의/);
    assertCard(card, 'project unavailable with markup');
    const long = notices.projectUnavailable('x', '가'.repeat(5000)).lines[1] ?? '';
    assert.ok(long.length <= 304 && long.endsWith('…'), String(long.length));
  });

  it('project not chosen: says that the task has not started and where its project is chosen', () => {
    const card = notices.projectNotChosen();
    assert.deepEqual(card, {
      fallback: '아직 작업을 시작하지 않았습니다.',
      lines: ['아직 작업을 시작하지 않았습니다.', '위 카드에서 프로젝트를 골라 주세요.'],
    });
    assertCard(card, 'project not chosen');
  });

  it('agent unavailable: names the agent that was asked for and lists the ones this machine runs', () => {
    const card = notices.agentUnavailable('codex', ['claude']);
    assert.deepEqual(card.lines, [
      '`codex` 에이전트는 이 머신에 설정되어 있지 않아 작업을 시작하지 않았습니다.',
      '쓸 수 있는 에이전트: `claude`',
    ]);
    assert.equal(card.buttons, undefined);
    assertCard(card, 'agent unavailable');
    assert.equal(
      notices.agentUnavailable('x', ['claude', 'codex']).lines[1],
      '쓸 수 있는 에이전트: `claude`, `codex`',
    );
    assert.equal(
      notices.agentUnavailable('claude', []).lines[1],
      '이 머신에는 쓸 수 있는 에이전트가 없습니다.',
    );
  });

  it('attachments ignored: says the files were not read and that the text of the message is what is used', () => {
    const card = notices.attachmentsIgnored();
    assert.deepEqual(card.lines, [
      '첨부 파일은 아직 지원하지 않아 읽지 않았습니다. 메시지의 글만 사용합니다.',
    ]);
    assert.notDeepEqual(card, notices.attachmentsUnsupported(), 'not the notice for a message without text');
    assertCard(card, 'attachments ignored');
  });

  it('attachments ignored: claims nothing that is not so while the task still waits for its project', () => {
    // It is said when the card that asks is posted, before anything was handed to an agent, and
    // when a message was handed to its session: no word of it is about an agent or a hand-over.
    const said = text(notices.attachmentsIgnored());
    assert.doesNotMatch(said, /전달|에이전트|넘겼|보냈/);
    assert.equal(notices.attachmentsIgnored.length, 0, 'the same words at both moments');
  });

  it('project gone: names the project, says that it is no longer in the configuration and where a new task starts', () => {
    const card = notices.projectGone('website');
    assert.deepEqual(card, {
      fallback: '`website` 프로젝트가 더 이상 이 머신의 설정에 없어 이 스레드의 작업을 이어갈 수 없습니다.',
      lines: [
        '`website` 프로젝트가 더 이상 이 머신의 설정에 없어 이 스레드의 작업을 이어갈 수 없습니다.',
        '새 작업은 스레드 밖의 새 메시지로 시작해 주세요.',
      ],
    });
    assertCard(card, 'project gone');
  });

  it('project gone: has no button and promises nothing about the thread, with and without messages that were dropped', () => {
    for (const card of [notices.projectGone('website'), notices.projectGone('website', 3)]) {
      assert.equal(card.buttons, undefined);
      assert.equal(card.code, undefined);
      // Not what the cards of a session that can go on say: a reply, a continue, a new conversation.
      for (const promise of [
        REPLY_CONTINUES,
        '답글',
        '계속',
        '이어서 진행',
        '새 대화',
        '새로 시작',
        '`!new`',
        '다시 보내',
        // Nor what a card says of messages that still wait for an agent.
        '아직 처리하지 못했습니다',
        '에이전트에 전달',
      ]) {
        assert.equal(text(card).includes(promise), false, promise);
      }
      assert.notDeepEqual(card.lines, openFailedCard('설정에 없는 프로젝트입니다.', SESSION, 0).lines);
      assert.notDeepEqual(card, notices.noSession());
    }
  });

  it('project gone: says between its two lines how many messages of the owner were dropped with it', () => {
    const card = notices.projectGone('website', 2);
    assert.deepEqual(card, {
      fallback: '`website` 프로젝트가 더 이상 이 머신의 설정에 없어 이 스레드의 작업을 이어갈 수 없습니다.',
      lines: [
        '`website` 프로젝트가 더 이상 이 머신의 설정에 없어 이 스레드의 작업을 이어갈 수 없습니다.',
        '받아 둔 메시지 2개는 처리하지 못하고 취소했습니다.',
        '새 작업은 스레드 밖의 새 메시지로 시작해 주세요.',
      ],
    });
    assertCard(card, 'project gone with messages');
    // The line is not the one of a stop that took messages back, nor the one of messages that wait.
    assert.notEqual(card.lines[1], notices.waitingDropped(2).lines[0]);
    assert.equal(
      stoppedCard('shutdown', SESSION, 2).lines.some((line) => line === card.lines[1]),
      false,
    );
    assert.equal(
      notices.projectGone('website', 1234).lines[1],
      '받아 둔 메시지 1,234개는 처리하지 못하고 취소했습니다.',
    );
    assert.equal(
      notices.projectGone('website', 2.4).lines[1],
      '받아 둔 메시지 2개는 처리하지 못하고 취소했습니다.',
    );
    assert.equal(
      notices.projectGone('website', 0.5).lines[1],
      '받아 둔 메시지 1개는 처리하지 못하고 취소했습니다.',
    );
  });

  it('project gone: holds no line about messages where none was dropped, and where the number is none', () => {
    const plain = notices.projectGone('website');
    for (const none of [
      0,
      0.4,
      -3,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      undefined,
      null,
      '2',
      true,
      {},
      [2],
    ]) {
      assert.deepEqual(notices.projectGone('website', none as number), plain, written(none));
    }
  });

  it('project gone: shows the alias as inert code on one line, also one that is none', () => {
    const card = notices.projectGone('a`b\n<!channel>');
    assert.match(card.fallback, /^`aˋb &lt;!channel&gt;` 프로젝트가 더 이상/);
    assertCard(card, 'project gone with a hostile alias');
    const long = notices.projectGone('p'.repeat(200));
    assert.match(long.fallback, /^`p{59}…` 프로젝트가/);
    assertCard(long, 'project gone with a long alias');
    for (const none of ['', ' \n', undefined, 7, null]) {
      const bare = notices.projectGone(none as string);
      assert.match(bare.fallback, /^\(비어 있음\) 프로젝트가 더 이상 이 머신의 설정에 없어/, written(none));
      assertCard(bare, `project gone with ${written(none)}`);
    }
  });

  it('approval unshowable: says that the card could not be posted and that the request was denied', () => {
    const card = notices.approvalUnshowable('npm test');
    assert.deepEqual(card.lines, ['승인 카드를 게시하지 못해 요청을 거부했습니다.', '요청: npm test']);
    assert.equal(card.buttons, undefined, 'there is nothing left to decide');
    assertCard(card, 'approval unshowable');
    assert.deepEqual(notices.approvalUnshowable(' \n').lines, [
      '승인 카드를 게시하지 못해 요청을 거부했습니다.',
    ]);
  });

  it('approval unshowable: makes the summary inert and bounded', () => {
    const card = notices.approvalUnshowable(`${HOSTILE}${'가'.repeat(1000)}`);
    assertCard(card, 'hostile unshowable');
    assert.match(card.lines[1] ?? '', /^요청: x &lt;!channel&gt; &lt;!here&gt; &lt;@U0000000001&gt;/);
    assert.ok((card.lines[1] ?? '').endsWith('…'));
    assert.ok((card.lines[1] ?? '').length < 300);
  });

  it('approval unshowable: shows a summary of 200 characters whole and cuts a longer one visibly', () => {
    const whole = '가'.repeat(200);
    assert.equal(notices.approvalUnshowable(whole).lines[1], `요청: ${whole}`);
    assert.equal(notices.approvalUnshowable(`${whole}나`).lines[1], `요청: ${'가'.repeat(199)}…`);
  });

  it('no answer: says that the turn ended without one', () => {
    const card = notices.noAnswer();
    assert.deepEqual(card.lines, ['에이전트가 답변 없이 턴을 마쳤습니다.']);
    assertCard(card, 'no answer');
  });

  it('retracted: says that the changed or deleted message will not be carried out, and how to send it after all', () => {
    const card = notices.retracted();
    assert.deepEqual(card.lines, [
      '대기 중이던 메시지가 수정되거나 삭제되어 처리하지 않습니다.',
      '아직 필요하면 새 메시지로 다시 보내 주세요.',
    ]);
    assertCard(card, 'retracted');
  });

  it('retracted: says how many other waiting messages were dropped with the message their task began with', () => {
    const card = notices.retracted(2);
    assert.deepEqual(card.lines, [
      '대기 중이던 메시지가 수정되거나 삭제되어 처리하지 않습니다.',
      '그 작업에 이어 받아 둔 메시지 2개도 함께 취소했습니다.',
      '아직 필요하면 새 메시지로 다시 보내 주세요.',
    ]);
    assertCard(card, 'retracted with others');
    for (const none of [0, -1, 0.4, Number.NaN, undefined, null, '2', [2]]) {
      assert.deepEqual(notices.retracted(none as number), notices.retracted(), String(none));
    }
  });

  it('started: names the machine and the version of the bridge that came up', () => {
    const card = notices.started('mbp', '0.1.0+abc1234');
    assert.deepEqual(card.lines, ['🟢 머신 `mbp`의 브리지가 시작되었습니다 · 버전 `0.1.0+abc1234`']);
    assertCard(card, 'started');
    assert.deepEqual(notices.started('mbp', '  ').lines, ['🟢 머신 `mbp`의 브리지가 시작되었습니다']);
    assertCard(notices.started('<!channel>', '`x`\n<@U0000000001>'), 'started with hostile names');
  });

  it('waiting dropped: says how many accepted messages a stop took back, and that nothing runs', () => {
    assert.deepEqual(notices.waitingDropped(2).lines, [
      '받아 둔 메시지 2개를 취소했습니다.',
      '이 스레드에는 실행 중인 작업이 없습니다.',
    ]);
    for (const none of [0, -1, 0.4, Number.NaN, undefined, null, '2']) {
      assert.deepEqual(
        notices.waitingDropped(none as number).lines,
        ['받아 둔 메시지를 취소했습니다.', '이 스레드에는 실행 중인 작업이 없습니다.'],
        String(none),
      );
    }
    assertCard(notices.waitingDropped(1234), 'waiting dropped');
  });

  it('nothing to continue: says so and asks for the task again, with no button', () => {
    const card = notices.nothingToContinue();
    assert.deepEqual(card.lines, ['이어갈 작업이 없습니다.', '새 메시지로 작업을 다시 보내 주세요.']);
    assert.equal(card.buttons, undefined);
    assertCard(card, 'nothing to continue');
  });

  it('send again: says that a message did not reach the agent and asks to send it again', () => {
    const card = notices.sendAgain();
    assert.deepEqual(card.lines, ['메시지가 에이전트에 전달되지 않았습니다. 다시 보내 주세요.']);
    assert.deepEqual(card, notices.undelivered(0), 'the words of the notice that counts the messages');
    assertCard(card, 'send again');
  });

  /** The rule that refused, the tool, and the lines of the notice. */
  const refusals: readonly (readonly [rule: unknown, tool: unknown, lines: string[]])[] = [
    [
      PROTECTED,
      'Read',
      [
        '에이전트가 보호 경로에 접근하려고 해서 요청을 거부했습니다.',
        '도구: `Read`',
        '보호 경로는 어떤 모드에서도 읽거나 쓸 수 없습니다.',
      ],
    ],
    [
      NO_ESCALATION,
      'Bash',
      [
        '이 머신에서는 샌드박스 밖에서 명령을 실행할 수 없어 요청을 거부했습니다.',
        '도구: `Bash`',
        '에이전트는 같은 명령을 샌드박스 안에서 다시 시도할 수 있습니다.',
      ],
    ],
    [
      UNRESOLVABLE,
      'Edit',
      ['브리지 정책에 따라 에이전트의 요청을 거부했습니다.', '도구: `Edit` · 규칙: `path-unresolvable`'],
    ],
    [
      'a rule of a later version',
      'Bash',
      [
        '브리지 정책에 따라 에이전트의 요청을 거부했습니다.',
        '도구: `Bash` · 규칙: `a rule of a later version`',
      ],
    ],
    // Names every object inherits are rules like any other the notice does not know.
    [
      'constructor',
      'Bash',
      ['브리지 정책에 따라 에이전트의 요청을 거부했습니다.', '도구: `Bash` · 규칙: `constructor`'],
    ],
    [
      '__proto__',
      'Bash',
      ['브리지 정책에 따라 에이전트의 요청을 거부했습니다.', '도구: `Bash` · 규칙: `__proto__`'],
    ],
    // A tool or a rule that is blank or no text is left out.
    [
      PROTECTED,
      '',
      [
        '에이전트가 보호 경로에 접근하려고 해서 요청을 거부했습니다.',
        '보호 경로는 어떤 모드에서도 읽거나 쓸 수 없습니다.',
      ],
    ],
    [
      NO_ESCALATION,
      undefined,
      [
        '이 머신에서는 샌드박스 밖에서 명령을 실행할 수 없어 요청을 거부했습니다.',
        '에이전트는 같은 명령을 샌드박스 안에서 다시 시도할 수 있습니다.',
      ],
    ],
    [
      UNRESOLVABLE,
      ' \n',
      ['브리지 정책에 따라 에이전트의 요청을 거부했습니다.', '규칙: `path-unresolvable`'],
    ],
    ['', 'Bash', ['브리지 정책에 따라 에이전트의 요청을 거부했습니다.', '도구: `Bash`']],
    [undefined, 'Bash', ['브리지 정책에 따라 에이전트의 요청을 거부했습니다.', '도구: `Bash`']],
    [7, 7, ['브리지 정책에 따라 에이전트의 요청을 거부했습니다.']],
    [null, null, ['브리지 정책에 따라 에이전트의 요청을 거부했습니다.']],
    [['protected-path'], { name: 'Bash' }, ['브리지 정책에 따라 에이전트의 요청을 거부했습니다.']],
  ];

  for (const [rule, tool, lines] of refusals) {
    it(`policy denied: the rule ${written(rule)} and the tool ${written(tool)}`, () => {
      const card = notices.policyDenied(rule as string, tool as string);
      assert.deepEqual(card.lines, lines);
      assert.equal(card.fallback, lines[0]);
      assert.equal(card.buttons, undefined, 'nobody is asked: the policy has decided');
      assertCard(card, `policy denied ${written(rule)}`);
    });
  }

  it('policy denied: shows a tool and a rule that are not its own as inert code, cut short', () => {
    const card = notices.policyDenied(`${HOSTILE}${'r'.repeat(500)}`, `${HOSTILE}${'t'.repeat(500)}`);
    assertCard(card, 'hostile policy denial');
    assert.equal(card.lines.length, 2);
    assert.match(card.lines[1] ?? '', /^도구: `x &lt;!channel&gt; .*…` · 규칙: `x &lt;!channel&gt; .*…`$/);
    assert.ok((card.lines[1] ?? '').length < 400, String((card.lines[1] ?? '').length));
    const backticks = notices.policyDenied('a`b', 'c`d').lines[1];
    assert.equal(backticks, '도구: `cˋd` · 규칙: `aˋb`');
  });

  it('policy denied: shows a tool and a rule of 60 characters whole and cuts longer ones visibly', () => {
    const tool = 't'.repeat(60);
    const rule = 'r'.repeat(60);
    assert.equal(notices.policyDenied(rule, tool).lines[1], `도구: \`${tool}\` · 규칙: \`${rule}\``);
    assert.equal(
      notices.policyDenied(`${rule}x`, `${tool}x`).lines[1],
      `도구: \`${'t'.repeat(59)}…\` · 규칙: \`${'r'.repeat(59)}…\``,
    );
    assert.equal(notices.policyDenied(PROTECTED, `${tool}x`).lines[1], `도구: \`${'t'.repeat(59)}…\``);
  });

  it('policy denied: tells the two rules it has words for apart, and from every other rule', () => {
    const sentences = [PROTECTED, NO_ESCALATION, UNRESOLVABLE].map(
      (rule) => notices.policyDenied(rule, 'Bash').fallback,
    );
    assert.equal(new Set(sentences).size, 3);
    assert.match(sentences[0] ?? '', /보호 경로/);
    assert.match(sentences[1] ?? '', /샌드박스 밖에서 명령을 실행할 수 없어/);
    assert.doesNotMatch(sentences[2] ?? '', /보호 경로|샌드박스/);
  });

  it('arrived late: says that the message came too late to be carried out, and asks to send it again', () => {
    const card = notices.arrivedLate();
    assert.deepEqual(card.lines, [
      '메시지가 너무 늦게 도착해 처리하지 않았습니다.',
      '아직 필요하면 다시 보내 주세요.',
    ]);
    assertCard(card, 'arrived late');
  });

  it('request invalid: says that the approval is no longer valid, and has nothing to press', () => {
    const card = notices.requestInvalid();
    assert.deepEqual(card, {
      fallback: '이 승인 요청은 더 이상 유효하지 않습니다.',
      lines: ['이 승인 요청은 더 이상 유효하지 않습니다.'],
    });
    assertCard(card, 'request invalid');
  });

  it('usage: shows how the command is used and points at the help', () => {
    const card = notices.usage('!mode ask|auto');
    assert.deepEqual(card.lines, ['사용법: `!mode ask|auto`', '자세한 설명은 `!help`로 볼 수 있습니다.']);
    assert.equal(card.buttons, undefined);
    assertCard(card, 'usage');
  });

  it('usage: shows what it is handed as inert code, cut short', () => {
    const card = notices.usage(`${HOSTILE}${'x'.repeat(500)}`);
    assertCard(card, 'hostile usage');
    assert.match(card.lines[0] ?? '', /^사용법: `x &lt;!channel&gt; .*…`$/);
    assert.ok((card.lines[0] ?? '').length < 200, String((card.lines[0] ?? '').length));
    assert.equal(notices.usage('').lines[0], '사용법: (비어 있음)');
    assert.equal(notices.usage('a`b').lines[0], '사용법: `aˋb`');
    const sixty = 'x'.repeat(60);
    assert.equal(notices.usage(sixty).lines[0], `사용법: \`${sixty}\``);
    assert.equal(notices.usage(`${sixty}y`).lines[0], `사용법: \`${'x'.repeat(59)}…\``);
  });

  it('store failing: says that the state is not being saved, what that risks and what to check', () => {
    const card = notices.storeFailing();
    assert.deepEqual(card.lines, [
      '브리지가 상태 파일을 저장하지 못하고 있습니다.',
      '작업은 계속 진행하지만, 지금 브리지가 다시 시작되면 진행 중인 내용을 잃을 수 있습니다.',
      '이 머신의 디스크 공간과 파일 권한을 확인해 주세요.',
    ]);
    assert.equal(card.buttons, undefined);
    assertCard(card, 'store failing');
  });

  it('several busy: says how many tasks run, and how to stop one of them or all', () => {
    const card = notices.severalBusy(3);
    assert.deepEqual(card.lines, [
      '실행 중인 작업이 3개 있어 어느 작업을 중지할지 알 수 없습니다.',
      '중지할 작업의 스레드에서 `!stop`을 보내거나, `!stop all`로 모두 중지해 주세요.',
      '실행 중인 작업은 `!status`로 볼 수 있습니다.',
    ]);
    assert.equal(card.buttons, undefined);
    assertCard(card, 'several busy');
  });

  it('several busy: leaves the number out when it is not at least two', () => {
    const cases: readonly (readonly [tasks: unknown, shown: string])[] = [
      [2, '실행 중인 작업이 2개 있어'],
      [1234, '실행 중인 작업이 1,234개 있어'],
      [2.4, '실행 중인 작업이 2개 있어'],
      [1, '실행 중인 작업이 여러 개 있어'],
      [0, '실행 중인 작업이 여러 개 있어'],
      [-5, '실행 중인 작업이 여러 개 있어'],
      [Number.NaN, '실행 중인 작업이 여러 개 있어'],
      [Number.POSITIVE_INFINITY, '실행 중인 작업이 여러 개 있어'],
      [undefined, '실행 중인 작업이 여러 개 있어'],
      ['3', '실행 중인 작업이 여러 개 있어'],
    ];
    for (const [tasks, start] of cases) {
      const card = notices.severalBusy(tasks as number);
      assert.ok(card.fallback.startsWith(start), `${written(tasks)}: ${card.fallback}`);
      assertCard(card, `several busy ${written(tasks)}`);
    }
  });

  it('restarted: says that the bridge has restarted, which the card for a task stopped by a shutdown does not', () => {
    assert.deepEqual(notices.restarted().lines, [
      '브리지가 다시 시작되어 진행 중이던 턴이 중단되었습니다.',
      REPLY_CONTINUES,
    ]);
    assert.notEqual(stoppedCard('shutdown', SESSION).fallback, notices.restarted().fallback);
  });

  /** The one notice with a fourth line and a button to continue: the daily cap with messages that wait. */
  const CAP_WITH_MESSAGES_KEPT = notices.dailyCapReached(20_000_123, 20_000_000, {
    sessionId: SESSION,
    undelivered: 2,
  });

  it('keeps every notice short, with its first line as the fallback', () => {
    const examples: readonly (readonly [name: string, card: Card, most: number])[] = [
      ...Object.entries(EVERY_NOTICE).map(([name, build]) => [name, build(), 3] as const),
      ['dailyCapReached with messages kept', CAP_WITH_MESSAGES_KEPT, 4],
    ];
    for (const [name, card, most] of examples) {
      assert.ok(card.lines.length >= 1 && card.lines.length <= most, `${name}: ${card.lines.length} lines`);
      assert.equal(card.lines[0], card.fallback, name);
      assert.match(card.fallback, HANGUL, name);
      assert.equal(card.code, undefined, name);
      assert.equal(card.header, undefined, name);
      assertCard(card, name);
    }
    assert.equal(CAP_WITH_MESSAGES_KEPT.lines.length, 4, 'the fourth line is the one about the messages');
  });

  it('has an example of every notice there is', () => {
    assert.deepEqual(Object.keys(EVERY_NOTICE).sort(), Object.keys(notices).sort());
  });

  it('puts a button on no notice but the one that offers to start afresh and, with messages kept at the daily cap, the one that offers to continue', () => {
    for (const [name, build] of Object.entries(EVERY_NOTICE)) {
      const expected = name === 'cannotContinue' ? [ACTIONS.startFresh] : [];
      assert.deepEqual(actionIds(build()), expected, name);
    }
    assert.deepEqual(actionIds(CAP_WITH_MESSAGES_KEPT), [ACTIONS.resume]);
  });
});

// ----------------------------------------------------------------------------- mentions

/** Values that are not the id of a person in the workspace. None of them may become a mention. */
const NOT_A_USER_ID: readonly unknown[] = [
  '',
  ' ',
  'U',
  'W',
  'u0000000001',
  'U000000000a',
  'B0000000001',
  'C0000000001',
  'T0000000001',
  'S0000000001',
  'A0000000001',
  'X0000000001',
  ' U0000000001',
  'U0000000001 ',
  'U0000000001\n',
  '\nU0000000001',
  'U0000 000001',
  'U0000000001>',
  '<@U0000000001>',
  '@U0000000001',
  'U0000000001|owner',
  'U0000000001> <!channel',
  '!channel',
  '!here',
  'here',
  'channel',
  'everyone',
  '!subteam^S0000000001',
  'U0000000001\u200B',
  '\uFF350000000001',
  'U\u0661\u0662\u0663',
  `U${'0'.repeat(200)}`,
  HOSTILE,
  undefined,
  null,
  7,
  true,
  ['U0000000001'],
  { id: 'U0000000001' },
];

describe('mentionPrefix', () => {
  it('is the mention token of the owner', () => {
    assert.equal(mentionPrefix('U0000000001'), '<@U0000000001>');
    assert.equal(mentionPrefix('W0000000001'), '<@W0000000001>');
    assert.equal(mentionPrefix('U0000AB12CD'), '<@U0000AB12CD>');
  });

  it('throws for anything that does not look like a user id, without repeating it', () => {
    for (const value of NOT_A_USER_ID) {
      const label = JSON.stringify(value) ?? String(value);
      assert.throws(
        () => mentionPrefix(value as string),
        (error) => {
          assert.ok(error instanceof Error, label);
          assert.match(error.message, /user id/, label);
          if (typeof value === 'string' && value.trim().length > 3) {
            assert.ok(!error.message.includes(value), `${label}: the value is repeated in the error`);
          }
          return true;
        },
        label,
      );
    }
  });

  it('can only ever produce one fixed shape', () => {
    for (const id of ['U0000000001', 'W0000000001', 'U12', 'UZZZZZZZZZZZZ']) {
      assert.match(mentionPrefix(id), /^<@[UW][A-Z0-9]+>$/);
    }
  });

  it('takes an id of up to 40 characters and no longer one, so that no mention is longer than 43', () => {
    assert.equal(LONGEST_OWNER.length, 40);
    assert.equal(mentionPrefix(LONGEST_OWNER), `<@${LONGEST_OWNER}>`);
    assert.equal(mentionPrefix(LONGEST_OWNER).length, 43);
    assert.throws(() => mentionPrefix(`${LONGEST_OWNER}A`), /user id/);
    assert.throws(() => withMention(notices.restarted(), `${LONGEST_OWNER}A`), /user id/);
  });
});

describe('withMention', () => {
  it('puts a mention of the owner on a first line of its own and changes nothing else', () => {
    const { card } = approvalCard(request({ escalation: true }), context());
    const mentioned = withMention(card, OWNER);
    assert.equal(mentioned.lines[0], '<@U0000000001>');
    assert.deepEqual(mentioned.lines.slice(1), card.lines);
    const { lines: _mentionedLines, ...mentionedRest } = mentioned;
    const { lines: _lines, ...rest } = card;
    assert.deepEqual(mentionedRest, rest, 'fallback, header, code and buttons are the same');
  });

  it('returns a copy and leaves the card it was given as it was', () => {
    const { card } = approvalCard(request(), context());
    const before = structuredClone(card);
    Object.freeze(card);
    Object.freeze(card.lines);
    const mentioned = withMention(card, OWNER);
    assert.deepEqual(card, before);
    assert.notEqual(mentioned, card);
    assert.notEqual(mentioned.lines, card.lines);

    mentioned.lines.push('changed');
    mentioned.buttons?.pop();
    const first = mentioned.buttons?.[0];
    if (first !== undefined) first.label = 'changed';
    assert.deepEqual(card, before, 'the copy shares nothing with the original');
  });

  it('keeps optional parts absent when the card has none', () => {
    const mentioned = withMention(notices.restarted(), OWNER);
    assert.deepEqual(Object.keys(mentioned).sort(), ['fallback', 'lines']);
    assert.equal(mentioned.lines.length, notices.restarted().lines.length + 1);
  });

  it('mentions once, however often it is applied', () => {
    const card = errorCard('network', 'connection reset', SESSION);
    const once = withMention(card, OWNER);
    assert.deepEqual(withMention(once, OWNER), once);
    assert.deepEqual(withMention(withMention(once, OWNER), OWNER), once);
    assert.equal(once.lines.filter((line) => line.includes('<@')).length, 1);
  });

  it('keeps the fallback free of markup: the mention lives in the lines only', () => {
    const mentioned = withMention(errorCard('unknown', HOSTILE, SESSION), OWNER);
    assertInertMarkup(mentioned.fallback, 'fallback');
    assert.ok(!mentioned.fallback.includes('<@'));
  });

  it('is the only live markup of the card, also around hostile agent text', () => {
    const cards: Card[] = [
      approvalCard(request({ summary: HOSTILE, detail: HOSTILE, tool: HOSTILE, paths: [HOSTILE] }), context())
        .card,
      errorCard('unknown', HOSTILE, SESSION),
      activityCard(activity({ steps: steps(3, () => HOSTILE), note: HOSTILE })),
      finishedActivity({
        outcome: 'completed',
        durationMs: 90_000,
        stepCount: 2,
        inputTokens: 1,
        outputTokens: 1,
      }),
      approvalResolved('expired', HOSTILE),
    ];
    for (const [index, card] of cards.entries()) {
      const mentioned = withMention(card, OWNER);
      assert.equal(mentioned.lines[0], '<@U0000000001>', `card ${index + 1}`);
      // Everything but the first line still passes the checks of a card without any mention.
      assertCard({ ...mentioned, lines: mentioned.lines.slice(1) }, `card ${index + 1}`);
      assert.equal(cardProblem(mentioned), undefined, `card ${index + 1}`);
    }
  });

  it('adds its line to a card that has a line to spare', () => {
    const lines = Array.from({ length: CARD_LIMITS.lines - 1 }, (_, index) => `line ${index + 1}`);
    const mentioned = withMention({ fallback: 'notice', lines }, OWNER);
    assert.deepEqual(mentioned.lines, ['<@U0000000001>', ...lines]);
    assert.equal(cardProblem(mentioned), undefined);
  });

  it('puts the mention in front of the first line of a card that has no line to spare', () => {
    const lines = Array.from({ length: CARD_LIMITS.lines }, (_, index) => `line ${index + 1}`);
    const full: Card = { fallback: 'notice', lines };
    assert.equal(cardProblem(full), undefined, 'the card fits before the mention');

    const mentioned = withMention(full, OWNER);
    assert.deepEqual(mentioned.lines, ['<@U0000000001> line 1', ...lines.slice(1)]);
    assert.equal(cardProblem(mentioned), undefined, 'and still fits with it');
    assert.deepEqual(full.lines, lines, 'the card that was passed in is not changed');
    assert.deepEqual(withMention(mentioned, OWNER), mentioned, 'applying it twice mentions once');
  });

  it('cuts the first line of a full card visibly when the mention no longer fits in front of it', () => {
    // With the mention in front, the longest line a card may hold ends two characters into the entity.
    const head = '가'.repeat(CARD_LIMITS.lineLength - '<@U0000000001> '.length - 3);
    const first = `${head}&amp;`.padEnd(CARD_LIMITS.lineLength, 'x');
    const rest = Array.from({ length: CARD_LIMITS.lines - 1 }, (_, index) => `line ${index + 2}`);
    const full: Card = { fallback: 'notice', lines: [first, ...rest] };
    assert.equal(cardProblem(full), undefined, 'the card has as many lines and as long a line as it may');

    const mentioned = withMention(full, OWNER);
    assert.equal(mentioned.lines[0], `<@U0000000001> ${head}…`, 'cut visibly, and not inside the entity');
    assert.deepEqual(mentioned.lines.slice(1), rest);
    assert.equal(cardProblem(mentioned), undefined);
    assert.deepEqual(withMention(mentioned, OWNER), mentioned, 'applying it twice mentions once');
  });

  it('adds its line to a card without lines', () => {
    const mentioned = withMention({ fallback: 'notice', lines: [] }, OWNER);
    assert.deepEqual(mentioned, { fallback: 'notice', lines: ['<@U0000000001>'] });
  });

  it('keeps a card inside the size of a whole card when the card leaves room for the mention and a space', () => {
    const mention = mentionPrefix(LONGEST_OWNER);
    /** A card whose lines and code hold `size` characters together, each within its own limit. */
    const cardOf = (size: number): Card => ({
      fallback: 'notice',
      lines: [
        'x'.repeat(CARD_LIMITS.lineLength),
        'x'.repeat(size - CARD_LIMITS.codeLength - CARD_LIMITS.lineLength),
      ],
      code: 'x'.repeat(CARD_LIMITS.codeLength),
    });

    const roomy = cardOf(CARD_LIMITS.totalLength - mention.length - 1);
    assert.equal(cardProblem(roomy), undefined);
    assert.equal(cardProblem(withMention(roomy, LONGEST_OWNER)), undefined);

    // A card that fills the whole size keeps its mention all the same: the size is then reported, not hidden.
    const full = cardOf(CARD_LIMITS.totalLength);
    assert.equal(cardProblem(full), undefined);
    const mentioned = withMention(full, LONGEST_OWNER);
    assert.equal(mentioned.lines[0], mention);
    assert.match(cardProblem(mentioned) ?? '', /^card header, lines and code have \d+ characters together/);
  });

  it('does not take a line that merely starts like the mention for the mention', () => {
    const other = withMention({ fallback: 'notice', lines: ['<@U0000000001>, please look'] }, OWNER);
    assert.deepEqual(other.lines, ['<@U0000000001>', '<@U0000000001>, please look']);
    const longerId = withMention({ fallback: 'notice', lines: ['<@U00000000012> is someone else'] }, OWNER);
    assert.equal(longerId.lines.length, 2);
  });

  it('throws for anything that does not look like a user id and builds no card', () => {
    const card = notices.restarted();
    for (const value of NOT_A_USER_ID) {
      const label = JSON.stringify(value) ?? String(value);
      assert.throws(() => withMention(card, value as string), /user id/, label);
    }
  });

  it('uses the same token as mentionPrefix', () => {
    for (const id of ['U0000000001', 'W0000000009']) {
      assert.equal(withMention(notices.restarted(), id).lines[0], mentionPrefix(id));
    }
  });
});

// ----------------------------------------------------------------------------- Markdown texts

describe('helpText', () => {
  it('describes how to start a task, the directives, the commands and the modes', () => {
    const help = helpText({ machine: 'mbp' });
    assert.match(help, /^\*\*사용법\*\* \(머신 `mbp`\)\n/);
    for (const expected of [
      '스레드에 답글을 달면 그 작업을 이어갑니다',
      '`claude:` `codex:`',
      '`ask:` `auto:`',
      '`<별칭>:` 또는 `[별칭]`',
      '콜론 뒤는 띄어 씁니다',
      '`auto:complete`',
      '- `!help` `!도움말`: ',
      '- `!status` `!상태`: ',
      '- `!stop [all]` `!중지`: ',
      '- `!mode ask|auto` `!승인` `!자동`: ',
      '- `!new`: ',
      '- `!diff`: ',
      '- `!sessions`: ',
      '- `!projects`: ',
      '- `!bind <별칭>`: ',
      '- `!unbind`: ',
      '- `!version`: ',
      '- 승인(ask): ',
      '- 자동(auto): ',
    ]) {
      assert.ok(help.includes(expected), `missing: ${expected}`);
    }
    assert.ok(help.length < 4000);
  });

  it('says that a direct message starts a task, and promises nothing about channels', () => {
    const lines = helpText().split('\n');
    assert.ok(lines.includes('- 봇에게 DM을 보내면 새 작업이 시작됩니다.'));
    // The app of this stage is sent direct messages only: apart from the commands that are made
    // for channels, a line about them would not be true.
    assert.deepEqual(
      lines.filter((line) => line.includes('채널') && !line.startsWith('- `!')),
      [],
    );
  });

  it('says what becomes of a direct message that names no project: with one project it runs there, with several the owner is asked', () => {
    const lines = helpText().split('\n');
    const chosen = lines.indexOf('- `<별칭>:` 또는 `[별칭]`: 프로젝트 선택');
    assert.ok(chosen > 0, 'the directive that chooses a project is described');
    assert.equal(
      lines[chosen + 1],
      '- 프로젝트를 고르지 않은 DM은 등록된 프로젝트가 하나면 그 프로젝트에서 실행하고, 여러 개면 어느 프로젝트에서 실행할지 버튼으로 묻습니다(기본 프로젝트가 첫 버튼).',
    );
    // It promises no project to a message that names none on a machine with several.
    assert.equal(
      lines.some((line) => line.includes('기본 프로젝트에서 실행')),
      false,
    );
  });

  it('says of the mode command that it shows the current mode when it is typed without an argument', () => {
    const line = helpText()
      .split('\n')
      .find((candidate) => candidate.startsWith('- `!mode'));
    assert.equal(
      line,
      '- `!mode ask|auto` `!승인` `!자동`: 승인 모드와 자동 모드를 전환합니다 (인자 없이 쓰면 현재 모드를 보여 줍니다)',
    );
  });

  it('lists only the commands and agents that are available', () => {
    const help = helpText({ commands: ['help', 'status', 'stop', 'mode'], agents: ['claude'] });
    assert.match(help, /^\*\*사용법\*\*\n/);
    assert.ok(help.includes('`!stop [all]`'));
    assert.ok(!help.includes('!bind') && !help.includes('!diff') && !help.includes('!version'));
    assert.ok(help.includes('- `claude:`: ') && !help.includes('codex'));
  });

  /** The names of the commands a text lists, read from the lines that describe one. */
  function commandsListed(help: string): string[] {
    return help.split('\n').flatMap((line) => /^- `!([a-z]+)/.exec(line)?.[1] ?? []);
  }

  it('lists exactly the commands the bridge carries out when it is handed them', () => {
    const listed = commandsListed(helpText({ commands: AVAILABLE_COMMANDS }));
    assert.deepEqual([...listed].sort(), [...AVAILABLE_COMMANDS].sort());
    assert.equal(new Set(listed).size, listed.length, 'no command is described twice');
  });

  it('has a description for every command the bridge carries out', () => {
    const described = commandsListed(helpText());
    for (const name of AVAILABLE_COMMANDS) assert.ok(described.includes(name), `no help for !${name}`);
  });

  it('names the commands the bridge carries out, and no others, in the short help of an unknown command', () => {
    const line = notices.unknownCommand('deploy', AVAILABLE_COMMANDS).lines[1] ?? '';
    const named = [...line.matchAll(/`!([a-z]+)/g)].map((match) => match[1]);
    assert.deepEqual([...named].sort(), [...AVAILABLE_COMMANDS].sort());
  });

  it('does not list a command it has no description for', () => {
    assert.deepEqual(commandsListed(helpText({ commands: ['help', 'deploy', 'constructor'] })), ['help']);
    assert.deepEqual(commandsListed(helpText({ commands: [] })), []);
  });

  it('names each available agent once, in a fixed order, and none it does not know', () => {
    const agentLine = (options: HelpOptions): string | undefined =>
      helpText(options)
        .split('\n')
        .find((line) => line.endsWith(': 에이전트 선택'));
    assert.equal(agentLine({}), '- `claude:` `codex:`: 에이전트 선택');
    assert.equal(agentLine({ agents: ['codex', 'claude', 'codex'] }), '- `claude:` `codex:`: 에이전트 선택');
    assert.equal(agentLine({ agents: ['codex'] }), '- `codex:`: 에이전트 선택');
    assert.equal(
      agentLine({ agents: [HOSTILE, 'constructor', 'codex'] as AgentKind[] }),
      '- `codex:`: 에이전트 선택',
    );
    assert.equal(agentLine({ agents: [] }), undefined, 'a machine without agents has no such directive');
    assert.equal(helpText({ agents: [HOSTILE as AgentKind] }), helpText({ agents: [] }));
  });

  it('shows a hostile machine name as inert code', () => {
    const help = helpText({ machine: 'a`b\n<!channel>\u202E' });
    assert.ok(help.startsWith('**사용법** (머신 `aˋb <!channel>`)\n'), help.slice(0, 60));
  });
});

describe('statusText', () => {
  const running: StatusSession = {
    agent: 'claude',
    cwd: `${HOME}/programming/bookmarks`,
    project: 'bookmarks',
    mode: 'auto',
    phase: 'running',
    title: '테스트를 고쳐 주세요',
    inputTokens: 12_345,
    outputTokens: 678,
    costUsd: 0.5,
  };

  it('says when nothing is running', () => {
    assert.equal(
      statusText({ machine: 'mbp', sessions: [] }),
      '**머신 `mbp` 상태**\n\n진행 중인 작업이 없습니다.',
    );
  });

  it('lists each session with its phase, agent, place, mode, title and usage', () => {
    const waiting: StatusSession = {
      ...running,
      agent: 'codex',
      project: undefined,
      mode: 'ask',
      phase: 'waiting_approval',
      costUsd: 0,
    };
    const status = statusText({
      machine: 'mbp',
      home: HOME,
      version: '0.1.0',
      maxRunningTurns: 3,
      sessions: [running, waiting],
    });
    assert.deepEqual(status.split('\n'), [
      '**머신 `mbp` 상태** · 버전 `0.1.0` · 동시 실행 한도 3 · 실행 중 1 · 승인 대기 1',
      '',
      '1. **실행 중** · Claude · `bookmarks` (`~/programming/bookmarks`) · 자동 모드',
      '   테스트를 고쳐 주세요',
      '   토큰 입력 12,345 · 출력 678 · 예상 비용 약 $0.50 (추정치)',
      '2. **승인 대기** · Codex · `~/programming/bookmarks` · 승인 모드',
      '   테스트를 고쳐 주세요',
      '   토큰 입력 12,345 · 출력 678',
    ]);
  });

  /** The line about tasks that wait for their project, for that many of them. */
  const waitingLine = (tasks: string): string =>
    `프로젝트 선택을 기다리는 작업이 ${tasks}개 있습니다. 각 작업의 카드에서 프로젝트를 고르면 시작합니다.`;

  it('says in one last line how many tasks wait for their project, and that each starts once its project is chosen on its card', () => {
    assert.equal(
      statusText({ machine: 'mbp', sessions: [], waitingForProject: 1 }),
      `**머신 \`mbp\` 상태**\n\n진행 중인 작업이 없습니다.\n\n${waitingLine('1')}`,
    );
    const status = statusText({
      machine: 'mbp',
      home: HOME,
      version: '0.1.0',
      maxRunningTurns: 3,
      sessions: [running],
      waitingForProject: 2,
    });
    assert.deepEqual(status.split('\n'), [
      '**머신 `mbp` 상태** · 버전 `0.1.0` · 동시 실행 한도 3 · 실행 중 1',
      '',
      '1. **실행 중** · Claude · `bookmarks` (`~/programming/bookmarks`) · 자동 모드',
      '   테스트를 고쳐 주세요',
      '   토큰 입력 12,345 · 출력 678 · 예상 비용 약 $0.50 (추정치)',
      '',
      waitingLine('2'),
    ]);
    assert.equal(neutralizeMarkdown(status), status, 'the neutraliser finds nothing to rewrite');
  });

  /**
   * A number of waiting tasks as a caller can hand it over, and the number the line names. There
   * is no line where the number, rounded, is not at least one, and where it is no number.
   */
  const WAITING_COUNTS: readonly (readonly [waiting: unknown, named: string | undefined])[] = [
    [1, '1'],
    [2, '2'],
    [1234, '1,234'],
    [2.4, '2'],
    [0.5, '1'],
    [0, undefined],
    [0.4, undefined],
    [-3, undefined],
    [Number.NaN, undefined],
    [Number.POSITIVE_INFINITY, undefined],
    [undefined, undefined],
    [null, undefined],
    ['2', undefined],
    [true, undefined],
    [{}, undefined],
    [[2], undefined],
  ];

  for (const [waiting, named] of WAITING_COUNTS) {
    const given = `waitingForProject is ${written(waiting)}`;
    it(`${named === undefined ? 'holds no word about waiting tasks' : `names ${named} waiting tasks`} when ${given}`, () => {
      for (const sessions of [[], [running], [running, { ...running, phase: 'idle' as const }]]) {
        const view = { machine: 'mbp', home: HOME, version: '0.1.0', maxRunningTurns: 3, sessions };
        const without = statusText(view);
        const status = statusText({ ...view, waitingForProject: waiting as number });
        // Without a task that waits the text is the one of a view that never named any.
        assert.equal(status, named === undefined ? without : `${without}\n\n${waitingLine(named)}`);
      }
    });
  }

  it('keeps the line about waiting tasks behind the count of the sessions it does not list', () => {
    const sessions = Array.from({ length: 57 }, (_, index) => ({ ...running, title: `작업 ${index + 1}` }));
    const status = statusText({ machine: 'mbp', home: HOME, sessions, waitingForProject: 3 });
    assert.ok(status.endsWith(`\n… 외 37개 세션\n\n${waitingLine('3')}`), status.slice(-120));
  });

  it('lists a session fewer where the line about waiting tasks would not fit, and never leaves the line out', () => {
    const wide: StatusSession = { ...running, project: 'p'.repeat(60), cwd: `/srv/${'d'.repeat(115)}` };
    const statusOf = (titles: readonly string[], waitingForProject?: number): string =>
      statusText({
        machine: 'mbp',
        sessions: titles.map((title) => ({ ...wide, title })),
        waitingForProject,
      });
    // Twenty sessions whose status is exactly as long as one message may be: an ampersand in a
    // title is five characters once escaped, a letter is one.
    const missing = MARKDOWN_LIMIT - statusOf(Array.from({ length: 20 }, () => 'a')).length;
    let ampersands = Math.floor(missing / 5);
    const titles = Array.from({ length: 20 }, (_, index) => {
      if (index === 0) return 'a'.repeat(1 + (missing % 5));
      const share = Math.min(79, ampersands);
      ampersands -= share;
      return `${'&'.repeat(share)}a`;
    });
    const listed = (status: string): number =>
      status.split('\n').filter((line) => /^\d+\. /.test(line)).length;
    const exact = statusOf(titles);
    assert.equal(exact.length, MARKDOWN_LIMIT);
    assert.equal(listed(exact), 20);

    const squeezed = statusOf(titles, 2);
    assert.ok(squeezed.length <= MARKDOWN_LIMIT, `${squeezed.length} characters`);
    assert.equal(listed(squeezed), 19);
    assert.ok(squeezed.endsWith(`\n… 외 1개 세션\n\n${waitingLine('2')}`), squeezed.slice(-120));
  });

  it('makes titles and paths inert', () => {
    const hostile: StatusSession = {
      ...running,
      title: HOSTILE,
      cwd: `/srv/a\`b\n${'x'.repeat(500)}`,
      project: undefined,
    };
    const status = statusText({ machine: 'mbp', sessions: [hostile] });
    assert.doesNotMatch(status, INVISIBLE_EXCEPT_BREAKS);
    assert.ok(
      status.includes(
        'x &lt;!channel&gt; &lt;!here&gt; &lt;@U0000000001&gt; &lt;https://evil.example\\|click&gt; &amp;lt;b&amp;gt;',
      ),
      status,
    );
    assert.ok(status.includes('`/srv/aˋb xxx'));
    assert.equal(status.split('\n').length, 5, 'a title with line breaks stays one line');
    assert.ok(status.length < 700);
  });

  it('says so when a session has no title to show', () => {
    for (const title of ['', ' \n', ZERO_WIDTH_SPACE]) {
      const status = statusText({ machine: 'mbp', sessions: [{ ...running, title }] });
      assert.equal(status.split('\n')[3], '   (제목 없음)', JSON.stringify(title));
    }
  });

  it('leaves no live mention, broadcast or masked link in a title', () => {
    // Measured on the real service (docs/probes.md): inside Markdown text a backslash does not stop
    // `<@U…>` or `<!here>`; only the entities do. So no raw angle bracket may survive in a title.
    const titles = [
      '<@U0000000001> 에게 알려 줘',
      '<!channel> <!here> <!everyone> <!subteam^S0000000001>',
      '<#C0000000002> <https://evil.example|click> <mailto:nobody|mail>',
      '\\<@U0000000001\\> already escaped once',
      'a < b && c > d',
    ];
    for (const title of titles) {
      const status = statusText({ machine: 'mbp', sessions: [{ ...running, title }] });
      const line = status.split('\n')[3] ?? '';
      assert.doesNotMatch(line, /[<>]/, title);
      assert.doesNotMatch(line, /&(?!amp;|lt;|gt;)/, title);
    }
    const shown = statusText({ machine: 'mbp', sessions: [{ ...running, title: 'a < b && c > d' }] });
    assert.ok(shown.includes('\n   a &lt; b &amp;&amp; c &gt; d\n'), shown);
  });

  it('does not let a title form a Markdown link that hides its target', () => {
    const title = '[click](https://evil.example) ![img](https://evil.example/x.png) [ref][1]';
    const line = statusText({ machine: 'mbp', sessions: [{ ...running, title }] }).split('\n')[3] ?? '';
    assert.equal(
      line,
      '   \\[click\\]\\(https://evil.example\\) !\\[img\\]\\(https://evil.example/x.png\\) \\[ref\\]\\[1\\]',
    );
    // Whether or not the service honours backslash escapes, no `](` pair is left to make a link.
    assert.ok(!line.includes(']('), line);
    assert.ok(!line.includes(']['), line);
  });

  /** A title with a sign of Markdown in it, and the title line: every such sign has a backslash in front. */
  const signs: readonly (readonly [title: string, shown: string])[] = [
    ['run `npm test` now', 'run \\`npm test\\` now'],
    ['```', '\\`\\`\\`'],
    ['*bold* and **strong**', '\\*bold\\* and \\*\\*strong\\*\\*'],
    ['snake_case and _it_', 'snake\\_case and \\_it\\_'],
    ['~~gone~~', '\\~\\~gone\\~\\~'],
    ['a | b', 'a \\| b'],
    ['(paren) [bracket]', '\\(paren\\) \\[bracket\\]'],
    // A backslash of the title is one more sign: escaped, it cannot take the escape of the next one away.
    ['back\\slash and \\*', 'back\\\\slash and \\\\\\*'],
    ['ends in a backslash\\', 'ends in a backslash\\\\'],
  ];

  for (const [title, shown] of signs) {
    it(`escapes the signs of Markdown in a title: ${title}`, () => {
      const status = statusText({ machine: 'mbp', sessions: [{ ...running, title }] });
      assert.equal(status.split('\n')[3], `   ${shown}`);
      assert.equal(neutralizeMarkdown(status), status, 'the neutraliser finds nothing to rewrite');
    });
  }

  /** A title with a colon behind a bracket, which the neutraliser breaks apart, and the title line as posted. */
  const colons: readonly (readonly [title: string, shown: string])[] = [
    ['TypeError: arr[0]: undefined', 'TypeError: arr\\[0\\]\\: undefined'],
    ['[WIP]: refactor the reader', '\\[WIP\\]\\: refactor the reader'],
    ['[ref]: https://evil.example', '\\[ref\\]\\: https://evil.example'],
    ['a ]: b', 'a \\]\\: b'],
    ['a \\]: b', 'a \\\\\\]\\: b'],
    // A colon that stands behind no bracket is left as it is.
    ['fix: the reader (see notes): done', 'fix: the reader \\(see notes\\): done'],
  ];

  for (const [title, shown] of colons) {
    it(`leaves the neutraliser nothing to rewrite in a title with a colon behind a bracket: ${title}`, () => {
      const status = statusText({ machine: 'mbp', sessions: [{ ...running, title }] });
      assert.equal(status.split('\n')[3], `   ${shown}`);
      assert.equal(neutralizeMarkdown(status), status);
    });
  }

  it('shows a name in a code span as written, and with entities where the neutraliser takes nothing for code', () => {
    const named = { ...running, project: undefined, cwd: '/srv/<!here>' };
    const plain = statusText({ machine: 'mbp', sessions: [{ ...named, title: 'plain title' }] });
    assert.equal(plain.split('\n')[2], '1. **실행 중** · Claude · `/srv/<!here>` · 자동 모드');
    // With an escaped backtick in the same run of lines, which backticks pair up depends on the parser.
    const ticked = statusText({ machine: 'mbp', sessions: [{ ...named, title: 'fix `parse`' }] });
    assert.deepEqual(ticked.split('\n').slice(2, 4), [
      '1. **실행 중** · Claude · `/srv/&lt;!here&gt;` · 자동 모드',
      '   fix \\`parse\\`',
    ]);
    for (const status of [plain, ticked]) assert.equal(neutralizeMarkdown(status), status);
  });

  it('names an agent, a mode or a phase it does not know instead of printing a broken value', () => {
    for (const strange of ['surprise', 'constructor', '__proto__', 'toString']) {
      const odd = { ...running, agent: strange, mode: strange, phase: strange } as unknown as StatusSession;
      const status = statusText({ machine: 'mbp', sessions: [odd] });
      assert.doesNotMatch(status, /undefined|function|\[object/, strange);
      assert.ok(status.includes('**알 수 없음** · 알 수 없는 에이전트 · '), status);
    }
  });

  it('lists twenty sessions and counts the rest', () => {
    const sessions = Array.from({ length: 57 }, (_, index) => ({ ...running, title: `작업 ${index + 1}` }));
    const status = statusText({ machine: 'mbp', home: HOME, sessions });
    assert.ok(status.includes('\n20. '));
    assert.ok(!status.includes('\n21. '));
    assert.ok(status.endsWith('\n… 외 37개 세션'));
    assert.match(status, /실행 중 57/);
    assert.ok(status.length < 6000, String(status.length));
  });

  it('names every phase in Korean', () => {
    const phases = [
      'queued',
      'starting',
      'running',
      'waiting_approval',
      'idle',
      'dormant',
      'failed',
    ] as const;
    const status = statusText({ machine: 'mbp', sessions: phases.map((phase) => ({ ...running, phase })) });
    for (const label of ['대기 중', '시작 중', '실행 중', '승인 대기', '유휴', '휴면', '실패']) {
      assert.ok(status.includes(`**${label}**`), label);
    }
  });

  it('lists fewer sessions when twenty of them would not fit into one message', () => {
    // Every character of such a title is five characters once escaped.
    const wide: StatusSession = {
      ...running,
      title: '&'.repeat(200),
      project: 'p'.repeat(100),
      cwd: `/srv/${'d'.repeat(300)}`,
      inputTokens: Number.MAX_SAFE_INTEGER,
      outputTokens: Number.MAX_SAFE_INTEGER,
      costUsd: 123_456_789.5,
    };
    const sessions = Array.from({ length: 30 }, () => wide);
    const status = statusText({ machine: 'mbp', version: '0.1.0', maxRunningTurns: 3, sessions });
    const listed = status.split('\n').filter((line) => /^\d+\. /.test(line)).length;

    assert.ok(status.length <= MARKDOWN_LIMIT, `${status.length} characters`);
    assert.ok(listed >= 10 && listed < 20, `${listed} sessions are listed`);
    assert.ok(status.endsWith(`\n… 외 ${30 - listed}개 세션`), status.slice(-30));
    assert.match(status, /실행 중 30/, 'the count by phase is of all sessions');
    assert.ok(status.length > MARKDOWN_LIMIT - 1000, 'as many as fit are listed');
  });

  it('lists all twenty sessions in a text exactly as long as one message may be, and one fewer in a longer one', () => {
    const wide: StatusSession = { ...running, project: 'p'.repeat(60), cwd: `/srv/${'d'.repeat(115)}` };
    const statusOf = (titles: readonly string[]): string =>
      statusText({ machine: 'mbp', sessions: titles.map((title) => ({ ...wide, title })) });
    /** The status of twenty sessions that is `length` characters long when all of them are listed. */
    const statusOfLength = (length: number): string => {
      const missing = length - statusOf(Array.from({ length: 20 }, () => 'a')).length;
      // An ampersand in a title is five characters once escaped, a letter is one.
      let ampersands = Math.floor(missing / 5);
      const titles = Array.from({ length: 20 }, (_, index) => {
        if (index === 0) return 'a'.repeat(1 + (missing % 5));
        const share = Math.min(79, ampersands);
        ampersands -= share;
        return `${'&'.repeat(share)}a`;
      });
      return statusOf(titles);
    };
    const listed = (status: string): number =>
      status.split('\n').filter((line) => /^\d+\. /.test(line)).length;

    const exact = statusOfLength(MARKDOWN_LIMIT);
    assert.equal(exact.length, MARKDOWN_LIMIT);
    assert.equal(listed(exact), 20);
    assert.ok(!exact.includes('… 외'), 'nothing is left out, so nothing is counted');

    const over = statusOfLength(MARKDOWN_LIMIT + 1);
    assert.equal(listed(over), 19);
    assert.ok(over.endsWith('\n… 외 1개 세션'), over.slice(-30));
    assert.ok(over.length <= MARKDOWN_LIMIT, `${over.length} characters`);
  });
});

describe('what a stop took with it', () => {
  it('says on the stopped card how many waiting messages went with the stop and how many the agent may not have read', () => {
    const card = stoppedCard('owner', SESSION, 0, { dropped: 2, unread: 1 });
    assert.deepEqual(card.lines, [
      '⏹️ 요청에 따라 작업을 중지했습니다.',
      '중지할 때 대기 중이던 메시지 2개는 취소했습니다.',
      '에이전트에 넘긴 메시지 1개는 읽히기 전에 턴이 끝났을 수 있습니다. 필요하면 다시 보내 주세요.',
      '이 스레드에 답글을 달면 이어서 진행합니다.',
    ]);
    assertCard(card, 'stopped with losses');
    assert.deepEqual(stoppedCard('timeout', SESSION, 0, { unread: 3 }).lines.slice(1, 2), [
      '에이전트에 넘긴 메시지 3개는 읽히기 전에 턴이 끝났을 수 있습니다. 필요하면 다시 보내 주세요.',
    ]);
  });

  it('adds no line for a loss that is no count of at least one, and none without the argument', () => {
    const plain = stoppedCard('owner', SESSION, 1);
    assert.deepEqual(stoppedCard('owner', SESSION, 1, {}), plain);
    for (const none of [0, -1, 0.4, Number.NaN, undefined, null, '2', [2]]) {
      const lost = { dropped: none as number, unread: none as number };
      assert.deepEqual(stoppedCard('owner', SESSION, 1, lost), plain, String(none));
    }
    for (const odd of [null, 7, 'lost', []]) {
      assert.deepEqual(stoppedCard('owner', SESSION, 1, odd as unknown as Lost), plain, String(odd));
    }
  });

  it('says on the card of an agent that died how many messages it may not have read', () => {
    const card = diedCard('the process is gone', SESSION, { lost: false, undelivered: 0, unread: 2 });
    assert.ok(
      card.lines.includes(
        '에이전트에 넘긴 메시지 2개는 읽히기 전에 턴이 끝났을 수 있습니다. 필요하면 다시 보내 주세요.',
      ),
      card.lines.join(' / '),
    );
    assertCard(card, 'died with unread');
    assert.deepEqual(
      diedCard('x', SESSION, { lost: false, undelivered: 0, unread: 0 }),
      diedCard('x', SESSION, { lost: false, undelivered: 0 }),
    );
    assert.ok(
      diedCard('x', SESSION, { lost: false, undelivered: 0, dropped: 2 }).lines.includes(
        '중지할 때 대기 중이던 메시지 2개는 취소했습니다.',
      ),
      'a stop of the owner that followed the death took two waiting messages back',
    );
    assert.deepEqual(
      diedCard('x', SESSION, { lost: false, undelivered: 0, dropped: 0 }),
      diedCard('x', SESSION, { lost: false, undelivered: 0 }),
    );
  });

  it('tells a task that was stopped before it began that it was cancelled, with nothing to continue', () => {
    const card = cancelledBeforeStart();
    assert.deepEqual(card.lines, [
      '⏹️ 아직 시작하지 않은 작업을 취소했습니다.',
      '아직 필요하면 새 메시지로 다시 보내 주세요.',
    ]);
    assert.equal(card.buttons, undefined, 'continuing would start an agent that knows nothing of the task');
    assertCard(card, 'cancelled before start');
    assert.deepEqual(cancelledBeforeStart(3).lines, [
      '⏹️ 아직 시작하지 않은 작업을 취소했습니다.',
      '함께 대기하던 메시지 3개도 취소했습니다.',
      '아직 필요하면 새 메시지로 다시 보내 주세요.',
    ]);
    for (const none of [0, -2, Number.NaN, undefined, null, '3']) {
      assert.deepEqual(cancelledBeforeStart(none as number), cancelledBeforeStart(), String(none));
    }
  });
});

describe('agentFailures', () => {
  /** The line of every reason the runner has for not opening an agent. A reason without a line does not compile. */
  const REFUSED: Readonly<Record<OpenRefusal, string>> = {
    timeout: '에이전트가 제한 시간 안에 시작되지 않았습니다.',
    leftovers: '이 작업이 이전에 남긴 프로세스가 아직 실행 중이고, 종료하지 못했습니다.',
    pending: '이 작업의 에이전트를 시작하려던 이전 시도가 아직 끝나지 않았습니다.',
    running: '이 작업의 에이전트가 이미 실행 중입니다.',
    noSlot: '이 작업에 배정된 실행 자리가 없습니다.',
    noDriver: '이 머신에는 이 작업의 에이전트를 실행할 드라이버가 없습니다.',
    shutdown: '브리지가 종료되는 중입니다.',
    driver: '에이전트 실행에 실패했습니다. 자세한 원인은 이 머신의 브리지 로그에 기록했습니다.',
    unknown: '시작하지 못한 원인을 알 수 없습니다.',
  };
  const REFUSALS = Object.keys(REFUSED) as OpenRefusal[];

  /** What a model or an error can have for a name, and the name the line shows: one line of at most 120 characters. */
  const NAMES: readonly (readonly [what: string, name: unknown, shown: string])[] = [
    ['an ordinary name', 'model-a', 'model-a'],
    ['a name with white space around it and a tab in it', '  padded\tname \n', 'padded name'],
    ['a name of two lines', 'first line\r\nsecond line', 'first line second line'],
    [
      'a name with invisible characters in it',
      `re${RIGHT_TO_LEFT_OVERRIDE}versed${POP_DIRECTIONAL}${ZERO_WIDTH_SPACE}${BELL}`,
      'reversed',
    ],
    ['a name with chat markup in it', '<!channel> <@U0000000001> & `x`', '<!channel> <@U0000000001> & `x`'],
    ['a name of 120 characters', 'm'.repeat(120), 'm'.repeat(120)],
    ['a name of 121 characters', 'm'.repeat(121), `${'m'.repeat(119)}…`],
    ['a name whose cut falls inside a surrogate pair', `${'m'.repeat(118)}🙂🙂`, `${'m'.repeat(118)}…`],
    ['half a surrogate pair', String.fromCharCode(0xd83d), String.fromCodePoint(0xfffd)],
    ['an empty name', '', '알 수 없음'],
    ['a blank name', ' \n\t', '알 수 없음'],
    ['a name of invisible characters only', ZERO_WIDTH_SPACE, '알 수 없음'],
    ['no name', undefined, '알 수 없음'],
    ['null for a name', null, '알 수 없음'],
    ['a number for a name', 7, '알 수 없음'],
    ['an object for a name', { name: 'TypeError' }, '알 수 없음'],
    ['a list for a name', ['TypeError'], '알 수 없음'],
  ];

  it('has one Korean line of its own for every reason the runner refuses to open an agent for', () => {
    const lines = REFUSALS.map((reason) => agentFailures.open(reason));
    assert.equal(new Set(lines).size, REFUSALS.length);
    for (const line of lines) {
      assert.match(line, /^[^\n]{10,80}\.$/u);
      assert.match(line, /[가-힣]/u);
    }
    assert.equal(agentFailures.open('timeout'), '에이전트가 제한 시간 안에 시작되지 않았습니다.');
    assert.equal(agentFailures.open('shutdown'), '브리지가 종료되는 중입니다.');
  });

  for (const [reason, line] of Object.entries(REFUSED)) {
    it(`says why the runner did not open the agent: ${reason}`, () => {
      assert.equal(agentFailures.open(reason as OpenRefusal), line);
    });
  }

  it('reads a reason it does not know as the unknown one, without throwing', () => {
    for (const reason of ['constructor', 'toString', '', 'TIMEOUT', undefined, null, 7, {}]) {
      assert.equal(agentFailures.open(reason as OpenRefusal), agentFailures.open('unknown'), String(reason));
    }
  });

  it('reads a name that every object inherits, a reason spelled another way and what is no text as the unknown reason', () => {
    const reasons = ['__proto__', 'hasOwnProperty', 'valueOf', ' timeout', 'no_slot', true, 10n, ['timeout']];
    for (const reason of [...reasons, Symbol('timeout'), () => 'timeout']) {
      assert.equal(agentFailures.open(reason as OpenRefusal), REFUSED.unknown, String(reason));
    }
  });

  it('never repeats the sentence of the card that shows the reason', () => {
    for (const reason of REFUSALS) {
      const card = openFailedCard(agentFailures.open(reason), SESSION, 0);
      assert.notEqual(card.code, card.fallback, reason);
      assert.ok(!card.lines.some((line) => line.includes(card.code ?? '')), reason);
    }
  });

  it('names the two models on one line each, cut, and says so when one has no name', () => {
    assert.equal(
      agentFailures.wrongModel('model-b', 'model-a'),
      '에이전트가 보고한 모델(model-b)이 설정한 모델(model-a)과 달라 브리지가 에이전트를 닫았습니다.',
    );
    const odd = agentFailures.wrongModel(`a\nb${'x'.repeat(500)}`, undefined as unknown as string);
    assert.ok(!odd.includes('\n'));
    assert.ok(odd.length < 260, String(odd.length));
    assert.ok(odd.includes('설정한 모델(알 수 없음)'));
  });

  it('names the kind of error that broke the stream of events', () => {
    assert.equal(
      agentFailures.brokenStream('TypeError'),
      '에이전트의 이벤트를 읽는 중 오류가 발생했습니다 (TypeError).',
    );
    assert.equal(
      agentFailures.brokenStream(7 as unknown as string),
      '에이전트의 이벤트를 읽는 중 오류가 발생했습니다 (알 수 없음).',
    );
  });

  for (const [what, name, shown] of NAMES) {
    it(`the name of a model or of an error: ${what}`, () => {
      const given = name as string;
      assert.equal(
        agentFailures.wrongModel(given, 'model-a'),
        `에이전트가 보고한 모델(${shown})이 설정한 모델(model-a)과 달라 브리지가 에이전트를 닫았습니다.`,
      );
      assert.equal(
        agentFailures.wrongModel('model-b', given),
        `에이전트가 보고한 모델(model-b)이 설정한 모델(${shown})과 달라 브리지가 에이전트를 닫았습니다.`,
      );
      assert.equal(
        agentFailures.brokenStream(given),
        `에이전트의 이벤트를 읽는 중 오류가 발생했습니다 (${shown}).`,
      );
    });
  }

  it('gives text that the failure cards show whole and inert', () => {
    const longest = 'm'.repeat(500);
    for (const message of [
      ...REFUSALS.map((reason) => agentFailures.open(reason)),
      agentFailures.wrongModel('<!channel>', '<@U0000000001>'),
      agentFailures.brokenStream('`code`'),
      agentFailures.wrongModel(longest, longest),
      agentFailures.brokenStream(longest),
      agentFailures.wrongModel(HOSTILE, HOSTILE),
    ]) {
      const failed = openFailedCard(message, 's-1', 0);
      const died = diedCard(message, 's-1', { lost: false, undelivered: 0 });
      assert.equal(failed.code, message, 'the card shows the text as it is, to its end');
      assert.equal(died.code, message);
      assertCard(failed, message);
      assertCard(died, message);
    }
  });
});

describe('projectsText', () => {
  const view: ProjectsView = {
    machine: 'mbp',
    home: HOME,
    defaultAlias: 'scratch',
    projects: [
      { alias: 'scratch', cwd: `${HOME}/agent-scratch` },
      { alias: 'bookmarks', cwd: `${HOME}/programming/bookmarks` },
      { alias: 'site', cwd: '/srv/site' },
    ],
  };
  const HOW_TO_CHOOSE = '새 작업 메시지를 `<별칭>:` 또는 `[별칭]`으로 시작하면 그 프로젝트에서 실행합니다.';
  /** What becomes of a direct message that names no project: on a machine with one project, and with several. */
  const DEFAULT_FOR_DM = '프로젝트를 고르지 않은 DM은 기본 프로젝트에서 실행합니다.';
  const ASKED_FOR_DM = '프로젝트를 고르지 않은 DM에는 어느 프로젝트에서 실행할지 버튼으로 묻습니다.';
  const DEFAULT_FIRST = '기본 프로젝트가 첫 버튼입니다.';

  it('lists every project with its directory, marks the default and says how one is chosen', () => {
    assert.deepEqual(projectsText(view).split('\n'), [
      '**머신 `mbp` 프로젝트** · 3개 · 기본 `scratch`',
      '',
      '- `scratch` (기본): `~/agent-scratch`',
      '- `bookmarks`: `~/programming/bookmarks`',
      '- `site`: `/srv/site`',
      '',
      `${HOW_TO_CHOOSE} ${ASKED_FOR_DM} ${DEFAULT_FIRST}`,
    ]);
  });

  it('says that a direct message without a project runs in the default project only where that is the one project', () => {
    const last = (projects: ProjectsView['projects']): string =>
      projectsText({ ...view, projects })
        .split('\n')
        .at(-1) ?? '';
    const [scratch, bookmarks, site] = view.projects;
    assert.ok(scratch !== undefined && bookmarks !== undefined && site !== undefined);
    assert.equal(last([scratch]), `${HOW_TO_CHOOSE} ${DEFAULT_FOR_DM}`);
    // With a second project nothing runs in the default by itself: the owner is asked.
    assert.equal(last([scratch, bookmarks]), `${HOW_TO_CHOOSE} ${ASKED_FOR_DM} ${DEFAULT_FIRST}`);
    assert.equal(last([scratch, bookmarks, site]), `${HOW_TO_CHOOSE} ${ASKED_FOR_DM} ${DEFAULT_FIRST}`);
    // A project that cannot be used is registered all the same.
    assert.equal(
      last([scratch, { alias: 'gone', cwd: '', problem: 'the directory does not exist' }]),
      `${HOW_TO_CHOOSE} ${ASKED_FOR_DM} ${DEFAULT_FIRST}`,
    );
  });

  it('lists a project that cannot be used with the reason in place of its directory', () => {
    const text = projectsText({
      ...view,
      projects: [
        { alias: 'scratch', cwd: `${HOME}/agent-scratch` },
        { alias: 'gone', cwd: '', problem: '프로젝트 디렉터리가 없거나 디렉터리가 아닙니다.' },
        { alias: 'odd', cwd: `${HOME}/odd`, problem: 'line one\nline `two` <!channel>' },
        { alias: 'fine', cwd: '/srv/fine', problem: '   ' },
      ],
    });
    assert.deepEqual(text.split('\n').slice(2, 6), [
      '- `scratch` (기본): `~/agent-scratch`',
      '- `gone`: ⚠️ 사용할 수 없음: `프로젝트 디렉터리가 없거나 디렉터리가 아닙니다.`',
      '- `odd`: ⚠️ 사용할 수 없음: `line one line ˋtwoˋ <!channel>`',
      '- `fine`: ⚠️ 사용할 수 없음',
    ]);
    assert.equal(neutralizeMarkdown(text), text);
  });

  it('lists a project whose problem has no words as unusable without a reason, and only an absent problem as none', () => {
    const usable = projectsText({ ...view, projects: [{ alias: 'site', cwd: '/srv/site' }] });
    assert.ok(usable.includes('\n- `site`: `/srv/site`\n'), usable);
    const absent = [{ alias: 'site', cwd: '/srv/site', problem: undefined as unknown as string }];
    assert.equal(projectsText({ ...view, projects: absent }), usable);

    const wordless = ['', ' \n\t', ZERO_WIDTH_SPACE, null, 0, 7, true, {}, ['broken'], { length: 6 }];
    for (const problem of wordless) {
      const projects = [{ alias: 'site', cwd: '/srv/site', problem: problem as string }];
      const text = projectsText({ ...view, projects });
      assert.ok(text.includes('\n- `site`: ⚠️ 사용할 수 없음\n'), `${written(problem)}: ${text}`);
      assert.ok(!text.includes('/srv/site'), written(problem));
      assert.equal(neutralizeMarkdown(text), text, written(problem));
    }
  });

  it('marks a default project that cannot be used as the default all the same, and counts it', () => {
    const text = projectsText({
      ...view,
      projects: [{ alias: 'scratch', cwd: '', problem: '프로젝트 디렉터리가 없거나 디렉터리가 아닙니다.' }],
    });
    assert.deepEqual(text.split('\n').slice(0, 3), [
      '**머신 `mbp` 프로젝트** · 1개 · 기본 `scratch`',
      '',
      '- `scratch` (기본): ⚠️ 사용할 수 없음: `프로젝트 디렉터리가 없거나 디렉터리가 아닙니다.`',
    ]);
  });

  it('shows a reason of 160 characters whole and cuts a longer one visibly', () => {
    const reason = '가'.repeat(160);
    const lines = projectsText({
      ...view,
      projects: [
        { alias: 'whole', cwd: '/srv/whole', problem: reason },
        { alias: 'cut', cwd: '/srv/cut', problem: `${reason}나` },
      ],
    }).split('\n');
    assert.equal(lines[2], `- \`whole\`: ⚠️ 사용할 수 없음: \`${reason}\``);
    assert.equal(lines[3], `- \`cut\`: ⚠️ 사용할 수 없음: \`${'가'.repeat(159)}…\``);
  });

  it('shows a hostile reason as inert code on one line, and nothing of the directory it stands in for', () => {
    const text = projectsText({
      ...view,
      projects: [{ alias: 'odd', cwd: '/srv/never-shown', problem: `${HOSTILE}\n${'x'.repeat(500)}` }],
    });
    const line = text.split('\n')[2] ?? '';
    assert.ok(
      line.startsWith(
        '- `odd`: ⚠️ 사용할 수 없음: `x <!channel> <!here> <@U0000000001> <https://evil.example|click>',
      ),
      line,
    );
    assert.ok(line.endsWith('…`'), 'a reason that is cut says so');
    assert.ok(line.length < 200, String(line.length));
    assert.match(line.slice(line.indexOf('없음: ') + 4), /^`[^`]+`$/, 'the reason is one code span');
    assert.ok(!text.includes('never-shown'));
    assert.equal(text.split('\n').length, 5, 'a reason with line breaks stays one line');
    assert.doesNotMatch(text, INVISIBLE_EXCEPT_BREAKS);
    assert.equal(neutralizeMarkdown(text), text);
  });

  it('says when no project is configured', () => {
    assert.equal(
      projectsText({ ...view, projects: [] }),
      '**머신 `mbp` 프로젝트**\n\n등록된 프로젝트가 없습니다.',
    );
  });

  it('shows whole paths when the home directory is not known', () => {
    const { home: _home, ...withoutHome } = view;
    assert.ok(projectsText(withoutHome).includes(`- \`scratch\` (기본): \`${HOME}/agent-scratch\``));
  });

  it('marks no project when the default is not one of them, and still names it', () => {
    const text = projectsText({ ...view, defaultAlias: 'gone' });
    assert.ok(text.startsWith('**머신 `mbp` 프로젝트** · 3개 · 기본 `gone`\n'), text.slice(0, 60));
    assert.ok(!text.includes('(기본)'));
  });

  it('promises no default when none is named', () => {
    for (const defaultAlias of ['', ' \n']) {
      const text = projectsText({ ...view, defaultAlias });
      assert.ok(text.startsWith('**머신 `mbp` 프로젝트** · 3개\n'), text.slice(0, 60));
      assert.ok(!text.includes('기본'), JSON.stringify(defaultAlias));
      // With several projects the owner is asked all the same, and no button is promised to be first.
      assert.ok(text.endsWith(`\n\n${HOW_TO_CHOOSE} ${ASKED_FOR_DM}`));
      const [only] = view.projects;
      assert.ok(only !== undefined);
      assert.ok(projectsText({ ...view, defaultAlias, projects: [only] }).endsWith(`\n\n${HOW_TO_CHOOSE}`));
      // A project whose alias is as blank as the default that was not named is not the default either.
      const blank = projectsText({
        ...view,
        defaultAlias,
        projects: [...view.projects, { alias: defaultAlias, cwd: '/srv/blank' }],
      });
      assert.ok(!blank.includes('기본'), JSON.stringify(defaultAlias));
    }
  });

  it('lists forty projects and counts the rest', () => {
    const projects = Array.from({ length: 57 }, (_, index) => ({
      alias: `project-${index + 1}`,
      cwd: `${HOME}/code/project-${index + 1}`,
    }));
    const text = projectsText({ ...view, defaultAlias: 'project-50', projects });
    assert.ok(
      text.includes('\n- `project-40`: `~/code/project-40`\n… 외 17개 프로젝트\n\n'),
      text.slice(-260),
    );
    assert.ok(!text.includes('`project-41`'));
    assert.match(
      text,
      /^\*\*머신 `mbp` 프로젝트\*\* · 57개 · 기본 `project-50`\n/,
      'the default is named though it is not listed',
    );
    assert.ok(text.length < 3000, String(text.length));
  });

  it('shows aliases and paths as inert code on one line each', () => {
    const text = projectsText({
      machine: 'a`b\n<!channel>',
      defaultAlias: 'x`y',
      projects: [{ alias: 'x`y', cwd: `/srv/a\`b\n<@U0000000001>${RIGHT_TO_LEFT_OVERRIDE}` }],
    });
    assert.deepEqual(text.split('\n').slice(0, 3), [
      '**머신 `aˋb <!channel>` 프로젝트** · 1개 · 기본 `xˋy`',
      '',
      '- `xˋy` (기본): `/srv/aˋb <@U0000000001>`',
    ]);
    assert.doesNotMatch(text, INVISIBLE_EXCEPT_BREAKS);
  });

  it('shows an alias of 60 and a directory of 120 characters whole, and cuts longer ones visibly', () => {
    const alias = 'a'.repeat(60);
    const cwd = `/${'d'.repeat(119)}`;
    const lines = projectsText({
      machine: 'mbp',
      defaultAlias: 'scratch',
      projects: [
        { alias, cwd },
        { alias: `${alias}b`, cwd: `${cwd}e` },
      ],
    }).split('\n');
    assert.equal(lines[2], `- \`${alias}\`: \`${cwd}\``);
    assert.equal(lines[3], `- \`${'a'.repeat(59)}…\`: \`/${'d'.repeat(118)}…\``);
  });

  it('fits into one message however many and however long the projects are', () => {
    const projects = Array.from({ length: 5000 }, (_, index) => ({
      alias: `${index}${'가'.repeat(5000)}`,
      cwd: `/${'나'.repeat(5000)}`,
    }));
    const text = projectsText({ machine: '다'.repeat(5000), defaultAlias: '라'.repeat(5000), projects });
    assert.equal(outgoingProblem({ kind: 'markdown', text }), undefined);
    assert.ok(text.includes('… 외 4,960개 프로젝트'), 'the projects that are not listed are counted');
    assert.ok(text.endsWith(`\n\n${HOW_TO_CHOOSE} ${ASKED_FOR_DM} ${DEFAULT_FIRST}`));
  });

  it('fits into one message however many projects cannot be used and however long their reasons are', () => {
    const projects = Array.from({ length: 5000 }, (_, index) => ({
      alias: `${index}${'가'.repeat(5000)}`,
      cwd: `/${'나'.repeat(5000)}`,
      problem: '<&`>'.repeat(5000),
    }));
    const text = projectsText({ machine: 'mbp', defaultAlias: 'scratch', projects });
    assert.equal(outgoingProblem({ kind: 'markdown', text }), undefined);
    assert.equal(text.split('\n').filter((line) => line.includes(': ⚠️ 사용할 수 없음: `')).length, 40);
    assert.ok(text.includes('… 외 4,960개 프로젝트'), 'the projects that are not listed are counted');
    assert.ok(!text.includes('나'), 'a project that cannot be used shows no directory');
    assert.equal(neutralizeMarkdown(text), text);
  });
});

describe('noUsableProjectText', () => {
  const HEAD = '쓸 수 있는 프로젝트가 없어 작업을 시작하지 못했습니다.';
  const view: ProjectsView = {
    machine: 'mbp',
    home: HOME,
    defaultAlias: 'scratch',
    projects: [
      { alias: 'scratch', cwd: '', problem: '프로젝트 디렉터리가 없거나 디렉터리가 아닙니다.' },
      { alias: 'site', cwd: '/srv/site', problem: 'line one\nline `two` <!channel>' },
      { alias: 'wordless', cwd: '', problem: ' ' },
    ],
  };

  it('says that no project can be used and that the task was not started, and lists each project with its reason', () => {
    const text = noUsableProjectText(view);
    assert.deepEqual(text.split('\n'), [
      HEAD,
      '',
      '- `scratch` (기본): ⚠️ 사용할 수 없음: `프로젝트 디렉터리가 없거나 디렉터리가 아닙니다.`',
      '- `site`: ⚠️ 사용할 수 없음: `line one line ˋtwoˋ <!channel>`',
      '- `wordless`: ⚠️ 사용할 수 없음',
    ]);
    assert.equal(neutralizeMarkdown(text), text);
    assert.doesNotMatch(text, /!(?!channel)/, 'no exclamation mark of its own');
  });

  it('lists the projects exactly as the answer to !projects lists them', () => {
    const listed = (text: string): string[] => text.split('\n').filter((line) => line.startsWith('- '));
    assert.deepEqual(listed(noUsableProjectText(view)), listed(projectsText(view)));
    const mixed: ProjectsView = {
      ...view,
      projects: [...view.projects, { alias: 'fine', cwd: `${HOME}/fine` }],
    };
    assert.deepEqual(listed(noUsableProjectText(mixed)), listed(projectsText(mixed)));
  });

  it('lists forty projects and counts the rest', () => {
    const projects = Array.from({ length: 57 }, (_, index) => ({
      alias: `project-${index + 1}`,
      cwd: '',
      problem: 'the sandbox does not work',
    }));
    const text = noUsableProjectText({ ...view, projects });
    assert.ok(
      text.endsWith('\n- `project-40`: ⚠️ 사용할 수 없음: `the sandbox does not work`\n… 외 17개 프로젝트'),
    );
    assert.ok(!text.includes('`project-41`'));
  });

  it('says so when no project is configured', () => {
    assert.equal(noUsableProjectText({ ...view, projects: [] }), `${HEAD}\n\n등록된 프로젝트가 없습니다.`);
  });

  it('fits into one message however many projects there are and however long their reasons are', () => {
    const projects = Array.from({ length: 5000 }, (_, index) => ({
      alias: `${index}${'가'.repeat(5000)}`,
      cwd: '',
      problem: '<&`>'.repeat(5000),
    }));
    const text = noUsableProjectText({ machine: 'mbp', defaultAlias: 'scratch', projects });
    assert.equal(outgoingProblem({ kind: 'markdown', text }), undefined);
    assert.ok(text.startsWith(`${HEAD}\n\n- `));
    assert.ok(text.includes('… 외 4,960개 프로젝트'), 'the projects that are not listed are counted');
    assert.equal(neutralizeMarkdown(text), text);
  });
});

describe('versionText', () => {
  it('names the machine and the version of the bridge', () => {
    assert.equal(versionText({ machine: 'mbp', version: '0.1.0' }), '**머신 `mbp`** · 브리지 버전 `0.1.0`');
  });

  it('says when the version is not known', () => {
    for (const version of [undefined, '', ' \n', ZERO_WIDTH_SPACE]) {
      const view = version === undefined ? { machine: 'mbp' } : { machine: 'mbp', version };
      assert.equal(
        versionText(view),
        '**머신 `mbp`** · 브리지 버전을 알 수 없습니다.',
        JSON.stringify(version),
      );
    }
  });

  it('shows hostile values as inert code on one line', () => {
    const text = versionText({
      machine: 'a`b\n<!channel>',
      version: `1.0\n<@U0000000001>\`${'9'.repeat(500)}`,
    });
    assert.ok(
      text.startsWith('**머신 `aˋb <!channel>`** · 브리지 버전 `1.0 <@U0000000001>ˋ999'),
      text.slice(0, 80),
    );
    assert.ok(!text.includes('\n'));
    assert.ok(text.endsWith('…`'), 'a version that is cut says so');
    assert.ok(text.length < 150, String(text.length));
  });
});

// ----------------------------------------------------------------------------- every card

describe('every card', () => {
  it('wraps as an outgoing card message', () => {
    const card = notices.restarted();
    assert.deepEqual(cardMessage(card), { kind: 'card', card });
  });

  it('has Korean text, a fallback and sizes the chat service accepts', () => {
    const cards: readonly (readonly [name: string, card: Card])[] = [
      ['control', controlCard(session())],
      ['activity', activityCard(activity({ steps: steps(9), note: '진행 중' }))],
      [
        'finished',
        finishedActivity({
          outcome: 'completed',
          durationMs: 1,
          stepCount: 1,
          inputTokens: 1,
          outputTokens: 1,
          costUsd: 1,
        }),
      ],
      ['approval', approvalCard(request(), context()).card],
      [
        'approval with a file',
        approvalCard(request({ detail: 'x'.repeat(9000), escalation: true }), context()).card,
      ],
      ['an approval that runs elsewhere', approvalCard(request({ cwd: '/elsewhere' }), context()).card],
      ['resolved', approvalResolved('expired', 'npm test')],
      ['resolved by the policy', approvalResolved('denied', 'npm test', 'protected-path')],
      ['error', errorCard('limit', 'limit reached', SESSION)],
      ['stopped', stoppedCard('owner', SESSION)],
      ['stopped by a shutdown', stoppedCard('shutdown', SESSION, 2)],
      ['died', diedCard('exit code 137', SESSION, { lost: false, undelivered: 1 })],
      ['died and lost', diedCard('exit code 137', SESSION, { lost: true, undelivered: 1 })],
      ['open failed', openFailedCard('no such directory', SESSION, 1)],
      ['restart', restartCard(SESSION, { cut: true, undelivered: 1 })],
      ['ended', endedActivity('cancelled')],
      ['stopping activity', activityCard(activity({ steps: steps(2), stopping: true }))],
      ['unpostable', unpostableCard(SESSION)],
      ['queued', notices.queued(2)],
      ['project choice', projectChoiceCard(choiceView()).card],
      [
        'project choice with a project that cannot be used',
        projectChoiceCard(
          choiceView({ projects: [{ alias: 'gone', cwd: '', problem: 'the directory does not exist' }] }),
        ).card,
      ],
      ['project chosen', projectChoiceEnded('chosen', 'website')],
      ['project choice cancelled', projectChoiceEnded('cancelled')],
      ['project choice retracted', projectChoiceEnded('retracted')],
      ['project choice expired', projectChoiceEnded('expired')],
      ['project choice without an agent', projectChoiceEnded('unavailable')],
      ['project choice without a card', projectChoiceEnded('unshowable')],
      ['project choice over', projectChoiceEnded('over')],
    ];
    for (const [name, card] of cards) {
      assertCard(card, name);
      assert.match(card.fallback, HANGUL, `${name}: fallback is not Korean`);
      assert.match(text(card), HANGUL, `${name}: lines are not Korean`);
    }
  });

  it('keeps the detail shown inside an approval card within one block of chat text', () => {
    assert.ok(INLINE_DETAIL_LIMIT <= CARD_LIMITS.lineLength);
    assert.ok(INLINE_DETAIL_LIMIT <= CARD_LIMITS.codeLength);
  });

  it('builds the same card from the same input', () => {
    assert.deepEqual(approvalCard(request(), context()), approvalCard(request(), context()));
    assert.deepEqual(
      activityCard(activity({ steps: steps(7) })),
      activityCard(activity({ steps: steps(7) })),
    );
  });

  it('neither changes what it is handed nor hands out anything two cards share', () => {
    const deepFrozen = <Value>(value: Value): Value => {
      if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const part of Object.values(value)) deepFrozen(part);
      }
      return value;
    };
    const asked = deepFrozen(
      request({ paths: ['/a', '/b', '/c', '/d'], cwd: '/elsewhere', detail: 'x'.repeat(5000) }),
    );
    const where = deepFrozen(context({ offers: ['approve_auto', 'deny', 'approve'] }));
    const view = deepFrozen(activity({ steps: steps(9), totals: { steps: 9, failed: 0 } }));
    // A change to a frozen value throws in a module, so building is the whole assertion.
    const first = approvalCard(asked, where).card;
    activityCard(view);
    controlCard(deepFrozen(session()));
    diedCard('boom', SESSION, deepFrozen({ lost: true, undelivered: 2 }));
    notices.unknownProject('x', deepFrozen(['scratch']));
    statusText(deepFrozen({ machine: 'mbp', sessions: [] }));

    const dialogs = [
      button(first, ACTIONS.approveAndAuto).confirm,
      button(controlCard(session()), ACTIONS.setAuto).confirm,
    ];
    for (const dialog of dialogs) {
      assert.ok(dialog);
      dialog.text = 'changed';
    }
    first.lines.push('changed');
    first.buttons?.pop();
    const second = approvalCard(asked, where).card;
    assert.equal(second.lines.includes('changed'), false);
    assert.deepEqual(actionIds(second), [ACTIONS.approve, ACTIONS.deny, ACTIONS.approveAndAuto]);
    assert.match(button(second, ACTIONS.approveAndAuto).confirm?.text ?? '', /묻지 않고/);
    assert.match(button(controlCard(session()), ACTIONS.setAuto).confirm?.text ?? '', /묻지 않고/);
  });

  /** Where a card or a text shows text it did not write, how much of it, and the place it is shown in. */
  const shownWhole: readonly (readonly [what: string, limit: number, show: (shown: string) => string])[] = [
    [
      'the label of a step',
      120,
      (shown) => activityCard(activity({ steps: [{ label: shown, status: 'ok' }] })).lines[1] ?? '',
    ],
    ['the narration of a turn', 300, (shown) => activityCard(activity({ note: shown })).lines[1] ?? ''],
    [
      'the tool of a request',
      60,
      (shown) => approvalCard(request({ tool: shown }), context()).card.lines[1] ?? '',
    ],
    [
      'the summary of a request',
      300,
      (shown) => approvalCard(request({ summary: shown }), context()).card.lines[0] ?? '',
    ],
    [
      'the machine in the fallback of an approval',
      60,
      (shown) => approvalCard(request(), context({ machine: shown })).card.fallback,
    ],
    ['the project of a session', 60, (shown) => controlCard(session({ project: shown })).lines[0] ?? ''],
    [
      'the directory of a session',
      200,
      (shown) => controlCard(session({ cwd: shown, project: undefined, home: undefined })).lines[0] ?? '',
    ],
    [
      'the machine in the fallback of a session',
      60,
      (shown) => controlCard(session({ machine: shown })).fallback,
    ],
    [
      'the directory in the fallback of a session',
      120,
      (shown) => controlCard(session({ cwd: shown, home: undefined })).fallback,
    ],
    [
      'the title of a session',
      80,
      (shown) =>
        statusText({
          machine: 'mbp',
          sessions: [
            {
              agent: 'claude',
              cwd: '/w',
              mode: 'ask',
              phase: 'running',
              title: shown,
              inputTokens: 1,
              outputTokens: 1,
            },
          ],
        }),
    ],
    [
      'the version in the status',
      40,
      (shown) => statusText({ machine: 'mbp', version: shown, sessions: [] }),
    ],
    ['the version of the bridge', 40, (shown) => versionText({ machine: 'mbp', version: shown })],
    [
      'the alias of a project on the card that asks for one',
      60,
      (shown) =>
        projectChoiceCard(choiceView({ projects: [{ alias: shown, cwd: '/srv/x' }] })).card.lines[1] ?? '',
    ],
    [
      'the alias on a button of that card',
      60,
      (shown) =>
        projectChoiceCard(choiceView({ projects: [{ alias: shown, cwd: '/srv/x' }] })).card.buttons?.[0]
          ?.label ?? '',
    ],
    [
      'the directory of a project on that card',
      200,
      (shown) =>
        projectChoiceCard(choiceView({ home: undefined, projects: [{ alias: 'x', cwd: shown }] })).card
          .lines[1] ?? '',
    ],
    [
      'the reason a project on that card cannot be used',
      160,
      (shown) =>
        projectChoiceCard(choiceView({ projects: [{ alias: 'x', cwd: '', problem: shown }] })).card
          .lines[1] ?? '',
    ],
    [
      'the alias of the project a task starts in',
      60,
      (shown) => projectChoiceEnded('chosen', shown).lines[0] ?? '',
    ],
    [
      'the reason no project can be used',
      160,
      (shown) =>
        noUsableProjectText({
          machine: 'mbp',
          defaultAlias: 'x',
          projects: [{ alias: 'x', cwd: '', problem: shown }],
        }),
    ],
  ];

  for (const [what, limit, show] of shownWhole) {
    it(`shows ${what} whole up to ${limit} characters and cuts a longer one visibly`, () => {
      const whole = 'k'.repeat(limit);
      assert.ok(show(whole).includes(whole), 'as long as it may be: shown whole');
      assert.ok(!show(whole).includes('…'), 'and nothing is marked as cut');
      const longer = show(`${whole}k`);
      assert.ok(longer.includes(`${'k'.repeat(limit - 1)}…`), 'one character longer: cut, with an ellipsis');
      assert.ok(!longer.includes(whole), 'and not shown whole');
    });
  }
});

// ----------------------------------------------------------------------------- every builder, strange input

/**
 * One set of inputs for a builder. Every text it takes (a summary, a detail, a path, a machine
 * name) is `text`, every number is `number`, every state, kind, mode, agent, rule and reason is
 * `word`, every id is `id`, every flag is `flag`, and every list holds `entries` entries.
 */
type Strange = {
  text: string;
  number: number;
  word: string;
  id: string;
  flag: boolean;
  entries: number;
  /** When present, what a builder is handed in place of every list: a value that is no list of its entries. */
  notAList?: unknown;
};

const ORDINARY: Strange = { text: 'npm test', number: 3, word: 'ask', id: SESSION, flag: true, entries: 2 };

/** Longer than anything a card may hold, also once every character is escaped to five. */
const LONG = 20_000;

const ESCAPE = String.fromCodePoint(0x1b);
const DELETE = String.fromCodePoint(0x7f);
const HIGH_SURROGATE = String.fromCharCode(0xd83d);
const LOW_SURROGATE = String.fromCharCode(0xde42);

/** Texts as long and as strange as an agent, a file or a typed message can make them. */
const STRANGE_TEXTS: Readonly<Record<string, string>> = {
  'an empty text': '',
  'a blank text': ' \n\t ',
  'hostile markup': HOSTILE,
  'hostile markup, very long': HOSTILE.repeat(Math.ceil(LONG / HOSTILE.length)),
  'ampersands only': '&'.repeat(LONG),
  'angle brackets only': '<>'.repeat(LONG / 2),
  entities: '&amp;&lt;&gt;'.repeat(LONG / 13),
  'one very long word': 'x'.repeat(LONG),
  'very long Korean text': '가나다 '.repeat(LONG / 4),
  'line breaks only': '\n'.repeat(LONG),
  'very many short lines': 'line\n'.repeat(LONG / 5),
  'very many long lines': `${'x'.repeat(499)}\n`.repeat(LONG / 500),
  'backticks only': '`'.repeat(LONG),
  'code fences': '```\ncode\n```\n'.repeat(LONG / 13),
  'markup characters': '*_~`|[]()\\'.repeat(LONG / 10),
  'control characters': `${NUL}${BELL}${ESCAPE}[31m${DELETE}`.repeat(LONG / 7),
  'invisible characters only': `${ZERO_WIDTH_SPACE}${RIGHT_TO_LEFT_OVERRIDE}${POP_DIRECTIONAL}`.repeat(
    LONG / 3,
  ),
  'every kind of line ending': `a${LINE_SEPARATOR}b\r\nc\rd\n`.repeat(LONG / 9),
  'surrogate pairs': '🙂'.repeat(LONG / 2),
  'halves of surrogate pairs': `${HIGH_SURROGATE.repeat(LONG)}${LOW_SURROGATE.repeat(100)}`,
  'a broadcast on every line': '<!channel> <!here> <@U0000000001>\n'.repeat(LONG / 34),
  'a mention of the owner': `<@${OWNER}>`,
  'a mention between backticks': `\` <@${OWNER}> \` <!channel> \``,
  'a run of slashes in front of a name': `${'/'.repeat(LONG)}srv`,
  'a run of slashes behind a name': `/srv${'/'.repeat(LONG)}`,
  'a name every object inherits': 'constructor',
};

const STRANGE_NUMBERS: readonly number[] = [
  0,
  -1,
  0.4,
  59_999.9,
  1e9,
  1e21,
  -1e21,
  Number.MAX_SAFE_INTEGER,
  Number.MAX_VALUE,
  Number.MIN_VALUE,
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
  ...['owner', 'shutdown', 'timeout', 'approval_expired', 'thread_gone'],
  ...['leftovers', 'noSlot', 'noDriver'],
  ...['protected-path', 'escalation-unavailable', 'path-unresolvable', 'escalation', 'command-auto'],
  ...['', ' ', 'surprise', 'ASK', 'constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf'],
];

const STRANGE_IDS: readonly string[] = [
  '',
  ' ',
  'x'.repeat(CARD_LIMITS.buttonValueLength),
  'x'.repeat(CARD_LIMITS.buttonValueLength + 1),
  'x'.repeat(LONG),
  HOSTILE,
  'constructor',
];

const LIST_SIZES: readonly number[] = [0, 1, ACTIVITY_STEPS_SHOWN, ACTIVITY_STEPS_SHOWN + 1, 5000];

function pick<Value>(values: readonly Value[], index: number): Value {
  return values[index % values.length] as Value;
}

/** Every set of inputs a builder is tried with: each kind of strangeness alone, then all of them at once. */
function strangeInputs(): (readonly [label: string, input: Strange])[] {
  const texts = Object.entries(STRANGE_TEXTS);
  const inputs: (readonly [string, Strange])[] = [['ordinary input', ORDINARY]];
  for (const [name, text] of texts) inputs.push([name, { ...ORDINARY, text }]);
  for (const number of STRANGE_NUMBERS) inputs.push([`the number ${number}`, { ...ORDINARY, number }]);
  for (const word of WORDS) inputs.push([`the word ${JSON.stringify(word)}`, { ...ORDINARY, word }]);
  for (const id of STRANGE_IDS) inputs.push([`an id of ${id.length} characters`, { ...ORDINARY, id }]);
  for (const flag of [true, false]) inputs.push([`the flag ${flag}`, { ...ORDINARY, flag }]);
  for (const entries of LIST_SIZES) inputs.push([`lists of ${entries}`, { ...ORDINARY, entries }]);
  // Everything strange at once. The two strides pair each word with other texts, numbers and ids.
  for (const stride of [1, 7]) {
    for (const [index, word] of WORDS.entries()) {
      const [name, text] = pick(texts, index * stride);
      const number = pick(STRANGE_NUMBERS, index * stride);
      const id = pick(STRANGE_IDS, index * stride);
      const entries = pick(LIST_SIZES, index * stride);
      const flag = (index + stride) % 2 === 0;
      const label = `${name}, the number ${number}, the word ${JSON.stringify(word)}, an id of ${id.length} characters, the flag ${flag} and lists of ${entries}`;
      inputs.push([label, { text, number, word, id, flag, entries }]);
    }
  }
  return inputs;
}

/**
 * Values of another type than a builder declares, as data read from behind an adapter can hold
 * them where a text, a number, a word, an id or a flag belongs.
 */
const UNTYPED: readonly (readonly [name: string, value: unknown])[] = [
  ['nothing', undefined],
  ['null', null],
  ['zero', 0],
  ['a number', 42],
  ['a number that is none', Number.NaN],
  ['true', true],
  ['false', false],
  ['a text', 'npm test'],
  ['an empty text', ''],
  ['a big integer', 10n],
  ['a symbol', Symbol('strange')],
  ['a function', () => 'npm test'],
  ['an empty object', {}],
  ['an object that looks like a text', { length: 8, toString: () => 'npm test', trim: () => 'npm test' }],
  ['an object without a prototype', Object.create(null)],
  ['an empty list', []],
  ['a list with a word in it', ['ask']],
  ['a list of lists', [[], ['approve']]],
  ['a date', new Date(0)],
];

/** What can stand where a list belongs and is none, or holds none of its entries. */
const NOT_LISTS: readonly (readonly [name: string, value: unknown])[] = [
  ['nothing', undefined],
  ['null', null],
  ['a number', 42],
  ['true', true],
  ['a text', 'approve'],
  ['an empty object', {}],
  ['an object with a length', { length: 2, 0: 'approve', 1: 'deny' }],
  ['a list of values that are no entries', [undefined, null, 42, true, 'x', {}, [], Symbol('entry')]],
];

/** Whether a value is of the type the named field of a `Strange` declares: such a value is no untyped one. */
function isTyped(field: 'text' | 'number' | 'word' | 'id' | 'flag', value: unknown): boolean {
  if (field === 'number') return typeof value === 'number';
  return typeof value === (field === 'flag' ? 'boolean' : 'string');
}

/**
 * Every set of inputs with a value of the wrong type in it: each field alone with each such value,
 * each thing that is no list in place of every list, and then everything wrong at once.
 */
function untypedInputs(): (readonly [label: string, input: Strange])[] {
  const inputs: (readonly [string, Strange])[] = [];
  for (const field of ['text', 'number', 'word', 'id', 'flag'] as const) {
    for (const [name, value] of UNTYPED) {
      if (isTyped(field, value)) continue;
      inputs.push([`${name} for every ${field}`, { ...ORDINARY, [field]: value } as Strange]);
    }
  }
  for (const [name, value] of NOT_LISTS) {
    inputs.push([`${name} for every list`, { ...ORDINARY, notAList: value }]);
  }
  for (const [index, [name, value]] of UNTYPED.entries()) {
    const [, other] = pick(UNTYPED, index + 7);
    const [, list] = pick(NOT_LISTS, index);
    const wrong = (field: 'text' | 'number' | 'word' | 'id' | 'flag', candidate: unknown): unknown =>
      isTyped(field, candidate) ? undefined : candidate;
    const input = {
      text: wrong('text', value),
      number: wrong('number', other),
      word: wrong('word', value),
      id: wrong('id', other),
      flag: wrong('flag', value),
      entries: 2,
      notAList: list,
    };
    inputs.push([`${name} and more of the wrong type everywhere`, input as Strange]);
  }
  return inputs;
}

/** A list of `entries` copies of `entry`, or what stands in place of every list when the input says so. */
function listOf<Entry>(strange: Strange, entry: Entry): Entry[] {
  if ('notAList' in strange) return strange.notAList as Entry[];
  return Array.from({ length: strange.entries }, () => entry);
}

/** Every exported function that builds a card from data, each with every input drawn from a `Strange`. */
const STRANGE_CARDS: Readonly<Record<string, readonly ((s: Strange) => Card)[]>> = {
  controlCard: [
    (s) =>
      controlCard({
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
    (s) =>
      controlCard({
        sessionId: s.id,
        agent: s.word as AgentKind,
        machine: s.text,
        cwd: s.text,
        mode: s.word as Mode,
      }),
  ],
  activityCard: [
    (s) =>
      activityCard({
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
    (s) =>
      activityCard({
        sessionId: s.id,
        mode: 'ask',
        phase: 'queued',
        steps: listOf(s, { label: s.text, status: 'failed' as const }),
        elapsedMs: s.number,
        queuedPosition: s.number,
        stopping: s.flag,
      }),
  ],
  finishedActivity: [
    (s) =>
      finishedActivity({
        outcome: s.word as TurnOutcome,
        durationMs: s.number,
        stepCount: s.number,
        inputTokens: s.number,
        outputTokens: s.number,
        costUsd: s.number,
      }),
  ],
  endedActivity: [(s) => endedActivity(s.word as EndedReason)],
  approvalCard: [
    (s) =>
      approvalCard(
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
      ).card,
    // The request runs in another directory than its session, so the card says where.
    (s) =>
      approvalCard(
        {
          id: s.id,
          kind: 'edit',
          tool: s.text,
          summary: s.text,
          detail: s.text,
          cwd: s.text,
          escalation: false,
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
      ).card,
  ],
  approvalResolved: [
    (s) => approvalResolved(s.word as ApprovalOutcome, s.text, s.word),
    (s) => approvalResolved('denied', s.text, s.text),
    (s) => approvalResolved(s.word as ApprovalOutcome, s.text),
  ],
  errorCard: [(s) => errorCard(s.word as ErrorClass, s.text, s.id)],
  stoppedCard: [
    (s) => stoppedCard(s.word as StoppedReason, s.id, s.number),
    (s) => stoppedCard(s.word as StoppedReason, s.id, s.number, { dropped: s.number, unread: s.number }),
  ],
  cancelledBeforeStart: [(s) => cancelledBeforeStart(s.number)],
  diedCard: [
    (s) => diedCard(s.text, s.id, { lost: s.flag, undelivered: s.number }),
    (s) => diedCard(s.text, s.id, { lost: s.flag, undelivered: s.number, unread: s.number }),
  ],
  openFailedCard: [(s) => openFailedCard(s.text, s.id, s.number)],
  restartCard: [(s) => restartCard(s.id, { cut: s.flag, undelivered: s.number })],
  plainTextCard: [(s) => plainTextCard(s.text)],
  unpostableCard: [(s) => unpostableCard(s.id)],
  projectChoiceEnded: [
    (s) => projectChoiceEnded(s.word as ChoiceOutcome, s.text),
    (s) => projectChoiceEnded('chosen', s.text),
    (s) => projectChoiceEnded(s.word as ChoiceOutcome),
  ],
};

/**
 * The card that asks for a project, with every input drawn from a `Strange`. It is the one card
 * that grows with what it is handed, so it is held to bounds of its own (`assertProjectChoice`).
 */
const STRANGE_PROJECT_CARDS: Readonly<Record<string, readonly ((s: Strange) => ProjectChoice)[]>> = {
  projectChoiceCard: [
    // Every project can be used.
    (s) =>
      projectChoiceCard({
        choiceId: s.id,
        home: s.text,
        defaultAlias: s.text,
        projects: listOf(s, { alias: s.text, cwd: s.text }),
      }),
    // No project can be used: its reason stands in place of the directory.
    (s) =>
      projectChoiceCard({
        choiceId: s.id,
        defaultAlias: s.word,
        projects: listOf(s, { alias: s.word, cwd: s.text, problem: s.text }),
      }),
    // Projects of both kinds, with aliases of their own, on a card whose buttons can carry the id.
    (s) => {
      /** An alias no other project has; what is no text adds nothing to it. */
      const alias = (index: number, value: unknown): string =>
        `${index}${typeof value === 'string' ? value : ''}`;
      return projectChoiceCard({
        choiceId: APPROVAL,
        home: HOME,
        defaultAlias: alias(2, s.text),
        projects: Array.from({ length: Math.min(s.entries, 200) }, (_, index) =>
          index % 3 === 1
            ? { alias: alias(index, s.word), cwd: s.text, problem: s.text }
            : { alias: alias(index, s.text), cwd: s.text },
        ),
      });
    },
  ],
};

/** Every notice, each with every input drawn from a `Strange`. A notice without an entry does not compile. */
const STRANGE_NOTICES: { readonly [Name in keyof typeof notices]: (s: Strange) => Card } = {
  foreignThread: (s) => notices.foreignThread(s.text),
  noSession: () => notices.noSession(),
  needsBinding: (s) => notices.needsBinding(listOf(s, s.text)),
  attachmentsUnsupported: () => notices.attachmentsUnsupported(),
  unknownProject: (s) => notices.unknownProject(s.text, listOf(s, s.text)),
  unknownCommand: (s) => notices.unknownCommand(s.text, s.entries === 0 ? undefined : listOf(s, s.word)),
  queued: (s) => notices.queued(s.number),
  started: (s) => notices.started(s.text, s.text),
  restarted: () => notices.restarted(),
  offlineGap: (s) => notices.offlineGap(s.number),
  approvalReminder: (s) => notices.approvalReminder(s.text, s.number),
  modeChanged: (s) => notices.modeChanged(s.word as Mode, s.word as 'now'),
  modeIs: (s) => notices.modeIs(s.word as Mode),
  autoUnavailable: () => notices.autoUnavailable(),
  nothingRunning: () => notices.nothingRunning(),
  stoppedAll: (s) => notices.stoppedAll(s.number),
  needsThread: (s) => notices.needsThread(s.text),
  commandUnavailable: (s) => notices.commandUnavailable(s.text),
  freshStart: () => notices.freshStart(),
  busy: () => notices.busy(),
  cannotContinue: (s) => notices.cannotContinue(s.id, s.number),
  undelivered: (s) => notices.undelivered(s.number),
  // The number is also the number of messages kept: a notice with them where it counts at least one.
  dailyCapReached: (s) =>
    notices.dailyCapReached(s.number, s.number, { sessionId: s.id, undelivered: s.number }),
  projectUnavailable: (s) => notices.projectUnavailable(s.text, s.text),
  projectNotChosen: () => notices.projectNotChosen(),
  projectGone: (s) => notices.projectGone(s.text, s.number),
  agentUnavailable: (s) => notices.agentUnavailable(s.text, listOf(s, s.text as AgentKind)),
  attachmentsIgnored: () => notices.attachmentsIgnored(),
  approvalUnshowable: (s) => notices.approvalUnshowable(s.text),
  noAnswer: () => notices.noAnswer(),
  retracted: (s) => notices.retracted(s.number),
  waitingDropped: (s) => notices.waitingDropped(s.number),
  nothingToContinue: () => notices.nothingToContinue(),
  sendAgain: () => notices.sendAgain(),
  // The rule is a word of the policy for one half of the inputs and any text for the other.
  policyDenied: (s) => notices.policyDenied(s.flag ? s.word : s.text, s.text),
  arrivedLate: () => notices.arrivedLate(),
  requestInvalid: () => notices.requestInvalid(),
  usage: (s) => notices.usage(s.text),
  storeFailing: () => notices.storeFailing(),
  severalBusy: (s) => notices.severalBusy(s.number),
};

/** Every exported function that writes a Markdown text, each with every input drawn from a `Strange`. */
const STRANGE_MARKDOWN: Readonly<Record<string, readonly ((s: Strange) => string)[]>> = {
  helpText: [
    (s) =>
      helpText({
        machine: s.text,
        agents: listOf(s, s.word as AgentKind),
        // `concat` takes a value that is no list as one more entry, so nothing here throws over it.
        commands: ['help'].concat(listOf(s, s.word), listOf(s, s.text)),
      }),
    (s) => helpText({ machine: s.text, agents: listOf(s, s.word as AgentKind), commands: listOf(s, s.word) }),
  ],
  statusText: [
    (s) =>
      statusText({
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
    (s) =>
      projectsText({
        machine: s.text,
        home: s.text,
        defaultAlias: s.text,
        projects: listOf(s, { alias: s.text, cwd: s.text }),
      }),
    // Every project comes with a problem: its reason stands in place of the directory, unless the text is blank.
    (s) =>
      projectsText({
        machine: s.text,
        defaultAlias: s.word,
        projects: listOf(s, { alias: s.word, cwd: s.text, problem: s.text }),
      }),
  ],
  noUsableProjectText: [
    (s) =>
      noUsableProjectText({
        machine: s.text,
        home: s.text,
        defaultAlias: s.text,
        projects: listOf(s, { alias: s.text, cwd: s.text, problem: s.text }),
      }),
    (s) =>
      noUsableProjectText({
        machine: s.text,
        defaultAlias: s.word,
        projects: listOf(s, { alias: s.word, cwd: s.text, problem: s.word }),
      }),
  ],
  versionText: [(s) => versionText({ machine: s.text, version: s.text })],
  answerCutNote: [(s) => answerCutNote(s.number)],
  answerAsFile: [() => answerAsFile()],
};

/**
 * Every text the runner says in the place of a driver's reason, each with every input drawn from a
 * `Strange`. A text without an entry does not compile.
 */
const STRANGE_FAILURES: { readonly [Name in keyof typeof agentFailures]: (s: Strange) => string } = {
  open: (s) => agentFailures.open(s.word as OpenRefusal),
  // Two names that differ: the model the agent reports is any text, the one it was opened with any id.
  wrongModel: (s) => agentFailures.wrongModel(s.text, s.id),
  brokenStream: (s) => agentFailures.brokenStream(s.text),
};

/** Exported functions that take a card; `assertCard` applies both to every card it is handed. */
const TAKE_A_CARD: readonly string[] = ['cardMessage', 'withMention'];

/** Exported functions that build no message: they return a piece of text for one. */
const BUILD_NO_MESSAGE: readonly string[] = ['inertLine', 'sanitizeCode', 'mentionPrefix'];

/**
 * What must hold for a card whatever it was built from: it fits, it is inert, and its size does
 * not follow the size of what it was built from. The largest card is an answer shown as plain
 * text, which fills the code; the lines of the largest approval card come to about half of that.
 */
function assertBounded(card: Card, label: string): void {
  assertCard(card, label);
  assert.ok(card.lines.length <= 10, `${label}: ${card.lines.length} lines`);
  assert.ok((card.buttons ?? []).length <= 3, `${label}: ${(card.buttons ?? []).length} buttons`);
  const shown = [card.fallback, card.header ?? '', ...card.lines, card.code ?? ''];
  const size = shown.reduce((sum, part) => sum + part.length, 0);
  assert.ok(size <= CARD_LIMITS.codeLength + 1000, `${label}: a card of ${size} characters`);
}

/**
 * What must hold for the card that asks for a project whatever it was built from: it fits, also
 * with a mention, and it is inert; it has a line to spare and no more buttons than a card may
 * have; it offers no more projects than it has buttons for; its buttons are those of the aliases
 * it offers, in that order, then the one that cancels; and every button carries the same id.
 */
function assertProjectChoice(choice: ProjectChoice, label: string): void {
  const { card, offered } = choice;
  assertCard(card, label);
  assert.ok(card.lines.length <= CARD_LIMITS.lines - 1, `${label}: ${card.lines.length} lines`);
  assert.equal(card.code, undefined, label);
  assert.equal(card.header, undefined, label);
  const buttons = card.buttons ?? [];
  assert.ok(buttons.length <= CARD_LIMITS.buttons, `${label}: ${buttons.length} buttons`);
  assert.ok(
    Array.isArray(offered) && offered.length <= PROJECTS_OFFERED,
    `${label}: ${offered.length} offered`,
  );
  for (const alias of offered) assert.ok(typeof alias === 'string' && alias !== '', `${label}: an alias`);
  const expected =
    buttons.length === 0
      ? []
      : [...offered.map((_, place) => `${ACTIONS.chooseProject}.${place}`), ACTIONS.cancelChoice];
  assert.deepEqual(actionIds(card), expected, `${label}: the buttons`);
  if (buttons.length === 0) assert.deepEqual(offered, [], `${label}: nothing is offered without a button`);
  assert.ok(new Set(buttons.map((candidate) => candidate.value)).size <= 1, `${label}: one id`);
  // A project that is offered has a line of its own: the question, a line each, and what follows.
  assert.ok(card.lines.length >= 1 + offered.length, `${label}: a line for every project that is offered`);
}

/** The notice that has a fourth line, where it tells of messages that wait. Every other notice has three at most. */
const FOUR_LINES: keyof typeof notices = 'dailyCapReached';

/**
 * What must hold for a notice besides: it is short, and it is text of the bridge with a name or two in it.
 * @param name The notice, as `notices` names it.
 */
function assertNotice(card: Card, name: string, label: string): void {
  assertBounded(card, label);
  const most = name === FOUR_LINES ? 4 : 3;
  assert.ok(card.lines.length <= most, `${label}: ${card.lines.length} lines`);
  assert.equal(card.code, undefined, label);
  assert.equal(card.header, undefined, label);
}

/** The longest text of `agentFailures`: its own words around two names of 120 characters. */
const FAILURE_TEXT_LIMIT = 300;

/**
 * What must hold for a text the runner gives as the reason of a failure, whatever it was built
 * from: one line of Korean that is short, with nothing invisible in it, which the two failure
 * cards show as it is, to its end.
 */
function assertFailure(text: string, label: string): void {
  assert.equal(typeof text, 'string', label);
  assert.match(text, HANGUL, `${label}: no Korean text`);
  assert.doesNotMatch(text, INVISIBLE, `${label}: a line break or an invisible character`);
  assert.ok(text.isWellFormed(), `${label}: half a surrogate pair`);
  assert.equal(text, text.trim(), `${label}: white space around the text`);
  assert.ok(text.length <= FAILURE_TEXT_LIMIT, `${label}: a text of ${text.length} characters`);
  const cards = [openFailedCard(text, SESSION, 0), diedCard(text, SESSION, { lost: false, undelivered: 0 })];
  for (const card of cards) {
    assert.equal(card.code, text, `${label}: the card does not show the text as it is`);
    assertBounded(card, label);
  }
}

/** What must hold for a Markdown text whatever it was built from: it fits, and nothing in it acts. */
function assertMarkdown(markdown: string, label: string): void {
  assert.equal(outgoingProblem({ kind: 'markdown', text: markdown }), undefined, label);
  assert.doesNotMatch(markdown, INVISIBLE_EXCEPT_BREAKS, label);
  assert.ok(markdown.isWellFormed(), `${label}: half a surrogate pair`);
  // What the chat service reads as prose: the text without the code spans that lie on one line.
  const prose = markdown.replace(/`[^`\n]*`/g, '');
  assert.doesNotMatch(prose, /[<>]/, `${label}: a raw angle bracket`);
  assert.doesNotMatch(prose, /&(?!amp;|lt;|gt;)/, `${label}: a raw ampersand`);
  // What every Markdown message is held to: the neutraliser finds nothing to rewrite in it, and a
  // mention of the owner in front, whatever separates the two, changes nothing behind it.
  assert.equal(neutralizeMarkdown(markdown), markdown, `${label}: the neutraliser would rewrite it`);
  for (const gap of ['\n', '\n\n', ' ']) {
    assert.equal(
      neutralizeMarkdown(`${mentionPrefix(OWNER)}${gap}${markdown}`),
      `&lt;@${OWNER}&gt;${gap}${markdown}`,
      `${label}: it reads differently behind a mention and ${JSON.stringify(gap)}`,
    );
  }
}

/** Every builder of the four tables, with what is asserted of what it builds. */
function everyBuilder(): (readonly [name: string, check: (input: Strange, label: string) => void])[] {
  const builders: (readonly [string, (input: Strange, label: string) => void])[] = [];
  for (const [name, variants] of Object.entries(STRANGE_CARDS)) {
    for (const [index, build] of variants.entries()) {
      builders.push([`${name} ${index + 1}`, (input, label) => assertBounded(build(input), label)]);
    }
  }
  for (const [name, variants] of Object.entries(STRANGE_PROJECT_CARDS)) {
    for (const [index, build] of variants.entries()) {
      builders.push([`${name} ${index + 1}`, (input, label) => assertProjectChoice(build(input), label)]);
    }
  }
  for (const [name, build] of Object.entries(STRANGE_NOTICES)) {
    builders.push([`notices.${name}`, (input, label) => assertNotice(build(input), name, label)]);
  }
  for (const [name, variants] of Object.entries(STRANGE_MARKDOWN)) {
    for (const [index, build] of variants.entries()) {
      builders.push([`${name} ${index + 1}`, (input, label) => assertMarkdown(build(input), label)]);
    }
  }
  for (const [name, build] of Object.entries(STRANGE_FAILURES)) {
    builders.push([`agentFailures.${name}`, (input, label) => assertFailure(build(input), label)]);
  }
  return builders;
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

/** What a generated text is put together from: markup, entities, invisible characters, halves of pairs. */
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
  `<@${OWNER}>`,
  '<https://evil.example|click>',
  '[label](https://evil.example)',
  '&',
  '&amp;',
  '&lt;',
  '&gt;',
  '<',
  '>',
  '`',
  '```',
  '*',
  '_',
  '|',
  '\\',
  NUL,
  BELL,
  ZERO_WIDTH_SPACE,
  RIGHT_TO_LEFT_OVERRIDE,
  LINE_SEPARATOR,
  HIGH_SURROGATE,
  LOW_SURROGATE,
];

/** A text of up to a dozen pieces; now and then a piece is repeated very often, so that cuts fall in every place. */
function generatedText(next: () => number): string {
  let text = '';
  for (let pieces = Math.floor(next() * 12); pieces > 0; pieces -= 1) {
    const piece = draw(next, TEXT_PIECES);
    text += next() < 0.08 ? piece.repeat(1 + Math.floor(next() * 4000)) : piece;
  }
  return text;
}

function generatedInput(next: () => number): Strange {
  return {
    text: generatedText(next),
    number: draw(next, [...STRANGE_NUMBERS, 1, 2, 59, 60, 61, 1234, 59_999, 60_000, 86_400_000]),
    word: draw(next, WORDS),
    id: draw(next, [...STRANGE_IDS, SESSION, APPROVAL, generatedText(next)]),
    flag: next() < 0.5,
    entries: draw(next, [0, 1, 2, 3, ACTIVITY_STEPS_SHOWN, ACTIVITY_STEPS_SHOWN + 1, 41]),
  };
}

describe('every builder, whatever it is handed', () => {
  const inputs = strangeInputs();

  it('is tried here: every function the renderer exports is accounted for', () => {
    const functions = Object.entries(render)
      .filter(([, value]) => typeof value === 'function')
      .map(([name]) => name);
    const accounted = [
      ...Object.keys(STRANGE_CARDS),
      ...Object.keys(STRANGE_PROJECT_CARDS),
      ...Object.keys(STRANGE_MARKDOWN),
      ...TAKE_A_CARD,
      ...BUILD_NO_MESSAGE,
    ];
    assert.deepEqual([...functions].sort(), [...accounted].sort());

    const tables = Object.entries(render)
      .filter(([, value]) => typeof value === 'object')
      .map(([name]) => name);
    // `agentFailures` builds no message: its texts are the `message` of the failure cards, and
    // are tried here as what those cards show.
    assert.deepEqual(
      tables.sort(),
      ['ACTIONS', 'agentFailures', 'notices'],
      'no other table of builders is exported',
    );
    assert.deepEqual(Object.keys(STRANGE_NOTICES).sort(), Object.keys(notices).sort());
    assert.deepEqual(Object.keys(STRANGE_FAILURES).sort(), Object.keys(agentFailures).sort());
  });

  for (const [name, builders] of Object.entries(STRANGE_CARDS)) {
    it(`${name} builds a card that fits into one chat message`, () => {
      for (const [index, build] of builders.entries()) {
        for (const [label, input] of inputs)
          assertBounded(build(input), `${name} ${index + 1} with ${label}`);
      }
    });
  }

  for (const [name, builders] of Object.entries(STRANGE_PROJECT_CARDS)) {
    it(`${name} builds a card that fits into one chat message, whatever the configuration holds`, () => {
      for (const [index, build] of builders.entries()) {
        for (const [label, input] of inputs)
          assertProjectChoice(build(input), `${name} ${index + 1} with ${label}`);
      }
    });
  }

  for (const [name, build] of Object.entries(STRANGE_NOTICES)) {
    it(`notices.${name} builds a card that fits into one chat message`, () => {
      for (const [label, input] of inputs) assertNotice(build(input), name, `${name} with ${label}`);
    });
  }

  for (const [name, build] of Object.entries(STRANGE_FAILURES)) {
    it(`agentFailures.${name} writes one short line that the failure cards show as it is`, () => {
      for (const [label, input] of inputs) assertFailure(build(input), `${name} with ${label}`);
    });
  }

  for (const [name, builders] of Object.entries(STRANGE_MARKDOWN)) {
    it(`${name} writes a text that fits into one chat message, leaves no live markup outside its code spans and nothing for the neutraliser to rewrite`, () => {
      for (const [index, build] of builders.entries()) {
        for (const [label, input] of inputs)
          assertMarkdown(build(input), `${name} ${index + 1} with ${label}`);
      }
    });
  }

  for (const [name, check] of everyBuilder()) {
    it(`${name} does not throw over a value of the wrong type, and builds what fits all the same`, () => {
      for (const [label, input] of untypedInputs()) {
        try {
          check(input, `${name} with ${label}`);
        } catch (error) {
          if (error instanceof assert.AssertionError) throw error;
          assert.fail(`${name} with ${label} threw ${String(error)}`);
        }
      }
    });
  }

  it('takes what is no object in place of a view, a request, a context or options for an object without fields', () => {
    const none = {} as never;
    const notObjects: readonly unknown[] = [
      undefined,
      null,
      0,
      42,
      'npm test',
      '',
      true,
      10n,
      Symbol('x'),
      () => ({}),
    ];
    for (const value of notObjects) {
      const given = value as never;
      const label = typeof value === 'symbol' || typeof value === 'bigint' ? typeof value : written(value);
      assert.deepEqual(controlCard(given), controlCard(none), label);
      assert.deepEqual(activityCard(given), activityCard(none), label);
      assert.deepEqual(finishedActivity(given), finishedActivity(none), label);
      assert.deepEqual(approvalCard(given, given), approvalCard(none, none), label);
      assert.deepEqual(diedCard('boom', SESSION, given), diedCard('boom', SESSION, none), label);
      assert.deepEqual(restartCard(SESSION, given), restartCard(SESSION, none), label);
      assert.deepEqual(notices.dailyCapReached(1, 2, given), notices.dailyCapReached(1, 2, none), label);
      assert.equal(helpText(given), helpText(none), label);
      assert.equal(statusText(given), statusText(none), label);
      assert.equal(projectsText(given), projectsText(none), label);
      assert.equal(noUsableProjectText(given), noUsableProjectText(none), label);
      assert.equal(versionText(given), versionText(none), label);
      assert.deepEqual(projectChoiceCard(given), projectChoiceCard(none), label);
    }

    const cards = [
      controlCard(none),
      activityCard(none),
      finishedActivity(none),
      approvalCard(none, none).card,
      diedCard('boom', SESSION, none),
      restartCard(SESSION, none),
    ];
    for (const [index, card] of cards.entries()) assertBounded(card, `card ${index + 1} without fields`);
    for (const markdown of [
      helpText(none),
      statusText(none),
      projectsText(none),
      noUsableProjectText(none),
      versionText(none),
    ]) {
      assertMarkdown(markdown, 'a text without fields');
    }
    assertProjectChoice(projectChoiceCard(none), 'a project choice without fields');
    assert.deepEqual(projectChoiceCard(none).offered, [], 'without fields no project is offered');

    // Without fields nothing is known, and nothing is offered that needs to be known.
    assert.equal(controlCard(none).buttons, undefined);
    assert.equal(activityCard(none).buttons, undefined);
    const { card, attachment } = approvalCard(none, none);
    assert.equal(card.buttons, undefined, 'no choice is offered, so there is no button');
    assert.equal(attachment, undefined);
    assert.match(card.lines[0] ?? '', /^⚠️/, 'a request without a flag counts as one that leaves the sandbox');
    assert.deepEqual(actionIds(diedCard('boom', SESSION, none)), [ACTIONS.resume]);
    assert.deepEqual(
      notices.dailyCapReached(1, 2, none),
      notices.dailyCapReached(1, 2),
      'no messages are kept, and no session is named to continue',
    );
  });

  it('builds what fits from generated inputs, with every builder (seeded)', () => {
    const builders = everyBuilder();
    for (let seed = 1; seed <= 250; seed += 1) {
      const input = generatedInput(random(seed * 7919));
      for (const [name, check] of builders) check(input, `${name} with the input of seed ${seed}`);
    }
  });

  it('generates inputs of every kind', () => {
    const made = Array.from({ length: 250 }, (_, index) => generatedInput(random((index + 1) * 7919)));
    const texts = made.map((input) => input.text);
    assert.ok(
      texts.some((text) => text === ''),
      'an empty text',
    );
    assert.ok(
      texts.some((text) => text.length > 3000),
      'a text longer than a line',
    );
    assert.ok(
      texts.some((text) => !text.isWellFormed()),
      'a text with half a surrogate pair',
    );
    assert.ok(
      texts.some((text) => text.includes('<!channel>')),
      'a text with a broadcast',
    );
    assert.ok(
      texts.some((text) => INVISIBLE.test(text)),
      'a text with an invisible character',
    );
    assert.equal(new Set(made.map((input) => input.flag)).size, 2);
    assert.ok(new Set(made.map((input) => input.word)).size > 30, 'most of the words');
    assert.ok(
      made.some((input) => !Number.isFinite(input.number)),
      'a number that is none',
    );
  });

  /** What Markdown is structured with: the marks of blocks, links, code and tables, and what a chat token is. */
  const MARKDOWN_PIECES: readonly string[] = [
    ...['npm test', '가나다', ' ', ' ', '/', ':', '&', '&lt;', '<', '>', '(', ')', '[', ']'],
    ...['- ', '1. ', '> ', '# ', '===', '---', '    ', '\t', '\n', '|', '|-|-|', '*', '_', '~~~'],
    ...[
      '`',
      '``',
      '```',
      '\\',
      '\\`',
      '\\]',
      '](',
      ']:',
      '[x]: y',
      '[label](https://evil.example)',
      '![a](b)',
    ],
    ...[
      '<!channel>',
      '<!here>',
      `<@${OWNER}>`,
      '<@U0000000002>',
      '<#C0000000002>',
      '<https://evil.example|click>',
    ],
    ...['<div>', '</div>', '<?', '?>', NUL, HIGH_SURROGATE],
  ];

  it('writes Markdown that the neutraliser leaves as it is, whatever titles and names it is built from (seeded)', () => {
    const titles: string[] = [];
    const reasons: string[] = [];
    for (let seed = 1; seed <= 1500; seed += 1) {
      const next = random(seed * 104_729);
      const made = (): string => {
        let text = '';
        for (let pieces = Math.floor(next() * 8); pieces > 0; pieces -= 1) {
          const piece = draw(next, MARKDOWN_PIECES);
          text += next() < 0.05 ? piece.repeat(1 + Math.floor(next() * 60)) : piece;
        }
        return text;
      };
      // Names from the configuration are ordinary for one half of the seeds and as strange as the titles for the other.
      const name = (): string =>
        seed % 2 === 0 ? made() : draw(next, ['mbp', 'bookmarks', '/srv/app', '0.1.0']);
      const sessions = Array.from({ length: draw(next, [0, 1, 2, 3, 6]) }, (): StatusSession => {
        titles.push(made());
        return {
          agent: 'claude',
          cwd: name(),
          ...(next() < 0.5 ? { project: name() } : {}),
          mode: 'ask',
          phase: draw(next, ['running', 'queued', 'idle'] as const),
          title: titles.at(-1) ?? '',
          inputTokens: 1,
          outputTokens: 2,
        };
      });
      const label = `the input of seed ${seed}`;
      assertMarkdown(
        statusText({ machine: name(), home: name(), version: name(), sessions }),
        `status of ${label}`,
      );
      assertMarkdown(
        projectsText({
          machine: name(),
          defaultAlias: name(),
          // Every other project cannot be used, for a reason as strange as a title.
          projects: Array.from({ length: draw(next, [0, 1, 3]) }, (_, index) => {
            if (index % 2 === 0) return { alias: name(), cwd: name() };
            reasons.push(made());
            return { alias: name(), cwd: name(), problem: reasons.at(-1) ?? '' };
          }),
        }),
        `projects of ${label}`,
      );
      assertMarkdown(
        noUsableProjectText({
          machine: name(),
          defaultAlias: name(),
          projects: Array.from({ length: draw(next, [0, 1, 3]) }, () => {
            reasons.push(made());
            return { alias: name(), cwd: name(), problem: reasons.at(-1) ?? '' };
          }),
        }),
        `no usable project of ${label}`,
      );
      assertMarkdown(versionText({ machine: name(), version: name() }), `version of ${label}`);
      assertMarkdown(helpText({ machine: name() }), `help of ${label}`);
    }
    // The titles that the escaping alone would leave for the neutraliser to rewrite are among them.
    assert.ok(
      titles.filter((title) => title.includes(']:')).length > 100,
      'titles with a colon behind a bracket',
    );
    assert.ok(titles.filter((title) => title.includes('`')).length > 100, 'titles with a backtick');
    // And the reasons that would end their code span early, or act outside it, are among them.
    assert.ok(reasons.filter((reason) => reason.includes('`')).length > 30, 'reasons with a backtick');
    assert.ok(reasons.filter((reason) => /<[@!]/.test(reason)).length > 30, 'reasons with a chat token');
  });

  it('shows the whole detail of an approval, in the card or in the file, whatever the detail is', () => {
    for (const [label, input] of inputs) {
      const { card, attachment } = approvalCard(request({ detail: input.text }), context());
      const whole = sanitizeCode(input.text).text;
      const code = card.code ?? '';
      if (attachment === undefined) {
        assert.equal(code, whole.trim() === '' ? '' : whole, `${label}: the card shows the whole detail`);
      } else {
        assert.equal(attachment.content, whole, `${label}: the file holds the whole detail`);
        const excerpt = code.slice(0, code.lastIndexOf('\n… [발췌 끝'));
        assert.ok(whole.startsWith(excerpt), `${label}: the excerpt is the start of the detail`);
        assert.ok(code.length < INLINE_DETAIL_LIMIT, `${label}: the excerpt is short`);
        assert.notEqual(whole.trim(), '', `${label}: a file is made only of a detail that shows something`);
      }
      assertBounded(card, `approval with ${label}`);
    }
  });

  it('says that there is no detail when the detail of an approval is no text', () => {
    for (const [name, value] of UNTYPED) {
      if (typeof value === 'string') continue;
      const { card, attachment } = approvalCard(request({ detail: value as string }), context());
      assert.equal(card.code, undefined, name);
      assert.equal(attachment, undefined, name);
      assert.ok(card.lines.includes('상세 내용이 없습니다.'), name);
      assert.deepEqual(
        actionIds(card),
        EVERY_CHOICE.map((choice) => CHOICE_ACTION[choice]),
        name,
      );
    }
  });
});

describe('the notes on an answer', () => {
  it('says how many characters are missing from the start of an answer', () => {
    assert.equal(answerCutNote(12_345), '⚠️ 답변이 너무 길어 앞부분 12,345자를 생략했습니다.');
    assert.equal(answerCutNote(1), '⚠️ 답변이 너무 길어 앞부분 1자를 생략했습니다.');
  });

  it('leaves the number out when it is not at least one', () => {
    for (const dropped of [0, 0.4, -1, Number.NaN, Number.POSITIVE_INFINITY, undefined, null, '5', {}, [5]]) {
      assert.equal(
        answerCutNote(dropped as number),
        '⚠️ 답변이 너무 길어 앞부분을 생략했습니다.',
        written(dropped),
      );
    }
  });

  it('says that an answer is attached as a file in the thread, and not where in it', () => {
    assert.equal(answerAsFile(), '📎 답변이 길어 전체 내용을 이 스레드에 파일로 첨부합니다.');
    assert.doesNotMatch(answerAsFile(), /위|아래/);
  });

  it('writes one short line that the neutraliser leaves alone, whatever the number is', () => {
    const notes = [
      answerAsFile(),
      ...STRANGE_NUMBERS.map((dropped) => answerCutNote(dropped)),
      answerCutNote(7),
    ];
    for (const note of notes) {
      assert.ok(!note.includes('\n'), note);
      assert.ok(note.length > 0 && note.length <= 80, `${note.length} characters: ${note}`);
      assert.match(note, HANGUL, note);
      assert.equal(neutralizeMarkdown(note), note, note);
      assert.equal(outgoingProblem({ kind: 'markdown', text: note }), undefined, note);
    }
  });

  it('is left as it is when it is neutralised together with the answer behind it', () => {
    for (const note of [answerCutNote(3), answerAsFile()]) {
      assert.equal(neutralizeMarkdown(`${note}\n\n<!here> 결과`), `${note}\n\n&lt;!here&gt; 결과`);
    }
  });
});
