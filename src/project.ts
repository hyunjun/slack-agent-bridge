/**
 * `project`: registers the working directories of this machine in `config.json`.
 *
 * The configuration of a machine names its projects: each a working directory under an alias,
 * and the owner names a project in a message by its alias. `init` registers the first one. The
 * six forms of this command add a project, list the projects, remove one, give one another
 * alias or another directory, and name the default project, so that nobody has to edit the
 * file by hand.
 *
 * The command reads `config.json` in the configuration directory of the account
 * (`bridgePaths(home).configDir`) and writes that file and `config.json.prev` beside it; on the
 * way it makes two temporary files and gives an older backup another name ("Writing" below).
 * It reads and writes nothing else of the bridge: no secrets file, no state file, not the lock
 * of the daemon, and not `config.json.bak`, in which `init` keeps the configuration as it was
 * before a run that wrote over it. It uses no network and no Slack. To judge a directory it
 * looks at the file system and changes nothing there: no directory is created, changed or
 * removed.
 *
 * # What every form does first
 *
 * The configuration is read as the daemon reads it: `config.json` is read without ever being
 * waited for (`readRegularFile`), parsed as JSON and checked with `parseConfig`, as the
 * configuration of whichever chat services it names: one, or both. The section of a chat
 * service, `slack` or `discord`, is nothing a form works on: every form leaves each section it
 * finds as it found it. Where nothing is there, the form says so and names `init`, which sets
 * such a machine up. Where what is there cannot be read as a configuration (it cannot be
 * opened, is no regular file, is no JSON, or breaks a rule of the configuration), the form says
 * which of these it is and names `doctor`, which says what is wrong, and nothing else: such a
 * file is repaired by hand, and no form of `init` starts such a machine over, whichever
 * sections the file holds (`init.ts`). A link that leads nowhere is no regular file: `init`
 * sets no machine up over it, and whether nothing is there is asked of the judgement `init`
 * decides by (`configFound`). Nothing is changed in either case.
 *
 * # `addProject`: `project add <directory> [alias]`
 *
 * 1. **The directory** is taken as it is typed. `~` and a leading `~/` stand for the home
 *    directory, as in the configuration; a path that is not absolute is taken against the
 *    directory the command was started in (`deps.cwd`). It is made absolute as it is written:
 *    empty and `.` segments are dropped, and a `..` takes away the segment before it. Behind a
 *    symbolic link the system reads a `..` differently: where the system finds the typed path
 *    at another place than the path made that way, or cannot find it at all, the directory is
 *    refused.
 * 2. **Registered already.** A directory that is the working directory of a project already is
 *    refused, and the line names the alias it has. That is judged by the place it really is:
 *    symbolic links are resolved, and names are compared as the volume compares them. The line
 *    says that the alias can be used as it is only where that is so: where the project of that
 *    alias cannot be worked in, as `list` judges it (the configuration spells its path through
 *    a symbolic link, for one), the line says that instead, and names `project list` for the
 *    reason, `project move` for a directory that was moved, which keeps every setting of the
 *    project, and `project remove` for a registration that is no longer wanted. A directory is
 *    registered once and is not added under a second alias, but its alias can be changed: where
 *    the command would have given the directory another alias than the one it has (the alias
 *    that was typed, or without one the alias of the directory's name), the line about a
 *    project that can be worked in names `project rename` as well.
 * 3. **A working directory of the bridge.** The directory must be one the bridge takes. The
 *    rule is the one the daemon opens a project by, `createProjects(...).open`, and what it
 *    refuses is refused here in its own sentence: a path that goes through a symbolic link, a
 *    place where no directory is, the home directory and what lies above it, a protected path,
 *    and a directory that holds one of the bridge's own. A directory whose content cannot be
 *    listed is refused as well, in the sentence `list` has for it: `add` registers no project
 *    that `list` and `doctor` would at once say cannot be worked in. The directory is not
 *    created.
 * 4. **The alias** is the second argument. Without one it is the alias the directory gets when
 *    nobody names one (`aliasFromPath` of the absolute path): the last name of the directory.
 *    A directory without such an alias is refused, and the line says how to name one. An alias
 *    that is taken is refused, and the line names the directory it stands for.
 * 5. **The new configuration** is the old one with the project added after the ones that are
 *    there, as `"<alias>": { "path": "<directory>" }`. The directory is written `~/...` where
 *    its absolute path lies below the home directory as that is written, and as the absolute
 *    path otherwise. Everything else stays what it was, key for key and in its order.
 * 6. **Checked.** The text that is going to be written is parsed back and checked with
 *    `parseConfig`, exactly as the daemon will read it. A path the configuration refuses is
 *    refused with a line that says which paths it takes. An alias the configuration refuses is
 *    refused with a line that says the rule of an alias, or, when the alias holds a character
 *    the person does not see as a part of it, with a line that says that.
 * 7. **Written**, as "Writing" below says.
 * 8. **Said**: which alias stands for which directory, that the configuration as it was is in
 *    `config.json.prev`, and that a daemon that runs reads the configuration when it starts,
 *    with the command that restarts it.
 *
 * # `listProjects`: `project list`
 *
 * One line for each project, in the order of the configuration: the alias, the directory as the
 * configuration spells it, `(기본)` behind the project that `defaults.project` names, and behind
 * a project that cannot be worked in a `✖` and the reason. The reason is the one `doctor`
 * gives: the bridge's sentence where the project does not open, and a sentence of its own where
 * the directory cannot be listed. The form is `done` also when a project cannot be worked in.
 *
 * # `removeProject`: `project remove <alias>`
 *
 * Takes the project of that alias out of the configuration, which is then checked and written
 * as for `add`. The directory of the project and what is in it are left alone, and a line says
 * so. Refused: an alias that is not registered, with a line that lists the ones that are; and
 * the project `defaults.project` names. That one the check refuses, as the daemon would refuse
 * a configuration whose default project is not defined, and the line says that another project
 * has to be the default one first, names `project default` for that, and `project rename` for
 * a default project that is only to get another alias.
 *
 * # `renameProject`: `project rename <alias> <new alias>`
 *
 * Gives the project of an alias another alias and changes nothing else about it. In the new
 * configuration the project stands where it stood among the projects, under the new alias and
 * with every setting it has, and `defaults.project` names the new alias where it named the old
 * one. Everything else stays what it was, key for key and in its order. The new configuration
 * is checked and written as for `add`. No directory is looked at: a project that cannot be
 * worked in gets its new alias like any other.
 *
 * Refused, the first of these that holds: an alias that is not registered, with the line of
 * `remove` that lists the ones that are; a new alias that is the one the project has, with a
 * line that says that there is nothing to change; a new alias that is taken, with the line of
 * `add` that names the directory it stands for; and a new alias the configuration refuses, with
 * the line of `add` that says the rule of an alias, or the one about a character the person
 * does not see as a part of it.
 *
 * Said: the old alias, the new one and the directory, that the configuration as it was is in
 * `config.json.prev`, the line of `add` about a daemon that runs, and that the threads that
 * were started under the old alias cannot be continued once the daemon has started again. The
 * daemon knows the project of a thread by its alias, and `state.json`, which this command
 * leaves alone, holds the old one: no session is opened for an alias the configuration does not
 * hold (`createLaunch`), so the work goes on in a new task that a new message starts.
 *
 * # `moveProject`: `project move <alias> <directory>`
 *
 * Gives the project of an alias another directory and changes nothing else about it. In the new
 * configuration the project stands where it stood among the projects, under its alias and with
 * every setting it has (`network`, `allowWrite`, `secretNames`, `instructions`); its `path` is
 * the new directory, written as `add` writes one (step 5). `defaults.project` is not touched,
 * and everything else stays what it was, key for key and in its order. The new configuration
 * is checked and written as for `add`.
 *
 * The directory is judged as `add` judges one. It is taken as it is typed (step 1). It must not
 * be the working directory of another project, judged by the place it really is (step 2); the
 * registration of the project that moves does not stand in the way. It must be one the bridge
 * takes as the working directory of this project, which keeps the names it has for files of
 * secrets, and its content must be listable (step 3): what the project may write to beside its
 * directory is not looked at, and is no better and no worse after the move than before. And
 * its path must be one the configuration takes (step 6).
 *
 * Refused, the first of these that holds: an alias that is not registered, with the line of
 * `remove` that lists the ones that are; a directory that cannot be read as it was typed, in
 * the line of `add` for it; the directory the project has, with a line that says that there is
 * nothing to change; the working directory of another project, with the line of `add` that
 * names its alias, and says whether that alias can be used as it is; a directory the bridge
 * does not take or whose content cannot be listed, in the sentence `add` has for it; and a path
 * the configuration refuses, with the line of `add` that says which paths it takes.
 *
 * The directory the project has is the one the configuration names for it: the typed directory
 * is that one when the two paths, made absolute as they are written, name one place (names are
 * compared in Unicode NFC, and without regard to case where the volume ignores case). A
 * directory that really is where the configuration's path leads, and is written otherwise, is
 * judged like any other: a project whose directory was moved away, with a symbolic link left
 * where it was, is moved to the path the directory really has.
 *
 * Said: the alias with the old directory and the new one, that the configuration as it was is
 * in `config.json.prev`, the line of `add` about a daemon that runs, and that the threads that
 * were started in the old directory cannot be continued once the daemon has started again. The
 * record of a session in `state.json`, which this command leaves alone, holds the working
 * directory the session was started in, and no session is opened whose directory is not the
 * one its project has now (`createLaunch`): a reply in such a thread is answered that the place
 * of the project has changed, and the work goes on in a new task that a new message starts.
 *
 * # `setDefaultProject`: `project default <alias>`
 *
 * Makes the project of an alias the default one: in the new configuration `defaults.project`
 * names that alias, and everything else stays what it was, key for key and in its order. The
 * new configuration is checked and written as for `add`. No directory is looked at: a project
 * that cannot be worked in is named like any other.
 *
 * Refused, the first of these that holds: an alias that is not registered, with the line of
 * `remove` that lists the ones that are; and the project that is the default one already, with
 * a line that says that there is nothing to change.
 *
 * Said: the alias and the directory of the project that is the default one now, that the
 * configuration as it was is in `config.json.prev`, the line of `add` about a daemon that runs,
 * and what the default project is for: on the card that asks the owner in which project a task
 * is to run, it is the first choice (`projectChoiceCard`).
 *
 * # Writing
 *
 * `config.json` is replaced as a whole. The new text is written to a temporary file beside it
 * (`config.json.tmp`: created exclusively, readable by the owner only, flushed to the disk),
 * and that file is renamed over `config.json`. So nothing is written through a symbolic link
 * that stands under one of these names, no reader finds half a file, and at no moment is there
 * no `config.json`. The new file is readable by its owner only, whatever the old one was.
 *
 * One command writes at a time, and none writes what it decided for a configuration that is
 * gone. The temporary file is the first thing a form makes, and while it stands, the writing
 * is that command's: a form that finds the temporary file of a command at work refuses, says
 * that another command seems to be writing, and leaves that file alone. The temporary file of
 * a command at work is a regular file that was written less than `AT_WORK_MS` ago. An older
 * one was left behind by a run that died, and gives way; so does whatever else stands under
 * the name and can be removed (a symbolic link, a named pipe). With its temporary file made,
 * the form reads `config.json` once more: when the file no longer holds what the form read at
 * its start (another command, `init` or a person has written it meanwhile), the form refuses,
 * says that the configuration has changed, and removes its temporary file.
 *
 * Before the rename over `config.json` the configuration as it was is put beside it as
 * `config.json.prev`, as a whole as well and replacing the backup of the command before: the
 * text that was read, written to `config.json.prev.tmp` and renamed. It holds byte for byte
 * what `config.json` held, as far as that was UTF-8 text, which a file of JSON is. The older
 * backup is not gone before the new configuration is in its place: until then it stands aside
 * as `config.json.prev.old`.
 *
 * The backup has a name of its own. `config.json.bak` is the file in which `init` keeps the
 * configuration as it was before a run that wrote over it. Where `init --force` started a
 * machine over, it is the only copy of what the new configuration does not hold: the other
 * projects of the old one, their settings and its limits. No form reads it, writes it, renames
 * it or removes it, however many commands follow such a run.
 *
 * # What holds for every form
 *
 * - A form that does not do what it was asked changes neither `config.json` nor
 *   `config.json.prev`: it leaves both byte for byte as it found them. And what a form says is
 *   true of what it did, also when several commands run at once: one that says it has written
 *   has put its whole configuration in place, and one that says it has not has changed nothing.
 * - No form changes `config.json.bak`, whether it does what it was asked or not.
 * - A refusal is decided before anything is written: no temporary file was made either. Only
 *   that the configuration has changed meanwhile is found out later, with the temporary file
 *   made, which is removed again.
 * - When the files cannot be written, a line says so with the code of the system. The rename
 *   over `config.json` is the last thing that is done, so that file was never touched; the
 *   temporary files are removed, and the older backup goes back to its place.
 * - What a form says is Korean, one fact per line, and a refusal is one line that says why and
 *   what to do. Beyond its own words a line names aliases, directories as the configuration
 *   spells them, file names, commands and error codes. A character of a directory's name that
 *   is not seen (a control or format character, a line or paragraph separator) is shown as `?`.
 *   No line holds an identifier of the workspace or of the owner. No line repeats an argument
 *   as it was typed: an alias or a directory that a line names is one the configuration holds.
 * - No form throws: what a form did not foresee is said in one line that names the error.
 */

