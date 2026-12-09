/**
 * One real turn of an agent on this machine, for `doctor --live`: the proof that the configured
 * model answers with the machine's own credentials, through the same driver, the same profile
 * and the same environment the daemon uses, but for one variable (see "The retries").
 *
 * It calls the model service, so it costs a little money and is only ever run because a person
 * asked for it. No test calls it against a real service.
 *
 * What `liveTurn` does:
 * 1. Builds what a session of the default project would be opened with: the working directory
 *    (`createProjects`), fence, model, instructions and environment (`createLaunch`), from the
 *    configuration and `agent.env` exactly as the daemon does. The instructions tell the agent
 *    how chat shows what it writes in the words of the chat service the configuration names
 *    (the formatting rule of its chat profile, `chatOf`), as the daemon's do. Then it sets
 *    `CLAUDE_CODE_MAX_RETRIES` to `LIVE_MAX_RETRIES` in that environment, whatever `agent.env`
 *    says.
 * 2. Opens the agent with the real driver (`createClaudeDriver`) in ask mode, with a
 *    configuration directory of its own below `tmpdir` that is removed afterwards, so the turn
 *    leaves nothing in the daemon's state.
 * 3. Sends one message, `LIVE_PROMPT`, and reads events until the turn ends. Every permission
 *    request is denied: the turn needs no tool.
 * 4. Closes the agent, also when anything above failed, and waits until it has ended: its close
 *    has settled and its events were read to the end. That wait comes on top of `timeoutMs` and
 *    lasts `LIVE_CLOSE_MS` at most. An agent that has not ended by then is given up: an error
 *    line in the log says so, and what the turn came to stands, so a turn that was answered
 *    still resolves with its answer. An agent that opens only after `timeoutMs` has passed is
 *    closed when it does, and is not waited for.
 *
 * The retries: the one deliberate difference to the environment of the daemon's agents. Claude
 * Code asks the model service again when a request fails, ten times unless it is told another
 * number, and for a credential the service rejects that takes about three minutes (measured,
 * docs/probes.md): longer than the check waits. With the daemon's number the check would report
 * a rejected credential as a turn that did not end in time. With `LIVE_MAX_RETRIES` the agent
 * ends such a turn as failed within seconds, and the check names the kind of failure.
 *
 * It resolves with the model the agent reported and the text it answered (one line, at most
 * `LIVE_ANSWER_KEPT` characters, made inert for a terminal: no control characters).
 *
 * It rejects with a `LiveCheckError`, whose message is one Korean sentence fit for the owner,
 * when
 * - the agent is not one this version runs, or the project or the agent cannot be opened (the
 *   message of the `LaunchError` is passed on),
 * - the model the agent reports is not the configured one,
 * - the turn fails (the sentence names the kind of failure: credentials, rate limit, network,
 *   server, other) or is not completed,
 * - nothing was answered, or `timeoutMs` passed first.
 *
 * No message holds a secret, a path outside the bridge's directories or text of the model
 * service's error. Nothing is logged except through `deps.logger`.
 */

import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { createClaudeDriver } from './adapters/claude.ts';
import type { BaseEnv } from './adapters/env.ts';
import { createLaunch, createProjects, type LaunchDeps, LaunchError } from './adapters/launch.ts';
import { createPathIo } from './adapters/path-io.ts';
import { chatOf } from './chat.ts';
import type { Config } from './config.ts';
import type { PathIo } from './core/paths.ts';
import { canonicalize, inPlace, isProtected } from './core/paths.ts';
import type { Launch } from './core/sessions.ts';
import type { AgentEvent, AgentKind, SessionRecord } from './core/types.ts';
import type { AgentDriver, AgentSession, DriverHost, Logger, SessionSpec } from './ports.ts';

/** What the agent is asked. */
export const LIVE_PROMPT = 'Reply with the single word OK and nothing else. Do not use any tool.';

/** How much of the answer is reported. */
export const LIVE_ANSWER_KEPT = 200;

/** How long the whole check may take by default. */
export const LIVE_TIMEOUT_MS = 90_000;

