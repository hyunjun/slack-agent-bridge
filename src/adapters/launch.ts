/**
 * Turns the configuration of this machine into what the core needs to start a session: where a
 * project's working directory really is, what an agent of a session is opened with, and the
 * policy's judgement bound to this machine's file system.
 *
 * Everything here that reaches the owner is a short Korean sentence without a path or a value of
 * the configuration: the owner knows their projects by alias.
 */

import { statSync } from 'node:fs';

import type { Config, ConfigEnv } from '../config.ts';
import { bridgePaths, fenceFor } from '../config.ts';
import type { Projects } from '../core/bridge.ts';
import { agentInstructions } from '../core/instructions.ts';
import type { PathIo } from '../core/paths.ts';
import { canonicalize, isInside, isProtected } from '../core/paths.ts';
import type { Decision } from '../core/policy.ts';
import { decide } from '../core/policy.ts';
import type { Launch } from '../core/sessions.ts';
import type { AgentKind, Fence, Mode, PermissionRequest, SessionRecord } from '../core/types.ts';
import type { Logger } from '../ports.ts';
import type { BaseEnv } from './env.ts';
import { assertBedrockOnly, buildChildEnv } from './env.ts';
import { readProjectInstructions } from './project-files.ts';

/** Why a project or an agent cannot be used. The message is fit for the owner. */
export class LaunchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LaunchError';
  }
}

export type LaunchDeps = {
  config: Config;
  env: ConfigEnv;
  io: PathIo;
  /** What every agent process gets from the machine: PATH, HOME, TMPDIR. */
  base: BaseEnv;
  /** The content of `agent.env`: the credentials of the model service and what goes with them. */
  agentSecrets: Readonly<Record<string, string>>;
  logger: Logger;
  /** Whether a path is an existing directory; the file system by default. */
  isDirectory?: (path: string) => boolean;
};

