/**
 * One-off questions to Discord that need no connection: who a bot token belongs to, which
 * application that bot is and how it is set up, what a channel is, how many session starts are
 * left, which servers the bot is in, and how far this machine's clock is from Discord's. For
 * `doctor` and `init`; the daemon itself talks to Discord through `discord.ts`.
 *
 * Nothing here has met Discord. A fact of Discord carries where it comes from: "documented:
 * <page>" names the page of Discord's developer documentation it was read on, and "recalled, to
 * be measured" marks what no page says.
 *
 * Rules that hold for everything here:
 * - Each question is one call of the REST client of the Discord adapter (`discord-rest.ts`), which
 *   is one GET request of the HTTP API, and never the gateway: a question opens no socket and
 *   spends no session start. The client is made for the one question.
 * - The token travels as that client sends it: in the `Authorization: Bot` header of the request,
 *   and nowhere else. It is never part of an address, a returned value, a thrown error or a log
 *   line. A text of an answer that holds the token is not handed on, and neither is a number that
 *   spells it: see "The token in an answer".
 * - Discord is asked at its own REST base, over `https:`. Another base is handed in by a test:
 *   plain `http:` is accepted for a loopback host only (`resolveRestBase`). Any other base makes
 *   the call reject before anything is sent, with the error of the REST client, whose message
 *   does not repeat the address: that is the only way these functions reject.
 * - Every other failure is an answer, not an exception: see "What an answer comes to".
 * - A token that no request can carry is not sent: the REST client sends a token of visible ASCII
 *   characters and no other (`isSendableToken`), and the question is answered as `no_token`.
 * - Nothing is retried and nothing is cached. One call sends one request, or none for a token
 *   that cannot be sent and for a channel that is asked for under what is no id.
 * - Nothing is written anywhere: the client is handed a logger that says nothing.
 *
 * # What an answer comes to
 *
 * `refusalOf` reads what the REST client says of a call that did not succeed. The first row that
 * fits decides:
 *
 * | what the REST client says                                                   | answer          |
 * | --------------------------------------------------------------------------- | --------------- |
 * | no answer: no connection, the time was over, the client held back            | `unreachable`   |
 * | something answered that is no answer of the API (`unreadable`)               | `unreachable`   |
 * | 429                                                                           | `unreachable`   |
 * | a refusal that means `unavailable` or `rate_limited` (`chatErrorCodeOf`)      | `unreachable`   |
 * | there is no token that can be sent                                            | `no_token`      |
 * | a refusal with 401, or with one of the two codes that speak of the token      | `token_refused` |
 * | any other refusal, and a question that cannot be asked                        | `refused`       |
 *
 * `unreachable` says that Discord did not judge the question, so that asking again can help:
 * it is exactly what the start of the daemon asks again (`discord.ts`, "Starting"), which reads
 * the same judgement of the REST client. `token_refused` and `no_token` say that the token will
 * not do as it is. `refused` says that Discord answered and did not say what was asked.
 *
 * A successful answer is read by the function of its question (`readBot`, `readApplication`,
 * `readChannel`, `readSessionStarts`, `readGuilds`). An answer in which Discord says yes and
 * names no id of Discord (`isDiscordId`) where the question asks for one (the user of the bot,
 * the application, the channel that was asked for) is `refused` without a number: it is not
 * Discord as we know it, and the daemon refuses to start over the same answer. A server that is
 * listed under no id of Discord is left out of the list.
 *
 * Every refusal carries the HTTP status and the JSON error code of the answer where it had them,
 * as numbers, and nothing Discord wrote.
 *
 * # The clock
 *
 * Every answer in which Discord says yes carries how far this machine's clock is from Discord's
 * (`clockSkewMs`), where the answer told: the time of its `Date` header against the clock at the
 * moment the head of the answer arrived. The REST client hands on no header of an answer. So the
 * questions listen, from the first of them on and for the life of the process, to what the
 * `fetch` of Node reports of its requests (`listen`), as the REST client does for a 421, and hear
 * the `Date` header of the answer to the one request of each question. That keeps nothing alive.
 *
 * recalled, to be measured: that an answer of Discord's API carries a `Date` header. RFC 9110,
 * 6.6.1 asks one of a server that has a clock.
 *
 * # The token in an answer
 *
 * The REST client keeps the token out of every text of a failure. Of a successful answer these
 * functions hand on ids, names and numbers, and none of them may repeat the token either: an id
 * that holds it is no id, a name that holds it is handed on empty, and an answer whose numbers
 * spell it is `refused` without a number. A token of fewer than `SHORTEST_TOKEN_SOUGHT`
 * characters is not looked for: it would turn up inside ordinary names and numbers.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { subscribe } from 'node:diagnostics_channel';

import type { Logger } from '../ports.ts';
import { isDiscordId } from './discord-place.ts';
import type {
  DiscordApplication,
  DiscordChannel,
  DiscordGuild,
  DiscordRest,
  DiscordRestOptions,
  DiscordUser,
  GatewayBot,
  RestFailure,
  RestResult,
} from './discord-rest.ts';
import { chatErrorCodeOf, createDiscordRest, isRequestTimeout } from './discord-rest.ts';

// ----------------------------------------------------------------------------- what is asked and answered

/** The calls of the REST client the questions make. */
export type CheckRest = Pick<
  DiscordRest,
  'currentUser' | 'currentApplication' | 'channel' | 'gatewayBot' | 'guilds'
