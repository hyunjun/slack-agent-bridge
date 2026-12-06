import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import type { DirectoryProbe } from '../../src/adapters/path-io.ts';
import { createPathIo, detectCaseInsensitive } from '../../src/adapters/path-io.ts';
import type { PathIo } from '../../src/core/paths.ts';
import {
  canonicalize,
  closedToCommands,
  EXECUTION_RELEVANT,
  expandHome,
  inPlace,
  isExecutionRelevant,
  isInside,
  isProtected,
  matchesSecretName,
  samePlace,
} from '../../src/core/paths.ts';
import type { Fence } from '../../src/core/types.ts';

const HOME = '/Users/you';

/** The same Korean file name in its composed and its decomposed spelling. */
const NFC_NAME = '한글 문서.txt'.normalize('NFC');
const NFD_NAME = NFC_NAME.normalize('NFD');

type Volume = {
  /** Paths that exist, in the spelling stored on disk. Their parent directories exist too. */
  entries?: string[];
  /** Symbolic links: where the link is, and the canonical place it resolves to. */
  links?: Record<string, string>;
  caseInsensitive?: boolean;
};

/**
 * An in-memory volume. Like a real one it finds a name in either Unicode spelling (and in any case
 * when `caseInsensitive`), and answers in the spelling it stored.
 */
function volume({ entries = [], links = {}, caseInsensitive = false }: Volume = {}): PathIo {
  const key = (path: string): string => {
    const composed = path.normalize('NFC');
    return caseInsensitive ? composed.toLowerCase() : composed;
  };
  const stored = new Map<string, string>();
  for (const entry of entries) {
    const segments = entry.split('/').filter((segment) => segment !== '');
    for (let depth = 1; depth <= segments.length; depth += 1) {
      const ancestor = `/${segments.slice(0, depth).join('/')}`;
      stored.set(key(ancestor), ancestor);
    }
  }
  const targets = new Map(Object.entries(links).map(([link, target]) => [key(link), target]));
  return {
    home: HOME,
    caseInsensitive,
    realpath: (path) => targets.get(key(path)) ?? stored.get(key(path)),
  };
}

/** A volume where every path exists exactly as spelled and nothing is a link. */
function lexical(caseInsensitive = false): PathIo {
  return { home: HOME, caseInsensitive, realpath: (path) => path };
}

function fence(overrides: Partial<Fence> = {}): Fence {
  return {
    cwd: '/w',
    allowWrite: [],
    allowedDomains: [],
    protectedPaths: [],
    secretNames: [],
    ...overrides,
  };
}

describe('expandHome', () => {
  const cases: [path: string, home: string, expected: string][] = [
    ['~', HOME, HOME],
    ['~/notes/a.md', HOME, `${HOME}/notes/a.md`],
    ['~/', HOME, `${HOME}/`],
    ['~/x', `${HOME}/`, `${HOME}/x`],
    ['~/x', '/', '/x'],
    ['~other/x', HOME, '~other/x'],
    ['~x', HOME, '~x'],
    ['/abs/~/x', HOME, '/abs/~/x'],
    ['relative/~', HOME, 'relative/~'],
    ['/abs', HOME, '/abs'],
    ['', HOME, ''],
  ];
  for (const [path, home, expected] of cases) {
    it(`${JSON.stringify(path)} with home ${home}`, () => {
      assert.equal(expandHome(path, home), expected);
    });
  }
});

describe('canonicalize on an in-memory volume', () => {
  const cases: [name: string, io: PathIo, path: string, expected: string][] = [
    ['resolves ..', lexical(), '/a/b/../c', '/a/c'],
    ['drops . and empty segments', lexical(), '/a/./b//c/.', '/a/b/c'],
    ['drops trailing slashes', lexical(), '/a/b///', '/a/b'],
    ['keeps the root', lexical(), '/', '/'],
    ['does not climb above the root', lexical(), '/../..', '/'],
    ['climbs and descends again', lexical(), '/a/../../b', '/b'],
    ['expands a bare ~', lexical(), '~', HOME],
    ['expands ~/', lexical(), '~/work/../notes', `${HOME}/notes`],
    [
      'keeps segments that do not exist',
      volume({ entries: ['/a'] }),
      '/a/new/deeper/file',
      '/a/new/deeper/file',
    ],
    [
      'applies .. to segments that do not exist',
      volume({ entries: ['/a'] }),
      '/a/new/../other/file',
      '/a/other/file',
    ],
    [
      'resolves a link reached after stepping back out of a missing directory',
      volume({ entries: ['/a', '/b'], links: { '/a/link': '/b' } }),
      '/a/missing/../link/x',
      '/b/x',
    ],
    [
      'follows a link in the middle of the path',
      volume({ entries: ['/w', '/outside/dir/file'], links: { '/w/link': '/outside/dir' } }),
      '/w/link/file',
      '/outside/dir/file',
    ],
    [
      'takes .. after a link from the link target, as the kernel does',
      volume({ entries: ['/w', '/outside/dir'], links: { '/w/link': '/outside/dir' } }),
      '/w/link/../x',
      '/outside/x',
    ],
    [
      'lands a new file where a linked directory points',
      volume({ entries: ['/w', '/outside/dir'], links: { '/w/link': '/outside/dir' } }),
      '/w/link/new/file.txt',
      '/outside/dir/new/file.txt',
    ],
    [
      'answers in NFC when the volume stores NFD',
      volume({ entries: [`/v/${NFD_NAME}`] }),
      `/v/${NFC_NAME}`,
      `/v/${NFC_NAME}`,
    ],
    [
      'answers in NFC when asked in NFD for a name that does not exist',
      volume({ entries: ['/v'] }),
      `/v/${NFD_NAME}`,
      `/v/${NFC_NAME}`,
    ],
    [
      'answers in the stored case on a case-insensitive volume',
      volume({ entries: ['/V/Proj/File.txt'], caseInsensitive: true }),
      '/v/PROJ/file.TXT',
      '/V/Proj/File.txt',
    ],
    [
      'keeps the requested case below the deepest existing directory',
      volume({ entries: ['/V/Proj'], caseInsensitive: true }),
      '/v/proj/New.TXT',
      '/V/Proj/New.TXT',
    ],
  ];
  for (const [name, io, path, expected] of cases) {
    it(name, () => {
      assert.equal(canonicalize(path, io), expected);
    });
  }

  it('treats the two spellings of a Korean name as one path', () => {
    const io = volume({ entries: [`/v/${NFD_NAME}`] });
    assert.notEqual(NFC_NAME, NFD_NAME);
    assert.equal(canonicalize(`/v/${NFC_NAME}`, io), canonicalize(`/v/${NFD_NAME}`, io));
  });

  for (const path of ['a/b', './a', '../a', '', '~other/x', '~x', 'C:/x']) {
    it(`rejects the relative path ${JSON.stringify(path)}`, () => {
      assert.throws(() => canonicalize(path, lexical()), /relative path/);
    });
  }

  it('rejects a path with a NUL character', () => {
    assert.throws(() => canonicalize('/a/b\0/c', lexical()), /NUL/);
  });

  it('passes on what the file system throws', () => {
    const io: PathIo = {
      home: HOME,
      caseInsensitive: false,
      realpath: () => {
        throw new Error('ELOOP');
      },
    };
    assert.throws(() => canonicalize('/a', io), /ELOOP/);
  });
});

