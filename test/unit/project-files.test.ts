import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  IMPORTS_FOLLOWED,
  INSTRUCTION_FILE_BYTES,
  readProjectInstructions,
} from '../../src/adapters/project-files.ts';
import type { Logger } from '../../src/ports.ts';

type Warning = { message: string; fields: Record<string, unknown> | undefined };

function recordingLogger(): Logger & { warnings: Warning[] } {
  const warnings: Warning[] = [];
  return {
    warnings,
    info: () => {},
    warn: (message, fields) => warnings.push({ message, fields }),
    error: () => {},
  };
}

describe('readProjectInstructions', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  /** A project directory and a directory next to it that is not part of the project. */
  const layout = (): { project: string; outside: string } => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-project-files-')));
    roots.push(root);
    const project = join(root, 'project');
    const outside = join(root, 'outside');
    mkdirSync(project);
    mkdirSync(outside);
    return { project, outside };
  };

  const read = (
    cwd: string,
    agent: 'claude' | 'codex' = 'claude',
    isProtected: (path: string) => boolean = () => false,
  ) => {
    const logger = recordingLogger();
    const files = readProjectInstructions({ cwd, agent, isProtected, logger });
    return { files, warnings: logger.warnings };
  };

  it('finds nothing in a project without instruction files, and says nothing about it', () => {
    const { project } = layout();
    assert.deepEqual(read(project), { files: [], warnings: [] });
  });

  it('reads CLAUDE.md for Claude and prefers it to AGENTS.md', () => {
    const { project } = layout();
    writeFileSync(join(project, 'CLAUDE.md'), 'claude rules\n');
    writeFileSync(join(project, 'AGENTS.md'), 'agent rules\n');
    assert.deepEqual(read(project).files, [{ name: 'CLAUDE.md', content: 'claude rules\n' }]);
  });

  it('falls back to AGENTS.md for Claude, and reads only AGENTS.md for Codex', () => {
    const { project } = layout();
    writeFileSync(join(project, 'AGENTS.md'), 'agent rules\n');
    assert.deepEqual(read(project, 'claude').files, [{ name: 'AGENTS.md', content: 'agent rules\n' }]);
    writeFileSync(join(project, 'CLAUDE.md'), 'claude rules\n');
    assert.deepEqual(read(project, 'codex').files, [{ name: 'AGENTS.md', content: 'agent rules\n' }]);
  });

  it('adds the files a line of the main file pulls in, in order and once each', () => {
    const { project } = layout();
    mkdirSync(join(project, 'docs'));
    writeFileSync(
      join(project, 'CLAUDE.md'),
      ['@AGENTS.md', 'Some text with @mention inside.', '  @docs/style.md  ', '@AGENTS.md'].join('\n'),
    );
    writeFileSync(join(project, 'AGENTS.md'), 'agent rules\n@docs/never.md\n');
    writeFileSync(join(project, 'docs', 'style.md'), 'style\n');
    writeFileSync(join(project, 'docs', 'never.md'), 'pulled in by a file that was pulled in\n');
    assert.deepEqual(
      read(project).files.map((file) => file.name),
      ['CLAUDE.md', 'AGENTS.md', 'docs/style.md'],
    );
  });

  it('takes only a line that holds nothing but the path for one that pulls a file in', () => {
    const { project } = layout();
    mkdirSync(join(project, 'docs'));
    writeFileSync(join(project, 'docs', 'style.md'), 'style\n');
    writeFileSync(
      join(project, 'CLAUDE.md'),
      ['See @docs/style.md for the style.', '@docs/style.md and more', '- @docs/style.md'].join('\n'),
    );
    assert.deepEqual(
      read(project).files.map((file) => file.name),
      ['CLAUDE.md'],
    );
  });

  it('returns a file once, under whatever names the lines reach it, and never the main file again', () => {
    const { project } = layout();
    mkdirSync(join(project, 'docs'));
    writeFileSync(join(project, 'docs', 'style.md'), 'style\n');
    symlinkSync(join(project, 'docs', 'style.md'), join(project, 'alias.md'));
    symlinkSync(join(project, 'CLAUDE.md'), join(project, 'again.md'));
    writeFileSync(
      join(project, 'CLAUDE.md'),
      [
        '@docs/style.md',
        '@./docs/style.md',
        '@docs//style.md',
        '@alias.md',
        '@./CLAUDE.md',
        '@again.md',
      ].join('\n'),
    );
    assert.deepEqual(read(project), {
      files: [
        { name: 'CLAUDE.md', content: readFileSync(join(project, 'CLAUDE.md'), 'utf8') },
        { name: 'docs/style.md', content: 'style\n' },
      ],
      warnings: [],
    });
  });

  it('looks at no more lines that pull a file in than it follows', () => {
    const { project } = layout();
    // A file of the largest size made of nothing but such lines, each with a name of its own.
    const lines: string[] = [];
    for (let size = 0; size < INSTRUCTION_FILE_BYTES - 16; size += (lines.at(-1) ?? '').length + 1) {
      lines.push(`@${lines.length.toString(36)}`);
    }
    writeFileSync(join(project, 'CLAUDE.md'), lines.join('\n'));
    assert.ok(lines.length > 40_000);
    const began = performance.now();
    assert.equal(read(project).files.length, 1);
    // Comparing every name with every other one took seconds here; reading the file takes none.
    assert.ok(performance.now() - began < 1000, 'the file was read in less than a second');
  });

  it('does not pull a file into itself and stops after the allowed number of files', () => {
    const { project } = layout();
    const lines = ['@CLAUDE.md'];
    for (let index = 0; index < IMPORTS_FOLLOWED + 3; index += 1) {
      writeFileSync(join(project, `part-${index}.md`), `part ${index}\n`);
      lines.push(`@part-${index}.md`);
    }
    writeFileSync(join(project, 'CLAUDE.md'), lines.join('\n'));
    const names = read(project).files.map((file) => file.name);
    assert.equal(names[0], 'CLAUDE.md');
    assert.equal(names.filter((name) => name === 'CLAUDE.md').length, 1);
    assert.equal(
      names.length,
      IMPORTS_FOLLOWED,
      'the main file and the first files it names, the line for itself counted',
    );
  });

  it('refuses a file that is a link to something outside the project, and reads the fallback', () => {
    const { project, outside } = layout();
    writeFileSync(join(outside, 'secret.txt'), 'SECRET-OUTSIDE\n');
    symlinkSync(join(outside, 'secret.txt'), join(project, 'CLAUDE.md'));
    writeFileSync(join(project, 'AGENTS.md'), 'agent rules\n');
    const { files, warnings } = read(project);
    assert.deepEqual(files, [{ name: 'AGENTS.md', content: 'agent rules\n' }]);
    assert.deepEqual(warnings, [
      {
        message: 'a project instruction file was not read',
        fields: { file: 'CLAUDE.md', reason: 'leads outside the project' },
      },
    ]);
  });

  it('refuses a pulled-in path that leaves the project by "..", by an absolute path or through a linked directory', () => {
    const { project, outside } = layout();
    writeFileSync(join(outside, 'secret.txt'), 'SECRET-OUTSIDE\n');
    symlinkSync(outside, join(project, 'linked'));
    writeFileSync(
      join(project, 'CLAUDE.md'),
      ['rules', '@../outside/secret.txt', `@${join(outside, 'secret.txt')}`, '@linked/secret.txt'].join('\n'),
    );
    const { files, warnings } = read(project);
    assert.deepEqual(
      files.map((file) => file.name),
      ['CLAUDE.md'],
    );
    assert.equal(JSON.stringify(files).includes('SECRET-OUTSIDE'), false);
    assert.deepEqual(
      warnings.map((warning) => warning.fields?.reason),
      ['not a path inside the project', 'not a path inside the project', 'leads outside the project'],
    );
  });

  it('refuses a link into a directory whose name only starts like the project, and a link to the directory above', () => {
    const { project, outside } = layout();
    const sibling = `${project}-backup`;
    mkdirSync(sibling);
    writeFileSync(join(sibling, 'secret.txt'), 'SECRET-OUTSIDE\n');
    symlinkSync(join(sibling, 'secret.txt'), join(project, 'CLAUDE.md'));
    symlinkSync(join(outside, '..'), join(project, 'up'));
    writeFileSync(join(project, 'AGENTS.md'), 'rules\n@up\n');
    const { files, warnings } = read(project);
    assert.deepEqual(files, [{ name: 'AGENTS.md', content: 'rules\n@up\n' }]);
    assert.deepEqual(
      warnings.map((warning) => [warning.fields?.file, warning.fields?.reason]),
      [
        ['CLAUDE.md', 'leads outside the project'],
        ['up', 'leads outside the project'],
      ],
    );
  });

  it('does not read a file that is swapped for a link after its path was judged', () => {
    const { project, outside } = layout();
    writeFileSync(join(outside, 'secret.txt'), 'SECRET-OUTSIDE\n');
    writeFileSync(join(project, 'CLAUDE.md'), 'rules\n');
    writeFileSync(join(project, 'AGENTS.md'), 'agent rules\n');
    // The judgement of the path is the last thing that happens before the file is opened.
    const swapWhenJudged = (path: string): boolean => {
      if (basename(path) === 'CLAUDE.md') {
        rmSync(path);
        symlinkSync(join(outside, 'secret.txt'), path);
      }
      return false;
    };
    const { files, warnings } = read(project, 'claude', swapWhenJudged);
    assert.deepEqual(files, [{ name: 'AGENTS.md', content: 'agent rules\n' }]);
    assert.deepEqual(
      warnings.map((warning) => [warning.fields?.file, warning.fields?.reason]),
      [['CLAUDE.md', 'changed while it was opened']],
    );
  });

  it('does not read a file below a directory that is swapped for a link after its path was judged', () => {
    const { project, outside } = layout();
    mkdirSync(join(project, 'docs'));
    writeFileSync(join(project, 'docs', 'rules.md'), 'rules of the project\n');
    writeFileSync(join(outside, 'rules.md'), 'SECRET-OUTSIDE\n');
    writeFileSync(join(project, 'CLAUDE.md'), '@docs/rules.md\n');
    const swapWhenJudged = (path: string): boolean => {
      if (basename(path) === 'rules.md') {
        renameSync(join(project, 'docs'), join(project, 'docs-before'));
        symlinkSync(outside, join(project, 'docs'));
      }
      return false;
    };
    const { files, warnings } = read(project, 'claude', swapWhenJudged);
    assert.deepEqual(files, [{ name: 'CLAUDE.md', content: '@docs/rules.md\n' }]);
    assert.equal(JSON.stringify(files).includes('SECRET-OUTSIDE'), false);
    assert.deepEqual(
      warnings.map((warning) => [warning.fields?.file, warning.fields?.reason]),
      [['docs/rules.md', 'changed while it was opened']],
    );
  });

  it('reads through a link that stays inside the project', () => {
    const { project } = layout();
    mkdirSync(join(project, 'docs'));
    writeFileSync(join(project, 'docs', 'rules.md'), 'linked rules\n');
    symlinkSync(join(project, 'docs', 'rules.md'), join(project, 'CLAUDE.md'));
    assert.deepEqual(read(project).files, [{ name: 'CLAUDE.md', content: 'linked rules\n' }]);
  });

  it('refuses a protected file, judged by the path the link leads to', () => {
    const { project } = layout();
    writeFileSync(join(project, '.env'), 'TOKEN=not-a-real-secret\n');
    symlinkSync(join(project, '.env'), join(project, 'CLAUDE.md'));
    writeFileSync(join(project, 'AGENTS.md'), 'rules\n@.env\n');
    const { files, warnings } = read(project, 'claude', (path) => basename(path) === '.env');
    assert.deepEqual(files, [{ name: 'AGENTS.md', content: 'rules\n@.env\n' }]);
    assert.deepEqual(
      warnings.map((warning) => [warning.fields?.file, warning.fields?.reason]),
      [
        ['CLAUDE.md', 'is a protected path'],
        ['.env', 'is a protected path'],
      ],
    );
  });

  it('refuses what is not a regular file and what is too large', () => {
    const { project } = layout();
    mkdirSync(join(project, 'CLAUDE.md'));
    writeFileSync(join(project, 'AGENTS.md'), 'x'.repeat(INSTRUCTION_FILE_BYTES + 1));
    const { files, warnings } = read(project);
    assert.deepEqual(files, []);
    assert.deepEqual(
      warnings.map((warning) => [warning.fields?.file, warning.fields?.reason]),
      [
        ['CLAUDE.md', 'is not a regular file'],
        ['AGENTS.md', 'is too large'],
      ],
    );
  });

  it('refuses the project directory itself when a line names it', () => {
    const { project } = layout();
    writeFileSync(join(project, 'CLAUDE.md'), 'rules\n@.\n');
    const { files, warnings } = read(project);
    assert.deepEqual(files, [{ name: 'CLAUDE.md', content: 'rules\n@.\n' }]);
    assert.deepEqual(
      warnings.map((warning) => [warning.fields?.file, warning.fields?.reason]),
      [['.', 'is not a regular file']],
    );
  });

  it('does not wait for a file that only gives its content once somebody writes to it', () => {
    const { project } = layout();
    // A FIFO opens for reading only when a writer comes. The read runs in a process of its own,
    // so that a read that waits ends with that process instead of holding this one for ever.
    const mkfifo = (path: string): void => {
      execFileSync('mkfifo', [path], { env: { PATH: '/usr/bin:/bin' } });
    };
    mkfifo(join(project, 'CLAUDE.md'));
    mkfifo(join(project, 'pipe.md'));
    const rules = ['agent rules', '@pipe.md', ''].join('\n');
    writeFileSync(join(project, 'AGENTS.md'), rules);
    const script = [
      `import { readProjectInstructions } from ${JSON.stringify(new URL('../../src/adapters/project-files.ts', import.meta.url).href)};`,
      'const warnings = [];',
      'const logger = { info() {}, warn(message, fields) { warnings.push([fields.file, fields.reason]); }, error() {} };',
      "const files = readProjectInstructions({ cwd: process.argv[1], agent: 'claude', isProtected: () => false, logger });",
      'process.stdout.write(JSON.stringify({ files, warnings }));',
    ].join('\n');
    const output = execFileSync(process.execPath, ['--input-type=module', '--eval', script, project], {
      env: { PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
      timeout: 20_000,
    });
    assert.deepEqual(JSON.parse(output), {
      files: [{ name: 'AGENTS.md', content: rules }],
      warnings: [
        ['CLAUDE.md', 'is not a regular file'],
        ['pipe.md', 'is not a regular file'],
      ],
    });
  });

  it('reads a file of exactly the largest size', () => {
    const { project } = layout();
    writeFileSync(join(project, 'CLAUDE.md'), 'y'.repeat(INSTRUCTION_FILE_BYTES));
    assert.equal(read(project).files[0]?.content.length, INSTRUCTION_FILE_BYTES);
  });

  it('never logs what a file holds', () => {
    const { project } = layout();
    writeFileSync(join(project, '.env'), 'MARKER-IN-CONTENT\n');
    writeFileSync(join(project, 'CLAUDE.md'), 'rules MARKER-IN-CONTENT\n@.env\n');
    const { warnings } = read(project, 'claude', (path) => basename(path) === '.env');
    assert.equal(JSON.stringify(warnings).includes('MARKER-IN-CONTENT'), false);
  });

  it('does not throw for an agent it does not know, a directory that is gone or a logger that fails', () => {
    const { project } = layout();
    writeFileSync(join(project, 'CLAUDE.md'), 'rules\n');
    for (const agent of ['other', 'constructor', '__proto__']) {
      assert.deepEqual(read(project, agent as never), { files: [], warnings: [] });
    }
    assert.deepEqual(read(join(project, 'missing')), { files: [], warnings: [] });
    symlinkSync(join(project, 'nowhere'), join(project, 'AGENTS.md'));
    let asked = 0;
    const failing: Logger = {
      info: () => {},
      warn: () => {
        asked += 1;
        throw new Error('the log is full');
      },
      error: () => {},
    };
    // The main file is refused, which is said to a logger that fails, and the next one is absent.
    assert.deepEqual(
      readProjectInstructions({ cwd: project, agent: 'claude', isProtected: () => true, logger: failing }),
      [],
    );
    assert.equal(asked, 1, 'the refusal was handed to the logger');
  });

  it('reads nothing more, and does not throw, when a path cannot be judged', () => {
    const { project } = layout();
    const rules = ['rules', '@notes.md', ''].join('\n');
    writeFileSync(join(project, 'CLAUDE.md'), rules);
    writeFileSync(join(project, 'notes.md'), 'notes\n');
    const cannotJudge = (path: string): boolean => {
      if (basename(path) === 'notes.md') throw new Error(`cannot judge ${path}`);
      return false;
    };
    const { files, warnings } = read(project, 'claude', cannotJudge);
    assert.deepEqual(files, [{ name: 'CLAUDE.md', content: rules }]);
    assert.deepEqual(warnings, [
      {
        message: 'a project instruction file was not read',
        fields: { file: '(project)', reason: 'unexpected failure' },
      },
    ]);
  });
});
