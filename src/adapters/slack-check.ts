/**
 * One-off questions to Slack that need no connection: whom a bot token belongs to and what the app
 * may do with it, whether an app-level token can open a connection, and how far this machine's
 * clock is from Slack's. For `doctor` and `init`; the daemon itself talks to Slack through
 * `slack.ts`.
 *
 * Rules that hold for everything here:
 * - A token travels only in the `Authorization: Bearer` header of a POST request to the Web API
 *   at `slackApiUrl`. It is never part of a URL, a returned value, a thrown error or a log line.
 * - The Web API is reached over `https:`. Plain `http:` is accepted for a loopback host only
 *   (`127.0.0.1`, `[::1]`, `localhost`), which is what the tests use. Any other URL makes the call
 *   reject with a `TypeError` before anything is sent: that is the only way these functions reject.
 * - Every other failure is an answer, not an exception: no usable reply is `unreachable`, a reply in
 *   which Slack says no is `refused`. The first says that Slack did not judge the token, so that
 *   asking again can help; the second that the token will not do as it is.
 * - A token that no request can carry is not sent. A header value holds the tab, the printable
 *   characters of ASCII and the bytes 0x80 to 0xFF, and nothing else: a token with any other
 *   character (a zero-width space left by a paste, a Korean letter, a NUL, a line break) is
 *   answered as `refused` without a code. Slack would refuse it, and no later try can succeed.
 * - Nothing is retried and nothing is cached. One call sends one request, or none for a token
 *   that cannot be sent.
 *
 * # What an answer of Slack comes to
 *
 * | status              | body                       | answer                          |
 * | ------------------- | -------------------------- | ------------------------------- |
 * | no answer           |                            | `unreachable`                   |
 * | 500 and up          | any                        | `unreachable`                   |
 * | 429                 | any                        | `unreachable`                   |
 * | 400 to 499, not 429 | an object with `ok: false` | `refused`, with its code if any |
 * | 400 to 499, not 429 | anything else              | `refused`                       |
 * | 300 to 399          | any                        | `unreachable`                   |
 * | below 300           | an object with `ok: false` | `refused`, with its code if any |
 * | below 300           | an object with `ok: true`  | the token is confirmed          |
 * | below 300           | anything else              | `unreachable`                   |
 *
 * There is no answer when the request could not be sent, failed, timed out, or what came back
 * cannot be read as an answer. The status 429 (too many requests) stands apart from the other
 * statuses from 400 to 499, whatever its body says: Slack has not looked at the token, and
 * nobody must be sent to look for a new one. A status from 300 to 399 points somewhere else and
 * says nothing about the token either; `fetch` itself is told to fail on one.
 */

/** Scopes the bot token must carry: `oauth_config.scopes.bot` of the app manifest. */
export type Manifest = unknown;

export type SlackCheckOptions = {
  /** Base URL of the Web API, `https://slack.com/api/` by default. */
  slackApiUrl?: string;
  /** How long one request may take, 10 seconds by default. A whole number from 1 to 600000. */
  timeoutMs?: number;
  /** Sends the request; the global `fetch` by default. Tests replace it. */
  fetch?: typeof fetch;
  /** The clock the skew is measured with; `Date.now` by default. */
  now?: () => number;
};

/**
 * Slack did not confirm the token. The table at the top of this file says which answer is which.
 * - `unreachable`: no usable answer, so Slack did not judge the token. The request failed or
 *   timed out, the status was 429, from 300 to 399, or 500 or above, or the body was no JSON
 *   object with a boolean `ok`.
 * - `refused`: Slack answered and said no. `code` is its error code when that is one word of
 *   small letters, digits and underscores (`invalid_auth`, `not_allowed_token_type`, …), and is
 *   left out otherwise. A status from 400 to 499 other than 429 without such a body is `refused`
 *   without a code, and so is a token that no request can carry, for which nothing was sent.
 */
