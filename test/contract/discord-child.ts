/**
 * The process of the last group of test/contract/discord.test.ts. It starts the Discord adapter
 * against the stand-in of the test that started it, does what its part says, stops the adapter
 * and then does nothing more: whether `stop()` left a timer, a socket or a listener behind
 * shows in the only way that matters, the process ends by itself or it does not.
 *
 * It is handed one argument, the JSON of `ChildSettings`, and writes one line to standard
 * output, `REPORT` and the JSON of `ChildReport`. Nothing else is written: what the adapter has
 * to say goes to a logger that keeps its lines for the report.
 *
 * The parts:
 *
 * - `task`: it plays the bridge for one task. It waits for a message of the owner at the top
 *   of the machine channel, puts the receipt on it, posts a card with a button into the thread
 *   of that message, waits for the click, replaces the card, shares a file, and stops.
 * - `asking`: it stops while `start()` waits to ask Discord again, which the stand-in is set up
 *   to make it do.
 * - `many`: it makes an adapter, starts it and stops it, `rounds` times, one after the other.
 *   The first one and every second one after it are stopped while they still start, the others
 *   once they are connected. What the report says of the start and of the stop is of the last one.
 */

import { writeSync } from 'node:fs';
import { performance } from 'node:perf_hooks';

import type { DiscordAdapterOptions, DiscordStatus } from '../../src/adapters/discord.ts';
import type { Inbound, InboundAction, InboundMessage } from '../../src/core/types.ts';

/** What the test hands the process. */
export type ChildSettings = {
  part: 'task' | 'asking' | 'many';
  /** The REST base of the stand-in. */
  apiUrl: string;
  /** Times of the gateway client other than its defaults. */
  timing?: DiscordAdapterOptions['timing'];
  /** How many adapters the part `many` starts and stops. */
  rounds?: number;
};

/** What the process says of itself when it is done. */
export type ChildReport = {
  /** How many listeners the process has for each signal and event of `WATCHED`, at four moments. */
  before: Record<string, number>;
  afterImport: Record<string, number>;
  whileRunning: Record<string, number>;
  afterStop: Record<string, number>;
  /** What keeps the event loop alive: before the adapter was made, and after it was stopped. */
  idle: string[];
  stopped: string[];
  /** What `start()` came to: who the bot is, or the sentence it rejected with. */
  started: { identity?: unknown; error?: string };
  /** What every start of the part `many` came to, in a word: `connected`, or `stopped`. */
  starts: string[];
  /** How long `stop()` took, in milliseconds. */
  stopMs: number;
  /** What the adapter said of its connection, in order: the name of each status. */
  states: DiscordStatus['state'][];
  /** What was handed on: the kind of each event, with the subtype of a message. */
  seen: string[];
  /** What each step of the task came to: `ok`, or the code of the `ChatError` it failed with. */
  steps: string[];
  /** Every line the adapter and its clients logged. */
  lines: { level: string; message: string; fields?: unknown }[];
  /** How many connections the loopback guard refused. */
  blocked: number;
};

const WATCHED = [
  'SIGINT',
  'SIGTERM',
  'SIGHUP',
  'SIGQUIT',
  'uncaughtException',
  'unhandledRejection',
  'exit',
  'beforeExit',
];
const listeners = (): Record<string, number> =>
  Object.fromEntries(WATCHED.map((name) => [name, process.listenerCount(name)]));
/**
 * What keeps the event loop alive: sockets, timers and the like. The pipe of the process's own
 * standard error is left out, which Node opens when it sees fit.
 */
const resources = (): string[] =>
  process
    .getActiveResourcesInfo()
    .filter((kind) => kind !== 'PipeWrap')
    .sort();
/** Long enough for a socket that was ended to be given back to the system. */
const aMoment = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 25));

const before = listeners();
// If the test process dies, nobody is left to kill this one: end it before it can retry for ever.
// The timer does not keep the process alive, so it does not hide a handle that stop() left behind.
setTimeout(() => process.exit(3), 30_000).unref();

const settings = JSON.parse(process.argv[2] ?? '{}') as ChildSettings;
const { createDiscordAdapter } = await import('../../src/adapters/discord.ts');
const { ChatError } = await import('../../src/ports.ts');
const { BOT_TOKEN, IDS } = await import('../fakes/fake-discord-protocol.ts');
const { blockedConnections, installLoopbackGuard } = await import('../fakes/loopback-guard.ts');
installLoopbackGuard();
const afterImport = listeners();
const idle = resources();

