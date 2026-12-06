import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import type { BaseEnv } from '../../src/adapters/env.ts';
import { agentEnvironment, LaunchError } from '../../src/adapters/launch.ts';
import type { Config } from '../../src/config.ts';
import { parseConfig } from '../../src/config.ts';
import type { AgentEvent, AgentKind, ErrorClass, TurnOutcome } from '../../src/core/types.ts';
import {
  LIVE_ANSWER_KEPT,
  LIVE_CLOSE_MS,
  LIVE_MAX_RETRIES,
  LIVE_PROMPT,
  LIVE_TIMEOUT_MS,
  type LiveCheckDeps,
  LiveCheckError,
  liveTurn,
} from '../../src/live-check.ts';
import type { AgentDriver, AgentSession, Logger } from '../../src/ports.ts';
import {
  answerTurn,
  eachSend,
  endTurn,
  FakeDriver,
  ignoresInterrupt,
  permissionRequest,
  plainAnswer,
  type Script,
} from '../fakes/fake-driver.ts';

const MODEL = 'claude-test-model';

/** A value of `agent.env` that no message and no log line may hold. Assembled at run time. */
const SECRET = ['planted', 'bedrock', 'key', 'marker'].join('-');

/** What a model service says when it fails. No message and no log line may hold it either. */
const SERVICE_TEXT = 'ServiceUnavailableException: PLANTED-SERVICE-TEXT for arn:aws:bedrock:eu-west-9';

/** No test here may hang: a turn that never ends is given up by the check itself. */
const QUICK = { timeout: 20_000 } as const;

type LogEntry = { level: string; message: string; fields: unknown };

type Machine = {
  home: string;
  /** The directory the configuration directory of a turn is made in. */
  tmp: string;
  config: Config;
  deps: LiveCheckDeps;
  driver: FakeDriver;
  log: LogEntry[];
};

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function recordingLogger(log: LogEntry[]): Logger {
  const at =
    (level: string) =>
    (message: string, fields?: Record<string, unknown>): void => {
      log.push({ level, message, fields });
    };
  return { info: at('info'), warn: at('warn'), error: at('error') };
}

/**
 * A machine with three projects of which the middle one is the default, an `agent.env` that
 * holds a key, and a scripted driver.
 */
function machine(options: { agents?: Record<string, unknown>; driver?: FakeDriver } = {}): Machine {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-live-')));
  homes.push(home);
  const tmp = join(home, 'tmp');
  for (const name of ['alpha', 'scratch', 'zeta', 'tmp']) mkdirSync(join(home, name));
  const config = parseConfig(
    {
      machine: { name: 'testbox' },
      slack: { teamId: 'T0000000001', ownerUserId: 'U0000000001' },
      defaults: { agent: 'claude', project: 'scratch' },
      projects: { alpha: { path: '~/alpha' }, scratch: { path: '~/scratch' }, zeta: { path: '~/zeta' } },
      agents: { claude: { model: MODEL, effort: 'medium', region: 'us-east-1' }, ...options.agents },
    },
    { home },
  );
  const base: BaseEnv = { path: '/usr/bin:/bin', home, tmpdir: tmp };
  const driver = options.driver ?? new FakeDriver();
  const log: LogEntry[] = [];
  const deps: LiveCheckDeps = {
    home,
    base,
    agentSecrets: { AWS_BEARER_TOKEN_BEDROCK: SECRET },
    logger: recordingLogger(log),
    overrides: { driver },
  };
  return { home, tmp, config, deps, driver, log };
}

/** The sentence a live turn is rejected with. Fails when it resolves or rejects with anything else. */
async function rejection(run: Machine, agent: AgentKind = 'claude'): Promise<string> {
  try {
    await liveTurn(agent, run.config, run.deps);
  } catch (error) {
    assert.ok(error instanceof LiveCheckError, `rejected with ${String(error)}`);
    assert.equal(error.name, 'LiveCheckError');
    return error.message;
  }
  return assert.fail('the live turn resolved');
}

/** What holds after every live turn, however it went. */
function assertTidy(run: Machine): void {
  run.driver.assertClean();
  for (const session of run.driver.sessions) {
    assert.ok(session.ended, 'the agent has ended');
    assert.ok(session.closed || session.callsAfterEnd.includes('close'), 'the agent was told to close');
    assert.ok(session.streamEnded, 'its events were read to the end');
  }
  assert.deepEqual(readdirSync(run.tmp), [], 'the configuration directory of the turn is gone');
  const said = JSON.stringify(run.log);
  for (const hidden of [SECRET, 'PLANTED-SERVICE-TEXT', LIVE_PROMPT]) {
    assert.equal(said.includes(hidden), false, `a log line holds ${hidden.slice(0, 12)}`);
  }
}

/**
 * A turn that says something and then ends the way a driver reports a turn that did not
 * complete: only its outcome can be why it is rejected.
 */
const ending = (outcome: TurnOutcome, error?: { class: ErrorClass; message: string }): Script =>
  eachSend(async (session) => {
    session.emit({ type: 'turn_start' });
    session.emit({ type: 'text', text: 'OK' });
    session.emit(error === undefined ? { type: 'turn_end', outcome } : { type: 'turn_end', outcome, error });
  });

/**
 * A driver whose one session does exactly what the test says, for what `FakeDriver` refuses to
 * play: a stream that ends or breaks without a word, a send or a close that fails, and events
 * that are no events.
 */
