/**
 * Scans repository files for secrets and personal data before they reach a public repository.
 *
 * This is a safety net, not a guarantee: it catches known token shapes, the addresses of Discord
 * webhooks, home-directory paths, e-mail addresses, real-looking Slack and Discord IDs, and any
 * string listed in a private deny list.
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

/** Synthetic Discord IDs used in fixtures and docs hold eight zeros in a row, as 100000000000000001 does. */
function isSyntheticDiscordId(id: string): boolean {
  return /0{8}/.test(id);
}

/**
 * How base64 writes ASCII digits. A digit is a byte 0x30 to 0x39, so its place in a group of three
 * decides its characters: the first digit of a group gives two (MD MT Mj Mz ND NT Nj Nz OD OT), the
 * second gives one (A E I M Q U Y c g k) and so does the third (w x y z 0 1 2 3 4 5). A digit that
 * ends the text as the first of its group gives MA MQ Mg Mw NA NQ Ng Nw OA OQ. None of these
 * characters differs between the standard and the URL-safe alphabet.
 */
const BASE64_OF_3_DIGITS = '(?:[MN][DTjz]|O[DT])[AEIMQUYcgk][w-z0-5]';
const BASE64_OF_2_DIGITS = '(?:[MN][DTjz]|O[DT])[AEIMQUYcgk]';
const BASE64_OF_1_DIGIT = '(?:[MN][AQgw]|O[AQ])';

/** The base64 of 17 to 20 digits: five groups of three and two more digits, or six groups and up to two. */
const BASE64_OF_DISCORD_ID = [
  `(?:${BASE64_OF_3_DIGITS}){5}`,
  `(?:${BASE64_OF_2_DIGITS}|${BASE64_OF_3_DIGITS}(?:${BASE64_OF_1_DIGIT}|${BASE64_OF_2_DIGITS})?)`,
].join('');

const RULES: Rule[] = [
  { name: 'slack-token', pattern: /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g },
  { name: 'slack-app-token', pattern: /\bxapp-\d-[A-Za-z0-9-]{10,}/g },
  { name: 'aws-access-key-id', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { name: 'bedrock-api-key', pattern: /\bABSK[A-Za-z0-9+/=]{20,}/g },
  { name: 'bedrock-api-key', pattern: /\bbedrock-api-key-[A-Za-z0-9+/=_-]{20,}/g },
  { name: 'openai-api-key', pattern: /\bsk-[A-Za-z0-9_-]{20,}/g },
  {
    name: 'discord-bot-token',
    // A Discord bot token is three runs of URL-safe base64 characters joined by two dots, and its
    // first run is the base64 of the bot's user ID: 17 to 20 digits. The padding of a run, up to
    // two "=", may stand before the dot that follows it or be left out. Only the first run is known
    // by what it holds. Of the other two the rule asks a length, at least 4 and at least 20
    // characters, because their real lengths (6, and 27 or 38) were recalled and not measured.
    //
    // What stands directly before the first run does not hide the token, which is therefore seen
    // after the "n" of a line break written as \n too. Only three more digits in base64 count as
    // part of the number, and a number of more than 20 digits is no ID. No form of a token is
    // synthetic: a test that needs such a text assembles it from parts.
    pattern: new RegExp(
      `(?<!${BASE64_OF_3_DIGITS})${BASE64_OF_DISCORD_ID}={0,2}\\.[A-Za-z0-9_-]{4,}={0,2}\\.[A-Za-z0-9_-]{20,}`,
      'g',
    ),
  },
  {
    name: 'discord-webhook-url',
    // Whoever holds the address of a Discord webhook can post through it. The address ends in
    // /api/webhooks/<id>/<token>, with a version such as /v10 after /api or without one, on
    // discord.com or discordapp.com, with or without a port and in letters of either case. The
    // secret is the token, so the rule flags the address as soon as that part has 20 URL-safe
    // characters, whatever stands in the place of the ID without a slash or white space: a
    // synthetic ID, or the name of a variable. Nothing is asked of what stands before the host
    // name either: a subdomain is covered, and so is a host whose name only ends that way.
    pattern: /discord(?:app)?\.com(?::\d+)?\/api\/(?:v\d+\/)?webhooks\/[^/\s]+\/[A-Za-z0-9_-]{20,}/gi,
  },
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
  {
    name: 'discord-id',
    // A Discord ID is a decimal number of 17 to 20 digits. A run of that many digits is flagged
    // when it stands alone, with no digit, no letter from A to Z in either case and no underscore
    // directly before or after it, and is not synthetic. A longer run of digits is no ID. The
    // boundary is that wide because the tree holds commit hashes and integrity values: digits that
    // touch a letter, as inside a hexadecimal hash or a base64 text, must not be flagged. So the
    // rule cannot see an ID that is glued to a letter or an underscore, as in user_<id>, in <id>n
    // or after the "n" of a line break written as \n. Nor can it see an ID that is split over two
    // lines, because every line is scanned on its own, or a real ID that holds eight zeros in a
    // row and so passes for synthetic. A sign hides nothing: a run between the "+", "/" or "=" of
    // a base64 text is flagged, which chance does not write, and so is every other number of that
    // length that stands alone, such as a time in nanoseconds or the digits after a decimal point.
    pattern: /(?<![A-Za-z0-9_])\d{17,20}(?![A-Za-z0-9_])/g,
    allow: (match) => isSyntheticDiscordId(match[0]),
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
