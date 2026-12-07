/**
 * Turns the configuration of this machine into what the core needs to start a session: where a
 * project's working directory really is, what an agent of a session is opened with, and the
 * policy's judgement bound to this machine's file system.
 *
 * A directory the configuration names for a project, as its working directory or as an extra
 * directory commands may write to, has to be a real place: the path as it is written, made
 * absolute, is its own canonical path. Names are compared in Unicode NFC, and without regard to
 * case where the volume ignores case. On macOS a sandboxed command can remove the very directory
 * it may write and put a symbolic link in its place (measured, docs/probes.md). A link that was
 * followed would hand the next session the place it leads to, as its working directory or as
 * writable. So a path that goes through a link, in its last part or in a directory above it, is
 * refused when a project or a session is opened, wherever the link leads; `createJudge` is the
 * guard for a directory that is swapped while a session runs. Whether the directories of a
 * session are still the places they were is judged in one place, `inPlace` of `core/paths.ts`:
 * `createJudge` asks it for every request the bridge decides, and the Claude driver
 * (`adapters/claude.ts`) asks it with every prompt and every tool call, which it sees also where
 * the bridge is not asked.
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
import { canonicalize, expandHome, inPlace, isInside, isProtected, samePlace } from '../core/paths.ts';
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
  /** The operating system the agents of this machine run on; that of this process by default. */
  platform?: NodeJS.Platform;
  /**
   * What an agent is told about how chat shows what it writes: the rule of the chat profile this
   * machine posts under (`ChatProfile.formattingRule`). Absent means the rule of Slack's.
   */
  formattingRule?: string;
};

/**
 * What the instructions of an agent have to be told about its command sandbox on an operating
 * system. On Linux no command leaves the sandbox, whatever the owner approves (the Claude driver
 * says the same of itself, `AgentDriver.unsandboxed`, and the policy refuses such a request),
 * and a command finds names in its working directory that do not exist: the sandbox covers
 * them with entries of its own (both measured for Claude Code, docs/probes.md). Everywhere else
 * an approved command leaves the sandbox, and a command sees no such names.
 */
function commandSandboxOn(platform: NodeJS.Platform): {
  commandsLeaveSandbox: boolean;
  commandsSeeCoveredNames: boolean;
} {
  const linux = platform === 'linux';
  return { commandsLeaveSandbox: !linux, commandsSeeCoveredNames: linux };
}

