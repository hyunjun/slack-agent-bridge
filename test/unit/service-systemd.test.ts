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
  EXIT_TIMEOUT_SEC,
  SERVICE_POLL_MS,
  type ServiceSpec,
  type ServiceStatus,
  STOP_WAIT_MS,
  THROTTLE_SEC,
} from '../../src/adapters/service.ts';
import type { LaunchdService } from '../../src/adapters/service-launchd.ts';
import {
  createSystemdService,
  installedProgram,
  lingerCommand,
  SystemdError,
  type SystemdVerb,
  systemdUnit,
  unitPath,
} from '../../src/adapters/service-systemd.ts';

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

/**
 * Whether what was thrown is a failure of the service that names this verb and this exit status,
 * with these words in its message, and that says whether the user manager could be reached.
 */
const failure =
  (verb: SystemdVerb, code: number | undefined, words: RegExp, unreachable = false) =>
  (error: unknown): boolean =>
    error instanceof SystemdError &&
    error.name === 'SystemdError' &&
    error.verb === verb &&
    error.code === code &&
    error.unreachable === unreachable &&
    words.test(error.message);

// ----------------------------------------------------------------------------- systemd, as its manual says it reads a unit

/** A line that ends in a backslash which no backslash before it escapes: systemd joins it with the next. */
const JOINED = /(?:^|[^\\])(?:\\\\)*\\$/;

/** The signs systemd knows after a backslash, of which a unit of the bridge holds two. */
const ESCAPES: Readonly<Record<string, string>> = {
  '\\': '\\',
  '"': '"',
  "'": "'",
  s: ' ',
  n: '\n',
  t: '\t',
};

/** The words of a value, split at blanks and taken out of their quotes the way systemd does it. */
function wordsOf(value: string): string[] {
  const words: string[] = [];
  let at = 0;
  while (at < value.length) {
    while (value[at] === ' ' || value[at] === '\t') at += 1;
    if (at >= value.length) break;
    let word = '';
    let quote = '';
    for (; at < value.length; at += 1) {
      const sign = value[at] as string;
      if (quote === '' && (sign === ' ' || sign === '\t')) break;
      if (sign === '\\') {
        const escaped = value[at + 1] ?? '';
        if (!Object.hasOwn(ESCAPES, escaped)) throw new Error(`systemd refuses the escape \\${escaped}`);
        word += ESCAPES[escaped];
        at += 1;
      } else if (quote === '' && (sign === '"' || sign === "'")) quote = sign;
      else if (sign === quote) quote = '';
      else word += sign;
    }
    if (quote !== '') throw new Error('systemd refuses a quote that is not closed');
    words.push(word);
  }
  return words;
}

/** A value with its specifiers expanded: `%%` is the sign, and every other one stands for something else. */
function specifiers(value: string): string {
  return value.replace(/%(.?)/g, (_whole, next: string) => {
    if (next !== '%') throw new Error(`systemd expands %${next}`);
    return '%';
  });
}

/** A word of a command line as the program gets it: `$$` is the sign, a variable is expanded. */
function variables(word: string): string {
  if (word.startsWith('$') && word[1] !== '{' && word[1] !== '$') throw new Error('systemd expands the word');
  return word.replace(/\$(.?)/g, (whole, next: string) => {
    if (next === '{') throw new Error('systemd expands a variable');
    return next === '$' ? '$' : whole;
  });
}

/** A path systemd reads from the rest of a line, as it keeps it: without empty parts, `.` and a slash at the end. */
function keptPath(value: string): string {
  if (!value.startsWith('/')) throw new Error('systemd refuses a path that is not absolute');
  const parts = value.split('/').filter((part) => part !== '' && part !== '.');
  if (parts.includes('..')) throw new Error('systemd refuses a path with ".."');
  return `/${parts.join('/')}`;
}

/**
 * A unit as systemd reads it, by the rules of systemd.syntax(7), systemd.service(5) and
 * systemd.exec(5): what the daemon is started as. It throws where systemd would refuse the unit
 * or read something other than a plain value.
 */