import {
  closeSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  opendirSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { createProjects, LaunchError } from './adapters/launch.ts';
import { createPathIo } from './adapters/path-io.ts';
import type { Config, ProjectConfig } from './config.ts';
import {
  AMBIGUOUS_ALIASES,
  aliasFromPath,
  bridgePaths,
  CHAT_SERVICES,
  ConfigError,
  configFound,
  NotRegularFileError,
  parseConfig,
  RESERVED_ALIASES,
  readRegularFile,
} from './config.ts';
import type { PathIo } from './core/paths.ts';
import { canonicalize, expandHome, samePlace } from './core/paths.ts';
import type { Logger } from './ports.ts';

/**
 * How long a temporary file of the configuration is taken for that of a command at work. A
 * command has its temporary file for as long as it takes to write two small files and to rename
 * them; one that is older was left behind by a run that died.
 */
export const AT_WORK_MS = 10_000;

/** What a form of the command needs from the machine. */
export type ProjectDeps = {
  /** Home directory of the account. */
  home: string;
  /**
   * The directory the command was started in, as an absolute path. It is asked only by `add`
   * and `move`, and only for a directory that is not written as an absolute path.
   */
  cwd(): string;
};

/** How a form of the command ended, and what it says. */
export type ProjectResult = {
  /** `done` when the form did what it was asked; `refused` when it did not, and changed nothing. */
  outcome: 'done' | 'refused';
  /** Korean, one fact per line. A refusal is one line that says why and what to do. */
  lines: string[];
};

// ----------------------------------------------------------------------------- what the command says

function inBrackets(code: string | undefined): string {
  return code === undefined ? '' : ` (${code})`;
}

/** Every line of the command but the bridge's own sentences about a directory it refuses. */
const SAY = {
  unexpected: (name: string): string => `예상하지 못한 오류로 명령을 끝내지 못했습니다 (${name}).`,

  noConfig: 'config.json 파일이 없습니다. 먼저 init 명령으로 이 머신을 설정해 주세요.',
  /** What is there is repaired by hand: no form of `init` starts such a machine over, so none is named. */
  unreadable: (why: string): string =>
    `config.json을 설정으로 읽을 수 없습니다 (${why}). doctor 명령으로 원인을 확인해 고쳐 주세요.`,
  notAFile: '일반 파일이 아님',
  notJson: 'JSON이 아님',
  brokenRules: (count: number): string => `규칙에 맞지 않는 항목 ${count}건`,

  noCwd: (code: string | undefined): string =>
    `현재 디렉터리를 알 수 없어 상대 경로를 쓸 수 없습니다${inBrackets(code)}. 절대 경로로 적어 주세요.`,
  behindLink: '경로의 ".."이 심볼릭 링크를 거칩니다. ".." 없이 실제 경로를 적어 주세요.',
  registered: (alias: string): string =>
    `이미 등록된 디렉터리입니다 (별칭: ${alias}). 그 별칭을 그대로 쓰면 됩니다.`,
  registeredUnderAnother: (alias: string): string =>
    `이미 등록된 디렉터리입니다 (별칭: ${alias}). 그 별칭을 그대로 쓰면 됩니다. ` +
    `별칭을 바꾸려면 project rename ${alias} <새 별칭>을 실행해 주세요.`,
  registeredUnusable: (alias: string): string =>
    `이미 등록된 디렉터리입니다 (별칭: ${alias}). 그 프로젝트는 지금 쓸 수 없습니다. ` +
    `project list로 이유를 확인하고, 디렉터리를 옮겼다면 project move ${alias} <디렉터리>를, ` +
    `더 쓰지 않는 등록이라면 project remove ${alias}를 실행해 주세요.`,
  pathRule:
    '설정이 받지 않는 경로입니다. 제어 문자나 * ? [ ] { } 문자가 있는 경로, ' +
    '홈 디렉터리와 그 위의 디렉터리, 보호된 경로와 그것을 포함하는 디렉터리는 등록할 수 없습니다.',

  noDefaultAlias:
    '디렉터리 이름으로는 별칭을 정할 수 없습니다. ' +
    'project add <디렉터리> <별칭>처럼 별칭을 함께 적어 주세요.',
  aliasRule:
    '별칭은 영문 소문자나 숫자로 시작하고 영문 소문자, 숫자, -, _만 쓸 수 있습니다. ' +
    `숫자만으로 된 이름과 다음 낱말은 쓸 수 없습니다: ${[...RESERVED_ALIASES, ...AMBIGUOUS_ALIASES].join(', ')}`,
  aliasUnseen: '별칭에 제어 문자나 보이지 않는 문자가 섞여 있습니다.',
  aliasTaken: (alias: string, directory: string): string =>
    `이미 쓰이는 별칭입니다 (${alias}: ${directory}). 다른 별칭을 적어 주세요.`,

  notRegistered: (aliases: readonly string[]): string =>
    `등록되지 않은 별칭입니다. 등록된 별칭: ${aliases.join(', ')}`,
  isDefault: (alias: string): string =>
    '기본 프로젝트는 지울 수 없습니다. ' +
    '지우려면 먼저 project default <별칭>으로 다른 프로젝트를 기본 프로젝트로 정해 주세요. ' +
    `별칭을 바꾸려면 project rename ${alias} <새 별칭>을 실행해 주세요.`,
  sameAlias: '새 별칭이 지금 별칭과 같아 바꿀 것이 없습니다. 다른 별칭을 적어 주세요.',
  sameDirectory: '새 디렉터리가 지금 디렉터리와 같아 바꿀 것이 없습니다. 다른 디렉터리를 적어 주세요.',
  sameDefault: '이미 기본 프로젝트여서 바꿀 것이 없습니다. 다른 별칭을 적어 주세요.',

  notWritten: (code: string | undefined): string =>
    `설정 파일을 쓰지 못했습니다${inBrackets(code)}. 설정은 바뀌지 않았습니다.`,
  busy: '다른 명령이 설정 파일을 쓰는 중인 것 같아 아무것도 바꾸지 않았습니다. 잠시 뒤 다시 실행해 주세요.',
  changed: '명령을 실행하는 사이에 설정 파일이 바뀌어 아무것도 바꾸지 않았습니다. 다시 실행해 주세요.',
  added: (alias: string, directory: string): string =>
    `프로젝트를 등록했습니다. 별칭: ${alias}, 디렉터리: ${directory}`,
  removed: (alias: string, directory: string): string =>
    `프로젝트 등록을 지웠습니다. 별칭: ${alias}, 디렉터리: ${directory}`,
  untouched: '디렉터리와 그 안의 파일은 그대로 두었습니다.',
  renamed: (from: string, to: string, directory: string): string =>
    `프로젝트의 별칭을 바꿨습니다. 이전 별칭: ${from}, 새 별칭: ${to}, 디렉터리: ${directory}`,
  moved: (alias: string, from: string, to: string): string =>
    `프로젝트의 디렉터리를 바꿨습니다. 별칭: ${alias}, 이전 디렉터리: ${from}, 새 디렉터리: ${to}`,
  madeDefault: (alias: string, directory: string): string =>
    `기본 프로젝트를 바꿨습니다. 별칭: ${alias}, 디렉터리: ${directory}`,
  backedUp: '이전 설정은 config.json.prev로 남겼습니다.',
  restart:
    '실행 중인 데몬은 시작할 때 설정을 읽습니다. ' +
    '반영하려면 node src/cli.ts service restart를 실행하세요.',
  threads:
    '이전 별칭으로 시작한 스레드는 데몬을 다시 시작한 뒤에는 이어갈 수 없습니다. ' +
    '새 작업은 스레드 밖의 새 메시지로 시작해 주세요.',
  movedThreads:
    '이전 디렉터리에서 시작한 스레드는 데몬을 다시 시작한 뒤에는 이어갈 수 없습니다. ' +
    '새 작업은 스레드 밖의 새 메시지로 시작해 주세요.',
  firstChoice: '기본 프로젝트는 프로젝트를 묻는 카드에서 첫 번째 선택지입니다.',

  /** One project of the list: `reason` is why it cannot be worked in, when it cannot. */
  listed: (alias: string, directory: string, isDefault: boolean, reason: string | undefined): string =>
    `${alias}: ${directory}${isDefault ? ' (기본)' : ''}${reason === undefined ? '' : ` ✖ ${reason}`}`,
  notOpened: (name: string): string => `열 수 없습니다 (${name}).`,
  notListed: (code: string): string => `디렉터리의 내용을 읽을 수 없습니다 (${code}).`,
} as const;

function done(lines: string[]): ProjectResult {
  return { outcome: 'done', lines };
}

function refused(line: string): ProjectResult {
  return { outcome: 'refused', lines: [line] };
}

/** The code of a failed system call, such as `EACCES`; undefined for any other failure. */
function systemCode(error: unknown): string | undefined {
  const code: unknown = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : '';
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,39}$/.test(code) ? code : undefined;
}

