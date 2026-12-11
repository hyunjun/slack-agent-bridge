/**
 * What version of the bridge a directory holds.
 *
 * A deploy copies one commit of the repository into a release directory and writes a `RELEASE`
 * file into it. The version of the bridge is the version of its package followed by the commit:
 * `0.1.0+1a2b3c4`. A directory without that file is a working copy and calls itself `0.1.0+dev`.
 *
 * The version of the package also tells what a release can read. A `config.json` may hold the
 * sections of both chat services, and a release from before that refuses such a file: its
 * daemon does not start. From `READS_BOTH_FROM` on a release reads it, and
 * `readsBothChatServices` judges a directory by that, for a deploy that must not go back to a
 * release which cannot read the configuration of its machine.
 *
 * Neither the `RELEASE` file nor `package.json` is ever waited for: what stands in the place of
 * one of them and is no regular file (a named pipe, a device, a socket) is taken for a file that
 * cannot be read, and nothing is read from it. Writing the `RELEASE` file does not wait either:
 * the temporary file it is written to is made anew, and whatever stood under its name (a named
 * pipe, a link) is removed and never opened.
 */

import { closeSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { readRegularFile } from './config.ts';

/** Name of the file a deploy writes into the root of a release. */
export const RELEASE_FILE = 'RELEASE';

export type Release = {
  /** The commit the release was made from: forty hexadecimal digits in small letters. */
  sha: string;
  /** When the release was made, as an ISO time. */
  createdAt: string;
};

const SHA = /^[0-9a-f]{40}$/;

/** Whether a text is a full commit id as `Release.sha` holds it. */
export function isCommitId(text: unknown): text is string {
  return typeof text === 'string' && SHA.test(text);
}

/**
 * Read the `RELEASE` file of a directory.
 * @returns The release, or `undefined` when there is no such file, it cannot be read, or it does
 *   not name a commit and a time. The time is any text that is not empty: whether it reads as a
 *   time is for whoever orders releases by it. What else the file holds is left out. Never
 *   throws, and never waits: what is no regular file cannot be read.
 */
export function readRelease(root: string): Release | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readRegularFile(join(root, RELEASE_FILE)));
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  const { sha, createdAt } = parsed as Record<string, unknown>;
  if (!isCommitId(sha) || typeof createdAt !== 'string' || createdAt === '') return undefined;
  return { sha, createdAt };
}

/**
 * Write the `RELEASE` file of a directory, as a whole: a file that was there is replaced and
 * never written into. Only the commit and the time are written. It never waits: the temporary
 * file it writes beside the `RELEASE` file is made anew, and what stood under that name is
 * removed and not opened.
 * @throws TypeError when `release.sha` is no full commit id; and when the file cannot be written.
 */
export function writeRelease(root: string, release: Release): void {
  if (!isCommitId(release.sha)) throw new TypeError('a release names a full commit id');
  const file = join(root, RELEASE_FILE);
  const temporary = `${file}.tmp`;
  // A deploy that was cut off may have left its temporary file behind.
  rmSync(temporary, { force: true });
  // Created exclusively: never written through a link or into what somebody else made.
  const fd = openSync(temporary, 'wx');
  try {
    writeFileSync(fd, `${JSON.stringify({ sha: release.sha, createdAt: release.createdAt })}\n`);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, file);
}

/**
 * The version the package in a directory gives itself, or `0.0.0` when that cannot be read: also
 * where what stands for `package.json` is no regular file, which is not waited for.
 */
function packageVersion(root: string): string {
  try {
    const parsed: unknown = JSON.parse(readRegularFile(join(root, 'package.json')));
    const version = (parsed as { version?: unknown } | null)?.version;
    return typeof version === 'string' && /^[0-9A-Za-z.+-]{1,40}$/.test(version) ? version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * The version of the package from which a release reads a `config.json` that holds the sections
 * of both chat services. A release of an earlier version refuses such a file.
 */
export const READS_BOTH_FROM = '0.1.0';

/** A version of three numbers, with or without a build behind a plus sign. */
const THREE_NUMBERS = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:\+[0-9A-Za-z.-]+)?$/;

/** The three numbers of a version; undefined for one that is not three numbers. */
function numbersOf(version: string): number[] | undefined {
  const numbers = THREE_NUMBERS.exec(version)?.slice(1, 4);
  return numbers?.map(Number);
}

/**
 * Whether the release, or the working copy, in `root` reads a `config.json` that holds the
 * sections of both chat services: its package gives itself a version of `READS_BOTH_FROM` or a
 * later one, judged by its three numbers, each as a number and the first of them first. A
 * version that is no three numbers says nothing of that (one with a word behind a hyphen, as a
 * version before a release has), and neither does a package that cannot be read: such a
 * directory counts as one that does not read both. Never throws, and never waits for a file.
 */
export function readsBothChatServices(root: string): boolean {
  const has = numbersOf(packageVersion(root));
  const needs = numbersOf(READS_BOTH_FROM);
  if (has === undefined || needs === undefined) return false;
  for (const [place, needed] of needs.entries()) {
    const number = has[place] ?? 0;
    if (number !== needed) return number > needed;
  }
  return true;
}

/**
 * The version of the bridge in `root`: the package version, a plus sign, and the first seven
 * digits of the release's commit, or `dev` for a directory that is no release. Never throws, and
 * never waits for a file.
 */
export function bridgeVersion(root: string): string {
  const release = readRelease(root);
  return `${packageVersion(root)}+${release === undefined ? 'dev' : release.sha.slice(0, 7)}`;
}