describe('canonicalize on a real directory', () => {
  let root = '';
  let unresolvedRoot = '';
  let io: PathIo;

  before(() => {
    unresolvedRoot = mkdtempSync(join(tmpdir(), 'bridge-paths-'));
    root = realpathSync(unresolvedRoot);
    io = createPathIo({ home: root });
    mkdirSync(join(root, 'work', 'sub'), { recursive: true });
    mkdirSync(join(root, 'work-evil'));
    mkdirSync(join(root, 'outside'));
    writeFileSync(join(root, 'outside', 'secret.txt'), 'synthetic');
    writeFileSync(join(root, 'work', 'sub', 'file.txt'), 'synthetic');
    symlinkSync(join(root, 'outside'), join(root, 'work', 'escape'));
  });

  after(() => {
    rmSync(unresolvedRoot, { recursive: true, force: true });
  });

  const work = (): string => join(root, 'work');
  const inWork = (path: string): boolean => isInside(canonicalize(path, io), work(), io.caseInsensitive);

  it('resolves links in the path of the temporary directory itself', () => {
    assert.equal(canonicalize(join(unresolvedRoot, 'work', 'sub'), io), join(root, 'work', 'sub'));
  });

  it('resolves .. out of the working directory', () => {
    const path = `${work()}/sub/../../outside/secret.txt`;
    assert.equal(canonicalize(path, io), join(root, 'outside', 'secret.txt'));
    assert.equal(inWork(path), false);
  });

  it('keeps a path that stays inside after ..', () => {
    assert.equal(canonicalize(`${work()}/sub/../sub/file.txt`, io), join(work(), 'sub', 'file.txt'));
    assert.equal(inWork(`${work()}/sub/../sub/file.txt`), true);
  });

  it('does not take a sibling with the same prefix for the working directory', () => {
    assert.equal(inWork(join(root, 'work-evil', 'file.txt')), false);
  });

  it('follows a link inside the working directory that points outside', () => {
    const path = join(work(), 'escape', 'secret.txt');
    assert.equal(canonicalize(path, io), join(root, 'outside', 'secret.txt'));
    assert.equal(inWork(path), false);
  });

  it('lands a file that does not exist yet where a linked directory points', () => {
    const path = join(work(), 'escape', 'new-dir', 'new.txt');
    assert.equal(canonicalize(path, io), join(root, 'outside', 'new-dir', 'new.txt'));
    assert.equal(inWork(path), false);
  });

  it('takes .. after a link from the link target', () => {
    assert.equal(canonicalize(`${work()}/escape/../work-evil`, io), join(root, 'work-evil'));
  });

  it('sees a link created after its parent was canonicalised', () => {
    const path = join(work(), 'later', 'file.txt');
    assert.equal(canonicalize(path, io), path);
    assert.equal(inWork(path), true);
    symlinkSync(join(root, 'outside'), join(work(), 'later'));
    assert.equal(canonicalize(path, io), join(root, 'outside', 'file.txt'));
    assert.equal(inWork(path), false);
  });

  it('sees a directory that was replaced by a link', () => {
    const dir = join(work(), 'swapped');
    mkdirSync(dir);
    assert.equal(inWork(join(dir, 'file.txt')), true);
    rmSync(dir, { recursive: true });
    symlinkSync(join(root, 'outside'), dir);
    assert.equal(inWork(join(dir, 'file.txt')), false);
  });

  it('drops trailing slashes and empty segments', () => {
    assert.equal(canonicalize(`${work()}/sub/`, io), join(work(), 'sub'));
    assert.equal(canonicalize(`${work()}//sub/./`, io), join(work(), 'sub'));
    assert.equal(canonicalize(`${work()}/escape/`, io), join(root, 'outside'));
  });

  it('keeps segments below a regular file as spelled', () => {
    const path = join(work(), 'sub', 'file.txt', 'below');
    assert.equal(canonicalize(path, io), path);
  });

  it('follows a dangling link to where a new file would be created', () => {
    symlinkSync(join(root, 'outside', 'not-yet.txt'), join(work(), 'dangling'));
    assert.equal(canonicalize(join(work(), 'dangling'), io), join(root, 'outside', 'not-yet.txt'));
    assert.equal(inWork(join(work(), 'dangling')), false);
  });

  it('follows a dangling link with a relative target', () => {
    symlinkSync('../outside/relative-missing', join(work(), 'dangling-relative'));
    const path = join(work(), 'dangling-relative', 'child.txt');
    assert.equal(canonicalize(path, io), join(root, 'outside', 'relative-missing', 'child.txt'));
  });

  it('follows a chain of dangling links', () => {
    symlinkSync(join(work(), 'chain-2'), join(work(), 'chain-1'));
    symlinkSync(join(root, 'outside', 'end-of-chain'), join(work(), 'chain-2'));
    assert.equal(canonicalize(join(work(), 'chain-1'), io), join(root, 'outside', 'end-of-chain'));
  });

  it('refuses a link loop', () => {
    symlinkSync('loop-b', join(work(), 'loop-a'));
    symlinkSync('loop-a', join(work(), 'loop-b'));
    assert.throws(() => canonicalize(join(work(), 'loop-a', 'x'), io));
  });

  it('refuses a dangling link that leads back to itself', () => {
    symlinkSync('missing/../spin', join(work(), 'spin'));
    assert.throws(() => canonicalize(join(work(), 'spin'), io), /too many levels of symbolic links/);
    // The depth counter is released, so the next question is answered normally.
    assert.equal(canonicalize(join(work(), 'sub'), io), join(work(), 'sub'));
  });

  it('gives both Unicode spellings of a name the same canonical path', () => {
    writeFileSync(join(work(), NFD_NAME), 'synthetic');
    const composed = canonicalize(join(work(), NFC_NAME), io);
    assert.equal(composed, join(work(), NFC_NAME));
    assert.equal(canonicalize(join(work(), NFD_NAME), io), composed);
  });

  it('answers in the stored case when the volume ignores case', (t) => {
    if (!io.caseInsensitive) {
      t.skip('this volume is case-sensitive');
      return;
    }
    assert.equal(canonicalize(join(root, 'WORK', 'SUB', 'FILE.TXT'), io), join(work(), 'sub', 'file.txt'));
  });
});