/** The name of what was thrown. Never its message: that can quote anything. Never throws. */
function errorName(error: unknown): string {
  try {
    const name: unknown = error instanceof Error ? error.name : typeof error;
    return typeof name === 'string' && /^[A-Za-z][A-Za-z0-9_$]{0,59}$/.test(name) ? name : 'Error';
  } catch {
    return 'Error';
  }
}

/** The form `run` is, made one that never throws. */
function total(run: () => ProjectResult): ProjectResult {
  try {
    return run();
  } catch (error) {
    return refused(SAY.unexpected(errorName(error)));
  }
}

/**
 * A character the person does not see as a part of a name: a control character, a format
 * character, a line or paragraph separator.
 */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/** A directory as a line shows it: each run of what is not seen in its name stands as one `?`. */
function shown(directory: string): string {
  return directory.toWellFormed().replace(new RegExp(`${UNSEEN.source}+`, 'gu'), '?');
}

// ----------------------------------------------------------------------------- the configuration

/** The configuration of the account. */
type Configuration = {
  file: string;
  /** What the file holds. */
  text: string;
  /** The text as JSON: every key as the file has it, in its order. */
  json: Readonly<Record<string, unknown>>;
  /** What the daemon makes of it: checked, with absolute paths. */
  config: Config;
};

