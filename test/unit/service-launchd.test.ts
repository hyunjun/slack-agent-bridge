import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  type CommandResult,
  createLaunchdService,
  EXIT_TIMEOUT_SEC,
  installedProgram,
  LaunchdError,
  type LaunchdVerb,
  launchdPlist,
  plistPath,
  SERVICE_POLL_MS,
  type ServiceSpec,
  START_ATTEMPTS,
  STOP_WAIT_MS,
  THROTTLE_SEC,
} from '../../src/adapters/service-launchd.ts';

const spec = (fields: Partial<ServiceSpec> = {}): ServiceSpec => ({
  label: 'slack-agent-bridge',
  node: '/opt/node/bin/node',
  entry: '/home/user/.local/share/slack-agent-bridge/current/src/cli.ts',
  args: ['run'],
  workingDirectory: '/home/user/.local/share/slack-agent-bridge/current',
  home: '/home/user',
  path: '/opt/node/bin:/usr/bin:/bin',
  outputDir: '/home/user/.local/state/slack-agent-bridge/logs',
  ...fields,
});

/** The character a file can begin with to say how it is encoded. Written by its number: it cannot be seen. */
const BYTE_ORDER_MARK = String.fromCharCode(0xfeff);

/** One half of a pair of code units that only together are a character. */
const HALF_PAIR = String.fromCharCode(0xd800);

/** The value that follows a key in a property list, as written. */
const plistValue = (plist: string, key: string): string | undefined =>
  new RegExp(`<key>${key}</key>\\s*<(?:string|integer)>([^<]*)</(?:string|integer)>`).exec(plist)?.[1];

/**
 * Whether what was thrown is a failure of the service that names this verb and this exit status,
 * with these words in its message.
 */
const failure =
  (verb: LaunchdVerb, code: number | undefined, words: RegExp) =>
  (error: unknown): boolean =>
    error instanceof LaunchdError &&
    error.name === 'LaunchdError' &&
    error.verb === verb &&
    error.code === code &&
    words.test(error.message);

