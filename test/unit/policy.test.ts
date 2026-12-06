import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { createPathIo } from '../../src/adapters/path-io.ts';
import type { PathIo } from '../../src/core/paths.ts';
import type { PolicyRule, Verdict } from '../../src/core/policy.ts';
import { decide, isReadOnlyCommand } from '../../src/core/policy.ts';
import type { Fence, Mode, PermissionKind, PermissionRequest } from '../../src/core/types.ts';

const HOME = '/Users/you';
const CWD = '/w/proj';

const FENCE: Fence = {
  cwd: CWD,
  allowWrite: ['/cache/npm'],
  allowedDomains: ['example.com', 'registry.npmjs.org', '*.wild.test', 'Mixed.Example.ORG.'],
  protectedPaths: ['~/.ssh', '~/.aws', '/state/bridge'],
  secretNames: ['.env', '.env.*'],
};

/** Symbolic links of the synthetic volume. Every other path exists exactly as spelled. */
const LINKS = new Map<string, string>([
  [`${CWD}/link-out`, '/elsewhere/dir'],
  [`${CWD}/link-in`, `${CWD}/src`],
  [`${CWD}/link-secret`, `${HOME}/.ssh/id_ed25519`],
  [`${CWD}/link-env`, `${CWD}/.env`],
  [`${CWD}/link-hooks`, `${CWD}/.git/hooks`],
  // Entries of the working directory that are links themselves.
  [`${CWD}/.husky`, `${CWD}/tools/git-hooks`],
  [`${CWD}/.mcp.json`, '/cache/npm/mcp.json'],
  // Links that only a command running in a subdirectory reaches by a relative name.
  [`${CWD}/sub/out`, '/elsewhere/dir'],
  [`${CWD}/sub/keys`, `${HOME}/.ssh`],
  [`${CWD}/sub/dotenv`, `${CWD}/.env`],
]);

const IO: PathIo = { home: HOME, caseInsensitive: false, realpath: (path) => LINKS.get(path) ?? path };

const THROWING_IO: PathIo = {
  home: HOME,
  caseInsensitive: false,
  realpath: () => {
    throw new Error('too many levels of symbolic links');
  },
};

function request(fields: Partial<PermissionRequest> & { kind: PermissionKind }): PermissionRequest {
  return {
    id: 'request-1',
    tool: 'Tool',
    summary: 'summary',
    detail: 'detail',
    escalation: false,
    ...fields,
  };
}

/** For the rows that feed `decide` something the types forbid, as a faulty driver could. */
function malformed(fields: Record<string, unknown>): PermissionRequest {
  return { ...request({ kind: 'other' }), ...fields } as PermissionRequest;
}

type Expected = [verdict: Verdict, rule: PolicyRule];

type Row = {
  name: string;
  request: PermissionRequest;
  /** Expected in mode `ask`, and in mode `auto` too unless `auto` is given. */
  ask: Expected;
  auto?: Expected;
  fence?: Fence;
  io?: PathIo;
  /** Whether an approval lets a command leave the sandbox on the machine; left out when the driver does not say. */
  unsandboxed?: boolean;
};

const inside = `${CWD}/src/a.ts`;

/** Protected entries written as patterns, which the fence does not support. */
const WILDCARD_ENTRIES = ['~/.claude*', '/state/*/bridge', '/state/bridge/*', '*'];

/** Requests that ask to leave the sandbox, one of every kind. */
const ESCALATED: [what: string, request: PermissionRequest][] = [
  ['escalated command', request({ kind: 'command', command: 'npm test', escalation: true })],
  ['escalated read-only command', request({ kind: 'command', command: 'ls -la', escalation: true })],
  [
    'escalated command that runs outside the working directory',
    request({ kind: 'command', command: 'ls', cwd: '/elsewhere', escalation: true }),
  ],
  [
    'escalated edit inside the working directory',
    request({ kind: 'edit', paths: [inside], escalation: true }),
  ],
  [
    'escalated edit outside the working directory',
    request({ kind: 'edit', paths: ['/elsewhere/a.ts'], escalation: true }),
  ],
  [
    'escalated read inside the working directory',
    request({ kind: 'read', paths: [inside], escalation: true }),
  ],
  [
    'escalated request for an allowed host',
    request({ kind: 'network', host: 'example.com', escalation: true }),
  ],
  ['escalated request for another host', request({ kind: 'network', host: 'evil.test', escalation: true })],
  ['escalated unclassified request', request({ kind: 'other', escalation: true })],
  ['escalated request of a kind the policy does not know', malformed({ kind: 'mcp', escalation: true })],
  // Anything but `false` is the flag.
  [
    'command without an escalation flag',
    malformed({ kind: 'command', command: 'ls', escalation: undefined }),
  ],
  ['edit whose escalation flag is null', malformed({ kind: 'edit', paths: [inside], escalation: null })],
  [
    'request for an allowed host whose escalation flag is the word false',
    malformed({ kind: 'network', host: 'example.com', escalation: 'false' }),
  ],
  [
    'command whose escalation flag is zero',
    malformed({ kind: 'command', command: 'npm test', escalation: 0 }),
  ],
];

/**
 * Rules 2 and 3: every escalated request on a machine where an approval cannot make a command
 * leave the sandbox, on one where it can, and with a driver that does not say.
 */
const SANDBOX_ROWS: Row[] = ESCALATED.flatMap(([what, wanted]): Row[] => [
  {
    name: `${what}, where an approval cannot leave the sandbox`,
    request: wanted,
    unsandboxed: false,
    ask: ['deny', 'escalation-unavailable'],
  },
  {
    name: `${what}, where an approval leaves the sandbox`,
    request: wanted,
    unsandboxed: true,
    ask: ['ask', 'escalation'],
  },
  { name: `${what}, where the driver does not say`, request: wanted, ask: ['ask', 'escalation'] },
]);