function oddDriver(play: {
  events: readonly unknown[];
  /**
   * What the stream does after its events: end, wait for the close, fail to be read, or go on
   * until the test says so (a promise), whatever has become of the close.
   */
  after?: 'end' | 'wait' | Error | Promise<void>;
  send?: Error;
  close?: Error;
}): { driver: AgentDriver; closes: () => number; sent: string[] } {
  const closed = Promise.withResolvers<void>();
  const sent: string[] = [];
  let closes = 0;
  async function* stream(): AsyncGenerator<AgentEvent> {
    for (const event of play.events) yield event as AgentEvent;
    if (play.after instanceof Error) throw play.after;
    if (play.after === 'wait') await closed.promise;
    if (play.after instanceof Promise) await play.after;
  }
  const session: AgentSession = {
    events: stream(),
    send: async (text) => {
      sent.push(text);
      if (play.send !== undefined) throw play.send;
    },
    setMode: async () => 'now',
    interrupt: async () => {},
    close: async () => {
      closes += 1;
      closed.resolve();
      if (play.close !== undefined) throw play.close;
    },
    processGroups: () => ({ groups: [], readAt: 0 }),
  };
  const driver: AgentDriver = { agent: 'claude', unsandboxed: true, open: async () => session };
  return { driver, closes: () => closes, sent };
}

const announced: AgentEvent = { type: 'session', agentSessionId: 'agent-session-1', model: MODEL };
const answered: readonly AgentEvent[] = [
  announced,
  { type: 'turn_start' },
  { type: 'text', text: 'OK' },
  { type: 'usage', inputTokens: 1, outputTokens: 1 },
  { type: 'turn_end', outcome: 'completed' },
];

// ----------------------------------------------------------------------------- the turn

