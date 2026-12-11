/**
 * What the black-box scenarios of the daemon share on a machine that is configured for both
 * chat services: what `bridge.ts` is for a machine of Slack and `discord-bridge.ts` for one of
 * Discord. A machine in a temporary directory, the three stand-ins it talks to, the daemon as a
 * process of its own, and the proof that nothing of it stays.
 *
 * A machine is a temporary root that holds everything a run writes: a home directory with a
 * configuration that holds the sections of both chat services (the workspace and the owner of
 * the stand-in Slack; the server, the machine channel, the owner and the application of the
 * stand-in Discord), `slack.env` and `discord.env` with the tokens the stand-ins accept and
 * `agent.env` with one planted value (all values fake), a project directory, and the temporary
 * directory of the daemon and its agents. Beside it stand a stand-in Slack, a stand-in Discord
 * and a fake model, all on 127.0.0.1. The daemon is `test/e2e/entry.ts` behind its door for
 * both, started as the other two files start one: a process of its own that leads its own
 * process group, with an environment of four variables and nothing of the environment of the
 * test. A scenario can write the configuration again without the section of one chat service,
 * as an owner does who takes that chat service away: the daemon that is started then is the
 * daemon of a machine of the other alone, behind the same door.
 *
 * Each chat service is read the way its own file reads it: `Machine.slack` is the `Chat` of
 * `bridge.ts` and `Machine.discord` the `Chat` of `discord-bridge.ts`, and a card is compared
 * with what the adapter of its chat service makes of it (`shownOnSlack`, `shownOnDiscord`). A
 * person writes and clicks on one chat service: the owner and a stranger of each are apart,
 * as the owner's two accounts are.
 *
 * A daemon here waits by the times of production but for the waits its machine names
 * (`DaemonWaits`), which go through the door `entry.ts` has for them. Every machine names the
 * pace of the outbox, as on a machine of Discord, and how long what is still to be sent gets
 * to leave at a stop: a chat service that takes nothing any more keeps what was to be said
 * there, and a stop would sit that time out although its length shows nothing. A scenario
 * about how long a stop takes names the time of production in its place. What these times are
 * in production is held by `test/unit/app-waits.test.ts`.
 *
 * The waits before the tries that bring a chat service back are named by the scenario that
 * waits for such a try (`QUICK_TRIES`), for the daemon that makes it: the thirty seconds a
 * daemon lets pass in production show nothing there but that the scenario sat them out. A
 * daemon that is named none tries a chat service again thirty seconds after it failed, and a
 * scenario that looks at when such a daemon says it tries again, and waits for no try, holds
 * it to that. What these waits are in production, how they grow, and that a bridge which is
 * named none waits by them is held by `test/unit/app-both.test.ts`.
 *
 * Nothing stays behind, as in the other two files: `Bench.machine` ties the end of a machine
 * to the end of its scenario, what is still there afterwards is a finding, and so are a daemon
 * that tried to leave this machine, a stand-in that failed inside itself and what a daemon
 * sent to Discord that a bridge must never send.
 */

import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';

import { processExists } from '../../src/cli.ts';
import { bridgePaths } from '../../src/config.ts';
import type { SessionRecord } from '../../src/core/types.ts';
import { LOCK_FILE } from '../../src/daemon.ts';
import { type CheckResult, runDoctor } from '../../src/doctor.ts';
import { type Health, healthFile, readHealth } from '../../src/health.ts';
import {
  claudeScratchName,
  claudeScratchRoot,
  descendantsOf,
  FakeAnthropic,
  type FakeRouter,
  killProcesses,
  type ProcessRow,
  processTable,
  TEST_MODEL,
  TEST_PATH,
} from '../fakes/fake-anthropic.ts';
import {
  IDS as DISCORD,
  BOT_TOKEN as DISCORD_TOKEN,
  FakeDiscord,
  type FakeDiscordOptions,
  interactiveComponents,
} from '../fakes/fake-discord.ts';
import {
  APP_TOKEN,
  blockActions,
  eventCallback,
  FakeSlack,
  IDS as SLACK,
  BOT_TOKEN as SLACK_TOKEN,
  userMessage,
} from '../fakes/fake-slack.ts';
import { blockedConnections } from '../fakes/loopback-guard.ts';
import {
  type Exit,
  type LogLine,
  MACHINE_NAME,
  PLANTED_KEY,
  PROJECT_ALIAS,
  REPOSITORY,
  type Shown as ShownOnSlack,
  Chat as SlackChat,
  type Snapshot,
  type Typed,
  WAIT_MS,
} from './bridge.ts';
import {
  Chat as DiscordChat,
  PACE_MS,
  type Shown as ShownOnDiscord,
  type DaemonWaits as WaitsOfDiscord,
  type Written,
} from './discord-bridge.ts';

// ----------------------------------------------------------------------------- what every scenario knows

