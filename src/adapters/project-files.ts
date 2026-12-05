/**
 * Reads the instruction files of a project for `core/instructions.ts`.
 *
 * A bridge session loads none of the agent's own configuration, so the project's instruction file
 * is read here and appended to the system prompt. The file belongs to the project, and a project
 * can be a repository somebody else wrote: what is read goes to the model and can end up in chat.
 * So a file is read only when it is a regular file that really lies inside the project (after
 * every symbolic link is resolved), is not a protected path or a secret, and is not too large.
 * A `CLAUDE.md` that is a link to a credentials file is not read.
 *
 * Which files: for Claude `CLAUDE.md`, or `AGENTS.md` when there is no `CLAUDE.md`; for Codex
 * `AGENTS.md`. A line of the file that holds nothing but `@` and a relative path (the way
 * `CLAUDE.md` pulls in another file) adds that file after it, under the same rules; such lines
 * inside a file that was pulled in are not followed.
 */

import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';

import type { InstructionFile } from '../core/instructions.ts';
import type { AgentKind } from '../core/types.ts';
import type { Logger } from '../ports.ts';

/** Most bytes read from one instruction file; a larger file is not read at all. */
export const INSTRUCTION_FILE_BYTES = 256 * 1024;

/** Most files pulled in by `@path` lines of one instruction file. */
export const IMPORTS_FOLLOWED = 10;

export type ProjectFilesOptions = {
  /** The project's working directory: absolute, symbolic links resolved. */
  cwd: string;
  agent: AgentKind;
  /** Whether a path (absolute, links resolved) is protected or holds secrets. */
  isProtected(path: string): boolean;
  logger: Logger;
};

/** The file names an agent's instructions are looked for under, in order of preference. */
const CANDIDATES: Readonly<Record<AgentKind, readonly string[]>> = {
  claude: ['CLAUDE.md', 'AGENTS.md'],
  codex: ['AGENTS.md'],
};

/** A line that pulls in another file: `@` and a path, nothing else. */
const IMPORT_LINE = /^@([^\s@][^\s]*)$/;

type Read = { ok: true; content: string } | { ok: false; why: 'absent' | 'refused'; reason?: string };

/** Whether `child` is `parent` or lies inside it; both absolute and resolved. */
function inside(child: string, parent: string): boolean {
  const rest = relative(parent, child);
  return rest === '' || (!rest.startsWith(`..${sep}`) && rest !== '..' && !isAbsolute(rest));
}

/**
 * Read one file of the project by its path relative to the project directory.
 *
 * The checks are made on the file that is actually opened: the path is resolved first, and size
 * and kind are read from the open descriptor.
 */
function readInside(cwd: string, name: string, isProtected: (path: string) => boolean): Read {
  if (isAbsolute(name) || name.split(/[\\/]/).includes('..')) {
    return { ok: false, why: 'refused', reason: 'not a path inside the project' };
  }
  let real: string;
  try {
    real = realpathSync(join(cwd, name));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR'
      ? { ok: false, why: 'absent' }
      : { ok: false, why: 'refused', reason: code ?? 'cannot be resolved' };
  }
  if (!inside(real, cwd)) return { ok: false, why: 'refused', reason: 'leads outside the project' };
  if (isProtected(real)) return { ok: false, why: 'refused', reason: 'is a protected path' };
  let fd: number;
  try {
    // The path was resolved just now; if its last part is a link by the time it is opened,
    // somebody swapped it, and the open fails instead of following.
    fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    return { ok: false, why: 'refused', reason: (error as NodeJS.ErrnoException).code ?? 'cannot be opened' };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { ok: false, why: 'refused', reason: 'is not a regular file' };
    if (stat.size > INSTRUCTION_FILE_BYTES) return { ok: false, why: 'refused', reason: 'is too large' };
    const buffer = Buffer.alloc(stat.size);
    let read = 0;
    while (read < stat.size) {
      const got = readSync(fd, buffer, read, stat.size - read, read);
      if (got === 0) break;
      read += got;
    }
    return { ok: true, content: buffer.subarray(0, read).toString('utf8') };
  } catch (error) {
    return { ok: false, why: 'refused', reason: (error as NodeJS.ErrnoException).code ?? 'cannot be read' };
  } finally {
    closeSync(fd);
  }
}

/** The relative paths the `@path` lines of a file name, in order, each once. */
function importsOf(content: string): string[] {
  const names: string[] = [];
  for (const line of content.split(/\r?\n/)) {
    const match = IMPORT_LINE.exec(line.trim());
    const name = match?.[1];
    if (name !== undefined && !names.includes(name)) names.push(name);
  }
  return names;
}

/**
 * The instruction files of a project, for the agent that will work in it: the main file first,
 * then what it pulls in. Empty when the project has none.
 *
 * Guarantees:
 * - Every file returned is a regular file inside `cwd` after all links are resolved, is not
 *   protected (`isProtected`), and is at most `INSTRUCTION_FILE_BYTES` large.
 * - A file that is refused is left out and logged by name and reason, never by content. A file
 *   that does not exist is left out silently.
 * - At most `IMPORTS_FOLLOWED` files are pulled in, each once, and only from the main file.
 * - Never throws.
 */
export function readProjectInstructions(options: ProjectFilesOptions): InstructionFile[] {
  const { cwd, isProtected, logger } = options;
  const files: InstructionFile[] = [];
  const refuse = (name: string, reason: string | undefined): void => {
    try {
      logger.warn('a project instruction file was not read', { file: name, reason: reason ?? 'unknown' });
    } catch {
      // A logger that fails must not keep a session from starting.
    }
  };
  try {
    const candidates = Object.hasOwn(CANDIDATES, options.agent) ? CANDIDATES[options.agent] : [];
    for (const name of candidates) {
      const main = readInside(cwd, name, isProtected);
      if (!main.ok) {
        if (main.why === 'refused') refuse(name, main.reason);
        continue;
      }
      files.push({ name, content: main.content });
      for (const imported of importsOf(main.content).slice(0, IMPORTS_FOLLOWED)) {
        if (imported === name) continue;
        const extra = readInside(cwd, imported, isProtected);
        if (extra.ok) files.push({ name: imported, content: extra.content });
        else if (extra.why === 'refused') refuse(imported, extra.reason);
      }
      break;
    }
  } catch {
    refuse('(project)', 'unexpected failure');
  }
  return files;
}