const ROWS: Row[] = [
  // ------------------------------------------------------------------ 1. protected paths
  {
    name: 'edit of a file in a protected directory',
    request: request({ kind: 'edit', paths: [`${HOME}/.ssh/config`] }),
    ask: ['deny', 'protected-path'],
  },
  {
    name: 'read of a file in a protected directory',
    request: request({ kind: 'read', paths: [`${HOME}/.aws/credentials`] }),
    ask: ['deny', 'protected-path'],
  },
  {
    name: 'read of a protected file spelled with ~',
    request: request({ kind: 'read', paths: ['~/.ssh/id_ed25519'] }),
    ask: ['deny', 'protected-path'],
  },
  {
    name: 'edit of the bridge state',
    request: request({ kind: 'edit', paths: ['/state/bridge/state.json'] }),
    ask: ['deny', 'protected-path'],
  },
  {
    name: 'edit of a secret file inside the working directory',
    request: request({ kind: 'edit', paths: [`${CWD}/.env`] }),
    ask: ['deny', 'protected-path'],
  },
  {
    name: 'read of a secret file deeper inside the working directory',
    request: request({ kind: 'read', paths: [`${CWD}/config/.env.production`] }),
    ask: ['deny', 'protected-path'],
  },
  {
    name: 'read through a link that leads to a protected file',
    request: request({ kind: 'read', paths: [`${CWD}/link-secret`] }),
    ask: ['deny', 'protected-path'],
  },
  {
    name: 'read through a link that leads to a secret file',
    request: request({ kind: 'read', paths: [`${CWD}/link-env`] }),
    ask: ['deny', 'protected-path'],
  },
  {
    name: 'read that climbs out of the working directory into a protected directory',
    request: request({ kind: 'read', paths: [`${CWD}/../../state/bridge/log.txt`] }),
    ask: ['deny', 'protected-path'],
  },
  {
    name: 'edit of two files of which one is protected',
    request: request({ kind: 'edit', paths: [inside, `${HOME}/.ssh/authorized_keys`] }),
    ask: ['deny', 'protected-path'],
  },
  {
    name: 'read-only command that carries a protected path',
    request: request({ kind: 'command', command: 'ls', paths: [`${HOME}/.ssh`] }),
    ask: ['deny', 'protected-path'],
  },
  {
    name: 'unclassified request that carries a protected path',
    request: request({ kind: 'other', paths: [`${HOME}/.aws/config`] }),
    ask: ['deny', 'protected-path'],
  },
  {
    name: 'request for an allowed host that carries a protected path',
    request: request({ kind: 'network', host: 'example.com', paths: [`${CWD}/.env.local`] }),
    ask: ['deny', 'protected-path'],
  },
  {
    name: 'escalated command that carries a protected path',
    request: request({
      kind: 'command',
      command: 'cat x',
      paths: [`${HOME}/.ssh/id_ed25519`],
      escalation: true,
    }),
    ask: ['deny', 'protected-path'],
  },
  {
    name: 'read-only command that runs in a protected directory',
    request: request({ kind: 'command', command: 'ls', cwd: `${HOME}/.ssh` }),
    ask: ['deny', 'protected-path'],
  },
  {
    name: 'command that runs below a protected directory',
    request: request({ kind: 'command', command: 'npm test', cwd: '/state/bridge/logs' }),
    ask: ['deny', 'protected-path'],
  },
  {
    name: 'command that runs in a protected directory spelled with ~',
    request: request({ kind: 'command', command: 'npm test', cwd: '~/.aws' }),
    ask: ['deny', 'protected-path'],
  },
  {
    name: 'command that runs in a protected directory reached through a link',
    request: request({ kind: 'command', command: 'ls', cwd: `${CWD}/sub/keys` }),
    ask: ['deny', 'protected-path'],
  },
  {
    name: 'escalated command that runs in a protected directory',
    request: request({ kind: 'command', command: 'ls', cwd: `${HOME}/.ssh`, escalation: true }),
    ask: ['deny', 'protected-path'],
  },

  // ------------------------------------------------------------------ 2. escalation where it cannot happen
  ...SANDBOX_ROWS,
  {
    name: 'escalated command that carries a protected path, where an approval cannot leave the sandbox',
    request: request({
      kind: 'command',
      command: 'cat x',
      paths: [`${HOME}/.ssh/id_ed25519`],
      escalation: true,
    }),
    unsandboxed: false,
    ask: ['deny', 'protected-path'],
  },
  {
    name: 'escalated command that runs in a protected directory, where an approval cannot leave the sandbox',
    request: request({ kind: 'command', command: 'ls', cwd: `${HOME}/.ssh`, escalation: true }),
    unsandboxed: false,
    ask: ['deny', 'protected-path'],
  },
  {
    name: 'escalated command that runs in a relative directory, where an approval cannot leave the sandbox',
    request: request({ kind: 'command', command: 'ls', cwd: 'src', escalation: true }),
    unsandboxed: false,
    ask: ['deny', 'path-unresolvable'],
  },
  {
    name: 'escalated command when a protected path holds a wildcard, where an approval cannot leave the sandbox',
    request: request({ kind: 'command', command: 'ls', escalation: true }),
    fence: { ...FENCE, protectedPaths: ['~/.ssh', '*'] },
    unsandboxed: false,
    ask: ['deny', 'path-unresolvable'],
  },
  // A request that stays inside the sandbox is judged as on any other machine.
  {
    name: 'command that is not read-only, where an approval cannot leave the sandbox',
    request: request({ kind: 'command', command: 'npm test' }),
    unsandboxed: false,
    ask: ['ask', 'command'],
    auto: ['allow', 'command-auto'],
  },
  {
    name: 'read-only command, where an approval cannot leave the sandbox',
    request: request({ kind: 'command', command: 'ls -la' }),
    unsandboxed: false,
    ask: ['allow', 'command-read-only'],
  },
  {
    name: 'edit inside the working directory, where an approval cannot leave the sandbox',
    request: request({ kind: 'edit', paths: [inside] }),
    unsandboxed: false,
    ask: ['ask', 'edit'],
    auto: ['allow', 'edit-auto'],
  },
  {
    name: 'read inside the working directory, where an approval cannot leave the sandbox',
    request: request({ kind: 'read', paths: [inside] }),
    unsandboxed: false,
    ask: ['allow', 'read-in-cwd'],
  },
  {
    name: 'request for an allowed host, where an approval cannot leave the sandbox',
    request: request({ kind: 'network', host: 'example.com' }),
    unsandboxed: false,
    ask: ['allow', 'network-allowlisted'],
  },
  {
    name: 'request for another host, where an approval cannot leave the sandbox',
    request: request({ kind: 'network', host: 'evil.test' }),
    unsandboxed: false,
    ask: ['ask', 'network'],
  },
  {
    name: 'unclassified request, where an approval cannot leave the sandbox',
    request: request({ kind: 'other' }),
    unsandboxed: false,
    ask: ['ask', 'unclassified'],
  },

  // ------------------------------------------------------------------ 3. escalation
  {
    name: 'escalated read-only command',
    request: request({ kind: 'command', command: 'ls -la', escalation: true }),
    ask: ['ask', 'escalation'],
  },
  {
    name: 'escalated command',
    request: request({ kind: 'command', command: 'npm test', escalation: true }),
    ask: ['ask', 'escalation'],
  },
  {
    name: 'escalated read inside the working directory',
    request: request({ kind: 'read', paths: [inside], escalation: true }),
    ask: ['ask', 'escalation'],
  },
  {
    name: 'escalated edit inside the working directory',
    request: request({ kind: 'edit', paths: [inside], escalation: true }),
    ask: ['ask', 'escalation'],
  },
  {
    name: 'escalated request for an allowed host',
    request: request({ kind: 'network', host: 'example.com', escalation: true }),
    ask: ['ask', 'escalation'],
  },
  {
    name: 'escalated unclassified request',
    request: request({ kind: 'other', escalation: true }),
    ask: ['ask', 'escalation'],
  },
  {
    name: 'escalated read-only command that runs outside the working directory',
    request: request({ kind: 'command', command: 'ls', cwd: '/elsewhere', escalation: true }),
    ask: ['ask', 'escalation'],
  },
  {
    name: 'request without an escalation flag',
    request: malformed({ kind: 'read', paths: [inside], escalation: undefined }),
    ask: ['ask', 'escalation'],
  },

  // ------------------------------------------------------------------ 4. unclassified
  { name: 'unclassified request', request: request({ kind: 'other' }), ask: ['ask', 'unclassified'] },
  {
    name: 'unclassified request with paths inside the working directory',
    request: request({ kind: 'other', paths: [inside] }),
    ask: ['ask', 'unclassified'],
  },
  {
    name: 'request of a kind the policy does not know',
    request: malformed({ kind: 'mcp', command: 'ls' }),
    ask: ['ask', 'unclassified'],
  },

  // ------------------------------------------------------------------ 6. read
  { name: 'read without paths', request: request({ kind: 'read' }), ask: ['ask', 'read-unknown-paths'] },
  {
    name: 'read with an empty list of paths',
    request: request({ kind: 'read', paths: [] }),
    ask: ['ask', 'read-unknown-paths'],
  },
  {
    name: 'read inside the working directory',
    request: request({ kind: 'read', paths: [inside] }),
    ask: ['allow', 'read-in-cwd'],
  },
  {
    name: 'read of the working directory itself',
    request: request({ kind: 'read', paths: [`${CWD}/`] }),
    ask: ['allow', 'read-in-cwd'],
  },
  {
    name: 'read of several files inside the working directory',
    request: request({ kind: 'read', paths: [inside, `${CWD}/docs/b.md`, `${CWD}/src/../README.md`] }),
    ask: ['allow', 'read-in-cwd'],
  },
  {
    name: 'read through a link that stays inside the working directory',
    request: request({ kind: 'read', paths: [`${CWD}/link-in/a.ts`] }),
    ask: ['allow', 'read-in-cwd'],
  },
  {
    name: 'read of one file inside and one outside',
    request: request({ kind: 'read', paths: [inside, '/w/other/b.ts'] }),
    ask: ['ask', 'read-outside'],
  },
  {
    name: 'read in a sibling directory with the same prefix',
    request: request({ kind: 'read', paths: ['/w/proj-evil/a.ts'] }),
    ask: ['ask', 'read-outside'],
  },
  {
    name: 'read that climbs out with ..',
    request: request({ kind: 'read', paths: [`${CWD}/../other/a.ts`] }),
    ask: ['ask', 'read-outside'],
  },
  {
    name: 'read through a link that leads outside',
    request: request({ kind: 'read', paths: [`${CWD}/link-out/a.ts`] }),
    ask: ['ask', 'read-outside'],
  },
  {
    name: 'read in an extra write directory',
    request: request({ kind: 'read', paths: ['/cache/npm/index.json'] }),
    ask: ['ask', 'read-outside'],
  },
  {
    name: 'read of the parent of the working directory',
    request: request({ kind: 'read', paths: ['/w'] }),
    ask: ['ask', 'read-outside'],
  },

  // ------------------------------------------------------------------ 7. edit
  { name: 'edit without paths', request: request({ kind: 'edit' }), ask: ['ask', 'edit-unknown-paths'] },
  {
    name: 'edit with an empty list of paths',
    request: request({ kind: 'edit', paths: [] }),
    ask: ['ask', 'edit-unknown-paths'],
  },
  {
    name: 'edit inside the working directory',
    request: request({ kind: 'edit', paths: [inside] }),
    ask: ['ask', 'edit'],
    auto: ['allow', 'edit-auto'],
  },
  {
    name: 'edit of several files inside the working directory',
    request: request({ kind: 'edit', paths: [inside, `${CWD}/test/a.test.ts`, `${CWD}/new/dir/file.ts`] }),
    ask: ['ask', 'edit'],
    auto: ['allow', 'edit-auto'],
  },
  {
    name: 'edit through a link that stays inside the working directory',
    request: request({ kind: 'edit', paths: [`${CWD}/link-in/a.ts`] }),
    ask: ['ask', 'edit'],
    auto: ['allow', 'edit-auto'],
  },
  {
    name: 'edit in an extra write directory',
    request: request({ kind: 'edit', paths: ['/cache/npm/_cacache/index'] }),
    ask: ['ask', 'edit'],
    auto: ['allow', 'edit-auto'],
  },
  {
    name: 'edit of one file in the working directory and one in an extra write directory',
    request: request({ kind: 'edit', paths: [inside, '/cache/npm/x'] }),
    ask: ['ask', 'edit'],
    auto: ['allow', 'edit-auto'],
  },
  {
    name: 'edit of one file inside and one outside',
    request: request({ kind: 'edit', paths: [inside, '/w/other/b.ts'] }),
    ask: ['ask', 'edit-outside'],
  },
  {
    name: 'edit outside the working directory',
    request: request({ kind: 'edit', paths: ['/elsewhere/a.ts'] }),
    ask: ['ask', 'edit-outside'],
  },
  {
    name: 'edit in a sibling directory with the same prefix',
    request: request({ kind: 'edit', paths: ['/w/proj-evil/a.ts'] }),
    ask: ['ask', 'edit-outside'],
  },
  {
    name: 'edit in a sibling of an extra write directory',
    request: request({ kind: 'edit', paths: ['/cache/npm-evil/x'] }),
    ask: ['ask', 'edit-outside'],
  },
  {
    name: 'edit that climbs out with ..',
    request: request({ kind: 'edit', paths: [`${CWD}/src/../../other/a.ts`] }),
    ask: ['ask', 'edit-outside'],
  },
  {
    name: 'edit through a link that leads outside',
    request: request({ kind: 'edit', paths: [`${CWD}/link-out/new.ts`] }),
    ask: ['ask', 'edit-outside'],
  },
  {
    name: 'edit of an execution-relevant file outside the working directory',
    request: request({ kind: 'edit', paths: ['/elsewhere/.git/hooks/pre-commit'] }),
    ask: ['ask', 'edit-outside'],
  },
  {
    name: 'edit of a git hook',
    request: request({ kind: 'edit', paths: [`${CWD}/.git/hooks/pre-commit`] }),
    ask: ['ask', 'edit-execution-path'],
  },
  {
    name: 'edit of the git configuration',
    request: request({ kind: 'edit', paths: [`${CWD}/.git/config`] }),
    ask: ['ask', 'edit-execution-path'],
  },
  {
    name: 'edit of any other file of the git directory',
    request: request({ kind: 'edit', paths: [`${CWD}/.git/HEAD`] }),
    ask: ['ask', 'edit-execution-path'],
  },
  {
    name: 'edit of the git attributes inside the git directory',
    request: request({ kind: 'edit', paths: [`${CWD}/.git/info/attributes`] }),
    ask: ['ask', 'edit-execution-path'],
  },
  {
    name: 'edit of the git directory itself',
    request: request({ kind: 'edit', paths: [`${CWD}/.git`] }),
    ask: ['ask', 'edit-execution-path'],
  },
  {
    name: 'edit of a hook of a submodule repository',
    request: request({ kind: 'edit', paths: [`${CWD}/.git/modules/lib/hooks/post-checkout`] }),
    ask: ['ask', 'edit-execution-path'],
  },
  {
    name: 'edit of the configuration of a submodule repository',
    request: request({ kind: 'edit', paths: [`${CWD}/.git/modules/lib/config`] }),
    ask: ['ask', 'edit-execution-path'],
  },
  {
    name: 'edit inside the git directory of a nested checkout',
    request: request({ kind: 'edit', paths: [`${CWD}/vendor/lib/.git/index`] }),
    ask: ['ask', 'edit-execution-path'],
  },
  {
    name: 'edit of the .git file of a submodule',
    request: request({ kind: 'edit', paths: [`${CWD}/vendor/sub/.git`] }),
    ask: ['ask', 'edit-execution-path'],
  },
  {
    name: 'edit inside a git directory spelled in another case',
    request: request({ kind: 'edit', paths: [`${CWD}/.GIT/packed-refs`] }),
    ask: ['ask', 'edit-execution-path'],
  },
  {
    name: 'edit inside a git directory in an extra write directory',
    request: request({ kind: 'edit', paths: ['/cache/npm/_cacache/tmp/clone/.git/HEAD'] }),
    ask: ['ask', 'edit-execution-path'],
  },
  {
    name: 'edit of an ordinary file next to one inside the git directory',
    request: request({ kind: 'edit', paths: [inside, `${CWD}/.git/description`] }),
    ask: ['ask', 'edit-execution-path'],
  },
  {
    name: 'edit of files whose names only start like the git directory',
    request: request({
      kind: 'edit',
      paths: [
        `${CWD}/.gitignore`,
        `${CWD}/.gitattributes`,
        `${CWD}/sub/.gitignore`,
        `${CWD}/.github/CODEOWNERS`,
        `${CWD}/.github/dependabot.yml`,
        `${CWD}/.git-hooks/pre-commit`,
      ],
    }),
    ask: ['ask', 'edit'],
    auto: ['allow', 'edit-auto'],
  },
  {
    name: 'edit of the agent instructions',
    request: request({ kind: 'edit', paths: [`${CWD}/CLAUDE.md`] }),
    ask: ['ask', 'edit-execution-path'],
  },
  {
    name: 'edit of the local agent instructions',
    request: request({ kind: 'edit', paths: [`${CWD}/CLAUDE.local.md`] }),
    ask: ['ask', 'edit-execution-path'],
  },
  {
    name: 'edit of a workflow next to an ordinary file',
    request: request({ kind: 'edit', paths: [inside, `${CWD}/.github/workflows/ci.yml`] }),
    ask: ['ask', 'edit-execution-path'],
  },
  {
    name: 'edit of nested agent instructions',
    request: request({ kind: 'edit', paths: [`${CWD}/packages/app/AGENTS.md`] }),
    ask: ['ask', 'edit-execution-path'],
  },
  {
    name: 'edit of nested local agent instructions',
    request: request({ kind: 'edit', paths: [`${CWD}/packages/app/CLAUDE.local.md`] }),
    ask: ['ask', 'edit-execution-path'],
  },
  {
    name: 'edit of a git hook through a link',
    request: request({ kind: 'edit', paths: [`${CWD}/link-hooks/pre-push`] }),
    ask: ['ask', 'edit-execution-path'],
  },
  {
    name: 'edit of the working directory itself',
    request: request({ kind: 'edit', paths: [CWD] }),
    ask: ['ask', 'edit-execution-path'],
  },
  {
    name: 'edit of an execution-relevant file in an extra write directory',
    request: request({ kind: 'edit', paths: ['/cache/npm/.envrc'] }),
    ask: ['ask', 'edit-execution-path'],
  },
  {
    name: 'edit below a linked execution-relevant directory, by the name of the link',
    request: request({ kind: 'edit', paths: [`${CWD}/.husky/pre-commit`] }),
    ask: ['ask', 'edit-execution-path'],
  },
  {
    name: 'edit below the directory an execution-relevant link leads to, by its real name',
    request: request({ kind: 'edit', paths: [`${CWD}/tools/git-hooks/pre-commit`] }),
    ask: ['ask', 'edit-execution-path'],
  },
  {
    name: 'edit of the file in an extra write directory that an execution-relevant link leads to',
    request: request({ kind: 'edit', paths: ['/cache/npm/mcp.json'] }),
    ask: ['ask', 'edit-execution-path'],
  },
  {
    name: 'edit next to the directory an execution-relevant link leads to',
    request: request({ kind: 'edit', paths: [`${CWD}/tools/build.sh`] }),
    ask: ['ask', 'edit'],
    auto: ['allow', 'edit-auto'],
  },
  {
    name: 'edit of a file that only resembles an execution-relevant one',
    request: request({
      kind: 'edit',
      paths: [
        `${CWD}/.github/workflows-old/ci.yml`,
        `${CWD}/CLAUDE.md.bak`,
        `${CWD}/CLAUDE.local.md.bak`,
        `${CWD}/CLAUDE.local`,
      ],
    }),
    ask: ['ask', 'edit'],
    auto: ['allow', 'edit-auto'],
  },

  // ------------------------------------------------------------------ 8. command
  { name: 'command without text', request: request({ kind: 'command' }), ask: ['ask', 'command-unknown'] },
  {
    name: 'command with empty text',
    request: request({ kind: 'command', command: '' }),
    ask: ['ask', 'command-unknown'],
  },
  {
    name: 'command with blank text',
    request: request({ kind: 'command', command: '  \n ' }),
    ask: ['ask', 'command-unknown'],
  },
  {
    name: 'read-only command',
    request: request({ kind: 'command', command: 'ls -la' }),
    ask: ['allow', 'command-read-only'],
  },
  {
    name: 'read-only git command',
    request: request({ kind: 'command', command: 'git status --short' }),
    ask: ['allow', 'command-read-only'],
  },
  {
    name: 'read-only command on files inside the working directory',
    request: request({ kind: 'command', command: 'cat src/a.ts README.md' }),
    ask: ['allow', 'command-read-only'],
  },
  {
    name: 'read-only command through a link that stays inside',
    request: request({ kind: 'command', command: 'cat link-in/a.ts' }),
    ask: ['allow', 'command-read-only'],
  },
  {
    name: 'read-only command whose request carries a path inside the working directory',
    request: request({ kind: 'command', command: 'cat src/a.ts', paths: [inside] }),
    ask: ['allow', 'command-read-only'],
  },
  {
    // The shell of the agent is somewhere else: the driver reports the file the command was stopped for.
    name: 'read-only command whose request carries a path outside the working directory',
    request: request({ kind: 'command', command: 'cat notes.txt', paths: ['/elsewhere/notes.txt'] }),
    ask: ['ask', 'command'],
    auto: ['allow', 'command-auto'],
  },
  {
    name: 'read-only command whose request carries one path inside and one outside',
    request: request({ kind: 'command', command: 'ls', paths: [inside, '/w/proj-evil/a.ts'] }),
    ask: ['ask', 'command'],
    auto: ['allow', 'command-auto'],
  },
  {
    name: 'read-only command whose request carries a path that leads outside through a link',
    request: request({ kind: 'command', command: 'ls', paths: [`${CWD}/link-out/a.ts`] }),
    ask: ['ask', 'command'],
    auto: ['allow', 'command-auto'],
  },
  {
    name: 'command that is not read-only',
    request: request({ kind: 'command', command: 'npm test' }),
    ask: ['ask', 'command'],
    auto: ['allow', 'command-auto'],
  },
  {
    name: 'read-only command chained to another',
    request: request({ kind: 'command', command: 'ls; rm -rf x' }),
    ask: ['ask', 'command'],
    auto: ['allow', 'command-auto'],
  },
  {
    name: 'read-only command on a secret file',
    request: request({ kind: 'command', command: 'cat .env' }),
    ask: ['ask', 'command'],
    auto: ['allow', 'command-auto'],
  },
  {
    name: 'read-only command through a link that leads outside',
    request: request({ kind: 'command', command: 'cat link-out/notes.txt' }),
    ask: ['ask', 'command'],
    auto: ['allow', 'command-auto'],
  },
  {
    name: 'read-only command through a link to a protected file',
    request: request({ kind: 'command', command: 'cat link-secret' }),
    ask: ['ask', 'command'],
    auto: ['allow', 'command-auto'],
  },
  {
    name: 'read-only command through a link to a secret file inside',
    request: request({ kind: 'command', command: 'head -n 3 link-env' }),
    ask: ['ask', 'command'],
    auto: ['allow', 'command-auto'],
  },
  {
    name: 'read-only command with a link that leads outside as an option value',
    request: request({ kind: 'command', command: 'grep --file=link-out/patterns TODO src' }),
    ask: ['ask', 'command'],
    auto: ['allow', 'command-auto'],
  },
  {
    // An argument is only a guess at a file name, so failing to resolve it is not a reason to deny.
    name: 'read-only command whose argument the file system refuses to resolve',
    request: request({ kind: 'command', command: 'cat src/a.ts' }),
    io: THROWING_IO,
    ask: ['ask', 'command'],
    auto: ['allow', 'command-auto'],
  },
  {
    name: 'read-only command when the working directory of the fence is relative',
    request: request({ kind: 'command', command: 'cat src/a.ts' }),
    fence: { ...FENCE, cwd: 'w/proj' },
    ask: ['ask', 'command'],
    auto: ['allow', 'command-auto'],
  },
  {
    name: 'read-only git command with a link that leads outside after a colon',
    request: request({ kind: 'command', command: 'git show HEAD:link-out/x' }),
    ask: ['ask', 'command'],
    auto: ['allow', 'command-auto'],
  },

  // ------------------------------------------------------------------ 8. command, with its own directory
  {
    name: 'read-only command that runs in the working directory, named in the request',
    request: request({ kind: 'command', command: 'cat src/a.ts', cwd: CWD }),
    ask: ['allow', 'command-read-only'],
  },
  {
    name: 'read-only command without arguments that runs in a subdirectory',
    request: request({ kind: 'command', command: 'ls -la', cwd: `${CWD}/src` }),
    ask: ['allow', 'command-read-only'],
  },
  {
    name: 'read-only command on a file of the subdirectory it runs in',
    request: request({ kind: 'command', command: 'cat a.ts', cwd: `${CWD}/src/` }),
    ask: ['allow', 'command-read-only'],
  },
  {
    name: 'read-only git command that runs in a subdirectory',
    request: request({ kind: 'command', command: 'git log --oneline -- a.ts', cwd: `${CWD}/src` }),
    ask: ['allow', 'command-read-only'],
  },
  {
    name: 'read-only command that runs in a linked directory that stays inside',
    request: request({ kind: 'command', command: 'cat a.ts', cwd: `${CWD}/link-in` }),
    ask: ['allow', 'command-read-only'],
  },
  {
    // From the working directory `out/notes.txt` is an ordinary name; from `sub` it is a link out.
    name: 'read-only command whose argument leads outside from the subdirectory it runs in',
    request: request({ kind: 'command', command: 'cat out/notes.txt', cwd: `${CWD}/sub` }),
    ask: ['ask', 'command'],
    auto: ['allow', 'command-auto'],
  },
  {
    name: 'the same argument from the working directory, where it is no link',
    request: request({ kind: 'command', command: 'cat out/notes.txt' }),
    ask: ['allow', 'command-read-only'],
  },
  {
    name: 'read-only command whose argument is a link to a secret file from the subdirectory it runs in',
    request: request({ kind: 'command', command: 'head -n 3 dotenv', cwd: `${CWD}/sub` }),
    ask: ['ask', 'command'],
    auto: ['allow', 'command-auto'],
  },
  {
    name: 'read-only command with an option value that leads outside from the subdirectory it runs in',
    request: request({ kind: 'command', command: 'grep --file=out/patterns TODO .', cwd: `${CWD}/sub` }),
    ask: ['ask', 'command'],
    auto: ['allow', 'command-auto'],
  },
  {
    // From the working directory `link-out` leads outside; from `src` the same name is an ordinary file.
    name: 'read-only command whose argument is a link only when read from the working directory',
    request: request({ kind: 'command', command: 'cat link-out/notes.txt', cwd: `${CWD}/src` }),
    ask: ['allow', 'command-read-only'],
  },
  {
    name: 'read-only command that runs outside the working directory',
    request: request({ kind: 'command', command: 'ls', cwd: '/elsewhere' }),
    ask: ['ask', 'command'],
    auto: ['allow', 'command-auto'],
  },
  {
    name: 'read-only command on a file, run outside the working directory',
    request: request({ kind: 'command', command: 'cat notes.txt', cwd: '/elsewhere/dir' }),
    ask: ['ask', 'command'],
    auto: ['allow', 'command-auto'],
  },
  {
    name: 'read-only command that runs in the parent of the working directory',
    request: request({ kind: 'command', command: 'ls proj', cwd: '/w' }),
    ask: ['ask', 'command'],
    auto: ['allow', 'command-auto'],
  },
  {
    name: 'read-only command that runs in a sibling directory with the same prefix',
    request: request({ kind: 'command', command: 'pwd', cwd: '/w/proj-evil' }),
    ask: ['ask', 'command'],
    auto: ['allow', 'command-auto'],
  },
  {
    name: 'read-only command that runs in a directory that leads outside through a link',
    request: request({ kind: 'command', command: 'ls', cwd: `${CWD}/link-out` }),
    ask: ['ask', 'command'],
    auto: ['allow', 'command-auto'],
  },
  {
    name: 'read-only command that climbs out of the working directory in its own directory',
    request: request({ kind: 'command', command: 'ls', cwd: `${CWD}/src/../../other` }),
    ask: ['ask', 'command'],
    auto: ['allow', 'command-auto'],
  },
  {
    name: 'read-only command that runs in an extra write directory',
    request: request({ kind: 'command', command: 'ls', cwd: '/cache/npm' }),
    ask: ['ask', 'command'],
    auto: ['allow', 'command-auto'],
  },
  {
    name: 'read-only command that runs outside, with a path inside attached',
    request: request({ kind: 'command', command: 'ls', cwd: '/elsewhere', paths: [inside] }),
    ask: ['ask', 'command'],
    auto: ['allow', 'command-auto'],
  },
  {
    name: 'read-only command that runs inside, with a path outside attached',
    request: request({
      kind: 'command',
      command: 'cat a.ts',
      cwd: `${CWD}/src`,
      paths: ['/elsewhere/a.ts'],
    }),
    ask: ['ask', 'command'],
    auto: ['allow', 'command-auto'],
  },
  {
    name: 'command that is not read-only and runs in a subdirectory',
    request: request({ kind: 'command', command: 'npm test', cwd: `${CWD}/src` }),
    ask: ['ask', 'command'],
    auto: ['allow', 'command-auto'],
  },
  {
    name: 'command that is not read-only and runs outside the working directory',
    request: request({ kind: 'command', command: 'npm test', cwd: '/elsewhere' }),
    ask: ['ask', 'command'],
    auto: ['allow', 'command-auto'],
  },

  // ------------------------------------------------------------------ 8. command, what it would write
  // Only the text of a command is judged. What it writes is bounded by the sandbox of the agent,
  // which closes the execution-relevant entries of the working directory to it: no rule looks there.
  {
    name: 'command that appends to the agent instructions',
    request: request({ kind: 'command', command: 'echo x >> CLAUDE.md' }),
    ask: ['ask', 'command'],
    auto: ['allow', 'command-auto'],
  },
  {
    name: 'command that plants a git hook, a workflow and a tool auto-run file',
    request: request({
      kind: 'command',
      command: 'cp evil.sh .husky/pre-commit && cp ci.yml .github/workflows/ci.yml && cp env .envrc',
    }),
    ask: ['ask', 'command'],
    auto: ['allow', 'command-auto'],
  },
  {
    name: 'command that moves the agent instructions away, with the path the driver attached',
    request: request({ kind: 'command', command: 'mv AGENTS.md old.md', paths: [`${CWD}/AGENTS.md`] }),
    ask: ['ask', 'command'],
    auto: ['allow', 'command-auto'],
  },
  {
    name: 'read-only command on the agent instructions',
    request: request({ kind: 'command', command: 'cat CLAUDE.md .github/workflows/ci.yml' }),
    ask: ['allow', 'command-read-only'],
  },
  {
    name: 'the same change of the agent instructions as an edit',
    request: request({ kind: 'edit', paths: [`${CWD}/CLAUDE.md`] }),
    ask: ['ask', 'edit-execution-path'],
  },
  {
    name: 'the same change of the agent instructions by a command that leaves the sandbox',
    request: request({ kind: 'command', command: 'echo x >> CLAUDE.md', escalation: true }),
    ask: ['ask', 'escalation'],
  },

  // ------------------------------------------------------------------ paths that cannot be judged
  {
    name: 'read of a relative path',
    request: request({ kind: 'read', paths: ['src/a.ts'] }),
    ask: ['deny', 'path-unresolvable'],
  },
  {
    name: 'edit of an empty path',
    request: request({ kind: 'edit', paths: [''] }),
    ask: ['deny', 'path-unresolvable'],
  },
  {
    name: 'edit of a path with a NUL character',
    request: request({ kind: 'edit', paths: [`${CWD}/a\0b`] }),
    ask: ['deny', 'path-unresolvable'],
  },
  {
    name: 'unclassified request with a relative path',
    request: request({ kind: 'other', paths: ['./x'] }),
    ask: ['deny', 'path-unresolvable'],
  },
  {
    name: 'request whose paths are not text',
    request: malformed({ kind: 'read', paths: [42] }),
    ask: ['deny', 'path-unresolvable'],
  },
  {
    name: 'read when the working directory of the fence is relative',
    request: request({ kind: 'read', paths: [inside] }),
    fence: { ...FENCE, cwd: 'w/proj' },
    ask: ['deny', 'path-unresolvable'],
  },
  {
    name: 'edit when an extra write directory of the fence is relative',
    request: request({ kind: 'edit', paths: ['/cache/npm/x'] }),
    fence: { ...FENCE, allowWrite: ['cache/npm'] },
    ask: ['deny', 'path-unresolvable'],
  },
  {
    name: 'read-only command with a path when the working directory of the fence is relative',
    request: request({ kind: 'command', command: 'ls', paths: [inside] }),
    fence: { ...FENCE, cwd: 'w/proj' },
    ask: ['deny', 'path-unresolvable'],
  },
  {
    name: 'read when a protected path of the fence is relative',
    request: request({ kind: 'read', paths: [inside] }),
    fence: { ...FENCE, protectedPaths: ['.ssh'] },
    ask: ['deny', 'path-unresolvable'],
  },
  {
    name: 'read when the file system refuses to resolve the path',
    request: request({ kind: 'read', paths: [inside] }),
    io: THROWING_IO,
    ask: ['deny', 'path-unresolvable'],
  },
  {
    name: 'read-only command that runs in a relative directory',
    request: request({ kind: 'command', command: 'ls', cwd: 'src' }),
    ask: ['deny', 'path-unresolvable'],
  },
  {
    name: 'read-only command that runs in a directory with an empty name',
    request: request({ kind: 'command', command: 'ls', cwd: '' }),
    ask: ['deny', 'path-unresolvable'],
  },
  {
    name: 'command that is not read-only and runs in a relative directory',
    request: request({ kind: 'command', command: 'npm test', cwd: './src' }),
    ask: ['deny', 'path-unresolvable'],
  },
  {
    name: 'command that runs in a directory whose name holds a NUL character',
    request: request({ kind: 'command', command: 'ls', cwd: `${CWD}/a\0b` }),
    ask: ['deny', 'path-unresolvable'],
  },
  {
    name: 'command whose directory is not text',
    request: malformed({ kind: 'command', command: 'ls', cwd: 42 }),
    ask: ['deny', 'path-unresolvable'],
  },
  {
    name: 'command whose directory is null',
    request: malformed({ kind: 'command', command: 'ls', cwd: null }),
    ask: ['deny', 'path-unresolvable'],
  },
  {
    name: 'read-only command when the file system refuses to resolve the directory it runs in',
    request: request({ kind: 'command', command: 'ls', cwd: `${CWD}/src` }),
    io: THROWING_IO,
    ask: ['deny', 'path-unresolvable'],
  },
  {
    name: 'read-only command with its own directory when the working directory of the fence is relative',
    request: request({ kind: 'command', command: 'ls', cwd: `${CWD}/src` }),
    fence: { ...FENCE, cwd: 'w/proj' },
    ask: ['deny', 'path-unresolvable'],
  },
  {
    name: 'escalated command that runs in a relative directory',
    request: request({ kind: 'command', command: 'ls', cwd: 'src', escalation: true }),
    ask: ['deny', 'path-unresolvable'],
  },
  {
    name: 'edit that names a relative directory to run in',
    request: request({ kind: 'edit', paths: [inside], cwd: 'src' }),
    ask: ['deny', 'path-unresolvable'],
  },
  // A wildcard in a protected entry is not a feature: the fence cannot be read, so nothing is judged.
  ...WILDCARD_ENTRIES.flatMap((entry): Row[] => {
    const fence: Fence = { ...FENCE, protectedPaths: ['~/.ssh', entry] };
    const requests: [what: string, request: PermissionRequest][] = [
      ['read inside the working directory', request({ kind: 'read', paths: [inside] })],
      ['read of a path the entry used to cover', request({ kind: 'read', paths: [`${HOME}/.claude.json`] })],
      ['read of a path another entry protects', request({ kind: 'read', paths: [`${HOME}/.ssh/config`] })],
      ['edit inside the working directory', request({ kind: 'edit', paths: [inside] })],
      ['read-only command without arguments', request({ kind: 'command', command: 'ls' })],
      ['read-only command on a file', request({ kind: 'command', command: 'cat src/a.ts' })],
      ['command that is not read-only', request({ kind: 'command', command: 'npm test' })],
      ['request for an allowed host', request({ kind: 'network', host: 'example.com' })],
      ['unclassified request', request({ kind: 'other' })],
      ['escalated command', request({ kind: 'command', command: 'ls', escalation: true })],
    ];
    return requests.map(([what, wanted]) => ({
      name: `${what} when the protected path ${JSON.stringify(entry)} holds a wildcard`,
      request: wanted,
      fence,
      ask: ['deny', 'path-unresolvable'],
    }));
  }),

  // ------------------------------------------------------------------ commands that cannot be judged
  // A command that is not text is never read as the words it may hold: a list is no command line.
  ...[42, null, true, ['ls'], ['git', ' ', 'status'], { text: 'ls' }].map(
    (command): Row => ({
      name: `command whose text is ${JSON.stringify(command)}`,
      request: malformed({ kind: 'command', command }),
      ask: ['deny', 'path-unresolvable'],
    }),
  ),
];