// A machine of both is the machine of the other two files with both chat services: its name,
// its project, the planted value and the patience of a wait are the same, and are said there.
export type { Exit, LogLine, Shown as ShownOnSlack, Snapshot, Typed } from './bridge.ts';
export {
  contentShown as contentOnSlack,
  MACHINE_NAME,
  PLANTED_KEY,
  PROCESSES_EVERY_MS,
  shownAs as shownOnSlack,
  VERSION,
  WAIT_MS,
} from './bridge.ts';
export type { Shown as ShownOnDiscord, Written } from './discord-bridge.ts';
export {
  contentShown as contentOnDiscord,
  shownAs as shownOnDiscord,
  tokenIn,
} from './discord-bridge.ts';

/** The word that tells the entry that the two addresses behind it are those of both chat services. */
const BOTH_DOOR = 'both';

/**
 * How long what is still to be sent gets to leave when a daemon of these machines stops: half a
 * second, where production gives fifteen. A chat service that takes nothing any more keeps what
 * was to be said there, and no scenario holds the daemon to the length of that time.
 */
const STOP_SENDS_MS = 500;

/** How often a fact that no event announces is looked at. */
const LOOK_EVERY_MS = 10;

/**
 * Waits of a daemon that a machine of both names in place of the times the daemon waits by in
 * production: those of a machine of Discord, and the waits before the tries that bring back a
 * chat service the daemon goes on without, which only a daemon of both makes. In milliseconds,
 * under the names `entry.ts` takes them by.
 */
export type DaemonWaits = WaitsOfDiscord & {
  /** The wait before the first try. Thirty seconds in production. */
  tryFirstMs?: number;
  /** The longest wait before a try: the wait doubles with each try that fails, up to this. Five minutes in production. */
  tryLongestMs?: number;
};

/**
 * The waits a scenario names whose daemon is to try a chat service again while the scenario
 * waits for it: half a second before the first try and twice the wait before each further one,
 * two seconds at the most, where production waits thirty seconds and up to five minutes. The
 * waits are long enough to tell one from twice itself by what the daemon writes down, and what
 * a scenario does meanwhile may take longer than any of them: a scenario counts the tries that
 * failed by what the stand-in refused, and reads when each was to come from the log.
 *
 * A try of such a daemon can identify sooner after the Identify before it than Discord takes a
 * second one (five seconds), which the thirty seconds of production keep a daemon from: a
 * scenario whose try identifies names a stand-in that takes an Identify at once
 * (`identifyWindowMs`), and holds the daemon to how many it sends.
 */
export const QUICK_TRIES = { tryFirstMs: 500, tryLongestMs: 2000 } as const satisfies DaemonWaits;

/**
 * How long a scenario waits for what a try of such a daemon brings: the longest wait the
 * daemon lets pass before a try, and the patience of every other wait on top.
 */
export const TRY_WAIT_MS = QUICK_TRIES.tryLongestMs + WAIT_MS;

const ENTRY = join(import.meta.dirname, 'entry.ts');

function pause(ms: number): Promise<void> {
  return new Promise((resolvePause) => {
    setTimeout(resolvePause, ms);
  });
}

/** Remove a directory with everything in it. What cannot be removed stays, for the caller to find. */
function removeQuietly(directory: string): void {
  try {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // The caller looks whether the directory is gone.
  }
}

// ----------------------------------------------------------------------------- people

/** The newest timestamp a person's message on Slack was given, in microseconds since the epoch. */
let newestStamp = 0;

/**
 * A timestamp as Slack gives one to what a person types: the time of this moment in seconds
 * with six decimals, later than every one given here before, and half a millisecond off the
 * ones `bridge.ts` gives the messages of the bot, so that no two messages share one.
 */
function typedAt(): string {
  newestStamp = Math.max(newestStamp + 1, Date.now() * 1000 + 500);
  return `${Math.floor(newestStamp / 1e6)}.${String(newestStamp % 1e6).padStart(6, '0')}`;
}

/** Somebody in the workspace of the stand-in Slack, typing and clicking through its Socket Mode connection. */
export class PersonOnSlack {
  readonly userId: string;
  readonly #machine: Machine;

  constructor(machine: Machine, userId: string) {
    this.#machine = machine;
    this.userId = userId;
  }

  /**
   * Type a direct message to the bot. Resolves once the daemon has acknowledged the event, which
   * it does when the bridge has taken the message, or refused it.
   */
  async dm(text: string): Promise<Typed> {
    const ts = typedAt();
    const event = userMessage(text, { user: this.userId, ts, event_ts: ts });
    const envelopeId = this.#machine.slack.fake.sendEnvelope('events_api', eventCallback(event));
    const frame = await this.#machine.slack.fake.waitForAck(envelopeId, WAIT_MS);
    assert.ok(
      frame !== undefined,
      `the daemon never acknowledged a direct message\n${this.#machine.report()}`,
    );
    return { channel: SLACK.dm, ts };
  }

