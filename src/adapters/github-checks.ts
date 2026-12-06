/**
 * The runs of a commit on GitHub, asked of the public API without credentials: the second way a
 * deploy has to learn whether a commit passed its checks, for a machine without the GitHub CLI.
 *
 * `repositoryOf` is pure. `commitRuns` asks through the `fetch` it is handed and through nothing
 * else: nothing here reaches the network by itself.
 *
 * Rules that hold for everything here:
 * - Only `https://api.github.com` is asked, and only about a repository on github.com that the
 *   address of a remote names in one of two forms: `https://github.com/<owner>/<repository>` and
 *   the form of SSH, `git@<host>:<owner>/<repository>` with github.com as the host, each with or
 *   without `.git` at its end, and the first also with a slash after that. For any other address
 *   nothing is sent: one on another host, and one on github.com in another form, such as one
 *   with a user name or a credential in front of the host.
 * - What is asked is `GET /repos/<owner>/<repository>/actions/runs?head_sha=<commit>`, in pages
 *   of `PAGE_SIZE` runs.
 * - A request names no person and no machine. It carries two headers of its own, a `User-Agent`
 *   that is the name of the project and an `Accept`, and no credential: what a `fetch` adds by
 *   itself is the same on every machine.
 * - A redirect is followed to the same host only, `REDIRECTS` times in a row at most. One that
 *   points anywhere else ends the question.
 * - The whole question has one time limit, over all its requests and the reading of every
 *   answer, and of an answer at most `BODY_BYTES` are read.
 * - Every run of the commit is seen before there is an answer: pages are asked for until as many
 *   runs were read as the API counts, `PAGES` pages at most. A run that names another commit is
 *   no answer about this one.
 * - Every failure is an answer, not an exception. `commitRuns` rejects for a commit id that is
 *   none, with a `TypeError` and before anything is sent, and for nothing else.
 * - Of what the API says, only the status and the conclusion of each run and the status of an
 *   answer that refuses are passed on: no text of it.
 *
 * # What an answer of the API comes to
 *
 * | answer                                                            | comes to                    |
 * | ----------------------------------------------------------------- | --------------------------- |
 * | none: the request failed, or the time was over                    | `unreachable`               |
 * | 200 with the runs of the commit, on every page                    | the runs                    |
 * | 200 with anything else, or with more than `BODY_BYTES`            | `unreadable`                |
 * | 301, 302, 303, 307 or 308 to the same host                        | the answer from there       |
 * | such a status to another host, without a place, or once too often | `unreadable`                |
 * | such a status to a place that names a user                        | `unreadable`                |
 * | any other status                                                  | `refused`, with that status |
 *
 * A repository that is not public answers 404, as one that is not there does, and the limit on
 * requests without credentials answers 403 or 429: both are `refused`.
 */

import { isCommitId } from '../release.ts';

/** The one host that is asked. */
const API = 'https://api.github.com';

/** What a request says of its sender: the name of the project, the same on every machine. */
export const USER_AGENT = 'slack-agent-bridge';

/** The form of answer the API is asked for. */
const ACCEPT = 'application/vnd.github+json';

/** How many runs one page holds: the most the API gives at once. */
export const PAGE_SIZE = 100;

/** How many pages are read at most. A commit with more runs than these hold gets no answer. */
export const PAGES = 10;

/** How often in a row a redirect is followed. */
export const REDIRECTS = 3;

/** The most that is read of one answer. A page of a hundred runs is about a mebibyte. */
export const BODY_BYTES = 8 * 1024 * 1024;

const DEFAULT_TIMEOUT_MS = 20_000;
const LONGEST_TIMEOUT_MS = 600_000;

/** The statuses that send a GET request on to another place. */
const REDIRECT_STATUSES: readonly number[] = [301, 302, 303, 307, 308];

/** The name of an owner or of a repository: what a path of the API holds as it is. */
const NAME = /^[A-Za-z0-9._-]{1,100}$/;

/** The two forms of the address of a repository on github.com. The host is spelled in any case. */
const HTTPS_FORM = /^https:\/\/github\.com\/([^/]+)\/([^/]+?)\/?$/i;
const SSH_FORM = /^git@github\.com:([^/]+)\/([^/]+)$/i;

/** A repository on github.com. */
export type Repository = { owner: string; repository: string };

/** One run of a workflow, as far as it is judged. Both are as the API gave them. */
export type CommitRun = { status: unknown; conclusion: unknown };

/**
 * What the API said about the runs of a commit.
 * - `runs`: every run of the commit, in the order of the API. An empty list is an answer too:
 *   the commit has no run.
 * - `not_github`: the address names no repository on github.com in one of the two forms. Nothing
 *   was sent.
 * - `unreachable`: there was no answer. The request could not be sent or failed, or the time
 *   was over.
 * - `refused`: the API answered with `status`, which is neither 200 nor a redirect that was
 *   followed.
 * - `unreadable`: what came back is not the runs of the commit. See the table of the header.
 */
export type ChecksAnswer =
  | { ok: true; runs: CommitRun[] }
  | { ok: false; problem: 'not_github' | 'unreachable' | 'unreadable' }
  | { ok: false; problem: 'refused'; status: number };

export type ChecksOptions = {
  /** Sends a request. Nothing is asked through anything else. */
  fetch: typeof fetch;
  /** How long the whole question may take, 20 seconds by default. A whole number from 1 to 600000. */
  timeoutMs?: number;
};

/**
 * The repository on github.com that the address of a remote names, or undefined when it names
 * none in one of the two forms of the header: another host, another scheme, an address with a
 * user name or a port, more or less than an owner and a repository, or a name that is none.
 * Never throws.
 */