describe('createPathIo', () => {
  let home = '';

  before(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-path-io-')));
    writeFileSync(join(home, 'probe-file'), 'synthetic');
  });

  after(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('carries the home directory it was given', () => {
    assert.equal(createPathIo({ home }).home, home);
  });

  it('measures the case rule of the volume that holds home', () => {
    assert.equal(createPathIo({ home }).caseInsensitive, existsSync(join(home, 'PROBE-FILE')));
  });

  it('answers undefined for a path that does not exist', () => {
    const io = createPathIo({ home });
    assert.equal(io.realpath(join(home, 'missing')), undefined);
    assert.equal(io.realpath(join(home, 'probe-file', 'below-a-file')), undefined);
  });

  it('answers the resolved location of a path that exists', () => {
    const io = createPathIo({ home });
    symlinkSync(join(home, 'probe-file'), join(home, 'link-to-probe'));
    assert.equal(io.realpath(join(home, 'link-to-probe')), join(home, 'probe-file'));
  });

  it('throws what is neither "missing" nor "not a directory"', () => {
    const io = createPathIo({ home });
    assert.throws(() => io.realpath(join(home, 'nul\0byte')));
  });

  for (const path of [
    '/.vol',
    '/.vol/16777220/2',
    '/.nofollow/etc/hosts',
    '/.NoFollow/etc/hosts',
    '/.resolve/1/etc/hosts',
    '/.file/id=1.2',
  ]) {
    it(`refuses ${path}, which names a file by an alias`, () => {
      const io = createPathIo({ home });
      assert.throws(() => io.realpath(path), /alias root/);
      assert.throws(() => canonicalize(`${path}/child`, io), /alias root/);
    });
  }

  it('refuses an alias that is reached through a link', () => {
    const io = createPathIo({ home });
    symlinkSync(`/.nofollow${home}/probe-file`, join(home, 'link-to-alias'));
    assert.throws(() => canonicalize(join(home, 'link-to-alias'), io), /alias root/);
  });

  it('answers a path on the macOS data volume in its short spelling', (t) => {
    const long = `/System/Volumes/Data${home}`;
    if (!existsSync(long)) {
      t.skip('this machine has no data volume alias');
      return;
    }
    const io = createPathIo({ home });
    assert.equal(canonicalize(join(long, 'probe-file'), io), join(home, 'probe-file'));
    assert.equal(canonicalize(join(long, 'new-dir', 'new-file'), io), join(home, 'new-dir', 'new-file'));
    assert.equal(isInside(canonicalize(join(long, 'probe-file'), io), home, io.caseInsensitive), true);
  });

  it('changes nothing on disk', () => {
    const listing = readdirSync(home).sort();
    const io = createPathIo({ home });
    io.realpath(join(home, 'missing'));
    canonicalize(join(home, 'new-dir', 'new-file'), io);
    assert.deepEqual(readdirSync(home).sort(), listing);
  });
});

describe('detectCaseInsensitive', () => {
  /** A probe over a fixed set of directory listings. `folding` makes look-ups ignore case. */
  function probe(listings: Record<string, string[]>, folding: boolean): DirectoryProbe {
    const names = Object.entries(listings).flatMap(([dir, entries]) =>
      entries.map((name) => `${dir}/${name}`),
    );
    const known = new Set(folding ? names.map((name) => name.toLowerCase()) : names);
    return {
      list: (dir) => listings[dir],
      exists: (path) => known.has(folding ? path.toLowerCase() : path),
    };
  }

  const cases: [name: string, listings: Record<string, string[]>, folding: boolean, expected: boolean][] = [
    ['a name in home resolves in swapped case', { [HOME]: ['Documents'] }, true, true],
    ['a name in home does not resolve in swapped case', { [HOME]: ['Documents'] }, false, false],
    ['both spellings are separate entries', { [HOME]: ['readme', 'README'] }, true, false],
    ['names without letters are skipped', { [HOME]: ['2024', 'notes'] }, true, true],
    [
      'an empty home falls back to its own name in the parent directory',
      { [HOME]: [], '/Users': ['you'] },
      true,
      true,
    ],
    [
      'an unlistable home falls back to its own name in the parent directory',
      { '/Users': ['you'] },
      false,
      false,
    ],
    ['two spellings of the home name are separate entries', { '/Users': ['you', 'YOU'] }, true, false],
  ];
  for (const [name, listings, folding, expected] of cases) {
    it(name, () => {
      // The fallback is the opposite of the expectation, so a pass proves the probe decided.
      assert.equal(detectCaseInsensitive(HOME, probe(listings, folding), !expected), expected);
    });
  }

  it('skips a name that disappeared between listing and probing', () => {
    const base = probe({ [HOME]: ['gone', 'kept'] }, true);
    const vanishing: DirectoryProbe = {
      list: base.list,
      exists: (path) => !path.toLowerCase().endsWith('/gone') && base.exists(path),
    };
    assert.equal(detectCaseInsensitive(HOME, vanishing, false), true);
  });

  for (const fallback of [true, false]) {
    it(`answers the fallback (${fallback}) when nothing can be probed`, () => {
      assert.equal(detectCaseInsensitive(HOME, probe({}, true), fallback), fallback);
      assert.equal(
        detectCaseInsensitive(HOME, probe({ [HOME]: ['2024'], '/Users': ['other'] }, true), fallback),
        fallback,
      );
    });
  }

  it('has a default for the probe and the fallback', () => {
    assert.equal(typeof detectCaseInsensitive('/nonexistent-bridge-home/2024'), 'boolean');
  });
});