function isDirectoryOnDisk(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Whether a directory is where the configuration says it is: the path as it is written, made
 * absolute ("~" is the home directory, "." and empty segments say nothing), is the canonical one.
 * It is not when any part of the written path is a symbolic link.
 *
 * @param canonical What `canonicalize` made of the written path. It refuses a relative path, so
 *   none comes here.
 * @throws when the written path holds a ".." segment: such a path cannot be compared.
 */
function isWrittenPlace(written: string, canonical: string, io: PathIo): boolean {
  const segments = expandHome(written, io.home)
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.');
  return samePlace(canonical, `/${segments.join('/')}`, io.caseInsensitive);
}

/**
 * The canonical working directory of a project, or the reason it cannot be one.
 *
 * A working directory is a real place (see the top of this file) and an existing directory that
 * is not the home directory, is not protected, and does not contain one of the bridge's own
 * directories: an agent that works there could read the bridge's secrets or rewrite its state.
 * A path that goes through a link is refused as that, before what the link leads to is looked at.
 */
function workingDirectory(deps: LaunchDeps, alias: string): string {
  const { config, env, io } = deps;
  if (!Object.hasOwn(config.projects, alias)) {
    throw new LaunchError('설정에 없는 프로젝트입니다.');
  }
  const fence = fenceFor(config, alias, env);
  let cwd: string;
  let real: boolean;
  try {
    cwd = canonicalize(fence.cwd, io);
    real = isWrittenPlace(fence.cwd, cwd, io);
  } catch {
    throw new LaunchError('프로젝트 디렉터리의 경로를 확인할 수 없습니다.');
  }
  if (!real) {
    throw new LaunchError('프로젝트 디렉터리의 경로가 심볼릭 링크를 거칩니다. 실제 경로를 적어 주세요.');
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
 * Every entry is a real place (see the top of this file): one whose path goes through a link is
 * refused as that, before what the link leads to is looked at. An entry that does not exist yet
 * is one too, as long as no directory above it is a link, and is kept as it is written.
 *
 * The configuration was checked as it is written, against the protected paths as they are
 * written, and a protected path can itself be reached through a link. Where it really is, an
 * entry must still be nothing the configuration refuses: it lies in no protected path and holds
 * none, which rules out the home directory, everything above it and the bridge's own directories.
 */
function writableDirectories(fence: Fence, io: PathIo): string[] {
  if (fence.allowWrite.length === 0) return [];
  let places: string[];
  let real: boolean;
  let overlapping: boolean;
  try {
    const guarded = fence.protectedPaths.map((entry) => canonicalize(entry, io));
    places = fence.allowWrite.map((entry) => canonicalize(entry, io));
    real = fence.allowWrite.every((entry, index) => isWrittenPlace(entry, places[index] ?? '', io));
    overlapping = places.some((place) =>
      guarded.some(
        (path) => isInside(place, path, io.caseInsensitive) || isInside(path, place, io.caseInsensitive),
      ),
    );
  } catch {
    throw new LaunchError('프로젝트의 추가 쓰기 디렉터리의 경로를 확인할 수 없습니다.');
  }
  if (!real) {
    throw new LaunchError(
      '프로젝트의 추가 쓰기 디렉터리의 경로가 심볼릭 링크를 거칩니다. 실제 경로를 적어 주세요.',
    );
  }
  if (overlapping) throw new LaunchError('프로젝트의 추가 쓰기 디렉터리가 보호된 경로와 겹칩니다.');
  return places;
}

/**
 * The projects of this machine as the bridge sees them.
 *
 * Guarantees of `open`: the directory it returns is canonical and is the place the configuration
 * names (no part of the written path is a symbolic link), is an existing directory, is neither
 * the home directory nor above it, is not a protected path and contains none of the bridge's own
 * directories. And `createLaunch` would take every extra writable directory of the project as it
 * is now. Otherwise it throws a `LaunchError`, with the sentence `createLaunch` would throw: a
 * project whose directories cannot be used is refused where a task names it, and is not found
 * out only when its first agent is started.
 *
 * `aliases` are the aliases the configuration holds, and no others: exactly the projects
 * `createLaunch` does not refuse as missing from the configuration. A session that names an
 * alias which is not among them is refused with that sentence, whatever else its record says.
 * The bridge goes by this list to tell a thread whose project is gone before it tries to open
 * an agent there (`core/bridge.ts`).
 */
export function createProjects(deps: LaunchDeps): Projects {
  return {
    aliases: Object.keys(deps.config.projects),
    defaultAlias: deps.config.defaults.project,
    open: (alias) => {
      const cwd = workingDirectory(deps, alias);
      writableDirectories(fenceFor(deps.config, alias, deps.env), deps.io);
      return { cwd };
    },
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
 *   whose project is gone from the configuration, whose directory is no longer where the
 *   project is, or whose project directory has become a link since the session was opened,
 *   cannot be opened: a `LaunchError` says so.
 * - The extra directories commands may write to are in the fence at their canonical places,
 *   which are the places the configuration names. A session with one that cannot be resolved,
 *   whose path goes through a link, or that lies in a protected path or around one, cannot be
 *   opened either.
 * - The instructions are the chat rules, followed by the project's instruction files when the
 *   project allows them. The chat rules are those of the operating system the agent runs on:
 *   they say what its commands can do there (`commandSandboxOn`). The rule about how chat shows
 *   what the agent writes is `deps.formattingRule`, and that of Slack's chat profile where the
 *   caller names none.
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
      instructions: agentInstructions({
        machine: config.machine.name,
        projectFiles,
        ...commandSandboxOn(deps.platform ?? process.platform),
        ...(deps.formattingRule === undefined ? {} : { formattingRule: deps.formattingRule }),
      }),
      env: agentEnvironment(deps.base, record.agent, settings.region, deps.agentSecrets),
    };
    if (settings.effort !== undefined) launch.effort = settings.effort;
    return launch;
  };
}

/**
 * The policy's verdict with this machine's file system: what `SessionsDeps.judge` is.
 *
 * A verdict holds for the directories the session was opened with, each of which `createLaunch`
 * put into the fence canonical. Whether they are still the places they were is asked of
 * `inPlace` (`core/paths.ts`) at the moment of every request. When the working directory or an
 * extra writable directory resolves to another place, a link stands where the directory was,
 * and the policy, which resolves every path anew, would take the place the link leads to for
 * the inside of the session; when the working directory is gone, there is no inside. Such a
 * request cannot be judged: it is denied (`path-unresolvable`), whatever it asks for and in
 * whatever mode.
 */
export function createJudge(
  io: PathIo,
): (mode: Mode, request: PermissionRequest, fence: Fence, unsandboxed: boolean) => Decision {
  return (mode, request, fence, unsandboxed) =>
    inPlace(fence, io)
      ? decide({ mode, request, fence, io, unsandboxed })
      : { verdict: 'deny', rule: 'path-unresolvable' };
}