/** Rule 5: host, the rule expected in both modes. */
const HOSTS: [host: string | undefined, rule: 'network-allowlisted' | 'network'][] = [
  ['example.com', 'network-allowlisted'],
  ['api.example.com', 'network-allowlisted'],
  ['a.b.c.example.com', 'network-allowlisted'],
  ['EXAMPLE.com', 'network-allowlisted'],
  ['Api.Example.Com', 'network-allowlisted'],
  ['example.com.', 'network-allowlisted'],
  ['registry.npmjs.org', 'network-allowlisted'],
  ['mixed.example.org', 'network-allowlisted'],
  ['cdn.mixed.example.org', 'network-allowlisted'],
  ['sub.wild.test', 'network-allowlisted'],
  ['deep.sub.wild.test', 'network-allowlisted'],
  // A wildcard entry covers the subdomains only.
  ['wild.test', 'network'],
  ['notexample.com', 'network'],
  ['example.com.evil.test', 'network'],
  ['evil-example.com', 'network'],
  ['example.co', 'network'],
  ['com', 'network'],
  ['npmjs.org', 'network'],
  ['evil.test', 'network'],
  // Anything that is not a bare host name is asked, even when it names an allowed host.
  ['example.com:443', 'network'],
  ['https://example.com', 'network'],
  ['example.com/path', 'network'],
  ['user@example.com', 'network'],
  ['.example.com', 'network'],
  ['example..com', 'network'],
  ['-example.com', 'network'],
  ['example.com..', 'network'],
  ['*.example.com', 'network'],
  ['exa mple.com', 'network'],
  ['', 'network'],
  [undefined, 'network'],
  // Longer than a DNS name can be.
  [`${'a'.repeat(250)}.example.com`, 'network'],
];

