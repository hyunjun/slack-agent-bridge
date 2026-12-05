import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cardProblem, outgoingProblem } from '../../src/core/cards.ts';
import { AVAILABLE_COMMANDS } from '../../src/core/directives.ts';
import * as render from '../../src/core/render.ts';
import {
  ACTIONS,
  ACTIVITY_STEPS_SHOWN,
  type ActivityStep,
  type ActivityView,
  type ApprovalContext,
  type ApprovalOutcome,
  activityCard,
  approvalCard,
  approvalResolved,
  cardMessage,
  controlCard,
  errorCard,
  finishedActivity,
  type HelpOptions,
  helpText,
  INLINE_DETAIL_LIMIT,
  inertLine,
  mentionPrefix,
  notices,
  type ProjectsView,
  plainTextCard,
  projectsText,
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
const FALLBACK_LIMIT = 300;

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
  agentUnavailable: () => notices.agentUnavailable('codex', ['claude']),
  attachmentsIgnored: () => notices.attachmentsIgnored(),
};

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

function assertButton(candidate: Button, label: string): void {
  assert.ok((Object.values(ACTIONS) as string[]).includes(candidate.actionId), `${label}: unknown action`);
  assert.ok(candidate.label.trim() !== '' && candidate.label.length <= LABEL_SHOWN_WHOLE, `${label}: label`);
  assert.match(candidate.label, HANGUL, `${label}: label is not Korean`);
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
    });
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

  it('shows the queue position while queued', () => {
    const card = activityCard(activity({ phase: 'queued', queuedPosition: 2, elapsedMs: 3000 }));
    assert.equal(card.lines[0], '🕒 *대기 중* · 대기열 2번째 · 3초 경과');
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
      assert.equal(card.lines[0], '❔ *상태를 알 수 없음* · 1분 5초 경과 · 단계 2개', phase);
      assert.equal(card.fallback, '상태를 알 수 없음 · 1분 5초 경과 · 단계 2개', phase);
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
    assert.deepEqual(actionIds(card), [ACTIONS.approve, ACTIONS.deny]);
    assert.equal(button(card, ACTIONS.approve).style, 'danger');
    assertCard(card, 'escalation claude');
  });

  it('warns that an escalated Codex command may write anywhere except protected paths', () => {
    const { card } = approvalCard(request({ escalation: true }), context({ agent: 'codex' }));
    assert.match(card.lines[0] ?? '', /^⚠️ \*경계 밖 쓰기 요청입니다\.\*/);
    assert.match(card.lines[0] ?? '', /보호 경로를 제외한 어디에나 쓸 수 있습니다/);
    assert.doesNotMatch(text(card), /샌드박스 밖에서 실행/);
    assert.deepEqual(actionIds(card), [ACTIONS.approve, ACTIONS.deny]);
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
      assert.deepEqual(actionIds(card), [ACTIONS.approve, ACTIONS.deny], String(flag));
    }
  });

  it('gives the stronger warning when the agent is not one it knows', () => {
    // Names every object inherits must not be answered with an inherited value, or fail the card.
    for (const agent of ['other', 'constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      const { card } = approvalCard(request({ escalation: true }), context({ agent: agent as 'claude' }));
      assert.match(card.lines[0] ?? '', /^⚠️ \*샌드박스 밖 실행 요청입니다\.\*/, agent);
      assert.match(card.lines[0] ?? '', /자격증명/, agent);
      assert.match(card.lines[2] ?? '', /^알 수 없는 에이전트 · /, agent);
      assert.deepEqual(actionIds(card), [ACTIONS.approve, ACTIONS.deny], agent);
      assertCard(card, `agent ${agent}`);
    }
  });

  it('offers no switch to automatic and prints no broken label when the mode is not one it knows', () => {
    for (const mode of ['AUTO', 'constructor', '']) {
      const { card } = approvalCard(request(), context({ mode: mode as 'ask' }));
      assert.deepEqual(actionIds(card), [ACTIONS.approve, ACTIONS.deny], mode);
      assert.doesNotMatch(text(card), /undefined|function/, mode);
      assert.match(text(card), /알 수 없는 모드/, mode);
    }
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

  it('does not offer approve-then-automatic when the session is already automatic', () => {
    const { card } = approvalCard(request(), context({ mode: 'auto' }));
    assert.deepEqual(actionIds(card), [ACTIONS.approve, ACTIONS.deny]);
    assert.match(text(card), /자동 모드/);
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
    assert.match(note, /전체 내용\(.+자\)은 바로 위에 올린 첨부 파일 `approval-command\.txt`에 있습니다/);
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
      escalation: true,
    });
    for (const agent of ['claude', 'codex'] as const) {
      const { card, attachment } = approvalCard(hostile, context({ agent, machine: huge, cwd: huge }));
      assertCard(card, `huge approval for ${agent}`);
      assert.ok(card.lines.length <= 8);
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
    denied: '🚫 거부함 · npm test',
    superseded: '↩️ 답글을 받아 거부함 · npm test',
    expired: '⌛ 만료됨 · npm test',
    cancelled: '⏹️ 작업 중지 또는 재시작으로 취소됨 · npm test',
  };

  for (const [outcome, line] of Object.entries(outcomes)) {
    it(`replaces the card with one line and no buttons: ${outcome}`, () => {
      const card = approvalResolved(outcome as ApprovalOutcome, 'npm test');
      assert.deepEqual(card, { fallback: line, lines: [line] });
      assertCard(card, outcome);
    });
  }

  it('says of a cancelled request why nobody decided it, and never that it was approved or denied', () => {
    const line = approvalResolved('cancelled', 'rm -rf build').lines[0] ?? '';
    assert.match(line, /작업 중지 또는 재시작으로 취소됨/);
    assert.doesNotMatch(line, /승인함|거부함|만료됨|알 수 없음/);
    assert.ok(line.endsWith(' · rm -rf build'), line);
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
    credentials: [/자격증명 문제로 작업을 진행할 수 없습니다/, []],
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
});

// ----------------------------------------------------------------------------- stopped card

describe('stoppedCard', () => {
  const REPLY_CONTINUES = '이 스레드에 답글을 달면 이어서 진행합니다.';

  /** The sentence and the buttons of every reason. A reason without a row does not compile. */
  const expected: Readonly<Record<StoppedReason, readonly [sentence: string, buttons: string[]]>> = {
    owner: ['요청에 따라 작업을 중지했습니다.', [ACTIONS.resume, ACTIONS.startFresh]],
    timeout: ['턴이 제한 시간을 넘겨 작업을 중지했습니다.', [ACTIONS.resume, ACTIONS.startFresh]],
    approval_expired: ['승인 요청에 제때 답이 없어 작업을 중지했습니다.', [ACTIONS.resume]],
    shutdown: ['브리지가 다시 시작되어 진행 중이던 턴이 중단되었습니다.', []],
  };

  for (const [reason, [sentence, buttons]] of Object.entries(expected)) {
    it(`says why the task stopped and offers the right buttons: ${reason}`, () => {
      const card = stoppedCard(reason as StoppedReason, SESSION);
      assert.equal(card.fallback, sentence);
      assert.deepEqual(card.lines, [`⏹️ ${sentence}`, REPLY_CONTINUES]);
      assert.deepEqual(actionIds(card), buttons);
      for (const candidate of card.buttons ?? []) assert.equal(candidate.value, SESSION);
      assert.equal(card.code, undefined);
      assert.equal(card.header, undefined);
      assertCard(card, reason);
    });
  }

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
      'cannot continue': notices.cannotContinue(id),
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
      '작업 디렉터리 안에서는 묻지 않고 진행하고, 경계를 넘는 요청만 승인을 요청합니다.',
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
      '한도는 UTC 자정에 다시 채워집니다. 그 뒤에 메시지를 다시 보내 주세요.',
    ]);
    assert.equal(card.buttons, undefined, 'no button can lift the cap');
    assertCard(card, 'daily cap');
    assert.equal(
      notices.dailyCapReached(Number.NaN, -1).lines[1],
      '오늘 사용량 0 토큰 · 한도 0 토큰',
      'broken numbers are written as zero',
    );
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

  it('attachments ignored: says the files were not read and the text was passed on', () => {
    const card = notices.attachmentsIgnored();
    assert.deepEqual(card.lines, [
      '첨부 파일은 아직 지원하지 않아 읽지 않았습니다. 메시지의 글만 전달했습니다.',
    ]);
    assert.notDeepEqual(card, notices.attachmentsUnsupported(), 'not the notice for a message without text');
    assertCard(card, 'attachments ignored');
  });

  it('shows the same two lines for a restart as the card for a task stopped by a shutdown', () => {
    const [mark, ...rest] = stoppedCard('shutdown', SESSION).lines;
    assert.deepEqual([mark?.replace(/^⏹️ /, ''), ...rest], notices.restarted().lines);
  });

  it('keeps every notice short, with its first line as the fallback', () => {
    for (const [name, build] of Object.entries(EVERY_NOTICE)) {
      const card = build();
      assert.ok(card.lines.length >= 1 && card.lines.length <= 3, `${name}: ${card.lines.length} lines`);
      assert.equal(card.lines[0], card.fallback, name);
      assert.match(card.fallback, HANGUL, name);
      assert.equal(card.code, undefined, name);
      assert.equal(card.header, undefined, name);
      assertCard(card, name);
    }
  });

  it('has an example of every notice there is', () => {
    assert.deepEqual(Object.keys(EVERY_NOTICE).sort(), Object.keys(notices).sort());
  });

  it('puts a button on no notice but the one that offers to start afresh', () => {
    for (const [name, build] of Object.entries(EVERY_NOTICE)) {
      const expected = name === 'cannotContinue' ? [ACTIONS.startFresh] : [];
      assert.deepEqual(actionIds(build()), expected, name);
    }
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
    const rest = Array.from({ length: CARD_LIMITS.lines - 1 }, () => 'x'.repeat(CARD_LIMITS.lineLength));
    const full: Card = { fallback: 'notice', lines: [first, ...rest] };
    assert.equal(cardProblem(full), undefined, 'the card sits exactly on the limits');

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
  const DEFAULT_FOR_DM = '프로젝트를 고르지 않은 DM은 기본 프로젝트에서 실행합니다.';

  it('lists every project with its directory, marks the default and says how one is chosen', () => {
    assert.deepEqual(projectsText(view).split('\n'), [
      '**머신 `mbp` 프로젝트** · 3개 · 기본 `scratch`',
      '',
      '- `scratch` (기본): `~/agent-scratch`',
      '- `bookmarks`: `~/programming/bookmarks`',
      '- `site`: `/srv/site`',
      '',
      `${HOW_TO_CHOOSE} ${DEFAULT_FOR_DM}`,
    ]);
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
      assert.ok(text.endsWith(`\n\n${HOW_TO_CHOOSE}`));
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
    assert.ok(text.endsWith(`\n\n${HOW_TO_CHOOSE} ${DEFAULT_FOR_DM}`));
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
      ['resolved', approvalResolved('expired', 'npm test')],
      ['error', errorCard('limit', 'limit reached', SESSION)],
      ['stopped', stoppedCard('owner', SESSION)],
      ['unpostable', unpostableCard(SESSION)],
      ['queued', notices.queued(2)],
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
});

// ----------------------------------------------------------------------------- every builder, strange input

/**
 * One set of inputs for a builder. Every text it takes (a summary, a detail, a path, a machine
 * name) is `text`, every number is `number`, every state, kind, mode, agent and reason is `word`,
 * every id is `id`, and every list holds `entries` entries.
 */
type Strange = { text: string; number: number; word: string; id: string; entries: number };

const ORDINARY: Strange = { text: 'npm test', number: 3, word: 'ask', id: SESSION, entries: 2 };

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
  ...['pending', 'approved', 'denied', 'superseded', 'expired', 'cancelled'],
  ...['command', 'edit', 'read', 'other'],
  ...['owner', 'shutdown', 'timeout', 'approval_expired', 'thread_gone'],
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
  for (const entries of LIST_SIZES) inputs.push([`lists of ${entries}`, { ...ORDINARY, entries }]);
  // Everything strange at once. The two strides pair each word with other texts, numbers and ids.
  for (const stride of [1, 7]) {
    for (const [index, word] of WORDS.entries()) {
      const [name, text] = pick(texts, index * stride);
      const number = pick(STRANGE_NUMBERS, index * stride);
      const id = pick(STRANGE_IDS, index * stride);
      const entries = pick(LIST_SIZES, index * stride);
      const label = `${name}, the number ${number}, the word ${JSON.stringify(word)}, an id of ${id.length} characters and lists of ${entries}`;
      inputs.push([label, { text, number, word, id, entries }]);
    }
  }
  return inputs;
}

function listOf<Entry>(strange: Strange, entry: Entry): Entry[] {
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
      }),
    (s) =>
      activityCard({
        sessionId: s.id,
        mode: 'ask',
        phase: 'queued',
        steps: listOf(s, { label: s.text, status: 'failed' as const }),
        elapsedMs: s.number,
        queuedPosition: s.number,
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
          escalation: s.entries % 2 === 0,
        },
        {
          agent: s.word as AgentKind,
          sessionId: s.id,
          approvalId: s.id,
          mode: s.word as Mode,
          machine: s.text,
          cwd: s.text,
          home: s.text,
        },
      ).card,
    (s) =>
      approvalCard(
        { id: s.id, kind: 'edit', tool: s.text, summary: s.text, detail: s.text, escalation: false },
        { agent: 'codex', sessionId: s.id, approvalId: s.id, mode: 'ask', machine: s.text, cwd: s.text },
      ).card,
  ],
  approvalResolved: [(s) => approvalResolved(s.word as ApprovalOutcome, s.text)],
  errorCard: [(s) => errorCard(s.word as ErrorClass, s.text, s.id)],
  stoppedCard: [(s) => stoppedCard(s.word as StoppedReason, s.id)],
  plainTextCard: [(s) => plainTextCard(s.text)],
  unpostableCard: [(s) => unpostableCard(s.id)],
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
  cannotContinue: (s) => notices.cannotContinue(s.id),
  undelivered: (s) => notices.undelivered(s.number),
  dailyCapReached: (s) => notices.dailyCapReached(s.number, s.number),
  projectUnavailable: (s) => notices.projectUnavailable(s.text, s.text),
  agentUnavailable: (s) => notices.agentUnavailable(s.text, listOf(s, s.text as AgentKind)),
  attachmentsIgnored: () => notices.attachmentsIgnored(),
};

/** Every exported function that writes a Markdown text, each with every input drawn from a `Strange`. */
const STRANGE_MARKDOWN: Readonly<Record<string, (s: Strange) => string>> = {
  helpText: (s) =>
    helpText({
      machine: s.text,
      agents: listOf(s, s.word as AgentKind),
      commands: ['help', ...listOf(s, s.word), ...listOf(s, s.text)],
    }),
  statusText: (s) =>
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
    }),
  projectsText: (s) =>
    projectsText({
      machine: s.text,
      home: s.text,
      defaultAlias: s.text,
      projects: listOf(s, { alias: s.text, cwd: s.text }),
    }),
  versionText: (s) => versionText({ machine: s.text, version: s.text }),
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