export function repositoryOf(remote: unknown): Repository | undefined {
  if (typeof remote !== 'string') return undefined;
  const match = HTTPS_FORM.exec(remote) ?? SSH_FORM.exec(remote);
  const owner = match?.[1] ?? '';
  const repository = (match?.[2] ?? '').replace(/\.git$/i, '');
  const named = (name: string): boolean => NAME.test(name) && name !== '.' && name !== '..';
  return named(owner) && named(repository) ? { owner, repository } : undefined;
}

/**
 * The time a question gets. A value outside the documented range is replaced by the default: no
 * question is left without a limit.
 */
function timeoutOf(value: number | undefined): number {
  const usable =
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= LONGEST_TIMEOUT_MS;
  return usable ? value : DEFAULT_TIMEOUT_MS;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** What the answer to one request comes to, by the table of the header. */
type Reply = { read: true; text: string } | { read: false; answer: ChecksAnswer };

const UNREACHABLE: Reply = { read: false, answer: { ok: false, problem: 'unreachable' } };
const UNREADABLE: Reply = { read: false, answer: { ok: false, problem: 'unreadable' } };

/** Where a redirect points, when that is a place on the host that is asked, named without a user. */
function sameHost(place: string | null, from: string): string | undefined {
  if (place === null) return undefined;
  try {
    const next = new URL(place, from);
    const plain = next.origin === API && next.username === '' && next.password === '';
    return plain ? next.href : undefined;
  } catch {
    return undefined;
  }
}

/** Lets go of an answer that is not read. What the connection says to that changes nothing. */
async function discard(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // An answer that is already gone needs no letting go.
  }
}

/** The text of an answer, or undefined when it is longer than `BODY_BYTES`: the rest is not read. */
async function textOf(response: Response): Promise<string | undefined> {
  const reader = response.body?.getReader();
  if (reader === undefined) return '';
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > BODY_BYTES) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    parts.push(value);
  }
  return Buffer.concat(parts).toString('utf8');
}

/**
 * One GET request to the API, and the redirects to the same host it leads to. A redirect is
 * never left to `fetch`: where it points is looked at before anything is sent there.
 */
async function get(first: string, options: ChecksOptions, signal: AbortSignal): Promise<Reply> {
  let url = first;
  for (let redirects = 0; ; redirects += 1) {
    let response: Response;
    try {
      response = await options.fetch(url, {
        method: 'GET',
        headers: { 'user-agent': USER_AGENT, accept: ACCEPT },
        redirect: 'manual',
        signal,
      });
    } catch {
      // What went wrong is not passed on: there was no answer.
      return UNREACHABLE;
    }
    let next: string | undefined;
    try {
      const { status } = response;
      if (typeof status !== 'number' || !Number.isInteger(status)) return UNREADABLE;
      if (status === 200) {
        try {
          const text = await textOf(response);
          return text === undefined ? UNREADABLE : { read: true, text };
        } catch {
          // The answer broke off, or the time was over while it was read: it did not arrive.
          return UNREACHABLE;
        }
      }
      await discard(response);
      if (!REDIRECT_STATUSES.includes(status)) {
        return { read: false, answer: { ok: false, problem: 'refused', status } };
      }
      next = redirects < REDIRECTS ? sameHost(response.headers.get('location'), url) : undefined;
    } catch {
      // What `fetch` resolved with is no answer as the API gives one.
      return UNREADABLE;
    }
    if (next === undefined) return UNREADABLE;
    url = next;
  }
}

/** One page of runs as the API gives it: how many runs it counts in all, and the runs of the page. */
function pageOf(text: string, sha: string): { total: number; runs: CommitRun[] } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const { total_count: total, workflow_runs: listed } = parsed;
  if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0) return undefined;
  if (!Array.isArray(listed)) return undefined;
  const runs: CommitRun[] = [];
  for (const entry of listed as unknown[]) {
    // A run of another commit says nothing about this one, and an answer that holds one is not
    // the answer to what was asked.
    if (!isRecord(entry) || entry.head_sha !== sha) return undefined;
    runs.push({ status: entry.status, conclusion: entry.conclusion });
  }
  return { total, runs };
}

/**
 * Ask the public API of GitHub for the runs of a commit, in the repository that the address of a
 * remote names. See the header for the rules of a request and for what an answer comes to.
 *
 * @param remote The address of the remote, as `git remote get-url` prints it without its line
 *   break.
 * @param sha The commit: a full commit id.
 * @returns Every run of the commit, or why there are none to judge.
 * @throws TypeError when `sha` is no full commit id, before anything is sent.
 */
export async function commitRuns(remote: string, sha: string, options: ChecksOptions): Promise<ChecksAnswer> {
  if (!isCommitId(sha)) throw new TypeError('the runs of a commit are asked for by its full commit id');
  const repository = repositoryOf(remote);
  if (repository === undefined) return { ok: false, problem: 'not_github' };
  const runsUrl = `${API}/repos/${repository.owner}/${repository.repository}/actions/runs`;
  // One limit for the whole question, however many requests it takes.
  const signal = AbortSignal.timeout(timeoutOf(options?.timeoutMs));
  const runs: CommitRun[] = [];
  for (let page = 1; page <= PAGES; page += 1) {
    const url = `${runsUrl}?head_sha=${sha}&per_page=${PAGE_SIZE}&page=${page}`;
    const reply = await get(url, options, signal);
    if (!reply.read) return reply.answer;
    const found = pageOf(reply.text, sha);
    if (found === undefined) return { ok: false, problem: 'unreadable' };
    runs.push(...found.runs);
    if (runs.length >= found.total) return { ok: true, runs };
    // The API counts more runs than it lists: the ones that are missing cannot be judged.
    if (found.runs.length === 0) return { ok: false, problem: 'unreadable' };
  }
  return { ok: false, problem: 'unreadable' };
}