describe('liveTurn', () => {
  it('resolves with the model the agent reported and the text it answered', QUICK, async () => {
    const run = machine();
    run.driver.script(plainAnswer('OK'));

    assert.deepEqual(await liveTurn('claude', run.config, run.deps), { model: MODEL, answer: 'OK' });

    const [session] = run.driver.sessions;
    assert.ok(session !== undefined && run.driver.sessions.length === 1);
    assert.deepEqual(
      session.sends.map((message) => message.text),
      [LIVE_PROMPT],
      'one message was sent',
    );
    assert.equal(session.closed, true);
    assertTidy(run);
  });

  it(
    'opens the agent as the daemon would: default project, fence, model, effort, instructions, ask mode, and its environment but for the retries',
    QUICK,
    async () => {
      const run = machine();
      run.driver.script(plainAnswer('OK'));
      writeFileSync(join(run.home, 'scratch', 'CLAUDE.md'), 'Run the tests first.\n');

      await liveTurn('claude', run.config, run.deps);

      const spec = run.driver.opened[0];
      assert.ok(spec !== undefined);
      assert.equal(spec.agent, 'claude');
      assert.equal(spec.mode, 'ask');
      assert.equal(spec.model, MODEL);
      assert.equal(spec.effort, 'medium');
      assert.equal(spec.resume, undefined);
      assert.equal(spec.fence.cwd, join(run.home, 'scratch'));
      assert.ok(spec.fence.protectedPaths.includes(join(run.home, '.ssh')));
      assert.ok(spec.fence.protectedPaths.includes(join(run.home, '.config', 'slack-agent-bridge')));
      assert.deepEqual(spec.fence.secretNames, ['.env', '.env.*']);
      assert.ok(spec.instructions.includes('This machine is called "testbox".'));
      assert.ok(spec.instructions.endsWith('## CLAUDE.md\n\nRun the tests first.'));
      assert.deepEqual(spec.env, {
        PATH: '/usr/bin:/bin',
        HOME: run.home,
        TMPDIR: run.tmp,
        LANG: 'en_US.UTF-8',
        AWS_BEARER_TOKEN_BEDROCK: SECRET,
        CLAUDE_CODE_USE_BEDROCK: '1',
        AWS_REGION: 'us-east-1',
        CLAUDE_CODE_MAX_RETRIES: '1',
      });
      assertTidy(run);
    },
  );

  it(
    'lets the agent ask the model service again once, whatever agent.env says: the one difference to the daemon',
    QUICK,
    async () => {
      assert.equal(LIVE_MAX_RETRIES, 1);
      const files: readonly Record<string, string>[] = [
        { AWS_BEARER_TOKEN_BEDROCK: SECRET },
        { AWS_BEARER_TOKEN_BEDROCK: SECRET, CLAUDE_CODE_MAX_RETRIES: '10' },
        { AWS_BEARER_TOKEN_BEDROCK: SECRET, CLAUDE_CODE_MAX_RETRIES: '0', API_TIMEOUT_MS: '600000' },
        { CLAUDE_CODE_MAX_RETRIES: 'many', AWS_BEARER_TOKEN_BEDROCK: SECRET },
      ];
      for (const agentSecrets of files) {
        const run = machine();
        run.driver.script(plainAnswer('OK'));
        run.deps.agentSecrets = { ...agentSecrets };

        await liveTurn('claude', run.config, run.deps);

        // What the daemon gives its agents, with that one variable in place of whatever stood there.
        const daemon = agentEnvironment(run.deps.base, 'claude', 'us-east-1', agentSecrets);
        assert.equal(daemon.CLAUDE_CODE_MAX_RETRIES, agentSecrets.CLAUDE_CODE_MAX_RETRIES);
        assert.deepEqual(run.driver.opened[0]?.env, { ...daemon, CLAUDE_CODE_MAX_RETRIES: '1' });
        assert.deepEqual(run.deps.agentSecrets, agentSecrets, 'what it was handed is left as it was');
        assertTidy(run);
      }
    },
  );

  it('gives the agent the environment of the builder it was handed instead of its own', QUICK, async () => {
    const run = machine();
    run.driver.script(plainAnswer('OK'));
    const asked: unknown[] = [];
    run.deps.overrides = {
      driver: run.driver,
      agentEnvironment: (base, agent, region, secrets) => {
        asked.push([base, agent, region, secrets]);
        return { PATH: base.path, HOME: base.home, ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' };
      },
    };

    await liveTurn('claude', run.config, run.deps);

    assert.deepEqual(asked, [[run.deps.base, 'claude', 'us-east-1', run.deps.agentSecrets]]);
    assert.deepEqual(run.driver.opened[0]?.env, {
      PATH: '/usr/bin:/bin',
      HOME: run.home,
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
      CLAUDE_CODE_MAX_RETRIES: '1',
    });
    assertTidy(run);
  });

  it(
    'sets the retries in the environment of that builder too, and leaves what it built as it was',
    QUICK,
    async () => {
      const run = machine();
      run.driver.script(plainAnswer('OK'));
      const built = { PATH: '/usr/bin:/bin', CLAUDE_CODE_MAX_RETRIES: '10' };
      run.deps.overrides = { driver: run.driver, agentEnvironment: () => built };

      await liveTurn('claude', run.config, run.deps);

      assert.deepEqual(run.driver.opened[0]?.env, { PATH: '/usr/bin:/bin', CLAUDE_CODE_MAX_RETRIES: '1' });
      assert.deepEqual(built, { PATH: '/usr/bin:/bin', CLAUDE_CODE_MAX_RETRIES: '10' });
      assertTidy(run);
    },
  );

  it('denies every permission request: the turn needs no tool', QUICK, async () => {
    const run = machine();
    run.driver.script(
      eachSend(async (session) => {
        session.emit({ type: 'turn_start' });
        const first = await session.decide(permissionRequest({ id: 'req-1' }));
        const second = await session.decide(
          permissionRequest({ id: 'req-2', kind: 'command', tool: 'Bash', command: 'id', escalation: true }),
        );
        const denied = [first, second].every((decision) => typeof decision === 'object' && !decision.allow);
        session.emit({ type: 'text', text: denied ? 'OK' : 'A TOOL WAS ALLOWED' });
        endTurn(session);
      }),
    );

    assert.deepEqual(await liveTurn('claude', run.config, run.deps), { model: MODEL, answer: 'OK' });

    const decisions = run.driver.sessions[0]?.decisions ?? [];
    assert.deepEqual(
      decisions.map((record) => [record.asked, record.outcome, record.decision?.allow]),
      [
        [true, 'denied', false],
        [true, 'denied', false],
      ],
    );
    assertTidy(run);
  });

  it(
    'keeps the turn in a configuration directory of its own below tmpdir, which only the owner can enter',
    QUICK,
    async () => {
      const run = machine();
      const during: string[][] = [];
      run.driver.script(
        eachSend(async (session) => {
          const names = readdirSync(run.tmp);
          during.push(
            names.map((name) => `${name} ${(statSync(join(run.tmp, name)).mode & 0o777).toString(8)}`),
          );
          await answerTurn(session, 'OK');
        }),
      );

      await liveTurn('claude', run.config, run.deps);

      assert.equal(during.length, 1);
      assert.equal(during[0]?.length, 1);
      assert.match(during[0]?.[0] ?? '', /^slack-agent-bridge-live-\S+ 700$/);
      assert.deepEqual(readdirSync(run.tmp), [], 'it is removed afterwards');
      assert.deepEqual(
        readdirSync(run.home).sort(),
        ['alpha', 'scratch', 'tmp', 'zeta'],
        'nothing else was made in the home directory',
      );
      assertTidy(run);
    },
  );

  it(
    'reads on to the end of the events after the turn has ended, and takes nothing from them',
    QUICK,
    async () => {
      const run = machine();
      const odd = oddDriver({
        events: [
          ...answered,
          { type: 'text', text: 'LATER' },
          { type: 'fatal', message: 'late', resumable: true },
        ],
      });
      run.deps.overrides = { driver: odd.driver };

      assert.deepEqual(await liveTurn('claude', run.config, run.deps), { model: MODEL, answer: 'OK' });
      assert.equal(odd.closes() >= 1, true);
      assert.deepEqual(odd.sent, [LIVE_PROMPT]);
    },
  );

  it('skips what is no event, and text that is no text', QUICK, async () => {
    const run = machine();
    const odd = oddDriver({
      events: [
        null,
        7,
        'turn_end',
        announced,
        { type: 'text', text: 7 },
        { type: 'text', text: 'OK' },
        answered[4],
      ],
    });
    run.deps.overrides = { driver: odd.driver };
    assert.deepEqual(await liveTurn('claude', run.config, run.deps), { model: MODEL, answer: 'OK' });
  });

  it('resolves although the close of the agent fails, and says so in the log by name', QUICK, async () => {
    const run = machine();
    const odd = oddDriver({ events: answered, close: new RangeError(`close broke ${SECRET}`) });
    run.deps.overrides = { driver: odd.driver };

    assert.deepEqual(await liveTurn('claude', run.config, run.deps), { model: MODEL, answer: 'OK' });

    assert.ok(odd.closes() >= 1);
    assert.deepEqual(
      run.log.map((entry) => [entry.level, entry.fields]),
      [['warn', { error: 'RangeError' }]],
    );
    assert.deepEqual(readdirSync(run.tmp), []);
  });
});

// ----------------------------------------------------------------------------- the end of the agent

describe('the agent of a live turn', () => {
  /** One turn of the event loop: everything that was ready to run has run. */
  const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

  /** Lets what is ready run until `done` holds. No timer is waited for. */
  async function until(done: () => boolean, what: string): Promise<void> {
    for (let turn = 0; turn < 200 && !done(); turn += 1) await nextTurn();
    assert.ok(done(), `waited in vain for ${what}`);
  }

  /** Lets everything run that is ready to run, also what that makes ready. */
  async function settle(): Promise<void> {
    for (let turn = 0; turn < 20; turn += 1) await nextTurn();
  }

  /** A machine whose driver does not get done removing an agent until the test says so. */
  const slowToEnd = (): Machine => machine({ driver: new FakeDriver({ holdEnd: true }) });

  it(
    'is waited for: the check settles when the agent has ended, not when it was told to',
    QUICK,
    async () => {
      const run = slowToEnd();
      run.driver.script(plainAnswer('OK'));
      let settled = false;
      const turn = liveTurn('claude', run.config, run.deps).finally(() => {
        settled = true;
      });

      await until(() => run.driver.sessions[0]?.closed === true, 'the agent to be closed');
      await settle();
      assert.equal(settled, false, 'the agent has not ended yet');
      assert.equal(readdirSync(run.tmp).length, 1, 'and its configuration directory is still there');

      run.driver.sessions[0]?.releaseEnd();
      assert.deepEqual(await turn, { model: MODEL, answer: 'OK' });
      assertTidy(run);
    },
  );

  it(
    'is waited for until its events have ended, also when its close has settled long before',
    QUICK,
    async () => {
      const run = machine();
      const removed = Promise.withResolvers<void>();
      const odd = oddDriver({ events: answered, after: removed.promise });
      run.deps.overrides = { driver: odd.driver };
      let settled = false;
      const turn = liveTurn('claude', run.config, run.deps).finally(() => {
        settled = true;
      });

      await until(() => odd.closes() >= 1, 'the agent to be closed');
      await settle();
      assert.equal(settled, false, 'the driver has not removed the agent yet');

      removed.resolve();
      assert.deepEqual(await turn, { model: MODEL, answer: 'OK' });
      assert.deepEqual(readdirSync(run.tmp), []);
    },
  );

  it(
    'is given up when it has not ended LIVE_CLOSE_MS after its close, and the answer stands',
    QUICK,
    async (t) => {
      assert.equal(LIVE_CLOSE_MS, 45_000);
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const run = slowToEnd();
      run.driver.script(plainAnswer('OK'));
      let settled = false;
      const turn = liveTurn('claude', run.config, run.deps).finally(() => {
        settled = true;
      });
      await until(() => run.driver.sessions[0]?.closed === true, 'the agent to be closed');

      t.mock.timers.tick(LIVE_CLOSE_MS - 1);
      await settle();
      assert.equal(settled, false, 'the agent still has time to end');
      t.mock.timers.tick(1);

      assert.deepEqual(await turn, { model: MODEL, answer: 'OK' });
      assert.deepEqual(run.log, [
        { level: 'error', message: 'the agent of the live check did not end in time', fields: {} },
      ]);
      assert.deepEqual(readdirSync(run.tmp), [], 'the configuration directory is removed all the same');
      run.driver.sessions[0]?.releaseEnd();
      run.driver.assertClean();
    },
  );

  it('leaves no timer running behind it, however the turn went', QUICK, async (t) => {
    // Every timer started while the check runs, until it is cleared.
    const running = new Set<unknown>();
    const start = globalThis.setTimeout;
    const clear = globalThis.clearTimeout;
    t.mock.method(globalThis, 'setTimeout', ((...args: Parameters<typeof setTimeout>) => {
      const timer = start(...args);
      running.add(timer);
      return timer;
    }) as typeof setTimeout);
    t.mock.method(globalThis, 'clearTimeout', ((timer: Parameters<typeof clearTimeout>[0]) => {
      running.delete(timer);
      clear(timer);
    }) as typeof clearTimeout);

    const ways: readonly Parameters<typeof oddDriver>[0][] = [
      { events: answered },
      { events: [announced, { type: 'turn_end', outcome: 'failed' }] },
      { events: [], after: 'end' },
      { events: answered, close: new Error('the close failed') },
    ];
    for (const play of ways) {
      const run = machine();
      run.deps.overrides = { driver: oddDriver(play).driver };
      await liveTurn('claude', run.config, run.deps).catch(() => {});
      assert.equal(running.size, 0, 'a timer of the check is still running');
    }

    const opening = machine();
    opening.driver.failNextOpen(new Error('no agent'));
    await rejection(opening);
    assert.equal(running.size, 0, 'a timer of a check whose agent did not open is still running');
  });

  it(
    'is given up in the same way after a turn that did not succeed, and the sentence stands',
    QUICK,
    async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const run = slowToEnd();
      run.driver.script(ignoresInterrupt());
      run.deps.timeoutMs = 1000;
      const turn = rejection(run);
      await until(() => run.driver.sessions[0]?.sends.length === 1, 'the message to be sent');

      t.mock.timers.tick(1000);
      await until(() => run.driver.sessions[0]?.closed === true, 'the agent to be closed');
      t.mock.timers.tick(LIVE_CLOSE_MS);

      assert.match(await turn, /정해진 시간 안에/);
      assert.deepEqual(
        run.log.map((entry) => [entry.level, entry.message]),
        [
          ['warn', 'the live check did not succeed'],
          ['error', 'the agent of the live check did not end in time'],
        ],
      );
      assert.deepEqual(readdirSync(run.tmp), []);
      run.driver.sessions[0]?.releaseEnd();
      run.driver.assertClean();
    },
  );
});

