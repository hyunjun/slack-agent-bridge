/**
 * A deploy on a machine whose `config.json` holds the sections of both chat services
 * (`src/deploy.ts`).
 *
 * The way back, behind step 3: a deploy is refused, before anything is built or stopped, where
 * the release it would go back to cannot read such a file; and on a machine of one chat service
 * nothing is asked at all.
 *
 * The wait of step 8: the daemon of such a machine says in its health file what it says of each
 * chat service, and `state` is what the two come to (`wholeOf` of `src/health.ts`). A deploy
 * takes that daemon for one that is up only when the file says `connected`, which is both: it
 * waits while one chat service still starts, and goes back when one of them is not connected
 * after the time a new version gets, whatever the cause, also where the release before comes to
 * the same. Before it goes back it says in one line which chat service kept the new version
 * from being connected, with what the file says of it.
 *
 * Everything else about a deploy is held by `test/unit/deploy.test.ts`, which is left as it is.
 */

import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import type { CommandResult } from '../../src/adapters/service-launchd.ts';
import { bridgePaths } from '../../src/config.ts';
import {
  type DeployDeps,
  type DeployResult,
  deploy,
  HEALTH_POLL_MS,
  HEALTH_TIMEOUT_MS,
} from '../../src/deploy.ts';
import {
  type Health,
  type HealthWhy,
  healthFile,
  type ServiceHealth,
  wholeOf,
  writeHealth,
} from '../../src/health.ts';
import { bridgeVersion, writeRelease } from '../../src/release.ts';

/** A commit id of one repeated digit. */
const commit = (digit: string): string => digit.repeat(40);
const NEW = commit('a');
const OLD = commit('b');

const NODE = '/opt/node/bin/node';
const T0 = Date.UTC(2026, 5, 1);

/** No deploy here waits in real time. The limit ends a test that hangs. */
const LIMIT = { timeout: 60_000 };

/** The version of the package from which a release reads both sections, and one from before. */
const READS_BOTH = '0.1.0';
const BEFORE = '0.0.0';

const SLACK = { teamId: 'T0000000081', ownerUserId: 'U0000000082' };
const DISCORD = {
  guildId: '100000000000000801',
  channelId: '100000000000000802',
  ownerUserId: '100000000000000803',
  applicationId: '100000000000000804',
};

const shared = (): Record<string, unknown> => ({
  machine: { name: 'testbox' },
  defaults: { agent: 'claude', project: 'scratch' },
  projects: { scratch: { path: '~/scratch' } },
  agents: { claude: { model: 'a-model', region: 'us-east-1' } },
});

/** What `config.json` holds, by the chat services it names. */
const CONFIGS = {
  both: JSON.stringify({ ...shared(), slack: SLACK, discord: DISCORD }),
  slack: JSON.stringify({ ...shared(), slack: SLACK }),
  discord: JSON.stringify({ ...shared(), discord: DISCORD }),
  neither: JSON.stringify(shared()),
} as const;

/** The two lines of the refusal: what is wrong, with the version of the release, and the way on. */
const noWayBack = (version: string): string =>
  `배포하지 않습니다: 지금 릴리스(${version})는 Slack과 Discord 항목이 함께 있는 config.json을 읽지 못해, 새 릴리스가 연결되지 않으면 되돌아갈 수 없습니다.`;
const WAY_ON =
  'config.json에서 한 서비스의 항목을 잠시 빼고 배포한 다음, 그 항목을 다시 넣고 service restart를 실행해 주세요.';

/** What the health file of a daemon says of how it is doing: what stands in a record beside who wrote it and when. */
type Said = Pick<Health, 'state'> & Partial<Pick<Health, 'why' | 'services'>>;

/**
 * What a daemon of both chat services says: of each of them, and beside `state` what the two
 * come to, with the reason of the one that was lost last where both have failed.
 */
