/**
 * Locations of the agent binaries pinned by package-lock.json, and the versions they are pinned at.
 *
 * The bridge runs these, not whatever `claude` or `codex` the machine has installed, so the version
 * tested in CI is the version that runs.
 *
 * The package.json of a pinned package is never waited for: what stands in its place and is no
 * regular file (a named pipe, a device, a socket) is a file that cannot be read, and nothing is
 * read from it.
 */

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { readRegularFile } from '../config.ts';

/** Rust target triples of the Codex platform packages. */
const CODEX_TRIPLES: Readonly<Record<string, string>> = {
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'linux-arm64': 'aarch64-unknown-linux-musl',
  'linux-x64': 'x86_64-unknown-linux-musl',
};

/**
 * Directory of an installed package, found the way Node looks up `node_modules`.
 * Reading the directory directly works for packages that export neither an entry point nor
 * their package.json.
 *
 * @param from The directory the search starts in; that of this file unless a test hands one in.
 */
function packageDir(name: string, from: string = import.meta.dirname): string {
  let dir = from;
  for (;;) {
    const candidate = join(dir, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return candidate;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`${name} is not installed`);
    dir = parent;
  }
}

/** True on Linux systems whose C library is musl rather than glibc. */
export function isMusl(): boolean {
  if (process.platform !== 'linux') return false;
  const report = process.report.getReport() as { header?: { glibcVersionRuntime?: string } };
  return report.header?.glibcVersionRuntime === undefined;
}

/** The Claude Code binary bundled with the Agent SDK for this platform. */
export function claudeBinaryPath(
  platform: string = process.platform,
  arch: string = process.arch,
  musl: boolean = isMusl(),
): string {
  const variant = platform === 'linux' && musl ? '-musl' : '';
  return join(packageDir(`@anthropic-ai/claude-agent-sdk-${platform}-${arch}${variant}`), 'claude');
}

/** The native Codex binary. Spawn this rather than the launcher script so signals reach it. */
export function codexBinaryPath(platform: string = process.platform, arch: string = process.arch): string {
  const key = `${platform}-${arch}`;
  const triple = CODEX_TRIPLES[key];
  if (triple === undefined) throw new Error(`no pinned Codex binary for ${key}`);
  return join(packageDir(`@openai/codex-${key}`), 'vendor', triple, 'bin', 'codex');
}

/**
 * The package.json of an installed dependency, parsed. The file is never waited for: what stands
 * in its place and is no regular file is refused before anything is read from it, and that is
 * thrown as what keeps any other file from being read is.
 */
function manifestOf(name: string, from?: string): unknown {
  return JSON.parse(readRegularFile(join(packageDir(name, from), 'package.json')));
}

/**
 * Version of an installed dependency, read from its package.json.
 *
 * @param from The directory the search for the package starts in; that of this file unless a
 *   test hands one in.
 * @throws when the package is not installed, and when its package.json cannot be read or is no
 *   JSON. What stands in the place of that file and is no regular file (a named pipe, a device,
 *   a socket) cannot be read: it is not waited for, and nothing is read from it.
 */
export function installedVersion(name: string, from?: string): string {
  return (manifestOf(name, from) as { version: string }).version;
}

/** A version as a package names one: three numbers, and what may follow them for a pre-release or build. */
const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;

/**
 * The version of Claude Code that the installed Agent SDK bundles, as the SDK names it itself in
 * the field `claudeCodeVersion` of its package.json. The version of the SDK is another number, and
 * nobody has to know how the two go together.
 *
 * @param manifest The SDK's package.json, parsed; that of the installed SDK unless a test hands one in.
 * @throws when the SDK is not installed, its package.json cannot be read (what is no regular
 *   file cannot, and is not waited for), or the field is missing or is no version.
 */
export function pinnedClaudeCodeVersion(
  manifest: unknown = manifestOf('@anthropic-ai/claude-agent-sdk'),
): string {
  const version =
    typeof manifest === 'object' && manifest !== null && Object.hasOwn(manifest, 'claudeCodeVersion')
      ? (manifest as { claudeCodeVersion: unknown }).claudeCodeVersion
      : undefined;
  if (typeof version !== 'string' || !VERSION.test(version)) {
    throw new Error('the Agent SDK does not name the version of Claude Code it bundles');
  }
  return version;
}