describe('every builder, whatever it is handed', () => {
  const inputs = strangeInputs();

  it('is tried here: every function the renderer exports is accounted for', () => {
    const functions = Object.entries(render)
      .filter(([, value]) => typeof value === 'function')
      .map(([name]) => name);
    const accounted = [
      ...Object.keys(STRANGE_CARDS),
      ...Object.keys(STRANGE_MARKDOWN),
      ...TAKE_A_CARD,
      ...BUILD_NO_MESSAGE,
    ];
    assert.deepEqual([...functions].sort(), [...accounted].sort());

    const tables = Object.entries(render)
      .filter(([, value]) => typeof value === 'object')
      .map(([name]) => name);
    assert.deepEqual(tables.sort(), ['ACTIONS', 'notices'], 'no other table of builders is exported');
    assert.deepEqual(Object.keys(STRANGE_NOTICES).sort(), Object.keys(notices).sort());
  });

  for (const [name, builders] of Object.entries(STRANGE_CARDS)) {
    it(`${name} builds a card that fits into one chat message`, () => {
      for (const [index, build] of builders.entries()) {
        for (const [label, input] of inputs)
          assertBounded(build(input), `${name} ${index + 1} with ${label}`);
      }
    });
  }

  for (const [name, build] of Object.entries(STRANGE_NOTICES)) {
    it(`notices.${name} builds a card that fits into one chat message`, () => {
      for (const [label, input] of inputs) {
        const card = build(input);
        assertBounded(card, `${name} with ${label}`);
        assert.ok(card.lines.length <= 3, `${name} with ${label}: ${card.lines.length} lines`);
        assert.equal(card.code, undefined, `${name} with ${label}`);
        assert.equal(card.header, undefined, `${name} with ${label}`);
      }
    });
  }

  for (const [name, build] of Object.entries(STRANGE_MARKDOWN)) {
    it(`${name} writes a text that fits into one chat message`, () => {
      for (const [label, input] of inputs) {
        const markdown = build(input);
        assert.equal(
          outgoingProblem({ kind: 'markdown', text: markdown }),
          undefined,
          `${name} with ${label}`,
        );
        assert.doesNotMatch(markdown, INVISIBLE_EXCEPT_BREAKS, `${name} with ${label}`);
        assert.ok(markdown.isWellFormed(), `${name} with ${label}: half a surrogate pair`);
      }
    });

    it(`${name} leaves no live markup outside its code spans`, () => {
      for (const [label, input] of inputs) {
        // What the chat service reads as prose: the text without the code spans that lie on one line.
        const prose = build(input).replace(/`[^`\n]*`/g, '');
        assert.doesNotMatch(prose, /[<>]/, `${name} with ${label}: a raw angle bracket`);
        assert.doesNotMatch(prose, /&(?!amp;|lt;|gt;)/, `${name} with ${label}: a raw ampersand`);
      }
    });
  }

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
});