export type SlackRefusal = { ok: false; problem: 'unreachable' | 'refused'; code?: string };

export type BotTokenAnswer =
  | {
      ok: true;
      teamId: string;
      botUserId: string;
      /** Present when `auth.test` names the app. */
      appId?: string;
      /** The scopes the token carries, as the `x-oauth-scopes` header lists them; empty when the header is missing. */
      scopes: string[];
      /**
       * This machine's clock minus Slack's, in milliseconds, read from the `Date` header of the
       * answer and the clock at the moment the answer arrived. Left out when the header is
       * missing or is no date. An HTTP date counts whole seconds and the request takes time, so a
       * skew of a few seconds means nothing.
       */
      clockSkewMs?: number;
    }
  | SlackRefusal;

export type AppTokenAnswer = { ok: true } | SlackRefusal;

const DEFAULT_API_URL = 'https://slack.com/api/';
const DEFAULT_TIMEOUT_MS = 10_000;
const LONGEST_TIMEOUT_MS = 600_000;

/** The hosts plain `http:` is accepted for, as a parsed URL spells them. */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', '[::1]', 'localhost']);

/** An error code of Slack: one short word. A longer one is no code Slack is known to answer with. */
const ERROR_CODE = /^[a-z0-9_]{1,80}$/;

/** The status of an answer to too many requests: Slack did not get as far as the token. */
const TOO_MANY_REQUESTS = 429;

/**
 * What a header value may hold (RFC 9110): the tab, the printable characters of ASCII and the
 * bytes 0x80 to 0xFF. `fetch` carries no other character either: it throws before a request
 * leaves, or drops the character where it ends the value.
 */
const HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/;

/**
 * A token shorter than this is not looked for in an answer: it would turn up inside ordinary
 * words. Every token Slack hands out is many times longer.
 */
const SHORTEST_TOKEN_SOUGHT = 8;

