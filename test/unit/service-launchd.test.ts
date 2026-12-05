import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  type CommandResult,
  createLaunchdService,
  EXIT_TIMEOUT_SEC,
  launchdPlist,
  plistPath,
  type ServiceSpec,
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
    ];
    for (const [fields, words] of bad) assert.throws(() => launchdPlist(spec(fields)), words);
  });

  it('is accepted by the system as a property list', {
    skip: process.platform === 'darwin' ? false : 'plutil exists on macOS only',
  }, () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-plist-')));
    try {
      const file = join(dir, 'service.plist');
      writeFileSync(file, launchdPlist(spec({ args: ['run', `it's <odd> & "quoted"`] })));
      const out = execFileSync('/usr/bin/plutil', ['-lint', file], {
        encoding: 'utf8',
        env: { PATH: '/usr/bin:/bin', LANG: 'C' },
      });
      assert.match(out, /OK/);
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
    const service = createLaunchdService({
      uid: 501,
      home,
      run: async (command, args) => {
        calls.push([command, ...args].join(' '));
        return { code: 0, stdout: '', stderr: '', ...answers(args) };
      },
    });
    const forHome = spec({ home, outputDir: join(home, 'state', 'logs') });
    return { home, calls, service, spec: forHome, file: plistPath(home, forHome.label) };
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
      `/bin/launchctl bootstrap gui/501 ${ctx.file}`,
    ]);
  });

  it('does not load a definition over a service launchd would not unload, and writes nothing', async () => {
    const ctx = setup((args) => (args[0] === 'print' ? { stdout: PRINT_RUNNING } : { code: 5 }));
    await assert.rejects(
      ctx.service.install(ctx.spec),
      /did not unload the service \(launchctl bootout exited with 5\)/,
    );
    assert.equal(existsSync(ctx.file), false);
    assert.equal(
      ctx.calls.some((call) => call.includes('bootstrap')),
      false,
    );
  });

  it('says so when launchd refuses to load the service', async () => {
    const ctx = setup((args) =>
      args[0] === 'print' ? { code: 113 } : args[0] === 'bootstrap' ? { code: 5 } : {},
    );
    await assert.rejects(
      ctx.service.install(ctx.spec),
      /did not load the service \(launchctl bootstrap exited with 5\)/,
    );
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

  it('restarts the daemon, and says so when the service is not loaded', async () => {
    const ok = setup(() => ({}));
    await ok.service.restart('slack-agent-bridge');
    assert.deepEqual(ok.calls, ['/bin/launchctl kickstart -k gui/501/slack-agent-bridge']);
    const missing = setup(() => ({ code: 113 }));
    await assert.rejects(missing.service.restart('slack-agent-bridge'), /did not restart the service/);
  });
});
