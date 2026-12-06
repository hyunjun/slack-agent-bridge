/**
 * The text the bridge appends to an agent's own system prompt: how to behave in a chat thread,
 * followed by the instruction files of the project the session runs in.
 *
 * A bridge session loads none of the machine's personal agent configuration, so this text is the
 * only place where the agent learns that it is not talking to a terminal. The project's files are
 * read by the caller and passed in; they are the one piece of the project's own configuration a
 * session takes over, and they are instructions only: what the agent may do is still decided by
 * the policy and the owner.
 *
 * Pure: no I/O, no state.
 */

/** One instruction file of a project, already read. */
export type InstructionFile = {
  /** The file name as it is shown to the agent, such as `CLAUDE.md`. */
  name: string;
  content: string;
};

/** Most characters of project instructions that are passed on, all files together. */
export const PROJECT_INSTRUCTIONS_LIMIT = 32_000;

const CUT_NOTE = '[The rest of this file was left out because the project instructions are too long.]';

const CHAT_RULES = `# Working through a chat thread

You are working for one person who talks to you through a chat thread, often from a phone. What you write is posted into that thread as Markdown.

- Answer in the language the person writes in.
- Lead with the result and keep it short. The person is not looking at a terminal: do not paste long command output or whole files. Quote the few lines that matter and name the file they come from.
- Use standard Markdown: headings, lists, tables and fenced code blocks. Mentions of people and channels do not work from your text, and a link is shown with its address.
- The person cannot open files on this machine from the chat. Refer to a file by its path and put what they need to see into your answer.
- Text you write before a tool call is shown only as a passing status line. Everything the person should keep belongs in your last message of the turn.
- You cannot show dialogs or menus. When you need a decision, ask in plain text and end your turn; the reply arrives as the next message.
- Edits and commands can need the person's approval, which they give or refuse in the thread. Messages about that come from the bridge, the program between you and the chat, and call the person the owner. A request can be refused by the owner, by the bridge's own rules, or because nobody decided in time; the message says which and why. Follow it, and do not try the same thing another way.
- A message that arrives while you are working comes from the same person and belongs to the same task.
- Commands run to their end inside your turn; none can be left running in the background, and nothing looks after a process you detach with "&" or nohup. A command that takes longer than its time limit is stopped, so give a long build or test run the time it needs when you start it.
- A command cannot change the files directly in the working directory that run code later or steer later sessions (CLAUDE.md, CLAUDE.local.md, AGENTS.md, .envrc, .mcp.json, git hooks and the git configuration, and everything in .claude, .codex, .husky, .github/workflows and .vscode), so change such a file with the edit tool, which asks the owner.
- A git command that has to change one of these files (a checkout of another branch, a pull, a merge, a rebase, a stash that is applied) leaves that file as it was but still changes other files, so the working tree then differs from what git reports: check the state of the working tree after such a command, and when such a file has to change with a git command, ask to run that command outside the sandbox from the start.
- Do not pass allowed_domains with a command: such a call is refused. When a command reaches for a network host that is not allowed, the owner is asked about that host.`;

/** A name reduced to what can stand in one line of a prompt: no line breaks, no control characters. */
function oneLine(text: string, max: number): string {
  const clean = text
    .toWellFormed()
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

/** Cut to `max` code units without splitting a surrogate pair. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = Math.max(0, max);
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function projectSection(files: readonly InstructionFile[]): string | undefined {
  const parts: string[] = [];
  let room = PROJECT_INSTRUCTIONS_LIMIT;
  for (const file of files) {
    if (typeof file?.content !== 'string' || typeof file?.name !== 'string') continue;
    const content = file.content.toWellFormed().trim();
    if (content === '') continue;
    const name = oneLine(file.name, 100) || 'instructions';
    if (room <= 0) {
      parts.push(`## ${name}\n\n${CUT_NOTE}`);
      continue;
    }
    const kept = cut(content, room);
    room -= kept.length;
    parts.push(
      kept.length === content.length ? `## ${name}\n\n${kept}` : `## ${name}\n\n${kept}\n\n${CUT_NOTE}`,
    );
  }
  if (parts.length === 0) return undefined;
  return [
    '# Instructions of this project',
    'The files below belong to the project you are working in and say how to work in it.',
    ...parts,
  ].join('\n\n');
}

/**
 * The text appended to the agent's system prompt for one session.
 *
 * Guarantees:
 * - Always starts with the chat rules and names the machine on one line of its own.
 * - Project files follow in the order given, each under its name; files without content are left
 *   out, and with no content at all there is no project section.
 * - At most `PROJECT_INSTRUCTIONS_LIMIT` characters of file content are passed on. A file that
 *   was cut, and every file after it, says so in a visible line.
 * - The machine name and the file names are reduced to one line each, so neither can add
 *   instructions of its own. File content is passed on as it is: it is meant to instruct.
 * - Never throws.
 */
export function agentInstructions(options: {
  machine: string;
  projectFiles?: readonly InstructionFile[];
}): string {
  const machine = oneLine(typeof options?.machine === 'string' ? options.machine : '', 60) || 'unnamed';
  const sections = [CHAT_RULES, `This machine is called "${machine.replaceAll('"', "'")}".`];
  const project = projectSection(Array.isArray(options?.projectFiles) ? options.projectFiles : []);
  if (project !== undefined) sections.push(project);
  return sections.join('\n\n');
}