const MODES: Mode[] = ['ask', 'auto'];

/** Every rule there is. A rule that is added to the type and not here does not show up in a decision unnoticed. */
const ALL_RULES: PolicyRule[] = [
  'path-unresolvable',
  'protected-path',
  'escalation-unavailable',
  'escalation',
  'unclassified',
  'network-allowlisted',
  'network',
  'read-unknown-paths',
  'read-in-cwd',
  'read-outside',
  'edit-unknown-paths',
  'edit-outside',
  'edit-execution-path',
  'edit',
  'edit-auto',
  'command-unknown',
  'command-read-only',
  'command',
  'command-auto',
];

/** The rules that allow without a person in mode `ask`. */
const ALLOWS_UNASKED: ReadonlySet<string> = new Set([
  'read-in-cwd',
  'command-read-only',
  'network-allowlisted',
]);

function run(row: Row, mode: Mode): { verdict: Verdict; rule: string } {
  const input = { mode, request: row.request, fence: row.fence ?? FENCE, io: row.io ?? IO };
  return decide('unsandboxed' in row ? { ...input, unsandboxed: row.unsandboxed } : input);
}

describe('decide', () => {
  for (const row of ROWS) {
    for (const mode of MODES) {
      const [verdict, rule] = mode === 'auto' ? (row.auto ?? row.ask) : row.ask;
      it(`${mode}: ${row.name} -> ${verdict} (${rule})`, () => {
        assert.deepEqual(run(row, mode), { verdict, rule });
      });
    }
  }

  for (const [host, rule] of HOSTS) {
    for (const mode of MODES) {
      const verdict: Verdict = rule === 'network-allowlisted' ? 'allow' : 'ask';
      it(`${mode}: network to ${JSON.stringify(host)} -> ${verdict} (${rule})`, () => {
        const decision = decide({ mode, request: request({ kind: 'network', host }), fence: FENCE, io: IO });
        assert.deepEqual(decision, { verdict, rule });
      });
    }
  }

  it('ignores allowed-domain entries that are not host names', () => {
    const fence: Fence = {
      ...FENCE,
      allowedDomains: ['', '*', '*.', 'exa mple.com', 'https://example.com', '.'],
    };
    for (const host of ['example.com', 'anything.test', 'com', '']) {
      const decision = decide({ mode: 'auto', request: request({ kind: 'network', host }), fence, io: IO });
      assert.deepEqual(decision, { verdict: 'ask', rule: 'network' }, host);
    }
  });

  it('asks about every host when no domain is allowed', () => {
    const fence: Fence = { ...FENCE, allowedDomains: [] };
    const decision = decide({
      mode: 'auto',
      request: request({ kind: 'network', host: 'example.com' }),
      fence,
      io: IO,
    });
    assert.deepEqual(decision, { verdict: 'ask', rule: 'network' });
  });

  it('covers every rule in the table', () => {
    const seen = new Set<string>(HOSTS.map(([, rule]) => rule));
    for (const row of ROWS) for (const mode of MODES) seen.add(run(row, mode).rule);
    assert.deepEqual([...seen].sort(), [...ALL_RULES].sort());
  });

  it('never allows an escalated request, whatever its kind, its mode and the machine', () => {
    for (const row of ROWS) {
      for (const mode of MODES) {
        for (const unsandboxed of [undefined, true, false]) {
          const escalated = { ...row, request: { ...row.request, escalation: true }, unsandboxed };
          const { verdict } = run(escalated, mode);
          assert.notEqual(verdict, 'allow', `${mode}, unsandboxed ${unsandboxed}: ${row.name}`);
        }
      }
    }
  });

  it('never asks the owner about leaving the sandbox where an approval could not make that happen', () => {
    for (const row of ROWS) {
      for (const mode of MODES) {
        const escalated = { ...row, request: { ...row.request, escalation: true }, unsandboxed: false };
        const decision = run(escalated, mode);
        assert.equal(decision.verdict, 'deny', `${mode}: ${row.name}`);
        assert.notEqual(decision.rule, 'escalation', `${mode}: ${row.name}`);
      }
    }
  });

  it('judges a request that stays inside the sandbox the same whatever the machine can do', () => {
    let compared = 0;
    for (const row of ROWS) {
      if (row.request.escalation !== false) continue;
      for (const mode of MODES) {
        const { unsandboxed: _unsandboxed, ...unsaid } = row;
        const expected = run(unsaid, mode);
        for (const unsandboxed of [true, false]) {
          assert.deepEqual(run({ ...row, unsandboxed }, mode), expected, `${mode}: ${row.name}`);
        }
        compared += 1;
      }
    }
    assert.ok(compared > 200, `only ${compared} requests stay inside the sandbox`);
  });

  it('reads a value that is neither true nor absent as a machine that cannot leave the sandbox', () => {
    const cannot: unknown[] = [false, null, 0, 1, '', 'true', 'false', 'yes', {}, [], Number.NaN];
    const can: unknown[] = [true, undefined];
    for (const [what, wanted] of ESCALATED) {
      for (const mode of MODES) {
        const base = { mode, request: wanted, fence: FENCE, io: IO };
        for (const value of cannot) {
          assert.deepEqual(
            decide({ ...base, unsandboxed: value as boolean }),
            { verdict: 'deny', rule: 'escalation-unavailable' },
            `${mode}: ${what} with ${JSON.stringify(value)}`,
          );
        }
        for (const value of can) {
          assert.deepEqual(
            decide({ ...base, unsandboxed: value as boolean }),
            { verdict: 'ask', rule: 'escalation' },
            `${mode}: ${what} with ${String(value)}`,
          );
        }
      }
    }
  });

  it('denies a protected path whatever the kind, the mode and the rest of the request', () => {
    const kinds: PermissionKind[] = ['command', 'edit', 'read', 'network', 'other'];
    for (const kind of kinds) {
      for (const mode of MODES) {
        for (const escalation of [true, false]) {
          const decision = decide({
            mode,
            request: request({
              kind,
              escalation,
              command: 'ls',
              host: 'example.com',
              paths: [inside, `${HOME}/.ssh/id_ed25519`],
            }),
            fence: FENCE,
            io: IO,
          });
          assert.deepEqual(
            decision,
            { verdict: 'deny', rule: 'protected-path' },
            `${kind} ${mode} ${escalation}`,
          );
        }
      }
    }
  });

  it('allows in mode ask only reads inside, read-only commands and allowed hosts', () => {
    for (const row of ROWS) {
      const decision = run(row, 'ask');
      if (decision.verdict === 'allow')
        assert.ok(ALLOWS_UNASKED.has(decision.rule), `${row.name}: ${decision.rule}`);
    }
  });

  it('is never more permissive in mode ask than in mode auto', () => {
    const rank: Record<Verdict, number> = { deny: 0, ask: 1, allow: 2 };
    for (const row of ROWS) {
      assert.ok(rank[run(row, 'ask').verdict] <= rank[run(row, 'auto').verdict], row.name);
    }
  });

  it('treats a mode it does not know as ask', () => {
    const mode = 'yolo' as Mode;
    assert.deepEqual(
      decide({ mode, request: request({ kind: 'edit', paths: [inside] }), fence: FENCE, io: IO }),
      {
        verdict: 'ask',
        rule: 'edit',
      },
    );
    assert.deepEqual(
      decide({ mode, request: request({ kind: 'command', command: 'npm test' }), fence: FENCE, io: IO }),
      {
        verdict: 'ask',
        rule: 'command',
      },
    );
  });

  it('judges the working directory through its links at every decision', () => {
    // The fence names the working directory by a link; requests arrive with the resolved path.
    const io: PathIo = {
      home: HOME,
      caseInsensitive: false,
      realpath: (path) => (path === '/tmp' ? '/private/tmp' : path),
    };
    const fence: Fence = { ...FENCE, cwd: '/tmp/proj' };
    const read = request({ kind: 'read', paths: ['/private/tmp/proj/a.ts'] });
    assert.deepEqual(decide({ mode: 'ask', request: read, fence, io }), {
      verdict: 'allow',
      rule: 'read-in-cwd',
    });
  });

  it('compares in the case rule of the volume', () => {
    const read = request({ kind: 'read', paths: ['/W/Proj/src/a.ts'] });
    const folding: PathIo = { ...IO, caseInsensitive: true };
    assert.deepEqual(decide({ mode: 'ask', request: read, fence: FENCE, io: folding }), {
      verdict: 'allow',
      rule: 'read-in-cwd',
    });
    assert.deepEqual(decide({ mode: 'ask', request: read, fence: FENCE, io: IO }), {
      verdict: 'ask',
      rule: 'read-outside',
    });
  });
});