function readAsSystemd(unit: string) {
  const lines: string[] = [];
  let begun = '';
  for (const raw of unit.split('\n')) {
    if (JOINED.test(raw)) begun += `${raw.slice(0, -1)} `;
    else {
      lines.push(begun + raw);
      begun = '';
    }
  }
  const values = new Map<string, string[]>();
  let section = '';
  for (const line of lines) {
    const text = line.replace(/^[ \t\r]+|[ \t\r]+$/g, '');
    if (text === '' || text.startsWith('#') || text.startsWith(';')) continue;
    if (text.startsWith('[')) {
      section = text;
      continue;
    }
    const at = text.indexOf('=');
    assert.ok(at > 0, `a line that assigns nothing: ${text}`);
    const key = `${section} ${text.slice(0, at).replace(/[ \t]+$/, '')}`;
    values.set(key, [...(values.get(key) ?? []), text.slice(at + 1).replace(/^[ \t]+/, '')]);
  }
  const one = (key: string): string => {
    const found = values.get(key) ?? [];
    assert.equal(found.length, 1, `${key} stands once`);
    return found[0] as string;
  };
  const [program = '', ...rest] = wordsOf(one('[Service] ExecStart')).map(specifiers);
  if (!program.startsWith('/') || program.endsWith('/') || /["'\\\p{Cc}]/u.test(program)) {
    throw new Error('systemd refuses the name of the program');
  }
  const argv = [program, ...rest].map(variables);
  assert.equal(argv[0], program, 'the process is given the name of its program');
  const environment: Record<string, string> = {};
  for (const value of values.get('[Service] Environment') ?? []) {
    for (const assignment of wordsOf(value).map(specifiers)) {
      const at = assignment.indexOf('=');
      environment[assignment.slice(0, at)] = assignment.slice(at + 1);
    }
  }
  const appended = (key: string): string => {
    const value = one(key);
    assert.ok(value.startsWith('append:'), `${key} adds to a file`);
    return keptPath(specifiers(value.slice('append:'.length)));
  };
  return {
    keys: [...values.keys()],
    one,
    program: argv,
    workingDirectory: keptPath(specifiers(one('[Service] WorkingDirectory'))),
    environment,
    output: appended('[Service] StandardOutput'),
    errors: appended('[Service] StandardError'),
  };
}

/** What systemd has to read from the unit of a definition. */
const asGiven = (given: ServiceSpec) => ({
  program: [given.node, given.entry, ...given.args],
  workingDirectory: given.workingDirectory,
  environment: { PATH: given.path, HOME: given.home, LANG: given.lang ?? 'C.UTF-8' },
  output: join(given.outputDir, 'daemon.out.log'),
  errors: join(given.outputDir, 'daemon.err.log'),
});

/** What systemd reads from a unit, in the same shape. */
const asRead = (unit: string) => {
  const { program, workingDirectory, environment, output, errors } = readAsSystemd(unit);
  return { program, workingDirectory, environment, output, errors };
};

/**
 * A variable in braces, which systemd expands in a command line. Put together here: written out
 * in a text, it reads like the placeholder of a template.
 */
const BRACED = ['$', '{HOME}'].join('');

/** Values that are hard to write into a unit and to read back from one. */
const ODD: readonly string[] = [
  'run',
  `it's <odd> & "quoted"`,
  `100% $HOME ${BRACED} $$ %h %%`,
  '$',
  '$HOME',
  BRACED,
  ';',
  '\\;',
  'a\\',
  '\\"',
  '"',
  "'",
  '-',
  '@',
  '#',
  '  spaces at both ends  ',
  'ExecStart=/bin/sh',
  '"/bin/sh" "-c"',
  `${BYTE_ORDER_MARK}a byte order mark in front`,
  `a line separator ${String.fromCharCode(0x2028)}, the last character of the plane ${String.fromCharCode(0xffff)}, one beyond it ${String.fromCodePoint(0x1f600)}`,
  '한글 경로',
];

describe('systemdUnit', () => {
  it('starts the daemon with its entry file and arguments, and again after every exit, as a unit of exactly these lines', () => {
    assert.equal(
      systemdUnit(spec()),
      [
        '# The service of the bridge. `service install` writes this file anew.',
        '[Unit]',
        'StartLimitIntervalSec=0',
        '',
        '[Service]',
        'Type=simple',
        'ExecStart="/opt/node/bin/node" "/home/user/.local/share/slack-agent-bridge/current/src/cli.ts" "run"',
        'WorkingDirectory=/home/user/.local/share/slack-agent-bridge/current',
        'Environment="PATH=/opt/node/bin:/usr/bin:/bin"',
        'Environment="HOME=/home/user"',
        'Environment="LANG=C.UTF-8"',
        'Restart=always',
        `RestartSec=${THROTTLE_SEC}`,
        `TimeoutStopSec=${EXIT_TIMEOUT_SEC}`,
        'KillMode=mixed',
        'OOMPolicy=continue',
        'UMask=0077',
        'StandardOutput=append:/home/user/.local/state/slack-agent-bridge/logs/daemon.out.log',
        'StandardError=append:/home/user/.local/state/slack-agent-bridge/logs/daemon.err.log',
        '',
        '[Install]',
        'WantedBy=default.target',
        '',
      ].join('\n'),
    );
    assert.deepEqual([THROTTLE_SEC, EXIT_TIMEOUT_SEC], [10, 90]);
  });

  it('never gives up on the daemon, asks it alone to stop and kills what is left of its group', () => {
    const unit = readAsSystemd(systemdUnit(spec()));
    assert.equal(unit.one('[Service] Type'), 'simple');
    assert.equal(unit.one('[Service] Restart'), 'always');
    assert.equal(unit.one('[Service] RestartSec'), String(THROTTLE_SEC));
    assert.equal(unit.one('[Unit] StartLimitIntervalSec'), '0', 'no limit on how often it is started');
    assert.equal(unit.one('[Service] TimeoutStopSec'), String(EXIT_TIMEOUT_SEC));
    assert.equal(unit.one('[Service] KillMode'), 'mixed');
    assert.equal(unit.one('[Install] WantedBy'), 'default.target');
  });

  it('gives the daemon exactly PATH, HOME and LANG, and files only the owner can read', () => {
    const unit = readAsSystemd(systemdUnit(spec()));
    assert.deepEqual(Object.entries(unit.environment), [
      ['PATH', '/opt/node/bin:/usr/bin:/bin'],
      ['HOME', '/home/user'],
      ['LANG', 'C.UTF-8'],
    ]);
    assert.equal(unit.one('[Service] UMask'), '0077');
    assert.equal(readAsSystemd(systemdUnit(spec({ lang: 'ko_KR.UTF-8' }))).environment.LANG, 'ko_KR.UTF-8');
    // Nothing else of the unit reaches the environment of the daemon.
    for (const key of unit.keys) assert.doesNotMatch(key, /EnvironmentFile|PassEnvironment|UnsetEnvironment/);
  });

  it('sends what the daemon prints outside its log to files in the output directory, added at their end', () => {
    const unit = systemdUnit(spec());
    assert.ok(
      unit.includes(
        '\nStandardOutput=append:/home/user/.local/state/slack-agent-bridge/logs/daemon.out.log\n',
      ),
    );
    assert.ok(
      unit.includes(
        '\nStandardError=append:/home/user/.local/state/slack-agent-bridge/logs/daemon.err.log\n',
      ),
    );
  });

  it('writes a word of the program in quotes, a backslash before a backslash and a quote, "%" and "$" twice', () => {
    const unit = systemdUnit(
      spec({
        node: '/opt/my node 100%/bin/node',
        entry: '/tmp/a "b"/$HOME/cli.ts',
        args: ['run', 'back\\slash', "it's", `100% ${BRACED} $$`, ';'],
      }),
    );
    assert.ok(
      unit.includes(
        [
          '\nExecStart="/opt/my node 100%%/bin/node"',
          '"/tmp/a \\"b\\"/$$HOME/cli.ts"',
          '"run"',
          '"back\\\\slash"',
          '"it\'s"',
          `"100%% $${BRACED} $$$$"`,
          '";"\n',
        ].join(' '),
      ),
      unit,
    );
  });

  it('writes an assignment of the environment in quotes, with "%" twice and "$" as it is', () => {
    const unit = systemdUnit(
      spec({ path: '/opt/my tools/100%:/usr/$bin:/a"b\\c', home: '/home/user/$HOME 50%', lang: 'C' }),
    );
    assert.ok(unit.includes('\nEnvironment="PATH=/opt/my tools/100%%:/usr/$bin:/a\\"b\\\\c"\n'), unit);
    assert.ok(unit.includes('\nEnvironment="HOME=/home/user/$HOME 50%%"\n'), unit);
    assert.ok(unit.includes('\nEnvironment="LANG=C"\n'), unit);
  });

  it('writes the working directory and the output files as the rest of their lines, with "%" twice', () => {
    const unit = systemdUnit(
      spec({ workingDirectory: '/srv/my bridge "100%" $x \\y', outputDir: '/var/log/my bridge 100% ' }),
    );
    assert.ok(unit.includes('\nWorkingDirectory=/srv/my bridge "100%%" $x \\y\n'), unit);
    assert.ok(unit.includes('\nStandardOutput=append:/var/log/my bridge 100%% /daemon.out.log\n'), unit);
    assert.ok(unit.includes('\nStandardError=append:/var/log/my bridge 100%% /daemon.err.log\n'), unit);
  });

  it('writes every value so that a path or an argument cannot add a directive', () => {
    const plain = readAsSystemd(systemdUnit(spec()));
    const given = spec({
      entry: '/tmp/a" "ExecStartPre=/bin/sh/cli.ts',
      args: ['run', '" ; /bin/sh -c "true', 'KillMode=none', '[Service]', '#'],
      path: '/usr/bin:/bin" "LD_PRELOAD=/tmp/x',
      home: '/home/user" SECRET=1 "',
      workingDirectory: '/srv/bridge Environment=SECRET=1',
    });
    const unit = systemdUnit(given);
    assert.equal(unit.split('\n').length, systemdUnit(spec()).split('\n').length, 'no line was added');
    const read = readAsSystemd(unit);
    assert.deepEqual(read.keys, plain.keys, 'no directive was added');
    assert.deepEqual(Object.keys(read.environment), ['PATH', 'HOME', 'LANG']);
    assert.deepEqual(asRead(unit), asGiven(given));
  });

  it('is read back, by the rules of systemd, exactly as it was given', () => {
    const given = spec({
      node: '/opt/my node 100% #1/bin/node',
      entry: `/tmp/a&b/${ODD[1]}/${ODD[2]}/cli.ts`,
      args: ODD,
      workingDirectory: `/srv/my bridge "100%" $HOME ${BRACED} \\n ; #/current`,
      home: `/home/user/${ODD[2]} "x" \\`,
      path: '/opt/node/bin:/usr/bin:/home/user/my tools/100%/$bin/"q"/\\',
      lang: 'ko_KR.UTF-8',
      outputDir: '/var/log/my bridge 100% $x "y" \\z ',
    });
    assert.deepEqual(asRead(systemdUnit(given)), asGiven(given));
  });

  it('is read back as it was given, whatever the values of a definition that can be written hold', () => {
    /** Numbers that are the same in every run. */
    let state = 20_261_206;
    const random = (): number => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return state / 2 ** 32;
    };
    const pick = <T>(of: readonly T[]): T => of[Math.floor(random() * of.length)] as T;
    const SIGNS: readonly string[] = [
      ...['a', 'Z', '7', ' ', '.', '-', '_', '=', '#', ';', '&', '<', '@', ':', '+', '!', '|', '~', '*'],
      ...['%', '%%', '%h', '$', '$$', '${', '}', '$HOME', '\\', '\\\\', '"', "'", '\\"', '\\s', '\\n', '한'],
    ];
    const text = (signs: readonly string[] = SIGNS): string =>
      Array.from({ length: 1 + Math.floor(random() * 6) }, () => pick(signs)).join('');
    /** A part of a path: no slash, and not one of the two parts that stand for a directory. */
    const part = (signs: readonly string[] = SIGNS): string => `p${text(signs)}`;
    /** What the name of a program can hold: no quote, no backslash, no dollar sign. */
    const NAME = SIGNS.filter((sign) => !/["'\\$]/.test(sign));
    for (let round = 0; round < 400; round += 1) {
      const given = spec({
        node: `/${part(NAME)}/${part(NAME)}`,
        entry: `/${part()}/${part()}`,
        args: Array.from({ length: Math.floor(random() * 5) }, () => text()),
        workingDirectory: `/${part()}/${part()}x`,
        home: `/${part()}`,
        // A colon would end an entry of the PATH.
        path: `/${part(SIGNS.filter((sign) => sign !== ':'))}:/${part(NAME.filter((sign) => sign !== ':'))}`,
        lang: text(),
        outputDir: `/${part()}/${part()}`,
      });
      assert.deepEqual(asRead(systemdUnit(given)), asGiven(given), `round ${round}`);
    }
  });

  it('takes a working directory and an output directory that systemd keeps as they are', () => {
    for (const workingDirectory of [
      '/',
      '/srv',
      '/srv/a b',
      '/srv/two backslashes\\\\',
      '/srv/...',
      '/srv/.a',
    ]) {
      const given = spec({ workingDirectory, outputDir: workingDirectory });
      assert.deepEqual(asRead(systemdUnit(given)), asGiven(given), workingDirectory);
    }
  });

  it('refuses a definition that systemd would misread', () => {
    const NOT_KEPT = /must be a path without empty parts, "\." or "\.\.", and without a slash at the end$/;
    const PROGRAM =
      /^the node binary must not hold a quote, a backslash or a dollar sign, or end with a slash$/;
    const bad: readonly (readonly [Partial<ServiceSpec>, RegExp])[] = [
      [{ label: '' }, /service label/],
      [{ label: 'has space' }, /service label/],
      [{ label: '../evil' }, /service label/],
      [{ label: 'a@b' }, /service label/],
      [{ label: undefined as never }, /service label/],
      [{ node: 'node' }, /node binary must be an absolute path/],
      [{ entry: 'src/cli.ts' }, /entry file must be an absolute path/],
      [{ workingDirectory: '.' }, /working directory must be an absolute path/],
      [{ home: '~' }, /home directory must be an absolute path/],
      [{ outputDir: 'logs' }, /output directory must be an absolute path/],
      [{ path: '' }, /PATH must not be empty/],
      [{ path: '/usr/bin:bin' }, /every entry of PATH must be an absolute path/],
      [{ path: '/usr/bin:' }, /every entry of PATH must be an absolute path/],
      // A unit is read line by line: a line break in a value would begin a directive.
      [{ entry: '/tmp/a\nKillMode=none/cli.ts' }, /entry file must not hold control characters/],
      [{ args: ['run\nExecStartPre=/bin/sh'] }, /an argument must not hold control characters/],
      [{ home: '/home/user\rx' }, /home directory must not hold control characters/],
      [{ workingDirectory: '/srv/a\nb' }, /working directory must not hold control characters/],
      [{ outputDir: '/var/log\n/x' }, /output directory must not hold control characters/],
      [{ args: ['run', ''] }, /an argument must not be empty/],
      [{ args: ['run\u0000'] }, /an argument must not hold control characters/],
      [{ lang: '' }, /LANG must not be empty/],
      [{ lang: 'ko_KR\tUTF-8' }, /LANG must not hold control characters/],
      [{ path: `/usr/bin:/opt/${String.fromCharCode(0x9b)}/bin` }, /PATH must not hold control characters/],
      // Half of a surrogate pair cannot be written into a file: another character takes its place.
      [{ entry: `/tmp/a${HALF_PAIR}/cli.ts` }, /entry file must be text that is read back as it is written/],
      [{ path: `/usr/bin:/opt/${HALF_PAIR}` }, /PATH must be text that is read back as it is written/],
      [{ args: ['run', 7 as never] }, /an argument must not be empty/],
      [{ args: 'run' as never, node: undefined as never }, /node binary must be an absolute path/],
      // A text would be taken letter by letter, and what is nothing at all cannot be gone through.
      [{ args: 'run' as never }, /^the arguments must be a list$/],
      [{ args: undefined as never }, /^the arguments must be a list$/],
      [{ args: { 0: 'run', length: 1 } as never }, /^the arguments must be a list$/],
      // systemd takes no quote and no backslash in the name of a program, and no directory.
      [{ node: '/opt/a"b/node' }, PROGRAM],
      [{ node: "/opt/a'b/node" }, PROGRAM],
      [{ node: '/opt/a\\b/node' }, PROGRAM],
      [{ node: '/opt/node/bin/' }, PROGRAM],
      // It expands variables in the name it gives the process, where "$$" would name another file.
      [{ node: `/opt/${BRACED}/node` }, PROGRAM],
      [{ node: '/opt/a$b/node' }, PROGRAM],
      // systemd refuses a unit over ".." in these two, and rewrites the others.
      [{ workingDirectory: '/srv/../etc' }, NOT_KEPT],
      [{ workingDirectory: '/srv//bridge' }, NOT_KEPT],
      [{ workingDirectory: '/srv/./bridge' }, NOT_KEPT],
      [{ workingDirectory: '/srv/bridge/' }, NOT_KEPT],
      [{ workingDirectory: '//' }, NOT_KEPT],
      [{ outputDir: '/var/log/../x' }, NOT_KEPT],
      [{ outputDir: '/var//log' }, NOT_KEPT],
      [{ outputDir: '/var/log/' }, NOT_KEPT],
      // systemd drops a space at the end of a line, and joins a line that ends in a backslash with the next.
      [
        { workingDirectory: '/srv/bridge ' },
        /^the working directory must not end with a space or with a backslash$/,
      ],
      [
        { workingDirectory: '/srv/bridge\\' },
        /^the working directory must not end with a space or with a backslash$/,
      ],
      [
        { workingDirectory: '/srv/bridge\\\\\\' },
        /^the working directory must not end with a space or with a backslash$/,
      ],
    ];
    // Each is a failure of the definition: no systemctl was run, so there is no exit status.
    for (const [fields, words] of bad) {
      assert.throws(
        () => systemdUnit(spec(fields)),
        failure('unit', undefined, words),
        JSON.stringify(fields),
      );
    }
  });

  it('refuses, or writes another way, what systemd would not read back as it stands', () => {
    // Each value is put into the unit as it stands, the way it would be written without the rule
    // that refuses or escapes it. systemd then refuses the unit or reads another value.
    const unit = systemdUnit(spec());
    const WORKING = 'WorkingDirectory=/home/user/.local/share/slack-agent-bridge/current';
    const asItStands: readonly (readonly [written: string, instead: string, meant: Partial<ServiceSpec>])[] =
      [
        [WORKING, 'WorkingDirectory=/srv/bridge\\', { workingDirectory: '/srv/bridge\\' }],
        [WORKING, 'WorkingDirectory=/srv/bridge ', { workingDirectory: '/srv/bridge ' }],
        [WORKING, 'WorkingDirectory=/srv/../etc', { workingDirectory: '/srv/../etc' }],
        [WORKING, 'WorkingDirectory=/srv//bridge', { workingDirectory: '/srv//bridge' }],
        [WORKING, 'WorkingDirectory=/srv/bridge/', { workingDirectory: '/srv/bridge/' }],
        [WORKING, 'WorkingDirectory=/srv/100%', { workingDirectory: '/srv/100%' }],
        ['"/opt/node/bin/node"', '"/opt/a\\\\b/node"', { node: '/opt/a\\b/node' }],
        ['"/opt/node/bin/node"', `"/opt/$${BRACED}/node"`, { node: `/opt/${BRACED}/node` }],
        ['"run"', '"100%"', { args: ['100%'] }],
        ['"run"', `"${BRACED}"`, { args: [BRACED] }],
        ['"run"', '"$HOME"', { args: ['$HOME'] }],
        ['"run"', '"a\\b"', { args: ['a\\b'] }],
        ['"run"', '"a"b"', { args: ['a"b'] }],
        ['"PATH=/opt/node/bin:/usr/bin:/bin"', '"PATH=/opt/100%:/bin"', { path: '/opt/100%:/bin' }],
        ['"PATH=/opt/node/bin:/usr/bin:/bin"', 'PATH=/opt/my tools:/bin', { path: '/opt/my tools:/bin' }],
      ];
    for (const [written, instead, meant] of asItStands) {
      assert.ok(unit.includes(written), written);
      let read: unknown;
      try {
        read = asRead(unit.replace(written, () => instead));
      } catch {
        read = 'refused';
      }
      assert.notDeepEqual(read, asGiven(spec(meant)), instead);
    }
  });
});

describe('unitPath', () => {
  it('is the unit of the label among the units of the account', () => {
    assert.equal(
      unitPath('/home/user', 'slack-agent-bridge'),
      '/home/user/.config/systemd/user/slack-agent-bridge.service',
    );
    for (const label of ['../x', '', 'a b', 'a/b', undefined, null, 7]) {
      assert.throws(
        () => unitPath('/home/user', label as never),
        failure('unit', undefined, /service label/),
      );
    }
  });
});

describe('SystemdError', () => {
  it('is an error that names the verb and the exit status, and keeps its message', () => {
    const error = new SystemdError('systemd did not start the service', 'start', 5);
    assert.ok(error instanceof Error);
    assert.equal(error.name, 'SystemdError');
    assert.equal(error.message, 'systemd did not start the service');
    assert.deepEqual(
      [error.verb, error.code, error.unreachable, error.cause],
      ['start', 5, false, undefined],
    );
  });

  it('has an exit status that is a whole number, or none', () => {
    const codes: readonly (readonly [unknown, number | undefined])[] = [
      [0, 0],
      [5, 5],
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
      assert.equal(new SystemdError('a failure', 'show', given as never).code, kept, String(given));
    }
    assert.equal(new SystemdError('a failure', 'unit').code, undefined);
  });

  it('says that the user manager could not be reached only when it is told so', () => {
    assert.equal(new SystemdError('a failure', 'show', 1, { unreachable: true }).unreachable, true);
    for (const told of [false, undefined, 'yes', 1]) {
      assert.equal(
        new SystemdError('a failure', 'show', 1, { unreachable: told as never }).unreachable,
        false,
      );
    }
  });

  it('carries the error of the system behind it as its cause', () => {
    const cause = new Error('the system said no');
    assert.equal(new SystemdError('a failure', 'unit', undefined, { cause }).cause, cause);
  });
});

describe('createSystemdService', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  const LABEL = 'slack-agent-bridge';
  const UNIT = 'slack-agent-bridge.service';
  const SHOW = `systemctl --user show --property=ActiveState,SubState,MainPID,ExecMainCode,ExecMainStatus ${UNIT}`;
  const RELOAD = 'systemctl --user daemon-reload';
  const ENABLE = `systemctl --user enable ${UNIT}`;
  const DISABLE = `systemctl --user disable ${UNIT}`;
  const START = `systemctl --user start ${UNIT}`;
  const STOP = `systemctl --user stop ${UNIT}`;
  const RESTART = `systemctl --user restart ${UNIT}`;
  const RESET = `systemctl --user reset-failed ${UNIT}`;

  /**
   * What `systemctl show` prints for a service in that state: `how` is how the last daemon ended
   * (1 it exited, 2 a signal killed it, 3 it dumped core) and `exit` what with.
   */
  const shown = (active: string, sub: string, pid = 0, how = 0, exit = 0): string =>
    [
      `MainPID=${pid}`,
      `ExecMainCode=${how}`,
      `ExecMainStatus=${exit}`,
      `ActiveState=${active}`,
      `SubState=${sub}`,
      '',
    ].join('\n');
  const SHOW_RUNNING = shown('active', 'running', 4242);
  /** Between two starts of a daemon that exited with 78. */
  const SHOW_WAITING = shown('activating', 'auto-restart', 0, 1, 78);
  /** A service systemd is stopping: its daemon was told to stop and is not gone yet. */
  const SHOW_STOPPING = shown('deactivating', 'stop-sigterm', 4242);
  /** Stopped by hand or never started. systemd says the same of a unit it does not know. */
  const SHOW_GONE = shown('inactive', 'dead');

  /**
   * A service with a runner that answers by the verb of `systemctl` (`loginctl` for the other
   * program), and a wait that takes no time.
   */
  const setup = (
    answers: (verb: string, args: readonly string[]) => Partial<CommandResult>,
    runtimeDir?: string,
  ) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-systemd-')));
    roots.push(home);
    const calls: string[] = [];
    const envs: Readonly<Record<string, string>>[] = [];
    /** How long the service waited each time it looked again; no real time passes. */
    const naps: number[] = [];
    const service = createSystemdService({
      uid: 1000,
      home,
      ...(runtimeDir === undefined ? {} : { runtimeDir }),
      run: async (command, args, env) => {
        calls.push([command, ...args].join(' '));
        envs.push(env);
        const verb = command === 'systemctl' ? (args[1] ?? '') : command;
        return { code: 0, stdout: '', stderr: '', ...answers(verb, args) };
      },
      sleep: async (ms) => {
        naps.push(ms);
      },
    });
    const forHome = spec({ home, outputDir: join(home, 'state', 'logs') });
    return { home, calls, envs, naps, service, spec: forHome, file: unitPath(home, forHome.label) };
  };
  type Context = ReturnType<typeof setup>;

  const withUnit = (ctx: Context, text: string = systemdUnit(ctx.spec)): void => {
    mkdirSync(dirname(ctx.file), { recursive: true });
    writeFileSync(ctx.file, text);
  };
  /** The calls that are not a look at the service. */
  const acts = (ctx: Context): string[] => ctx.calls.filter((call) => call !== SHOW);
  const waited = (ctx: Context): number => ctx.naps.reduce((sum, ms) => sum + ms, 0);

  /** A service that systemd stops and starts at once: it runs or it is gone. */
  const obedient = (state: 'running' | 'gone') => {
    const machine = { state };
    const answers = (verb: string): Partial<CommandResult> => {
      if (verb === 'show') return { stdout: machine.state === 'running' ? SHOW_RUNNING : SHOW_GONE };
      if (verb === 'stop') machine.state = 'gone';
      if (verb === 'start' || verb === 'restart') machine.state = 'running';
      return {};
    };
    return { machine, answers };
  };

  describe('status reads the state of the service by the table of the header', () => {
    const rows: readonly (readonly [name: string, said: string, status: ServiceStatus])[] = [
      ['a daemon that runs', SHOW_RUNNING, { loaded: true, running: true, pid: 4242 }],
      [
        'an active service without a main process',
        shown('active', 'exited'),
        { loaded: true, running: false },
      ],
      ['a service that reloads', shown('reloading', 'reload', 77), { loaded: true, running: true, pid: 77 }],
      [
        'a service that is refreshed',
        shown('refreshing', 'refresh', 77),
        { loaded: true, running: true, pid: 77 },
      ],
      [
        'a daemon that is being started',
        shown('activating', 'start', 4242),
        { loaded: true, running: false, pid: 4242 },
      ],
      [
        'the time between two starts of a daemon that exited',
        SHOW_WAITING,
        { loaded: true, running: false, lastExitCode: 78 },
      ],
      [
        'the time between two starts of a daemon that exited with 0',
        shown('activating', 'auto-restart', 0, 1, 0),
        { loaded: true, running: false, lastExitCode: 0 },
      ],
      [
        'the time between two starts of a daemon a signal killed',
        shown('activating', 'auto-restart-queued', 0, 2, 9),
        { loaded: true, running: false, lastExitCode: 137 },
      ],
      [
        'the time between two starts of a daemon that dumped core',
        shown('activating', 'auto-restart', 0, 3, 6),
        { loaded: true, running: false, lastExitCode: 134 },
      ],
      ['a daemon that is being stopped', SHOW_STOPPING, { loaded: true, running: false, pid: 4242 }],
      [
        'a daemon that is gone while what it left is killed',
        shown('deactivating', 'final-sigkill', 0, 1, 0),
        { loaded: true, running: false, lastExitCode: 0 },
      ],
      ['a service that was never started, or a unit systemd does not know', SHOW_GONE, { loaded: false }],
      ['a service that was stopped by hand', shown('inactive', 'dead', 0, 1, 0), { loaded: false }],
      ['a service that failed for good', shown('failed', 'failed', 0, 2, 9), { loaded: false }],
      [
        'a daemon that exited, on its way to being started again',
        shown('inactive', 'dead-before-auto-restart', 0, 1, 0),
        { loaded: true, running: false, lastExitCode: 0 },
      ],
      [
        'a daemon that failed, on its way to being started again',
        shown('failed', 'failed-before-auto-restart', 0, 1, 1),
        { loaded: true, running: false, lastExitCode: 1 },
      ],
      [
        'a state this module does not know',
        shown('maintenance', 'cleaning'),
        { loaded: true, running: false },
      ],
      [
        'a state this module does not know, with a main process',
        shown('thawing', 'thaw', 4242),
        { loaded: true, running: false, pid: 4242 },
      ],
      [
        'an answer with other lines around the ones it asked for',
        `Id=${UNIT}\nNames=${UNIT}\n${SHOW_WAITING}Result=exit-code\nExecMainStatus=3\n`,
        { loaded: true, running: false, lastExitCode: 3 },
      ],
      [
        'an answer that names numbers that are none',
        'ActiveState=activating\nSubState=auto-restart\nMainPID=\nExecMainCode=exited\nExecMainStatus=-1\n',
        { loaded: true, running: false },
      ],
    ];
    for (const [name, said, status] of rows) {
      it(name, async () => {
        const ctx = setup(() => ({ stdout: said }));
        assert.deepEqual(await ctx.service.status(LABEL), status);
        assert.deepEqual(ctx.calls, [SHOW]);
      });
    }
  });

  it('takes only the answer of systemd that the service is inactive or failed for not loaded', async () => {
    // systemctl could not be started, was ended over its time limit, or failed for another reason.
    for (const code of [1, 3, 5, 127, -1]) {
      const unknown = setup(() => ({ code, stdout: SHOW_GONE }));
      await assert.rejects(
        unknown.service.status(LABEL),
        failure(
          'show',
          code,
          new RegExp(`^systemd did not say how the service stands \\(systemctl show exited with ${code}\\)$`),
        ),
        String(code),
      );
      // Nothing is concluded from it: a service that may still run is neither stopped nor started.
      withUnit(unknown);
      await assert.rejects(unknown.service.stop(LABEL), failure('show', code, /did not say how/));
      await assert.rejects(unknown.service.start(LABEL), failure('show', code, /did not say how/));
      await assert.rejects(unknown.service.uninstall(LABEL), failure('show', code, /did not say how/));
      assert.deepEqual(acts(unknown), [], String(code));
      assert.equal(existsSync(unknown.file), true, 'the unit stays');
    }
    // An answer that names no state says nothing either, whatever systemctl exited with.
    for (const stdout of ['', 'SubState=dead\nMainPID=0\n', 'ActiveState=\nSubState=dead\n', undefined]) {
      const silent = setup(() => ({ stdout: stdout as never }));
      await assert.rejects(
        silent.service.status(LABEL),
        failure(
          'show',
          undefined,
          /^systemd did not say how the service stands \(systemctl show named no state\)$/,
        ),
        String(stdout),
      );
      await assert.rejects(silent.service.stop(LABEL), failure('show', undefined, /named no state/));
      assert.deepEqual(acts(silent), []);
    }
  });

  describe('tells a user manager that cannot be reached apart from every other failure', () => {
    const UNREACHED =
      /^the user manager of the account could not be reached \(systemctl (\S+) exited with 1\)$/;
    const said: readonly string[] = [
      'Failed to connect to bus: No such file or directory',
      'Failed to connect to bus: No medium found',
      'Failed to connect to bus: Permission denied',
      'Failed to connect to bus: $DBUS_SESSION_BUS_ADDRESS and $XDG_RUNTIME_DIR not defined (consider using --machine=<user>@.host --user to connect to bus of other user)',
      'Failed to connect to user scope bus via local transport: No such file or directory',
      'Failed to connect to user scope bus via local transport: Operation not permitted (consider using --machine=<user>@.host --user to connect to bus of other user)',
      'a line before it\nFailed to connect to bus: Connection refused\n',
    ];
    for (const stderr of said) {
      it(`when systemctl says "${stderr.trim().split('\n').at(-1)?.slice(0, 70)}"`, async () => {
        const ctx = setup(() => ({ code: 1, stderr }));
        withUnit(ctx, 'the definition before\n');
        const acted: readonly (readonly [SystemdVerb, () => Promise<unknown>])[] = [
          ['show', () => ctx.service.status(LABEL)],
          ['show', () => ctx.service.install(ctx.spec)],
          ['show', () => ctx.service.uninstall(LABEL)],
          ['show', () => ctx.service.stop(LABEL)],
          ['show', () => ctx.service.start(LABEL)],
          ['restart', () => ctx.service.restart(LABEL)],
        ];
        for (const [verb, act] of acted) {
          await assert.rejects(act(), (error: unknown) => {
            assert.ok(failure(verb, 1, UNREACHED, true)(error), `${verb}: ${String(error)}`);
            return true;
          });
        }
        // Nothing was changed for a manager that cannot be reached: what is installed is left alone.
        assert.equal(readFileSync(ctx.file, 'utf8'), 'the definition before\n');
        assert.deepEqual(readdirSync(dirname(ctx.file)), [UNIT]);
        assert.deepEqual(acts(ctx), [RESTART]);
      });
    }

    it('and says of every other failure that the manager was reached', async () => {
      const others: readonly string[] = [
        '',
        `Failed to restart ${UNIT}: Unit ${UNIT} not found.`,
        'Failed to get properties: Connection reset by peer',
        'Failed to connect to the network',
        'Could not connect to anything',
      ];
      for (const stderr of others) {
        const ctx = setup(() => ({ code: 1, stderr }));
        await assert.rejects(
          ctx.service.status(LABEL),
          failure('show', 1, /^systemd did not say/, false),
          stderr,
        );
        await assert.rejects(
          ctx.service.restart(LABEL),
          failure('restart', 1, /^systemd did not restart/, false),
          stderr,
        );
      }
      // What the runner hands over in the place of the text is no word of systemctl.
      const mute = setup(() => ({ code: 1, stderr: undefined as never }));
      await assert.rejects(mute.service.status(LABEL), failure('show', 1, /^systemd did not say/, false));
    });
  });

  it('hands both programs the runtime directory of the account: the one of the environment, else /run/user/<uid>', async () => {
    const dirs: readonly (readonly [string | undefined, string])[] = [
      ['/run/user/4321', '/run/user/4321'],
      ['/tmp/a runtime dir', '/tmp/a runtime dir'],
      [undefined, '/run/user/1000'],
      ['', '/run/user/1000'],
      ['run/user/4321', '/run/user/1000'],
      ['/run/user/43\n21', '/run/user/1000'],
      [7 as never, '/run/user/1000'],
    ];
    for (const [given, used] of dirs) {
      const ctx = setup((verb) => (verb === 'show' ? { stdout: SHOW_RUNNING } : {}), given);
      await ctx.service.status(LABEL);
      await ctx.service.install(ctx.spec);
      await ctx.service.restart(LABEL);
      await ctx.service.stop(LABEL).catch(() => {});
      await ctx.service.lingering();
      await ctx.service.enableLinger();
      assert.equal(ctx.envs.length, ctx.calls.length);
      for (const env of ctx.envs) assert.deepEqual(env, { XDG_RUNTIME_DIR: used }, String(given));
      // Every call of systemctl is one to the user manager.
      for (const call of ctx.calls) assert.match(call, /^(?:systemctl --user |loginctl )/);
    }
  });

  it('installs a service that is not loaded: writes the unit, makes the output directory, enables and starts it', async () => {
    const { answers } = obedient('gone');
    const ctx = setup(answers);
    await ctx.service.install(ctx.spec);
    assert.equal(readFileSync(ctx.file, 'utf8'), systemdUnit(ctx.spec));
    assert.equal(statSync(ctx.file).mode & 0o777, 0o644);
    assert.equal(statSync(ctx.spec.outputDir).mode & 0o777, 0o700);
    assert.deepEqual(ctx.calls, [SHOW, RELOAD, ENABLE, START]);
    assert.deepEqual(readdirSync(dirname(ctx.file)), [UNIT], 'nothing beside the unit');
    assert.deepEqual(ctx.naps, []);
  });

  it('restarts a service that is loaded, so that the new definition takes effect', async () => {
    for (const said of [SHOW_RUNNING, SHOW_WAITING, SHOW_STOPPING]) {
      const ctx = setup((verb) => (verb === 'show' ? { stdout: said } : {}));
      await ctx.service.install(ctx.spec);
      assert.deepEqual(ctx.calls, [SHOW, RELOAD, ENABLE, RESTART], said);
    }
  });

  it('puts the new unit in place before systemd reads its units again, and asks how the service stands before that', async () => {
    const OLD = 'the definition before\n';
    const seen: string[] = [];
    const ctx = setup((verb) => {
      seen.push(`${verb}: ${readFileSync(ctx.file, 'utf8') === OLD ? 'old' : 'new'}`);
      return verb === 'show' ? { stdout: SHOW_RUNNING } : {};
    });
    withUnit(ctx, OLD);
    await ctx.service.install(ctx.spec);
    assert.deepEqual(seen, ['show: old', 'daemon-reload: new', 'enable: new', 'restart: new']);
    assert.equal(readFileSync(ctx.file, 'utf8'), systemdUnit(ctx.spec));
    assert.deepEqual(readdirSync(dirname(ctx.file)), [UNIT]);
  });

  it('stops at the first step systemd refuses, with the new unit in place', async () => {
    const steps: readonly (readonly [SystemdVerb, string, readonly string[], RegExp])[] = [
      [
        'daemon-reload',
        SHOW_GONE,
        [SHOW, RELOAD],
        /^systemd did not read the unit \(systemctl daemon-reload exited with 7\)$/,
      ],
      [
        'enable',
        SHOW_GONE,
        [SHOW, RELOAD, ENABLE],
        /^systemd did not enable the service \(systemctl enable exited with 7\)$/,
      ],
      [
        'start',
        SHOW_GONE,
        [SHOW, RELOAD, ENABLE, START],
        /^systemd did not start the service \(systemctl start exited with 7\)$/,
      ],
      [
        'restart',
        SHOW_RUNNING,
        [SHOW, RELOAD, ENABLE, RESTART],
        /^systemd did not restart the service \(systemctl restart exited with 7\)$/,
      ],
    ];
    for (const [refused, said, calls, words] of steps) {
      const ctx = setup((verb) => (verb === 'show' ? { stdout: said } : verb === refused ? { code: 7 } : {}));
      await assert.rejects(ctx.service.install(ctx.spec), failure(refused, 7, words));
      assert.deepEqual(ctx.calls, calls);
      assert.equal(readFileSync(ctx.file, 'utf8'), systemdUnit(ctx.spec), refused);
      assert.deepEqual(readdirSync(dirname(ctx.file)), [UNIT]);
    }
  });

  describe('puts a unit of its own, with mode 0644, where there was', () => {
    /** What is there before the install, and the umask the install runs under when it matters. */
    const cases: readonly (readonly [string, (file: string, home: string) => void, number?])[] = [
      [
        'a unit anybody could write',
        (file) => {
          writeFileSync(file, 'old\n');
          chmodSync(file, 0o666);
        },
      ],
      [
        'a unit nobody could write',
        (file) => {
          writeFileSync(file, 'old\n');
          chmodSync(file, 0o444);
        },
      ],
      [
        'a link to a file somewhere else',
        (file, home) => {
          writeFileSync(join(home, 'elsewhere.service'), 'elsewhere\n');
          symlinkSync(join(home, 'elsewhere.service'), file);
        },
      ],
      [
        'what an install that was cut off left beside it',
        (file) => writeFileSync(`${file}.new`, 'half a un'),
      ],
      [
        'a link beside it, under the name a new unit is written to',
        (file, home) => {
          writeFileSync(join(home, 'elsewhere.service'), 'elsewhere\n');
          symlinkSync(join(home, 'elsewhere.service'), `${file}.new`);
        },
      ],
      ['nothing, under a umask that makes new files for the owner alone', () => {}, 0o077],
      ['nothing, under a umask that takes nothing away', () => {}, 0o000],
    ];
    for (const [name, arrange, umask] of cases) {
      it(name, { skip: process.getuid?.() === 0 ? 'the superuser can write anywhere' : false }, async () => {
        const ctx = setup(obedient('gone').answers);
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
        assert.equal(readFileSync(ctx.file, 'utf8'), systemdUnit(ctx.spec));
        assert.deepEqual(readdirSync(dirname(ctx.file)), [UNIT]);
        if (name.includes('a link')) {
          assert.equal(readFileSync(join(ctx.home, 'elsewhere.service'), 'utf8'), 'elsewhere\n');
        }
      });
    }
  });

  it('leaves the service that runs alone when the new unit cannot be written', {
    skip: process.getuid?.() === 0 ? 'the superuser can write anywhere' : false,
  }, async () => {
    const ctx = setup(() => ({ stdout: SHOW_RUNNING }));
    withUnit(ctx, 'the definition before\n');
    chmodSync(dirname(ctx.file), 0o500);
    try {
      // A failure of the definition, in the system's own words and with its error behind it.
      await assert.rejects(
        ctx.service.install(ctx.spec),
        (error: unknown) =>
          failure('unit', undefined, /EACCES/)(error) &&
          (error as { cause?: NodeJS.ErrnoException }).cause?.code === 'EACCES',
      );
    } finally {
      chmodSync(dirname(ctx.file), 0o700);
    }
    assert.deepEqual(ctx.calls, [], 'systemd was not asked for anything');
    assert.equal(readFileSync(ctx.file, 'utf8'), 'the definition before\n');
  });

  it('touches nothing when the directory of the output or the directory of the units cannot be made', async () => {
    for (const blocked of ['state', '.config']) {
      const ctx = setup(() => ({ stdout: SHOW_RUNNING }));
      writeFileSync(join(ctx.home, blocked), 'a file where the directory would be\n');
      await assert.rejects(
        ctx.service.install(ctx.spec),
        (error: unknown) =>
          failure('unit', undefined, /ENOTDIR|EEXIST/)(error) &&
          typeof (error as { cause?: NodeJS.ErrnoException }).cause?.code === 'string',
        blocked,
      );
      assert.deepEqual(ctx.calls, [], 'systemd was not asked for anything');
      assert.equal(existsSync(ctx.file), false);
    }
  });

  it('says that it is the unit that failed when the new unit cannot take the place of what is there', async () => {
    const ctx = setup(() => ({ stdout: SHOW_GONE }));
    // A directory under the name of the unit: no file can be moved over it.
    mkdirSync(join(ctx.file, 'kept'), { recursive: true });
    await assert.rejects(
      ctx.service.install(ctx.spec),
      (error: unknown) =>
        failure('unit', undefined, /rename/)(error) &&
        typeof (error as { cause?: NodeJS.ErrnoException }).cause?.code === 'string',
    );
    assert.deepEqual(acts(ctx), [], 'systemd was asked to do nothing');
    assert.deepEqual(readdirSync(dirname(ctx.file)), [UNIT], 'no new unit is left');
    assert.deepEqual(readdirSync(ctx.file), ['kept']);
  });

  it('refuses a definition it would not write, before it touches anything', async () => {
    const ctx = setup(() => ({ stdout: SHOW_GONE }));
    await assert.rejects(
      ctx.service.install({ ...ctx.spec, node: 'node' }),
      failure('unit', undefined, /^the node binary must be an absolute path$/),
    );
    await assert.rejects(
      ctx.service.install({ ...ctx.spec, label: '../x' }),
      failure('unit', undefined, /^the service label must be /),
    );
    assert.deepEqual(ctx.calls, []);
    assert.equal(existsSync(join(ctx.home, '.config')), false);
    assert.equal(existsSync(join(ctx.home, 'state')), false);
  });

  it('uninstalls: stops and disables the service, removes the unit and has systemd forget it', async () => {
    const { machine, answers } = obedient('running');
    /** Whether the unit is there at each call of systemctl. */
    const seen: boolean[] = [];
    const ctx = setup((verb) => {
      seen.push(existsSync(ctx.file));
      return answers(verb);
    });
    withUnit(ctx);
    await ctx.service.uninstall(LABEL);
    assert.deepEqual(ctx.calls, [SHOW, STOP, SHOW, DISABLE, RELOAD, RESET]);
    assert.deepEqual(seen, [true, true, true, true, false, false], 'the unit is there until it is disabled');
    assert.equal(machine.state, 'gone');
    assert.equal(existsSync(ctx.file), false);
  });

  it('uninstalls a service that is not there: nothing to stop, nothing to disable', async () => {
    const ctx = setup(obedient('gone').answers);
    await ctx.service.uninstall(LABEL);
    assert.deepEqual(ctx.calls, [SHOW, RELOAD, RESET]);
    assert.equal(existsSync(ctx.file), false);
  });

  it('uninstalls a service that runs although its unit is gone: stops it, and disables nothing', async () => {
    const { machine, answers } = obedient('running');
    const ctx = setup(answers);
    await ctx.service.uninstall(LABEL);
    assert.deepEqual(ctx.calls, [SHOW, STOP, SHOW, RELOAD, RESET]);
    assert.equal(machine.state, 'gone');
  });

  it('has systemd forget at the end that the service failed, and takes no answer to that for a failure', async () => {
    // systemd refuses for a service it holds nothing of; the other answers are no failure of an uninstall either.
    const answers: readonly Partial<CommandResult>[] = [
      {},
      { code: 1, stderr: `Failed to reset failed state of unit ${UNIT}: Unit ${UNIT} not loaded.\n` },
      { code: 1, stderr: 'Failed to connect to bus: No such file or directory\n' },
      { code: 127 },
      { code: Number.NaN, stdout: undefined as never, stderr: undefined as never },
    ];
    for (const answer of answers) {
      const { machine, answers: obeys } = obedient('running');
      const ctx = setup((verb) => (verb === 'reset-failed' ? answer : obeys(verb)));
      withUnit(ctx);
      await ctx.service.uninstall(LABEL);
      assert.deepEqual(ctx.calls, [SHOW, STOP, SHOW, DISABLE, RELOAD, RESET], JSON.stringify(answer));
      assert.deepEqual(ctx.envs.at(-1), { XDG_RUNTIME_DIR: '/run/user/1000' });
      assert.equal(machine.state, 'gone');
      assert.equal(existsSync(ctx.file), false);
    }
  });

  it('asks systemd to forget a failure only of a service it has uninstalled', async () => {
    // Stopped by hand, started, restarted or installed anew, the service is one systemd goes on holding.
    const { answers } = obedient('running');
    const ctx = setup(answers);
    withUnit(ctx);
    await ctx.service.stop(LABEL);
    await ctx.service.start(LABEL);
    await ctx.service.restart(LABEL);
    await ctx.service.install(ctx.spec);
    await ctx.service.status(LABEL);
    assert.equal(ctx.calls.includes(RESET), false);
  });

  it('uninstalls what an install that was cut off left beside the unit as well, and nothing else', async () => {
    const ctx = setup(obedient('gone').answers);
    withUnit(ctx);
    writeFileSync(`${ctx.file}.new`, 'half a un');
    writeFileSync(join(dirname(ctx.file), 'another.service'), 'not the bridge\n');
    await ctx.service.uninstall(LABEL);
    assert.deepEqual(readdirSync(dirname(ctx.file)), ['another.service']);
  });

  it('keeps the unit of a service systemd does not stop or does not disable', async () => {
    const stuck = setup((verb) => (verb === 'show' ? { stdout: SHOW_RUNNING } : { code: 5 }));
    withUnit(stuck);
    await assert.rejects(
      stuck.service.uninstall(LABEL),
      failure('stop', 5, /^systemd did not stop the service \(systemctl stop exited with 5\)$/),
    );
    assert.deepEqual(acts(stuck), [STOP]);
    assert.equal(waited(stuck), STOP_WAIT_MS);
    assert.equal(existsSync(stuck.file), true);

    const enabled = setup((verb) =>
      verb === 'show' ? { stdout: SHOW_GONE } : verb === 'disable' ? { code: 1 } : {},
    );
    withUnit(enabled);
    await assert.rejects(
      enabled.service.uninstall(LABEL),
      failure('disable', 1, /^systemd did not disable the service \(systemctl disable exited with 1\)$/),
    );
    assert.deepEqual(enabled.calls, [SHOW, DISABLE]);
    assert.equal(existsSync(enabled.file), true);
  });

  it('keeps the unit it cannot remove, and says that it is the unit that failed', {
    skip: process.getuid?.() === 0 ? 'the superuser can write anywhere' : false,
  }, async () => {
    const ctx = setup(obedient('gone').answers);
    withUnit(ctx);
    chmodSync(dirname(ctx.file), 0o500);
    try {
      await assert.rejects(
        ctx.service.uninstall(LABEL),
        (error: unknown) =>
          failure('unit', undefined, /EACCES/)(error) &&
          (error as { cause?: NodeJS.ErrnoException }).cause?.code === 'EACCES',
      );
    } finally {
      chmodSync(dirname(ctx.file), 0o700);
    }
    assert.equal(readFileSync(ctx.file, 'utf8'), systemdUnit(ctx.spec));
    assert.deepEqual(ctx.calls, [SHOW, DISABLE], 'systemd was not told to forget a unit that is still there');
  });

  it('says so when systemd does not read its units again after the unit is removed', async () => {
    const ctx = setup((verb) =>
      verb === 'show' ? { stdout: SHOW_GONE } : verb === 'daemon-reload' ? { code: 1 } : {},
    );
    withUnit(ctx);
    await assert.rejects(
      ctx.service.uninstall(LABEL),
      failure(
        'daemon-reload',
        1,
        /^systemd did not read its units again \(systemctl daemon-reload exited with 1\)$/,
      ),
    );
    assert.equal(existsSync(ctx.file), false);
    assert.deepEqual(
      ctx.calls,
      [SHOW, DISABLE, RELOAD],
      'nothing is asked of a systemd that did not do that',
    );
  });

  it('stops the daemon and keeps its definition: resolves once the service is not loaded', async () => {
    const { machine, answers } = obedient('running');
    const ctx = setup(answers);
    withUnit(ctx);
    await ctx.service.stop(LABEL);
    assert.equal(machine.state, 'gone');
    // systemctl answers once the daemon is gone: one look before it, and one after.
    assert.deepEqual(ctx.calls, [SHOW, STOP, SHOW]);
    assert.deepEqual(ctx.naps, []);
    assert.equal(existsSync(ctx.file), true, 'the definition stays');

    ctx.calls.length = 0;
    await ctx.service.stop(LABEL);
    assert.deepEqual(ctx.calls, [SHOW], 'nothing to stop');
  });

  it('waits for a daemon that is still stopping when systemctl has answered', async () => {
    let looksWhileStopping = 0;
    let stopping = false;
    const ctx = setup((verb) => {
      // systemctl was ended at its time limit, or answered with an error, while the daemon stops.
      if (verb === 'stop') {
        stopping = true;
        return { code: 1, stderr: 'Job for the unit canceled.' };
      }
      if (verb !== 'show') return {};
      if (!stopping) return { stdout: SHOW_RUNNING };
      looksWhileStopping += 1;
      return { stdout: looksWhileStopping > 3 ? SHOW_GONE : SHOW_STOPPING };
    });
    await ctx.service.stop(LABEL);
    assert.deepEqual(acts(ctx), [STOP], 'systemd is asked once');
    assert.deepEqual(ctx.naps, [SERVICE_POLL_MS, SERVICE_POLL_MS, SERVICE_POLL_MS]);
  });

  it('says so when the service is still loaded after it has waited as long as a daemon may take', async () => {
    for (const said of [SHOW_RUNNING, SHOW_STOPPING, SHOW_WAITING]) {
      const ctx = setup((verb) => (verb === 'show' ? { stdout: said } : { code: 5 }));
      await assert.rejects(
        ctx.service.stop(LABEL),
        failure('stop', 5, /^systemd did not stop the service \(systemctl stop exited with 5\)$/),
      );
      assert.equal(waited(ctx), STOP_WAIT_MS);
      assert.equal(STOP_WAIT_MS > EXIT_TIMEOUT_SEC * 1000, true, 'the daemon gets its whole time to stop');
      assert.deepEqual(acts(ctx), [STOP], 'systemd is asked once');
    }
    // An answer of 0 for a service that stays loaded is named with that 0.
    const odd = setup((verb) => (verb === 'show' ? { stdout: SHOW_RUNNING } : {}));
    await assert.rejects(odd.service.stop(LABEL), failure('stop', 0, /systemctl stop exited with 0/));
  });

  it('resolves when the service is let go of during the last wait', async () => {
    // One look before the stop, one before every wait, and one after the last wait.
    const looks = STOP_WAIT_MS / SERVICE_POLL_MS + 2;
    let looked = 0;
    const ctx = setup((verb) => {
      if (verb !== 'show') return { code: 1 };
      looked += 1;
      return { stdout: looked < looks ? SHOW_STOPPING : SHOW_GONE };
    });
    await ctx.service.stop(LABEL);
    assert.equal(looked, looks);
    assert.equal(waited(ctx), STOP_WAIT_MS);
  });

  it('starts an installed service from its unit, which systemd reads again first, and does nothing when it runs', async () => {
    const { machine, answers } = obedient('gone');
    const ctx = setup(answers);
    withUnit(ctx);
    await ctx.service.start(LABEL);
    assert.equal(machine.state, 'running');
    assert.deepEqual(ctx.calls, [SHOW, RELOAD, START]);

    ctx.calls.length = 0;
    await ctx.service.start(LABEL);
    assert.deepEqual(ctx.calls, [SHOW]);
    assert.deepEqual(ctx.naps, [], 'neither a service that is gone nor one that runs is waited for');
  });

  it('does not start a service that was never installed, whatever systemd would say', async () => {
    const ctx = setup(obedient('gone').answers);
    await assert.rejects(
      ctx.service.start(LABEL),
      failure('unit', undefined, /^the service is not installed$/),
    );
    mkdirSync(dirname(ctx.file), { recursive: true });
    writeFileSync(`${ctx.file}.new`, systemdUnit(ctx.spec));
    await assert.rejects(
      ctx.service.start(LABEL),
      failure('unit', undefined, /^the service is not installed$/),
    );
    assert.deepEqual(acts(ctx), []);
  });

  it('starts nothing from what stands in the place of the unit and is no file', async () => {
    const places: readonly (readonly [string, (file: string) => void])[] = [
      ['a directory', (file) => mkdirSync(file)],
      ['a named pipe', (file) => execFileSync('mkfifo', [file], { env: { PATH: '/usr/bin:/bin' } })],
      ['a link that leads nowhere', (file) => symlinkSync(`${file}.gone`, file)],
      [
        'a link to a directory',
        (file) => {
          mkdirSync(`${file}.d`);
          symlinkSync(`${file}.d`, file);
        },
      ],
    ];
    for (const [what, put] of places) {
      const ctx = setup(obedient('gone').answers);
      mkdirSync(dirname(ctx.file), { recursive: true });
      put(ctx.file);
      await assert.rejects(
        ctx.service.start(LABEL),
        failure('unit', undefined, /^the service is not installed$/),
        what,
      );
      assert.deepEqual(acts(ctx), [], `${what}: systemd was asked only how the service stands`);
    }
    // A file behind a link is a unit: systemd reads it through the link.
    const linked = setup(obedient('gone').answers);
    mkdirSync(dirname(linked.file), { recursive: true });
    writeFileSync(join(linked.home, 'elsewhere.service'), systemdUnit(linked.spec));
    symlinkSync(join(linked.home, 'elsewhere.service'), linked.file);
    await linked.service.start(LABEL);
    assert.deepEqual(acts(linked), [RELOAD, START]);
  });

  it('says which step failed when systemd does not start the service', async () => {
    const reload = setup((verb) =>
      verb === 'show' ? { stdout: SHOW_GONE } : verb === 'daemon-reload' ? { code: 1 } : {},
    );
    withUnit(reload);
    await assert.rejects(
      reload.service.start(LABEL),
      failure(
        'daemon-reload',
        1,
        /^systemd did not read the unit \(systemctl daemon-reload exited with 1\)$/,
      ),
    );
    assert.deepEqual(reload.calls, [SHOW, RELOAD]);

    const start = setup((verb) =>
      verb === 'show' ? { stdout: SHOW_GONE } : verb === 'start' ? { code: 1 } : {},
    );
    withUnit(start);
    await assert.rejects(
      start.service.start(LABEL),
      failure('start', 1, /^systemd did not start the service \(systemctl start exited with 1\)$/),
    );
    assert.deepEqual(start.calls, [SHOW, RELOAD, START], 'systemd is asked once');
  });

  describe('start waits for a service that is loaded and not running until it runs or is not loaded', () => {
    it('waits for a service systemd is stopping, and starts it when it is gone', async () => {
      let looks = 0;
      const ctx = setup((verb) => {
        if (verb !== 'show') return {};
        looks += 1;
        return { stdout: looks > 3 ? SHOW_GONE : SHOW_STOPPING };
      });
      withUnit(ctx);
      await ctx.service.start(LABEL);
      assert.deepEqual(ctx.calls, [SHOW, SHOW, SHOW, SHOW, RELOAD, START]);
      assert.deepEqual(ctx.naps, [SERVICE_POLL_MS, SERVICE_POLL_MS, SERVICE_POLL_MS]);
    });

    it('starts nothing when systemd starts the daemon again by itself: it waits until the daemon runs', async () => {
      let looks = 0;
      const ctx = setup((verb) => {
        if (verb !== 'show') return { code: 5 };
        looks += 1;
        return { stdout: looks > 2 ? SHOW_RUNNING : SHOW_WAITING };
      });
      withUnit(ctx);
      await ctx.service.start(LABEL);
      assert.deepEqual(ctx.calls, [SHOW, SHOW, SHOW]);
      assert.deepEqual(ctx.naps, [SERVICE_POLL_MS, SERVICE_POLL_MS]);
    });

    for (const [name, said] of [
      ['whose daemon never runs', SHOW_WAITING],
      ['systemd never finishes stopping', SHOW_STOPPING],
    ] as const) {
      it(`gives up on a service ${name}, after it has waited as long as a stop waits, and starts nothing`, async () => {
        const ctx = setup((verb) => (verb === 'show' ? { stdout: said } : { code: 5 }));
        withUnit(ctx);
        await assert.rejects(
          ctx.service.start(LABEL),
          failure(
            'show',
            0,
            /^systemd kept the service loaded without running it \(systemctl show exited with 0\)$/,
          ),
        );
        assert.deepEqual(acts(ctx), [], 'systemd was asked to start nothing, and to stop nothing');
        assert.equal(waited(ctx), STOP_WAIT_MS);
        assert.equal(
          ctx.naps.every((ms) => ms === SERVICE_POLL_MS),
          true,
        );
        // One look at the start and one after every wait.
        assert.equal(ctx.calls.length, STOP_WAIT_MS / SERVICE_POLL_MS + 1);
      });
    }

    it('still starts a service that is gone only at the last look, and takes one for up that runs only then', async () => {
      // One look at the start and one after every wait.
      const last = STOP_WAIT_MS / SERVICE_POLL_MS + 1;
      for (const [atLast, done] of [
        [SHOW_GONE, [RELOAD, START]],
        [SHOW_RUNNING, []],
      ] as const) {
        let looks = 0;
        const ctx = setup((verb) => {
          if (verb !== 'show') return {};
          looks += 1;
          return { stdout: looks === last ? atLast : SHOW_STOPPING };
        });
        withUnit(ctx);
        await ctx.service.start(LABEL);
        assert.equal(looks, last);
        assert.equal(waited(ctx), STOP_WAIT_MS);
        assert.deepEqual(acts(ctx), done);
      }
    });

    it('says that the service is not installed when it is gone after the wait and there is no unit', async () => {
      let looks = 0;
      const ctx = setup((verb) => {
        if (verb !== 'show') return {};
        looks += 1;
        return { stdout: looks > 1 ? SHOW_GONE : SHOW_STOPPING };
      });
      await assert.rejects(
        ctx.service.start(LABEL),
        failure('unit', undefined, /^the service is not installed$/),
      );
      assert.deepEqual(acts(ctx), []);
      assert.deepEqual(ctx.naps, [SERVICE_POLL_MS]);
    });

    it('passes on that systemd cannot be asked any more while it waits, and starts nothing', async () => {
      let looks = 0;
      const ctx = setup((verb) => {
        if (verb !== 'show') return {};
        looks += 1;
        return looks > 2
          ? { code: 1, stderr: 'Failed to connect to bus: No such file or directory' }
          : { stdout: SHOW_STOPPING };
      });
      withUnit(ctx);
      await assert.rejects(
        ctx.service.start(LABEL),
        failure('show', 1, /^the user manager of the account could not be reached/, true),
      );
      assert.deepEqual(acts(ctx), []);
      assert.deepEqual(ctx.naps, [SERVICE_POLL_MS, SERVICE_POLL_MS]);
    });
  });

  it('restarts the daemon with one call, and says so when systemd does not', async () => {
    const ok = setup(() => ({}));
    await ok.service.restart(LABEL);
    assert.deepEqual(ok.calls, [RESTART]);
    // systemctl exits with 5 for a unit it does not know.
    const missing = setup(() => ({ code: 5, stderr: `Failed to restart ${UNIT}: Unit ${UNIT} not found.` }));
    await assert.rejects(
      missing.service.restart(LABEL),
      failure('restart', 5, /^systemd did not restart the service \(systemctl restart exited with 5\)$/),
    );
  });

  it('names an exit status only where the runner names one', async () => {
    for (const [code, kept] of [
      [-1, -1],
      [Number.NaN, undefined],
      ['5' as never, undefined],
    ] as const) {
      const ctx = setup(() => ({ code }));
      await assert.rejects(ctx.service.restart(LABEL), failure('restart', kept, /exited with/));
    }
  });

  it('asks systemd nothing under a label that is no plain name', async () => {
    const ctx = setup(obedient('running').answers);
    for (const label of ['../slack-agent-bridge', '', 'a b', 'a/b', undefined as never]) {
      for (const act of [
        () => ctx.service.status(label),
        () => ctx.service.stop(label),
        () => ctx.service.start(label),
        () => ctx.service.restart(label),
        () => ctx.service.uninstall(label),
      ]) {
        await assert.rejects(act(), failure('unit', undefined, /^the service label must be /), String(label));
      }
    }
    assert.deepEqual(ctx.calls, []);
  });

  it('passes on what the runner itself throws: that is no failure of the service', async () => {
    const broken = new TypeError('the runner broke');
    const service = createSystemdService({
      uid: 1000,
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
      () => service.uninstall(LABEL),
      () => service.lingering(),
      () => service.enableLinger(),
    ]) {
      await assert.rejects(act(), (error: unknown) => error === broken);
    }
  });

  it('offers the operations of the launchd adapter, so that what takes the one service takes the other', () => {
    const { service } = setup(() => ({}));
    // The assignment is what the type checker holds to: every operation with the same types.
    const alike: LaunchdService = service;
    assert.deepEqual(Object.keys(alike).sort(), [
      'enableLinger',
      'install',
      'lingering',
      'restart',
      'start',
      'status',
      'stop',
      'uninstall',
    ]);
  });

  describe('lingering', () => {
    const SHOW_USER = 'loginctl show-user 1000 --property=Linger';
    const ENABLE_LINGER = 'loginctl --no-ask-password enable-linger 1000';

    it('says whether lingering is on as logind says it', async () => {
      const said: readonly (readonly [Partial<CommandResult>, boolean | undefined])[] = [
        [{ stdout: 'Linger=yes\n' }, true],
        [{ stdout: 'Linger=no\n' }, false],
        [{ stdout: 'UID=1000\nLinger=yes\nState=lingering\n' }, true],
        // logind knows an account only while it has a session or lingers.
        [{ code: 1, stderr: 'Failed to get user: User ID 1000 is not logged in or lingering\n' }, false],
        [{ code: 1, stderr: "Failed to get user: No user '1000' known or logged in\n" }, false],
        // Anything else says nothing: logind could not be asked, or answered something else.
        [{ code: 1, stderr: 'Failed to get user: Access denied\n' }, undefined],
        [{ code: 1, stderr: 'Failed to connect to bus: No such file or directory\n' }, undefined],
        [{ code: 127 }, undefined],
        [{ code: 1, stdout: 'Linger=yes\n' }, undefined],
        [{ stdout: '' }, undefined],
        [{ stdout: 'Linger=maybe\n' }, undefined],
        [{ stdout: 'NoLinger=yes\n' }, undefined],
        [{ stdout: undefined as never }, undefined],
        [{ code: 1, stderr: undefined as never }, undefined],
      ];
      for (const [answer, lingering] of said) {
        const ctx = setup(() => answer);
        assert.equal(await ctx.service.lingering(), lingering, JSON.stringify(answer));
        assert.deepEqual(ctx.calls, [SHOW_USER]);
      }
    });

    it('names the same request as a person makes it with root: the account by its number', () => {
      assert.equal(lingerCommand(1000), 'sudo loginctl enable-linger 1000');
      assert.equal(lingerCommand(0), 'sudo loginctl enable-linger 0');
      // What the adapter itself runs for the account, with sudo in front and without the flag for a program.
      assert.equal(lingerCommand(1000), `sudo ${ENABLE_LINGER.replace('--no-ask-password ', '')}`);
    });

    it('asks logind for it for the account itself, without a question to the person, and takes a refusal for an answer', async () => {
      const said: readonly (readonly [Partial<CommandResult>, boolean])[] = [
        [{}, true],
        [{ code: 1, stderr: 'Could not enable linger: Access denied\n' }, false],
        [{ code: 1, stderr: 'Could not enable linger: Interactive authentication required.\n' }, false],
        [{ code: 1, stderr: 'Failed to connect to bus: No such file or directory\n' }, false],
        [{ code: 127 }, false],
      ];
      for (const [answer, done] of said) {
        const ctx = setup(() => answer);
        assert.equal(await ctx.service.enableLinger(), done, JSON.stringify(answer));
        assert.deepEqual(ctx.calls, [ENABLE_LINGER]);
      }
    });
  });
});

