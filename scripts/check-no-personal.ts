/**
 * Scans repository files for secrets and personal data before they reach a public repository.
 *
 * This is a safety net, not a guarantee: it catches known token shapes, home-directory paths,
 * e-mail addresses, real-looking Slack IDs, and any string listed in a private deny list.
 *
 * Usage:
 *   node scripts/check-no-personal.ts            scan every file git would track
 *   node scripts/check-no-personal.ts --staged   scan only staged files (pre-commit)
 *   node scripts/check-no-personal.ts a.ts b.md  scan the given files
 *
 * Exit status 1 when anything was found, and also when a file named on the command line does not
 * exist or is not a file: a mistyped list must not pass as clean.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type Finding = {
  file: string;
  line: number;
  rule: string;
  /** The offending text with its middle masked, so the report never repeats a secret. */
  excerpt: string;
};

type Rule = {
  name: string;
  pattern: RegExp;
  /** Return true when a match is known to be harmless. */
  allow?: (match: RegExpExecArray) => boolean;
};

const PLACEHOLDER_HOME_NAMES = new Set(['you', 'user', 'example', 'runner', 'me']);

const ALLOWED_EMAIL_DOMAINS = new Set([
  'example.com',
  'example.org',
  'users.noreply.github.com',
  'anthropic.com',
]);

/** Synthetic Slack IDs used in fixtures and docs, such as U0000000001 or C0TESTCHANNEL. */
function isSyntheticSlackId(id: string): boolean {
  return /^[A-Z]0{3,}/.test(id) || /TEST|FAKE|EXAMPLE/.test(id);
}

const RULES: Rule[] = [
  { name: 'slack-token', pattern: /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g },
  { name: 'slack-app-token', pattern: /\bxapp-\d-[A-Za-z0-9-]{10,}/g },
  { name: 'aws-access-key-id', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { name: 'bedrock-api-key', pattern: /\bABSK[A-Za-z0-9+/=]{20,}/g },
  { name: 'bedrock-api-key', pattern: /\bbedrock-api-key-[A-Za-z0-9+/=_-]{20,}/g },
  { name: 'openai-api-key', pattern: /\bsk-[A-Za-z0-9_-]{20,}/g },
  {
    name: 'home-directory-path',
    pattern: /\/(?:Users|home)\/([A-Za-z0-9._-]+)/g,
    allow: (match) => PLACEHOLDER_HOME_NAMES.has(match[1] ?? ''),
  },
  {
    name: 'email-address',
    pattern: /[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g,
    allow: (match) => ALLOWED_EMAIL_DOMAINS.has((match[1] ?? '').toLowerCase()),
  },
  {
    name: 'slack-id',
    // A Slack ID is one of these letters followed by 8-11 upper-case letters or digits.
    // Requiring a digit keeps ordinary upper-case words out.
    pattern: /\b[UWTCDGB](?=[A-Z0-9]*\d)[A-Z0-9]{8,11}\b/g,
    allow: (match) => isSyntheticSlackId(match[0]),
  },
];

function mask(text: string): string {
  if (text.length <= 8) return `${text.slice(0, 2)}…`;
  return `${text.slice(0, 4)}…${text.slice(-2)}`;
}

/**
 * Scan one file's text.
 * @param denyList Exact strings (names, hostnames, real IDs) that must never appear; matched case-insensitively.
 */
export function scanText(file: string, text: string, denyList: readonly string[] = []): Finding[] {
  const findings: Finding[] = [];
  const lines = text.split('\n');
  for (const [index, line] of lines.entries()) {
    for (const rule of RULES) {
      rule.pattern.lastIndex = 0;
      for (let match = rule.pattern.exec(line); match !== null; match = rule.pattern.exec(line)) {
        if (rule.allow?.(match)) continue;
        findings.push({ file, line: index + 1, rule: rule.name, excerpt: mask(match[0]) });
      }
    }
    const lower = line.toLowerCase();
    for (const entry of denyList) {
      if (entry !== '' && lower.includes(entry.toLowerCase())) {
        findings.push({ file, line: index + 1, rule: 'deny-list', excerpt: mask(entry) });
      }
    }
  }
  return findings;
}

/** Strings the owner never wants published. The file is private and optional. */
export function loadDenyList(path: string): string[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
}

function git(args: string[]): string[] {
  const output = execFileSync('git', args, { encoding: 'utf8' });
  return output.split('\0').filter((entry) => entry !== '');
}

/** The files to scan, and whether the caller named them (as opposed to git listing them). */
function filesToScan(argv: readonly string[]): { files: string[]; named: boolean } {
  const explicit = argv.filter((arg) => !arg.startsWith('--'));
  if (explicit.length > 0) return { files: explicit, named: true };
  if (argv.includes('--staged')) {
    return { files: git(['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z']), named: false };
  }
  return { files: git(['ls-files', '--cached', '--others', '--exclude-standard', '-z']), named: false };
}

function looksBinary(buffer: Buffer): boolean {
  return buffer.subarray(0, 8000).includes(0);
}

/** Why a path cannot be scanned; undefined when it is a file. */
function unreadable(file: string): string | undefined {
  if (!existsSync(file)) return 'no such file';
  return statSync(file).isFile() ? undefined : 'not a file';
}

/** What `main` uses in place of the owner's private deny list and the error stream; for tests. */
export type MainOptions = {
  denyList?: readonly string[];
  report?: (line: string) => void;
};

/**
 * Run the check and return the exit status: 0 when every file is clean, 1 otherwise.
 *
 * A path named in `argv` that does not exist or is not a regular file counts as a failure and is
 * reported; the other files are still scanned. Files that git lists are different: one that is gone
 * from the working tree is skipped, because there is nothing left to publish.
 */
export function main(argv: readonly string[], options: MainOptions = {}): number {
  const denyList =
    options.denyList ?? loadDenyList(join(homedir(), '.config', 'slack-agent-bridge', 'denylist.txt'));
  const report = options.report ?? ((line: string) => console.error(line));
  const { files, named } = filesToScan(argv);
  const findings: Finding[] = [];
  const notScanned: string[] = [];
  for (const file of files) {
    const problem = unreadable(file);
    if (problem !== undefined) {
      if (named) notScanned.push(`${file}  not-scanned  ${problem}`);
      continue;
    }
    const buffer = readFileSync(file);
    if (looksBinary(buffer)) continue;
    findings.push(...scanText(file, buffer.toString('utf8'), denyList));
  }
  for (const finding of findings) {
    report(`${finding.file}:${finding.line}  ${finding.rule}  ${finding.excerpt}`);
  }
  for (const line of notScanned) report(line);
  if (findings.length > 0) {
    report(
      `\ncheck-no-personal: ${findings.length} finding(s). Nothing personal or secret may be committed.`,
    );
  }
  if (notScanned.length > 0) {
    report(`\ncheck-no-personal: ${notScanned.length} path(s) could not be scanned. Check the file list.`);
  }
  return findings.length > 0 || notScanned.length > 0 ? 1 : 0;
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