  /**
   * Click a button of a message of the bot, as the message shows it at this moment. Resolves
   * once the daemon has acknowledged the click, which says nothing about what the bridge made
   * of it.
   */
  async click(message: ShownOnSlack, actionId: string): Promise<void> {
    const machine = this.#machine;
    const button = machine.slack
      .message(message.ts)
      ?.buttons.find((candidate) => candidate.actionId === actionId);
    assert.ok(button !== undefined, `the message shows no button ${actionId} now\n${machine.report()}`);
    const payload = blockActions({
      actionId,
      value: button.value,
      channel: message.channel,
      messageTs: message.ts,
      user: this.userId,
      ...(message.threadTs === undefined ? {} : { threadTs: message.threadTs }),
    });
    const envelopeId = machine.slack.fake.sendEnvelope('interactive', payload);
    const frame = await machine.slack.fake.waitForAck(envelopeId, WAIT_MS);
    assert.ok(
      frame !== undefined,
      `the daemon never acknowledged a click on ${actionId}\n${machine.report()}`,
    );
  }
}

/** A member of the stand-in's server on Discord, writing and clicking as the client of a person does. */
export class PersonOnDiscord {
  readonly userId: string;
  readonly #machine: Machine;
  readonly #member: FakeDiscord['owner'];

  constructor(machine: Machine, member: FakeDiscord['owner']) {
    this.#machine = machine;
    this.#member = member;
    this.userId = member.id;
  }

  /**
   * Write a line at the top of the machine channel and wait for nothing: Discord sends the
   * message once, and nothing tells that the daemon has it but what the daemon does about it.
   */
  write(text: string): Written {
    const at = this.#machine.discord.fake.now();
    const message = this.#member.post(DISCORD.channel, text);
    return { id: message.id, channelId: DISCORD.channel, at };
  }

  /**
   * Write a line in the thread that hangs on a message at the top of the machine channel, and
   * wait for nothing, as for a line at the top.
   */
  reply(thread: Written, text: string): Written {
    const at = this.#machine.discord.fake.now();
    const message = this.#member.post(thread.id, text);
    return { id: message.id, channelId: thread.id, at };
  }

  /**
   * Press a button of a message of the bot, as the message shows it at this moment. Resolves
   * once Discord has the answer of the daemon to the click.
   */
  async click(message: ShownOnDiscord, actionId: string): Promise<void> {
    const machine = this.#machine;
    const { fake } = machine.discord;
    const component = interactiveComponents(fake.world.message(message.id)?.components).find(
      (candidate) =>
        typeof candidate.custom_id === 'string' && candidate.custom_id.startsWith(`${actionId}|`),
    );
    const customId = typeof component?.custom_id === 'string' ? component.custom_id : undefined;
    assert.ok(customId !== undefined, `the message shows no button ${actionId} now\n${machine.report()}`);
    const sent = this.#member.click(message.id, customId);
    const interaction = fake.world.interactions.get(sent.id);
    assert.ok(interaction !== undefined, 'the stand-in kept the click');
    await machine.until(
      () => interaction.answered !== undefined || interaction.refused.length > 0,
      `the daemon to answer a click on ${actionId}`,
    );
    assert.ok(interaction.answered !== undefined, `Discord refused the answer to a click on ${actionId}`);
  }
}

// ----------------------------------------------------------------------------- the daemon

/** A `ps` that somebody runs to look at the system. It is gone a moment later, whoever started it. */
function isLooking(row: ProcessRow): boolean {
  return /^(\S*\/)?ps\b/.test(row.command);
}

/** One daemon process of a machine. */
export class Daemon {
  readonly pid: number;
  /** Everything the process wrote to its standard output so far. */
  stdout = '';
  /** Everything the process wrote to its error output so far. */
  stderr = '';
  /** How the process ended; undefined while it runs. */
  exit: Exit | undefined;
  readonly #machine: Machine;
  readonly #child: ChildProcess;
  readonly #ended: Promise<Exit>;