function saidOfBoth(slack: ServiceHealth, discord: ServiceHealth, lostLast?: HealthWhy): Said {
  const state = wholeOf([slack.state, discord.state]);
  return {
    state,
    ...(state === 'failed' && lostLast !== undefined ? { why: lostLast } : {}),
    services: { slack, discord },
  };
}

type Options = {
  /** The text of `config.json`; null leaves the file out. */
  config: string | null;
  /** The version of the package of the release `current` leads to; null: no release, no link. */
  current: string | null;
  /** The version of the package of the commit that is deployed. */
  deployed?: string;
  force?: boolean;
  /** Sessions at work, by their phases. */
  busy?: readonly string[];
  /**
   * What the daemon of the service says in its health file so many milliseconds after it was
   * started, whichever release it runs. Unless given, it says at once that it is connected,
   * and says nothing after that. `silent` is a daemon that never writes its health file.
   */
  daemon?: ((sinceStartMs: number) => Said) | 'silent';
};

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/**
 * One machine in a temporary directory: a home directory with a configuration and, where the
 * test says so, a current release; a working copy whose programs are scripted; and a service
 * that runs a scripted daemon, which says that it is connected as soon as it is started, unless
 * the test says what it says (`Options.daemon`).
 */
function machine(options: Options) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-deploy-both-')));
  roots.push(root);
  const home = join(root, 'home');
  const checkout = join(root, 'checkout');
  mkdirSync(home);
  mkdirSync(checkout);
  const { installDir, stateDir, configDir } = bridgePaths(home);
  const releases = join(installDir, 'releases');
  const current = join(installDir, 'current');
  const configFile = join(configDir, 'config.json');
  mkdirSync(configDir, { recursive: true });
  if (options.config !== null) writeFileSync(configFile, options.config);

  const packageOf = (version: string): string =>
    `${JSON.stringify({ name: 'slack-agent-bridge', version })}\n`;
  if (options.current !== null) {
    const dir = join(releases, OLD);
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), packageOf(options.current));
    writeFileSync(join(dir, 'src', 'cli.ts'), '// the command line of an earlier commit\n');
    writeRelease(dir, { sha: OLD, createdAt: '2026-01-01T00:00:00.000Z' });
    symlinkSync(`releases/${OLD}`, current);
  }
  if (options.busy !== undefined) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(stateDir, 'state.json'),
      JSON.stringify({
        schemaVersion: 1,
        claims: [],
        // The first stands in a conversation of Slack, the next in the machine channel of
        // Discord, and so on in turn.
        sessions: options.busy.map((phase, index) => ({
          id: `s-${index}`,
          thread:
            index % 2 === 0
              ? { channel: 'D0000000001', threadTs: `1700000000.00${index}100` }
              : { channel: DISCORD.channelId, threadTs: String(100000000000000900n + BigInt(index)) },
          agent: 'claude',
          cwd: '/home/user/agent-scratch',
          mode: 'ask',
          phase,
          title: `task ${index}`,
          waiting: [],
          createdAt: T0,
          activeAt: T0,
          processGroups: [],
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
        })),
        approvals: [],
        pendingPosts: [],
        values: [],
      }),
    );
  }

  /** Every program that was run, as its command and its first argument. */
  const ran: string[] = [];
  const lines: string[] = [];
  const serviceLog: string[] = [];
  let held = 0;
  let loaded = options.current !== null;
  let pid = 4000;
  let clock = T0;
  /** When the service was started last, on the clock of the machine. */
  let startedAt = T0;

  /** The daemon of the release `current` leads to writes its health file: what it says at this moment. */
  const daemonSays = (): void => {
    if (options.daemon === 'silent') return;
    const said: Said = options.daemon?.(clock - startedAt) ?? { state: 'connected' };
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeHealth(healthFile(stateDir), {
      pid,
      version: bridgeVersion(realpathSync(current)),
      startedAt: new Date(startedAt).toISOString(),
      state: said.state,
      updatedAt: new Date(clock).toISOString(),
      ...(said.why === undefined ? {} : { why: said.why }),
      ...(said.services === undefined ? {} : { services: said.services }),
    });
  };

  const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' });
  const deps: DeployDeps = {
    home,
    checkout,
    node: NODE,
    force: options.force ?? false,
    ciCheck: true,
    run: async (command, args, runOptions) => {
      ran.push(command === NODE ? 'doctor' : `${command} ${args[0]}`);
      if (command === 'git' && args[0] === 'rev-parse') return ok(`${NEW}\n`);
      if (command === 'git' && args[0] === 'status') return ok();
      if (command === 'gh') return ok(JSON.stringify([{ status: 'completed', conclusion: 'success' }]));
      if (command === 'git' && args[0] === 'archive') {
        const output = args.find((arg) => arg.startsWith('--output='))?.slice('--output='.length) ?? '';
        writeFileSync(output, 'the archive of the commit\n');
        return ok();
      }
      if (command === 'tar') {
        const into = args[args.indexOf('-C') + 1] ?? '';
        mkdirSync(join(into, 'src'), { recursive: true });
        writeFileSync(join(into, 'package.json'), packageOf(options.deployed ?? READS_BOTH));
        writeFileSync(join(into, 'src', 'cli.ts'), '// the command line\n');
        return ok();
      }
      if (command === 'npm') {
        mkdirSync(join(runOptions?.cwd ?? '', 'node_modules'), { recursive: true });
        return ok();
      }
      if (command === NODE) return ok('✔ 설정 파일\n');
      return { code: 127, stdout: '', stderr: '' };
    },
    checks: async () => ({ ok: false, problem: 'unreachable' }),
    service: {
      loaded: async () => {
        serviceLog.push('loaded');
        return loaded;
      },
      stop: async () => {
        serviceLog.push('stop');
        loaded = false;
      },
      start: async () => {
        serviceLog.push('start');
        loaded = true;
        pid += 1;
        startedAt = clock;
        daemonSays();
      },
    },
    isAlive: (candidate) => loaded && candidate === pid,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      // A daemon that says something else as time passes has written it by now.
      if (loaded && options.daemon !== undefined) daemonSays();
    },
    say: (line) => {
      lines.push(line);
    },
    hold: () => {
      held += 1;
      return () => {};
    },
  };

  return {
    root,
    home,
    releases,
    current,
    configFile,
    stateDir,
    ran,
    lines,
    serviceLog,
    held: (): number => held,
    isLoaded: (): boolean => loaded,
    /** How long the deploy has waited so far, on the clock of the machine. */
    waited: (): number => clock - T0,
    deps,
    /** Everything below the home directory, each file with its content: what a deploy may not have changed. */
    snapshot(): Record<string, string> {
      const files: Record<string, string> = {};
      const walk = (dir: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const path = join(dir, entry.name);
          if (entry.isSymbolicLink()) files[path.slice(home.length)] = `-> ${readlinkSync(path)}`;
          else if (entry.isDirectory()) walk(path);
          else files[path.slice(home.length)] = readFileSync(path, 'utf8');
        }
      };
      walk(home);
      return files;
    },
  };
}

