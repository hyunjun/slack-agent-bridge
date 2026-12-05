import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  ACTIONS,
  ACTIVITY_STEPS_SHOWN,
  type ActivityStep,
  type ActivityView,
  type ApprovalContext,
  activityCard,
  approvalCard,
  approvalResolved,
  cardMessage,
  controlCard,
  errorCard,
  finishedActivity,
  helpText,
  INLINE_DETAIL_LIMIT,
  inertLine,
  mentionPrefix,
  notices,
  type SessionView,
  type StatusSession,
  sanitizeCode,
  statusText,
  withMention,
} from '../../src/core/render.ts';
import type { Button, Card, ErrorClass, PermissionRequest, TurnOutcome } from '../../src/core/types.ts';

// ----------------------------------------------------------------------------- fixtures and helpers

const SESSION = 'sess_0000000001';
const APPROVAL = 'appr_0000000001';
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

/** What the chat service accepts for one card. A card beyond any of these is rejected, not truncated. */
const SERVICE = {
  lines: 40,
  lineChars: 3000,
  headerChars: 150,
  buttons: 5,
  labelChars: 75,
  valueChars: 2000,
  confirmTitleChars: 100,
  confirmTextChars: 300,
  confirmButtonChars: 30,
} as const;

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
  assert.ok(candidate.label.trim() !== '' && candidate.label.length <= SERVICE.labelChars, `${label}: label`);
  assert.match(candidate.label, HANGUL, `${label}: label is not Korean`);
  assert.ok(candidate.value !== '' && candidate.value.length <= SERVICE.valueChars, `${label}: value`);
  if (candidate.confirm !== undefined) {
    const { title, text: body, confirm, deny } = candidate.confirm;
    assert.ok(title.trim() !== '' && title.length <= SERVICE.confirmTitleChars, `${label}: confirm title`);
    assert.ok(body.trim() !== '' && body.length <= SERVICE.confirmTextChars, `${label}: confirm text`);
    assert.ok(confirm.trim() !== '' && confirm.length <= SERVICE.confirmButtonChars, `${label}: confirm`);
    assert.ok(deny.trim() !== '' && deny.length <= SERVICE.confirmButtonChars, `${label}: deny`);
    for (const part of [title, body, confirm, deny]) assert.match(part, HANGUL, `${label}: confirm text`);
  }
}

/** Everything that must hold for any card the bridge posts. */
function assertCard(card: Card, label: string): void {
  assert.notEqual(card.fallback.trim(), '', `${label}: empty fallback`);
  assertInertMarkup(card.fallback, `${label} fallback`);
  assert.ok(
    card.lines.length > 0 && card.lines.length < SERVICE.lines,
    `${label}: ${card.lines.length} lines`,
  );
  for (const [index, line] of card.lines.entries()) {
    assert.notEqual(line.trim(), '', `${label}: line ${index + 1} is blank`);
    assert.ok(line.length < SERVICE.lineChars, `${label}: line ${index + 1} has ${line.length} characters`);
    assert.ok(!line.includes('\n'), `${label}: line ${index + 1} holds a line break`);
    assertInertMarkup(line, `${label} line ${index + 1}`);
  }
  if (card.header !== undefined) {
    assert.ok(card.header.trim() !== '' && card.header.length <= SERVICE.headerChars, `${label}: header`);
    assertInertMarkup(card.header, `${label} header`);
  }
  if (card.code !== undefined) {
    assert.notEqual(card.code.trim(), '', `${label}: blank code`);
    assert.doesNotMatch(card.code.replace(/[\n\t]/g, ''), INVISIBLE, `${label}: invisible character in code`);
  }
  const buttons = card.buttons ?? [];
  assert.ok(buttons.length <= SERVICE.buttons, `${label}: ${buttons.length} buttons`);
  assert.equal(new Set(actionIds(card)).size, buttons.length, `${label}: an action id is repeated`);
  for (const candidate of buttons) assertButton(candidate, `${label} button ${candidate.actionId}`);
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
    for (const max of [10, 11, 12]) {
      const emoji = inertLine('🙂'.repeat(50), max);
      assert.ok(emoji.isWellFormed() && emoji.endsWith('…') && emoji.length <= max, `max ${max}: ${emoji}`);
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
    for (const lead of ['', 'a']) {
      const { card } = approvalCard(request({ detail: lead + '🙂'.repeat(3000) }), context());
      assert.ok(card.code?.isWellFormed(), `lead ${JSON.stringify(lead)}`);
    }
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
  const outcomes = [
    ['approved', '✅ 승인함 · npm test'],
    ['denied', '🚫 거부함 · npm test'],
    ['superseded', '↩️ 답글을 받아 거부함 · npm test'],
    ['expired', '⌛ 만료됨 · npm test'],
  ] as const;

  for (const [outcome, line] of outcomes) {
    it(`replaces the card with one line and no buttons: ${outcome}`, () => {
      const card = approvalResolved(outcome, 'npm test');
      assert.deepEqual(card, { fallback: line, lines: [line] });
      assertCard(card, outcome);
    });
  }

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
  const classes: readonly (readonly [errorClass: ErrorClass, sentence: RegExp, buttons: string[]])[] = [
    ['credentials', /자격증명 문제로 작업을 진행할 수 없습니다/, []],
    ['throttled', /요청을 제한하고 있어/, [ACTIONS.resume]],
    ['network', /네트워크 오류로/, [ACTIONS.resume]],
    ['limit', /한도\(턴 수·시간·토큰\)에 도달해/, [ACTIONS.resume, ACTIONS.startFresh]],
    ['interrupted', /작업을 중단했습니다/, [ACTIONS.resume, ACTIONS.startFresh]],
    ['unknown', /알 수 없는 오류로/, [ACTIONS.resume, ACTIONS.startFresh]],
  ];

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
    assert.ok(line.length > 2800 && line.length < SERVICE.lineChars, String(line.length));
    assert.match(line, /&amp;…$/);
    assertCard(card, 'long alias line');
  });

  it('keeps every notice short, with its first line as the fallback', () => {
    const all = [
      notices.foreignThread('mbp'),
      notices.noSession(),
      notices.needsBinding(['a']),
      notices.attachmentsUnsupported(),
      notices.unknownProject('x', ['a']),
      notices.unknownCommand('x'),
      notices.queued(1),
      notices.restarted(),
      notices.offlineGap(5),
    ];
    for (const card of all) {
      assert.ok(card.lines.length <= 3, card.fallback);
      assert.equal(card.lines[0], card.fallback);
      assert.match(card.fallback, HANGUL);
      assert.equal(card.code, undefined);
      assert.equal(card.header, undefined);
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
  const OWNER = 'U0000000001';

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
      assert.ok(mentioned.lines.length < SERVICE.lines);
    }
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
      ['queued', notices.queued(2)],
    ];
    for (const [name, card] of cards) {
      assertCard(card, name);
      assert.match(card.fallback, HANGUL, `${name}: fallback is not Korean`);
      assert.match(text(card), HANGUL, `${name}: lines are not Korean`);
    }
  });

  it('builds the same card from the same input', () => {
    assert.deepEqual(approvalCard(request(), context()), approvalCard(request(), context()));
    assert.deepEqual(
      activityCard(activity({ steps: steps(7) })),
      activityCard(activity({ steps: steps(7) })),
    );
  });
});