describe('isInside', () => {
  const cases: [child: string, parent: string, caseInsensitive: boolean, expected: boolean][] = [
    ['/x/programming', '/x/programming', false, true],
    ['/x/programming/a.ts', '/x/programming', false, true],
    ['/x/programming/a/b/c', '/x/programming', false, true],
    ['/x/programming-evil', '/x/programming', false, false],
    ['/x/programming-evil/a.ts', '/x/programming', false, false],
    ['/x/programmin', '/x/programming', false, false],
    ['/x', '/x/programming', false, false],
    ['/y/programming', '/x/programming', false, false],
    ['/anything/at/all', '/', false, true],
    ['/', '/', false, true],
    ['/', '/x', false, false],
    ['/x/programming/', '/x/programming', false, true],
    ['/x/programming/a', '/x/programming/', false, true],
    ['/x/Programming/a.ts', '/x/programming', false, false],
    ['/x/Programming/a.ts', '/x/programming', true, true],
    ['/X/PROGRAMMING', '/x/programming', true, true],
    ['/x/programming', '/X/Programming', true, true],
    ['/x/PROGRAMMING-evil', '/x/programming', true, false],
    ['/x/straße/a', '/x/STRASSE', true, true],
    ['/x/straße/a', '/x/STRASSE', false, false],
    [`/x/${NFD_NAME}/a`, `/x/${NFC_NAME}`, false, true],
    [`/x/${NFC_NAME}/a`, `/x/${NFD_NAME}`, false, true],
    [`/x/${NFD_NAME}`, `/x/${NFC_NAME}`, true, true],
  ];
  for (const [child, parent, caseInsensitive, expected] of cases) {
    it(`${child} inside ${parent} (${caseInsensitive ? 'ignoring' : 'respecting'} case) is ${expected}`, () => {
      assert.equal(isInside(child, parent, caseInsensitive), expected);
    });
  }

  const invalid: [child: string, parent: string, message: RegExp][] = [
    ['x/programming', '/x', /relative path/],
    ['/x/programming', 'x', /relative path/],
    ['', '/x', /relative path/],
    ['/x/programming/../secret', '/x/programming', /not canonical/],
    ['/x/./programming', '/x', /not canonical/],
    ['/x/programming', '/x/programming/..', /not canonical/],
  ];
  for (const [child, parent, message] of invalid) {
    it(`refuses to compare ${JSON.stringify(child)} with ${JSON.stringify(parent)}`, () => {
      assert.throws(() => isInside(child, parent, false), message);
    });
  }
});

describe('matchesSecretName', () => {
  const dotenv = ['.env', '.env.*'];
  const cases: [path: string, secretNames: string[], expected: boolean][] = [
    ['/w/.env', dotenv, true],
    ['/w/sub/dir/.env', dotenv, true],
    ['/w/.env.local', dotenv, true],
    ['/w/.env.production.local', dotenv, true],
    ['.env', dotenv, true],
    ['sub/.env.local', dotenv, true],
    ['/w/.env/', dotenv, true],
    // Trailing `.` segments are not a name.
    ['/w/.env/.', dotenv, true],
    ['sub/.env.local/./', dotenv, true],
    ['.env/././.', dotenv, true],
    ['/w/src/.', dotenv, false],
    ['.', dotenv, false],
    ['./.', ['*'], false],
    ['/w/.ENV', dotenv, true],
    ['/w/.Env.Local', dotenv, true],
    ['/w/.envrc', dotenv, false],
    ['/w/env', dotenv, false],
    ['/w/x.env', dotenv, false],
    ['/w/.env.d/readme.md', dotenv, false],
    ['/w/src/a.ts', dotenv, false],
    ['/', dotenv, false],
    ['', dotenv, false],
    // `.env*` is a plain prefix.
    ['/w/.env', ['.env*'], true],
    ['/w/.env.local', ['.env*'], true],
    ['/w/.envrc', ['.env*'], true],
    ['/w/.en', ['.env*'], false],
    // `.env.*` also covers the bare stem, and nothing shorter or merely similar.
    ['/w/.env', ['.env.*'], true],
    ['/w/.env.', ['.env.*'], true],
    ['/w/.env.local', ['.env.*'], true],
    ['/w/.envrc', ['.env.*'], false],
    ['/w/.en', ['.env.*'], false],
    // Exact names.
    ['/w/keys/id_ed25519', ['id_ed25519'], true],
    ['/w/keys/id_ed25519.pub', ['id_ed25519'], false],
    // Odd entries.
    ['/w/anything', ['*'], true],
    ['/', ['*'], false],
    ['', ['.*'], false],
    ['/w/anything', [''], false],
    ['/w/anything', [], false],
    ['/w/a*b', ['a*b'], true],
    ['/w/axb', ['a*b'], false],
    ['/w/key.pem', ['*.pem'], false],
    ['/w/x', ['.*'], false],
    ['/w/.x', ['.*'], true],
    // Unicode spelling and case do not hide a name.
    [`/w/${NFD_NAME}`, [NFC_NAME], true],
    [`/w/${NFC_NAME}`, [NFD_NAME], true],
    ['/w/SECRETS.JSON', ['secrets.json'], true],
    ['/w/secrets.json', ['SECRETS.*'], true],
  ];
  for (const [path, secretNames, expected] of cases) {
    it(`${JSON.stringify(path)} against ${JSON.stringify(secretNames)} is ${expected}`, () => {
      assert.equal(matchesSecretName(path, secretNames), expected);
    });
  }
});