/** The date of an HTTP answer as servers write it: `Sun, 06 Nov 1994 08:49:37 GMT`. */
const HTTP_DATE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const MONTHS: readonly string[] = [
  ...['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun'],
  ...['Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
];

/**
 * What kind of Slack token a text looks like, by its prefix alone: `bot` for `xoxb-`, `app` for
 * `xapp-`, `other` for everything else (a value that is no text included). It says nothing about
 * whether the token is valid.
 */
export function tokenShape(token: unknown): 'bot' | 'app' | 'other' {
  if (typeof token !== 'string') return 'other';
  if (token.startsWith('xoxb-')) return 'bot';
  if (token.startsWith('xapp-')) return 'app';
  return 'other';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A field of an object that is the object's own; undefined for anything else. */
function own(value: unknown, key: string): unknown {
  return isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

/**
 * The bot scopes an app manifest asks for (`oauth_config.scopes.bot`), each once, in the
 * manifest's order. A manifest of another shape, or entries that are no non-empty text, give no
 * scope for that part: the result is always a list of non-empty strings.
 */
export function requiredBotScopes(manifest: Manifest): string[] {
  const scopes: string[] = [];
  try {
    const listed = own(own(own(manifest, 'oauth_config'), 'scopes'), 'bot');
    if (!Array.isArray(listed)) return scopes;
    for (const entry of listed) {
      if (typeof entry === 'string' && entry !== '' && !scopes.includes(entry)) scopes.push(entry);
    }
  } catch {
    // A part that cannot even be read gives no scope.
  }
  return scopes;
}

/**
 * The address of one method of the Web API.
 * @throws TypeError unless the base URL is `https:`, or `http:` on a loopback host. A base URL that
 *   carries a user name, a password, a query or a fragment is refused as well: it is no base, and a
 *   request holds nothing secret outside its `Authorization` header. The message never repeats
 *   the URL.
 */
function methodUrl(base: string | undefined, method: string): string {
  let url: URL;
  try {
    url = new URL(base ?? DEFAULT_API_URL);
  } catch {
    throw new TypeError('slackApiUrl is not a URL');
  }
  const encrypted = url.protocol === 'https:';
  const local = url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
  if (!encrypted && !local) {
    throw new TypeError('slackApiUrl must use https; plain http is accepted for a loopback host only');
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new TypeError('slackApiUrl must be a base URL without credentials, query or fragment');
  }
  return `${url.href.endsWith('/') ? url.href : `${url.href}/`}${method}`;
}

/**
 * The time one request gets. A value outside the documented range is replaced by the default: a
 * call rejects for its URL alone, and no request is left without a limit.
 */
function timeoutOf(value: number | undefined): number {
  const usable =
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= LONGEST_TIMEOUT_MS;
  return usable ? value : DEFAULT_TIMEOUT_MS;
}

/** One answer of the Web API, as far as these checks read it. */
type Reply = {
  status: number;
  /** The parsed body; undefined when the body is no JSON. */
  body: unknown;
  /** The `x-oauth-scopes` header, when the answer has one. */
  scopes: string | undefined;
  /** The `Date` header, when the answer has one. */
  date: string | undefined;
  /** The clock when the answer arrived; undefined when the clock gave no time. */
  arrivedAt: number | undefined;
};

function timeOf(now: () => number): number | undefined {
  try {
    const time = now();
    return typeof time === 'number' && Number.isFinite(time) ? time : undefined;
  } catch {
    return undefined;
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Send one request and read its answer whole. Undefined when there was none: the request could
 * not be sent, failed, was redirected or timed out, or what came back cannot be read as an answer.
 */
async function post(url: string, token: string, options: SlackCheckOptions): Promise<Reply | undefined> {
  const send = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  try {
    const response = await send(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: '',
      // A redirect is never followed: one call sends one request, and the token goes nowhere else.
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutOf(options.timeoutMs)),
    });
    // Before the body is read: the `Date` header was written for this moment.
    const arrivedAt = timeOf(now);
    const { status } = response;
    if (typeof status !== 'number' || !Number.isInteger(status)) return undefined;
    const scopes = response.headers.get('x-oauth-scopes') ?? undefined;
    const date = response.headers.get('date') ?? undefined;
    return { status, body: parseJson(await response.text()), scopes, date, arrivedAt };
  } catch {
    // What went wrong is not passed on: the text of such an error can quote the request.
    return undefined;
  }
}

/** True when a text of an answer holds the token that was sent, so that it is not passed on. */
function holdsToken(text: string, token: string): boolean {
  return typeof token === 'string' && token.length >= SHORTEST_TOKEN_SOUGHT && text.includes(token);
}

const unreachable = (): SlackRefusal => ({ ok: false, problem: 'unreachable' });

/** Whether a request can carry a token in its `Authorization` header. What is no text cannot be carried. */
function canBeSent(token: string): boolean {
  return typeof token === 'string' && HEADER_VALUE.test(token);
}

/** What an answer comes to: a refusal, or the answer and the body in which Slack said yes. */
type Verdict =
  | { said: 'no'; refusal: SlackRefusal }
  | { said: 'yes'; reply: Reply; body: Record<string, unknown> };

/** What an answer says, by the table at the top of this file. */
function verdictOf(reply: Reply | undefined, token: string): Verdict {
  if (reply === undefined || reply.status >= 500) return { said: 'no', refusal: unreachable() };
  // Judged before the body is looked at: what such an answer says is not Slack's word about the token.
  if (reply.status === TOO_MANY_REQUESTS || (reply.status >= 300 && reply.status < 400)) {
    return { said: 'no', refusal: unreachable() };
  }
  const body = isRecord(reply.body) && typeof reply.body.ok === 'boolean' ? reply.body : undefined;
  if (reply.status >= 400 || body?.ok === false) {
    const code = body?.ok === false ? body.error : undefined;
    const known = typeof code === 'string' && ERROR_CODE.test(code) && !holdsToken(code, token);
    return { said: 'no', refusal: { ok: false, problem: 'refused', ...(known ? { code } : {}) } };
  }
  if (body === undefined) return { said: 'no', refusal: unreachable() };
  return { said: 'yes', reply, body };
}

/**
 * Ask one method of the Web API about a token, and say what the answer comes to. A token that no
 * request can carry is refused here, and nothing is sent.
 * @throws TypeError for a base URL that must not be used, before anything is sent.
 */
async function ask(method: string, token: string, options: SlackCheckOptions): Promise<Verdict> {
  const url = methodUrl(options.slackApiUrl, method);
  if (!canBeSent(token)) return { said: 'no', refusal: { ok: false, problem: 'refused' } };
  return verdictOf(await post(url, token, options), token);
}

/** The scopes an `x-oauth-scopes` header lists, each once, in its order. */
function scopesOf(header: string | undefined, token: string): string[] {
  const scopes: string[] = [];
  for (const scope of (header ?? '').split(/[\s,]+/)) {
    if (scope !== '' && !scopes.includes(scope) && !holdsToken(scope, token)) scopes.push(scope);
  }
  return scopes;
}

/** The time an HTTP `Date` header names, in epoch milliseconds; undefined when it names none. */
function httpDate(header: string | undefined): number | undefined {
  const match = HTTP_DATE.exec((header ?? '').trim());
  if (match === null) return undefined;
  const month = MONTHS.indexOf(match[2] ?? '');
  const [day = 0, year = 0, hour = 0, minute = 0, second = 0] = [1, 3, 4, 5, 6].map((at) =>
    Number(match[at]),
  );
  const time = Date.UTC(year, month, day, hour, minute, second);
  const date = new Date(time);
  // A date the calendar does not have (31 Feb, 25 o'clock, the year 0099) comes back as another one.
  const exists =
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month &&
    date.getUTCDate() === day &&
    date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute &&
    date.getUTCSeconds() === second;
  return exists ? time : undefined;
}

/** A value of an answer when it is non-empty text that does not repeat the token. */
function named(value: unknown, token: string): string | undefined {
  return typeof value === 'string' && value !== '' && !holdsToken(value, token) ? value : undefined;
}

/**
 * Ask Slack whom a bot token belongs to (`auth.test`).
 *
 * `ok` only when Slack answers `ok: true` and names a team id and a user id as non-empty text.
 * An answer that says `ok: true` and lacks either is `unreachable` (it is not Slack as we know
 * it). A token that is not shaped like a bot token is still sent when a request can carry it:
 * Slack is the judge.
 */
export async function askBotToken(
  botToken: string,
  options: SlackCheckOptions = {},
): Promise<BotTokenAnswer> {
  const verdict = await ask('auth.test', botToken, options);
  if (verdict.said === 'no') return verdict.refusal;
  const { reply, body } = verdict;
  // An answer that repeats the token where an id belongs is not Slack as we know it either.
  const teamId = named(body.team_id, botToken);
  const botUserId = named(body.user_id, botToken);
  if (teamId === undefined || botUserId === undefined) return unreachable();
  const answer: BotTokenAnswer = { ok: true, teamId, botUserId, scopes: scopesOf(reply.scopes, botToken) };
  const appId = named(body.app_id, botToken);
  if (appId !== undefined) answer.appId = appId;
  const slackTime = httpDate(reply.date);
  if (slackTime !== undefined && reply.arrivedAt !== undefined) {
    answer.clockSkewMs = reply.arrivedAt - slackTime;
  }
  return answer;
}

/**
 * Ask Slack whether an app-level token can open a Socket Mode connection
 * (`apps.connections.open`). The address Slack hands out is discarded and never connected to.
 */
export async function askAppToken(
  appToken: string,
  options: SlackCheckOptions = {},
): Promise<AppTokenAnswer> {
  const verdict = await ask('apps.connections.open', appToken, options);
  return verdict.said === 'no' ? verdict.refusal : { ok: true };
}