/** Reads the configuration as the daemon does, or says in one line why there is none to work on. */
function readConfiguration(home: string): Configuration | { line: string } {
  const file = join(bridgePaths(home).configDir, 'config.json');
  let text: string;
  try {
    text = readRegularFile(file);
  } catch (error) {
    if (error instanceof NotRegularFileError) return { line: SAY.unreadable(SAY.notAFile) };
    const code = systemCode(error);
    if (code === 'ENOENT') {
      // Nothing is there: the machine is not set up, and `init` sets it up. Behind a link that
      // leads nowhere no file is found either, and `init` sets no machine up over the link.
      const absent = configFound(file, { home }).is === 'absent';
      return { line: absent ? SAY.noConfig : SAY.unreadable(SAY.notAFile) };
    }
    return { line: SAY.unreadable(code ?? errorName(error)) };
  }
  let json: unknown;
  try {
    json = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return { line: SAY.unreadable(SAY.notJson) };
  }
  let config: Config;
  try {
    config = parseConfig(json, { home }, CHAT_SERVICES);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return { line: SAY.unreadable(SAY.brokenRules(error.issues.length)) };
  }
  // A configuration `parseConfig` takes is an object, and so is what it holds under `projects`.
  return { file, text, json: json as Record<string, unknown>, config };
}