describe('isProtected', () => {
  const guarded = fence({
    protectedPaths: ['~/.ssh', '~/.aws', '/state/bridge', '~/.claude', '~/.claude.json'],
    secretNames: ['.env', '.env.*'],
  });
  const io = volume({
    entries: [
      `${HOME}/.ssh/id_ed25519`,
      `${HOME}/.claude.json`,
      '/secure/aws/credentials',
      '/w/config.txt',
      '/w/.env',
      '/w/src/a.ts',
      '/w/sub/keep.txt',
    ],
    links: {
      '/w/link-to-ssh': `${HOME}/.ssh`,
      [`${HOME}/.aws`]: '/secure/aws',
      '/w/notes': '/w/.env',
      '/w/sub/.env': '/w/config.txt',
    },
  });

  const cases: [name: string, path: string, expected: boolean][] = [
    ['a file inside a protected directory', `${HOME}/.ssh/id_ed25519`, true],
    ['the protected directory itself', `${HOME}/.ssh`, true],
    ['the protected directory spelled with ~', '~/.ssh/config', true],
    ['a file that does not exist yet inside a protected directory', '/state/bridge/new/state.json', true],
    ['a path that climbs into a protected directory', '/w/../state/bridge/x', true],
    ['a sibling with the same prefix', `${HOME}/.ssh-backup/id_ed25519`, false],
    ['the parent of a protected directory', HOME, false],
    [
      'a link in the working directory that leads into a protected directory',
      '/w/link-to-ssh/id_ed25519',
      true,
    ],
    ['the real location behind a protected entry that is a link', '/secure/aws/credentials', true],
    ['a protected entry that is a link, by its own name', '~/.aws/credentials', true],
    ['a secret file name', '/w/.env', true],
    ['a secret file name that does not exist yet', '/w/deep/.env.local', true],
    ['a link to a secret file', '/w/notes', true],
    ['a link named like a secret file', '/w/sub/.env', true],
    ['a protected file, named in full', `${HOME}/.claude.json`, true],
    ['a protected directory and what is below it', `${HOME}/.claude/projects/x.jsonl`, true],
    // An entry is a whole path: a name that merely starts like one is another file.
    ['a longer name that starts like a protected entry', `${HOME}/.claude-backup/x`, false],
    ['a longer file name that starts like a protected entry', `${HOME}/.claude.json.backup`, false],
    ['a shorter name than a protected entry', `${HOME}/.clau`, false],
    ['the directory that holds a protected entry', `${HOME}/`, false],
    ['the name of a protected entry in another directory', '/elsewhere/dir/.claude.json', false],
    ['an ordinary file', '/w/src/a.ts', false],
  ];
  for (const [name, path, expected] of cases) {
    it(`${name}: ${expected}`, () => {
      assert.equal(isProtected(path, guarded, io), expected);
    });
  }

  describe('refuses an entry with a wildcard instead of ignoring it', () => {
    const entries = ['~/.claude*', `${HOME}/.claude*`, '/state/*/bridge', '/state/bridge/*', '*', '~/*.pem'];
    for (const entry of entries) {
      it(JSON.stringify(entry), () => {
        const wild = fence({ protectedPaths: ['~/.ssh', entry], secretNames: ['.env'] });
        const asked = [
          ['a path the entry used to cover', `${HOME}/.claude.json`],
          ['an ordinary path', '/w/src/a.ts'],
          ['a path another entry protects', `${HOME}/.ssh/id_ed25519`],
          ['a path with a secret name', '/w/.env'],
        ];
        for (const [what, path] of asked) {
          assert.throws(() => isProtected(path ?? '', wild, lexical()), /wildcard/, what);
        }
      });
    }

    it('does not take a path that contains "*" for an entry that does', () => {
      const plain = fence({ protectedPaths: ['~/.ssh'] });
      assert.equal(isProtected('/w/a*b', plain, lexical()), false);
      assert.equal(isProtected(`${HOME}/.ssh/*`, plain, lexical()), true);
    });
  });

  it('compares a plain entry in the case rule of the volume', () => {
    const entry = fence({ protectedPaths: ['~/.netrc'] });
    assert.equal(isProtected(`${HOME}/.NETRC`, entry, lexical(true)), true);
    assert.equal(isProtected(`${HOME}/.NETRC`, entry, lexical(false)), false);
  });

  const broken: [name: string, path: string, protectedPaths: string[]][] = [
    ['a relative path', 'w/src/a.ts', ['~/.ssh']],
    ['a relative protected entry', '/w/src/a.ts', ['state/bridge']],
    ['a protected entry on a ~ that does not expand', '/w/src/a.ts', ['~other/.ssh']],
  ];
  for (const [name, path, protectedPaths] of broken) {
    it(`throws for ${name}`, () => {
      assert.throws(() => isProtected(path, fence({ protectedPaths }), lexical()), /relative path/);
    });
  }

  describe('on a real directory', () => {
    let root = '';
    let real: PathIo;

    before(() => {
      root = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-protected-')));
      real = createPathIo({ home: join(root, 'home') });
      mkdirSync(join(root, 'home', '.ssh'), { recursive: true });
      mkdirSync(join(root, 'work'));
      writeFileSync(join(root, 'home', '.ssh', 'key'), 'synthetic');
      writeFileSync(join(root, 'work', '.env'), 'synthetic');
      symlinkSync(join(root, 'home', '.ssh'), join(root, 'work', 'innocent'));
      symlinkSync(join(root, 'work', '.env'), join(root, 'work', 'settings'));
      symlinkSync(join(root, 'home', '.ssh', 'new-key'), join(root, 'work', 'dangling'));
    });

    after(() => {
      rmSync(root, { recursive: true, force: true });
    });

    const cases: [name: string, path: () => string, expected: boolean][] = [
      ['a protected file', () => join(root, 'home', '.ssh', 'key'), true],
      ['a protected file through ~', () => '~/.ssh/key', true],
      ['a protected file through a link', () => join(root, 'work', 'innocent', 'key'), true],
      ['a new protected file through a link', () => join(root, 'work', 'innocent', 'another'), true],
      ['a new protected file through a dangling link', () => join(root, 'work', 'dangling'), true],
      ['a secret file through a link with another name', () => join(root, 'work', 'settings'), true],
      ['an ordinary file', () => join(root, 'work', 'readme.md'), false],
    ];
    for (const [name, path, expected] of cases) {
      it(`${name}: ${expected}`, () => {
        const guard = fence({ cwd: join(root, 'work'), protectedPaths: ['~/.ssh'], secretNames: ['.env'] });
        assert.equal(isProtected(path(), guard, real), expected);
      });
    }
  });
});

