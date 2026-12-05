import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
    assert.deepEqual(read(project, 'other' as never).files, []);
    assert.deepEqual(read(join(project, 'missing')).files, []);
    symlinkSync(join(project, 'nowhere'), join(project, 'AGENTS.md'));
    const failing: Logger = {
      info: () => {},
      warn: () => {
        throw new Error('the log is full');
      },
      error: () => {},
    };
    assert.deepEqual(
      readProjectInstructions({ cwd: project, agent: 'codex', isProtected: () => true, logger: failing }),
      [],
    );
  });
});
