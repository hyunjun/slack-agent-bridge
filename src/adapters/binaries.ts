/**
 * Locations of the agent binaries pinned by package-lock.json.
 *
 * The bridge runs these, not whatever `claude` or `codex` the machine has installed, so the version
 * tested in CI is the version that runs.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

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
 */
function packageDir(name: string): string {
  let dir = import.meta.dirname;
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

/** Version of an installed dependency, read from its package.json. */
export function installedVersion(name: string): string {
  const manifest = JSON.parse(readFileSync(join(packageDir(name), 'package.json'), 'utf8')) as {
    version: string;
  };
  return manifest.version;
}