/** The projects of a configuration as the file has them: every alias with what stands under it. */
function writtenProjects(configuration: Configuration): Readonly<Record<string, unknown>> {
  return configuration.json.projects as Record<string, unknown>;
}

/** The directory of a project as the configuration spells it, as a line shows it. */
function spelled(configuration: Configuration, alias: string): string {
  const projects = writtenProjects(configuration);
  const project: unknown = Object.hasOwn(projects, alias) ? projects[alias] : undefined;
  const path: unknown =
    typeof project === 'object' && project !== null ? (project as { path?: unknown }).path : undefined;
  return typeof path === 'string' ? shown(path) : '';
}

/** A configuration as the text of `config.json`: indented as `init` writes it. */
function textOf(json: unknown): string {
  return `${JSON.stringify(json, null, 2)}\n`;
}

// ----------------------------------------------------------------------------- directories

const SILENT: Logger = { info: () => {}, warn: () => {}, error: () => {} };

/** The segments of a path that name something: empty and `.` segments do not. */
function segmentsOf(path: string): string[] {
  return path.split('/').filter((segment) => segment !== '' && segment !== '.');
}

/**
 * The projects of a configuration as the bridge sees them: `open` is the bridge's own rule of
 * what a working directory is. It judges a directory and starts no agent, so the environment
 * and the secrets of agents stay empty.
 */
function projectsOf(config: Config, home: string, io: PathIo): ReturnType<typeof createProjects> {
  return createProjects({
    config,
    env: { home },
    io,
    base: { path: '', home, tmpdir: '' },
    agentSecrets: {},
    logger: SILENT,
  });
}

/** The alias a directory stands under while the bridge judges it before it has one of its own. */
const CANDIDATE = 'candidate';

/** A typed directory as step 1 of `add` reads it. */
type Typed = {
  /** The absolute path as it is written, with every `..` applied to the text. */
  path: string;
  /** The same path with its `..` segments left for the system to read; undefined without any. */
  unshortened: string | undefined;
};

/** Reads a typed directory as step 1 of `add` says, or gives the line of a refusal. */
function typedDirectory(typed: string, deps: ProjectDeps): Typed | { line: string } {
  let written = expandHome(typed, deps.home);
  if (!written.startsWith('/')) {
    let cwd: unknown;
    try {
      cwd = deps.cwd();
    } catch (error) {
      return { line: SAY.noCwd(systemCode(error)) };
    }
    if (typeof cwd !== 'string' || !cwd.startsWith('/')) return { line: SAY.noCwd(undefined) };
    written = `${cwd}/${written}`;
  }
  const segments: string[] = [];
  let shortened = false;
  for (const segment of segmentsOf(written)) {
    if (segment !== '..') {
      segments.push(segment);
    } else {
      shortened = true;
      segments.pop();
    }
  }
  return { path: `/${segments.join('/')}`, unshortened: shortened ? written : undefined };
}

/** The place a path really is, with every symbolic link resolved; undefined where that cannot be told. */
function placeOf(path: string, io: PathIo): string | undefined {
  try {
    return canonicalize(path, io);
  } catch {
    return undefined;
  }
}

/**
 * The alias of the project whose working directory really is at `place`, if there is one.
 * @param but The alias of a project that is not looked at: the one that moves to `place`.
 */
function registeredAt(config: Config, place: string, io: PathIo, but?: string): string | undefined {
  for (const [alias, project] of Object.entries(config.projects)) {
    if (alias === but) continue;
    // A project whose path cannot be resolved is at no place that could be compared.
    const other = placeOf(project.path, io);
    if (other !== undefined && samePlace(other, place, io.caseInsensitive)) return alias;
  }
  return undefined;
}

/** A typed directory as step 1 of `add` reads it, with the place it really is at. */
type Found = Typed & {
  /** Where the directory really is; undefined where that cannot be told. */
  place: string | undefined;
};

/**
 * Reads a typed directory as step 1 of `add` says and finds the place it really is at, or gives
 * the line of a refusal: the directory the command was started in is not known, or the system
 * finds the typed path at another place than the path as it is written.
 */
function foundDirectory(directory: string, deps: ProjectDeps, io: PathIo): Found | { line: string } {
  // An empty word names no directory. It is handed on as it is, and the bridge says so.
  const typed = directory === '' ? { path: '', unshortened: undefined } : typedDirectory(directory, deps);
  if ('line' in typed) return typed;
  const place = placeOf(typed.path, io);
  if (place !== undefined && typed.unshortened !== undefined) {
    const found = placeOf(typed.unshortened, io);
    if (found === undefined || !samePlace(found, place, io.caseInsensitive)) return { line: SAY.behindLink };
  }
  return { ...typed, place };
}