describe('launchdPlist', () => {
  it('starts the daemon with its entry file and arguments, at load and after every exit', () => {
    const plist = launchdPlist(spec());
    assert.ok(plist.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n'));
    assert.match(
      plist,
      /<key>ProgramArguments<\/key>\s*<array>\s*<string>\/opt\/node\/bin\/node<\/string>\s*<string>\/home\/user\/\.local\/share\/slack-agent-bridge\/current\/src\/cli\.ts<\/string>\s*<string>run<\/string>\s*<\/array>/,
    );
    assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
    assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/);
    assert.equal(plistValue(plist, 'Label'), 'slack-agent-bridge');
    assert.equal(plistValue(plist, 'ThrottleInterval'), String(THROTTLE_SEC));
    assert.equal(plistValue(plist, 'ExitTimeOut'), String(EXIT_TIMEOUT_SEC));
    assert.equal(plistValue(plist, 'WorkingDirectory'), '/home/user/.local/share/slack-agent-bridge/current');
  });

  it('gives the daemon exactly PATH, HOME and LANG, and files only the owner can read', () => {
    const plist = launchdPlist(spec());
    const environment = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(plist)?.[1] ?? '';
    assert.deepEqual(
      [...environment.matchAll(/<key>([^<]+)<\/key>\s*<string>([^<]*)<\/string>/g)].map((match) => [
        match[1],
        match[2],
      ]),
      [
        ['PATH', '/opt/node/bin:/usr/bin:/bin'],
        ['HOME', '/home/user'],
        ['LANG', 'en_US.UTF-8'],
      ],
    );
    assert.equal(plistValue(plist, 'Umask'), '63');
    assert.equal(plistValue(launchdPlist(spec({ lang: 'ko_KR.UTF-8' })), 'LANG'), 'ko_KR.UTF-8');
  });

  it('sends what the daemon prints outside its log to files in the output directory', () => {
    const plist = launchdPlist(spec());
    assert.equal(
      plistValue(plist, 'StandardOutPath'),
      '/home/user/.local/state/slack-agent-bridge/logs/daemon.out.log',
    );
    assert.equal(
      plistValue(plist, 'StandardErrorPath'),
      '/home/user/.local/state/slack-agent-bridge/logs/daemon.err.log',
    );
  });

  it('writes every value as text, so a path or an argument cannot add a key', () => {
    const plist = launchdPlist(
      spec({
        entry: '/tmp/a&b/<key>KeepAlive</key>/cli.ts',
        args: ['run', '</string><key>UserName</key><string>root', `it's "quoted"`],
      }),
    );
    assert.ok(plist.includes('<string>/tmp/a&amp;b/&lt;key&gt;KeepAlive&lt;/key&gt;/cli.ts</string>'));
    assert.ok(
      plist.includes('<string>&lt;/string&gt;&lt;key&gt;UserName&lt;/key&gt;&lt;string&gt;root</string>'),
    );
    assert.ok(plist.includes('<string>it&apos;s &quot;quoted&quot;</string>'));
    assert.equal((plist.match(/<key>/g) ?? []).length, 14, 'no key was added');
  });

  it('refuses a definition that launchd would misread', () => {
    const bad: readonly (readonly [Partial<ServiceSpec>, RegExp])[] = [
      [{ label: '' }, /service label/],
      [{ label: 'has space' }, /service label/],
      [{ label: '../evil' }, /service label/],
      [{ node: 'node' }, /node binary must be an absolute path/],
      [{ entry: 'src/cli.ts' }, /entry file must be an absolute path/],
      [{ workingDirectory: '.' }, /working directory must be an absolute path/],
      [{ home: '~' }, /home directory must be an absolute path/],
      [{ outputDir: 'logs' }, /output directory must be an absolute path/],
      [{ path: '' }, /PATH must not be empty/],
      [{ path: '/usr/bin:bin' }, /every entry of PATH must be an absolute path/],
      [{ path: '/usr/bin:' }, /every entry of PATH must be an absolute path/],
      [{ entry: '/tmp/a\nb/cli.ts' }, /entry file must not hold control characters/],
      [{ args: ['run', ''] }, /an argument must not be empty/],
      [{ args: ['run\u0000'] }, /an argument must not hold control characters/],
      [{ lang: '' }, /LANG must not be empty/],
      [{ lang: 'ko_KR\tUTF-8' }, /LANG must not hold control characters/],
      [{ path: `/usr/bin:/opt/${String.fromCharCode(0x9b)}/bin` }, /PATH must not hold control characters/],
      // The system drops a byte order mark in front of a value when it reads the list.
      [{ lang: `${BYTE_ORDER_MARK}en_US.UTF-8` }, /LANG must be text that is read back as it is written/],
      [{ args: [BYTE_ORDER_MARK] }, /an argument must be text that is read back as it is written/],
      // Half of a surrogate pair cannot be written into a file: another character takes its place.
      [{ entry: `/tmp/a${HALF_PAIR}/cli.ts` }, /entry file must be text that is read back as it is written/],
      [{ path: `/usr/bin:/opt/${HALF_PAIR}` }, /PATH must be text that is read back as it is written/],
      [{ args: ['run', 7 as never] }, /an argument must not be empty/],
      [{ args: 'run' as never, node: undefined as never }, /node binary must be an absolute path/],
      // A text would be taken letter by letter, and what is nothing at all cannot be gone through.
      [{ args: 'run' as never }, /^the arguments must be a list$/],
      [{ args: undefined as never }, /^the arguments must be a list$/],
      [{ args: { 0: 'run', length: 1 } as never }, /^the arguments must be a list$/],
    ];
    // Each is a failure of the definition: no launchctl was run, so there is no exit status.
    for (const [fields, words] of bad) {
      assert.throws(() => launchdPlist(spec(fields)), failure('plist', undefined, words));
    }
  });

  it('is read back by the system exactly as it was given', {
    skip: process.platform === 'darwin' ? false : 'plutil exists on macOS only',
  }, () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-plist-')));
    try {
      const given = spec({
        entry: '/tmp/a&b/<key>KeepAlive</key>/it\'s "here"/cli.ts',
        args: [
          'run',
          `it's <odd> & "quoted"`,
          '</string><key>UserName</key><string>root',
          ']]>',
          '&amp;lt;',
          '  spaces at both ends  ',
          `a byte order mark that is not in front: a${BYTE_ORDER_MARK}b`,
          `a line separator ${String.fromCharCode(0x2028)}, the last character of the plane ${String.fromCharCode(0xffff)}, one beyond it ${String.fromCodePoint(0x1f600)}`,
          '한글 경로',
        ],
        path: '/opt/node/bin:/usr/bin:/bin:/Users/you/my tools/<bin>',
        lang: 'ko_KR.UTF-8',
      });
      const file = join(dir, 'service.plist');
      writeFileSync(file, launchdPlist(given));
      const env = { PATH: '/usr/bin:/bin', LANG: 'C' };
      assert.match(execFileSync('/usr/bin/plutil', ['-lint', file], { encoding: 'utf8', env }), /OK/);
      const read: unknown = JSON.parse(
        execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8', env }),
      );
      assert.deepEqual(read, {
        Label: given.label,
        ProgramArguments: [given.node, given.entry, ...given.args],
        WorkingDirectory: given.workingDirectory,
        EnvironmentVariables: { PATH: given.path, HOME: given.home, LANG: 'ko_KR.UTF-8' },
        RunAtLoad: true,
        KeepAlive: true,
        ThrottleInterval: THROTTLE_SEC,
        ExitTimeOut: EXIT_TIMEOUT_SEC,
        Umask: 0o077,
        StandardOutPath: `${given.outputDir}/daemon.out.log`,
        StandardErrorPath: `${given.outputDir}/daemon.err.log`,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('plistPath', () => {
  it('is the launch agent file of the label in the account', () => {
    assert.equal(
      plistPath('/home/user', 'slack-agent-bridge'),
      '/home/user/Library/LaunchAgents/slack-agent-bridge.plist',
    );
    assert.throws(() => plistPath('/home/user', '../x'), failure('plist', undefined, /service label/));
  });
});

describe('LaunchdError', () => {
  it('is an error that names the verb and the exit status, and keeps its message', () => {
    const error = new LaunchdError('launchd did not load the service', 'bootstrap', 5);
    assert.ok(error instanceof Error);
    assert.equal(error.name, 'LaunchdError');
    assert.equal(error.message, 'launchd did not load the service');
    assert.deepEqual([error.verb, error.code, error.cause], ['bootstrap', 5, undefined]);
  });

  it('has an exit status that is a whole number, or none', () => {
    const codes: readonly (readonly [unknown, number | undefined])[] = [
      [0, 0],
      [113, 113],
      [-1, -1],
      [undefined, undefined],
      [1.5, undefined],
      [Number.NaN, undefined],
      [Number.POSITIVE_INFINITY, undefined],
      [2 ** 60, undefined],
      ['5', undefined],
      [null, undefined],
    ];
    for (const [given, kept] of codes) {
      assert.equal(new LaunchdError('a failure', 'print', given as never).code, kept, String(given));
    }
    assert.equal(new LaunchdError('a failure', 'plist').code, undefined);
  });

  it('carries the error of the system behind it as its cause', () => {
    const cause = new Error('the system said no');
    assert.equal(new LaunchdError('a failure', 'plist', undefined, { cause }).cause, cause);
  });
});

describe('createLaunchdService', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  const PRINT_RUNNING = [
    'gui/501/slack-agent-bridge = {',
    '\tstate = running',
    '\tpid = 4242',
    '\tlast exit code = 0',
    '}',
  ].join('\n');
  const PRINT_WAITING = [
    'gui/501/slack-agent-bridge = {',
    '\tstate = waiting',
    '\tlast exit code = 78: EX_CONFIG',
    '}',
  ].join('\n');
  /** A service launchd is letting go of: its daemon was told to stop and is not gone yet. */
  const PRINT_STOPPING = 'gui/501/slack-agent-bridge = {\n\tstate = SIGTERMed\n\tpid = 4242\n}';

  const setup = (answers: (args: readonly string[]) => Partial<CommandResult>) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-launchd-')));
    roots.push(home);
    const calls: string[] = [];
    /** How long the service waited each time it looked again; no real time passes. */
    const naps: number[] = [];
    const service = createLaunchdService({
      uid: 501,
      home,
      run: async (command, args) => {
        calls.push([command, ...args].join(' '));
        return { code: 0, stdout: '', stderr: '', ...answers(args) };
      },
      sleep: async (ms) => {
        naps.push(ms);
      },
    });
    const forHome = spec({ home, outputDir: join(home, 'state', 'logs') });
    return { home, calls, naps, service, spec: forHome, file: plistPath(home, forHome.label) };
  };

  it('reads whether the service is loaded, running, and how it last exited', async () => {
    const running = setup(() => ({ stdout: PRINT_RUNNING }));
    assert.deepEqual(await running.service.status('slack-agent-bridge'), {
      loaded: true,
      running: true,
      pid: 4242,
      lastExitCode: 0,
    });
    assert.deepEqual(running.calls, ['/bin/launchctl print gui/501/slack-agent-bridge']);

    const waiting = setup(() => ({ stdout: PRINT_WAITING }));
    assert.deepEqual(await waiting.service.status('slack-agent-bridge'), {
      loaded: true,
      running: false,
      lastExitCode: 78,
    });

    const absent = setup(() => ({ code: 113, stderr: 'Could not find service' }));
    assert.deepEqual(await absent.service.status('slack-agent-bridge'), { loaded: false });
  });

  it('takes only the answer that launchd knows no such service for not loaded', async () => {
    const stopping = setup(() => ({
      stdout: ['gui/501/slack-agent-bridge = {', '\tstate = SIGTERMed', '\tpid = 4242', '}'].join('\n'),
    }));
    assert.deepEqual(await stopping.service.status('slack-agent-bridge'), {
      loaded: true,
      running: false,
      pid: 4242,
    });

    // launchctl could not be started, was ended over its time limit, or failed for another reason.
    for (const code of [1, 3, 5, 36, 127, -1]) {
      const unknown = setup(() => ({ code }));
      await assert.rejects(
        unknown.service.status('slack-agent-bridge'),
        new RegExp(`did not say whether the service is loaded \\(launchctl print exited with ${code}\\)`),
        String(code),
      );
      // Nothing is concluded from it: a service that may still run is neither stopped nor started.
      await assert.rejects(unknown.service.stop('slack-agent-bridge'), /did not say whether/);
      await assert.rejects(unknown.service.start('slack-agent-bridge'), /did not say whether/);
      assert.equal(
        unknown.calls.some((call) => call.includes('bootout') || call.includes('bootstrap')),
        false,
        String(code),
      );
    }
  });

  it('installs a service that is not loaded: writes the list, makes the output directory, loads it', async () => {
    const ctx = setup((args) => (args[0] === 'print' ? { code: 113 } : {}));
    await ctx.service.install(ctx.spec);
    assert.equal(readFileSync(ctx.file, 'utf8'), launchdPlist(ctx.spec));
    assert.equal(statSync(ctx.file).mode & 0o777, 0o644);
    assert.equal(statSync(ctx.spec.outputDir).mode & 0o777, 0o700);
    assert.deepEqual(ctx.calls, [
      '/bin/launchctl print gui/501/slack-agent-bridge',
      `/bin/launchctl bootstrap gui/501 ${ctx.file}`,
    ]);
    assert.deepEqual(readdirSync(dirname(ctx.file)), ['slack-agent-bridge.plist'], 'nothing beside the list');
  });

  it('unloads a loaded service before it loads the new definition', async () => {
    let loaded = true;
    const ctx = setup((args) => {
      if (args[0] === 'print') return loaded ? { stdout: PRINT_RUNNING } : { code: 113 };
      if (args[0] === 'bootout') loaded = false;
      return {};
    });
    await ctx.service.install(ctx.spec);
    assert.deepEqual(ctx.calls, [
      '/bin/launchctl print gui/501/slack-agent-bridge',
      '/bin/launchctl bootout gui/501/slack-agent-bridge',
      '/bin/launchctl print gui/501/slack-agent-bridge',
      `/bin/launchctl bootstrap gui/501 ${ctx.file}`,
    ]);
    assert.deepEqual(ctx.naps, []);
  });

  it('waits for a service that takes its time to stop, and puts the new definition in its place then', async () => {
    const OLD = 'the definition before\n';
    let loaded = true;
    let looksWhileStopping = 0;
    const seen: string[] = [];
    const ctx = setup((args) => {
      // launchd answers before the daemon is gone, and with an error while it is still going.
      if (args[0] === 'bootout') return { code: 36, stderr: 'Operation now in progress' };
      if (args[0] === 'bootstrap') {
        seen.push(
          `bootstrap while ${loaded ? 'loaded' : 'let go'}: ${readFileSync(ctx.file, 'utf8') === OLD ? 'old' : 'new'}`,
        );
        loaded = true;
        return {};
      }
      if (args[0] !== 'print') return {};
      if (ctx.calls.some((call) => call.includes('bootout'))) {
        looksWhileStopping += 1;
        seen.push(`look: ${readFileSync(ctx.file, 'utf8') === OLD ? 'old' : 'new'}`);
        if (looksWhileStopping > 3) loaded = false;
      }
      return loaded ? { stdout: PRINT_RUNNING } : { code: 113 };
    });
    mkdirSync(dirname(ctx.file), { recursive: true });
    writeFileSync(ctx.file, OLD);

    await ctx.service.install(ctx.spec);

    assert.deepEqual(seen, [
      'look: old',
      'look: old',
      'look: old',
      'look: old',
      'bootstrap while let go: new',
    ]);
    assert.deepEqual(ctx.naps, [SERVICE_POLL_MS, SERVICE_POLL_MS, SERVICE_POLL_MS]);
    assert.equal(ctx.calls.filter((call) => call.includes('bootout')).length, 1);
    assert.equal(readFileSync(ctx.file, 'utf8'), launchdPlist(ctx.spec));
    assert.deepEqual(readdirSync(dirname(ctx.file)), ['slack-agent-bridge.plist']);
  });

  it('does not load a definition over a service launchd would not unload, and writes nothing', async () => {
    const ctx = setup((args) => (args[0] === 'print' ? { stdout: PRINT_RUNNING } : { code: 5 }));
    await assert.rejects(
      ctx.service.install(ctx.spec),
      /did not unload the service \(launchctl bootout exited with 5\)/,
    );
    assert.equal(existsSync(ctx.file), false);
    assert.deepEqual(readdirSync(dirname(ctx.file)), [], 'nothing is left where the list would be');
    assert.equal(
      ctx.calls.some((call) => call.includes('bootstrap')),
      false,
    );
    assert.equal(
      ctx.naps.reduce((sum, ms) => sum + ms, 0),
      STOP_WAIT_MS,
      'it waited as long as a stop waits',
    );
  });

  it('keeps the definition that was there when launchd would not unload its service', async () => {
    const ctx = setup((args) => (args[0] === 'print' ? { stdout: PRINT_RUNNING } : { code: 5 }));
    mkdirSync(dirname(ctx.file), { recursive: true });
    writeFileSync(ctx.file, 'the definition before\n');
    await assert.rejects(ctx.service.install(ctx.spec), /did not unload the service/);
    assert.equal(readFileSync(ctx.file, 'utf8'), 'the definition before\n');
    assert.deepEqual(readdirSync(dirname(ctx.file)), ['slack-agent-bridge.plist']);
  });

  it('says so when launchd refuses to load the service', async () => {
    const ctx = setup((args) =>
      args[0] === 'print' ? { code: 113 } : args[0] === 'bootstrap' ? { code: 5 } : {},
    );
    await assert.rejects(
      ctx.service.install(ctx.spec),
      /did not load the service \(launchctl bootstrap exited with 5\)/,
    );
    assert.equal(ctx.calls.filter((call) => call.includes('bootstrap')).length, START_ATTEMPTS);
    assert.deepEqual(
      readdirSync(dirname(ctx.file)),
      ['slack-agent-bridge.plist'],
      'the new list is in place',
    );
  });

  it('asks launchd again when it refuses the new definition at first', async () => {
    let refusals = 0;
    let loaded = false;
    const ctx = setup((args) => {
      if (args[0] === 'print') return loaded ? { stdout: PRINT_RUNNING } : { code: 113 };
      if (args[0] !== 'bootstrap') return {};
      if (refusals < START_ATTEMPTS - 1) {
        refusals += 1;
        return { code: 5, stderr: 'Input/output error' };
      }
      loaded = true;
      return {};
    });
    await ctx.service.install(ctx.spec);
    assert.equal(loaded, true);
    assert.deepEqual(
      ctx.naps,
      Array.from({ length: START_ATTEMPTS - 1 }, () => SERVICE_POLL_MS),
    );
  });

  describe('puts a list of its own, with mode 0644, where there was', () => {
    /** What is there before the install, and the umask the install runs under when it matters. */
    const cases: readonly (readonly [string, (file: string, home: string) => void, number?])[] = [
      [
        'a list anybody could write',
        (file) => {
          writeFileSync(file, 'old\n');
          chmodSync(file, 0o666);
        },
      ],
      [
        'a list nobody could write',
        (file) => {
          writeFileSync(file, 'old\n');
          chmodSync(file, 0o444);
        },
      ],
      [
        'a link to a file somewhere else',
        (file, home) => {
          writeFileSync(join(home, 'elsewhere.plist'), 'elsewhere\n');
          symlinkSync(join(home, 'elsewhere.plist'), file);
        },
      ],
      [
        'what an install that was cut off left beside it',
        (file) => writeFileSync(`${file}.new`, 'half a li'),
      ],
      ['nothing, under a umask that makes new files for the owner alone', () => {}, 0o077],
      ['nothing, under a umask that takes nothing away', () => {}, 0o000],
    ];
    for (const [name, arrange, umask] of cases) {
      it(name, { skip: process.getuid?.() === 0 ? 'the superuser can write anywhere' : false }, async () => {
        const ctx = setup((args) => (args[0] === 'print' ? { code: 113 } : {}));
        mkdirSync(dirname(ctx.file), { recursive: true });
        arrange(ctx.file, ctx.home);
        const before = umask === undefined ? undefined : process.umask(umask);
        try {
          await ctx.service.install(ctx.spec);
        } finally {
          if (before !== undefined) process.umask(before);
        }
        assert.equal(lstatSync(ctx.file).isFile(), true, 'a file, not a link');
        assert.equal(lstatSync(ctx.file).mode & 0o777, 0o644);
        assert.equal(readFileSync(ctx.file, 'utf8'), launchdPlist(ctx.spec));
        assert.deepEqual(readdirSync(dirname(ctx.file)), ['slack-agent-bridge.plist']);
        if (name.startsWith('a link')) {
          assert.equal(readFileSync(join(ctx.home, 'elsewhere.plist'), 'utf8'), 'elsewhere\n');
        }
      });
    }
  });

  it('leaves the service that runs alone when the new list cannot be written', {
    skip: process.getuid?.() === 0 ? 'the superuser can write anywhere' : false,
  }, async () => {
    const ctx = setup(() => ({ stdout: PRINT_RUNNING }));
    mkdirSync(dirname(ctx.file), { recursive: true });
    writeFileSync(ctx.file, 'the definition before\n');
    chmodSync(dirname(ctx.file), 0o500);
    try {
      // A failure of the definition, in the system's own words and with its error behind it.
      await assert.rejects(
        ctx.service.install(ctx.spec),
        (error: unknown) =>
          failure('plist', undefined, /EACCES/)(error) &&
          (error as { cause?: NodeJS.ErrnoException }).cause?.code === 'EACCES',
      );
    } finally {
      chmodSync(dirname(ctx.file), 0o700);
    }
    assert.deepEqual(ctx.calls, [], 'launchd was not asked for anything');
    assert.equal(readFileSync(ctx.file, 'utf8'), 'the definition before\n');
  });

  it('does not unload the service that runs when the directory of its output cannot be made', async () => {
    const ctx = setup(() => ({ stdout: PRINT_RUNNING }));
    writeFileSync(join(ctx.home, 'state'), 'a file where the directory would be\n');
    await assert.rejects(
      ctx.service.install(ctx.spec),
      (error: unknown) =>
        failure('plist', undefined, /ENOTDIR/)(error) &&
        (error as { cause?: NodeJS.ErrnoException }).cause?.code === 'ENOTDIR',
    );
    assert.deepEqual(ctx.calls, [], 'launchd was not asked for anything');
    assert.equal(existsSync(ctx.file), false);
  });

  it('says that it is the list that failed when the directory of the lists cannot be made', async () => {
    const ctx = setup(() => ({ stdout: PRINT_RUNNING }));
    writeFileSync(join(ctx.home, 'Library'), 'a file where the directory would be\n');
    await assert.rejects(
      ctx.service.install(ctx.spec),
      (error: unknown) =>
        failure('plist', undefined, /ENOTDIR/)(error) &&
        (error as { cause?: NodeJS.ErrnoException }).cause?.code === 'ENOTDIR',
    );
    assert.deepEqual(ctx.calls, [], 'launchd was not asked for anything');
    assert.equal(existsSync(join(ctx.home, 'state')), false, 'no directory was made for the output either');
  });

  it('says that it is the list that failed when the new list cannot take the place of what is there', async () => {
    const ctx = setup(() => ({ code: 113 }));
    // A directory under the name of the list: no file can be moved over it.
    mkdirSync(join(ctx.file, 'kept'), { recursive: true });
    await assert.rejects(
      ctx.service.install(ctx.spec),
      (error: unknown) =>
        failure('plist', undefined, /rename/)(error) &&
        typeof (error as { cause?: NodeJS.ErrnoException }).cause?.code === 'string',
    );
    assert.equal(
      ctx.calls.some((call) => call.includes('bootstrap')),
      false,
      'launchd was not asked to load anything',
    );
    assert.deepEqual(readdirSync(dirname(ctx.file)), ['slack-agent-bridge.plist'], 'no new list is left');
    assert.deepEqual(readdirSync(ctx.file), ['kept']);
  });

  it('keeps the list it cannot remove, and says that it is the list that failed', {
    skip: process.getuid?.() === 0 ? 'the superuser can write anywhere' : false,
  }, async () => {
    const ctx = setup(() => ({ code: 113 }));
    mkdirSync(dirname(ctx.file), { recursive: true });
    writeFileSync(ctx.file, launchdPlist(ctx.spec));
    chmodSync(dirname(ctx.file), 0o500);
    try {
      await assert.rejects(
        ctx.service.uninstall('slack-agent-bridge'),
        (error: unknown) =>
          failure('plist', undefined, /EACCES/)(error) &&
          (error as { cause?: NodeJS.ErrnoException }).cause?.code === 'EACCES',
      );
    } finally {
      chmodSync(dirname(ctx.file), 0o700);
    }
    assert.equal(readFileSync(ctx.file, 'utf8'), launchdPlist(ctx.spec));
  });

  describe('names what failed in the fields of its error: the verb of launchctl and what it exited with, or the list', () => {
    type Context = ReturnType<typeof setup>;
    const LABEL = 'slack-agent-bridge';
    /** launchd knows the service, and refuses everything else with this exit status. */
    const loadedAndRefusing =
      (code: number) =>
      (args: readonly string[]): Partial<CommandResult> =>
        args[0] === 'print' ? { stdout: PRINT_RUNNING } : { code };
    /** launchd does not know the service, and refuses everything else with this exit status. */
    const absentAndRefusing =
      (code: number) =>
      (args: readonly string[]): Partial<CommandResult> =>
        args[0] === 'print' ? { code: 113 } : { code };
    const withList = (ctx: Context): void => {
      mkdirSync(dirname(ctx.file), { recursive: true });
      writeFileSync(ctx.file, launchdPlist(ctx.spec));
    };

    const rows: readonly (readonly [
      name: string,
      answers: (args: readonly string[]) => Partial<CommandResult>,
      act: (ctx: Context) => Promise<unknown>,
      verb: LaunchdVerb,
      code: number | undefined,
      words: RegExp,
    ])[] = [
      [
        'status, when launchd cannot be asked',
        () => ({ code: 5 }),
        (ctx) => ctx.service.status(LABEL),
        'print',
        5,
        /^launchd did not say whether the service is loaded \(launchctl print exited with 5\)$/,
      ],
      [
        'status, when launchctl was ended by a signal',
        () => ({ code: -1 }),
        (ctx) => ctx.service.status(LABEL),
        'print',
        -1,
        /\(launchctl print exited with -1\)$/,
      ],
      [
        'status, when the answer names no exit status',
        () => ({ code: Number.NaN }),
        (ctx) => ctx.service.status(LABEL),
        'print',
        undefined,
        /\(launchctl print exited with NaN\)$/,
      ],
      [
        'stop, when launchd cannot be asked',
        () => ({ code: 127 }),
        (ctx) => ctx.service.stop(LABEL),
        'print',
        127,
        /\(launchctl print exited with 127\)$/,
      ],
      [
        'stop, when launchd does not let go of the service',
        loadedAndRefusing(36),
        (ctx) => ctx.service.stop(LABEL),
        'bootout',
        36,
        /^launchd did not unload the service \(launchctl bootout exited with 36\)$/,
      ],
      [
        'uninstall, when launchd does not let go of the service',
        loadedAndRefusing(5),
        (ctx) => ctx.service.uninstall(LABEL),
        'bootout',
        5,
        /\(launchctl bootout exited with 5\)$/,
      ],
      [
        'install, when launchd does not let go of the service that runs',
        loadedAndRefusing(3),
        (ctx) => ctx.service.install(ctx.spec),
        'bootout',
        3,
        /\(launchctl bootout exited with 3\)$/,
      ],
      [
        'install, when launchd refuses the new definition',
        absentAndRefusing(5),
        (ctx) => ctx.service.install(ctx.spec),
        'bootstrap',
        5,
        /^launchd did not load the service \(launchctl bootstrap exited with 5\)$/,
      ],
      [
        'install, of a definition it would not write',
        () => ({ code: 113 }),
        (ctx) => ctx.service.install({ ...ctx.spec, entry: 'src/cli.ts' }),
        'plist',
        undefined,
        /^the entry file must be an absolute path$/,
      ],
      [
        'start, when launchd refuses the definition',
        absentAndRefusing(37),
        (ctx) => {
          withList(ctx);
          return ctx.service.start(LABEL);
        },
        'bootstrap',
        37,
        /\(launchctl bootstrap exited with 37\)$/,
      ],
      [
        'start, when the service was never installed',
        () => ({ code: 113 }),
        (ctx) => ctx.service.start(LABEL),
        'plist',
        undefined,
        /^the service is not installed$/,
      ],
      [
        'start, when the service stays loaded without running',
        (args) => (args[0] === 'print' ? { stdout: PRINT_WAITING } : { code: 5 }),
        (ctx) => {
          withList(ctx);
          return ctx.service.start(LABEL);
        },
        'print',
        0,
        /^launchd kept the service loaded without running it \(launchctl print exited with 0\)$/,
      ],
      [
        'start, under a label that is no plain name',
        () => ({ code: 113 }),
        (ctx) => ctx.service.start('../slack-agent-bridge'),
        'plist',
        undefined,
        /^the service label must be /,
      ],
      [
        'restart, when the service is not loaded',
        () => ({ code: 113 }),
        (ctx) => ctx.service.restart(LABEL),
        'kickstart',
        113,
        /^launchd did not restart the service \(launchctl kickstart exited with 113\)$/,
      ],
    ];
    for (const [name, answers, act, verb, code, words] of rows) {
      it(name, async () => {
        await assert.rejects(act(setup(answers)), failure(verb, code, words));
      });
    }

    it('starts nothing from what stands in the place of the definition and is no file: launchd is not handed it', async () => {
      // launchctl would open what it is handed: a named pipe there would make it wait.
      const places: readonly (readonly [string, (file: string) => void])[] = [
        ['a directory', (file) => mkdirSync(file)],
        ['a named pipe', (file) => execFileSync('mkfifo', [file], { env: { PATH: '/usr/bin:/bin' } })],
        ['a link that leads nowhere', (file) => symlinkSync(`${file}.gone`, file)],
        // What a link leads to is judged like what stands there itself.
        [
          'a link to a named pipe',
          (file) => {
            execFileSync('mkfifo', [`${file}.pipe`], { env: { PATH: '/usr/bin:/bin' } });
            symlinkSync(`${file}.pipe`, file);
          },
        ],
        [
          'a link to a directory',
          (file) => {
            mkdirSync(`${file}.d`);
            symlinkSync(`${file}.d`, file);
          },
        ],
      ];
      for (const [what, put] of places) {
        const ctx = setup(() => ({ code: 113 }));
        mkdirSync(dirname(ctx.file), { recursive: true });
        put(ctx.file);
        await assert.rejects(
          ctx.service.start(LABEL),
          failure('plist', undefined, /^the service is not installed$/),
          what,
        );
        assert.deepEqual(
          ctx.calls.filter((call) => !call.includes(' print ')),
          [],
          `${what}: launchd was asked only whether the service is loaded`,
        );
      }
    });

    it('takes a file behind a link in the place of the definition for the definition, and hands launchd that place', async () => {
      const ctx = setup((args) => (args[0] === 'print' ? { code: 113 } : {}));
      mkdirSync(dirname(ctx.file), { recursive: true });
      const elsewhere = join(ctx.home, 'elsewhere.plist');
      writeFileSync(elsewhere, launchdPlist(ctx.spec));
      symlinkSync(elsewhere, ctx.file);

      await ctx.service.start(LABEL);

      assert.deepEqual(
        ctx.calls.filter((call) => !call.includes(' print ')),
        [`/bin/launchctl bootstrap gui/501 ${ctx.file}`],
      );
    });

    it('passes on what the runner itself throws: that is no failure of the service', async () => {
      const broken = new TypeError('the runner broke');
      const service = createLaunchdService({
        uid: 501,
        home: '/home/user',
        run: async () => {
          throw broken;
        },
      });
      for (const act of [
        () => service.status(LABEL),
        () => service.stop(LABEL),
        () => service.start(LABEL),
        () => service.restart(LABEL),
      ]) {
        await assert.rejects(act(), (error: unknown) => error === broken);
      }
    });
  });

  it('refuses a definition it would not write, before it touches anything', async () => {
    const ctx = setup(() => ({ code: 113 }));
    await assert.rejects(ctx.service.install({ ...ctx.spec, node: 'node' }), /absolute path/);
    assert.deepEqual(ctx.calls, []);
    assert.equal(existsSync(ctx.file), false);
  });

  it('uninstalls: unloads the service and removes the list, and succeeds when there was none', async () => {
    let loaded = false;
    const ctx = setup((args) => {
      if (args[0] === 'print') return loaded ? { stdout: PRINT_RUNNING } : { code: 113 };
      if (args[0] === 'bootstrap') loaded = true;
      if (args[0] === 'bootout') loaded = false;
      return {};
    });
    await ctx.service.install(ctx.spec);
    assert.equal(existsSync(ctx.file), true);

    await ctx.service.uninstall('slack-agent-bridge');
    assert.equal(existsSync(ctx.file), false);
    assert.equal(loaded, false);

    await ctx.service.uninstall('slack-agent-bridge');
    assert.equal(
      ctx.calls.filter((call) => call.includes('bootout')).length,
      1,
      'a service that is not loaded is not unloaded again',
    );
  });

  it('uninstalls what an install that was cut off left beside the list as well, and nothing else', async () => {
    const ctx = setup(() => ({ code: 113 }));
    mkdirSync(dirname(ctx.file), { recursive: true });
    writeFileSync(ctx.file, launchdPlist(ctx.spec));
    writeFileSync(`${ctx.file}.new`, 'half a li');
    writeFileSync(join(dirname(ctx.file), 'another-agent.plist'), 'not the bridge\n');
    await ctx.service.uninstall('slack-agent-bridge');
    assert.deepEqual(readdirSync(dirname(ctx.file)), ['another-agent.plist']);
  });

  it('uninstalls a service that takes its time to stop: removes the list once launchd has let go', async () => {
    let loaded = true;
    let looksWhileStopping = 0;
    const seen: boolean[] = [];
    const ctx = setup((args) => {
      if (args[0] === 'bootout') return { code: 36, stderr: 'Operation now in progress' };
      if (args[0] !== 'print') return {};
      if (ctx.calls.some((call) => call.includes('bootout'))) {
        looksWhileStopping += 1;
        seen.push(existsSync(ctx.file));
        if (looksWhileStopping > 2) loaded = false;
      }
      return loaded ? { stdout: PRINT_RUNNING } : { code: 113 };
    });
    mkdirSync(dirname(ctx.file), { recursive: true });
    writeFileSync(ctx.file, launchdPlist(ctx.spec));

    await ctx.service.uninstall('slack-agent-bridge');

    assert.deepEqual(seen, [true, true, true], 'the list is there for as long as the service is');
    assert.deepEqual(ctx.naps, [SERVICE_POLL_MS, SERVICE_POLL_MS]);
    assert.equal(existsSync(ctx.file), false);
  });

  it('keeps the list of a service launchd never lets go of', async () => {
    const ctx = setup((args) => (args[0] === 'print' ? { stdout: PRINT_RUNNING } : { code: 5 }));
    mkdirSync(dirname(ctx.file), { recursive: true });
    writeFileSync(ctx.file, launchdPlist(ctx.spec));
    await assert.rejects(
      ctx.service.uninstall('slack-agent-bridge'),
      /did not unload the service \(launchctl bootout exited with 5\)/,
    );
    assert.equal(existsSync(ctx.file), true);
  });

  it('stops the daemon and keeps its definition: waits until launchd has let go of the service', async () => {
    let loaded = false;
    let looksWhileStopping = 0;
    const ctx = setup((args) => {
      if (args[0] === 'bootstrap') loaded = true;
      // launchd answers before the daemon is gone, and with an error while it is still going.
      if (args[0] === 'bootout') return { code: 36, stderr: 'Operation now in progress' };
      if (args[0] !== 'print') return {};
      if (ctx.calls.some((call) => call.includes('bootout'))) {
        looksWhileStopping += 1;
        if (looksWhileStopping > 3) loaded = false;
      }
      return loaded ? { stdout: PRINT_RUNNING } : { code: 113 };
    });
    await ctx.service.install(ctx.spec);
    ctx.calls.length = 0;

    await ctx.service.stop('slack-agent-bridge');

    assert.equal(loaded, false);
    assert.equal(ctx.calls.filter((call) => call.includes('bootout')).length, 1);
    assert.deepEqual(ctx.naps, [SERVICE_POLL_MS, SERVICE_POLL_MS, SERVICE_POLL_MS]);
    assert.equal(existsSync(ctx.file), true, 'the definition stays');

    ctx.calls.length = 0;
    await ctx.service.stop('slack-agent-bridge');
    assert.deepEqual(ctx.calls, ['/bin/launchctl print gui/501/slack-agent-bridge'], 'nothing to stop');
  });

  it('says so when launchd never lets go of the service', async () => {
    const ctx = setup((args) => (args[0] === 'print' ? { stdout: PRINT_RUNNING } : { code: 5 }));
    await assert.rejects(
      ctx.service.stop('slack-agent-bridge'),
      /did not unload the service \(launchctl bootout exited with 5\)/,
    );
    assert.equal(
      ctx.naps.reduce((sum, ms) => sum + ms, 0),
      STOP_WAIT_MS,
    );
    assert.equal(STOP_WAIT_MS > EXIT_TIMEOUT_SEC * 1000, true, 'the daemon gets its whole time to stop');
    assert.equal(ctx.calls.filter((call) => call.includes('bootout')).length, 1, 'launchd is asked once');
  });

  it('resolves when launchd lets go of the service during the last wait', async () => {
    // One look before the unload, one before every wait, and one after the last wait.
    const looks = STOP_WAIT_MS / SERVICE_POLL_MS + 2;
    let looked = 0;
    const ctx = setup((args) => {
      if (args[0] !== 'print') return { code: 36 };
      looked += 1;
      return looked < looks ? { stdout: PRINT_RUNNING } : { code: 113 };
    });
    await ctx.service.stop('slack-agent-bridge');
    assert.equal(looked, looks);
    assert.equal(
      ctx.naps.reduce((sum, ms) => sum + ms, 0),
      STOP_WAIT_MS,
    );
  });

  it('stops a service that launchd lets go of at once without waiting', async () => {
    let loaded = true;
    const ctx = setup((args) => {
      if (args[0] === 'print') return loaded ? { stdout: PRINT_RUNNING } : { code: 113 };
      if (args[0] === 'bootout') loaded = false;
      return {};
    });
    await ctx.service.stop('slack-agent-bridge');
    assert.deepEqual(ctx.calls, [
      '/bin/launchctl print gui/501/slack-agent-bridge',
      '/bin/launchctl bootout gui/501/slack-agent-bridge',
      '/bin/launchctl print gui/501/slack-agent-bridge',
    ]);
    assert.deepEqual(ctx.naps, []);
  });

  it('starts an installed service from its definition, and does nothing when it is loaded and running', async () => {
    let loaded = false;
    const ctx = setup((args) => {
      if (args[0] === 'print') return loaded ? { stdout: PRINT_RUNNING } : { code: 113 };
      if (args[0] === 'bootstrap') loaded = true;
      if (args[0] === 'bootout') loaded = false;
      return {};
    });
    await ctx.service.install(ctx.spec);
    await ctx.service.stop('slack-agent-bridge');
    assert.equal(loaded, false);
    ctx.calls.length = 0;

    await ctx.service.start('slack-agent-bridge');
    assert.equal(loaded, true);
    assert.deepEqual(ctx.calls, [
      '/bin/launchctl print gui/501/slack-agent-bridge',
      `/bin/launchctl bootstrap gui/501 ${ctx.file}`,
    ]);

    ctx.calls.length = 0;
    await ctx.service.start('slack-agent-bridge');
    assert.deepEqual(ctx.calls, ['/bin/launchctl print gui/501/slack-agent-bridge']);
    assert.deepEqual(ctx.naps, [], 'neither a service that is gone nor one that runs is waited for');
  });

  describe('start waits for a service that is loaded and not running until it runs or is gone', () => {
    const LABEL = 'slack-agent-bridge';
    const PRINT = '/bin/launchctl print gui/501/slack-agent-bridge';
    type Context = ReturnType<typeof setup>;
    const withList = (ctx: Context): void => {
      mkdirSync(dirname(ctx.file), { recursive: true });
      writeFileSync(ctx.file, launchdPlist(ctx.spec));
    };
    const loads = (ctx: Context): string[] => ctx.calls.filter((call) => !call.includes(' print '));
    const waited = (ctx: Context): number => ctx.naps.reduce((sum, ms) => sum + ms, 0);

    /**
     * launchd as the measurement shows it: a service it is letting go of is loaded and not
     * running, and cannot be loaded, until its daemon is gone; then it is loaded at once.
     * `gone` says, for each look at a service on its way out, whether the daemon is gone by then.
     */
    const launchd = (state: 'running' | 'stopping' | 'gone', gone: (looks: number) => boolean) => {
      const machine = { state, looks: 0 };
      const answers = (args: readonly string[]): Partial<CommandResult> => {
        if (args[0] === 'bootout') {
          if (machine.state === 'gone') return { code: 3, stderr: 'No such process' };
          machine.state = 'stopping';
          return {};
        }
        if (args[0] === 'bootstrap') {
          if (machine.state !== 'gone') return { code: 5, stderr: 'Input/output error' };
          machine.state = 'running';
          return {};
        }
        if (args[0] !== 'print') return {};
        if (machine.state === 'stopping') {
          machine.looks += 1;
          if (gone(machine.looks)) machine.state = 'gone';
        }
        if (machine.state === 'gone') return { code: 113, stderr: 'Could not find service' };
        return { stdout: machine.state === 'running' ? PRINT_RUNNING : PRINT_STOPPING };
      };
      return { machine, answers };
    };

    it('waits for a service launchd is letting go of, and loads it when it is gone', async () => {
      const { machine, answers } = launchd('stopping', (looks) => looks > 3);
      const ctx = setup(answers);
      withList(ctx);

      await ctx.service.start(LABEL);

      assert.equal(machine.state, 'running', 'the daemon is up at the end');
      assert.deepEqual(ctx.calls, [
        PRINT,
        PRINT,
        PRINT,
        PRINT,
        `/bin/launchctl bootstrap gui/501 ${ctx.file}`,
      ]);
      assert.deepEqual(ctx.naps, [SERVICE_POLL_MS, SERVICE_POLL_MS, SERVICE_POLL_MS]);
    });

    it('starts the daemon after a stop that was cut off while launchd was still letting go', async () => {
      const cutOff = new Error('the command was ended while it waited');
      let cut = false;
      const { machine, answers } = launchd('running', (looks) => looks > 3);
      const ctx = setup((args) => {
        // The stop is ended at its second look: launchd goes on letting go of the service.
        if (cut && args[0] === 'print') {
          cut = false;
          throw cutOff;
        }
        if (args[0] === 'bootout') cut = true;
        return answers(args);
      });
      withList(ctx);
      await assert.rejects(ctx.service.stop(LABEL), (error: unknown) => error === cutOff);
      assert.equal(machine.state, 'stopping');
      ctx.calls.length = 0;

      await ctx.service.start(LABEL);

      assert.equal(machine.state, 'running', 'the daemon is up at the end');
      assert.deepEqual(loads(ctx), [`/bin/launchctl bootstrap gui/501 ${ctx.file}`]);
      assert.equal(ctx.calls.at(-1), `/bin/launchctl bootstrap gui/501 ${ctx.file}`, 'loaded after the wait');
    });

    it('loads nothing when launchd starts the daemon again by itself: it waits until the daemon runs', async () => {
      // Between two starts of a daemon that exited: loaded, not running, and running a moment later.
      let looks = 0;
      const ctx = setup((args) => {
        if (args[0] !== 'print') return { code: 5 };
        looks += 1;
        return { stdout: looks > 2 ? PRINT_RUNNING : PRINT_WAITING };
      });
      withList(ctx);

      await ctx.service.start(LABEL);

      assert.deepEqual(ctx.calls, [PRINT, PRINT, PRINT]);
      assert.deepEqual(ctx.naps, [SERVICE_POLL_MS, SERVICE_POLL_MS]);
    });

    for (const [name, print] of [
      ['whose daemon never runs', PRINT_WAITING],
      ['launchd never lets go of', PRINT_STOPPING],
    ] as const) {
      it(`gives up on a service ${name}, after it has waited as long as a stop waits, and loads nothing`, async () => {
        const ctx = setup((args) => (args[0] === 'print' ? { stdout: print } : { code: 5 }));
        withList(ctx);

        await assert.rejects(
          ctx.service.start(LABEL),
          failure(
            'print',
            0,
            /^launchd kept the service loaded without running it \(launchctl print exited with 0\)$/,
          ),
        );

        assert.deepEqual(loads(ctx), [], 'launchd was asked to load nothing, and to unload nothing');
        assert.equal(waited(ctx), STOP_WAIT_MS);
        assert.equal(
          ctx.naps.every((ms) => ms === SERVICE_POLL_MS),
          true,
        );
        // One look at the start and one after every wait.
        assert.equal(ctx.calls.length, STOP_WAIT_MS / SERVICE_POLL_MS + 1);
      });
    }

    it('still loads a service that is gone only at the last look, and takes one for up that runs only then', async () => {
      // One look at the start and one after every wait.
      const last = STOP_WAIT_MS / SERVICE_POLL_MS + 1;

      const leaving = launchd('stopping', (looks) => looks === last);
      const left = setup(leaving.answers);
      withList(left);
      await left.service.start(LABEL);
      assert.equal(leaving.machine.state, 'running');
      assert.equal(waited(left), STOP_WAIT_MS);
      assert.deepEqual(loads(left), [`/bin/launchctl bootstrap gui/501 ${left.file}`]);

      let looks = 0;
      const coming = setup((args) => {
        if (args[0] !== 'print') return { code: 5 };
        looks += 1;
        return { stdout: looks === last ? PRINT_RUNNING : PRINT_WAITING };
      });
      withList(coming);
      await coming.service.start(LABEL);
      assert.equal(looks, last);
      assert.equal(waited(coming), STOP_WAIT_MS);
      assert.deepEqual(loads(coming), []);
    });

    it('says that the service is not installed when it is gone after the wait and there is no list', async () => {
      const { answers } = launchd('stopping', (looks) => looks > 1);
      const ctx = setup(answers);

      await assert.rejects(
        ctx.service.start(LABEL),
        failure('plist', undefined, /^the service is not installed$/),
      );
      assert.deepEqual(loads(ctx), []);
      assert.deepEqual(ctx.naps, [SERVICE_POLL_MS]);
    });

    it('passes on that launchd cannot be asked any more while it waits, and loads nothing', async () => {
      let looks = 0;
      const ctx = setup((args) => {
        if (args[0] !== 'print') return {};
        looks += 1;
        return looks > 2 ? { code: 5 } : { stdout: PRINT_STOPPING };
      });
      withList(ctx);

      await assert.rejects(
        ctx.service.start(LABEL),
        failure(
          'print',
          5,
          /^launchd did not say whether the service is loaded \(launchctl print exited with 5\)$/,
        ),
      );
      assert.deepEqual(loads(ctx), []);
      assert.deepEqual(ctx.naps, [SERVICE_POLL_MS, SERVICE_POLL_MS]);
    });
  });

  it('does not start a service that was never installed', async () => {
    const ctx = setup(() => ({ code: 113 }));
    await assert.rejects(ctx.service.start('slack-agent-bridge'), /the service is not installed/);
    assert.equal(
      ctx.calls.some((call) => call.includes('bootstrap')),
      false,
    );
  });

  it('asks launchd again when it refuses to load the service, and gives up after a few tries', async () => {
    const attempt = async (refuseTimes: number) => {
      let refusals = 0;
      let loaded = false;
      const ctx = setup((args) => {
        if (args[0] === 'print') return loaded ? { stdout: PRINT_RUNNING } : { code: 113 };
        if (args[0] !== 'bootstrap') return {};
        if (refusals < refuseTimes) {
          refusals += 1;
          return { code: 5, stderr: 'Input/output error' };
        }
        loaded = true;
        return {};
      });
      mkdirSync(join(ctx.home, 'Library', 'LaunchAgents'), { recursive: true });
      writeFileSync(ctx.file, launchdPlist(ctx.spec));
      const outcome = await ctx.service.start('slack-agent-bridge').then(
        () => 'started',
        (error: unknown) => (error instanceof Error ? error.message : 'failed'),
      );
      return { outcome, refusals, loaded: () => loaded, naps: ctx.naps };
    };

    const second = await attempt(2);
    assert.equal(second.outcome, 'started');
    assert.equal(second.loaded(), true);
    assert.deepEqual(second.naps, [SERVICE_POLL_MS, SERVICE_POLL_MS]);

    const never = await attempt(START_ATTEMPTS);
    assert.match(never.outcome, /did not load the service \(launchctl bootstrap exited with 5\)/);
    assert.equal(never.refusals, START_ATTEMPTS);
    assert.deepEqual(never.naps, [SERVICE_POLL_MS, SERVICE_POLL_MS]);
  });

  it('takes the service for started when launchd answers with an error and has loaded it all the same', async () => {
    let loaded = false;
    const ctx = setup((args) => {
      if (args[0] === 'print') return loaded ? { stdout: PRINT_RUNNING } : { code: 113 };
      if (args[0] !== 'bootstrap') return {};
      loaded = true;
      return { code: 37, stderr: 'Operation already in progress' };
    });
    mkdirSync(dirname(ctx.file), { recursive: true });
    writeFileSync(ctx.file, launchdPlist(ctx.spec));
    await ctx.service.start('slack-agent-bridge');
    assert.equal(ctx.calls.filter((call) => call.includes('bootstrap')).length, 1, 'it is not asked again');
    assert.deepEqual(ctx.naps, []);
  });

  it('does not start a service whose list is gone, whatever launchd would say', async () => {
    const ctx = setup((args) => (args[0] === 'print' ? { code: 113 } : {}));
    mkdirSync(dirname(ctx.file), { recursive: true });
    await assert.rejects(ctx.service.start('slack-agent-bridge'), /the service is not installed/);
    await assert.rejects(ctx.service.start('../slack-agent-bridge'), /service label/);
    assert.deepEqual(
      ctx.calls.filter((call) => !call.includes(' print ')),
      [],
    );
  });

  it('restarts the daemon, and says so when the service is not loaded', async () => {
    const ok = setup(() => ({}));
    await ok.service.restart('slack-agent-bridge');
    assert.deepEqual(ok.calls, ['/bin/launchctl kickstart -k gui/501/slack-agent-bridge']);
    const missing = setup(() => ({ code: 113 }));
    await assert.rejects(missing.service.restart('slack-agent-bridge'), /did not restart the service/);
  });
});

describe('installedProgram', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  const LABEL = 'slack-agent-bridge';

  /** A home directory with its directory of launch agents, and the list of the service when one is given. */
  const account = (list?: string | Buffer): { home: string; file: string } => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-installed-')));
    roots.push(home);
    const file = plistPath(home, LABEL);
    mkdirSync(dirname(file), { recursive: true });
    if (list !== undefined) writeFileSync(file, list);
    return { home, file };
  };

  /** A property list as somebody writes one by hand: on one line, holding what is given and no more. */
  const listOf = (inner: string): string =>
    `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>${inner}</dict></plist>\n`;

  /** The program of a list, each value written as it is given. */
  const program = (...written: string[]): string =>
    `<key>ProgramArguments</key><array>${written.map((value) => `<string>${value}</string>`).join('')}</array>`;

  const NODE = '/opt/node/bin/node';
  const ENTRY = '/home/user/.local/share/slack-agent-bridge/current/src/cli.ts';

  /** Values that are hard to write into a list and to read back from one. */
  const ODD: readonly string[] = [
    'run',
    `it's <odd> & "quoted"`,
    '</string><key>UserName</key><string>root',
    '<key>Program</key>',
    '<key>ProgramArguments</key><array><string>/bin/sh</string></array>',
    ']]>',
    '&amp;lt;',
    '&#47;',
    '&',
    ';',
    '  spaces at both ends  ',
    `a byte order mark that is not in front: a${BYTE_ORDER_MARK}b`,
    `a line separator ${String.fromCharCode(0x2028)}, the last character of the plane ${String.fromCharCode(0xffff)}, one beyond it ${String.fromCodePoint(0x1f600)}`,
    '한글 경로',
  ];

  it('reads what an install wrote: the Node binary, the entry file and the arguments', async () => {
    const { home, file } = account();
    const service = createLaunchdService({
      uid: 501,
      home,
      run: async (_command, args) => ({ code: args[0] === 'print' ? 113 : 0, stdout: '', stderr: '' }),
    });
    const given = spec({ home, outputDir: join(home, 'state', 'logs'), args: ['run', '--verbose'] });
    await service.install(given);
    assert.deepEqual(installedProgram(home, LABEL), {
      node: given.node,
      entry: given.entry,
      args: ['run', '--verbose'],
    });
    assert.equal(readFileSync(file, 'utf8'), launchdPlist(given), 'the list is left as it was');

    await service.install({ ...given, entry: '/home/user/work/bridge/src/cli.ts', args: [] });
    assert.deepEqual(installedProgram(home, LABEL), {
      node: given.node,
      entry: '/home/user/work/bridge/src/cli.ts',
      args: [],
    });
  });

  it('reads every value back as it was given, whatever a path or an argument holds', () => {
    const given = spec({
      node: `/opt/${ODD.join('/')}/node`,
      entry: `/tmp/a&b/<key>Program</key>/${ODD[1]}/cli.ts`,
      args: ODD,
    });
    const { home } = account(launchdPlist(given));
    assert.deepEqual(installedProgram(home, LABEL), { node: given.node, entry: given.entry, args: [...ODD] });
  });

  it('reads the program of every definition that can be written', () => {
    /** Numbers that are the same in every run. */
    let state = 20_261_206;
    const random = (): number => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return state / 2 ** 32;
    };
    const pick = <T>(of: readonly T[]): T => of[Math.floor(random() * of.length)] as T;
    const PIECES: readonly string[] = [
      ...ODD,
      ...['a', 'Z', '7', ' ', '.', '-', '_', '=', '#', '<', '>', '&', '"', "'", '\\'],
      ...[
        '&amp;',
        '&lt;',
        '&gt;',
        '&quot;',
        '&apos;',
        '<string>',
        '</string>',
        '</array>',
        '<array>',
        '<!--',
        '-->',
      ],
    ];
    const text = (): string => {
      const made = Array.from({ length: 1 + Math.floor(random() * 6) }, () => pick(PIECES)).join('');
      // A value that starts with a byte order mark is one no definition holds.
      return made.startsWith(BYTE_ORDER_MARK) ? `x${made}` : made;
    };
    const { home, file } = account();
    for (let round = 0; round < 300; round += 1) {
      const given = spec({
        node: `/${text()}`,
        entry: `/${text()}/${text()}`,
        args: Array.from({ length: Math.floor(random() * 5) }, text),
      });
      writeFileSync(file, launchdPlist(given));
      assert.deepEqual(
        installedProgram(home, LABEL),
        { node: given.node, entry: given.entry, args: [...given.args] },
        `round ${round}`,
      );
    }
  });

  it('reads the program the system reads from the same list', {
    skip: process.platform === 'darwin' ? false : 'plutil exists on macOS only',
  }, () => {
    const given = spec({ entry: `/tmp/a&b/${ODD[1]}/cli.ts`, args: ODD });
    const { home, file } = account(launchdPlist(given));
    const read = JSON.parse(
      execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file], {
        encoding: 'utf8',
        env: { PATH: '/usr/bin:/bin', LANG: 'C' },
      }),
    ) as { ProgramArguments: string[] };
    const found = installedProgram(home, LABEL);
    assert.ok(found, 'the program was read');
    assert.deepEqual([found.node, found.entry, ...found.args], read.ProgramArguments);
  });

  it('reads a list that is laid out in another way, with the program anywhere in it', () => {
    const byHand = listOf(
      `<key>Label</key><string>${LABEL}</string>\n\t<key>RunAtLoad</key><true/>\n\t${program(NODE, ENTRY, 'run')}`,
    );
    assert.deepEqual(installedProgram(account(byHand).home, LABEL), {
      node: NODE,
      entry: ENTRY,
      args: ['run'],
    });

    const spread = listOf(
      [
        '<key>ProgramArguments</key>',
        '<array>',
        `<string>${NODE}</string>`,
        '',
        `<string>${ENTRY}</string>`,
        '</array>',
      ].join('\n\n  '),
    );
    assert.deepEqual(installedProgram(account(spread).home, LABEL), { node: NODE, entry: ENTRY, args: [] });

    // What needs no entity may stand as it is: the system reads it the same.
    const plain = listOf(program(NODE, ENTRY, `it's "quoted" > here`));
    assert.deepEqual(installedProgram(account(plain).home, LABEL), {
      node: NODE,
      entry: ENTRY,
      args: [`it's "quoted" > here`],
    });
  });

  describe('is undefined when', () => {
    const lists: readonly (readonly [name: string, list: string | Buffer])[] = [
      ['the list is empty', ''],
      ['the list is no property list', 'not a property list\n'],
      [
        'the list is a binary property list',
        Buffer.from([0x62, 0x70, 0x6c, 0x69, 0x73, 0x74, 0x30, 0x30, 0, 1, 2, 0xff]),
      ],
      ['the list names no program', listOf(`<key>Label</key><string>${LABEL}</string>`)],
      ['the program is empty', listOf(program())],
      ['the program is a Node binary without an entry file', listOf(program(NODE))],
      ['the Node binary is no absolute path', listOf(program('node', ENTRY, 'run'))],
      ['the entry file is no absolute path', listOf(program(NODE, 'src/cli.ts', 'run'))],
      ['the Node binary is empty', listOf(program('', ENTRY))],
      ['an argument is empty', listOf(program(NODE, ENTRY, ''))],
      ['an argument holds a line break', listOf(program(NODE, ENTRY, 'run\n--verbose'))],
      ['a value starts with a byte order mark', listOf(program(NODE, ENTRY, `${BYTE_ORDER_MARK}run`))],
      ['a value holds a character by its number', listOf(program('/opt/node&#47;bin/node', ENTRY))],
      ['a value holds an entity nobody defined', listOf(program(NODE, ENTRY, 'run&now;'))],
      ['a value holds an "&" that starts no entity', listOf(program(NODE, ENTRY, 'a & b'))],
      ['a value is written as character data', listOf(program(NODE, `<![CDATA[${ENTRY}]]>`))],
      [
        'the program holds something that is no string',
        listOf(
          `<key>ProgramArguments</key><array><string>${NODE}</string><string>${ENTRY}</string><integer>7</integer></array>`,
        ),
      ],
      [
        'the program holds a comment',
        listOf(
          `<key>ProgramArguments</key><array><string>${NODE}</string><!-- --><string>${ENTRY}</string></array>`,
        ),
      ],
      [
        'the program is no array',
        listOf(`<key>ProgramArguments</key><string>${NODE}</string><string>${ENTRY}</string>`),
      ],
      [
        'the list names a program twice',
        listOf(`${program(NODE, ENTRY)}${program('/bin/sh', '/tmp/other.sh')}`),
      ],
      [
        'the list names another program that launchd would run instead',
        listOf(`<key>Program</key><string>/bin/sh</string>${program(NODE, ENTRY, 'run')}`),
      ],
      [
        'the list is larger than a list can be',
        listOf(`${program(NODE, ENTRY, 'run')}<key>Padding</key><string>${'x'.repeat(1024 * 1024)}</string>`),
      ],
    ];
    for (const [name, list] of lists) {
      it(name, () => {
        assert.equal(installedProgram(account(list).home, LABEL), undefined);
      });
    }

    it('there is no list, no directory of launch agents, or no home directory', () => {
      const { home } = account();
      assert.equal(installedProgram(home, LABEL), undefined);
      rmSync(join(home, 'Library'), { recursive: true });
      assert.equal(installedProgram(home, LABEL), undefined);
      assert.equal(installedProgram(join(home, 'nobody'), LABEL), undefined);
    });

    it('the list belongs to a service of another label', () => {
      const { home } = account(launchdPlist(spec()));
      assert.equal(installedProgram(home, 'another-service'), undefined);
    });

    it('there is only what an install that was cut off left beside the list', () => {
      const { home, file } = account();
      writeFileSync(`${file}.new`, launchdPlist(spec()));
      assert.equal(installedProgram(home, LABEL), undefined);
    });

    it('the list is a directory', () => {
      const { home, file } = account();
      mkdirSync(file);
      assert.equal(installedProgram(home, LABEL), undefined);
    });

    it('the list is a link to a list somewhere else: an install writes a file of its own', () => {
      const { home, file } = account();
      writeFileSync(join(home, 'elsewhere.plist'), launchdPlist(spec()));
      symlinkSync(join(home, 'elsewhere.plist'), file);
      assert.equal(installedProgram(home, LABEL), undefined);
      // The same list in its own place is read.
      rmSync(file);
      writeFileSync(file, launchdPlist(spec()));
      assert.deepEqual(installedProgram(home, LABEL)?.args, ['run']);
    });

    it('the home directory is no absolute path or the label is no plain name', () => {
      const { home } = account(launchdPlist(spec()));
      const before = process.cwd();
      // From inside the home directory a relative path would find the list.
      process.chdir(home);
      try {
        for (const relative of ['', '.', './']) assert.equal(installedProgram(relative, LABEL), undefined);
      } finally {
        process.chdir(before);
      }
      for (const label of ['', '../slack-agent-bridge', 'has space', `${LABEL}.plist/..`]) {
        assert.equal(installedProgram(home, label), undefined, label);
      }
    });
  });

  it('does not wait for a named pipe in the place of the list', () => {
    const { home, file } = account();
    execFileSync('mkfifo', [file], { env: { PATH: '/usr/bin:/bin' } });
    // Asked in a process of its own with a time limit: a read that waits ends with that process.
    const script = [
      `import { installedProgram } from ${JSON.stringify(new URL('../../src/adapters/service-launchd.ts', import.meta.url).href)};`,
      'const [home, label] = process.argv.slice(1);',
      'process.stdout.write(JSON.stringify({ program: installedProgram(home, label) ?? null }));',
    ].join('\n');
    const output = execFileSync(process.execPath, ['--input-type=module', '--eval', script, home, LABEL], {
      env: { PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
      timeout: 20_000,
      killSignal: 'SIGKILL',
    });
    assert.deepEqual(JSON.parse(output), { program: null });
  });

  it('never throws, whatever it is asked', () => {
    const asked: readonly (readonly [unknown, unknown])[] = [
      [undefined, undefined],
      [null, LABEL],
      [7, LABEL],
      [{}, {}],
      ['/home/user', undefined],
      ['/home/user', null],
      ['/home/user', 7],
      [`/home/${String.fromCharCode(0)}user`, LABEL],
      ['/dev/null', LABEL],
    ];
    for (const [home, label] of asked) {
      assert.equal(installedProgram(home as never, label as never), undefined);
    }
  });
});
