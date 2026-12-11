/**
 * The program the black-box tests of the daemon start in place of `node src/cli.ts run`.
 *
 *   node test/e2e/entry.ts <Slack API URL> <additions to the agent environment, as JSON>
 *   node test/e2e/entry.ts discord <Discord REST API URL> <additions to the agent environment, as JSON> [<waits of the daemon, as JSON>]
 *   node test/e2e/entry.ts both <Slack API URL> <Discord REST API URL> <additions to the agent environment, as JSON> [<waits of the daemon, as JSON>]
 *
 * It is the command line's own `run` with the doors the bridge has for a test of the whole of
 * it (`AppOptions.overrides`): the address of the chat service, the environment of agent
 * processes, which points them at a model on this machine the way the contract tests do
 * (`buildChildEnv` of the base environment and the additions), and the waits a test names for
 * the daemon. The address is that of the Slack API or, behind the word `discord`, that of the
 * REST API of Discord: a test names the one its machine is configured for, and behind the word
 * `both` the two, in that order, for a machine that is configured for both. Nothing else is
 * replaced: the program is `runAsProgram` of the command line, as it is when `src/cli.ts` is
 * the program, with the one command `run`; `run` builds the options of the daemon and its host
 * from this process, and what stands between the two is `Wiring.runDaemon`, which here adds the
 * overrides to the options `run` built and hands them to the real `runDaemon`. The program ends
 * as the command line does, with the exit code of the daemon.
 *
 * The waits are a last argument behind the word `discord` or `both`: a JSON object of whole
 * numbers of milliseconds under the names of `WAITS`, and behind the word `both` under those
 * of `TRY_WAITS` as well. They are the times a scenario would otherwise have to sit out
 * although their length shows nothing. Each goes through the door the bridge has for it and
 * stands in the place of the time the daemon waits by in production, which
 * `test/unit/app-waits.test.ts` holds to its number:
 *
 * - `postIntervalMs`: the least time between two messages into one conversation
 *   (`overrides.waits.pace`; a second in production);
 * - `shutdownSendMs`: how long what is still to be sent gets to leave when the daemon stops
 *   (`overrides.waits`; fifteen seconds in production);
 * - `reconnectMinMs` and `reconnectMaxMs`: the shortest and the longest wait before an attempt
 *   to reach Discord that follows a failed one (`overrides.discordTiming`; one second and
 *   fifteen in production);
 * - `identifySpacingMs`: the least time between two Identifies of one daemon
 *   (`overrides.discordTiming`; five and a half seconds in production);
 * - `tryFirstMs` and `tryLongestMs`: the wait before the first try that brings back a chat
 *   service the daemon goes on without, and the longest wait before such a try
 *   (`overrides.tries`; thirty seconds and five minutes in production, which
 *   `test/unit/app-both.test.ts` holds to their numbers). Only a daemon of both chat services
 *   makes such a try, so only the door for both takes the two names.
 *
 * A wait that is not named is the daemon's own, and so is every wait of a daemon behind the
 * door of Slack. A wait changes how long the daemon waits and nothing of what it does. What
 * Discord does can depend on it all the same: Discord takes one Identify in five seconds, and
 * a try makes a connection of its own, which knows nothing of the Identify before it. The
 * thirty seconds of production keep a try clear of that; a try that is named a shorter wait
 * can identify sooner, and is answered as Discord answers that.
 *
 * Three things keep it from doing harm. It refuses to start unless every address its door
 * takes is on 127.0.0.1, and unless what it is named as waits is such an object: a daemon never
 * runs with something else than its test asked for. It refuses every connection that leaves
 * this machine and says so at once on its error output, where the test finds the line also when
 * the daemon is killed a moment later. That keeps a daemon here whatever address it takes from
 * somewhere else: the gateway of Discord, which its REST API names, and the real service, for a
 * machine with a chat service whose address it was not handed. And it tells itself to stop
 * when its standard input ends: the test holds the other end and writes nothing, so the input
 * ends when the test process is gone, and with it everybody who would stop this daemon and its
 * agents.
 */

import { writeSync } from 'node:fs';

import { buildChildEnv } from '../../src/adapters/env.ts';
import type { AppOptions } from '../../src/app.ts';
import { createCommands, processWiring, runAsProgram } from '../../src/cli.ts';
import { EXIT, runDaemon } from '../../src/daemon.ts';
import { blockedConnections, installLoopbackGuard } from '../fakes/loopback-guard.ts';

/** How the line begins that reports a connection the loopback guard refused. */
const REFUSED_CONNECTION = 'e2e entry: refused a connection that leaves this machine:';

/** The word in front of an address that says it is the REST API of Discord. */
const DISCORD = 'discord';

/** The word in front of two addresses that says they are the Slack API and the REST API of Discord. */
const BOTH = 'both';

/** What the entry says it needs, by the door it was started through. */
const NEEDS = {
  slack: 'needs the address of a Slack API and of a model, both on 127.0.0.1',
  discord: 'needs the address of a Discord REST API and of a model, both on 127.0.0.1',
  both: 'needs the address of a Slack API, of a Discord REST API and of a model, all three on 127.0.0.1',
} as const;

/** The variable of the agent environment that says where the model is. */
const MODEL_URL = 'ANTHROPIC_BASE_URL';