// ----------------------------------------------------------------------------- generated requests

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

function pick<Item>(next: () => number, items: readonly Item[]): Item {
  return items[Math.floor(next() * items.length)] as Item;
}

/** What a generated request is made of. The lists also hold values the types rule out. */
const POOL = {
  kinds: ['command', 'edit', 'read', 'network', 'other', 'mcp', undefined],
  // `false` comes up most often, so that many requests stay inside the sandbox.
  flags: [false, false, false, false, true, true, undefined, null, 'false', 0],
  machines: [undefined, undefined, true, false, false, null, 0, 'yes'],
  modes: ['ask', 'auto', 'auto', 'yolo', undefined],
  commands: [
    undefined,
    '',
    'ls -la',
    'cat src/a.ts',
    'git status',
    'npm test',
    'cat .env',
    'cat link-out/notes.txt',
    'ls; rm -rf x',
  ],
  hosts: [undefined, 'example.com', 'api.example.com', 'evil.test', 'example.com:443'],
  /** Files and directories that can be judged and that no rule protects. */
  openFiles: [inside, `${CWD}/docs/b.md`, '/w/other/b.ts', '/cache/npm/x', `${CWD}/link-out/a.ts`, CWD],
  openDirectories: [CWD, `${CWD}/src`, '/elsewhere', `${CWD}/link-out`, '/cache/npm'],
  /** Places no agent may reach. */
  closedFiles: [
    `${HOME}/.ssh/id_ed25519`,
    `${CWD}/.env`,
    `${CWD}/config/.env.production`,
    '/state/bridge/state.json',
    `${CWD}/link-secret`,
    '~/.aws/credentials',
  ],
  closedDirectories: [`${HOME}/.ssh`, '/state/bridge/logs', '~/.aws', `${CWD}/sub/keys`],
  /** Spellings no path can be made of. */
  broken: ['src/a.ts', '', './x', 42, null],
};