/**
 * How often the agent of the live turn asks the model service again after a request failed: the
 * value of `CLAUDE_CODE_MAX_RETRIES` in its environment. See "The retries" in the header.
 */
export const LIVE_MAX_RETRIES = 1;

/**
 * How long the agent gets to end once it was told to close, on top of the time the check may
 * take: as long as the daemon gives an agent (`CLOSE_TIMEOUT_MS` in `runtime.ts`), which is longer
 * than the close of the real driver can take.
 */
export const LIVE_CLOSE_MS = 45_000;

/** Why the live turn did not succeed. The message is fit for the owner. */
export class LiveCheckError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LiveCheckError';
  }
}

export type LiveCheckDeps = {
  /** Home directory of the account. */
  home: string;
  /** What the daemon gives every agent process. */
  base: BaseEnv;
  /** The content of `agent.env`. */
  agentSecrets: Readonly<Record<string, string>>;
  logger: Logger;
  /** How long the whole check may take; `LIVE_TIMEOUT_MS` by default. */
  timeoutMs?: number;
  /** The driver to use instead of the real one, and the environment builder; tests replace them. */
  overrides?: {
    driver?: AgentDriver;
    agentEnvironment?: (
      base: BaseEnv,
      agent: AgentKind,
      region: string,
      secrets: Readonly<Record<string, string>>,
    ) => Record<string, string>;
  };
};

// ----------------------------------------------------------------------------- what a rejection says

/** One sentence for each way a live turn does not succeed, apart from a turn that failed. */
const SAID = {
  prepare: '에이전트를 시작할 준비를 하지 못했습니다.',
  scratch: '에이전트가 쓸 임시 디렉터리를 만들지 못했습니다.',
  noDriver: '이 버전이 실행하지 않는 에이전트입니다.',
  open: '에이전트를 시작하지 못했습니다.',
  timeout: '정해진 시간 안에 턴이 끝나지 않았습니다.',
  ended: '에이전트가 턴을 마치기 전에 종료되었습니다.',
  unfinished: '턴이 끝까지 진행되지 않고 멈췄습니다.',
  silent: '에이전트가 아무 답도 하지 않았습니다.',
  noModel: '에이전트가 어떤 모델을 쓰는지 알리지 않았습니다.',
  otherModel: '에이전트가 설정한 모델이 아닌 다른 모델로 답하고 있습니다.',
  unexpected: '실제 턴을 실행하다가 예상하지 못한 오류가 났습니다.',
} as const;

/** What a failed turn says, by the kind of failure the driver names. */
const FAILED: Readonly<Record<string, string>> = {
  credentials: '모델 서비스가 자격증명이나 모델을 받아들이지 않아 턴이 실패했습니다.',
  throttled: '모델 서비스가 요청 한도를 넘었다고 답해 턴이 실패했습니다.',
  network: '모델 서비스에 연결하지 못해 턴이 실패했습니다.',
  server: '모델 서비스 쪽의 오류로 턴이 실패했습니다.',
};

/** What a failed turn says when the driver names another kind of failure, or none. */
const FAILED_OTHERWISE = '알 수 없는 이유로 턴이 실패했습니다.';

/** What the agent is told when it asks for a tool. */
const NO_TOOL = 'This turn only checks that the model answers. No tool may be used.';

/** The longest delay a timer can hold; a longer one would fire at once. */
const LONGEST_TIMER_MS = 2 ** 31 - 1;

/** The longest name of a model a sentence repeats. */
const MODEL_NAME_KEPT = 100;

const TIMED_OUT = Symbol('timed out');

/**
 * A line for the caller's log. It names things and never quotes them: no text of an agent, of an
 * error or of the model service. A logger that fails changes nothing.
 */
function note(logger: Logger, level: 'info' | 'warn' | 'error', message: string, fields: object): void {
  try {
    logger[level](message, { ...fields });
  } catch {
    // The check goes on without the line.
  }
}