describe('installedProgram', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  const LABEL = 'slack-agent-bridge';

  /** A home directory with its directory of units, and the unit of the service when one is given. */
  const account = (unit?: string | Buffer): { home: string; file: string } => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-installed-')));
    roots.push(home);
    const file = unitPath(home, LABEL);
    mkdirSync(dirname(file), { recursive: true });
    if (unit !== undefined) writeFileSync(file, unit);
    return { home, file };
  };

  const NODE = '/opt/node/bin/node';
  const ENTRY = '/home/user/.local/share/slack-agent-bridge/current/src/cli.ts';

  /** A unit as somebody writes one by hand: a service section that holds these lines. */
  const unitOf = (...lines: string[]): string => ['[Service]', ...lines, ''].join('\n');

  /** The unit an install writes for the plain definition, with its program replaced by another line. */
  const withProgram = (line: string): string => {
    const unit = systemdUnit(spec());
    const written = `ExecStart="${NODE}" "${ENTRY}" "run"`;
    assert.ok(unit.includes(written));
    return unit.replace(written, () => line);
  };

  it('reads what an install wrote: the Node binary, the entry file and the arguments', async () => {
    const { home, file } = account();
    const service = createSystemdService({
      uid: 1000,
      home,
      run: async () => ({ code: 0, stdout: 'ActiveState=inactive\nSubState=dead\n', stderr: '' }),
    });
    const given = spec({ home, outputDir: join(home, 'state', 'logs'), args: ['run', '--verbose'] });
    await service.install(given);
    assert.deepEqual(installedProgram(home, LABEL), {
      node: given.node,
      entry: given.entry,
      args: ['run', '--verbose'],
    });
    assert.equal(readFileSync(file, 'utf8'), systemdUnit(given), 'the unit is left as it was');

    await service.install({ ...given, entry: '/home/user/work/bridge/src/cli.ts', args: [] });
    assert.deepEqual(installedProgram(home, LABEL), {
      node: given.node,
      entry: '/home/user/work/bridge/src/cli.ts',
      args: [],
    });
  });

  it('reads every value back as it was given, whatever a path or an argument holds', () => {
    const given = spec({
      node: '/opt/my node 100% #1 ExecStart=x/bin/node',
      entry: `/tmp/a&b/${ODD.join('/')}/cli.ts`,
      args: ODD,
    });
    const { home } = account(systemdUnit(given));
    assert.deepEqual(installedProgram(home, LABEL), { node: given.node, entry: given.entry, args: [...ODD] });
  });

  it('reads the program of every definition that can be written, as systemd reads it from the same unit', () => {
    /** Numbers that are the same in every run. */
    let state = 20_261_206;
    const random = (): number => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return state / 2 ** 32;
    };
    const pick = <T>(of: readonly T[]): T => of[Math.floor(random() * of.length)] as T;
    const PIECES: readonly string[] = [
      ...ODD,
      ...[
        'a',
        'Z',
        '7',
        ' ',
        '.',
        '-',
        '_',
        '=',
        '#',
        ';',
        '<',
        '>',
        '&',
        '"',
        "'",
        '\\',
        '%',
        '$',
        '{',
        '}',
      ],
      ...['%%', '$$', '\\\\', '\\"', '" "', 'ExecStart=', '[Service]', '\\s', '%h', BRACED],
    ];
    const text = (pieces: readonly string[] = PIECES): string =>
      Array.from({ length: 1 + Math.floor(random() * 6) }, () => pick(pieces)).join('');
    /** What the name of a program can hold: no quote, no backslash, no dollar sign. */
    const NAME = PIECES.filter((piece) => !/["'\\$]/.test(piece));
    const { home, file } = account();
    for (let round = 0; round < 300; round += 1) {
      const given = spec({
        node: `/${text(NAME)}x`,
        entry: `/${text()}/${text()}`,
        args: Array.from({ length: Math.floor(random() * 5) }, () => text()),
      });
      const unit = systemdUnit(given);
      writeFileSync(file, unit);
      const found = installedProgram(home, LABEL);
      assert.deepEqual(
        found,
        { node: given.node, entry: given.entry, args: [...given.args] },
        `round ${round}`,
      );
      assert.deepEqual([found?.node, found?.entry, ...(found?.args ?? [])], readAsSystemd(unit).program);
    }
  });

  it('reads a unit that is laid out in another way, with the program anywhere in its service section', () => {
    const byHand = [
      '; a unit somebody wrote',
      '[Unit]',
      'Description=The bridge',
      '',
      '  [Service]  ',
      'Restart=always',
      `  ExecStart  =  "${NODE}"   "${ENTRY}"\t"run"  `,
      'KillMode=mixed',
      '[Install]',
      'WantedBy=default.target',
    ].join('\n');
    assert.deepEqual(installedProgram(account(byHand).home, LABEL), {
      node: NODE,
      entry: ENTRY,
      args: ['run'],
    });

    const twice = `[Service]\nType=simple\n[Unit]\nDescription=x\n[Service]\nExecStart="${NODE}" "${ENTRY}"\n`;
    assert.deepEqual(installedProgram(account(twice).home, LABEL), { node: NODE, entry: ENTRY, args: [] });

    // A line of a comment that names a program is no program.
    const commented = unitOf(
      `# ExecStart="/bin/sh" "/tmp/x"`,
      `ExecStart="${NODE}" "${ENTRY}"`,
      '; ExecStart=x',
    );
    assert.deepEqual(installedProgram(account(commented).home, LABEL), {
      node: NODE,
      entry: ENTRY,
      args: [],
    });

    const windows = systemdUnit(spec()).replaceAll('\n', '\r\n');
    assert.deepEqual(installedProgram(account(windows).home, LABEL), {
      node: NODE,
      entry: ENTRY,
      args: ['run'],
    });
  });

  describe('is undefined when', () => {
    const units: readonly (readonly [name: string, unit: string | Buffer])[] = [
      ['the unit is empty', ''],
      ['the unit is no unit', 'not a unit\n'],
      ['the unit is no text', Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 1, 2, 0xff])],
      ['the unit names no program', unitOf('Type=simple')],
      ['the program is empty', unitOf('ExecStart=')],
      ['the program is a Node binary without an entry file', unitOf(`ExecStart="${NODE}"`)],
      ['the Node binary is no absolute path', unitOf(`ExecStart="node" "${ENTRY}" "run"`)],
      ['the entry file is no absolute path', unitOf(`ExecStart="${NODE}" "src/cli.ts" "run"`)],
      ['the Node binary is empty', unitOf(`ExecStart="" "${ENTRY}"`)],
      ['an argument is empty', unitOf(`ExecStart="${NODE}" "${ENTRY}" ""`)],
      ['an argument holds a tab', unitOf(`ExecStart="${NODE}" "${ENTRY}" "run\t--verbose"`)],
      ['a word stands without quotes', unitOf(`ExecStart=${NODE} ${ENTRY} run`)],
      ['one word stands without quotes', unitOf(`ExecStart="${NODE}" "${ENTRY}" run`)],
      ['a word stands in single quotes', unitOf(`ExecStart="${NODE}" '${ENTRY}'`)],
      ['a quote is not closed', unitOf(`ExecStart="${NODE}" "${ENTRY}`)],
      ['two words stand without a blank between them', unitOf(`ExecStart="${NODE}""${ENTRY}"`)],
      ['a word holds an escape an install does not write', unitOf(`ExecStart="${NODE}" "${ENTRY}" "a\\sb"`)],
      ['a word holds a character by its number', unitOf(`ExecStart="${NODE}" "${ENTRY}" "a\\x41"`)],
      ['a word holds a specifier', unitOf(`ExecStart="${NODE}" "%h/src/cli.ts"`)],
      ['a word holds one "%" that is no specifier', unitOf(`ExecStart="${NODE}" "${ENTRY}" "100%"`)],
      ['a word holds a variable', unitOf(`ExecStart="${NODE}" "${ENTRY}" "\${MODE}"`)],
      ['a word is a variable', unitOf(`ExecStart="${NODE}" "${ENTRY}" "$MODE"`)],
      ['a word holds one "$" that is no variable', unitOf(`ExecStart="${NODE}" "${ENTRY}" "a$"`)],
      [
        'the name of the program holds a dollar sign written twice',
        unitOf(`ExecStart="/opt/a$$b/node" "${ENTRY}"`),
      ],
      ['the name of the program holds a quote', unitOf(`ExecStart="/opt/a\\"b/node" "${ENTRY}"`)],
      ['the name of the program holds a backslash', unitOf(`ExecStart="/opt/a\\\\b/node" "${ENTRY}"`)],
      ['the name of the program ends with a slash', unitOf(`ExecStart="/opt/node/bin/" "${ENTRY}"`)],
      [
        'the program has a sign in front that changes how systemd runs it',
        unitOf(`ExecStart="-${NODE}" "${ENTRY}"`),
      ],
      ['the program has a sign in front of its quotes', unitOf(`ExecStart=-"${NODE}" "${ENTRY}"`)],
      ['a second command follows the program', unitOf(`ExecStart="${NODE}" "${ENTRY}" ; "/bin/sh" "/tmp/x"`)],
      ['the program goes on in the next line', unitOf(`ExecStart="${NODE}" "${ENTRY}" \\`, '"run"')],
      [
        'a line above the program is joined with it',
        unitOf('Environment="A=1" \\', `ExecStart="${NODE}" "${ENTRY}"`),
      ],
      [
        'any line of the unit is joined with the next',
        withProgram(`ExecStart="${NODE}" "${ENTRY}" "run"\nUMask=0077 \\`),
      ],
      [
        'the unit names a program twice',
        unitOf(`ExecStart="${NODE}" "${ENTRY}"`, 'ExecStart="/bin/sh" "/tmp/other.sh"'),
      ],
      [
        'the unit takes the program back and names another',
        unitOf(`ExecStart="${NODE}" "${ENTRY}"`, 'ExecStart=', 'ExecStart=/bin/sh /tmp/other.sh'),
      ],
      [
        'the unit names a second program in another service section',
        `${unitOf(`ExecStart="${NODE}" "${ENTRY}"`)}[Install]\nWantedBy=default.target\n[Service]\nExecStart="/bin/sh" "/tmp/x"\n`,
      ],
      ['the program stands in no section', `ExecStart="${NODE}" "${ENTRY}"\n`],
      [
        'the program stands in another section',
        `[Unit]\nExecStart="${NODE}" "${ENTRY}"\n[Service]\nType=simple\n`,
      ],
      ['the section of the program is spelled another way', `[service]\nExecStart="${NODE}" "${ENTRY}"\n`],
      ['the key of the program is spelled another way', unitOf(`execstart="${NODE}" "${ENTRY}"`)],
      [
        'the unit is larger than a unit can be',
        `${unitOf(`ExecStart="${NODE}" "${ENTRY}"`)}# ${'x'.repeat(1024 * 1024)}\n`,
      ],
    ];
    for (const [name, unit] of units) {
      it(name, () => {
        assert.equal(installedProgram(account(unit).home, LABEL), undefined);
      });
    }

    it('there is no unit, no directory of units, or no home directory', () => {
      const { home } = account();
      assert.equal(installedProgram(home, LABEL), undefined);
      rmSync(join(home, '.config'), { recursive: true });
      assert.equal(installedProgram(home, LABEL), undefined);
      assert.equal(installedProgram(join(home, 'nobody'), LABEL), undefined);
    });

    it('the unit belongs to a service of another label', () => {
      const { home } = account(systemdUnit(spec()));
      assert.equal(installedProgram(home, 'another-service'), undefined);
    });

    it('there is only what an install that was cut off left beside the unit', () => {
      const { home, file } = account();
      writeFileSync(`${file}.new`, systemdUnit(spec()));
      assert.equal(installedProgram(home, LABEL), undefined);
    });

    it('the unit is a directory', () => {
      const { home, file } = account();
      mkdirSync(file);
      assert.equal(installedProgram(home, LABEL), undefined);
    });

    it('the unit is a link to a unit somewhere else: an install writes a file of its own', () => {
      const { home, file } = account();
      writeFileSync(join(home, 'elsewhere.service'), systemdUnit(spec()));
      symlinkSync(join(home, 'elsewhere.service'), file);
      assert.equal(installedProgram(home, LABEL), undefined);
      // The same unit in its own place is read.
      rmSync(file);
      writeFileSync(file, systemdUnit(spec()));
      assert.deepEqual(installedProgram(home, LABEL)?.args, ['run']);
    });

    it('the home directory is no absolute path or the label is no plain name', () => {
      const { home } = account(systemdUnit(spec()));
      const before = process.cwd();
      // From inside the home directory a relative path would find the unit.
      process.chdir(home);
      try {
        for (const relative of ['', '.', './']) assert.equal(installedProgram(relative, LABEL), undefined);
      } finally {
        process.chdir(before);
      }
      for (const label of ['', '../slack-agent-bridge', 'has space', `${LABEL}.service/..`]) {
        assert.equal(installedProgram(home, label), undefined, label);
      }
    });
  });

  it('does not look at a drop-in beside the unit: it says what the unit of the install runs', () => {
    const { home, file } = account(systemdUnit(spec()));
    mkdirSync(`${file}.d`);
    writeFileSync(join(`${file}.d`, 'override.conf'), '[Service]\nExecStart=\nExecStart=/bin/sh /tmp/x\n');
    assert.deepEqual(installedProgram(home, LABEL), { node: NODE, entry: ENTRY, args: ['run'] });
  });

  it('does not wait for a named pipe in the place of the unit', () => {
    const { home, file } = account();
    execFileSync('mkfifo', [file], { env: { PATH: '/usr/bin:/bin' } });
    // Asked in a process of its own with a time limit: a read that waits ends with that process.
    const script = [
      `import { installedProgram } from ${JSON.stringify(new URL('../../src/adapters/service-systemd.ts', import.meta.url).href)};`,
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