/**
 * Why a directory cannot be the working directory of a project, as step 3 of `add` judges it:
 * the bridge's sentence for a directory it does not take, or the sentence of `list` for one
 * whose content cannot be listed. Undefined for a directory a project can be worked in.
 * @param secretNames The names the project has for files of secrets, where it has some of its
 *   own: the bridge takes no directory of such a name as the working directory of the project.
 */
function notTaken(
  config: Config,
  home: string,
  io: PathIo,
  path: string,
  secretNames?: readonly string[],
): string | undefined {
  const candidate: ProjectConfig = { path, instructions: true };
  if (secretNames !== undefined) candidate.secretNames = [...secretNames];
  // Asked before the configuration is: the bridge has a sentence of its own for what it refuses.
  return unusable(projectsOf({ ...config, projects: { [CANDIDATE]: candidate } }, home, io), CANDIDATE);
}

/** A directory as `config.json` holds it: `~/...` below the home directory as that is written. */
function writtenPath(absolute: string, home: string): string {
  const path = segmentsOf(absolute);
  const base = segmentsOf(home);
  const below = path.length > base.length && base.every((segment, index) => segment === path[index]);
  return below ? `~/${path.slice(base.length).join('/')}` : absolute;
}

// ----------------------------------------------------------------------------- writing

function removeQuietly(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // Best effort: the failure that matters is already being reported.
  }
}

/** How often the temporary file of the configuration is asked for before the form gives way. */
const CLAIMS = 3;

/**
 * Makes the temporary file of the configuration for this command and returns it open and empty.
 * It is created exclusively: never through a link, and never in the place of a file that
 * another command is writing. What stands under the name and is not the file of a command at
 * work (see `AT_WORK_MS`) is removed first.
 *
 * @returns Undefined when a command at work has its temporary file there. That file is left alone.
 */
function claim(temporary: string): number | undefined {
  for (let tries = 0; tries < CLAIMS; tries += 1) {
    try {
      return openSync(temporary, 'wx', 0o600);
    } catch (error) {
      if (systemCode(error) !== 'EEXIST') throw error;
    }
    const stat = lstatSync(temporary, { throwIfNoEntry: false });
    // Nothing is there any more: the command that had it is through. The name is asked for again.
    if (stat === undefined) continue;
    if (stat.isFile() && Math.abs(Date.now() - stat.mtimeMs) < AT_WORK_MS) return undefined;
    // Left behind by a run that died, or nothing a command makes: a link, a named pipe.
    rmSync(temporary, { force: true });
  }
  return undefined;
}

/**
 * Writes `text` into a file this command has just made, for its owner alone, and returns once
 * the content has reached the disk.
 */
function fill(fd: number, text: string): void {
  fchmodSync(fd, 0o600);
  writeFileSync(fd, text);
  fsyncSync(fd);
}

/**
 * Writes `text` under a temporary name beside `file`, readable by the owner only from the moment
 * it exists, and returns that name once the content has reached the disk. For a command that
 * has the temporary file of the configuration: no other command writes then.
 */
function stage(file: string, text: string): string {
  const temporary = `${file}.tmp`;
  // A run that died may have left its temporary file behind.
  rmSync(temporary, { force: true });
  // Created exclusively: never written through a link or into a file somebody else made.
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    fill(fd, text);
  } catch (error) {
    removeQuietly(temporary);
    throw error;
  } finally {
    closeSync(fd);
  }
  return temporary;
}

/** Whether `config.json` holds what the form read at its start. A file that cannot be read does not. */
function unchanged(configuration: Configuration): boolean {
  try {
    return readRegularFile(configuration.file) === configuration.text;
  } catch {
    return false;
  }
}

