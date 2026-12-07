import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { createSandboxLeftovers, type ProcessEnded } from '../../src/adapters/sandbox-leftovers.ts';
import type { Logger } from '../../src/ports.ts';

type Line = {
  level: 'info' | 'warn' | 'error';
  message: string;
  fields: Record<string, unknown> | undefined;
};

function recordingLogger(): Logger & { lines: Line[] } {
  const lines: Line[] = [];
  const at =
    (level: Line['level']) =>
    (message: string, fields?: Record<string, unknown>): void => {
      lines.push({ level, message, fields });
    };
  return { lines, info: at('info'), warn: at('warn'), error: at('error') };
}

/**
 * What the sandbox of Claude Code was measured to leave in a working directory on Linux
 * (docs/probes.md), by path: empty directories, the ones of the git directory only in a
 * repository, and there one file of no bytes.
 */
const IN_EVERY_PROJECT = ['.claude/.cc-writes'] as const;
const IN_A_GIT_DIRECTORY = [
  '.git/NOTES_MERGE_WORKTREE',
  '.git/branches',
  '.git/glab-cli',
  '.git/remotes',
  '.git/worktrees',
] as const;
const FILE_IN_A_GIT_DIRECTORY = '.git/config.worktree';

/** Every entry the clean-up may remove: what the sandbox makes, and `.claude` around one of them. */
const CANDIDATES: readonly string[] = [
  ...IN_EVERY_PROJECT,
  '.claude',
  ...IN_A_GIT_DIRECTORY,
  FILE_IN_A_GIT_DIRECTORY,
];

/** Whether a directory stands at a path itself: a link to one does not count. */
function isDirectory(path: string): boolean {
  return existsSync(path) && lstatSync(path).isDirectory();
}

/** Do in a project what the sandbox of a process does there: make each of its entries that is missing. */
function sandboxMakesItsEntries(project: string): void {
  for (const path of IN_EVERY_PROJECT) mkdirSync(join(project, path), { recursive: true });
  if (!isDirectory(join(project, '.git'))) return;
  for (const path of IN_A_GIT_DIRECTORY) mkdirSync(join(project, path), { recursive: true });
  const file = join(project, FILE_IN_A_GIT_DIRECTORY);
  if (!existsSync(file)) writeFileSync(file, '');
}

/**
 * Everything below a directory, by path and in the order of the paths: a directory ends in a
 * slash, a link says where it leads, and a file how many bytes it holds.
 */
function below(directory: string): string[] {
  const walk = (place: string, prefix: string): string[] =>
    readdirSync(place).flatMap((name) => {
      const path = join(place, name);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) return [`${prefix}${name} -> ${readlinkSync(path)}`];
      if (stat.isDirectory()) return [`${prefix}${name}/`, ...walk(path, `${prefix}${name}/`)];
      return [`${prefix}${name} (${stat.size})`];
    });
  return walk(directory, '').sort();
}