const REFUSED: DeployResult = { outcome: 'refused', reason: 'way_back' };

describe('deploy on a machine whose configuration holds both chat services', () => {
  it(
    'is refused where the release it would go back to cannot read such a configuration: in two lines, what is wrong with the version of that release and the way on, before anything is built or stopped, and with nothing changed',
    LIMIT,
    async () => {
      const m = machine({ config: CONFIGS.both, current: BEFORE });
      const before = m.snapshot();

      assert.deepEqual(await deploy(m.deps), REFUSED);

      assert.deepEqual(m.lines.slice(-2), [noWayBack(`${BEFORE}+bbbbbbb`), WAY_ON]);
      assert.deepEqual(m.lines.slice(0, -2), [
        '배포할 커밋을 확인합니다.',
        'GitHub에 커밋 aaaaaaa의 CI 결과를 묻습니다.',
        '작업 중인 세션이 있는지 확인합니다.',
      ]);
      // Nothing was built, nothing was asked of the service, and nothing holds the deploy.
      assert.deepEqual(m.ran, ['git rev-parse', 'git status', 'gh run']);
      assert.deepEqual(m.serviceLog, []);
      assert.equal(m.held(), 0);
      assert.equal(m.isLoaded(), true, 'the daemon that runs goes on running');
      assert.deepEqual(m.snapshot(), before);
      assert.deepEqual(readdirSync(m.releases), [OLD]);
      // A line names versions and file names, and no path of the machine.
      for (const line of m.lines) assert.equal(line.includes(m.root), false, line);
    },
  );

  it(
    'is refused with force as without: the way back is no matter of the sessions that are at work',
    LIMIT,
    async () => {
      const m = machine({ config: CONFIGS.both, current: BEFORE, force: true, busy: ['running'] });
      assert.deepEqual(await deploy(m.deps), REFUSED);
      assert.deepEqual(m.lines.slice(-2), [noWayBack(`${BEFORE}+bbbbbbb`), WAY_ON]);
      assert.deepEqual(m.serviceLog, []);
    },
  );

  it(
    'is refused behind the look at the sessions: a deploy that sessions at work refuse is refused over them first',
    LIMIT,
    async () => {
      const m = machine({ config: CONFIGS.both, current: BEFORE, busy: ['running'] });
      assert.deepEqual(await deploy(m.deps), { outcome: 'refused', reason: 'busy' });
      assert.equal(m.lines.includes(WAY_ON), false);
    },
  );

  it(
    'is refused where the configuration breaks a rule as well: what counts is that the file holds both sections',
    LIMIT,
    async () => {
      const broken = JSON.stringify({ ...shared(), slack: {}, discord: null, extra: true });
      const m = machine({ config: broken, current: BEFORE });
      assert.deepEqual(await deploy(m.deps), REFUSED);
    },
  );

  it(
    'is refused where the release it would go back to gives itself no version that can be told: one before the first that reads both, one that is no three numbers, one without a package',
    LIMIT,
    async () => {
      for (const version of ['0.0.9', '0.1.0-rc.1', 'latest']) {
        const m = machine({ config: CONFIGS.both, current: version });
        assert.deepEqual(await deploy(m.deps), REFUSED, version);
        assert.equal(m.lines.at(-2), noWayBack(`${version}+bbbbbbb`), version);
      }
      const m = machine({ config: CONFIGS.both, current: READS_BOTH });
      rmSync(join(m.releases, OLD, 'package.json'));
      assert.deepEqual(await deploy(m.deps), REFUSED);
      assert.equal(m.lines.at(-2), noWayBack('0.0.0+bbbbbbb'));
    },
  );

  it(
    'goes on where the release it would go back to reads both: the deploy is made, and the service runs the new release',
    LIMIT,
    async () => {
      for (const version of [READS_BOTH, '0.1.1', '0.2.0', '1.0.0']) {
        const m = machine({ config: CONFIGS.both, current: version });
        assert.deepEqual(
          await deploy(m.deps),
          { outcome: 'deployed', sha: NEW, version: `${READS_BOTH}+aaaaaaa`, started: true },
          version,
        );
        assert.equal(readlinkSync(m.current), `releases/${NEW}`, version);
        assert.deepEqual(m.serviceLog, ['loaded', 'stop', 'start'], version);
        assert.equal(m.lines.includes(WAY_ON), false, version);
      }
    },
  );

  it(
    'goes on where there is nothing to go back to: no current release, or a link that leads nowhere',
    LIMIT,
    async () => {
      const first = machine({ config: CONFIGS.both, current: null });
      assert.equal((await deploy(first.deps)).outcome, 'deployed');
      assert.equal(readlinkSync(first.current), `releases/${NEW}`);

      const dangling = machine({ config: CONFIGS.both, current: null });
      mkdirSync(dirname(dangling.current), { recursive: true });
      symlinkSync('releases/nowhere', dangling.current);
      assert.equal((await deploy(dangling.deps)).outcome, 'deployed');
      assert.equal(dangling.lines.includes(WAY_ON), false);
    },
  );

  it(
    'leaves a current that is no link to the step that finds it, which changes nothing and says so',
    LIMIT,
    async () => {
      const m = machine({ config: CONFIGS.both, current: null });
      mkdirSync(m.current, { recursive: true });
      writeFileSync(join(m.current, 'package.json'), JSON.stringify({ version: BEFORE }));
      assert.deepEqual(await deploy(m.deps), { outcome: 'failed', reason: 'unhealthy' });
      assert.equal(m.lines.includes(WAY_ON), false);
      assert.ok(m.lines.includes('current가 링크가 아니어서 바꾸지 않고 되돌립니다.'));
    },
  );
});