/** The name of what was thrown, when it reads like a name. Never its message. Never throws. */
function nameOf(error: unknown): string {
  try {
    const name: unknown = error instanceof Error ? error.name : typeof error;
    return typeof name === 'string' && /^[A-Za-z][A-Za-z0-9_$]{0,59}$/.test(name) ? name : 'Error';
  } catch {
    // What cannot even be read is an error all the same.
    return 'Error';
  }
}

/** Text of an agent on one line, with nothing a terminal would act on, cut to `max` characters. */
function inert(text: string, max: number): string {
  const line = text
    .toWellFormed()
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (line.length <= max) return line;
  const kept = line.slice(0, max - 1);
  // Never half of a pair: the cut falls between two characters.
  return `${(/[\uD800-\uDBFF]$/.test(kept) ? kept.slice(0, -1) : kept).trimEnd()}…`;
}

// ----------------------------------------------------------------------------- what the agent is opened with

/**
 * A session of the default project as the daemon would record it. It is never stored: it only
 * tells `createLaunch` which agent works in which project and where.
 */
function recordOf(agent: AgentKind, project: string, cwd: string): SessionRecord {
  return {
    id: 'live-check',
    thread: { channel: 'live-check', threadTs: '0' },
    agent,
    project,
    cwd,
    mode: 'ask',
    phase: 'starting',
    title: 'live check',
    waiting: [],
    createdAt: 0,
    activeAt: 0,
    processGroups: [],
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
  };
}

/**
 * What a session of the default project is opened with, built the way `startApp` builds it, with
 * the retries of the live turn in the environment in place of whatever stood there.
 * @throws LiveCheckError with the message of the `LaunchError` when the project or the agent
 *   cannot be used, and with a sentence of its own for anything else that is thrown.
 */
function prepare(agent: AgentKind, config: Config, deps: LiveCheckDeps): { launch: Launch; io: PathIo } {
  const { home, base, agentSecrets, logger } = deps;
  try {
    const io = createPathIo({ home });
    const launchDeps: LaunchDeps = {
      config,
      env: { home },
      io,
      base,
      agentSecrets,
      logger,
      // The rule of the chat profile the daemon of this machine writes under.
      formattingRule: chatOf(config).profile.formattingRule,
    };
    const projects = createProjects(launchDeps);
    const project = projects.defaultAlias;
    const built = createLaunch(launchDeps)(recordOf(agent, project, projects.open(project).cwd));
    const environment = deps.overrides?.agentEnvironment;
    const env =
      environment === undefined
        ? built.env
        : environment(base, agent, config.agents[agent]?.region ?? '', agentSecrets);
    return {
      launch: { ...built, env: { ...env, CLAUDE_CODE_MAX_RETRIES: String(LIVE_MAX_RETRIES) } },
      io,
    };
  } catch (error) {
    if (error instanceof LaunchError) throw new LiveCheckError(error.message);
    note(logger, 'warn', 'the live check could not build what an agent is opened with', {
      error: nameOf(error),
    });
    throw new LiveCheckError(SAID.prepare);
  }
}

function specOf(agent: AgentKind, launch: Launch): SessionSpec {
  const spec: SessionSpec = {
    sessionId: `live-${randomUUID()}`,
    agent,
    mode: 'ask',
    fence: launch.fence,
    model: launch.model,
    instructions: launch.instructions,
    env: launch.env,
  };
  if (launch.effort !== undefined) spec.effort = launch.effort;
  return spec;
}

// ----------------------------------------------------------------------------- the turn

/** What the turn came to: the answer, or the sentence of the rejection and a name for the log. */
type Verdict = { answered: { model: string; answer: string } } | { refused: string; why: string };

const refused = (sentence: string, why: string): Verdict => ({ refused: sentence, why });

/** The kinds of failure a driver names, for the log: a name outside this list is not repeated. */
const ERROR_CLASSES: readonly string[] = [
  ...['credentials', 'throttled', 'server', 'network'],
  ...['limit', 'interrupted', 'unknown'],
];

/**
 * Reads the events of an agent to the end of the stream, as the port asks of its one consumer,
 * and settles on the first event that decides the turn. What follows is read and dropped.
 *
 * @param model The configured model: the only one the agent may report.
 * @returns `verdict` never rejects; `ended` resolves when the stream has ended.
 */