/** Flushes a directory so that completed renames survive a power loss. Never throws. */
function flushDirectory(directory: string): void {
  try {
    const fd = openSync(directory, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Some file systems cannot flush a directory. The files are in place either way.
  }
}

/**
 * Puts `text` in the place of the configuration, and what the file held beside it as
 * `config.json.prev`, as "Writing" in the header says. The temporary file of the configuration
 * is made first, and from then until it is renamed or removed no other command writes. Both
 * files are complete under their temporary names before anything is renamed, and the rename
 * over `config.json` comes last. When a step fails, or the form stops because the
 * configuration is no longer what it read, the steps before are taken back, the last one first.
 *
 * @returns Undefined when both are in place; otherwise the line that says why they are not.
 */
function replaceConfiguration(configuration: Configuration, text: string): string | undefined {
  const { file } = configuration;
  const next = `${file}.tmp`;
  const backup = `${file}.prev`;
  const aside = `${backup}.old`;
  /** How each step that was taken is taken back, in the order of the steps. */
  const back: (() => void)[] = [];
  /** Why the form stops before the configuration is in its place, when it does. */
  let stopped: string | undefined;
  try {
    const fd = claim(next);
    if (fd === undefined) return SAY.busy;
    back.push(() => rmSync(next, { force: true }));
    try {
      // What the form decided, it decided for the configuration it read. Nobody else writes
      // from here on, so the file is read once more and has to hold that still.
      if (unchanged(configuration)) fill(fd, text);
      else stopped = SAY.changed;
    } finally {
      closeSync(fd);
    }
    if (stopped === undefined) {
      const kept = stage(backup, configuration.text);
      back.push(() => rmSync(kept, { force: true }));
      // The older backup steps aside. A directory in its place is no backup: it stays where it
      // is, and the system refuses the rename over it.
      if (lstatSync(backup, { throwIfNoEntry: false })?.isDirectory() === false) {
        renameSync(backup, aside);
        back.push(() => renameSync(aside, backup));
      }
      renameSync(kept, backup);
      back.push(() => rmSync(backup, { force: true }));
      renameSync(next, file);
    }
  } catch (error) {
    stopped = SAY.notWritten(systemCode(error));
  }
  if (stopped !== undefined) {
    for (const takeBack of back.reverse()) {
      try {
        takeBack();
      } catch {
        // Best effort: what stopped the form is already being said.
      }
    }
    return stopped;
  }
  // The older backup has done its part, and so has one that a run that died left aside.
  removeQuietly(aside);
  flushDirectory(dirname(file));
  return undefined;
}

// ----------------------------------------------------------------------------- add

function add(deps: ProjectDeps, directory: string, alias: string | undefined): ProjectResult {
  const { home } = deps;
  const configuration = readConfiguration(home);
  if ('line' in configuration) return refused(configuration.line);
  const { config } = configuration;
  const io = createPathIo({ home });

  const typed = foundDirectory(directory, deps, io);
  if ('line' in typed) return refused(typed.line);
  if (typed.place !== undefined) {
    const registered = registeredAt(config, typed.place, io);
    if (registered !== undefined) {
      // That alias is the one to use only where its project can be worked in, as `list` judges it.
      const usable = unusable(projectsOf(config, home, io), registered) === undefined;
      if (!usable) return refused(SAY.registeredUnusable(registered));
      // The alias the command would have given the directory: another one is what `rename` gives.
      const asked = alias ?? aliasFromPath(typed.path);
      const another = asked !== undefined && asked !== registered;
      return refused(another ? SAY.registeredUnderAnother(registered) : SAY.registered(registered));
    }
  }
  const reason = notTaken(config, home, io, typed.path);
  if (reason !== undefined) return refused(reason);

  const name = alias ?? aliasFromPath(typed.path);
  if (name === undefined) return refused(SAY.noDefaultAlias);
  if (Object.hasOwn(config.projects, name)) {
    return refused(SAY.aliasTaken(name, spelled(configuration, name)));
  }

  const path = writtenPath(typed.path, home);
  const text = textOf({
    ...configuration.json,
    projects: { ...writtenProjects(configuration), [name]: { path } },
  });
  try {
    parseConfig(JSON.parse(text), { home }, CHAT_SERVICES);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    const keys = error.issues.map((issue) => issue.key);
    const [aliasKey, pathKey] = [`projects.${name}`, `projects.${name}.path`];
    // Nothing else of the configuration was changed, so nothing else of it can be refused.
    if (!keys.every((key) => key === aliasKey || key === pathKey)) throw error;
    if (keys.includes(pathKey)) return refused(SAY.pathRule);
    // The rule of an alias says nothing to a person who cannot see what breaks it.
    return refused(UNSEEN.test(name) ? SAY.aliasUnseen : SAY.aliasRule);
  }

  const failure = replaceConfiguration(configuration, text);
  if (failure !== undefined) return refused(failure);
  return done([SAY.added(name, shown(path)), SAY.backedUp, SAY.restart]);
}

/**
 * `project add <directory> [alias]`. See the header.
 *
 * @param directory The directory as it was typed.
 * @param alias The alias as it was typed; without one the directory gets the alias of its name.
 */
export function addProject(deps: ProjectDeps, directory: string, alias?: string): ProjectResult {
  return total(() => add(deps, directory, alias));
}

// ----------------------------------------------------------------------------- list

/**
 * Why a project cannot be worked in, in the words `doctor` has for it; undefined when it opens
 * and its directory can be listed.
 */
function unusable(projects: ReturnType<typeof createProjects>, alias: string): string | undefined {
  let cwd: string;
  try {
    cwd = projects.open(alias).cwd;
  } catch (error) {
    return error instanceof LaunchError ? error.message : SAY.notOpened(errorName(error));
  }
  try {
    opendirSync(cwd).closeSync();
  } catch (error) {
    return SAY.notListed(systemCode(error) ?? errorName(error));
  }
  return undefined;
}

function list(home: string): ProjectResult {
  const configuration = readConfiguration(home);
  if ('line' in configuration) return refused(configuration.line);
  const projects = projectsOf(configuration.config, home, createPathIo({ home }));
  return done(
    projects.aliases.map((alias) =>
      SAY.listed(
        alias,
        spelled(configuration, alias),
        alias === projects.defaultAlias,
        unusable(projects, alias),
      ),
    ),
  );
}

/** `project list`. See the header. */
export function listProjects(deps: Pick<ProjectDeps, 'home'>): ProjectResult {
  return total(() => list(deps.home));
}

// ----------------------------------------------------------------------------- remove

function remove(home: string, alias: string): ProjectResult {
  const configuration = readConfiguration(home);
  if ('line' in configuration) return refused(configuration.line);
  const { config } = configuration;
  if (!Object.hasOwn(config.projects, alias)) return refused(SAY.notRegistered(Object.keys(config.projects)));

  const kept = Object.entries(writtenProjects(configuration)).filter(([key]) => key !== alias);
  const text = textOf({ ...configuration.json, projects: Object.fromEntries(kept) });
  try {
    parseConfig(JSON.parse(text), { home }, CHAT_SERVICES);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    // Nothing but the project was taken out, so all the configuration can miss is what named it.
    if (!error.issues.every((issue) => issue.key === 'defaults.project')) throw error;
    return refused(SAY.isDefault(alias));
  }

  const failure = replaceConfiguration(configuration, text);
  if (failure !== undefined) return refused(failure);
  return done([SAY.removed(alias, spelled(configuration, alias)), SAY.untouched, SAY.backedUp, SAY.restart]);
}

/** `project remove <alias>`. See the header. */
export function removeProject(deps: Pick<ProjectDeps, 'home'>, alias: string): ProjectResult {
  return total(() => remove(deps.home, alias));
}

// ----------------------------------------------------------------------------- rename

function rename(home: string, alias: string, to: string): ProjectResult {
  const configuration = readConfiguration(home);
  if ('line' in configuration) return refused(configuration.line);
  const { config } = configuration;
  if (!Object.hasOwn(config.projects, alias)) return refused(SAY.notRegistered(Object.keys(config.projects)));
  if (to === alias) return refused(SAY.sameAlias);
  if (Object.hasOwn(config.projects, to)) return refused(SAY.aliasTaken(to, spelled(configuration, to)));

  // The project stays where it stands among the others, with everything the file has under it.
  const projects: [string, unknown][] = Object.entries(writtenProjects(configuration)).map(
    ([key, project]) => [key === alias ? to : key, project],
  );
  // A configuration `parseConfig` takes holds an object under `defaults`.
  const defaults = configuration.json.defaults as Readonly<Record<string, unknown>>;
  const text = textOf({
    ...configuration.json,
    projects: Object.fromEntries(projects),
    ...(defaults.project === alias ? { defaults: { ...defaults, project: to } } : {}),
  });
  try {
    parseConfig(JSON.parse(text), { home }, CHAT_SERVICES);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    const keys = error.issues.map((issue) => issue.key);
    const [aliasKey, defaultKey] = [`projects.${to}`, 'defaults.project'];
    // Only the alias was changed, so only the alias can be refused. With it the configuration
    // can miss its default project: it finds none under an alias it does not take.
    if (!keys.includes(aliasKey) || !keys.every((key) => key === aliasKey || key === defaultKey)) throw error;
    // The rule of an alias says nothing to a person who cannot see what breaks it.
    return refused(UNSEEN.test(to) ? SAY.aliasUnseen : SAY.aliasRule);
  }

  const failure = replaceConfiguration(configuration, text);
  if (failure !== undefined) return refused(failure);
  return done([
    SAY.renamed(alias, to, spelled(configuration, alias)),
    SAY.backedUp,
    SAY.restart,
    SAY.threads,
  ]);
}

/**
 * `project rename <alias> <new alias>`. See the header.
 *
 * @param alias The alias of the project as it was typed.
 * @param to The alias the project is to have, as it was typed.
 */
export function renameProject(deps: Pick<ProjectDeps, 'home'>, alias: string, to: string): ProjectResult {
  return total(() => rename(deps.home, alias, to));
}

// ----------------------------------------------------------------------------- move

function move(deps: ProjectDeps, alias: string, directory: string): ProjectResult {
  const { home } = deps;
  const configuration = readConfiguration(home);
  if ('line' in configuration) return refused(configuration.line);
  const { config } = configuration;
  const own = Object.hasOwn(config.projects, alias) ? config.projects[alias] : undefined;
  if (own === undefined) return refused(SAY.notRegistered(Object.keys(config.projects)));
  const io = createPathIo({ home });

  const typed = foundDirectory(directory, deps, io);
  if ('line' in typed) return refused(typed.line);
  // The directory the configuration names for the project, written in whatever way. The empty
  // word is no path that could be compared, and the bridge says what it is.
  if (typed.path !== '' && samePlace(own.path, typed.path, io.caseInsensitive)) {
    return refused(SAY.sameDirectory);
  }
  if (typed.place !== undefined) {
    // The registration of the project that moves is the one that is given up.
    const registered = registeredAt(config, typed.place, io, alias);
    if (registered !== undefined) {
      // That alias is the one to use only where its project can be worked in, as `list` judges it.
      const usable = unusable(projectsOf(config, home, io), registered) === undefined;
      return refused(usable ? SAY.registered(registered) : SAY.registeredUnusable(registered));
    }
  }
  const reason = notTaken(config, home, io, typed.path, own.secretNames);
  if (reason !== undefined) return refused(reason);

  // The project stays where it stands among the others, with everything the file has under it
  // but its directory.
  const path = writtenPath(typed.path, home);
  const projects: [string, unknown][] = Object.entries(writtenProjects(configuration)).map(
    ([key, project]) => [key, key === alias ? { ...(project as Record<string, unknown>), path } : project],
  );
  const text = textOf({ ...configuration.json, projects: Object.fromEntries(projects) });
  try {
    parseConfig(JSON.parse(text), { home }, CHAT_SERVICES);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    // Only the directory was changed, so only the directory can be refused.
    if (!error.issues.every((issue) => issue.key === `projects.${alias}.path`)) throw error;
    return refused(SAY.pathRule);
  }

  const failure = replaceConfiguration(configuration, text);
  if (failure !== undefined) return refused(failure);
  return done([
    SAY.moved(alias, spelled(configuration, alias), shown(path)),
    SAY.backedUp,
    SAY.restart,
    SAY.movedThreads,
  ]);
}

/**
 * `project move <alias> <directory>`. See the header.
 *
 * @param alias The alias of the project as it was typed.
 * @param directory The directory the project is to have, as it was typed.
 */
export function moveProject(deps: ProjectDeps, alias: string, directory: string): ProjectResult {
  return total(() => move(deps, alias, directory));
}

// ----------------------------------------------------------------------------- default

function setDefault(home: string, alias: string): ProjectResult {
  const configuration = readConfiguration(home);
  if ('line' in configuration) return refused(configuration.line);
  const { config } = configuration;
  if (!Object.hasOwn(config.projects, alias)) return refused(SAY.notRegistered(Object.keys(config.projects)));
  if (config.defaults.project === alias) return refused(SAY.sameDefault);

  // A configuration `parseConfig` takes holds an object under `defaults`.
  const defaults = configuration.json.defaults as Readonly<Record<string, unknown>>;
  const text = textOf({ ...configuration.json, defaults: { ...defaults, project: alias } });
  // The alias is one of a project the configuration holds, so nothing of it can be refused.
  parseConfig(JSON.parse(text), { home }, CHAT_SERVICES);

  const failure = replaceConfiguration(configuration, text);
  if (failure !== undefined) return refused(failure);
  return done([
    SAY.madeDefault(alias, spelled(configuration, alias)),
    SAY.backedUp,
    SAY.restart,
    SAY.firstChoice,
  ]);
}

/**
 * `project default <alias>`. See the header.
 *
 * @param alias The alias of the project that is to be the default one, as it was typed.
 */
export function setDefaultProject(deps: Pick<ProjectDeps, 'home'>, alias: string): ProjectResult {
  return total(() => setDefault(deps.home, alias));
}