describe('the clean-up of what the sandbox leaves in a working directory', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) {
      // Opened again where a test closed a directory, so that the root can be removed.
      for (const closed of [join(root, 'project', '.git'), join(root, 'outside', '.git')]) {
        if (isDirectory(closed)) chmodSync(closed, 0o700);
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  /** A project directory, and a directory beside it that is no part of it. */
  const layout = (): { root: string; project: string; outside: string } => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-leftovers-')));
    roots.push(root);
    const project = join(root, 'project');
    const outside = join(root, 'outside');
    mkdirSync(project);
    mkdirSync(outside);
    return { root, project, outside };
  };

  /** Put a file into a directory, with the directories above it. */
  const put = (directory: string, file: string, content = 'kept\n'): void => {
    mkdirSync(dirname(join(directory, file)), { recursive: true });
    writeFileSync(join(directory, file), content);
  };

  /** Make a project a repository, as far as the clean-up looks: a git directory with something in it. */
  const makeRepository = (project: string): void => put(project, '.git/HEAD', 'ref: refs/heads/main\n');

  /** The clean-up on a system, with what it logged. */
  const cleanUp = (platform: NodeJS.Platform = 'linux') => {
    const logger = recordingLogger();
    return { leftovers: createSandboxLeftovers({ platform, logger }), lines: logger.lines };
  };

  /** A working directory that is where it was. */
  const inPlace = (): boolean => true;

  it('removes from a project what the sandbox made there once a command had run: `.claude` and the empty `.cc-writes` in it', () => {
    const { project } = layout();
    put(project, 'notes.txt');
    const { leftovers, lines } = cleanUp();

    const ended = leftovers.enter(project);
    sandboxMakesItsEntries(project);
    assert.deepEqual(below(project), ['.claude/', '.claude/.cc-writes/', 'notes.txt (5)']);
    // It does not wait: nothing is returned, and the entries are gone when it returns.
    assert.equal(ended(inPlace), undefined);

    assert.deepEqual(below(project), ['notes.txt (5)']);
    assert.deepEqual(lines, []);
  });

  it('removes from the git directory of a repository the five empty directories and the file of no bytes that the sandbox made', () => {
    const { project } = layout();
    makeRepository(project);
    put(project, '.git/config', '[core]\n');
    mkdirSync(join(project, '.git', 'hooks'));
    const before = below(project);
    const { leftovers, lines } = cleanUp();

    const ended = leftovers.enter(project);
    sandboxMakesItsEntries(project);
    assert.deepEqual(
      below(project).filter((entry) => !before.includes(entry)),
      [
        '.claude/',
        '.claude/.cc-writes/',
        '.git/NOTES_MERGE_WORKTREE/',
        '.git/branches/',
        '.git/config.worktree (0)',
        '.git/glab-cli/',
        '.git/remotes/',
        '.git/worktrees/',
      ],
    );
    ended(inPlace);

    assert.deepEqual(below(project), before);
    assert.deepEqual(lines, []);
  });

  it('removes nothing but the entries of its list, however empty something else is that was not there before', () => {
    const { project } = layout();
    makeRepository(project);
    const { leftovers } = cleanUp();

    const ended = leftovers.enter(project);
    sandboxMakesItsEntries(project);
    // Empty directories and files of no bytes under other names: beside the entries of the
    // list, deeper in the git directory, under the same names elsewhere, and under every name
    // the sandbox covers for a command, the entries the driver closes among them.
    const others = [
      '.bashrc (0)',
      '.cc-writes/',
      '.codex/',
      '.envrc (0)',
      '.git/config.lock (0)',
      '.git/hooks/',
      '.git/info/',
      '.git/info/.claude-sandbox-noreplace/',
      '.git/objects/',
      '.git/objects/info/',
      '.git/objects/info/alternates (0)',
      '.git/objects/info/commit-graphs/',
      '.git/objects/info/commit-graphs/.claude-sandbox-noreplace/',
      '.git/refs/',
      '.git/refs/remotes/',
      '.git/worktree/',
      '.gitconfig (0)',
      '.github/',
      '.gitmodules (0)',
      '.husky/',
      '.idea (0)',
      '.mcp.json (0)',
      '.vscode (0)',
      'AGENTS.md (0)',
      'CLAUDE.local.md (0)',
      'CLAUDE.md (0)',
      'config.worktree (0)',
      'node_modules/',
      'package.json (0)',
      'sub/',
      'sub/.claude/',
      'sub/.claude/.cc-writes/',
      'sub/.git/',
      'sub/.git/remotes/',
    ];
    for (const other of others) {
      if (other.endsWith('/')) mkdirSync(join(project, other), { recursive: true });
      else put(project, other.slice(0, -' (0)'.length), '');
    }
    ended(inPlace);

    assert.deepEqual(below(project), [...others, '.git/', '.git/HEAD (21)'].sort());
  });

  it('leaves an entry that was there before the process was started, and removes the others', () => {
    for (const there of CANDIDATES) {
      const { project } = layout();
      makeRepository(project);
      // The entry as the sandbox makes it, and as somebody else can have left it there.
      if (there === FILE_IN_A_GIT_DIRECTORY) put(project, there, '');
      else mkdirSync(join(project, there), { recursive: true });
      const before = below(project);
      const { leftovers, lines } = cleanUp();

      const ended = leftovers.enter(project);
      sandboxMakesItsEntries(project);
      assert.notDeepEqual(below(project), before, `${there}: the sandbox made the rest`);
      ended(inPlace);

      // What stood there before stands there, and nothing else of the sandbox: where `.claude`
      // was there, the `.cc-writes` in it goes; where `.cc-writes` was there, both stay.
      assert.deepEqual(below(project), before, there);
      assert.deepEqual(lines, [], there);
    }
  });

  it('cannot tell who made an entry that was missing when the process was started: one that somebody else made and left empty goes, and one that holds something stays', () => {
    const { project } = layout();
    makeRepository(project);
    const { leftovers, lines } = cleanUp();

    const ended = leftovers.enter(project);
    // Between the note and the start of the process somebody else makes entries of the list:
    // two that stay empty, and one that is used.
    mkdirSync(join(project, '.claude'));
    mkdirSync(join(project, '.git', 'remotes'));
    put(project, '.git/worktrees/feature/HEAD');
    sandboxMakesItsEntries(project);
    ended(inPlace);

    assert.deepEqual(below(project), [
      '.git/',
      '.git/HEAD (21)',
      '.git/worktrees/',
      '.git/worktrees/feature/',
      '.git/worktrees/feature/HEAD (5)',
    ]);
    assert.deepEqual(lines, []);
  });

  it('leaves a project as it is where the process was never started, and counts that process no longer', () => {
    const { project } = layout();
    makeRepository(project);
    const before = below(project);
    const { leftovers, lines } = cleanUp();

    // Nothing was made, so nothing is removed.
    leftovers.enter(project)(inPlace);
    assert.deepEqual(below(project), before);

    // The next process there is the only one: what its sandbox makes goes when it has ended.
    const ended = leftovers.enter(project);
    sandboxMakesItsEntries(project);
    ended(inPlace);
    assert.deepEqual(below(project), before);
    assert.deepEqual(lines, []);
  });

  it('leaves a directory that holds something, a file that holds a byte, a link, and an entry of another kind than the sandbox makes', () => {
    // [what stands there when the process has ended, how it comes there, what the clean-up leaves of it]
    const rows: [string, (project: string, outside: string) => void, (outside: string) => string[]][] = [
      [
        'a file in `.cc-writes`',
        (project) => put(project, '.claude/.cc-writes/staged'),
        () => ['.claude/', '.claude/.cc-writes/', '.claude/.cc-writes/staged (5)'],
      ],
      [
        'a hidden file of no bytes in `.cc-writes`',
        (project) => put(project, '.claude/.cc-writes/.keep', ''),
        () => ['.claude/', '.claude/.cc-writes/', '.claude/.cc-writes/.keep (0)'],
      ],
      [
        'a file in `.claude` beside the empty `.cc-writes`',
        (project) => put(project, '.claude/settings.json'),
        // The empty directory goes, and the one that holds the file stays.
        () => ['.claude/', '.claude/settings.json (5)'],
      ],
      [
        'a directory in a directory of the git directory',
        (project) => mkdirSync(join(project, '.git', 'worktrees', 'feature')),
        () => ['.git/worktrees/', '.git/worktrees/feature/'],
      ],
      [
        'a file in a directory of the git directory',
        (project) => put(project, '.git/remotes/origin'),
        () => ['.git/remotes/', '.git/remotes/origin (5)'],
      ],
      [
        'one byte in the file of the git directory',
        (project) => writeFileSync(join(project, FILE_IN_A_GIT_DIRECTORY), '\n'),
        () => ['.git/config.worktree (1)'],
      ],
      [
        'an empty directory where the sandbox makes a file',
        (project) => {
          rmSync(join(project, FILE_IN_A_GIT_DIRECTORY));
          mkdirSync(join(project, FILE_IN_A_GIT_DIRECTORY));
        },
        () => ['.git/config.worktree/'],
      ],
      [
        'a file of no bytes where the sandbox makes a directory',
        (project) => {
          rmSync(join(project, '.git', 'glab-cli'), { recursive: true });
          put(project, '.git/glab-cli', '');
        },
        () => ['.git/glab-cli (0)'],
      ],
      [
        'a link to an empty directory where the sandbox makes a directory',
        (project, outside) => {
          rmSync(join(project, '.git', 'branches'), { recursive: true });
          mkdirSync(join(outside, 'empty'));
          symlinkSync(join(outside, 'empty'), join(project, '.git', 'branches'));
        },
        (outside) => [`.git/branches -> ${join(outside, 'empty')}`],
      ],
      [
        'a link to an empty directory of the project itself where the sandbox makes a directory',
        (project) => {
          rmSync(join(project, '.git', 'worktrees'), { recursive: true });
          mkdirSync(join(project, 'empty'));
          symlinkSync('../empty', join(project, '.git', 'worktrees'));
        },
        // Neither the link goes nor the directory it leads to.
        () => ['.git/worktrees -> ../empty', 'empty/'],
      ],
      [
        'a link to a file of no bytes where the sandbox makes a file',
        (project, outside) => {
          rmSync(join(project, FILE_IN_A_GIT_DIRECTORY));
          put(outside, 'none', '');
          symlinkSync(join(outside, 'none'), join(project, FILE_IN_A_GIT_DIRECTORY));
        },
        (outside) => [`.git/config.worktree -> ${join(outside, 'none')}`],
      ],
      [
        'a link to an empty directory where the sandbox makes `.cc-writes`',
        (project, outside) => {
          rmSync(join(project, '.claude', '.cc-writes'), { recursive: true });
          mkdirSync(join(outside, 'empty'));
          symlinkSync(join(outside, 'empty'), join(project, '.claude', '.cc-writes'));
        },
        (outside) => ['.claude/', `.claude/.cc-writes -> ${join(outside, 'empty')}`],
      ],
    ];
    for (const [name, change, left] of rows) {
      const { project, outside } = layout();
      makeRepository(project);
      const { leftovers, lines } = cleanUp();

      const ended = leftovers.enter(project);
      sandboxMakesItsEntries(project);
      change(project, outside);
      const outsideBefore = below(outside);
      ended(inPlace);

      // Every other entry of the sandbox is gone: the git directory holds what it held before.
      assert.deepEqual(below(project), [...left(outside), '.git/', '.git/HEAD (21)'].sort(), name);
      assert.deepEqual(below(outside), outsideBefore, `${name}: what a link leads to is as it was`);
      // An entry that stays because somebody uses it is no failure: nothing is said about it.
      assert.deepEqual(lines, [], name);
    }
  });

  it('follows no link above an entry: nothing is removed where a link in the place of `.git` or `.claude` leads', () => {
    /** Make outside the project what the sandbox makes in a git directory and in `.claude`. */
    const elsewhere = (outside: string): string[] => {
      for (const path of IN_A_GIT_DIRECTORY) {
        mkdirSync(join(outside, 'git', path.slice('.git/'.length)), { recursive: true });
      }
      put(outside, 'git/config.worktree', '');
      mkdirSync(join(outside, 'claude', '.cc-writes'), { recursive: true });
      return below(outside);
    };
    for (const when of ['before the process is started', 'while the process runs'] as const) {
      const { project, outside } = layout();
      const held = elsewhere(outside);
      const link = (): void => {
        symlinkSync(join(outside, 'git'), join(project, '.git'));
        symlinkSync(join(outside, 'claude'), join(project, '.claude'));
      };
      const { leftovers, lines } = cleanUp();

      if (when === 'before the process is started') link();
      const ended = leftovers.enter(project);
      if (when === 'while the process runs') link();
      ended(inPlace);

      assert.deepEqual(below(outside), held, when);
      assert.deepEqual(
        below(project),
        [`.claude -> ${join(outside, 'claude')}`, `.git -> ${join(outside, 'git')}`],
        when,
      );
      assert.deepEqual(lines, [], when);
    }

    // A git directory that is moved away while the process runs, with a link in its place: the
    // entries the sandbox made in it stay where they went, and nothing goes where the link leads.
    const { project, outside } = layout();
    makeRepository(project);
    const held = elsewhere(outside);
    const { leftovers } = cleanUp();
    const ended = leftovers.enter(project);
    sandboxMakesItsEntries(project);
    renameSync(join(project, '.git'), join(project, 'git-moved'));
    symlinkSync(join(outside, 'git'), join(project, '.git'));
    ended(inPlace);
    assert.deepEqual(below(outside), held);
    assert.deepEqual(below(project), [
      `.git -> ${join(outside, 'git')}`,
      'git-moved/',
      'git-moved/HEAD (21)',
      'git-moved/NOTES_MERGE_WORKTREE/',
      'git-moved/branches/',
      'git-moved/config.worktree (0)',
      'git-moved/glab-cli/',
      'git-moved/remotes/',
      'git-moved/worktrees/',
    ]);
  });

  it('takes a project whose `.git` is a file, as in a linked worktree, as it is', () => {
    const { project } = layout();
    put(project, '.git', 'gitdir: /somewhere/else\n');
    const { leftovers, lines } = cleanUp();

    const ended = leftovers.enter(project);
    sandboxMakesItsEntries(project);
    ended(inPlace);

    assert.deepEqual(below(project), ['.git (24)']);
    assert.deepEqual(lines, []);
  });

  it('where several processes run in one working directory, goes by what the first one found and waits for the last one to end', () => {
    const { project } = layout();
    makeRepository(project);
    const before = below(project);
    const { leftovers } = cleanUp();
    const asked: string[] = [];
    const judged = (name: string) => (): boolean => {
      asked.push(name);
      return true;
    };

    const first = leftovers.enter(project);
    sandboxMakesItsEntries(project);
    const made = below(project);
    // The others start where the sandbox of the first has made its entries.
    const second = leftovers.enter(project);
    const third = leftovers.enter(project);

    first(judged('first'));
    // A process that ends twice has ended once: the others are still counted.
    first(judged('first'));
    third(judged('third'));
    assert.deepEqual(below(project), made, 'nothing goes while a process runs there');
    assert.deepEqual(asked, [], 'nobody is asked while there is nothing to decide');

    second(judged('second'));
    assert.deepEqual(below(project), before, 'what the first one found missing is gone');
    assert.deepEqual(asked, ['second'], 'the one that ended last is asked, once');
  });

  it('notes anew for a process that starts when none runs there any more, and keeps working directories apart', () => {
    const { project, outside } = layout();
    const { leftovers } = cleanUp();

    // A process ends in a working directory that is not in its place: its entries stay.
    const displaced = leftovers.enter(project);
    sandboxMakesItsEntries(project);
    displaced(() => false);
    assert.deepEqual(below(project), ['.claude/', '.claude/.cc-writes/']);

    // To the next process there, they are entries that were there before it.
    const next = leftovers.enter(project);
    // A process in another working directory is counted for that directory alone.
    const other = leftovers.enter(outside);
    sandboxMakesItsEntries(outside);
    next(inPlace);
    assert.deepEqual(below(project), ['.claude/', '.claude/.cc-writes/']);
    assert.deepEqual(below(outside), ['.claude/', '.claude/.cc-writes/'], 'its process still runs');
    other(inPlace);
    assert.deepEqual(below(outside), []);
  });

  it('removes nothing from a working directory that is no longer in its place, or of which that cannot be told', () => {
    // [what the judgement of the caller does]
    const judgements: [string, () => boolean][] = [
      ['says no', () => false],
      [
        'throws',
        () => {
          throw new Error('the file system does not answer');
        },
      ],
      // Only a plain yes is one.
      ['answers something that is no yes', () => 'yes' as unknown as boolean],
      ['answers nothing', () => undefined as unknown as boolean],
    ];
    for (const [name, judgement] of judgements) {
      const { project } = layout();
      makeRepository(project);
      const { leftovers, lines } = cleanUp();

      const ended = leftovers.enter(project);
      sandboxMakesItsEntries(project);
      const made = below(project);
      assert.doesNotThrow(() => ended(judgement), name);

      assert.deepEqual(below(project), made, name);
      assert.deepEqual(lines, [], name);
    }
  });

  it('does nothing on any other system than Linux: nothing is removed, and nobody is asked', () => {
    for (const platform of ['darwin', 'freebsd', 'win32'] as const) {
      const { project } = layout();
      makeRepository(project);
      const { leftovers, lines } = cleanUp(platform);
      let asked = 0;

      const ended = leftovers.enter(project);
      sandboxMakesItsEntries(project);
      const made = below(project);
      ended(() => {
        asked += 1;
        return true;
      });

      assert.deepEqual(below(project), made, platform);
      assert.equal(asked, 0, platform);
      assert.deepEqual(lines, [], platform);
    }
  });

  it('does nothing for a working directory that is no absolute path', () => {
    const { project } = layout();
    const { leftovers, lines } = cleanUp();
    // The project by a path from where this process stands: the same place, and no name for it.
    const written = relative(process.cwd(), project);
    assert.equal(existsSync(written), true);

    for (const cwd of [written, '', undefined as unknown as string]) {
      const ended = leftovers.enter(cwd);
      sandboxMakesItsEntries(project);
      assert.doesNotThrow(() => ended(inPlace));
      assert.deepEqual(below(project), ['.claude/', '.claude/.cc-writes/'], String(cwd));
    }
    assert.deepEqual(lines, []);
  });

  it('leaves what it cannot remove, and says so in one line of the log that names no path', {
    skip: process.getuid?.() === 0 ? 'the superuser removes whatever the modes say' : false,
  }, () => {
    const { root, project } = layout();
    makeRepository(project);
    const { leftovers, lines } = cleanUp();

    const ended = leftovers.enter(project);
    sandboxMakesItsEntries(project);
    // Nothing can be removed from the git directory.
    chmodSync(join(project, '.git'), 0o500);
    assert.doesNotThrow(() => ended(inPlace));

    // What could be removed is gone, and the rest is where it was.
    assert.deepEqual(below(project), [
      '.git/',
      '.git/HEAD (21)',
      '.git/NOTES_MERGE_WORKTREE/',
      '.git/branches/',
      '.git/config.worktree (0)',
      '.git/glab-cli/',
      '.git/remotes/',
      '.git/worktrees/',
    ]);
    assert.deepEqual(lines, [
      {
        level: 'warn',
        message: 'claude driver could not remove what the sandbox left in a working directory',
        fields: { entries: 6, errors: ['EACCES'] },
      },
    ]);
    assert.equal(JSON.stringify(lines).includes(root), false);
    assert.equal(JSON.stringify(lines).includes('.git'), false);
  });

  it('never throws: not for a working directory that is gone or is no directory, and not when the logger fails', {
    skip: process.getuid?.() === 0 ? 'the superuser removes whatever the modes say' : false,
  }, () => {
    const { project, outside } = layout();
    const { leftovers, lines } = cleanUp();
    /** End a process that was started in a working directory, once `change` has been made there. */
    const run = (ended: ProcessEnded, change: () => void): void => {
      change();
      assert.doesNotThrow(() => ended(inPlace));
    };

    // The working directory goes while the process runs, and whoever is asked takes it for in place.
    run(leftovers.enter(project), () => rmSync(project, { recursive: true }));
    // A file stands where the working directory was.
    run(leftovers.enter(project), () => put(dirname(project), 'project', 'a file, no directory\n'));
    // A working directory that was never there.
    run(leftovers.enter(join(outside, 'missing')), () => {});
    assert.deepEqual(lines, []);

    // A logger that fails is not heard of either, and what could not be removed stays.
    const failing: Logger = {
      info: () => {},
      warn: () => {
        throw new Error('the log cannot be written');
      },
      error: () => {},
    };
    makeRepository(outside);
    run(createSandboxLeftovers({ platform: 'linux', logger: failing }).enter(outside), () => {
      sandboxMakesItsEntries(outside);
      chmodSync(join(outside, '.git'), 0o500);
    });
    assert.equal(existsSync(join(outside, '.git', 'remotes')), true);
  });
});