const lines: ChildReport['lines'] = [];
const states: DiscordStatus['state'][] = [];
const seen: Inbound[] = [];
const steps: string[] = [];
let changed: () => void = () => {};
/** Resolves with the first value `find` gives; asked again whenever something is logged or handed on. */
function until<Found>(find: () => Found | undefined): Promise<Found> {
  return new Promise((resolve) => {
    changed = () => {
      const found = find();
      if (found !== undefined) resolve(found);
    };
    changed();
  });
}
const note =
  (level: string) =>
  (message: string, fields?: Record<string, unknown>): void => {
    lines.push(fields === undefined ? { level, message } : { level, message, fields });
    changed();
  };

/** An adapter pointed at the stand-in, which notes what it says and hands on. */
const make = (): ReturnType<typeof createDiscordAdapter> =>
  createDiscordAdapter({
    token: () => BOT_TOKEN,
    guildId: IDS.guild,
    channelId: IDS.channel,
    ownerUserId: IDS.owner,
    logger: { info: note('info'), warn: note('warn'), error: note('error') },
    onInbound: async (inbound) => {
      seen.push(inbound);
      changed();
    },
    onStatus: (status) => {
      states.push(status.state);
    },
    restBaseUrl: settings.apiUrl,
    ...(settings.timing === undefined ? {} : { timing: settings.timing }),
  });
/** What a start came to: who the bot is, or the sentence it rejected with. */
const outcomeOf = (starting: Promise<unknown>): Promise<ChildReport['started']> =>
  starting.then(
    (identity) => ({ identity }),
    (error: unknown) => ({ error: error instanceof Error ? error.message : 'no error' }),
  );

const starts: string[] = [];
if (settings.part === 'many') {
  // All but the last: the last one is started and stopped below, as the adapter of every part is.
  for (let round = 1; round < (settings.rounds ?? 1); round += 1) {
    const each = make();
    const eachStarting = outcomeOf(each.start());
    // The first one and every second one after it are stopped while their first question is under way.
    if (round % 2 === 0) await eachStarting;
    await each.stop();
    starts.push('identity' in (await eachStarting) ? 'connected' : 'stopped');
  }
}

const adapter = make();

/** Make one call of the chat port, and note what it came to. */
async function step<Value>(call: Promise<Value>): Promise<Value | undefined> {
  try {
    const value = await call;
    steps.push('ok');
    return value;
  } catch (error) {
    steps.push(error instanceof ChatError ? error.code : 'threw');
    return undefined;
  }
}

const starting = outcomeOf(adapter.start());
let whileRunning = listeners();

if (settings.part === 'task') {
  await starting;
  whileRunning = listeners();
  const asked = await until(() =>
    seen.find(
      (inbound): inbound is InboundMessage =>
        inbound.kind === 'message' && inbound.userId === IDS.owner && inbound.threadTs === undefined,
    ),
  );
  const thread = { channel: asked.ref.channel, threadTs: asked.ref.ts };
  await step(adapter.chat.react(asked.ref, 'eyes'));
  const card = await step(
    adapter.chat.post(thread, {
      kind: 'card',
      card: {
        fallback: 'Approval needed',
        header: 'Approval needed',
        lines: ['Run the tests'],
        buttons: [{ actionId: 'approve', value: 'ap-1', label: 'Approve', style: 'primary' }],
      },
    }),
  );
  await until(() => seen.find((inbound): inbound is InboundAction => inbound.kind === 'action'));
  if (card !== undefined) await step(adapter.chat.update(card, { kind: 'markdown', text: 'Approved.' }));
  await step(adapter.chat.upload(thread, { name: 'answer.md', content: 'the answer' }));
}
if (settings.part === 'asking') {
  await until(() => lines.find((line) => line.message.includes('could not be asked')));
}
if (settings.part === 'many') {
  await starting;
  whileRunning = listeners();
}

const begun = performance.now();
await adapter.stop();
const stopMs = performance.now() - begun;
const started = await starting;
if (settings.part === 'many') starts.push('identity' in started ? 'connected' : 'stopped');
await aMoment();
const report: ChildReport = {
  before,
  afterImport,
  whileRunning,
  afterStop: listeners(),
  idle,
  stopped: resources(),
  started,
  starts,
  stopMs,
  states,
  seen: seen.map((inbound) =>
    inbound.kind === 'message' ? `message ${inbound.subtype ?? 'new'}` : inbound.kind,
  ),
  steps,
  lines,
  blocked: blockedConnections.length,
};
writeSync(1, `REPORT ${JSON.stringify(report)}\n`);