>;

export type DiscordCheckOptions = {
  /**
   * The REST base, `https://discord.com/api/v10` by default. Plain `http` is accepted for a
   * loopback host only, so the token cannot leave the machine unencrypted.
   */
  restBaseUrl?: string;
  /** How long one request may take, 10 seconds by default. A whole number from 1 to 600000. */
  timeoutMs?: number;
  /** The clock the skew and the time of a reset are measured with; `Date.now` by default. */
  now?: () => number;
  /** Makes the REST client of a question; `createDiscordRest` by default. Tests replace it. */
  createRest?: (options: DiscordRestOptions) => CheckRest;
};

/**
 * Discord did not say yes. The table at the top of this file says which answer is which.
 * - `unreachable`: no usable answer, so Discord did not judge the question, and asking again can
 *   help.
 * - `no_token`: the token is one no request can carry, and nothing was sent.
 * - `token_refused`: Discord refused the token.
 * - `refused`: Discord answered and did not say what was asked.
 *
 * `status` is the HTTP status of the answer and `code` its JSON error code, where there was an
 * answer that had them: a status from 100 to 999, and a code above zero.
 */
export type DiscordRefusal = {
  ok: false;
  problem: 'unreachable' | 'no_token' | 'token_refused' | 'refused';
  status?: number;
  code?: number;
};

/**
 * This machine's clock minus Discord's, in milliseconds, read from the `Date` header of the
 * answer and the clock at the moment the head of the answer arrived. Left out when the header is
 * missing or is no date, and when the clock gave no time. An HTTP date counts whole seconds and
 * a request takes time, so a skew of a few seconds means nothing.
 */
type Told = { clockSkewMs?: number };

/** Who the bot is: the id of its own user. */
export type BotAnswer = ({ ok: true; botUserId: string } & Told) | DiscordRefusal;

export type ApplicationAnswer =
  | ({
      ok: true;
      /** The application the bot belongs to. */
      applicationId: string;
      /**
       * Whether the flags of the application show the switch for the content of messages
       * (Message Content Intent). An application that shows no flags shows no switch.
       */
      messageContent: boolean;
      /**
       * Whether the application has an Interactions Endpoint URL: with one, Discord sends the
       * clicks on its buttons there, and none over the gateway.
       */
      interactionsEndpoint: boolean;
      /** Whether anybody may add the bot to a server (Public Bot). Left out where the answer does not say. */
      publicBot?: boolean;
      /**
       * Whether the bot joins a server only through the full OAuth2 code grant (Requires OAuth2
       * Code Grant): the address of the bot authorization alone adds no such bot. Left out where
       * the answer does not say.
       */
      requiresCodeGrant?: boolean;
      /** Whether the application belongs to a team. */
      ownedByTeam: boolean;
      /**
       * The user who owns the application, or who owns the team it belongs to. Left out where
       * the answer names none.
       */
      ownerUserId?: string;
    } & Told)
  | DiscordRefusal;