describe('isExecutionRelevant', () => {
  const io = volume({
    entries: ['/w/.git/hooks', '/w/src', '/other'],
    links: { '/w/innocent': '/w/.git/hooks', '/w/elsewhere': '/other' },
  });

  const relevant: string[] = [
    // Every entry, as itself and with something below it where it is a directory.
    '/w/.git',
    '/w/.git/hooks',
    '/w/.git/hooks/pre-commit',
    '/w/.git/config',
    // Everything at or below a .git directory, not only its hooks and configuration.
    '/w/.git/HEAD',
    '/w/.git/index',
    '/w/.git/packed-refs',
    '/w/.git/info/exclude',
    '/w/.git/info/attributes',
    '/w/.git/objects/aa/bbbb',
    '/w/.git/refs/heads/main',
    '/w/.git/hooks-disabled/pre-commit',
    '/w/.git/configs',
    '/w/.git/worktrees/other/gitdir',
    // The repositories of submodules live below it.
    '/w/.git/modules/lib/hooks/pre-commit',
    '/w/.git/modules/lib/config',
    '/w/.git/modules/lib/HEAD',
    '/w/.git/modules/lib/modules/inner/config',
    // A nested checkout, and the .git file of a submodule or a worktree.
    '/w/vendor/lib/.git/HEAD',
    '/w/vendor/lib/.git/info/exclude',
    '/w/a/b/c/.git/index',
    '/w/src/.git',
    '/w/.claude',
    '/w/.claude/settings.json',
    '/w/.claude/skills/deploy/SKILL.md',
    '/w/.codex',
    '/w/.codex/config.toml',
    '/w/.mcp.json',
    '/w/.envrc',
    '/w/.husky',
    '/w/.husky/pre-push',
    '/w/.github/workflows',
    '/w/.github/workflows/ci.yml',
    '/w/.vscode/tasks.json',
    '/w/CLAUDE.md',
    '/w/CLAUDE.local.md',
    '/w/AGENTS.md',
    // At any depth below the working directory.
    '/w/packages/app/CLAUDE.md',
    '/w/packages/app/CLAUDE.local.md',
    '/w/packages/app/AGENTS.md',
    '/w/vendor/lib/.git/hooks/pre-commit',
    '/w/vendor/lib/.git/config',
    '/w/a/b/c/.envrc',
    '/w/sub/.claude/commands/x.md',
    '/w/sub/.github/workflows/release.yml',
    // A directory that contains an entry.
    '/w',
    '/w/',
    '/w/.git',
    '/w/.github',
    '/w/.vscode',
    '/w/vendor/lib/.git',
    // Without regard to case.
    '/w/claude.md',
    '/w/Claude.Local.MD',
    '/w/Agents.MD',
    '/w/.GIT/HOOKS/pre-commit',
    '/w/.Git/HEAD',
    '/w/sub/.GIT/Info/exclude',
    '/w/.Github/Workflows/ci.yml',
    // Through a link.
    '/w/innocent/pre-commit',
    // Spelled the long way round.
    '/w/src/../.git/config',
  ];
  for (const path of relevant) {
    it(`${path} is relevant`, () => {
      assert.equal(isExecutionRelevant(path, '/w', io), true);
    });
  }

  const irrelevant: string[] = [
    '/w/.github/workflows-old/ci.yml',
    '/w/.github/workflows.bak',
    '/w/.github/ISSUE_TEMPLATE.md',
    '/w/.github/dependabot.yml',
    '/w/CLAUDE.md.bak',
    '/w/CLAUDE.md.d/notes',
    '/w/MY-CLAUDE.md',
    '/w/CLAUDE.local.md.bak',
    '/w/CLAUDE.local.md.d/notes',
    '/w/MY-CLAUDE.local.md',
    '/w/CLAUDE.local',
    '/w/docs/AGENTS.md.txt',
    // Siblings of .git: only the whole name counts.
    '/w/.gitignore',
    '/w/.gitattributes',
    '/w/.gitmodules',
    '/w/.gitkeep',
    '/w/sub/.gitignore',
    '/w/.git-hooks/pre-commit',
    '/w/.git2/HEAD',
    '/w/.github/CODEOWNERS',
    '/w/x.git/HEAD',
    '/w/git/HEAD',
    '/w/src/git/.gitkeep',
    '/w/src/hooks/useThing.ts',
    '/w/src/config',
    '/w/hooks/pre-commit',
    '/w/workflows/ci.yml',
    '/w/.vscode/settings.json',
    '/w/.vscode/tasks.json.bak',
    '/w/tasks.json',
    '/w/.claude-notes.md',
    '/w/.codex.md',
    '/w/.envrc.example',
    '/w/.env',
    '/w/.mcp.json.bak',
    '/w/x.mcp.json',
    '/w/.husky-old/pre-push',
    '/w/src/a.ts',
    // Outside the working directory nothing is relevant to it.
    '/other/CLAUDE.md',
    '/other/CLAUDE.local.md',
    '/w-evil/CLAUDE.md',
    '/w/elsewhere/CLAUDE.md',
    '/w/elsewhere/CLAUDE.local.md',
    '/',
  ];
  for (const path of irrelevant) {
    it(`${path} is not relevant`, () => {
      assert.equal(isExecutionRelevant(path, '/w', io), false);
    });
  }

  it('measures from the working directory it is given', () => {
    assert.equal(isExecutionRelevant('/w/sub/CLAUDE.md', '/w/sub', io), true);
    assert.equal(isExecutionRelevant('/w/CLAUDE.md', '/w/sub', io), false);
    assert.equal(isExecutionRelevant('~/project/.envrc', '~/project', io), true);
  });

  it('throws for a relative path or working directory', () => {
    assert.throws(() => isExecutionRelevant('CLAUDE.md', '/w', io), /relative path/);
    assert.throws(() => isExecutionRelevant('/w/CLAUDE.md', 'w', io), /relative path/);
  });

  describe('when an entry of the working directory is a link', () => {
    const linked = volume({
      entries: [
        '/w/docs/agents.md',
        '/w/docs/mine.md',
        '/w/docs/other.md',
        '/w/tools/claude/settings.json',
        '/w/tools/gitdir/hooks',
        '/w/tools/readme.md',
        '/w/packages/app/docs/notes.md',
        '/shared/mcp.json',
        '/shared/other.json',
      ],
      links: {
        '/w/CLAUDE.md': '/w/docs/agents.md',
        '/w/CLAUDE.local.md': '/w/docs/mine.md',
        '/w/.claude': '/w/tools/claude',
        '/w/.git': '/w/tools/gitdir',
        '/w/.mcp.json': '/shared/mcp.json',
        '/w/packages/app/AGENTS.md': '/w/packages/app/docs/notes.md',
      },
    });

    const cases: [name: string, path: string, expected: boolean][] = [
      ['the entry by its own name', '/w/CLAUDE.md', true],
      ['the file the entry leads to, by its real name', '/w/docs/agents.md', true],
      ['the local instruction file by its own name', '/w/CLAUDE.local.md', true],
      ['the file the local instruction file leads to, by its real name', '/w/docs/mine.md', true],
      ['a file next to the one the entry leads to', '/w/docs/other.md', false],
      ['a file below a linked entry, by the name of the entry', '/w/.claude/settings.json', true],
      ['a file below a linked entry, by its real name', '/w/tools/claude/settings.json', true],
      ['a new file below the directory a linked entry leads to', '/w/tools/claude/skills/x/SKILL.md', true],
      ['the directory a linked entry leads to', '/w/tools/claude', true],
      ['a file next to the directory a linked entry leads to', '/w/tools/readme.md', false],
      ['an entry below a linked directory, by the name of the link', '/w/.git/hooks/pre-commit', true],
      ['an entry below a linked directory, by its real name', '/w/tools/gitdir/hooks/pre-commit', true],
      ['an entry that does not exist yet below a linked directory', '/w/tools/gitdir/config', true],
      ['any other file below a linked .git, by the name of the link', '/w/.git/HEAD', true],
      ['any other file below a linked .git, by its real name', '/w/tools/gitdir/HEAD', true],
      ['the directory a linked .git leads to', '/w/tools/gitdir', true],
      ['a file outside the working directory that an entry leads to', '/shared/mcp.json', true],
      ['a file next to it outside the working directory', '/shared/other.json', false],
      // Only entries directly in the working directory are followed.
      ['the file a linked entry in a subdirectory leads to', '/w/packages/app/docs/notes.md', false],
    ];
    for (const [name, path, expected] of cases) {
      it(`${name}: ${expected}`, () => {
        assert.equal(isExecutionRelevant(path, '/w', linked), expected);
      });
    }

    it('throws when an entry of the working directory cannot be resolved', () => {
      const looping: PathIo = {
        home: HOME,
        caseInsensitive: false,
        realpath: (path) => {
          if (path === '/w/.husky') throw new Error('too many levels of symbolic links');
          return path;
        },
      };
      assert.throws(() => isExecutionRelevant('/w/src/a.ts', '/w', looping), /too many levels/);
    });
  });

  describe('on a real directory', () => {
    let root = '';
    let real: PathIo;

    before(() => {
      root = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-relevant-')));
      real = createPathIo({ home: join(root, 'home') });
      mkdirSync(join(root, 'home'));
      mkdirSync(join(root, 'work', 'docs'), { recursive: true });
      mkdirSync(join(root, 'work', 'tools', 'claude'), { recursive: true });
      mkdirSync(join(root, 'work', 'conf'));
      writeFileSync(join(root, 'work', 'docs', 'agents.md'), 'synthetic');
      symlinkSync('docs/agents.md', join(root, 'work', 'CLAUDE.md'));
      symlinkSync('tools/claude', join(root, 'work', '.claude'));
      symlinkSync('conf/envrc', join(root, 'work', '.envrc'));
    });

    after(() => {
      rmSync(root, { recursive: true, force: true });
    });

    const cases: [name: string, segments: string[], expected: boolean][] = [
      ['a linked instruction file by its own name', ['CLAUDE.md'], true],
      ['the file a linked instruction file leads to', ['docs', 'agents.md'], true],
      ['a file next to it', ['docs', 'other.md'], false],
      [
        'a new file below a linked configuration directory, by the name of the link',
        ['.claude', 'x.json'],
        true,
      ],
      ['a new file below the directory it leads to', ['tools', 'claude', 'x.json'], true],
      ['the file a dangling entry would create', ['conf', 'envrc'], true],
      ['a file next to it', ['conf', 'other'], false],
      ['an ordinary new file', ['src', 'a.ts'], false],
    ];
    for (const [name, segments, expected] of cases) {
      it(`${name}: ${expected}`, () => {
        const path = join(root, 'work', ...segments);
        assert.equal(isExecutionRelevant(path, join(root, 'work'), real), expected);
      });
    }
  });
});