// ----------------------------------------------------------------------------- the answer

describe('the answer of a live turn', () => {
  const answerOf = async (...texts: string[]): Promise<string> => {
    const run = machine();
    run.driver.script(
      eachSend(async (session) => {
        session.emit({ type: 'turn_start' });
        for (const text of texts) session.emit({ type: 'text', text });
        endTurn(session);
      }),
    );
    const { answer } = await liveTurn('claude', run.config, run.deps);
    assertTidy(run);
    return answer;
  };

  it('is one line without anything a terminal would act on', QUICK, async () => {
    const rows: readonly (readonly [readonly string[], string])[] = [
      [['OK'], 'OK'],
      [['  OK \n'], 'OK'],
      [['OK', 'and more'], 'OK and more'],
      [
        ['first line\nsecond line\r\nthird\u2028fourth\u2029fifth'],
        'first line second line third fourth fifth',
      ],
      [['\u001b[31mred\u001b[0m \u001b]0;title\u0007 bell\u0008 \u009b2J'], '[31mred [0m ]0;title bell 2J'],
      [['tab\tseparated\u0000null'], 'tab separated null'],
      [['right\u202eto\u200bleft\u2066x\ufeff'], 'right to left x'],
      [['\ud83d half \udc00'], '� half �'],
      [['한글 답변 👍'], '한글 답변 👍'],
    ];
    for (const [texts, expected] of rows) assert.equal(await answerOf(...texts), expected);
  });

  it('is at most LIVE_ANSWER_KEPT characters, and says when it was cut', QUICK, async () => {
    assert.equal(LIVE_ANSWER_KEPT, 200);
    const exact = 'x'.repeat(LIVE_ANSWER_KEPT);
    assert.equal(await answerOf(exact), exact);
    assert.equal(await answerOf(`${exact}y`), `${'x'.repeat(LIVE_ANSWER_KEPT - 1)}…`);
    const long = await answerOf('word '.repeat(1000));
    assert.ok(long.length <= LIVE_ANSWER_KEPT && long.endsWith('…'), long);
    // A cut never leaves half of a character that takes two code units.
    const pairs = await answerOf(`${'x'.repeat(LIVE_ANSWER_KEPT - 2)}👍👍`);
    assert.equal(pairs, `${'x'.repeat(LIVE_ANSWER_KEPT - 2)}…`);
    assert.equal(pairs.isWellFormed(), true);
  });
});