function isDirectoryOnDisk(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The canonical working directory of a project, or the reason it cannot be one.
 *
 * A working directory is an existing directory that is not the home directory, is not protected,
 * and does not contain one of the bridge's own directories: an agent that works there could read
 * the bridge's secrets or rewrite its state.
 */
function workingDirectory(deps: LaunchDeps, alias: string): string {
  const { config, env, io } = deps;
  if (!Object.hasOwn(config.projects, alias)) {
    throw new LaunchError('설정에 없는 프로젝트입니다.');
  }
  const fence = fenceFor(config, alias, env);
  let cwd: string;
  try {
    cwd = canonicalize(fence.cwd, io);
  } catch {
    throw new LaunchError('프로젝트 디렉터리의 경로를 확인할 수 없습니다.');
  }
  const isDirectory = deps.isDirectory ?? isDirectoryOnDisk;
  if (!isDirectory(cwd)) throw new LaunchError('프로젝트 디렉터리가 없거나 디렉터리가 아닙니다.');
  let home: string;
  let owned: string[];
  let guarded: boolean;
  try {
    home = canonicalize(env.home, io);
    owned = Object.values(bridgePaths(env.home)).map((path) => canonicalize(path, io));
    guarded = isProtected(cwd, fence, io);
  } catch {
    throw new LaunchError('프로젝트 디렉터리를 보호 경로와 비교할 수 없습니다.');
  }
  if (cwd === home || isInside(home, cwd, io.caseInsensitive)) {
    throw new LaunchError('홈 디렉터리나 그 위의 디렉터리는 작업 디렉터리로 쓸 수 없습니다.');
  }
  if (guarded) throw new LaunchError('보호된 경로는 작업 디렉터리로 쓸 수 없습니다.');
  if (owned.some((path) => isInside(path, cwd, io.caseInsensitive))) {
    throw new LaunchError('브리지의 설정·상태 디렉터리를 포함하는 경로는 작업 디렉터리로 쓸 수 없습니다.');
  }
  return cwd;
}

/**
 * The extra directories of a project that commands may write to, each at its canonical place.
 *
 * The configuration was checked as it is written, and a symbolic link can lead an entry anywhere.
 * Where it really is, an entry must still be nothing the configuration refuses: it lies in no
 * protected path and holds none, which rules out the home directory, everything above it and the
 * bridge's own directories. An entry that does not exist yet is kept as it is written.
 */
function writableDirectories(fence: Fence, io: PathIo): string[] {
  if (fence.allowWrite.length === 0) return [];
  let places: string[];
  let overlapping: boolean;
  try {
    const guarded = fence.protectedPaths.map((entry) => canonicalize(entry, io));
    places = fence.allowWrite.map((entry) => canonicalize(entry, io));
    overlapping = places.some((place) =>
      guarded.some(
        (path) => isInside(place, path, io.caseInsensitive) || isInside(path, place, io.caseInsensitive),
      ),
    );
  } catch {
    throw new LaunchError('프로젝트의 추가 쓰기 디렉터리의 경로를 확인할 수 없습니다.');
  }
  if (overlapping) throw new LaunchError('프로젝트의 추가 쓰기 디렉터리가 보호된 경로와 겹칩니다.');
  return places;
}

/**
 * The projects of this machine as the bridge sees them.
 *
 * Guarantees of `open`: the directory it returns is canonical (every symbolic link resolved), is
 * an existing directory, is neither the home directory nor above it, is not a protected path and
 * contains none of the bridge's own directories. Otherwise it throws a `LaunchError`.
 */
export function createProjects(deps: LaunchDeps): Projects {
  return {
    aliases: Object.keys(deps.config.projects),
    defaultAlias: deps.config.defaults.project,
    open: (alias) => ({ cwd: workingDirectory(deps, alias) }),
  };
}

/**
 * Variables an `agent.env` may not set: the bridge sets them itself, from its configuration or as
 * part of the profile every session runs in, or they would send a part of the agent's requests
 * to another region than the configured one (Claude Code reads a region of its own for its
 * small model).
 */
const SET_BY_THE_BRIDGE: readonly string[] = [
  'CLAUDE_CODE_USE_BEDROCK',
  'AWS_REGION',
  'ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION',
  'PATH',
  'HOME',
  'TMPDIR',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_SUBPROCESS_ENV_SCRUB',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
  'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS',
  'BASH_DEFAULT_TIMEOUT_MS',
  'BASH_MAX_TIMEOUT_MS',
];

/**
 * The environment of one agent process: the machine's base variables, the content of `agent.env`,
 * and the switches that make the agent use Amazon Bedrock in the configured region.
 *
 * Guarantees: nothing of the daemon's own environment is in it; the region is the configured one,
 * whatever `agent.env` says; it throws when `agent.env` holds a variable that must not reach an
 * agent (`buildChildEnv`) or the credential of another model service (`assertBedrockOnly`).
 */
export function agentEnvironment(
  base: BaseEnv,
  agent: AgentKind,
  region: string,
  secrets: Readonly<Record<string, string>>,
): Record<string, string> {
  if (agent !== 'claude') throw new LaunchError('이 버전은 Claude만 실행할 수 있습니다.');
  const extra: Record<string, string> = {};
  for (const [key, value] of Object.entries(secrets)) {
    if (!SET_BY_THE_BRIDGE.includes(key)) extra[key] = value;
  }
  const env = buildChildEnv(base, { ...extra, CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: region });
  assertBedrockOnly(env);
  return env;
}

/**
 * What the runner opens the agent of a session with.
 *
 * Guarantees:
 * - The fence is the project's, with the session's own working directory as its `cwd`. A session
 *   whose project is gone from the configuration, or whose directory is no longer where the
 *   project is, cannot be opened: a `LaunchError` says so.
 * - The extra directories commands may write to are in the fence at their canonical places
 *   (every symbolic link resolved). A session with one that cannot be resolved, or that leads
 *   into a protected path or around one, cannot be opened either.
 * - The instructions are the chat rules, followed by the project's instruction files when the
 *   project allows them.
 * - The environment is `agentEnvironment` for the session's agent. What that throws over the
 *   content of `agent.env` is thrown on as it is: an error that names variables, in English, and
 *   is no `LaunchError`. It is not a sentence for the owner; `createRuntime` puts one in its
 *   place, and `doctor` reads the names.
 */
export function createLaunch(deps: LaunchDeps): (record: SessionRecord) => Launch {
  const { config, env, io, logger } = deps;
  return (record) => {
    const alias = record.project ?? config.defaults.project;
    const cwd = workingDirectory(deps, alias);
    if (cwd !== record.cwd) {
      throw new LaunchError('이 작업을 시작한 뒤 프로젝트의 위치가 바뀌었습니다. 새 작업으로 시작해 주세요.');
    }
    const settings = Object.hasOwn(config.agents, record.agent) ? config.agents[record.agent] : undefined;
    if (settings === undefined) throw new LaunchError('이 머신에 설정되지 않은 에이전트입니다.');
    const written = fenceFor(config, alias, env);
    const fence: Fence = { ...written, cwd, allowWrite: writableDirectories(written, io) };
    const project = config.projects[alias];
    const projectFiles =
      project?.instructions === false
        ? []
        : readProjectInstructions({
            cwd,
            agent: record.agent,
            isProtected: (path) => isProtected(path, fence, io),
            logger,
          });
    const launch: Launch = {
      fence,
      model: settings.model,
      instructions: agentInstructions({ machine: config.machine.name, projectFiles }),
      env: agentEnvironment(deps.base, record.agent, settings.region, deps.agentSecrets),
    };
    if (settings.effort !== undefined) launch.effort = settings.effort;
    return launch;
  };
}

/**
 * Whether every directory a fence opens is still where it was when `createLaunch` made the
 * fence. Each of them was canonical then, so it resolves to itself for as long as it is in its
 * place; names that differ only in case are one place where the volume takes them for one.
 */
function inPlace(fence: Fence, io: PathIo): boolean {
  try {
    return [fence.cwd, ...fence.allowWrite].every((directory) => {
      const now = canonicalize(directory, io);
      return isInside(now, directory, io.caseInsensitive) && isInside(directory, now, io.caseInsensitive);
    });
  } catch {
    return false;
  }
}

/**
 * The policy's verdict with this machine's file system: what `SessionsDeps.judge` is.
 *
 * A verdict holds for the directories the session was opened with. When the working directory
 * or an extra writable directory resolves to another place at the moment of a request, a link
 * stands where the directory was, and the policy, which resolves every path anew, would take
 * the place the link leads to for the inside of the session. Such a request cannot be judged:
 * it is denied (`path-unresolvable`), whatever it asks for and in whatever mode.
 */
export function createJudge(
  io: PathIo,
): (mode: Mode, request: PermissionRequest, fence: Fence, unsandboxed: boolean) => Decision {
  return (mode, request, fence, unsandboxed) =>
    inPlace(fence, io)
      ? decide({ mode, request, fence, io, unsandboxed })
      : { verdict: 'deny', rule: 'path-unresolvable' };
}