/** A request put together from the pool, and whether it names a protected or an unreadable place. */
function generatedRequest(next: () => number): {
  request: PermissionRequest;
  closed: boolean;
  broken: boolean;
} {
  let closed = false;
  let broken = false;
  const place = (open: readonly unknown[], shut: readonly unknown[]): unknown => {
    const roll = next();
    if (roll < 0.1) {
      closed = true;
      return pick(next, shut);
    }
    if (roll < 0.17) {
      broken = true;
      return pick(next, POOL.broken);
    }
    return pick(next, open);
  };
  const paths = Array.from({ length: Math.floor(next() * 4) }, () => place(POOL.openFiles, POOL.closedFiles));
  const fields: Record<string, unknown> = {
    kind: pick(next, POOL.kinds),
    escalation: pick(next, POOL.flags),
    command: pick(next, POOL.commands),
    host: pick(next, POOL.hosts),
  };
  if (paths.length > 0 || next() < 0.5) fields.paths = paths;
  if (next() < 0.5) fields.cwd = place(POOL.openDirectories, POOL.closedDirectories);
  return { request: malformed(fields), closed, broken };
}

describe('decide on generated requests', () => {
  it('keeps its guarantees for every mix of kind, flag, place, mode and machine (seeded)', () => {
    const rank: Record<string, number> = { deny: 0, ask: 1, allow: 2 };
    const seen = new Set<string>();
    for (let seed = 1; seed <= 5000; seed += 1) {
      const next = random(seed * 7919);
      const made = generatedRequest(next);
      const mode = pick(next, POOL.modes) as Mode;
      const machine = pick(next, POOL.machines) as boolean | undefined;
      const base = { mode, request: made.request, fence: FENCE, io: IO };
      const label = `seed ${seed}: ${JSON.stringify({ mode, machine: String(machine), request: made.request })}`;

      let decision: { verdict: Verdict; rule: string };
      try {
        decision = decide({ ...base, unsandboxed: machine });
      } catch (error) {
        assert.fail(`${label}: threw ${String(error)}`);
      }
      assert.ok(decision.verdict in rank, `${label}: verdict ${decision.verdict}`);
      assert.ok((ALL_RULES as string[]).includes(decision.rule), `${label}: rule ${decision.rule}`);
      seen.add(decision.rule);

      // Rule 1, and what cannot be judged: denied whatever else the request holds.
      if (made.closed || made.broken) {
        const rules = [made.closed ? 'protected-path' : '', made.broken ? 'path-unresolvable' : ''];
        assert.equal(decision.verdict, 'deny', label);
        assert.ok(rules.includes(decision.rule), `${label}: rule ${decision.rule}`);
        continue;
      }

      // Rules 2 and 3: a request that leaves the sandbox is asked where that can happen, else denied.
      if (made.request.escalation !== false) {
        const expected =
          machine === undefined || machine === true
            ? { verdict: 'ask', rule: 'escalation' }
            : { verdict: 'deny', rule: 'escalation-unavailable' };
        assert.deepEqual(decision, expected, label);
        continue;
      }

      // Everything else stays inside the sandbox: the machine does not matter, the mode does.
      assert.deepEqual(decide(base), decision, `${label}: the machine changed the decision`);
      assert.deepEqual(decide({ ...base, unsandboxed: false }), decision, `${label}: the machine changed it`);
      const early = ['path-unresolvable', 'protected-path', 'escalation-unavailable', 'escalation'];
      assert.ok(!early.includes(decision.rule), `${label}: rule ${decision.rule}`);
      const asking = decide({ ...base, mode: 'ask' });
      if (mode === 'auto') {
        assert.ok((rank[asking.verdict] ?? 3) <= (rank[decision.verdict] ?? -1), `${label}: ask allows more`);
      } else {
        assert.deepEqual(decision, asking, `${label}: a mode that is not auto is not judged as ask`);
      }
      if (asking.verdict === 'allow') assert.ok(ALLOWS_UNASKED.has(asking.rule), `${label}: ${asking.rule}`);
    }
    assert.deepEqual([...seen].sort(), [...ALL_RULES].sort(), 'the generated requests reach every rule');
  });
});

describe('decide on a real directory', () => {
  let root = '';
  let io: PathIo;
  let fence: Fence;

  before(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-policy-')));
    mkdirSync(join(root, 'home', '.ssh'), { recursive: true });
    mkdirSync(join(root, 'work', 'src'), { recursive: true });
    mkdirSync(join(root, 'outside'));
    writeFileSync(join(root, 'home', '.ssh', 'key'), 'synthetic');
    writeFileSync(join(root, 'work', 'src', 'a.ts'), 'synthetic');
    writeFileSync(join(root, 'outside', 'notes.txt'), 'synthetic');
    symlinkSync(join(root, 'outside'), join(root, 'work', 'escape'));
    symlinkSync(join(root, 'home', '.ssh'), join(root, 'work', 'keys'));
    symlinkSync(join(root, 'outside', 'not-yet.txt'), join(root, 'work', 'dangling'));
    mkdirSync(join(root, 'work', 'docs'));
    writeFileSync(join(root, 'work', 'docs', 'agents.md'), 'synthetic');
    symlinkSync('docs/agents.md', join(root, 'work', 'CLAUDE.md'));
    symlinkSync(join(root, 'outside'), join(root, 'work', 'src', 'out'));
    mkdirSync(join(root, 'work', '.git', 'modules', 'lib', 'hooks'), { recursive: true });
    mkdirSync(join(root, 'work', 'vendor', 'lib', '.git'), { recursive: true });
    io = createPathIo({ home: join(root, 'home') });
    fence = {
      cwd: join(root, 'work'),
      allowWrite: [],
      allowedDomains: [],
      protectedPaths: ['~/.ssh'],
      secretNames: ['.env'],
    };
  });

  after(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const work = (...segments: string[]): string => join(root, 'work', ...segments);

  const cases: [name: string, mode: Mode, request: () => PermissionRequest, expected: Expected][] = [
    [
      'read of a file inside',
      'ask',
      () => request({ kind: 'read', paths: [work('src', 'a.ts')] }),
      ['allow', 'read-in-cwd'],
    ],
    [
      'read through a link that leads outside',
      'ask',
      () => request({ kind: 'read', paths: [work('escape', 'notes.txt')] }),
      ['ask', 'read-outside'],
    ],
    [
      'edit of a file inside',
      'auto',
      () => request({ kind: 'edit', paths: [work('src', 'new.ts')] }),
      ['allow', 'edit-auto'],
    ],
    [
      'edit of a new file below a link that leads outside',
      'auto',
      () => request({ kind: 'edit', paths: [work('escape', 'new-dir', 'new.txt')] }),
      ['ask', 'edit-outside'],
    ],
    [
      'edit through a dangling link that leads outside',
      'auto',
      () => request({ kind: 'edit', paths: [work('dangling')] }),
      ['ask', 'edit-outside'],
    ],
    [
      'edit of a linked instruction file by its own name',
      'auto',
      () => request({ kind: 'edit', paths: [work('CLAUDE.md')] }),
      ['ask', 'edit-execution-path'],
    ],
    [
      'edit of the file a linked instruction file leads to',
      'auto',
      () => request({ kind: 'edit', paths: [work('docs', 'agents.md')] }),
      ['ask', 'edit-execution-path'],
    ],
    [
      'edit of a file next to it',
      'auto',
      () => request({ kind: 'edit', paths: [work('docs', 'other.md')] }),
      ['allow', 'edit-auto'],
    ],
    [
      'read-only command whose request carries a path outside',
      'ask',
      () =>
        request({ kind: 'command', command: 'cat notes.txt', paths: [join(root, 'outside', 'notes.txt')] }),
      ['ask', 'command'],
    ],
    [
      'read through a link into a protected directory',
      'auto',
      () => request({ kind: 'read', paths: [work('keys', 'key')] }),
      ['deny', 'protected-path'],
    ],
    [
      'edit of a new file through a link into a protected directory',
      'auto',
      () => request({ kind: 'edit', paths: [work('keys', 'authorized_keys')] }),
      ['deny', 'protected-path'],
    ],
    [
      'read of a protected file through the no-follow alias',
      'auto',
      () => request({ kind: 'read', paths: [`/.nofollow${join(root, 'home', '.ssh', 'key')}`] }),
      ['deny', 'path-unresolvable'],
    ],
    [
      'read of a file by device and inode number',
      'auto',
      () => request({ kind: 'read', paths: ['/.vol/16777220/2'] }),
      ['deny', 'path-unresolvable'],
    ],
    [
      'read-only command on a file inside',
      'ask',
      () => request({ kind: 'command', command: 'cat src/a.ts' }),
      ['allow', 'command-read-only'],
    ],
    [
      'read-only command through a link that leads outside',
      'ask',
      () => request({ kind: 'command', command: 'cat escape/notes.txt' }),
      ['ask', 'command'],
    ],
    [
      'read-only command through a link into a protected directory',
      'ask',
      () => request({ kind: 'command', command: 'cat keys/key' }),
      ['ask', 'command'],
    ],
    [
      'read-only command on a file of the subdirectory it runs in',
      'ask',
      () => request({ kind: 'command', command: 'cat a.ts', cwd: work('src') }),
      ['allow', 'command-read-only'],
    ],
    [
      'read-only command through a link that leads outside from the subdirectory it runs in',
      'ask',
      () => request({ kind: 'command', command: 'cat out/notes.txt', cwd: work('src') }),
      ['ask', 'command'],
    ],
    [
      'the same argument from the working directory, where nothing has that name',
      'ask',
      () => request({ kind: 'command', command: 'cat out/notes.txt' }),
      ['allow', 'command-read-only'],
    ],
    [
      'read-only command that runs in a directory that does not exist yet inside',
      'ask',
      () => request({ kind: 'command', command: 'ls', cwd: work('not-yet', 'deeper') }),
      ['allow', 'command-read-only'],
    ],
    [
      'read-only command that runs behind a link that leads outside',
      'ask',
      () => request({ kind: 'command', command: 'ls', cwd: work('escape') }),
      ['ask', 'command'],
    ],
    [
      'read-only command that runs outside',
      'ask',
      () => request({ kind: 'command', command: 'cat notes.txt', cwd: join(root, 'outside') }),
      ['ask', 'command'],
    ],
    [
      'command that runs outside in mode auto',
      'auto',
      () => request({ kind: 'command', command: 'cat notes.txt', cwd: join(root, 'outside') }),
      ['allow', 'command-auto'],
    ],
    [
      'read-only command that runs behind a link into a protected directory',
      'auto',
      () => request({ kind: 'command', command: 'ls', cwd: work('keys') }),
      ['deny', 'protected-path'],
    ],
    [
      'read-only command that runs in a directory named through the no-follow alias',
      'auto',
      () => request({ kind: 'command', command: 'ls', cwd: `/.nofollow${work('src')}` }),
      ['deny', 'path-unresolvable'],
    ],
    [
      'edit of a file of the git directory',
      'auto',
      () => request({ kind: 'edit', paths: [work('.git', 'HEAD')] }),
      ['ask', 'edit-execution-path'],
    ],
    [
      'edit of a new hook in a submodule repository',
      'auto',
      () => request({ kind: 'edit', paths: [work('.git', 'modules', 'lib', 'hooks', 'post-checkout')] }),
      ['ask', 'edit-execution-path'],
    ],
    [
      'edit inside the git directory of a nested checkout',
      'auto',
      () => request({ kind: 'edit', paths: [work('vendor', 'lib', '.git', 'config')] }),
      ['ask', 'edit-execution-path'],
    ],
    [
      'edit of the ignore file next to the git directory',
      'auto',
      () => request({ kind: 'edit', paths: [work('.gitignore')] }),
      ['allow', 'edit-auto'],
    ],
    [
      'read-only command with a word too long to be a file name',
      'ask',
      () => request({ kind: 'command', command: `echo ${'a'.repeat(300)}` }),
      ['ask', 'command'],
    ],
    [
      'read of a path with a segment too long to be a file name',
      'ask',
      () => request({ kind: 'read', paths: [work('a'.repeat(300))] }),
      ['deny', 'path-unresolvable'],
    ],
  ];
  for (const [name, mode, build, [verdict, rule]] of cases) {
    it(`${mode}: ${name} -> ${verdict} (${rule})`, () => {
      assert.deepEqual(decide({ mode, request: build(), fence, io }), { verdict, rule });
    });
  }

  it('sees a link that appears between two decisions', () => {
    const edit = request({ kind: 'edit', paths: [work('later', 'file.txt')] });
    assert.deepEqual(decide({ mode: 'auto', request: edit, fence, io }), {
      verdict: 'allow',
      rule: 'edit-auto',
    });
    symlinkSync(join(root, 'outside'), work('later'));
    assert.deepEqual(decide({ mode: 'auto', request: edit, fence, io }), {
      verdict: 'ask',
      rule: 'edit-outside',
    });
  });
});