function follow(session: AgentSession, model: string): { verdict: Promise<Verdict>; ended: Promise<void> } {
  const { promise: verdict, resolve } = Promise.withResolvers<Verdict>();
  let reported: string | undefined;
  const texts: string[] = [];

  const turnEnded = (event: Extract<AgentEvent, { type: 'turn_end' }>): Verdict => {
    if (event.outcome === 'failed') {
      const kind: unknown = event.error?.class;
      const known = typeof kind === 'string' && ERROR_CLASSES.includes(kind) ? kind : 'unknown';
      const sentence = Object.hasOwn(FAILED, known) ? FAILED[known] : undefined;
      return refused(sentence ?? FAILED_OTHERWISE, `failed:${known}`);
    }
    if (event.outcome !== 'completed') return refused(SAID.unfinished, 'not completed');
    if (reported === undefined) return refused(SAID.noModel, 'no model reported');
    const answer = inert(texts.join(' '), LIVE_ANSWER_KEPT);
    return answer === '' ? refused(SAID.silent, 'no answer') : { answered: { model: reported, answer } };
  };

  const judge = (event: AgentEvent): Verdict | undefined => {
    if (event.type === 'session') {
      // The same rule as the daemon's: the configured model or nothing.
      if (event.model !== model) return refused(otherModel(event.model), 'another model');
      reported = event.model;
    } else if (event.type === 'text') {
      if (typeof event.text === 'string') texts.push(event.text);
    } else if (event.type === 'turn_end') {
      return turnEnded(event);
    } else if (event.type === 'fatal') {
      return refused(SAID.ended, 'fatal');
    }
    return undefined;
  };

  const ended = (async () => {
    let decided = false;
    try {
      for await (const event of session.events) {
        if (decided || typeof event !== 'object' || event === null) continue;
        const verdictOfEvent = judge(event);
        if (verdictOfEvent === undefined) continue;
        decided = true;
        resolve(verdictOfEvent);
      }
    } catch {
      // A stream that cannot be read ends like one that ended.
    }
    resolve(refused(SAID.ended, 'the events ended'));
  })();
  return { verdict, ended };
}

/** The sentence about an agent that reports another model than the configured one. */
function otherModel(reported: unknown): string {
  const name = typeof reported === 'string' ? inert(reported, MODEL_NAME_KEPT) : '';
  return name === '' ? SAID.otherModel : `에이전트가 설정한 모델이 아닌 ${name} 모델로 답하고 있습니다.`;
}

/** An open that has settled: with the session, or with what the driver threw. */
type Opened = { session: AgentSession } | { failure: unknown };

async function open(driver: AgentDriver, spec: SessionSpec, host: DriverHost): Promise<Opened> {
  try {
    return { session: await driver.open(spec, host) };
  } catch (failure) {
    return { failure };
  }
}

/** Close an agent and wait for it. Never rejects. */
async function close(session: AgentSession, logger: Logger): Promise<void> {
  try {
    await session.close();
  } catch (error) {
    note(logger, 'warn', 'the agent of the live check could not be closed', { error: nameOf(error) });
  }
}

/**
 * An agent that opened after the check had given up on it: it is closed, and what it says is
 * read to the end and dropped. Never rejects.
 */
async function discard(session: AgentSession, logger: Logger): Promise<void> {
  const read = (async () => {
    try {
      for await (const event of session.events) void event;
    } catch {
      // Nothing was expected of this stream.
    }
  })();
  await close(session, logger);
  await read;
}

/**
 * Close an agent and wait until it has ended: its close has settled and its events were read to
 * the end. A driver ends an agent within a bounded time. One that does not is given up after
 * `LIVE_CLOSE_MS`, so that the check ends whatever the agent does; the log says so. Never rejects.
 */
async function end(session: AgentSession, ended: Promise<void>, logger: Logger): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const patience = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), LIVE_CLOSE_MS);
  });
  const over = close(session, logger).then(() => ended);
  if ((await Promise.race([over, patience])) === TIMED_OUT) {
    note(logger, 'error', 'the agent of the live check did not end in time', {});
  }
  clearTimeout(timer);
}