  constructor(machine: Machine, child: ChildProcess) {
    // A process that could not be started says so with an event, which must not end this process.
    child.on('error', () => {});
    assert.ok(child.pid !== undefined, 'the daemon process could not be started');
    this.pid = child.pid;
    this.#machine = machine;
    this.#child = child;
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      this.stdout += chunk;
    });
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      this.stderr += chunk;
    });
    // The other end of the daemon's standard input. Nothing is ever written to it: it closes with
    // this process, which is how a daemon that outlives its test learns that it has to stop.
    child.stdin?.on('error', () => {});
    this.#ended = new Promise((resolveEnded) => {
      // `close` comes after `exit`, when the output was read to its end.
      child.once('close', (code, signal) => {
        this.exit = { code, signal };
        resolveEnded(this.exit);
      });
    });
  }

  /**
   * The processes below the daemon at this moment, found by their parent links, without a `ps`
   * that is looking at the system. The machine remembers the group of each, so that the end of
   * the scenario finds them also when their parent is gone by then.
   */
  descendants(): ProcessRow[] {
    const table = processTable();
    const rows = descendantsOf(this.pid, table).filter((row) => !isLooking(row));
    this.#machine.watch(rows, table);
    return rows;
  }

  /** Send the daemon a signal, as the service manager or the system would. */
  signal(signal: NodeJS.Signals): void {
    // What runs below it now is noted first: a daemon that is killed leaves it without a parent.
    if (this.exit === undefined) this.descendants();
    this.#child.kill(signal);
  }

  /**
   * How the daemon ended, once it has.
   * @throws when it is still running after `ms`.
   */
  async exited(ms: number = WAIT_MS): Promise<Exit> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<undefined>((resolveLate) => {
      timer = setTimeout(() => resolveLate(undefined), ms);
    });
    try {
      const exit = await Promise.race([this.#ended, late]);
      if (exit === undefined) {
        throw new Error(`daemon ${this.pid} was still running after ${ms} ms\n${this.#machine.report()}`);
      }
      return exit;
    } finally {
      clearTimeout(timer);
    }
  }
}

// ----------------------------------------------------------------------------- the machine

/** The files of a machine that the scenarios read or plant. */
export type MachineFiles = {
  config: string;
  slackEnv: string;
  discordEnv: string;
  agentEnv: string;
  state: string;
  health: string;
  lock: string;
  log: string;
};

/** What a machine is made with, where it is not what every machine has. */
export type MachineOptions = {
  /** How the stand-in Discord differs from the service as its documentation describes it. */
  discord?: FakeDiscordOptions;
  /** The waits the machine names for its daemons beside the two every machine names, or in their place. */
  waits?: DaemonWaits;
};

/** What a configuration of a machine names in place of what the stand-ins are. */
export type ConfigChanges = {
  /** The workspace the section of Slack names; that of the stand-in unless given. */
  workspace?: string;
  /**
   * The chat service whose section is left out: the configuration of a machine that has the
   * other alone, as an owner writes it who takes one chat service away.
   */
  without?: 'slack' | 'discord';
  /** The sections a scenario sets beside the ones every configuration has, each as it is to stand in the file. */
  more?: Readonly<Record<string, unknown>>;
};

/** What the fake model of a machine answers at this moment. */
type Script = { router: FakeRouter };

/**
 * What a record of the health file says of a daemon of both, in one line: the state of the
 * whole, the reason beside it where there is one, and what is said of each chat service.
 * `disconnected {slack: connected, discord: failed (ended: token_refused)}`.
 */
export function said(record: Health | undefined): string {
  if (record === undefined) return '(no record)';
  const reason = (why: Health['why']): string => {
    if (why === undefined) return '';
    return why.kind === 'ended' || why.kind === 'refused'
      ? ` (${why.kind}: ${why.reason})`
      : ` (${why.kind})`;
  };
  const each = Object.entries(record.services ?? {}).map(
    ([name, of]) => `${name}: ${of.state}${reason(of.why)}`,
  );
  return `${record.state}${reason(record.why)} {${each.join(', ')}}`;
}

/** A bridge's machine in a temporary directory, with a stand-in for each chat service and a fake model beside it. */
export class Machine {
  /** The temporary directory that holds everything a run writes. A real path: no part of it is a link. */
  readonly root: string;
  /** The home directory of the account the daemon runs as. */
  readonly home: string;
  /** The working directory of the one project. */
  readonly project: string;
  /** The temporary directory of the daemon and its agents. */
  readonly tmp: string;
  /** The state directory of the bridge. */
  readonly stateDir: string;
  readonly files: MachineFiles;
  /** Each chat service, read the way a person reads it. */
  readonly slack: SlackChat;
  readonly discord: DiscordChat;
  readonly model: FakeAnthropic;
  /** The owner of the bridge and somebody who is not, on each chat service. */
  readonly onSlack: { owner: PersonOnSlack; stranger: PersonOnSlack };
  readonly onDiscord: { owner: PersonOnDiscord; stranger: PersonOnDiscord };
  /** Every daemon started on this machine, in order. */
  readonly daemons: Daemon[] = [];
  /** The process groups of everything that was seen running below a daemon of this machine. */
  readonly #groups = new Set<number>();
  readonly #script: Script;
  readonly #waits: DaemonWaits;
  #over = false;