describe('closedToCommands', () => {
  it('names the entries a command must not change, directly in the working directory', () => {
    assert.deepEqual(closedToCommands('/w/proj').sort(), [
      '/w/proj/.claude',
      '/w/proj/.codex',
      '/w/proj/.envrc',
      '/w/proj/.github/workflows',
      '/w/proj/.husky',
      '/w/proj/AGENTS.md',
      '/w/proj/CLAUDE.local.md',
      '/w/proj/CLAUDE.md',
    ]);
  });

  it('leaves out the git directory and what the sandbox of the agent closes by itself', () => {
    const closed = closedToCommands('/w/proj');
    // Git commands write below the git directory, so neither it nor anything in it is closed here.
    for (const path of closed) {
      assert.equal(isInside(path, '/w/proj/.git', false), false, path);
      assert.equal(isInside('/w/proj/.git', path, false), false, path);
    }
    for (const left of [
      '/w/proj/.git',
      '/w/proj/.mcp.json',
      '/w/proj/.vscode/tasks.json',
      '/w/proj/.vscode',
    ]) {
      assert.equal(closed.includes(left), false, left);
    }
  });

  it('closes nothing but entries of the execution-relevant list, each as that list spells it', () => {
    const relevant = EXECUTION_RELEVANT.map((entry) => `/w/proj/${entry.join('/')}`);
    for (const path of closedToCommands('/w/proj')) assert.ok(relevant.includes(path), path);
    // Every entry of the list is either closed here or left to the sandbox of the agent.
    const left = relevant.filter((path) => !closedToCommands('/w/proj').includes(path)).sort();
    assert.deepEqual(left, ['/w/proj/.git', '/w/proj/.mcp.json', '/w/proj/.vscode/tasks.json']);
  });

  it('puts every path below the working directory it was built for, and none below another', () => {
    const io = lexical();
    for (const cwd of ['/w/proj', '/w', '/w/proj/packages/app', '/w/a b/한글 [x]*?']) {
      const closed = closedToCommands(cwd);
      assert.equal(closed.length, 8, cwd);
      for (const path of closed) {
        assert.ok(path.startsWith(`${cwd}/`), `${path} below ${cwd}`);
        assert.equal(isInside(path, cwd, false), true, path);
        assert.notEqual(path, cwd);
        // What is closed to a command is what the edit tool asks about.
        assert.equal(isExecutionRelevant(path, cwd, io), true, path);
      }
    }
    // Only the root of the working directory: the same names in a subdirectory are not closed.
    const closed = closedToCommands('/w/proj');
    for (const deeper of [
      '/w/proj/packages/app/CLAUDE.md',
      '/w/proj/packages/app/CLAUDE.local.md',
      '/w/proj/node_modules/pkg/AGENTS.md',
    ]) {
      assert.equal(
        closed.some((path) => isInside(deeper, path, false)),
        false,
        deeper,
      );
    }
    for (const outside of [
      '/w/CLAUDE.md',
      '/w/CLAUDE.local.md',
      '/w/proj-evil/CLAUDE.md',
      '/w/proj-evil/CLAUDE.local.md',
      '/CLAUDE.md',
    ]) {
      assert.equal(
        closed.some((path) => isInside(outside, path, false)),
        false,
        outside,
      );
    }
  });

  it('spells the paths as the working directory is spelled, and adds no pattern', () => {
    assert.deepEqual(
      closedToCommands('/w//proj/').sort(),
      closedToCommands('/w/proj').sort(),
      'empty segments and a trailing slash say nothing',
    );
    assert.ok(closedToCommands('/').includes('/CLAUDE.md'));
    assert.ok(closedToCommands('/').includes('/CLAUDE.local.md'));
    for (const path of closedToCommands('/w/proj')) assert.equal(/[*?[\]{}!\\]/.test(path), false, path);
    const decomposed = `/w/${NFD_NAME}`;
    assert.ok(closedToCommands(decomposed).includes(`${decomposed}/CLAUDE.md`));
    assert.ok(closedToCommands(decomposed).includes(`${decomposed}/CLAUDE.local.md`));
  });

  it('throws for a working directory that is relative or not canonical', () => {
    for (const cwd of ['w/proj', '', '~/proj', './proj']) {
      assert.throws(() => closedToCommands(cwd), /relative path/, JSON.stringify(cwd));
    }
    for (const cwd of ['/w/proj/..', '/w/./proj', '/w/../etc']) {
      assert.throws(() => closedToCommands(cwd), /not canonical/, cwd);
    }
  });
});