describe('deploy on a machine of both chat services, waiting for the daemon of the new release', () => {
  const DEPLOYED: DeployResult = {
    outcome: 'deployed',
    sha: NEW,
    version: `${READS_BOTH}+aaaaaaa`,
    started: true,
  };
  const WENT_BACK: DeployResult = { outcome: 'rolled_back', sha: NEW, healthy: false };

  const CONNECTED: ServiceHealth = { state: 'connected' };
  /** Why a chat service failed whose token is taken no longer: at its start, and while it ran. */
  const REFUSED: HealthWhy = {
    kind: 'refused',
    reason: 'token_refused',
    sentence: 'Discord refused the bot token: give the bridge a valid one',
  };
  const ENDED: HealthWhy = { kind: 'ended', reason: 'token_refused' };

  /** What the way back says first and last where neither release came up. */
  const NEVER_UP = `새 버전이 ${HEALTH_TIMEOUT_MS / 1000}초 안에 연결되지 않아 되돌립니다.`;
  const BACK_DOWN = `되돌렸지만 이전 버전(${READS_BOTH}+bbbbbbb)이 연결되지 않았습니다.`;
  /** The line in front of them that names each chat service the new version did not connect to. */
  const notConnected = (services: string): string =>
    `새 버전이 연결하지 못한 채팅 서비스가 있습니다. ${services}.`;
  const START = `서비스를 시작하고 새 버전이 연결되기를 최대 ${HEALTH_TIMEOUT_MS / 1000}초 기다립니다.`;

  it(
    'waits for both: while the health file says that one chat service is connected and the other still starts, the daemon is not up, and the deploy is made once the file says that the daemon is connected, which is both',
    LIMIT,
    async () => {
      const starting: ServiceHealth = { state: 'starting' };
      const second = 30 * HEALTH_POLL_MS;
      const orders: readonly (readonly [first: string, daemon: (ms: number) => Said])[] = [
        ['Slack', (ms) => saidOfBoth(CONNECTED, ms < second ? starting : CONNECTED)],
        ['Discord', (ms) => saidOfBoth(ms < second ? starting : CONNECTED, CONNECTED)],
      ];
      for (const [first, daemon] of orders) {
        assert.equal(daemon(0).state, 'starting', `${first} first: the two come to a daemon that starts`);
        const m = machine({ config: CONFIGS.both, current: READS_BOTH, daemon });
        assert.deepEqual(await deploy(m.deps), DEPLOYED, first);
        // It looked every second, and took none of its looks at a daemon with one chat service
        // for a daemon that is up.
        assert.equal(m.waited(), second, first);
        assert.equal(readlinkSync(m.current), `releases/${NEW}`, first);
        assert.deepEqual(m.serviceLog, ['loaded', 'stop', 'start'], first);
        assert.equal(m.lines.at(-1), `배포했습니다: ${READS_BOTH}+aaaaaaa.`, first);
      }
    },
  );

  it(
    'goes back while one chat service is failed for a cause no release mends: the daemon of the new release says for all of its time that it is not connected, with one chat service connected and the other failed, and so does the daemon of the release before when it is started again, so the machine is as it was and the deploy says that the release before is not connected',
    LIMIT,
    async () => {
      const m = machine({
        config: CONFIGS.both,
        current: READS_BOTH,
        daemon: () => saidOfBoth(CONNECTED, { state: 'failed', why: REFUSED }),
      });

      assert.deepEqual(await deploy(m.deps), WENT_BACK);

      assert.equal(readlinkSync(m.current), `releases/${OLD}`);
      assert.deepEqual(m.serviceLog, ['loaded', 'stop', 'start', 'stop', 'start']);
      assert.equal(m.isLoaded(), true, 'the release before runs again');
      // Each of the two releases got the time a new version gets.
      assert.equal(m.waited(), 2 * HEALTH_TIMEOUT_MS);
      // Before it goes back, the deploy names the chat service the new version did not connect to.
      assert.deepEqual(m.lines.slice(-4), [
        `서비스를 시작하고 새 버전이 연결되기를 최대 ${HEALTH_TIMEOUT_MS / 1000}초 기다립니다.`,
        notConnected('Discord: 실패 (token_refused)'),
        NEVER_UP,
        BACK_DOWN,
      ]);
    },
  );

  it(
    'takes a daemon of both for one that is up only when its health file says that it is connected: whatever else the file says of the two, the deploy goes back when the time of the new version is over',
    LIMIT,
    async () => {
      const notUp: readonly (readonly [what: string, said: Said])[] = [
        [
          'one is disconnected while the other is connected',
          saidOfBoth({ state: 'disconnected' }, CONNECTED),
        ],
        [
          'one cannot be reached',
          saidOfBoth(CONNECTED, { state: 'disconnected', why: { kind: 'unreachable' } }),
        ],
        [
          'one waits for session starts for longer than a new version gets',
          saidOfBoth(CONNECTED, {
            state: 'starting',
            why: { kind: 'session_starts', until: new Date(T0 + 2 * HEALTH_TIMEOUT_MS).toISOString() },
          }),
        ],
        ['one was set aside at its start, and says no reason', saidOfBoth({ state: 'failed' }, CONNECTED)],
        ['one ended for good while it ran', saidOfBoth(CONNECTED, { state: 'failed', why: ENDED })],
        ['both failed', saidOfBoth({ state: 'failed' }, { state: 'failed', why: ENDED }, ENDED)],
        ['both stop', saidOfBoth({ state: 'stopping' }, { state: 'stopping' })],
      ];
      for (const [what, said] of notUp) {
        assert.notEqual(said.state, 'connected', what);
        const m = machine({ config: CONFIGS.both, current: READS_BOTH, daemon: () => said });
        assert.deepEqual(await deploy(m.deps), WENT_BACK, what);
        assert.equal(readlinkSync(m.current), `releases/${OLD}`, what);
        assert.deepEqual(m.lines.slice(-2), [NEVER_UP, BACK_DOWN], what);
      }

      // The one record that says that the daemon is up: both are connected.
      const up = saidOfBoth(CONNECTED, CONNECTED);
      assert.equal(up.state, 'connected');
      const m = machine({ config: CONFIGS.both, current: READS_BOTH, daemon: () => up });
      assert.deepEqual(await deploy(m.deps), DEPLOYED);
      assert.equal(m.waited(), 0, 'a daemon that is connected to both at once is not waited for');
    },
  );

  it(
    'names, before it goes back, each chat service the health file of the new version does not say is connected, with what the file says of it and, beside a failure, the word of its reason: in one line, in front of the line that says that the deploy goes back',
    LIMIT,
    async () => {
      const refusedAgain: ServiceHealth = {
        state: 'failed',
        why: REFUSED,
        retryAt: new Date(T0 + 30_000).toISOString(),
      };
      const rows: readonly (readonly [said: Said, names: string])[] = [
        [saidOfBoth({ state: 'disconnected' }, CONNECTED), 'Slack: 연결 끊김'],
        [
          saidOfBoth(CONNECTED, { state: 'disconnected', why: { kind: 'unreachable' } }),
          'Discord: 연결 끊김',
        ],
        [
          saidOfBoth(CONNECTED, {
            state: 'starting',
            why: { kind: 'session_starts', until: new Date(T0 + 2 * HEALTH_TIMEOUT_MS).toISOString() },
          }),
          'Discord: 시작하는 중',
        ],
        [saidOfBoth({ state: 'failed' }, CONNECTED), 'Slack: 실패'],
        [saidOfBoth(CONNECTED, { state: 'failed', why: ENDED }), 'Discord: 실패 (token_refused)'],
        // When the daemon tries the chat service again is not the deploy's to say: the doctor says it.
        [saidOfBoth(CONNECTED, refusedAgain), 'Discord: 실패 (token_refused)'],
        [
          saidOfBoth({ state: 'failed', why: { kind: 'ended', reason: 'app_token_refused' } }, CONNECTED),
          'Slack: 실패 (app_token_refused)',
        ],
        [
          saidOfBoth({ state: 'failed' }, { state: 'failed', why: ENDED }, ENDED),
          'Slack: 실패, Discord: 실패 (token_refused)',
        ],
        [saidOfBoth({ state: 'stopping' }, { state: 'stopping' }), 'Slack: 멈추는 중, Discord: 멈추는 중'],
        [
          saidOfBoth({ state: 'starting' }, { state: 'disconnected' }),
          'Slack: 시작하는 중, Discord: 연결 끊김',
        ],
        // The word of a reason stands beside a failure alone: beside any other state it is not said.
        [
          saidOfBoth(CONNECTED, { state: 'disconnected', why: { kind: 'ended', reason: 'token_refused' } }),
          'Discord: 연결 끊김',
        ],
        // A reason that is no plain word is not repeated, and a chat service of a name the deploy
        // does not know is named as the file names it.
        [
          saidOfBoth(CONNECTED, { state: 'failed', why: { kind: 'ended', reason: 'Token Refused\n!' } }),
          'Discord: 실패',
        ],
        [
          { state: 'disconnected', services: { slack: CONNECTED, another_chat: { state: 'failed' } } },
          'another_chat: 실패',
        ],
      ];
      for (const [said, names] of rows) {
        const m = machine({ config: CONFIGS.both, current: READS_BOTH, daemon: () => said });
        assert.deepEqual(await deploy(m.deps), WENT_BACK, names);
        assert.deepEqual(m.lines.slice(-4), [START, notConnected(names), NEVER_UP, BACK_DOWN], names);
      }
    },
  );

  it(
    'names no chat service where the health file tells of none that is not connected: a record that does not speak of each chat service, one in which each is connected while the daemon is not up, the record of another version, and no record at all',
    LIMIT,
    async () => {
      const silent: readonly (readonly [what: string, said: Said])[] = [
        ['a daemon that knows one chat service, and is not connected', { state: 'disconnected' }],
        ['a daemon that knows one chat service, and failed', { state: 'failed', why: ENDED }],
        [
          'a record in which each chat service is connected and the daemon is not',
          { state: 'starting', services: { slack: CONNECTED, discord: CONNECTED } },
        ],
      ];
      for (const [what, said] of silent) {
        const m = machine({ config: CONFIGS.both, current: READS_BOTH, daemon: () => said });
        assert.deepEqual(await deploy(m.deps), WENT_BACK, what);
        assert.deepEqual(m.lines.slice(-3), [START, NEVER_UP, BACK_DOWN], what);
      }

      // The daemon of the new version never writes: what stands in the file is what another
      // daemon left, and says nothing of the new version.
      for (const left of [true, false]) {
        const m = machine({ config: CONFIGS.both, current: READS_BOTH, daemon: 'silent' });
        if (left) {
          mkdirSync(m.stateDir, { recursive: true, mode: 0o700 });
          writeHealth(healthFile(m.stateDir), {
            pid: 3999,
            version: `${READS_BOTH}+bbbbbbb`,
            startedAt: new Date(T0).toISOString(),
            state: 'disconnected',
            updatedAt: new Date(T0).toISOString(),
            services: { slack: CONNECTED, discord: { state: 'failed', why: ENDED } },
          });
        }
        const result = await deploy(m.deps);
        assert.equal(result.outcome, 'rolled_back', String(left));
        assert.equal(
          m.lines.some((line) => line.includes('연결하지 못한 채팅 서비스')),
          false,
          `a record ${left ? 'of another version' : 'that is not there'} named a chat service`,
        );
        assert.deepEqual(m.lines.slice(m.lines.indexOf(START), m.lines.indexOf(START) + 2), [
          START,
          NEVER_UP,
        ]);
      }
    },
  );

  it(
    'counts the sessions of both chat services that are at work, and is refused over them before anything is built or stopped',
    LIMIT,
    async () => {
      const m = machine({ config: CONFIGS.both, current: READS_BOTH, busy: ['running', 'waiting_approval'] });
      assert.deepEqual(await deploy(m.deps), { outcome: 'refused', reason: 'busy' });
      assert.equal(m.lines.at(-1), '배포하지 않습니다: 작업 중인 세션이 2개 있습니다.');
      assert.deepEqual(m.serviceLog, []);
      assert.deepEqual(readdirSync(m.releases), [OLD]);
    },
  );
});