  private constructor(
    root: string,
    slack: FakeSlack,
    discord: FakeDiscord,
    model: FakeAnthropic,
    script: Script,
    waits: DaemonWaits,
  ) {
    this.root = root;
    this.home = join(root, 'home');
    this.project = join(root, 'project');
    this.tmp = join(root, 'tmp');
    const paths = bridgePaths(this.home);
    this.stateDir = paths.stateDir;
    this.files = {
      config: join(paths.configDir, 'config.json'),
      slackEnv: join(paths.configDir, 'slack.env'),
      discordEnv: join(paths.configDir, 'discord.env'),
      agentEnv: join(paths.configDir, 'agent.env'),
      state: join(paths.stateDir, 'state.json'),
      health: healthFile(paths.stateDir),
      lock: join(paths.stateDir, LOCK_FILE),
      log: join(paths.stateDir, 'logs', 'bridge.log'),
    };
    this.slack = new SlackChat(slack);
    this.discord = new DiscordChat(discord);
    this.model = model;
    this.#script = script;
    this.#waits = waits;
    this.onSlack = {
      owner: new PersonOnSlack(this, SLACK.owner),
      stranger: new PersonOnSlack(this, 'U0000000099'),
    };
    this.onDiscord = {
      owner: new PersonOnDiscord(this, discord.owner),
      stranger: new PersonOnDiscord(this, discord.stranger),
    };
  }

  /**
   * A machine that was set up and never started: the three stand-ins listen, and the home
   * directory holds a configuration with the sections of both chat services, the tokens each
   * stand-in accepts in `slack.env` and in `discord.env`, and an `agent.env` with one planted
   * value.
   */
  static async create(options: MachineOptions = {}): Promise<Machine> {
    // The bridge refuses a project whose path goes through a link, and the temporary directory
    // of macOS is reached through one.
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-e2e-both-')));
    const script: Script = { router: () => undefined };
    let slack: FakeSlack | undefined;
    let discord: FakeDiscord | undefined;
    let model: FakeAnthropic | undefined;
    try {
      slack = await new FakeSlack().start();
      discord = await new FakeDiscord(options.discord).start();
      model = await FakeAnthropic.start((view) => script.router(view));
      const waits = { postIntervalMs: PACE_MS, shutdownSendMs: STOP_SENDS_MS, ...options.waits };
      const machine = new Machine(root, slack, discord, model, script, waits);
      for (const directory of [machine.project, machine.tmp, dirname(machine.files.config)]) {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
      }
      machine.writeConfig();
      const tokens = `SLACK_BOT_TOKEN=${SLACK_TOKEN}\nSLACK_APP_TOKEN=${APP_TOKEN}\n`;
      writeFileSync(machine.files.slackEnv, tokens, { mode: 0o600 });
      writeFileSync(machine.files.discordEnv, `DISCORD_BOT_TOKEN=${DISCORD_TOKEN}\n`, { mode: 0o600 });
      writeFileSync(machine.files.agentEnv, `AWS_BEARER_TOKEN_BEDROCK=${PLANTED_KEY}\n`, { mode: 0o600 });
      return machine;
    } catch (error) {
      await slack?.stop();
      await discord?.stop();
      await model?.close();
      removeQuietly(root);
      throw error;
    }
  }

  /**
   * Write `config.json`: both chat services, or the one that is not left out, one project, and
   * Claude as the agent.
   */
  writeConfig(changes: ConfigChanges = {}): void {
    const slack = { teamId: changes.workspace ?? SLACK.team, ownerUserId: SLACK.owner };
    const discord = {
      guildId: DISCORD.guild,
      channelId: DISCORD.channel,
      ownerUserId: DISCORD.owner,
      applicationId: DISCORD.application,
    };
    const config = {
      machine: { name: MACHINE_NAME },
      ...(changes.without === 'slack' ? {} : { slack }),
      ...(changes.without === 'discord' ? {} : { discord }),
      defaults: { agent: 'claude', project: PROJECT_ALIAS },
      projects: { [PROJECT_ALIAS]: { path: this.project } },
      agents: { claude: { model: TEST_MODEL, region: 'us-east-1' } },
      ...changes.more,
    };
    writeFileSync(this.files.config, `${JSON.stringify(config, null, 2)}\n`);
  }

  /** Say what the fake model answers from now on. Until then every request gets the fake's harmless default. */
  script(router: FakeRouter): void {
    this.#script.router = router;
  }

  // --------------------------------------------------------------------------- the daemon

