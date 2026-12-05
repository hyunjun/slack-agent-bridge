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
    ];
    for (const [fields, words] of bad) assert.throws(() => launchdPlist(spec(fields)), words);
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
    assert.throws(() => plistPath('/home/user', '../x'), /service label/);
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
      await assert.rejects(
        ctx.service.install(ctx.spec),
        (error: NodeJS.ErrnoException) => error.code === 'EACCES',
      );
    } finally {
      chmodSync(dirname(ctx.file), 0o700);
    }
    assert.deepEqual(ctx.calls, [], 'launchd was not asked for anything');
    assert.equal(readFileSync(ctx.file, 'utf8'), 'the definition before\n');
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

  it('starts an installed service from its definition, and does nothing when it is loaded', async () => {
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