/** The names under which a test names waits of the daemon. The header says what each is. */
const WAITS = [
  'postIntervalMs',
  'shutdownSendMs',
  'reconnectMinMs',
  'reconnectMaxMs',
  'identifySpacingMs',
] as const;

/**
 * The names under which a test names the waits before the tries that bring a chat service
 * back, behind the door for both.
 */
const TRY_WAITS = ['tryFirstMs', 'tryLongestMs'] as const;

type Waits = Partial<Record<(typeof WAITS)[number] | (typeof TRY_WAITS)[number], number>>;

/** `text` when it is the address of a server on 127.0.0.1 over plain HTTP, otherwise undefined. */
function onThisMachine(text: unknown): string | undefined {
  if (typeof text !== 'string') return undefined;
  try {
    const url = new URL(text);
    return url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port !== '' ? text : undefined;
  } catch {
    return undefined;
  }
}

/** The additions to the agent environment: a JSON object of texts whose model is on this machine. */
function agentAdditions(json: string | undefined): Record<string, string> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json ?? '');
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  const additions = parsed as Record<string, unknown>;
  if (!Object.values(additions).every((value) => typeof value === 'string')) return undefined;
  return onThisMachine(additions[MODEL_URL]) === undefined
    ? undefined
    : (additions as Record<string, string>);
}

/**
 * The waits of the daemon a test may name: no argument names none, and anything but a JSON
 * object of whole numbers of milliseconds, none below zero, each under one of `names`, is
 * undefined.
 * @param names The names the door of the daemon takes.
 */
function waitsNamed(json: string | undefined, names: readonly string[]): Waits | undefined {
  if (json === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  const fits = Object.entries(parsed).every(
    ([name, ms]) => names.includes(name) && Number.isSafeInteger(ms) && ms >= 0,
  );
  return fits ? (parsed as Waits) : undefined;
}

const given = process.argv.slice(2);
const door = given[0] === DISCORD ? 'discord' : given[0] === BOTH ? 'both' : 'slack';
// Behind the word of a door stand its addresses, the additions, and the waits where it takes any.
const behind = door === 'slack' ? given : given.slice(1);
const addresses = door === 'both' ? 2 : 1;
const slackApiUrl = door === 'discord' ? undefined : onThisMachine(behind[0]);
const discordApiUrl = door === 'slack' ? undefined : onThisMachine(behind[addresses - 1]);
const additions = agentAdditions(behind[addresses]);
if (
  (door !== 'discord' && slackApiUrl === undefined) ||
  (door !== 'slack' && discordApiUrl === undefined) ||
  additions === undefined
) {
  writeSync(2, `e2e entry: ${NEEDS[door]}\n`);
  process.exit(EXIT.usage);
}
// Only a door with Discord behind it takes waits: behind the door of Slack nothing is read
// beyond the two. The waits before a try are those of a daemon of both, and of no other.
const taken: readonly string[] = door === 'both' ? [...WAITS, ...TRY_WAITS] : WAITS;
const waits = waitsNamed(door === 'slack' ? undefined : behind[addresses + 1], taken);
if (waits === undefined) {
  writeSync(2, `e2e entry: the waits of the daemon are whole milliseconds under ${taken.join(', ')}\n`);
  process.exit(EXIT.usage);
}

// Before anything of the bridge is built: a client that was not handed the address of the fake
// fails here instead of reaching the real service.
installLoopbackGuard();
const record = blockedConnections.push.bind(blockedConnections);
blockedConnections.push = (...attempts) => {
  for (const attempt of attempts) writeSync(2, `${REFUSED_CONNECTION} ${attempt.host}:${attempt.port}\n`);
  return record(...attempts);
};

// The standard input never carries anything. Its end is the end of the test process.
process.stdin.on('error', () => {});
process.stdin.once('end', () => process.kill(process.pid, 'SIGTERM'));
process.stdin.resume();

// Each wait that is named goes through the door the bridge has for it, and no door is opened
// for a wait that is not: a daemon that is named none is handed the address of its chat service
// and the environment of its agents, and nothing else.
const { postIntervalMs, shutdownSendMs, tryFirstMs, tryLongestMs, ...ofTheGateway } = waits;
const ofTheRuntime = {
  ...(postIntervalMs === undefined ? {} : { pace: { postIntervalMs } }),
  ...(shutdownSendMs === undefined ? {} : { shutdownSendMs }),
};
const ofTheTries = {
  ...(tryFirstMs === undefined ? {} : { firstMs: tryFirstMs }),
  ...(tryLongestMs === undefined ? {} : { longestMs: tryLongestMs }),
};
const overrides: NonNullable<AppOptions['overrides']> = {
  ...(slackApiUrl === undefined ? {} : { slackApiUrl }),
  ...(discordApiUrl === undefined ? {} : { discordRestBaseUrl: discordApiUrl }),
  agentEnvironment: (base) => buildChildEnv(base, additions),
  ...(Object.keys(ofTheRuntime).length === 0 ? {} : { waits: ofTheRuntime }),
  ...(Object.keys(ofTheGateway).length === 0 ? {} : { discordTiming: ofTheGateway }),
  ...(Object.keys(ofTheTries).length === 0 ? {} : { tries: ofTheTries }),
};
const { run } = createCommands({
  ...processWiring(),
  runDaemon: (options) => runDaemon({ ...options, app: { ...options.app, overrides } }),
});

// The command line itself from here on, with the command `run` and the two doors in it.
await runAsProgram({ run }, ['run']);