  /**
   * What the entry of this machine is started with: the door for both, the address of each
   * stand-in chat service, what the agents get on top of the base environment (what points them
   * at the fake model, and the place for the scratch files of Claude Code inside the root), and
   * the waits the machine names for its daemons.
   * @param more Waits a scenario names for this one daemon, beside those of the machine.
   */
  entryArguments(
    more: DaemonWaits = {},
  ): [door: string, slack: string, discord: string, additions: string, waits: string] {
    const additions = { ...this.model.env(), CLAUDE_CODE_TMPDIR: this.tmp };
    return [
      BOTH_DOOR,
      this.slack.fake.apiUrl,
      this.discord.fake.apiUrl,
      JSON.stringify(additions),
      JSON.stringify({ ...this.#waits, ...more }),
    ];
  }

  /**
   * Start a daemon on this machine and return at once, whatever becomes of the start.
   *
   * The environment is the whole of it: the search path of the system, the home directory and
   * the temporary directory of this machine, and a language. The three stand-ins are named on
   * the command line.
   * @param given What the entry is started with; `entryArguments()` unless a scenario about the
   *   entry itself hands in something else.
   */
  launch(given: readonly string[] = this.entryArguments()): Daemon {
    this.#refuseWhenOver();
    const child = spawn(process.execPath, [ENTRY, ...given], {
      env: { PATH: TEST_PATH, HOME: this.home, TMPDIR: this.tmp, LANG: 'en_US.UTF-8' },
      cwd: REPOSITORY,
      stdio: ['pipe', 'pipe', 'pipe'],
      // As a service manager starts it: the daemon leads a process group of its own.
      detached: true,
    });
    const daemon = new Daemon(this, child);
    this.daemons.push(daemon);
    this.#groups.add(daemon.pid);
    return daemon;
  }

  /**
   * Start a daemon and wait until its health file says that it is connected: to both chat services.
   * @param more Waits a scenario names for this one daemon, beside those of the machine.
   */
  async start(more: DaemonWaits = {}): Promise<Daemon> {
    const daemon = this.launch(this.entryArguments(more));
    await this.says(daemon, 'connected {slack: connected, discord: connected}');
    return daemon;
  }

  /**
   * The record of the health file once it reads as `line` (`said`) and names this daemon. A
   * health file can be that of an earlier daemon, which a kill left behind: only one that names
   * this process counts.
   * @param withinMs How long to wait; `WAIT_MS` unless a scenario waits for a try of the daemon.
   */
  says(daemon: Daemon, line: string, withinMs: number = WAIT_MS): Promise<Health> {
    return this.until(
      () => {
        const health = this.health();
        if (health?.pid === daemon.pid && said(health) === line) return health;
        assert.equal(
          daemon.exit,
          undefined,
          `the daemon ended before its file said: ${line}\n${this.report()}`,
        );
        return undefined;
      },
      `the health file to say: ${line}`,
      LOOK_EVERY_MS,
      withinMs,
    );
  }

  /** Tell a daemon to stop, as the service manager does, and wait for its end. */
  stop(daemon: Daemon, ms: number = WAIT_MS): Promise<Exit> {
    daemon.signal('SIGTERM');
    return daemon.exited(ms);
  }

  // --------------------------------------------------------------------------- what the machine holds

  /** What the health file says; undefined when there is none or it holds no health record. */
  health(): Health | undefined {
    return readHealth(this.files.health);
  }

  /**
   * What `doctor` says of the daemon of this machine at this moment: a row of the real checks
   * about the health file, run in this process on the home directory of the machine. The run is
   * given no service manager, no network and no real turn.
   * @param id The row: the one about the daemon unless given, or the one about its connection
   *   with one chat service (`health.slack`, `health.discord`).
   */
  async doctorOnDaemon(id: 'health' | 'health.slack' | 'health.discord' = 'health'): Promise<CheckResult> {
    const report = await runDoctor({
      home: this.home,
      base: { path: TEST_PATH, home: this.home, tmpdir: this.tmp },
      platform: process.platform,
      nodeVersion: process.versions.node,
      manifest: { oauth_config: { scopes: { bot: [] } } },
      sandbox: async () => ({ ok: true }),
      agentVersion: () => ({ pinned: '0.0.0', reported: async () => '0.0.0' }),
      isAlive: (pid) => processExists(pid),
      isProgram: () => true,
    });
    const row = report.checks.find((check) => check.id === id);
    assert.ok(row !== undefined, `the report has the row ${id}`);
    return row;
  }

  /** The text of the log; empty when there is none. */
  logText(): string {
    try {
      return readFileSync(this.files.log, 'utf8');
    } catch {
      return '';
    }
  }

  /** The lines of the log that are complete. Each is one JSON object, as the logger promises. */
  log(): LogLine[] {
    const text = this.logText();
    return text
      .slice(0, text.lastIndexOf('\n') + 1)
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as LogLine);
  }

  /** What the state file holds; undefined when there is none. It is replaced as a whole, never half written. */
  state(): Snapshot | undefined {
    let text: string;
    try {
      text = readFileSync(this.files.state, 'utf8');
    } catch {
      return undefined;
    }
    return JSON.parse(text) as Snapshot;
  }

  /** The record of the session that lives in a conversation; undefined while the state file holds none there. */
  sessionIn(channel: string): SessionRecord | undefined {
    const sessions = (this.state()?.sessions ?? []).filter((record) => record.thread.channel === channel);
    assert.ok(sessions.length <= 1, `the state file holds ${sessions.length} sessions in ${channel}`);
    return sessions[0];
  }

  /** The names in the state directory, sorted; empty when there is no such directory. */
  stateEntries(): string[] {
    try {
      return readdirSync(this.stateDir).sort();
    } catch {
      return [];
    }
  }

  // --------------------------------------------------------------------------- waiting

  /**
   * Wait for a fact: what `probe` returns once that is neither undefined nor false. What `probe`
   * throws ends the wait at once.
   * @param everyMs How often to look. A probe that reads the process table should look less often
   *   than the others: the reading takes a moment in which this process answers nobody.
   * @param withinMs How long to wait; `WAIT_MS` unless a scenario waits for a try of the daemon.
   * @throws after that time, with what the machine looked like then; and when the scenario is over.
   */
  async until<T>(
    probe: () => T | undefined | false,
    what: string,
    everyMs: number = LOOK_EVERY_MS,
    withinMs: number = WAIT_MS,
  ): Promise<T> {
    const deadline = Date.now() + withinMs;
    for (;;) {
      // A scenario that ran out of time is still waiting somewhere. It must not go on.
      this.#refuseWhenOver();
      const value = probe();
      if (value !== undefined && value !== false) return value;
      if (Date.now() > deadline) {
        throw new Error(`timed out after ${withinMs} ms waiting for ${what}\n${this.report()}`);
      }
      await pause(everyMs);
    }
  }

  /** What the machine looks like now, for a failure: its daemons, the end of its log and both conversations. */
  report(): string {
    const daemons = this.daemons.map((daemon) => {
      const how = daemon.exit === undefined ? 'running' : `ended with ${JSON.stringify(daemon.exit)}`;
      return `  daemon ${daemon.pid}: ${how}; error output: ${JSON.stringify(daemon.stderr)}`;
    });
    const { failures } = this.discord.fake;
    return [
      'the daemons:',
      ...(daemons.length === 0 ? ['  (none was started)'] : daemons),
      `the health file: ${JSON.stringify(this.health() ?? null)}`,
      'the end of the log:',
      ...this.logText()
        .trimEnd()
        .split('\n')
        .slice(-15)
        .map((line) => `  ${line}`),
      'what the bot posted on Slack:',
      this.slack.transcript(),
      'what the bot posted on Discord:',
      this.discord.transcript(),
      ...(failures.length === 0 ? [] : ['where the stand-in Discord itself failed:', ...failures]),
    ].join('\n');
  }

  // --------------------------------------------------------------------------- what is left

  /**
   * Remember the process groups of `rows`: they belong to this machine until they are gone.
   * @param table The process table the rows come from, which also tells the group of this process.
   */
  watch(rows: readonly ProcessRow[], table: readonly ProcessRow[]): void {
    const own = table.find((row) => row.pid === process.pid)?.pgid;
    for (const row of rows) if (row.pgid > 1 && row.pgid !== own) this.#groups.add(row.pgid);
  }

  /**
   * What is running of this machine at this moment: every process in a group that was seen below
   * one of its daemons (a daemon leads such a group itself), every process whose command line
   * names the root of the machine, and everything below one of these.
   */
  running(table: readonly ProcessRow[] = processTable()): ProcessRow[] {
    const own = new Set<ProcessRow>();
    for (const row of table) {
      if (!this.#groups.has(row.pgid) && !row.command.includes(this.root)) continue;
      own.add(row);
      for (const child of descendantsOf(row.pid, table)) own.add(child);
    }
    // Never this process, whatever names it: it is the one that looks.
    return table.filter((row) => own.has(row) && row.pid !== process.pid);
  }

  /**
   * End the machine: kill every process of it, close the stand-ins and remove the root. Can be
   * called more than once; only the first call does anything. A step that fails does not keep
   * the steps behind it from being taken.
   * @returns What was still there when everything should have been gone, what a daemon or a
   *   stand-in did that it must not do, and what could not be done, one line each.
   */
  async dispose(): Promise<string[]> {
    if (this.#over) return [];
    this.#over = true;
    const findings: string[] = [];
    const step = async (what: string, action: () => unknown): Promise<void> => {
      try {
        await action();
      } catch (error) {
        const why = error instanceof Error ? error.message.split('\n', 1)[0] : String(error);
        findings.push(`${this.root}: ${what} failed (${why})`);
      }
    };

    await step('ending its processes', async () => {
      // What runs below a daemon is noted while its parent still tells of it.
      for (const daemon of this.daemons) if (daemon.exit === undefined) daemon.descendants();
      const table = processTable();
      let left = this.running(table);
      killProcesses(left, table);
      const ended = await Promise.allSettled(this.daemons.map((daemon) => daemon.exited(10_000)));
      for (const [index, outcome] of ended.entries()) {
        if (outcome.status === 'rejected') {
          findings.push(`daemon ${this.daemons[index]?.pid} of ${this.root} could not be killed`);
        }
      }
      // A process that was killed is gone a moment later, and one that started meanwhile is killed too.
      if (left.length > 0) {
        for (let round = 0; round < 40; round += 1) {
          const now = processTable();
          left = this.running(now);
          if (left.length === 0) break;
          killProcesses(left, now);
          await pause(50);
        }
        if (left.length > 0) left = this.running();
      }
      for (const row of left) {
        findings.push(`process ${row.pid} of ${this.root} is still running: ${row.command.slice(0, 120)}`);
      }
    });
    for (const daemon of this.daemons) {
      if (daemon.stderr.includes('refused a connection')) {
        findings.push(`daemon ${daemon.pid} tried to leave the machine: ${daemon.stderr.trim()}`);
      }
    }
    await step('reading what its daemons sent to Discord', () => {
      for (const sent of this.discord.amiss()) findings.push(`a daemon of ${this.root} sent amiss: ${sent}`);
    });
    await step('closing the stand-in Slack', () => this.slack.fake.stop());
    await step('closing the stand-in Discord', () => this.discord.fake.stop());
    for (const failure of this.discord.fake.failures) {
      findings.push(`the stand-in Discord of ${this.root} failed inside itself: ${failure}`);
    }
    await step('closing the fake model', () => this.model.close());
    await step('looking for what the agent left outside the root', () => {
      // Where the agent keeps its scratch files when it is not told another place. The daemon told
      // it a place inside the root, so a directory here means that something was written outside.
      const shared = claudeScratchRoot();
      if (shared === undefined) return;
      const scratch = join(shared, claudeScratchName(this.project));
      if (!existsSync(scratch)) return;
      findings.push(`the agent left ${scratch} outside the root of the machine`);
      removeQuietly(scratch);
    });
    removeQuietly(this.root);
    if (existsSync(this.root)) findings.push(`${this.root} could not be removed`);
    return findings;
  }

  /**
   * End the machine at once and without waiting for anything, for a test process that was told
   * to end: every process of the machine is killed and the root is removed, as far as both can
   * be done on the spot. Nothing is reported, and nothing is thrown.
   */
  abandon(): void {
    this.#over = true;
    try {
      for (const daemon of this.daemons) if (daemon.exit === undefined) daemon.descendants();
      // A process that was killed is gone a moment later, and until then it can still write into
      // the root: the root is removed once none is left, or after twenty looks at the latest.
      const moment = new Int32Array(new SharedArrayBuffer(4));
      for (let round = 0; round < 20; round += 1) {
        const table = processTable();
        const left = this.running(table);
        if (left.length === 0) break;
        killProcesses(left, table);
        Atomics.wait(moment, 0, 0, 50);
      }
    } catch {
      // What could not be killed ends by itself: a daemon stops when this process is gone.
    }
    removeQuietly(this.root);
  }

  #refuseWhenOver(): void {
    if (this.#over) throw new Error('the scenario is over');
  }
}

// ----------------------------------------------------------------------------- the bench

/** The signals that end a test process from outside: an interrupt at the terminal, a runner that gives up. */
const ENDING: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

/** Everything the scenarios of one file start, and the account of what they left. */
export class Bench {
  readonly #machines: Machine[] = [];
  readonly #findings: string[] = [];

  constructor() {
    // Left to itself, a test process that is told to end is gone at once, and no hook of a
    // scenario runs. So the machines are ended first, as far as that takes no waiting, and then
    // the signal is let through to end this process as it would have.
    for (const signal of ENDING) {
      process.once(signal, () => {
        for (const machine of this.#machines) machine.abandon();
        process.kill(process.pid, signal);
      });
    }
  }

  /**
   * A machine for one scenario. It ends with the scenario, also with one that fails or runs out
   * of time: every process of it is killed and its directory removed.
   */
  async machine(t: TestContext, options: MachineOptions = {}): Promise<Machine> {
    const machine = await Machine.create(options);
    this.#machines.push(machine);
    t.after(async () => {
      this.#findings.push(...(await machine.dispose()));
    });
    return machine;
  }

  /**
   * For the `after` hook of the file: fails when a scenario left a process or a directory behind,
   * when a stand-in failed inside itself, when a daemon sent what a bridge must never send, and
   * when this process or a daemon tried to open a connection that leaves the machine.
   */
  async assertNothingLeft(): Promise<void> {
    for (const machine of this.#machines) this.#findings.push(...(await machine.dispose()));
    // One more look at everything at once, after the last scenario has ended.
    const table = processTable();
    for (const machine of this.#machines) {
      for (const row of machine.running(table)) {
        this.#findings.push(`process ${row.pid} of ${machine.root} is running: ${row.command.slice(0, 120)}`);
      }
      if (existsSync(machine.root)) this.#findings.push(`${machine.root} is still there`);
    }
    assert.deepEqual(
      this.#findings,
      [],
      'a scenario left something behind, a stand-in failed, or a daemon sent what it must not or tried to leave the machine',
    );
    assert.deepEqual(blockedConnections, [], 'the test process tried to leave the machine');
  }
}