export type ChannelAnswer =
  | ({
      ok: true;
      /** The channel that was asked for. */
      channelId: string;
      /** Whether it is a text channel of a server. A thread, a forum, a voice channel and a direct message are none. */
      text: boolean;
      /** The server the channel belongs to. Left out where the answer names none. */
      guildId?: string;
    } & Told)
  | DiscordRefusal
  /**
   * `not_visible`: Discord says that the bot has no access to the channel. `not_found`: Discord
   * says that there is no such channel.
   */
  | { ok: false; problem: 'not_visible' | 'not_found'; status?: number; code?: number };

export type SessionStartsAnswer =
  | ({
      ok: true;
      /** How many session starts are left before the limit resets. */
      remaining: number;
      /** How many the limit allows. */
      total: number;
      /** After how many milliseconds the limit resets, as Discord said it. */
      resetAfterMs: number;
      /**
       * When the limit resets, in epoch milliseconds of this machine's clock: the moment the
       * answer arrived and `resetAfterMs`. Left out when the clock gave no time.
       */
      resetsAt?: number;
    } & Told)
  | DiscordRefusal;

export type GuildsAnswer =
  | ({
      ok: true;
      /**
       * The servers the bot is in, each once, in the order of the answer. A name is on one line,
       * without a character a terminal acts on, of at most `NAME_LIMIT` characters, and empty
       * where the answer names none.
       */
      guilds: { id: string; name: string }[];
    } & Told)
  | DiscordRefusal;

/** What was heard of the answer to a question, beside what the REST client made of it. */
export type Heard = {
  /** The `Date` header of the answer, when it had one. */
  date?: string;
  /**
   * What the clock said when the head of the answer arrived. It counts only when it is a time a
   * date can say.
   */
  arrivedAt?: number;
};

// ----------------------------------------------------------------------------- numbers

const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * A token shorter than this is not looked for in an answer: it would turn up inside ordinary
 * names and numbers. recalled, to be measured: a token of Discord is many times longer.
 */
export const SHORTEST_TOKEN_SOUGHT = 8;

/** The longest name that is handed on. documented: resources/guild (Guild Structure): a name of 2 to 100 characters. */
export const NAME_LIMIT = 100;

/** documented: topics/opcodes-and-status-codes (HTTP Response Codes): "The `Authorization` header was missing or invalid". */
const UNAUTHORIZED_STATUS = 401;

/** The status of an answer to too many requests, which the REST client reports as a failure of its own kind. */
const TOO_MANY_REQUESTS = 429;

/**
 * The two codes that speak of the token. documented: topics/opcodes-and-status-codes (JSON Error
 * Codes): 40001, "Unauthorized. Provide a valid token and try again", and 50014, "Invalid
 * authentication token provided".
 */
const TOKEN_CODES: ReadonlySet<number> = new Set([40_001, 50_014]);

/**
 * documented: topics/opcodes-and-status-codes (JSON Error Codes): "Unknown channel".
 * recalled, to be measured: that a channel that is not there is answered with it, and a channel
 * the bot may not view with 403 and 50001, "Missing access".
 */
const UNKNOWN_CHANNEL = 10_003;

/** documented: resources/channel (Channel Types): GUILD_TEXT, "a text channel within a server". */
const GUILD_TEXT = 0;

/**
 * documented: resources/application (Application Flags): GATEWAY_MESSAGE_CONTENT is the "Intent
 * required for bots in 100 or more servers to receive message content", and
 * GATEWAY_MESSAGE_CONTENT_LIMITED the one "for bots in under 100 servers", "found on the Bot
 * page in your app's settings".
 */
const GATEWAY_MESSAGE_CONTENT = 1 << 18;
const GATEWAY_MESSAGE_CONTENT_LIMITED = 1 << 19;

/**
 * What `flags_new` of an application looks like: a whole number written out, of no more digits
 * than a set of 128 flags needs. What is longer is not read as flags.
 */
const WHOLE_SET_OF_FLAGS = /^[0-9]{1,39}$/;

/** documented: resources/user (User Flags): TEAM_PSEUDO_USER, "User is a team". */
const USER_IS_A_TEAM = 1 << 10;