// ----------------------------------------------------------------------------- rejections

describe('a live turn that does not succeed', () => {
  /** Every sentence a test saw, by the way the turn went wrong: each way has a sentence of its own. */
  const sentences = new Map<string, string>();
  const seen = (way: string, sentence: string): string => {
    sentences.set(way, sentence);
    assert.match(sentence, /[가-힣]/, `${way}: a Korean sentence`);
    assert.equal(/[\n\r]/.test(sentence), false, `${way}: one sentence`);
    assert.ok(sentence.endsWith('.'), `${way}: ${sentence}`);
    for (const hidden of [SECRET, 'PLANTED-SERVICE-TEXT', 'ServiceUnavailable', 'arn:aws']) {
      assert.equal(sentence.includes(hidden), false, `${way}: the sentence holds ${hidden}`);
    }
    return sentence;
  };

  it('passes on why an agent that is not configured cannot be used', QUICK, async () => {
    const run = machine({ driver: new FakeDriver({ agent: 'codex' }) });
    assert.equal(
      seen('not configured', await rejection(run, 'codex')),
      '이 머신에 설정되지 않은 에이전트입니다.',
    );
    assert.equal(run.driver.opened.length, 0);
    assertTidy(run);
  });

  it('passes on that this version runs no other agent than Claude', QUICK, async () => {
    const run = machine({
      agents: { codex: { model: 'codex-test-model', region: 'us-east-1' } },
      driver: new FakeDriver({ agent: 'codex' }),
    });
    assert.equal(seen('not run', await rejection(run, 'codex')), '이 버전은 Claude만 실행할 수 있습니다.');
    assert.equal(run.driver.opened.length, 0);
    assertTidy(run);
  });

  it('passes on why the default project cannot be opened', QUICK, async () => {
    const run = machine();
    rmSync(join(run.home, 'scratch'), { recursive: true });
    assert.equal(seen('no project', await rejection(run)), '프로젝트 디렉터리가 없거나 디렉터리가 아닙니다.');
    assert.equal(run.driver.opened.length, 0);
    assertTidy(run);
  });

  it('says so when no agent environment can be built, without the reason of the builder', QUICK, async () => {
    const refused = machine();
    refused.deps.agentSecrets = { AWS_BEARER_TOKEN_BEDROCK: SECRET, SLACK_BOT_TOKEN: SECRET };
    const sentence = seen('no environment', await rejection(refused));
    assert.equal(sentence.includes('SLACK_BOT_TOKEN'), false);
    assertTidy(refused);

    const thrown = machine();
    thrown.deps.overrides = {
      driver: thrown.driver,
      agentEnvironment: () => {
        throw new Error(`cannot build with ${SECRET}`);
      },
    };
    assert.equal(await rejection(thrown), sentence);
    assert.deepEqual(
      thrown.log.map((entry) => entry.fields),
      [{ error: 'Error' }],
    );
    assertTidy(thrown);
  });

  it('says so when its configuration directory cannot be made', QUICK, async () => {
    const run = machine();
    rmSync(run.tmp, { recursive: true });
    seen('no directory', await rejection(run));
    assert.equal(run.driver.opened.length, 0);
    run.driver.assertClean();
  });

  it('says so when the driver it was handed runs another agent', QUICK, async () => {
    const run = machine({ driver: new FakeDriver({ agent: 'codex' }) });
    seen('no driver', await rejection(run));
    assert.equal(run.driver.opened.length, 0);
    assertTidy(run);
  });

  it('says so when the agent cannot be opened, without the reason of the driver', QUICK, async () => {
    const run = machine();
    run.driver.script(plainAnswer('OK'));
    run.driver.failNextOpen(new Error(`spawn failed: ${SERVICE_TEXT} ${SECRET}`));
    const sentence = seen('open failed', await rejection(run));
    assertTidy(run);

    const thrower = machine();
    thrower.deps.overrides = {
      driver: {
        agent: 'claude',
        unsandboxed: true,
        open: () => {
          throw new TypeError(`no such binary ${SECRET}`);
        },
      },
    };
    assert.equal(await rejection(thrower), sentence);
    assert.deepEqual(readdirSync(thrower.tmp), []);
  });

  it('passes on the message of a LaunchError that a driver opens with', QUICK, async () => {
    const run = machine();
    run.driver.script(plainAnswer('OK'));
    run.driver.failNextOpen(new LaunchError('이 작업을 시작할 수 없습니다.'));
    assert.equal(await rejection(run), '이 작업을 시작할 수 없습니다.');
    assertTidy(run);
  });

  it(
    'rejects when the agent reports another model than the configured one, and names it',
    QUICK,
    async () => {
      const run = machine();
      run.driver.script(async (session) => {
        await session.nextSend();
        session.announce('another-model');
        await answerTurn(session, 'OK');
        await session.untilEnded();
      });
      const sentence = seen('another model', await rejection(run));
      assert.ok(sentence.includes('another-model'), sentence);
      assert.equal(run.driver.sessions[0]?.closed, true);
      assertTidy(run);
    },
  );

  it(
    'rejects when the model changes in the middle, or is reported in a form that is no name',
    QUICK,
    async () => {
      const changed = machine();
      changed.driver.script(async (session) => {
        await session.nextSend();
        session.announce();
        session.emit({ type: 'turn_start' });
        session.emit({
          type: 'session',
          agentSessionId: session.agentSessionId,
          model: 'swapped\u001b[2J\nmodel',
        });
        session.emit({ type: 'text', text: 'OK' });
        endTurn(session);
        await session.untilEnded();
      });
      const named = await rejection(changed);
      assert.ok(named.includes('swapped [2J model'), named);
      assertTidy(changed);

      const nameless = machine();
      const odd = oddDriver({
        events: [{ type: 'session', agentSessionId: 'x', model: 7 }, ...answered.slice(1)],
      });
      nameless.deps.overrides = { driver: odd.driver };
      assert.match(await rejection(nameless), /다른 모델/);
      assert.ok(odd.closes() >= 1);
    },
  );

  it('rejects when the agent never says which model it runs', QUICK, async () => {
    const run = machine();
    run.driver.script(async (session) => {
      await session.nextSend();
      await answerTurn(session, 'OK');
      await session.untilEnded();
    });
    seen('no model', await rejection(run));
    assertTidy(run);
  });

  const FAILURES: readonly (readonly [ErrorClass | undefined, way: string, RegExp])[] = [
    ['credentials', 'failed: credentials', /자격증명/],
    ['throttled', 'failed: rate limit', /요청 한도/],
    ['network', 'failed: network', /연결하지 못해/],
    ['server', 'failed: server', /서비스 쪽의 오류/],
    ['unknown', 'failed: other', /알 수 없는 이유/],
    ['limit', 'failed: other', /알 수 없는 이유/],
    ['interrupted', 'failed: other', /알 수 없는 이유/],
    [undefined, 'failed: other', /알 수 없는 이유/],
  ];
  for (const [kind, way, says] of FAILURES) {
    it(`names the kind of failure of a turn that failed with ${kind ?? 'no error'}`, QUICK, async () => {
      const run = machine();
      run.driver.script(
        ending('failed', kind === undefined ? undefined : { class: kind, message: SERVICE_TEXT }),
      );
      assert.match(seen(way, await rejection(run)), says);
      assertTidy(run);
    });
  }

  it('takes a kind of failure it does not know for another kind', QUICK, async () => {
    for (const kind of ['constructor', 'toString', 'quota', '', 7, null]) {
      const run = machine();
      const odd = oddDriver({
        events: [
          announced,
          { type: 'turn_end', outcome: 'failed', error: { class: kind, message: SERVICE_TEXT } },
        ],
      });
      run.deps.overrides = { driver: odd.driver };
      assert.equal(await rejection(run), sentences.get('failed: other'), String(kind));
      assert.equal(JSON.stringify(run.log).includes('quota'), false, 'a name it does not know is not logged');
    }
  });

  it('names what a driver throws as an error, also when it cannot even be read', QUICK, async () => {
    /** An error whose name, message and code throw when they are read. */
    const unreadable = (): Error =>
      new Proxy(new Error('hidden'), {
        get() {
          throw new RangeError('this error cannot be read');
        },
      });

    const unopened = machine();
    unopened.driver.script(plainAnswer('OK'));
    unopened.driver.failNextOpen(unreadable());
    assert.equal(await rejection(unopened), sentences.get('open failed'));
    assert.deepEqual(
      unopened.log.map((entry) => entry.fields),
      [{ reason: 'open failed:Error' }],
    );
    assertTidy(unopened);

    const unclosed = machine();
    unclosed.deps.overrides = { driver: oddDriver({ events: answered, close: unreadable() }).driver };
    assert.deepEqual(await liveTurn('claude', unclosed.config, unclosed.deps), {
      model: MODEL,
      answer: 'OK',
    });
    assert.deepEqual(
      unclosed.log.map((entry) => entry.fields),
      [{ error: 'Error' }],
    );
    assert.deepEqual(readdirSync(unclosed.tmp), []);
  });

  for (const outcome of ['interrupted', 'limit'] as const) {
    it(`rejects when the turn is ${outcome} instead of completed`, QUICK, async () => {
      const run = machine();
      run.driver.script(ending(outcome, { class: outcome, message: SERVICE_TEXT }));
      assert.match(seen('not completed', await rejection(run)), /끝까지 진행되지 않고/);
      assertTidy(run);
    });
  }

  it('rejects when the agent dies in the turn, without what the driver says about it', QUICK, async () => {
    const run = machine();
    run.driver.script(async (session) => {
      await session.nextSend();
      session.announce();
      session.emit({ type: 'turn_start' });
      session.die(`The Claude process failed: ${SERVICE_TEXT} ${SECRET}`);
    });
    seen('died', await rejection(run));
    assertTidy(run);
  });

  it('rejects as soon as the agent has died, without waiting for its events to end', QUICK, async () => {
    const run = machine();
    const odd = oddDriver({
      events: [announced, { type: 'turn_start' }, { type: 'fatal', message: SERVICE_TEXT, resumable: true }],
      after: 'wait',
    });
    run.deps.overrides = { driver: odd.driver };
    run.deps.timeoutMs = 3000;
    assert.equal(await rejection(run), sentences.get('died'));
    assert.ok(odd.closes() >= 1);
  });

  it('rejects when the events end or break off before the turn has ended', QUICK, async () => {
    const ways: readonly Parameters<typeof oddDriver>[0][] = [
      { events: [announced, { type: 'turn_start' }], after: 'end' },
      { events: [], after: 'end' },
      { events: [announced, { type: 'turn_start' }], after: new Error(`the stream broke: ${SERVICE_TEXT}`) },
      // The agent has ended before it took the message: the send fails, and nothing more is said.
      { events: [], after: 'wait', send: new Error(`the session is closed ${SECRET}`) },
    ];
    for (const play of ways) {
      const run = machine();
      const odd = oddDriver(play);
      run.deps.overrides = { driver: odd.driver };
      assert.equal(await rejection(run), sentences.get('died'));
      assert.ok(odd.closes() >= 1, 'the agent was closed');
      assert.deepEqual(readdirSync(run.tmp), []);
      assert.equal(JSON.stringify(run.log).includes('PLANTED'), false);
    }
  });

  it('rejects when nothing was answered', QUICK, async () => {
    for (const texts of [[], [''], ['  \n\t '], ['\u0000\u001b', '\u200b']]) {
      const run = machine();
      run.driver.script(
        eachSend(async (session) => {
          session.emit({ type: 'turn_start' });
          for (const text of texts) session.emit({ type: 'text', text });
          endTurn(session);
        }),
      );
      seen('nothing answered', await rejection(run));
      assertTidy(run);
    }
  });

  it('rejects when the turn has not ended in time, and closes the agent', QUICK, async () => {
    const run = machine();
    run.driver.script(ignoresInterrupt());
    run.deps.timeoutMs = 40;
    // It says what happened and guesses no reason: a model service that rejects a credential or
    // cannot be reached ends the turn as failed, with a sentence of its own.
    assert.equal(seen('timeout', await rejection(run)), '정해진 시간 안에 턴이 끝나지 않았습니다.');
    const [session] = run.driver.sessions;
    assert.equal(session?.closed, true);
    assert.deepEqual(
      session?.sends.map((message) => message.text),
      [LIVE_PROMPT],
    );
    assertTidy(run);
  });

  it(
    'rejects when the agent has not opened in time, and closes it when it opens after all',
    QUICK,
    async () => {
      const run = machine();
      run.driver.script(plainAnswer('OK'));
      const release = run.driver.holdNextOpen();
      run.deps.timeoutMs = 40;

      assert.equal(await rejection(run), sentences.get('timeout'));
      assert.equal(run.driver.sessions.length, 0);
      assert.deepEqual(readdirSync(run.tmp), []);

      release();
      for (let turn = 0; turn < 50 && run.driver.sessions[0]?.streamEnded !== true; turn += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      const [late] = run.driver.sessions;
      assert.equal(late?.closed, true, 'the agent that opened late was closed');
      assert.deepEqual(late?.sends, [], 'and was sent nothing');
      assertTidy(run);
    },
  );

  it('takes a time limit that is no time for the default', QUICK, async () => {
    assert.equal(LIVE_TIMEOUT_MS, 90_000);
    for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const run = machine();
      run.driver.script(
        eachSend(async (session) => {
          // The turn takes a moment: a limit of no time at all would end it first.
          await new Promise((resolve) => setTimeout(resolve, 30));
          await answerTurn(session, 'OK');
        }),
      );
      run.deps.timeoutMs = timeoutMs;
      assert.deepEqual(await liveTurn('claude', run.config, run.deps), { model: MODEL, answer: 'OK' });
      assertTidy(run);
    }
  });

  it(
    'sets no timer for longer than a timer can hold: a longer time limit is the longest one',
    QUICK,
    async (t) => {
      // A timer that is asked for more fires at once, and would end the turn before it began.
      const longest = 2 ** 31 - 1;
      // Every delay a timer is asked for. None is waited for longer than a moment: no timer of
      // weeks is ever really set here, also when the check should forget to clear one.
      const delays: number[] = [];
      const start = globalThis.setTimeout;
      t.mock.method(globalThis, 'setTimeout', ((run: () => void, delay?: number) => {
        delays.push(delay ?? 0);
        return start(run, Math.min(delay ?? 0, 5000));
      }) as typeof setTimeout);

      const rows: readonly (readonly [timeoutMs: number, limit: number])[] = [
        [1234, 1234],
        [longest, longest],
        [longest + 1, longest],
        [Number.MAX_SAFE_INTEGER, longest],
        [Number.MAX_VALUE, longest],
      ];
      for (const [timeoutMs, limit] of rows) {
        delays.length = 0;
        const run = machine();
        run.driver.script(plainAnswer('OK'));
        run.deps.timeoutMs = timeoutMs;
        assert.deepEqual(await liveTurn('claude', run.config, run.deps), { model: MODEL, answer: 'OK' });
        assert.ok(delays.includes(limit), `the time limit of ${timeoutMs} is ${limit}`);
        assert.ok(Math.max(...delays) <= longest, `a timer was asked for ${Math.max(...delays)} ms`);
        assertTidy(run);
      }
    },
  );

  it('has a sentence of its own for every way it went wrong', () => {
    const ways = [
      ...['not configured', 'not run', 'no project', 'no environment', 'no directory', 'no driver'],
      ...['open failed', 'another model', 'no model', 'failed: credentials', 'failed: rate limit'],
      ...['failed: network', 'failed: server', 'failed: other', 'not completed', 'died'],
      ...['nothing answered', 'timeout'],
    ];
    assert.deepEqual([...sentences.keys()].sort(), [...ways].sort(), 'every way was tried');
    assert.equal(new Set(sentences.values()).size, ways.length, JSON.stringify([...sentences], null, 2));
  });

  it('logs every turn that did not succeed by a name, never by a text', QUICK, async () => {
    const run = machine();
    run.driver.script(ending('failed', { class: 'credentials', message: SERVICE_TEXT }));
    await rejection(run);
    assert.deepEqual(run.log, [
      { level: 'warn', message: 'the live check did not succeed', fields: { reason: 'failed:credentials' } },
    ]);
  });

  it(
    'rejects with the sentence of a turn it cannot prepare when it is handed no configuration',
    QUICK,
    async () => {
      const run = machine();
      // What is thrown then was not written for the owner.
      const sentence = await rejection({ ...run, config: null as unknown as Config });
      assert.equal(sentence, sentences.get('no environment'));
      assert.deepEqual(
        run.log.map((entry) => entry.fields),
        [{ error: 'TypeError' }],
      );
      assert.deepEqual(readdirSync(run.tmp), []);
    },
  );

  it(
    'rejects with a sentence of its own for a failure it does not know, and names it in the log',
    QUICK,
    async () => {
      const run = machine();
      // Nothing the check expects to fail: what it is handed cannot even be read.
      run.deps.overrides = {
        get driver(): never {
          throw new RangeError(`no driver for you ${SECRET}`);
        },
      };
      const sentence = await rejection(run);
      assert.match(sentence, /[가-힣]/);
      assert.equal(sentence.includes(SECRET), false);
      assert.equal([...sentences.values()].includes(sentence), false, 'no other way has this sentence');
      assert.deepEqual(run.log, [
        {
          level: 'error',
          message: 'the live check failed in a way it does not know',
          fields: { error: 'RangeError' },
        },
      ]);
      assert.deepEqual(readdirSync(run.tmp), []);
    },
  );

  it('says what it has to say to the logger it was given, and nothing anywhere else', QUICK, async (t) => {
    const written: string[] = [];
    const keep = (...parts: unknown[]): void => {
      written.push(parts.map(String).join(' '));
    };
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      t.mock.method(console, method, keep);
    }
    t.mock.method(process, 'emitWarning', keep);
    t.mock.method(process.stderr, 'write', ((chunk: unknown) => {
      keep(chunk);
      return true;
    }) as typeof process.stderr.write);

    const answering = machine();
    answering.driver.script(plainAnswer('OK'));
    await liveTurn('claude', answering.config, answering.deps);

    const failing = machine();
    failing.driver.script(ending('failed', { class: 'server', message: SERVICE_TEXT }));
    await rejection(failing);

    const unopened = machine();
    unopened.driver.failNextOpen(new Error(`spawn failed: ${SERVICE_TEXT} ${SECRET}`));
    await rejection(unopened);

    const unknown = machine();
    await rejection({ ...unknown, config: null as unknown as Config });

    assert.deepEqual(written, []);
    assert.equal(failing.log.length + unopened.log.length + unknown.log.length, 3, 'each was logged');
  });

  it('goes on without its log when the logger fails', QUICK, async () => {
    const failing = (): never => {
      throw new Error('the log is gone');
    };
    const silent = machine();
    silent.deps.logger = { info: failing, warn: failing, error: failing };
    silent.driver.script(ending('failed', { class: 'network', message: SERVICE_TEXT }));
    assert.equal(await rejection(silent), sentences.get('failed: network'));
    assertTidy(silent);

    const answering = machine();
    answering.deps.logger = { info: failing, warn: failing, error: failing };
    answering.driver.script(plainAnswer('OK'));
    assert.deepEqual(await liveTurn('claude', answering.config, answering.deps), {
      model: MODEL,
      answer: 'OK',
    });
    assertTidy(answering);
  });
});
