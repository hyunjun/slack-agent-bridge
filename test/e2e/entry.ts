/**
 * The program the black-box tests of the daemon start in place of `node src/cli.ts run`.
 *
 *   node test/e2e/entry.ts <Slack API URL> <additions to the agent environment, as JSON>
 *   node test/e2e/entry.ts discord <Discord REST API URL> <additions to the agent environment, as JSON>
 *
 * It is the command line's own `run` with the doors the bridge has for a test of the whole of
 * it (`AppOptions.overrides`): the address of the chat service, and the environment of agent
 * processes, which points them at a model on this machine the way the contract tests do
 * (`buildChildEnv` of the base environment and the additions). The address is that of the Slack
 * API or, behind the word `discord`, that of the REST API of Discord: a test names the one its
 * machine is configured for. Nothing else is replaced: the program is `runAsProgram` of the
 * command line, as it is when `src/cli.ts` is the program, with the one command `run`; `run`
 * builds the options of the daemon and its host from this process, and what stands between the
 * two is `Wiring.runDaemon`, which here adds the overrides to the options `run` built and hands
 * them to the real `runDaemon`. The program ends as the command line does, with the exit code
 * of the daemon.
 *
 * Three things keep it from doing harm. It refuses to start unless both addresses are on
 * 127.0.0.1. It refuses every connection that leaves this machine and says so at once on its
 * error output, where the test finds the line also when the daemon is killed a moment later.
 * That keeps a daemon here whatever address it takes from somewhere else: the gateway of
 * Discord, which its REST API names, and the real service, for a machine whose chat service is
 * not the one of the address it was handed. And it tells itself to stop when its standard
 * input ends: the test holds the other end and writes nothing, so the input ends when the test
 * process is gone, and with it everybody who would stop this daemon and its agents.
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

/** The variable of the agent environment that says where the model is. */
const MODEL_URL = 'ANTHROPIC_BASE_URL';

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

const given = process.argv.slice(2);
const discord = given[0] === DISCORD;
const [chatArgument, agentArgument] = discord ? given.slice(1) : given;
const chatApiUrl = onThisMachine(chatArgument);
const additions = agentAdditions(agentArgument);
if (chatApiUrl === undefined || additions === undefined) {
  const api = discord ? 'a Discord REST API' : 'a Slack API';
  writeSync(2, `e2e entry: needs the address of ${api} and of a model, both on 127.0.0.1\n`);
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

const overrides: NonNullable<AppOptions['overrides']> = {
  ...(discord ? { discordRestBaseUrl: chatApiUrl } : { slackApiUrl: chatApiUrl }),
  agentEnvironment: (base) => buildChildEnv(base, additions),
};
const { run } = createCommands({
  ...processWiring(),
  runDaemon: (options) => runDaemon({ ...options, app: { ...options.app, overrides } }),
});

// The command line itself from here on, with the command `run` and the two doors in it.
await runAsProgram({ run }, ['run']);