describe('deploy on a machine of one chat service, beside the way back of a machine of both', () => {
  it(
    'asks nothing new, whatever release it would go back to: the deploy is made as it was, in the same lines, with the same programs and the same questions to the service',
    LIMIT,
    async () => {
      const configurations: readonly (readonly [what: string, config: string | null])[] = [
        ['a configuration of Slack', CONFIGS.slack],
        ['a configuration of Discord', CONFIGS.discord],
        ['a configuration that names neither', CONFIGS.neither],
        ['no configuration', null],
        ['what is no JSON', '{ "slack": {}, "discord": '],
        ['a list', JSON.stringify([{ slack: SLACK, discord: DISCORD }])],
        ['the sections one level down', JSON.stringify({ machine: { slack: SLACK, discord: DISCORD } })],
      ];
      for (const [what, config] of configurations) {
        for (const version of [BEFORE, READS_BOTH]) {
          const m = machine({ config, current: version });
          assert.deepEqual(
            await deploy(m.deps),
            { outcome: 'deployed', sha: NEW, version: `${READS_BOTH}+aaaaaaa`, started: true },
            `${what}, ${version}`,
          );
          assert.deepEqual(
            m.lines,
            [
              '배포할 커밋을 확인합니다.',
              'GitHub에 커밋 aaaaaaa의 CI 결과를 묻습니다.',
              '작업 중인 세션이 있는지 확인합니다.',
              '릴리스를 만듭니다: aaaaaaa.',
              '새 릴리스의 doctor를 실행합니다.',
              '서비스를 멈춥니다.',
              '새 릴리스로 전환합니다.',
              '서비스를 시작하고 새 버전이 연결되기를 최대 90초 기다립니다.',
              '오래된 릴리스를 정리합니다.',
              `배포했습니다: ${READS_BOTH}+aaaaaaa.`,
            ],
            `${what}, ${version}`,
          );
          assert.deepEqual(
            m.ran,
            ['git rev-parse', 'git status', 'gh run', 'git archive', 'tar -xf', 'npm ci', 'doctor'],
            `${what}, ${version}`,
          );
          assert.deepEqual(m.serviceLog, ['loaded', 'stop', 'start'], `${what}, ${version}`);
          if (config !== null) {
            assert.equal(readFileSync(m.configFile, 'utf8'), config, `${what}: the file is as it was`);
          } else {
            assert.equal(existsSync(m.configFile), false, what);
          }
        }
      }
    },
  );
});