/** The date of an HTTP answer as servers write it: `Sun, 06 Nov 1994 08:49:37 GMT`. */
const HTTP_DATE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const MONTHS: readonly string[] = [
  ...['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun'],
  ...['Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
];

/** The latest and the earliest time a date can say, in milliseconds from the epoch. */
const FARTHEST_TIME_MS = 8.64e15;

/** Says nothing: a question writes nowhere. */
const SILENT: Logger = { info: () => {}, warn: () => {}, error: () => {} };

// ----------------------------------------------------------------------------- small rules

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True when a text holds the token that was sent, so that it is not handed on. */
function holdsToken(text: string, token: unknown): boolean {
  return typeof token === 'string' && token.length >= SHORTEST_TOKEN_SOUGHT && text.includes(token);
}

/** A value of an answer when it is an id of Discord that does not repeat the token. */
function idOf(value: unknown, token: string): string | undefined {
  return isDiscordId(value) && !holdsToken(value, token) ? value : undefined;
}

/**
 * A name of an answer as it is handed on: on one line, without a control or a format character,
 * cut to `NAME_LIMIT` characters between two characters. Empty for what is no text, and for a
 * name that holds the token.
 */
function nameOf(value: unknown, token: string): string {
  if (typeof value !== 'string' || holdsToken(value, token)) return '';
  const line = value
    .toWellFormed()
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (line.length <= NAME_LIMIT) return line;
  const kept = line.slice(0, NAME_LIMIT - 1);
  // Never half of a pair: the cut falls between two characters.
  return `${/[\ud800-\udbff]$/.test(kept) ? kept.slice(0, -1) : kept}…`;
}

/** Whether a number is a time a date can say. */
function isTime(ms: unknown): ms is number {
  return typeof ms === 'number' && Number.isFinite(ms) && Math.abs(ms) <= FARTHEST_TIME_MS;
}

/**
 * What a clock says now; undefined when it cannot be asked. Whether what it says is a time, the
 * function judges that reads it (`isTime`).
 */
function timeOf(now: () => number): number | undefined {
  try {
    return now();
  } catch {
    return undefined;
  }
}

/**
 * The time one request gets. A value outside the documented range is replaced by the default: a
 * call rejects for its REST base alone, and no request is left without a limit.
 */
function timeoutOf(value: number | undefined): number {
  return isRequestTimeout(value) ? value : DEFAULT_TIMEOUT_MS;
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

/**
 * This machine's clock minus Discord's, in milliseconds: the clock when the head of an answer
 * arrived, minus the time its `Date` header names. Undefined where either is unknown.
 */
export function clockSkewOf(heard: Heard): number | undefined {
  const discordTime = httpDate(heard.date);
  if (discordTime === undefined || !isTime(heard.arrivedAt)) return undefined;
  return heard.arrivedAt - discordTime;
}

/** An answer in which Discord said yes, with the skew of the clock where the answer told it. */
function told<A extends { ok: true }>(answer: A, heard: Heard): A & Told {
  const clockSkewMs = clockSkewOf(heard);
  return clockSkewMs === undefined ? answer : { ...answer, clockSkewMs };
}

/** What stands for an answer in which Discord said yes and did not name what was asked. */
const NOT_SAID: DiscordRefusal = { ok: false, problem: 'refused' };

/** A refusal as it is handed on: itself, or without its numbers where they spell the token. */
function refusalWithoutToken<Problem extends string>(
  refusal: { ok: false; problem: Problem; status?: number; code?: number },
  token: string,
): { ok: false; problem: Problem; status?: number; code?: number } {
  return holdsToken(JSON.stringify(refusal), token) ? { ok: false, problem: refusal.problem } : refusal;
}

/**
 * An answer in which Discord said yes as it is handed on: itself, or a refusal without a number
 * where what it holds spells the token.
 */
function yesWithoutToken<Yes extends { ok: true }>(answer: Yes, token: string): Yes | DiscordRefusal {
  return holdsToken(JSON.stringify(answer), token) ? { ...NOT_SAID } : answer;
}

// ----------------------------------------------------------------------------- what a failure comes to

/** The status and the code of an answer that failed, where it had them. */
function numbersOf(failure: RestFailure): { status?: number; code?: number } {
  const numbers: { status?: number; code?: number } = {};
  const status =
    failure.kind === 'rate_limited'
      ? TOO_MANY_REQUESTS
      : failure.kind === 'refused' || failure.kind === 'unreadable'
        ? failure.status
        : undefined;
  if (status !== undefined && Number.isInteger(status) && status >= 100 && status <= 999) {
    numbers.status = status;
  }
  const code = failure.kind === 'refused' || failure.kind === 'rate_limited' ? failure.code : undefined;
  // A code of 0 names nothing ("General error").
  if (code !== undefined && Number.isSafeInteger(code) && code > 0) numbers.code = code;
  return numbers;
}

/**
 * Whether a failed request says that Discord refused the token itself: its answer is a 401, or
 * carries one of the two codes that speak of the token. The start of the daemon judges a refused
 * token by the same rule (`discord.ts`).
 */
function tokenWasRefused(failure: RestFailure): boolean {
  if (failure.kind !== 'refused') return false;
  return (
    failure.status === UNAUTHORIZED_STATUS || (failure.code !== undefined && TOKEN_CODES.has(failure.code))
  );
}

/** What a call of the REST client that did not succeed comes to, by the table at the top of this file. */
export function refusalOf(failure: RestFailure): DiscordRefusal {
  const means = chatErrorCodeOf(failure);
  // Judged first: such an answer is not Discord's word about the token or about the question.
  if (means === 'unavailable' || means === 'rate_limited') {
    return { ok: false, problem: 'unreachable', ...numbersOf(failure) };
  }
  if (failure.kind === 'no_token') return { ok: false, problem: 'no_token' };
  const problem = tokenWasRefused(failure) ? 'token_refused' : 'refused';
  return { ok: false, problem, ...numbersOf(failure) };
}

// ----------------------------------------------------------------------------- what a yes comes to

/** What the answer to GET /users/@me comes to. documented: resources/user (Get Current User, User Object). */
export function readBot(result: RestResult<DiscordUser>, heard: Heard, token: string): BotAnswer {
  if (!result.ok) return refusalWithoutToken(refusalOf(result.failure), token);
  const botUserId = idOf(result.value.id, token);
  if (botUserId === undefined) return { ...NOT_SAID };
  return yesWithoutToken(told({ ok: true, botUserId }, heard), token);
}

/**
 * Whether the flags of an application show the switch for the content of messages, read as the
 * start of the daemon reads them (`discord.ts`, `showsMessageContent`).
 *
 * documented: resources/application (Application Structure): `flags` is the "legacy public
 * flags", a number that "will not grow beyond 31 bits", and `flags_new` "a string-serialized
 * integer containing the full set of flag bits"; both may be missing. Either of them shows the
 * switch, in either of its two forms. Each is read in the form the page gives it, `flags` as a
 * whole number of at least zero and `flags_new` as a text of digits: what stands in the place
 * of one in any other form shows no flag, and neither does a place that is empty or holds
 * `null`.
 * recalled, to be measured: that the application of a bot whose switch is on shows one of them.
 */
function showsMessageContent(application: DiscordApplication): boolean {
  const { flags, flags_new: whole } = application;
  const legacy = typeof flags === 'number' && Number.isSafeInteger(flags) && flags >= 0 ? BigInt(flags) : 0n;
  const full = typeof whole === 'string' && WHOLE_SET_OF_FLAGS.test(whole) ? BigInt(whole) : 0n;
  const either = BigInt(GATEWAY_MESSAGE_CONTENT | GATEWAY_MESSAGE_CONTENT_LIMITED);
  return ((legacy | full) & either) !== 0n;
}

/**
 * Who owns an application.
 *
 * documented: resources/application (Application Structure): `owner?`, "Partial user object for
 * the owner of the app", and `team`, "If the app belongs to a team, this will be a list of the
 * members of that team"; topics/teams (Team Object): `owner_user_id`, "User ID of the current
 * team owner"; resources/user (User Flags): `1 << 10`, "User is a team".
 * recalled, to be measured: the `owner` of an application of a team is that team written as a
 * user, with that flag, and no person. So where a team is named, or the owner is such a user,
 * the owner is the user who owns the team, when the team names one.
 */
function ownerOf(
  application: DiscordApplication,
  token: string,
): { ownedByTeam: boolean; ownerUserId?: string } {
  const { owner, team } = application;
  const user = isRecord(owner) ? owner : undefined;
  const isTeam = typeof user?.flags === 'number' && (user.flags & USER_IS_A_TEAM) !== 0;
  if (!isRecord(team) && !isTeam) {
    const ownerUserId = idOf(user?.id, token);
    return ownerUserId === undefined ? { ownedByTeam: false } : { ownedByTeam: false, ownerUserId };
  }
  const ownerUserId = isRecord(team) ? idOf(team.owner_user_id, token) : undefined;
  return ownerUserId === undefined ? { ownedByTeam: true } : { ownedByTeam: true, ownerUserId };
}

/**
 * What the answer to GET /applications/@me comes to.
 *
 * documented: resources/application (Get Current Application, Application Structure):
 * `bot_public`, "When `false`, only the app owner can add the app to guilds",
 * `bot_require_code_grant`, "When `true`, the app's bot will only join upon completion of the
 * full OAuth2 code grant flow", and `interactions_endpoint_url?`, a text or `null`;
 * interactions/receiving-and-responding (Receiving an Interaction): an application receives its
 * interactions over the gateway or at that address, and "These two methods are mutually
 * exclusive". So an application that names an address there is sent no click over the gateway.
 * A text that is not empty is such an address; anything else in its place is none. Each of the
 * two switches of the bot is handed on where the answer says it as a plain yes or no, and left
 * out otherwise.
 */
export function readApplication(
  result: RestResult<DiscordApplication>,
  heard: Heard,
  token: string,
): ApplicationAnswer {
  if (!result.ok) return refusalWithoutToken(refusalOf(result.failure), token);
  const application = result.value;
  const applicationId = idOf(application.id, token);
  if (applicationId === undefined) return { ...NOT_SAID };
  const endpoint = application.interactions_endpoint_url;
  const anybody = application.bot_public;
  const codeGrant = application.bot_require_code_grant;
  return yesWithoutToken(
    told(
      {
        ok: true,
        applicationId,
        messageContent: showsMessageContent(application),
        interactionsEndpoint: typeof endpoint === 'string' && endpoint !== '',
        ...(typeof anybody === 'boolean' ? { publicBot: anybody } : {}),
        ...(typeof codeGrant === 'boolean' ? { requiresCodeGrant: codeGrant } : {}),
        ...ownerOf(application, token),
      },
      heard,
    ),
    token,
  );
}

/**
 * What the answer to GET /channels/{id} comes to, for the channel that was asked for.
 *
 * documented: resources/channel (Get Channel, Channel Structure): `type`, and `guild_id?`, "the
 * id of the guild (may be missing for some channel objects received over gateway guild
 * dispatches)"; topics/opcodes-and-status-codes (HTTP Response Codes): 403, "The `Authorization`
 * token you passed did not have permission to the resource".
 *
 * A refusal that means `unauthorized` to the bridge, and is no refusal of the token, says that
 * the bot has no access to the channel (`not_visible`); the code for an unknown channel says
 * that it is not there (`not_found`). A 404 that names nothing is neither: a wrong address below
 * the REST base is answered so as well.
 */
export function readChannel(
  result: RestResult<DiscordChannel>,
  channelId: string,
  heard: Heard,
  token: string,
): ChannelAnswer {
  if (!result.ok) {
    const { failure } = result;
    const refusal = refusalOf(failure);
    if (refusal.problem !== 'refused') return refusalWithoutToken(refusal, token);
    if (chatErrorCodeOf(failure) === 'unauthorized') {
      return refusalWithoutToken({ ...refusal, problem: 'not_visible' }, token);
    }
    if (refusal.code === UNKNOWN_CHANNEL) {
      return refusalWithoutToken({ ...refusal, problem: 'not_found' }, token);
    }
    return refusalWithoutToken(refusal, token);
  }
  const channel = result.value;
  // An answer about another channel is no answer to the question.
  if (idOf(channel.id, token) === undefined || channel.id !== channelId) return { ...NOT_SAID };
  const guildId = idOf(channel.guild_id, token);
  return yesWithoutToken(
    told(
      {
        ok: true,
        channelId: channel.id,
        text: channel.type === GUILD_TEXT,
        ...(guildId === undefined ? {} : { guildId }),
      },
      heard,
    ),
    token,
  );
}

/**
 * What the answer to GET /gateway/bot comes to. The address of the gateway is not handed on:
 * nothing here connects to it.
 *
 * documented: events/gateway (Get Gateway Bot, Session Start Limit Object): `total`, "Total
 * number of session starts the current user is allowed", `remaining`, and `reset_after`, "Number
 * of milliseconds after which the limit resets".
 */
export function readSessionStarts(
  result: RestResult<GatewayBot>,
  heard: Heard,
  token: string,
): SessionStartsAnswer {
  if (!result.ok) return refusalWithoutToken(refusalOf(result.failure), token);
  const { total, remaining, reset_after: resetAfterMs } = result.value.session_start_limit;
  const resetsAt = heard.arrivedAt === undefined ? undefined : heard.arrivedAt + resetAfterMs;
  return yesWithoutToken(
    told({ ok: true, remaining, total, resetAfterMs, ...(isTime(resetsAt) ? { resetsAt } : {}) }, heard),
    token,
  );
}

/**
 * What the answer to GET /users/@me/guilds comes to. What is listed under no id of Discord is
 * left out.
 *
 * documented: resources/user (Get Current User Guilds): "Returns a list of partial guild objects
 * the current user is a member of", 200 of them at the most without a further request.
 */
export function readGuilds(result: RestResult<DiscordGuild[]>, heard: Heard, token: string): GuildsAnswer {
  if (!result.ok) return refusalWithoutToken(refusalOf(result.failure), token);
  const guilds: { id: string; name: string }[] = [];
  for (const guild of result.value) {
    const id = idOf(guild.id, token);
    if (id === undefined || guilds.some((listed) => listed.id === id)) continue;
    guilds.push({ id, name: nameOf(guild.name, token) });
  }
  return yesWithoutToken(told({ ok: true, guilds }, heard), token);
}

// ----------------------------------------------------------------------------- hearing the answer

/** A question that is under way: the clock it reads, and what was heard of its answer so far. */
type Question = { now: () => number; heard: Heard };

/** The question whose request the code that runs at this moment belongs to. */
const questions = new AsyncLocalStorage<Question>();
/** The same for each request of `fetch`, by the object Node makes for the request. */
const questionOf = new WeakMap<object, Question>();
let listening = false;

/** The object Node made for the request a message of one of its channels is about. */
function requestIn(message: unknown): object | undefined {
  const request = (message as { request?: unknown } | null | undefined)?.request;
  return typeof request === 'object' && request !== null ? request : undefined;
}

/** A name or a value of a header as Node reports it: bytes, or text. */
function headerText(part: unknown): string {
  if (typeof part === 'string') return part;
  return part instanceof Uint8Array ? Buffer.from(part).toString('latin1') : '';
}

/** The `Date` header in the head of an answer as Node reports it; undefined when it has none. */
function dateIn(message: unknown): string | undefined {
  const headers = (message as { response?: { headers?: unknown } } | null | undefined)?.response?.headers;
  if (!Array.isArray(headers)) return undefined;
  for (let at = 0; at + 1 < headers.length; at += 2) {
    if (headerText(headers[at]).toLowerCase() === 'date') return headerText(headers[at + 1]);
  }
  return undefined;
}

/**
 * Listen, once for the life of the process, to what `fetch` reports of its requests, and hear
 * of the answer to the request of a question the `Date` header and the moment its head arrived.
 *
 * Node reports on two diagnostics channels (`discord-rest.ts`, `watchFetch`): on
 * `undici:request:create` when it makes a request, in the asynchronous context of the `fetch`
 * the request is made for, which says which question a request belongs to; and on
 * `undici:request:headers` when the head of the answer has arrived, with the headers of the
 * answer as a list of names and values, each as bytes (measured on Node 26.14 against a server
 * on this machine). A head that is reported in another form names no date, and the skew of the
 * clock is then unknown. What a listener throws would reach the process, so neither throws.
 */
function listen(): void {
  if (listening) return;
  listening = true;
  subscribe('undici:request:create', (message) => {
    try {
      const question = questions.getStore();
      const request = requestIn(message);
      if (question !== undefined && request !== undefined) questionOf.set(request, question);
    } catch {
      // A request nobody can tell the question of is heard by no question.
    }
  });
  subscribe('undici:request:headers', (message) => {
    try {
      const request = requestIn(message);
      const question = request === undefined ? undefined : questionOf.get(request);
      if (question === undefined) return;
      // The clock is read now: the `Date` header was written for this moment.
      const heard: Heard = {};
      const arrivedAt = timeOf(question.now);
      if (arrivedAt !== undefined) heard.arrivedAt = arrivedAt;
      const date = dateIn(message);
      if (date !== undefined) heard.date = date;
      question.heard = heard;
    } catch {
      // What cannot be read of a head leaves the question without a date.
    }
  });
}

/**
 * Ask one thing of Discord through a REST client that is made for it, and hear the head of the
 * answer.
 * @throws what the REST client throws for a base that must not be used, before anything is sent.
 */
async function ask<T>(
  token: string,
  options: DiscordCheckOptions,
  call: (rest: CheckRest) => Promise<RestResult<T>>,
): Promise<{ result: RestResult<T>; heard: Heard }> {
  const create = options.createRest ?? createDiscordRest;
  const rest = create({
    // Whatever was handed in: what is no token that can be sent, the client does not send.
    token: () => token,
    logger: SILENT,
    ...(options.restBaseUrl === undefined ? {} : { baseUrl: options.restBaseUrl }),
    requestTimeoutMs: timeoutOf(options.timeoutMs),
  });
  listen();
  const question: Question = { now: options.now ?? Date.now, heard: {} };
  const result = await questions.run(question, () => call(rest));
  return { result, heard: question.heard };
}

// ----------------------------------------------------------------------------- the questions

/** Ask Discord who the bot of a token is (GET /users/@me). */
export async function askBot(token: string, options: DiscordCheckOptions = {}): Promise<BotAnswer> {
  const { result, heard } = await ask(token, options, (rest) => rest.currentUser());
  return readBot(result, heard, token);
}

/**
 * Ask Discord which application the bot of a token belongs to, and how that application is set
 * up (GET /applications/@me).
 */
export async function askApplication(
  token: string,
  options: DiscordCheckOptions = {},
): Promise<ApplicationAnswer> {
  const { result, heard } = await ask(token, options, (rest) => rest.currentApplication());
  return readApplication(result, heard, token);
}

/**
 * Ask Discord what a channel is, as the bot of a token sees it (GET /channels/{id}). A channel
 * that is asked for under what is no id is answered as `refused`, and nothing is sent.
 */
export async function askChannel(
  token: string,
  channelId: string,
  options: DiscordCheckOptions = {},
): Promise<ChannelAnswer> {
  const { result, heard } = await ask(token, options, (rest) => rest.channel(channelId));
  return readChannel(result, channelId, heard, token);
}

/**
 * Ask Discord how many session starts the bot of a token has left, and when the limit resets
 * (GET /gateway/bot). The gateway itself is not connected to: the question spends none.
 */
export async function askSessionStarts(
  token: string,
  options: DiscordCheckOptions = {},
): Promise<SessionStartsAnswer> {
  const { result, heard } = await ask(token, options, (rest) => rest.gatewayBot());
  // Where nothing was heard of the head of the answer, the clock is read now, once.
  const arrivedAt = result.ok && heard.arrivedAt === undefined ? timeOf(options.now ?? Date.now) : undefined;
  return readSessionStarts(result, arrivedAt === undefined ? heard : { ...heard, arrivedAt }, token);
}

/** Ask Discord which servers the bot of a token is in (GET /users/@me/guilds). */
export async function askGuilds(token: string, options: DiscordCheckOptions = {}): Promise<GuildsAnswer> {
  const { result, heard } = await ask(token, options, (rest) => rest.guilds());
  return readGuilds(result, heard, token);
}