describe('samePlace', () => {
  const cases: [one: string, other: string, caseInsensitive: boolean, expected: boolean][] = [
    ['/w/proj', '/w/proj', false, true],
    ['/w/proj', '/w/proj/', false, true],
    ['/w/proj', '/w/proj/src', false, false],
    ['/w/proj/src', '/w/proj', false, false],
    ['/w/proj', '/w/proj-evil', false, false],
    ['/w/Proj', '/w/proj', false, false],
    ['/w/Proj', '/w/proj', true, true],
    [`/w/${NFC_NAME}`, `/w/${NFD_NAME}`, false, true],
    ['/', '/', false, true],
  ];
  for (const [one, other, caseInsensitive, expected] of cases) {
    it(`${one} and ${other} (${caseInsensitive ? 'ignoring' : 'respecting'} case): ${expected}`, () => {
      assert.equal(samePlace(one, other, caseInsensitive), expected);
      assert.equal(samePlace(other, one, caseInsensitive), expected);
    });
  }

  it('refuses to compare a path that is relative or not canonical', () => {
    assert.throws(() => samePlace('w/proj', '/w/proj', false), /relative path/);
    assert.throws(() => samePlace('/w/proj', '/w/proj/../proj', false), /not canonical/);
  });
});

describe('inPlace', () => {
  const session = (overrides: Partial<Fence> = {}): Fence =>
    fence({ cwd: '/w/proj', allowWrite: ['/cache/npm', '/cache/later'], ...overrides });

  const cases: [name: string, io: PathIo, fence: Fence, expected: boolean][] = [
    [
      'the working directory and the extra write directories where they were',
      volume({ entries: ['/w/proj', '/cache/npm', '/cache/later'] }),
      session(),
      true,
    ],
    [
      'an extra write directory that does not exist yet',
      volume({ entries: ['/w/proj', '/cache/npm'] }),
      session(),
      true,
    ],
    ['no extra write directory at all', volume({ entries: ['/w/proj'] }), session({ allowWrite: [] }), true],
    [
      'a working directory the volume stores in another case, on a volume that ignores case',
      volume({ entries: ['/W/Proj', '/cache/npm'], caseInsensitive: true }),
      session(),
      true,
    ],
    [
      'a working directory the volume stores in the other Unicode spelling',
      volume({ entries: [`/w/${NFD_NAME}`] }),
      session({ cwd: `/w/${NFC_NAME}`, allowWrite: [] }),
      true,
    ],
    [
      'a link where the working directory was',
      volume({ entries: ['/w', '/elsewhere', '/cache/npm'], links: { '/w/proj': '/elsewhere' } }),
      session(),
      false,
    ],
    [
      'a link in a directory above the working directory',
      volume({ entries: ['/elsewhere/proj', '/cache/npm'], links: { '/w': '/elsewhere' } }),
      session(),
      false,
    ],
    [
      'a link to a directory above it where the working directory was',
      volume({ entries: ['/w', '/cache/npm'], links: { '/w/proj': '/w' } }),
      session(),
      false,
    ],
    [
      'a link where an extra write directory was',
      volume({ entries: ['/w/proj', '/cache', '/elsewhere'], links: { '/cache/npm': '/elsewhere' } }),
      session(),
      false,
    ],
    [
      'an extra write directory that comes into being as a link',
      volume({ entries: ['/w/proj', '/cache/npm', '/elsewhere'], links: { '/cache/later': '/elsewhere' } }),
      session(),
      false,
    ],
    ['a working directory that is gone', volume({ entries: ['/w', '/cache/npm'] }), session(), false],
    [
      'a working directory that is gone with everything above it',
      volume({ entries: ['/cache/npm'] }),
      session(),
      false,
    ],
    [
      'a working directory that differs in case from what is there, on a volume that respects case',
      volume({ entries: ['/w/Proj', '/cache/npm'] }),
      session(),
      false,
    ],
    ['a working directory that is relative', lexical(), session({ cwd: 'w/proj' }), false],
    ['an extra write directory that is relative', lexical(), session({ allowWrite: ['cache'] }), false],
    ['a working directory written with the home sign', lexical(), session({ cwd: '~/proj' }), false],
  ];
  for (const [name, io, given, expected] of cases) {
    it(`${name}: ${expected ? 'in place' : 'not in place'}`, () => {
      assert.equal(inPlace(given, io), expected);
    });
  }

  it('says no, and throws nothing, when the file system cannot tell', () => {
    const failing: PathIo = {
      home: HOME,
      caseInsensitive: false,
      realpath: () => {
        throw new Error('too many levels of symbolic links');
      },
    };
    assert.equal(inPlace(session(), failing), false);
    // Only the last look fails: the existence of the working directory.
    let asked = 0;
    const late: PathIo = {
      home: HOME,
      caseInsensitive: false,
      realpath: (path) => {
        asked += 1;
        if (path === '/w/proj' && asked > 2) throw new Error('input/output error');
        return path;
      },
    };
    assert.equal(inPlace(session({ allowWrite: [] }), late), false);
  });

  it('asks the file system anew every time', () => {
    /** Where a link at the working directory leads, while there is one. */
    let link: string | undefined;
    const io: PathIo = {
      home: HOME,
      caseInsensitive: false,
      realpath: (path) => (path === '/w/proj' && link !== undefined ? link : path),
    };
    const given = session({ allowWrite: [] });
    assert.equal(inPlace(given, io), true);
    link = '/elsewhere';
    assert.equal(inPlace(given, io), false);
    link = undefined;
    assert.equal(inPlace(given, io), true);
  });

  describe('on a real directory', () => {
    let root = '';
    let real: PathIo;
    let work = '';

    before(() => {
      root = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-in-place-')));
      real = createPathIo({ home: join(root, 'home') });
      mkdirSync(join(root, 'home'));
      work = join(root, 'work');
      mkdirSync(work);
      mkdirSync(join(root, 'elsewhere'));
    });

    after(() => {
      rmSync(root, { recursive: true, force: true });
    });

    it('follows a working directory through being replaced by a link, removed, replaced by a link that leads nowhere, and put back', () => {
      const given = fence({ cwd: work, allowWrite: [join(root, 'cache')] });
      assert.equal(inPlace(given, real), true);

      renameSync(work, join(root, 'work-moved'));
      assert.equal(inPlace(given, real), false, 'the directory is gone');
      symlinkSync(join(root, 'elsewhere'), work);
      assert.equal(inPlace(given, real), false, 'a link to another directory stands in its place');
      rmSync(work);
      symlinkSync(join(root, 'nowhere'), work);
      assert.equal(inPlace(given, real), false, 'a link that leads nowhere stands in its place');
      rmSync(work);
      symlinkSync(join(root, 'work-moved'), work);
      assert.equal(inPlace(given, real), false, 'a link to the directory itself stands in its place');
      rmSync(work);

      renameSync(join(root, 'work-moved'), work);
      assert.equal(inPlace(given, real), true, 'the directory is back');
    });
  });
});