describe('isReadOnlyCommand', () => {
  const readOnly: string[] = [
    'ls',
    'ls -la',
    'ls -la src/core',
    'ls -lah --color=never',
    'ls -- src',
    '  ls   -la  ',
    'ls ""',
    "'ls' -la",
    'l"s" src',
    'cat README.md',
    'cat src/a.ts src/b.ts',
    'cat -n src/a.ts',
    'cat "my notes.md"',
    "cat 'my notes.md' other.md",
    'cat 문서.md',
    'head -n 20 package.json',
    'head -20 notes.txt',
    'tail -n 5 app.log',
    'tail -5 app.log',
    'tail -c 100 app.log',
    'tail -n 20 -q a.log b.log',
    'wc -l src/a.ts',
    'wc -lw README.md',
    'wc --lines README.md',
    'pwd',
    'rg TODO',
    'rg -n TODO src',
    'rg -n "hello world" src',
    "rg 'foo\\.bar' src",
    'rg --pretty TODO',
    'rg --files',
    'rg -i -g "*.ts" TODO',
    'grep -rn TODO src',
    "grep -n 'a b' notes.txt",
    'grep -e pattern notes.txt',
    "grep --include='*.ts' -rn TODO .",
    // Long options that only share a prefix with a blocked one.
    'grep --files-with-matches TODO src',
    'grep --file=patterns.txt -r src',
    'grep --fixed-strings --color=never --count TODO notes.txt',
    'grep --context=2 --perl-regexp --version',
    'grep --silent --devices=skip TODO notes.txt',
    'grep -c "" notes.txt',
    'find . -name "*.ts"',
    "find src -type f -name '*.test.ts'",
    'find . -maxdepth 2 -type d',
    'find . -name rm',
    'tree -L 2',
    'tree -a -I node_modules',
    'stat package.json',
    'stat -f %z package.json',
    'file src/a.ts',
    'file -b src/a.ts',
    'which node',
    'echo hello',
    'echo "quoted arguments with spaces"',
    "echo 'single quoted'",
    'echo a=b',
    // A comment only removes words, so judging them as arguments errs on the safe side.
    'echo hi # note',
    'git status',
    'git status --short',
    'git log --oneline -n 5',
    'git log -p -- src/a.ts',
    'git log --format=%H',
    "git log --format='%h %s'",
    'git log --since=2024-01-01 --author=someone',
    'git log -S"needle" --oneline',
    'git diff',
    'git diff HEAD~1',
    'git diff --stat main..HEAD',
    'git diff --no-ext-diff --no-textconv',
    'git diff --exit-code',
    'git diff --word-diff',
    'git show HEAD',
    'git show HEAD:src/a.ts',
    'git show --stat HEAD^',
    'git show --oneline --no-patch HEAD',
    'git blame src/a.ts',
    'git blame -L 1,20 src/a.ts',
    'git ls-files',
    'git ls-files --others --exclude-standard',
    'git rev-parse HEAD',
    'git rev-parse --show-toplevel',
    'git describe --tags --always',
    'git branch',
    'git branch -a',
    'git branch -r -v',
    'git branch -vv',
    'git branch --list',
    'git branch --show-current',
    'git branch --all --verbose',
    'git branch --remotes',
    'git remote',
    'git remote -v',
    'git tag',
    'git tag -l',
    'git tag --list',
  ];

  const notReadOnly: [command: string, why: string][] = [
    // More than one command, redirection, substitution.
    ['ls; rm -rf x', 'a second command'],
    ['ls ; rm -rf x', 'a second command'],
    ['ls && rm x', 'a second command'],
    ['ls || rm x', 'a second command'],
    ['ls & rm x', 'a background command'],
    ['ls | wc -l', 'a pipe'],
    ['cat a > b', 'output redirection'],
    ['cat a >> b', 'output redirection'],
    ['cat a 2> b', 'output redirection'],
    ['echo hi > f', 'output redirection'],
    ['echo hi >f', 'output redirection'],
    ['cat < a', 'input redirection'],
    ['echo `id`', 'command substitution with backticks'],
    ['echo $(id)', 'command substitution with dollar-parentheses'],
    ['echo "$(id)"', 'command substitution inside double quotes'],
    ["echo '$(id)'", 'a metacharacter, even though single-quoted'],
    ["grep 'a|b' notes.txt", 'a metacharacter, even though single-quoted'],
    ['echo $HOME', 'variable expansion'],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell syntax is the input under test
    ['echo ${HOME}', 'variable expansion'],
    ['cat <(ls)', 'process substitution'],
    ['echo {a,b}', 'brace expansion'],
    ['(ls)', 'a subshell'],
    ['ls\nrm -rf x', 'a newline between two commands'],
    ['ls \\\n-la', 'a backslash-newline'],
    ['ls\r\nrm x', 'a carriage return'],
    ['ls\t-la', 'a tab'],
    ['cat a\0b', 'a NUL character'],
    ['ls\u00a0-la', 'a no-break space'],
    ['ls\u3000-la', 'an ideographic space'],
    ['cat a\u2028rm x', 'a line separator'],
    ['ls \u202e-la', 'a text-direction override'],
    // Quotes, escapes and globs.
    ['cat "a', 'an unbalanced double quote'],
    ["cat 'a", 'an unbalanced single quote'],
    ['echo "it\'s', 'an unbalanced double quote around a single quote'],
    ['cat a\\ b', 'a backslash outside quotes'],
    ['echo "a\\"b"', 'a backslash inside double quotes'],
    ['echo "a\\nb"', 'a backslash inside double quotes'],
    ['ls *.ts', 'an unquoted glob'],
    ['cat .e*', 'an unquoted glob that can expand to a secret name'],
    ['cat src/?.ts', 'an unquoted glob'],
    ['ls [ab].ts', 'an unquoted glob'],
    // Paths outside the working directory and secret names.
    ['cat ../outside', 'a .. segment'],
    ['cat src/../../outside', 'a .. segment'],
    ['cat ..', 'a .. segment'],
    ['ls ../', 'a .. segment'],
    ['git log -- ../other', 'a .. segment'],
    ['cat /etc/passwd', 'an absolute path'],
    ['ls /', 'an absolute path'],
    ['find / -name x', 'an absolute path'],
    ['find . -newer /etc/passwd', 'an absolute path'],
    ['git diff --no-index /etc/passwd a', 'an absolute path'],
    ['cat ~/.ssh/id_ed25519', 'a home path'],
    ['cat ~', 'a home path'],
    ['ls ~root', 'a home path'],
    ['cat "~/x"', 'a home path, even though quoted'],
    ['find ~ -name x', 'a home path'],
    ['cat =ls', 'an = expansion'],
    ['echo x=a:~', 'a home path after a colon, which sh and bash expand'],
    ['cat x=a:~/.ssh/id_ed25519', 'a home path after a colon, which sh and bash expand'],
    ['echo x=~', 'a home path after =, which bash expands'],
    ['cat .env', 'a secret name'],
    ['cat .env.local', 'a secret name'],
    ['cat sub/.env', 'a secret name'],
    ['cat ./.env', 'a secret name'],
    ['cat .env/.', 'a secret name before a trailing dot segment'],
    ['ls sub/.env.local/./', 'a secret name before a trailing dot segment'],
    ['cat .ENV', 'a secret name in another case'],
    ['cat ".env"', 'a quoted secret name'],
    ["cat '.env'", 'a quoted secret name'],
    ['cat .e"n"v', 'a secret name assembled from quoted parts'],
    ['head -n 1 .env.production', 'a secret name'],
    ['tail .env', 'a secret name'],
    ['wc -c .env', 'a secret name'],
    ['stat .env', 'a secret name'],
    ['file .env', 'a secret name'],
    ['grep KEY .env', 'a secret name'],
    ['rg KEY .env.local', 'a secret name'],
    ['find . -name .env', 'a secret name'],
    ['git blame .env', 'a secret name'],
    ['git show HEAD:.env', 'a secret name after a colon'],
    ['git show HEAD:sub/.env.local', 'a secret name after a colon'],
    ['git show HEAD:../x', 'a .. segment after a colon'],
    ['git show HEAD:/etc/passwd', 'an absolute path after a colon'],
    ['grep -f /etc/passwd x', 'an absolute path as an option value'],
    ['grep --file=/etc/passwd x', 'an absolute path after ='],
    ['grep --file=.env x', 'a secret name after ='],
    ['grep --file=../x y', 'a .. segment after ='],
    ['grep -f.env x', 'a secret name glued to an option'],
    ['grep -rf/etc/passwd .', 'an absolute path glued to an option cluster'],
    ['grep -f../x y', 'a .. segment glued to an option'],
    ['grep -f~/x y', 'a home path glued to an option'],
    ['rg --ignore-file=../x y', 'a .. segment after ='],
    ['rg --ignore-file=~/x y', 'a home path after ='],
    // Programs outside the list.
    ['rm -rf x', 'not a listed program'],
    ['npm test', 'not a listed program'],
    ['node script.js', 'not a listed program'],
    ['sh -c ls', 'not a listed program'],
    ['bash -lc ls', 'not a listed program'],
    ['env ls', 'not a listed program'],
    ['sudo ls', 'not a listed program'],
    ['xargs ls', 'not a listed program'],
    ['time ls', 'not a listed program'],
    ['command ls', 'not a listed program'],
    ['exec ls', 'not a listed program'],
    ['eval ls', 'not a listed program'],
    ['! ls', 'not a listed program'],
    ['FOO=bar ls', 'a variable assignment'],
    ['GIT_EXTERNAL_DIFF=evil git diff', 'a variable assignment'],
    ['./ls', 'a program given by path'],
    ['/bin/ls', 'a program given by path'],
    ['LS', 'a program name in another case'],
    ['Git status', 'a program name in another case'],
    ['sed -n 1p a', 'not a listed program'],
    ['awk 1 a', 'not a listed program'],
    ['less a', 'not a listed program'],
    ['cp a b', 'not a listed program'],
    ['mv a b', 'not a listed program'],
    ['touch a', 'not a listed program'],
    ['curl example.com', 'not a listed program'],
    ['cd src', 'not a listed program'],
    ['source x', 'not a listed program'],
    ['. x', 'not a listed program'],
    ['constructor', 'a property name of every object'],
    ['toString x', 'a property name of every object'],
    ['__proto__', 'a property name of every object'],
    ['hasOwnProperty ls', 'a property name of every object'],
    ['', 'empty'],
    ['   ', 'blank'],
    ['""', 'an empty program name'],
    // find
    ['find . -delete', '-delete'],
    ['find . -exec rm {} +', '-exec'],
    ['find . -exec rm x +', '-exec'],
    ['find . -execdir sh x', '-execdir'],
    ['find . -ok rm x', '-ok'],
    ['find . -okdir rm x', '-okdir'],
    ['find . -fprint out', '-fprint'],
    ['find . -fprint0 out', '-fprint0'],
    ['find . -fprintf out %p', '-fprintf'],
    ['find . -fls out', '-fls'],
    ['find . -follow', '-follow'],
    ['find . -files0-from list', '-files0-from'],
    // In the shell of Claude Code `find` is bfs, where -rm deletes like -delete (measured).
    ['find . -rm', '-rm'],
    ['find . -name victim -rm', '-rm'],
    ['find . -type f -rm -print', '-rm'],
    ['find -L . -name x', '-L'],
    ['find -H . -name x', '-H'],
    // rg and grep
    ['rg --pre sh x', '--pre'],
    ['rg --pre=sh x', '--pre='],
    ['rg --pr=sh x', 'an abbreviation of --pre'],
    ['rg --hostname-bin evil x', '--hostname-bin'],
    ['rg --hostname-bin=evil x', '--hostname-bin='],
    ['rg -z x', '-z'],
    ['rg --search-zip x', '--search-zip'],
    ['rg -L x', '-L'],
    ['rg -iL x', '-L in a cluster'],
    ['rg --follow x', '--follow'],
    ['grep -R x .', '-R'],
    ['grep -rS x .', '-S'],
    ['grep -rO x .', '-O'],
    ['grep --dereference-recursive x .', '--dereference-recursive'],
    // In the shell of Claude Code `grep` is ugrep (measured): these two read outside the tree.
    ['grep -r x --dereference-files .', '--dereference-files, which follows links to files'],
    ['grep --dereference x .', 'an abbreviation of both --dereference options'],
    ['grep x --from=list', '--from=, a list of files to search'],
    ['grep --from list x', '--from'],
    ['grep --fr=list x', 'an abbreviation of --from'],
    ['grep --filter=sh x .', '--filter=, which runs a program'],
    ['grep --pager=sh x .', '--pager=, which runs a program'],
    ['grep --pager x .', '--pager'],
    ['grep --view=sh x .', '--view=, which runs a program'],
    ['grep --config=options x .', '--config=, which reads options from a file'],
    ['grep --save-config x', '--save-config, which writes a file'],
    // tail: following a file never ends.
    ['tail -f app.log', '-f'],
    ['tail -F app.log', '-F'],
    ['tail -n 5 -f app.log', '-f'],
    ['tail -qf app.log', '-f in a cluster'],
    ['tail -fn 5 app.log', '-f in a cluster'],
    ['tail --follow app.log', '--follow'],
    ['tail --follow=name app.log', '--follow='],
    ['tail --fol app.log', 'an abbreviation of --follow'],
    ['tail --retry app.log', '--retry'],
    // wc, file, tree, ls
    ['wc --files0-from=list', '--files0-from='],
    ['wc --files0-from list', '--files0-from'],
    ['file -f list', '-f'],
    ['file --files-from list', '--files-from'],
    ['file -m magic a', '-m'],
    ['file --magic-file=magic a', '--magic-file='],
    ['file -C', '-C'],
    ['file --compile', '--compile'],
    ['file -z a.gz', '-z'],
    ['file -Z a.gz', '-Z'],
    ['file --uncompress a.gz', '--uncompress'],
    ['file --uncompress-noreport a.gz', '--uncompress-noreport'],
    ['tree -o out.txt', '-o'],
    ['tree -ao out.txt', '-o in a cluster'],
    ['tree -R', '-R'],
    ['tree -l', '-l'],
    ['ls -L', '-L'],
    ['ls -lL link', '-L in a cluster'],
    ['ls --dereference', '--dereference'],
    // git
    ['git', 'no subcommand'],
    ['git -c core.pager=sh log', 'an option before the subcommand'],
    ['git -C sub status', 'an option before the subcommand'],
    ['git --no-pager log', 'an option before the subcommand'],
    ['git --git-dir=x status', 'an option before the subcommand'],
    ['git -p log', 'an option before the subcommand'],
    ['git --exec-path=x status', 'an option before the subcommand'],
    ['git log --output=x', '--output='],
    ['git log --output x', '--output'],
    ['git log --out=x', 'an abbreviation of --output'],
    ['git diff --output=patch.diff', '--output='],
    ['git diff -o out', '-o'],
    ['git diff -oout', '-o with a value'],
    ['git ls-files -o', '-o'],
    ['git diff --ext-diff', '--ext-diff'],
    ['git log -p --ext-diff', '--ext-diff'],
    ['git show --textconv HEAD:a', '--textconv'],
    ['git log --show-signature', '--show-signature'],
    ["git log --format='%GK'", 'a signature placeholder'],
    ['git log --pretty=%GS', 'a signature placeholder'],
    ['git log --help', '--help'],
    ['git status --help', '--help'],
    ['git branch -D x', 'deletes a branch'],
    ['git branch -d x', 'deletes a branch'],
    ['git branch new-branch', 'creates a branch'],
    ['git branch -m old new', 'renames a branch'],
    ['git branch --list pattern', 'a positional argument'],
    ['git branch -a extra', 'a positional argument'],
    ['git branch --edit-description', 'opens an editor'],
    ['git remote add origin x', 'changes remotes'],
    ['git remote remove origin', 'changes remotes'],
    ['git remote show origin', 'contacts the remote'],
    ['git remote -v show', 'more than -v'],
    ['git remote --verbose', 'not spelled -v'],
    ['git tag v1', 'creates a tag'],
    ['git tag -d v1', 'deletes a tag'],
    ['git tag -l v1', 'a positional argument'],
    ['git tag -a v1 -m x', 'creates a tag'],
    ['git push', 'not a listed subcommand'],
    ['git pull', 'not a listed subcommand'],
    ['git fetch', 'not a listed subcommand'],
    ['git commit -m x', 'not a listed subcommand'],
    ['git checkout main', 'not a listed subcommand'],
    ['git switch main', 'not a listed subcommand'],
    ['git stash', 'not a listed subcommand'],
    ['git stash list', 'not a listed subcommand'],
    ['git config user.name', 'not a listed subcommand'],
    ['git config --get user.name', 'not a listed subcommand'],
    ['git add .', 'not a listed subcommand'],
    ['git reset --hard', 'not a listed subcommand'],
    ['git clean -fd', 'not a listed subcommand'],
    ['git grep TODO', 'not a listed subcommand'],
    ['git cat-file -p HEAD', 'not a listed subcommand'],
    ['git worktree list', 'not a listed subcommand'],
    ['git submodule status', 'not a listed subcommand'],
    ['git apply x', 'not a listed subcommand'],
    ['git Status', 'a subcommand in another case'],
  ];

  for (const command of readOnly) {
    it(`read-only: ${JSON.stringify(command)}`, () => {
      assert.equal(isReadOnlyCommand(command, FENCE), true);
    });
  }

  for (const [command, why] of notReadOnly) {
    it(`not read-only: ${JSON.stringify(command)} (${why})`, () => {
      assert.equal(isReadOnlyCommand(command, FENCE), false);
    });
  }

  it('has enough cases to mean something', () => {
    assert.ok(readOnly.length + notReadOnly.length >= 60);
    assert.equal(
      new Set([...readOnly, ...notReadOnly.map(([command]) => command)]).size,
      readOnly.length + notReadOnly.length,
    );
  });

  it('does not judge a command that is not text', () => {
    // A list would otherwise be read word by word, and `['ls']` pass for the command it holds.
    const notText: unknown[] = [undefined, null, 42, true, {}, ['ls'], ['git', ' ', 'status'], Symbol('ls')];
    for (const command of notText) {
      assert.equal(isReadOnlyCommand(command as string, FENCE), false, typeof command);
    }
  });

  it('judges commands of up to 1,000 characters and no longer ones', () => {
    assert.equal(isReadOnlyCommand(`echo ${'a'.repeat(995)}`, FENCE), true);
    assert.equal(isReadOnlyCommand(`echo ${'a'.repeat(996)}`, FENCE), false);
  });

  it('uses the secret names of the fence it is given', () => {
    assert.equal(isReadOnlyCommand('cat credentials.json', FENCE), true);
    assert.equal(
      isReadOnlyCommand('cat credentials.json', { ...FENCE, secretNames: ['credentials.*'] }),
      false,
    );
    assert.equal(isReadOnlyCommand('cat .env', { ...FENCE, secretNames: [] }), true);
  });

  it('does not throw over a fence it cannot read, and takes no argument for harmless then', () => {
    const broken: unknown[] = [
      undefined,
      null,
      42,
      'fence',
      {},
      { ...FENCE, secretNames: undefined },
      { ...FENCE, secretNames: '.env' },
      { ...FENCE, secretNames: [null] },
      { ...FENCE, secretNames: ['.env', 42] },
    ];
    for (const fence of broken) {
      const label = JSON.stringify(fence) ?? String(fence);
      // Without the secret names nothing shows that `a.txt` is not one of them.
      for (const command of ['cat a.txt', 'git show HEAD:a.txt', 'grep -rn x src']) {
        assert.equal(isReadOnlyCommand(command, fence as Fence), false, `${command} with ${label}`);
      }
      // What is refused for its text alone, and what names no file, does not need the fence.
      assert.equal(isReadOnlyCommand('cat /etc/passwd', fence as Fence), false, label);
      assert.equal(isReadOnlyCommand('rm -rf x', fence as Fence), false, label);
      assert.equal(isReadOnlyCommand('pwd', fence as Fence), true, label);
    }
    // In a decision such a fence is no reason to ask or to allow: the request is denied.
    for (const mode of MODES) {
      const decision = decide({
        mode,
        request: request({ kind: 'command', command: 'cat a.txt' }),
        fence: { ...FENCE, secretNames: undefined } as unknown as Fence,
        io: IO,
      });
      assert.deepEqual(decision, { verdict: 'deny', rule: 'path-unresolvable' }, mode);
    }
  });

  it('is what decide allows without asking, and nothing else among commands in mode ask', () => {
    for (const command of [...readOnly, ...notReadOnly.map(([text]) => text)]) {
      const decision = decide({
        mode: 'ask',
        request: request({ kind: 'command', command }),
        fence: FENCE,
        io: IO,
      });
      const expected = isReadOnlyCommand(command, FENCE) ? 'allow' : 'ask';
      assert.equal(decision.verdict, expected, command);
    }
  });
});