function timeoutOf(value: number | undefined): number {
  const usable = typeof value === 'number' && Number.isFinite(value) && value > 0;
  return usable ? Math.min(value, LONGEST_TIMER_MS) : LIVE_TIMEOUT_MS;
}

/**
 * Open the agent, send the one message and wait for what the turn comes to, all within the time
 * the check may take. The agent is closed and waited for on every way out; that wait comes on
 * top of the time limit and has a limit of its own (`end`).
 */
async function ask(
  driver: AgentDriver,
  spec: SessionSpec,
  deps: LiveCheckDeps,
): Promise<{ model: string; answer: string }> {
  const { logger } = deps;
  const fails = (sentence: string, why: string): LiveCheckError => {
    note(logger, 'warn', 'the live check did not succeed', { reason: why });
    return new LiveCheckError(sentence);
  };
  // Every permission request is denied: the turn needs no tool.
  const host: DriverHost = { decide: async () => ({ allow: false, message: NO_TOOL }) };

  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), timeoutOf(deps.timeoutMs));
  });
  let session: AgentSession | undefined;
  let ended: Promise<void> = Promise.resolve();
  try {
    const opening = open(driver, spec, host);
    const opened = await Promise.race([opening, limit]);
    if (opened === TIMED_OUT) {
      void opening.then((late) => ('session' in late ? discard(late.session, logger) : undefined));
      throw fails(SAID.timeout, 'timed out while the agent opened');
    }
    if ('failure' in opened) {
      if (opened.failure instanceof LaunchError) throw new LiveCheckError(opened.failure.message);
      throw fails(SAID.open, `open failed:${nameOf(opened.failure)}`);
    }
    session = opened.session;
    const followed = follow(session, spec.model);
    ended = followed.ended;
    // A send that fails means the session has ended: it is closed, and its events say the rest.
    const sent = session;
    sent.send(LIVE_PROMPT, 'live-1').catch(() => close(sent, logger));
    const verdict = await Promise.race([followed.verdict, limit]);
    if (verdict === TIMED_OUT) throw fails(SAID.timeout, 'timed out');
    if ('refused' in verdict) throw fails(verdict.refused, verdict.why);
    return verdict.answered;
  } finally {
    clearTimeout(timer);
    if (session !== undefined) await end(session, ended, logger);
  }
}

/** Make one real turn. See the header. */
export async function liveTurn(
  agent: AgentKind,
  config: Config,
  deps: LiveCheckDeps,
): Promise<{ model: string; answer: string }> {
  try {
    const { launch, io } = prepare(agent, config, deps);
    let scratch: string;
    try {
      // Only the owner can enter it: it holds the conversation of the turn until it is removed.
      scratch = mkdtempSync(join(deps.base.tmpdir, 'slack-agent-bridge-live-'));
    } catch (error) {
      note(deps.logger, 'warn', 'the live check could not make its configuration directory', {
        error: nameOf(error),
      });
      throw new LiveCheckError(SAID.scratch);
    }
    try {
      const driver =
        deps.overrides?.driver ??
        createClaudeDriver({
          isProtected: (path, fence) => isProtected(path, fence, io),
          canonicalize: (path) => canonicalize(path, io),
          inPlace: (fence) => inPlace(fence, io),
          logger: deps.logger,
          claudeConfigDir: scratch,
        });
      if (driver.agent !== agent) throw new LiveCheckError(SAID.noDriver);
      return await ask(driver, specOf(agent, launch), deps);
    } finally {
      try {
        rmSync(scratch, { recursive: true, force: true });
      } catch (error) {
        note(deps.logger, 'warn', 'the configuration directory of the live check could not be removed', {
          error: nameOf(error),
        });
      }
    }
  } catch (error) {
    if (error instanceof LiveCheckError) throw error;
    // Whatever this is, its text was not written for the owner.
    note(deps.logger, 'error', 'the live check failed in a way it does not know', { error: nameOf(error) });
    throw new LiveCheckError(SAID.unexpected);
  }
}
