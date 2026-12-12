/**
 * The command line of the bridge: `node src/cli.ts <command>`.
 *
 * | command                                        | does                                                             |
 * | ---------------------------------------------- | ---------------------------------------------------------------- |
 * | `run`                                          | runs the daemon until it is told to stop (`runDaemon`)           |
 * | `doctor [--offline] [--live] [--fit]`          | checks this machine (`runDoctor`) and prints the report          |
 * | `init [--discord] [--force]`                   | sets this machine up: tokens, owner, configuration (`runInit`, `runDiscordInit`); on a machine that is set up for the other chat service it adds its own, and with `--force` it starts its own over |
 * | `init [--discord] --remove`                    | takes one chat service away from a machine of both (`removeChatService`) |
 * | `project add <directory> [alias] | list | remove <alias> | rename <alias> <new alias> | move <alias> <directory> | default <alias>` | registers the working directories of this machine in the configuration (`project.ts`) |
 * | `service install [--dev] | uninstall | restart | stop | start | status` | manages the service of the bridge on this machine |
 * | `deploy [--force] [--no-ci-check]`             | makes the commit of this working copy the running release (`deploy`) |
 * | `version`                                      | prints the version (`bridgeVersion`)                             |
 * | `help`, `--help`, `-h`                         | prints the usage                                                 |
 *
 * `main` reads the command line, calls the command and resolves with the exit code; it never
 * ends the process. `runAsProgram` is the file run as a program: it runs the command line of
 * this process through `main` and ends the process with that code. The file calls it only when
 * it is the program, and does nothing when it is imported. `runAsProgram` takes commands to use
 * in place of the real ones, and a command line in place of the arguments of the process, so
 * that the entry file of a test, which has arguments of its own, starts the real program with
 * one command replaced.
 *
 * # Rules for every command
 *
 * - Exit codes are those of `EXIT` in `daemon.ts`: 0 when the command did what it was asked, 1
 *   when it could not, 2 when the command line was not understood (no command, an unknown
 *   command or option, a missing or surplus argument). For 2 the usage is printed to the error
 *   output and nothing else happens. A word that begins with `-` is an option, and an empty
 *   word is no argument: only a form of `project` takes arguments that are no options, and it
 *   takes no options, so a directory whose name begins with `-` is written `./-name`.
 * - `doctor` exits with 0 only when no check failed. `service status` exits with 0 when the
 *   service is loaded and running and with 1 otherwise.
 * - Of the environment of the process only `PATH`, `HOME`, `LANG`, `TMPDIR` and `USER` are ever
 *   read (`baseEnvOf`), and on Linux `XDG_RUNTIME_DIR` as well, by the commands that ask the
 *   service manager (`service`, `doctor`, a `deploy` on a machine with a service, and an
 *   `init` that finds a daemon running): it says
 *   where the user manager of the account is reached, and goes to `systemctl` and `loginctl`
 *   and nowhere else. Nothing else of the environment reaches the bridge, an agent or a command:
 *   the shell a person types in can hold credentials. A command that needs `HOME` or `PATH` and
 *   finds it missing, empty or not absolute says so and exits with 1.
 * - `doctor` and `init` need the app manifest of the directory the program lives in
 *   (`manifest/slack-app.json`) for Slack: it names the scopes the Slack app needs. When it
 *   is needed and cannot be read or is no JSON, the command says so and exits with 1. `doctor`
 *   needs it unless the configuration of the machine names Discord (`chatServiceOfFile`): on
 *   such a machine it has no row of Slack, and nothing needs those scopes. `init` needs it
 *   where its conversation for Slack goes on, to set a machine up, to add Slack or to start
 *   Slack over, and looks for a running daemon before it looks for the manifest. A run of
 *   `init` that changes nothing needs no scope. Where a command does not need the manifest it
 *   does not ask for it, and a program that has none runs the command all the same: what it
 *   hands on in its place reads the file only when the scopes are asked for after all
 *   (`manifestWhenAsked`). `init --discord` asks for the manifest on no machine, with
 *   `--force` or without, and neither does a run with `--remove`. The manifest is never
 *   waited for: what stands in its place and is no regular file (a named pipe, a device, a
 *   socket) cannot be read.
 * - Everything the command line says itself is for the person at the terminal, in Korean, one
 *   fact per line (the line of `version` is a name and a number, and a line of `project list`
 *   an alias and a directory). It never holds a token, a key or a value of a secrets file. An
 *   error that is not one of the bridge's own is printed by its name, not by its message.
 * - What the bridge logs and what its daemon prints is not the command line's own. It is passed
 *   on, and it is English like the log: under `run` the lines the daemon prints, unchanged, and
 *   on a terminal the mirror of the log; under `doctor --live` what the real turn logs.
 * - A command never throws and `main` never rejects. Run as a program, the file names an error
 *   nothing caught in one line, as it names an error a command threw, and ends the program with
 *   1 (`endOnUncaught`). Under `run` that holds until the daemon has its lock: from then on such
 *   an error is the daemon's, which stops the bridge in order.
 * - Run as a program, the file ends the process with the exit code of the command, and only
 *   once everything that was printed has left the process: an output that is a pipe takes what
 *   fits into it, and a process that ends meanwhile loses the rest (docs/probes.md). An output
 *   whose reader went away is not an error: the program ends with its exit code all the same.
 *
 * # The commands
 *
 * `run`: `runDaemon` with the home directory, the base environment, the version of the directory
 * the program lives in, the machine's total memory, and a mirror of the log to the terminal when
 * the output is one. What the daemon prints goes to the error output as it is: the service
 * manager writes that to its output file, where it is read beside the log. The result is the
 * daemon's exit code.
 *
 * `doctor`: `runDoctor` with the real probes; `--offline` leaves the chat service out, `--live`
 * adds the real turn. Without `--offline` the checks are handed what asks Slack and what asks
 * Discord (`DoctorDeps.slack`, `DoctorDeps.discord`), and ask the chat service of the machine
 * with it. Each of the two is a module that is loaded when a check asks through it and not
 * before (`Modules.slackCheck`, `Wiring.discordCheck`), so a machine loads what asks its own
 * chat service and nothing of the other, and a run that asks nobody loads neither. Discord is
 * asked with the token and the channel the check hands over and nothing else: at its own
 * address. `--fit` is the form a deploy runs before it replaces a release: the checks of the
 * daemon that is running now are left out (`DoctorDeps.fit`), and so are the checks that ask
 * Discord, which the checks themselves decide. Whether the Node binary of the
 * installed service definition is there, the checks ask the command line's own judgement of a
 * binary (`isProgram`, see `service`). The checks are handed the service of the platform, on
 * macOS and on Linux, and none anywhere else; on Linux also whether lingering is on for the
 * account, with the command that turns it on (`DoctorDeps.service.linger`, see `service`). The
 * report is printed with `formatReport`. What the real
 * turn logs goes to the error output, so that an agent that could not be closed is not lost in
 * silence: one line per entry with its level, its message and those of its fields that name
 * something, and without any secret of `agent.env` (`liveLogger`).
 *
 * `init`: the conversation that sets this machine up for Slack (`runInit`), on the terminal of
 * the process. `init --discord` is the conversation for Discord (`runDiscordInit`), and
 * `init --remove` and `init --discord --remove` take a chat service away
 * (`removeChatService`). What a run does is decided by what `config.json` holds, by the table
 * of `init.ts`, and the command line decides by the same judgement (`configFound` of
 * `config.ts`, which the conversations and the removal ask as well) what it looks at before
 * the run. "This" is the chat service of the command, and "the other" the other one:
 *
 * | `config.json`                                  | `init`                           | `init --force`                   | `init --remove`                  |
 * | ---------------------------------------------- | -------------------------------- | -------------------------------- | -------------------------------- |
 * | is not there                                   | goes on: sets the machine up     | goes on: sets the machine up     | changes nothing: nothing set up  |
 * | holds this chat service alone                  | changes nothing: it is set up    | goes on: starts the machine over | changes nothing: the only one    |
 * | holds the other chat service alone             | goes on: adds this               | changes nothing: refused         | changes nothing: not set up      |
 * | holds both                                     | changes nothing: it is set up    | goes on: starts this over        | goes on: takes this away         |
 * | is there and cannot be read as a configuration | changes nothing: refused         | changes nothing: refused         | changes nothing: refused         |
 *
 * The looks come in this order (`initPlan`, and what follows it in `initCommand`).
 *
 * 1. **What `config.json` alone decides.** A run that changes nothing looks neither for a
 *    daemon nor at the release nor for the app manifest: nobody is told to stop a daemon for
 *    a run that changes nothing, and a daemon that was stopped for it might not start again
 *    with that file. Two of these runs the command line refuses itself, on the error output
 *    and with exit code 1, having loaded nothing and not touched the terminal, in the lines
 *    `init.ts` has for them (`whyNotRead`, `otherStays`). The first is every form on a
 *    `config.json` that is there and cannot be read as a configuration: a file the account
 *    cannot open, what is no regular file, a text that is no JSON, JSON that breaks a rule,
 *    whichever sections it names. No form replaces such a file. One line says that it cannot
 *    be read and that `doctor` says why, or that the account cannot open it, with the code of
 *    the system; a second says how a machine is set up from the beginning all the same, and
 *    names the command of the conversation, or both commands for a removal. The second is
 *    `--force` on a machine whose `config.json` holds the other chat service alone, which
 *    `--force` never replaces: one line says that the machine is set up for the other chat
 *    service and names the command without `--force`, which adds, and a second says how this
 *    chat service comes to stand in the place of the other. The remaining runs that change
 *    nothing say so themselves and end at their first step: the conversation says on the
 *    terminal that the machine is set up (exit code 0), or that the configuration directory
 *    cannot be looked into (1), and the removal says in one line on the error output why
 *    there is nothing to take away (1). A home directory in which the bridge cannot name its
 *    configuration is handed on in the same way, with nothing looked at.
 * 2. **The release**, for a run that adds, and before it looks for a daemon: the release the
 *    service runs has to read a configuration of both (`readsBothChatServices` of
 *    `release.ts`, asked of the directory the link `<installDir>/current` leads to, as a
 *    deploy asks it before it goes back to a release). Where it does not, the daemon of that
 *    release would not start with what the run is about to write: the command says in one
 *    line which release that is and that it does not begin, in a second to deploy this
 *    version first, asks nothing and exits with 1. A machine without a release has nothing
 *    that could fail to read the configuration, and neither has one whose `current` leads to
 *    no directory or is no link, which no deploy made. A run that sets a machine up, starts
 *    one over or takes a chat service away writes no section beside one the machine had, and
 *    does not look.
 * 3. **A running daemon**, for every run that goes on to a conversation or to a removal, also
 *    on a machine without a `config.json`, and before the terminal is touched
 *    (`refusedBesideDaemon`). A daemon reads its configuration when it starts, and one that
 *    started before its `config.json` was moved away or deleted runs on: beside it, both would
 *    hold a connection of the same chat service, and the pairing message can be handed to the
 *    daemon as a task. When a daemon of the account runs (`runningDaemon`: its lock is live,
 *    by the daemon's own rule), the command says so in two lines, asks nothing, loads nothing
 *    and exits with 1. The first line names the command as it was run (`init`, `init
 *    --discord`, each with `--force` or `--remove` where that was given) and the process of
 *    the daemon. The second names what stops that daemon. Where the service runs it, that is
 *    `service stop`. Where the bridge runs outside the service, because it was started by hand
 *    with `run`, `service stop` stops nothing: the two lines are then the ones `service` has
 *    for such a bridge (`refuseBesideBridge`), that a bridge started by hand is running and
 *    that it is stopped where it was started. Which of the two it is, the judgement of
 *    `service` tells (`servesDaemon`, asked with what the service manager says of the
 *    service): the service runs the daemon of the lock where it is loaded and names the
 *    process of the lock as its own, and is taken to run it where it runs a daemon whose
 *    process it does not name. On a platform without a service manager the command line
 *    knows, and on a Linux without systemd, the bridge can only have been started by hand.
 *    Where the service manager does not say how the service stands, the daemon is taken for
 *    the service's. The service manager is asked how the service stands and nothing else, and
 *    only when a daemon runs. When what lies under the name of the lock does not let the
 *    command tell whether a daemon runs, it says that and where the lock lies, asks nothing
 *    and exits with 1 as well.
 * 4. **The app manifest**, for a conversation for Slack that goes on (see the rules for every
 *    command).
 *
 * `init --remove` takes Slack away from a machine of both, and `init --discord --remove`
 * Discord (`removeChatService` of `init.ts`, named by `Wiring.initRemoval` and loaded when the
 * command runs). It asks nothing, so the terminal is not touched and no manifest is read. The
 * command prints the lines the removal says, to the standard output when the chat service was
 * taken away and to the error output when it was not, and exits with 0 or with 1. `--remove`
 * together with `--force` is a command line that was not understood.
 *
 * `init --discord` is `runDiscordInit` on the same terminal: the conversation that sets the
 * machine up for Discord in the place of Slack. It is handed the questions to Discord (`askBot`,
 * `askApplication` and `askGuilds` of `adapters/discord-check.ts`), the pairing and the proof
 * (`pairInChannel` and `proveChannel` of `adapters/discord-pairing.ts`), and pairing codes of
 * as many digits as that pairing takes. Each is called with the token and what the conversation
 * names and with nothing else: they go to Discord's own addresses. The pairing alone is told
 * one thing more, how long this process has run (`performance.now`): by that it keeps its
 * Identify apart from the one of a run that ended a moment ago. The three modules are named
 * by one member of the wiring (`Wiring.discordInit`) and loaded when the command runs; nothing
 * that asks Slack is loaded for it, and the app manifest is not read. The table and the looks
 * are the ones above, with Discord as this chat service: a daemon of either chat service that
 * runs beside the pairing would see the pairing message as well.
 *
 * `project`: the six forms of `project.ts` for the home directory of the account. `add
 * <directory> [alias]` is `addProject`, which is handed the directory and the alias as they
 * were typed, and the directory the command was started in for a directory that is written
 * relative (`Wiring.cwd`); `list` is `listProjects`; `remove <alias>` is `removeProject`;
 * `rename <alias> <new alias>` is `renameProject`, which is handed the two aliases as they were
 * typed; `move <alias> <directory>` is `moveProject`, which is handed the alias and the
 * directory as they were typed, and the directory the command was started in as `add` is;
 * `default <alias>` is `setDefaultProject`. The command prints the lines the form says, to the
 * standard output when the form did what it was asked and to the error output when it refused,
 * and exits with 0 or with 1. `project` alone, with a word that is no form of it, or with
 * another number of arguments than the form takes is a command line that was not understood:
 * the usage, and 2. It asks nothing of the service and nothing of a daemon: a daemon that runs
 * reads the configuration when it starts, and a line of every form that writes says so.
 *
 * `service`: on macOS the launchd agent of `service-launchd.ts`, on Linux the systemd user
 * service of `service-systemd.ts`, each under `DEFAULT_SERVICE_LABEL`. The two adapters offer
 * the same operations with the same meaning of their answers, and the rules below hold for
 * both: the service manager is launchd or the user manager of systemd, and its program
 * `launchctl` or `systemctl`. On any other platform the command says that the service is not
 * supported there yet and exits with 1.
 *
 * - `install` writes a definition that runs `run` from the current release
 *   (`<installDir>/current`), and refuses when there is none: a service must not run from a
 *   working copy that changes under it. `--dev` installs from the directory the program lives
 *   in instead, for trying things out. The PATH written into the definition is the PATH of the
 *   process without entries that are not absolute, each entry once.
 * - The Node binary written into the definition is `node` as that PATH finds it, when that
 *   leads to the very binary that runs the command (the same real path): under a package
 *   manager the binary's own path names one version and is gone with the next upgrade, while
 *   the path on the PATH is a link that is kept. Otherwise it is the binary's own path
 *   (`serviceNode`).
 * - A binary is there when its path leads to a program: a file this account may run
 *   (`isProgram`). The command line has this one judgement of it: `install` finds `node` on the
 *   PATH by it, `doctor` is handed it for the binary the installed definition names, and
 *   `deploy`, `start` and `restart` ask it about that binary before they touch the service
 *   (`installedService`, which reads the definition of the platform's service manager). Once
 *   the path that was written names no such binary any more, the service manager has nothing to
 *   start: `service install` has to be run again, and `doctor` says so.
 * - A service whose definition names a Node binary that is not there is neither started nor
 *   restarted. launchd takes such a definition and starts nothing from it, and a restart, which
 *   ends the daemon that runs, never answers for such a service (docs/probes.md); a restart of
 *   systemd ends the daemon that runs as well, and has nothing to start in its place. So `start`
 *   and `restart` take the look at the installed definition that `deploy` takes, before they
 *   ask the service manager anything. When the binary is not there, they ask it nothing and
 *   change nothing, say that the binary is not there and name the way out as `deploy` does (see
 *   `deploy`), and exit with 1: also where the service is loaded and its daemon runs. The same
 *   holds, looked at second, for a definition whose entry file is not there: for the release
 *   link without a current release they name `deploy`, which makes one, and for any other
 *   definition `service install`, in the words `doctor` has for the two. Where such another
 *   definition stands on a machine without a current release, `service install` installs
 *   nothing, and they name the way out a `deploy` names there (see `deploy`). A `deploy` is not
 *   kept from running by a missing entry file: it is what makes it.
 * - A bridge that was started by hand (`node src/cli.ts run`) holds the lock of the daemon, and
 *   a service that is installed or started beside it starts a daemon that exits at once, every
 *   `THROTTLE_SEC` seconds, for as long as the other one runs. So `install`, `start` and
 *   `restart` look at the lock before they ask the service manager to do anything
 *   (`Wiring.daemon`: the lock is live, by the daemon's own rule, as `init` judges it).
 *   Where a daemon of the account runs that the service does not run, they change nothing, say
 *   that a bridge started by hand is running, with its process id where the lock names one, and
 *   that it has to be stopped where it runs before the command is run again, and exit with 1
 *   (`runsByHand`, `refuseBesideBridge`). The service runs the daemon of the lock where it is
 *   loaded and names the process of the lock as its own; a service that runs a daemon and does
 *   not name its process is taken to run it. Where what lies under the name of the lock does
 *   not let it tell, and where the service manager does not say how the service stands, the
 *   commands go on as they would without the look, and find what they would have found. A
 *   refusal that is decided from files alone (the one over the installed definition, and the
 *   one of `install` without a current release) comes before the look at the lock: nobody is
 *   told to stop a bridge for a command that is refused over that anyway. What only the
 *   service manager can say comes after the look: beside such a bridge a `start` is told of
 *   the bridge also where no service is installed. `stop`, `uninstall` and `status` do not
 *   look at the lock.
 * - `stop` unloads the service and waits until the service manager has let go of it; `start`
 *   loads it again from the installed definition. Each asks first how the service stands and
 *   says so when there was nothing to do: `stop` when the service is not loaded, `start` when
 *   it is loaded and running. A `start` without a definition says that the service is not
 *   installed and names `service install`.
 * - A service that is loaded and not running is neither up nor gone: the service manager is
 *   letting go of it, or is between two starts of its daemon. `start` waits until it is one of
 *   the two and loads it once it is gone (`service-launchd.ts`, `service-systemd.ts`). When it
 *   is still loaded without running after that wait, nothing was started: the command says so,
 *   names `doctor` and exits with 1.
 * - `stop`, `uninstall` and `install` end the daemon of a service that is loaded, and wait for
 *   it to stop; `start` waits for a service that is loaded and not running. Each asks first,
 *   and where it is going to wait, one line says before the wait what the command waits for, so
 *   that nobody takes the silence for a hang.
 * - A failure of the service is named from the fields of the adapter's error (`LaunchdError`,
 *   `SystemdError`), never from its message: the verb of the service manager's program and what
 *   it exited with, or the definition, with the system's code where the system refused a file.
 *   Any other error is named like every error.
 * - A call of the service manager's program that `SIGINT`, `SIGHUP` or `SIGTERM` ended is made
 *   again, a bounded number of times (`callAgain`): a terminal sends its signals to every
 *   process of the command line, also to a `launchctl` or a `systemctl` that is at work for it.
 * - On Linux the user manager of the account is reached through its runtime directory. The
 *   `XDG_RUNTIME_DIR` of the environment is taken for it only where a directory stands there
 *   that belongs to the account (`ownRuntimeDir`), and `/run/user/<uid>` otherwise: a shell
 *   entered with plain `su` keeps the runtime directory of the account it came from, and the
 *   commands have to find the user manager of their own account.
 * - On Linux a user manager that cannot be reached is a failure of its own
 *   (`SystemdError.unreachable`), whatever the command was about to do. One line says so in
 *   place of the line of the command, with its usual cause and what to do: the account has no
 *   session of its own (a shell entered with `su` or `sudo` is none) while lingering is off,
 *   and logging in as the account, or the command that turns lingering on, brings its user
 *   manager up.
 * - A Linux without systemd has no service manager the bridge knows: `systemctl` cannot be
 *   started at all there. A runner answers for a program that is not there with the exit code
 *   127, and the systemd adapter names that as what the verb exited with (`SystemdError.code`),
 *   whatever the verb was (`managerMissing`). Every form of the command that finds that out
 *   says in one line, in place of the line of the command, that this machine has no systemd to
 *   register the bridge with and that `node src/cli.ts run` runs it by hand, and exits with 1.
 *   No line names an exit code of `systemctl` then. A refusal that is decided before the service
 *   manager is asked anything (`install` without a current release, `start` and `restart` over
 *   the installed definition) is said as on every machine.
 * - On Linux `install` also sees to lingering, once the service is installed: the user manager
 *   starts a service at boot only where lingering is on for the account, and otherwise with the
 *   account's first login, and stops it with the last logout. Where lingering is not on,
 *   `install` asks logind for it, and one line says so when logind turned it on. Where logind
 *   refuses, which differs by distribution, one line says that the bridge starts at login
 *   instead of at boot and stops at logout, and names the command to run once with root
 *   (`lingerCommand`). The service is installed either way, and the command exits with 0.
 *
 * `deploy`: `deploy` for the working copy the program lives in.
 *
 * - On macOS and on Linux the deploy is handed the service of the platform only when the
 *   installed definition runs the release link with a Node binary that is there:
 *   `installedProgram` of the platform's adapter names the entry file
 *   `<installDir>/current/src/cli.ts` and a Node binary that is a program (`isProgram`).
 *   Without a definition as `service install` writes it, and on any other platform, the deploy
 *   gets no service. So a service the deploy is handed is an installed one: where the service
 *   manager does not have it loaded, it was stopped by hand, and the deploy names `service
 *   start` where it names `service install` on a machine without a service (`deploy.ts`).
 * - With the service the deploy is handed what `service start` says about a start that left the
 *   service loaded without a daemon (`DeployDeps.service.startFailure`). The two lines are
 *   written once (`NOT_RUNNING`), and a deploy whose start fails that way says them as well.
 *   Where the deploy meets a user manager that cannot be reached, the line of `service` about
 *   that is said once, before the deploy names the error and goes back.
 * - The deploy asks GitHub for the checks of the commit through `gh`, and where there is no
 *   `gh` through `DeployDeps.checks`: `commitRuns` of `adapters/github-checks.ts` with the
 *   `fetch` of this process (`Wiring.fetch`), which sends nothing of the environment.
 * - A definition that runs anything but the release link was installed with `--dev` or by
 *   hand. A deploy would stop that service, switch a link it does not use and wait in vain for
 *   the new version. So the command says that the service runs from a working copy and how to
 *   change that, and exits with 1 having touched nothing.
 * - A definition that runs the release link and names a Node binary that is not there starts
 *   nothing: an upgrade of Node has removed the binary, and the daemon that was started before
 *   runs on. A deploy would stop that daemon and could start neither the new release nor, on
 *   its way back, the old one. So the command says that the binary is not there and how to
 *   change that, and exits with 1 having touched nothing.
 * - The way out of both is `service install`, which writes a new definition, where there is a
 *   current release, and `service uninstall` before the deploy where there is none: without a
 *   release `service install` installs nothing. `service start` and `service restart` name the
 *   same way out for a binary that is not there (`refuseWithoutNode`), and for an entry file
 *   that is not there where the definition runs anything but the release link
 *   (`refuseWithoutEntry`).
 * - While the deploy holds (`DeployDeps.hold`: from the moment it is about to stop the service
 *   until it is through), `SIGINT`, `SIGHUP` and `SIGTERM` do not end the process. The first of
 *   them says in one line that the deploy cannot be interrupted between stopping and starting
 *   the service; the later ones say nothing. Afterwards the signals act as before. A call of
 *   the service manager's program that such a signal ended meanwhile is made again (see
 *   `service`), so the signal does not fail the deploy that it cannot end.
 *
 * `version`: one line, `slack-agent-bridge <version>`.
 */

import { execFile } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { accessSync, constants, lstatSync, realpathSync, statSync } from 'node:fs';
import { hostname, totalmem, userInfo } from 'node:os';
import { dirname, join } from 'node:path';

import {
  claudeBinaryPath,
  codexBinaryPath,
  installedVersion,
  pinnedClaudeCodeVersion,
} from './adapters/binaries.ts';
import { type BaseEnv, buildChildEnv } from './adapters/env.ts';
import { commitRuns } from './adapters/github-checks.ts';
import { createProcessPort } from './adapters/processes.ts';
import { probeSandbox } from './adapters/sandbox-probe.ts';
import {
  type CommandResult,
  createLaunchdService,
  DEFAULT_SERVICE_LABEL,
  installedProgram,
  LaunchdError,
  type LaunchdService,
  type ServiceStatus,
  STOP_WAIT_MS,
} from './adapters/service-launchd.ts';
import {
  createSystemdService,
  installedProgram as installedUnit,
  lingerCommand,
  SystemdError,
  type SystemdService,
} from './adapters/service-systemd.ts';
import type { TerminalInput } from './adapters/terminal.ts';
import type { AppOptions } from './app.ts';
import {
  bridgePaths,
  type ChatServiceName,
  type Config,
  type ConfigFound,
  type ConfigUnreadable,
  chatServiceOfFile,
  configFound,
  loadSecrets,
  readRegularFile,
  secretValues,
} from './config.ts';
import type { AgentKind } from './core/types.ts';
import { type DaemonHost, EXIT, errorName, LOCK_FILE, runDaemon, runningDaemon } from './daemon.ts';
import type { DeployDeps } from './deploy.ts';
import type { DoctorDeps } from './doctor.ts';
import type { Logger } from './ports.ts';
import type { ProjectResult } from './project.ts';
import { bridgeVersion, readRelease, readsBothChatServices } from './release.ts';

/** What `main` needs from the process. Tests replace all of it. */
export type CliIo = {
  /** The arguments after the program's own name. */
  argv: readonly string[];
  /** The environment of the process. Only the variables named in the header are read. */
  env: Readonly<Record<string, string | undefined>>;
  /** Writes one line to the standard output. */
  print(line: string): void;
  /** Writes one line to the error output. */
  printError(line: string): void;
  /** Whether the standard output is a terminal. */
  isTerminal: boolean;
  /** The directory the program lives in: the root of the release or working copy. */
  root: string;
  platform: NodeJS.Platform;
};

/** What a command gets: the process, and its own arguments after the command word. */
export type CommandContext = { io: CliIo; args: readonly string[] };

/** A command: resolves with the exit code. */
export type Command = (context: CommandContext) => Promise<number>;

/** The commands by name. `main` uses the real ones unless a test hands in others. */
export type Commands = {
  run: Command;
  doctor: Command;
  init: Command;
  project: Command;
  service: Command;
  deploy: Command;
  version: Command;
};

/**
 * An error of the command line itself. Its message is a Korean sentence for the person at the
 * terminal and holds nothing secret, so it is printed as it is; every other error is printed by
 * its name.
 */
export class CliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliError';
  }
}

// ----------------------------------------------------------------------------- command line

const USAGE = [
  '사용법: node src/cli.ts <명령> [옵션]',
  '',
  '명령:',
  '  run                                  데몬을 실행합니다. 중지 신호를 받을 때까지 돕니다.',
  '  doctor [--offline] [--live] [--fit]  이 머신을 점검하고 결과를 출력합니다.',
  '  init [--discord] [--force]           이 머신을 설정합니다: 토큰, 소유자, 설정 파일. --discord를 주면 Slack 대신 Discord로 설정합니다. 다른 서비스로 설정된 머신에서는 그 서비스를 그대로 두고 추가합니다. 데몬이 실행 중이면 하지 않습니다.',
  '  init [--discord] --remove            Slack과 Discord를 함께 쓰는 머신에서 한 서비스를 뺍니다: --discord를 주면 Discord, 아니면 Slack. 데몬이 실행 중이면 하지 않습니다.',
  '  project add <디렉터리> [별칭]        디렉터리를 프로젝트로 등록합니다. 별칭을 적지 않으면 디렉터리 이름을 씁니다.',
  '  project list                         등록된 프로젝트를 보여 줍니다.',
  '  project remove <별칭>                프로젝트 등록을 지웁니다. 디렉터리는 그대로 둡니다.',
  '  project rename <별칭> <새 별칭>      프로젝트의 별칭을 바꿉니다. 디렉터리와 설정은 그대로 둡니다.',
  '  project move <별칭> <디렉터리>       프로젝트의 디렉터리를 바꿉니다. 별칭과 설정은 그대로 둡니다.',
  '  project default <별칭>               기본 프로젝트를 정합니다.',
  '  service install [--dev]              브리지를 서비스로 설치합니다.',
  '  service uninstall                    서비스를 제거합니다.',
  '  service restart                      서비스를 다시 시작합니다.',
  '  service stop                         서비스를 멈춥니다.',
  '  service start                        멈춘 서비스를 시작합니다.',
  '  service status                       서비스가 실행 중인지 알려 줍니다.',
  '  deploy [--force] [--no-ci-check]     이 작업 사본의 커밋을 실행 릴리스로 만듭니다.',
  '  version                              버전을 출력합니다.',
  '  help, --help, -h                     이 사용법을 출력합니다.',
  '',
  '옵션:',
  '  doctor --offline       채팅 서비스(Slack, Discord)에 묻지 않습니다.',
  '  doctor --live          에이전트로 실제 턴을 한 번 실행합니다. 비용이 듭니다.',
  '  doctor --fit           배포가 릴리스를 바꾸기 전에 하는 점검입니다. 실행 중인 데몬은 보지 않습니다.',
  '  init --force           그 서비스만 쓰는 머신에서는 머신 설정을 처음부터 새로 만듭니다. Slack과 Discord를 함께 쓰는 머신에서는 그 서비스의 설정만 새로 만듭니다. 다른 서비스만 쓰는 머신에서는 아무것도 바꾸지 않습니다(--force 없이 실행하면 그 서비스를 추가합니다). config.json이 있는데 설정으로 읽을 수 없으면 어떤 옵션으로도 아무것도 바꾸지 않습니다. 데몬이 실행 중이면 하지 않습니다.',
  '  service install --dev  현재 릴리스 대신 이 디렉터리의 코드로 실행하게 설치합니다.',
  '  deploy --force         작업 중인 세션이 있어도 배포합니다.',
  '  deploy --no-ci-check   GitHub의 검사 결과를 확인하지 않습니다.',
  '',
  '종료 코드: 0 성공, 1 실패, 2 명령줄을 이해하지 못함.',
];

/** The usage text, in Korean, ending with a line break. It names every command of the table. */
export function usage(): string {
  return `${USAGE.join('\n')}\n`;
}

/** The three spellings of the request for the usage. */
const HELP: readonly string[] = ['help', '--help', '-h'];

/**
 * What may follow each command word: its options, or for a command with subcommands the
 * options of each. Everything else is a command line that was not understood.
 */
const ACCEPTS: {
  readonly [Name in keyof Commands]: readonly string[] | Readonly<Record<string, readonly string[]>>;
} = {
  run: [],
  doctor: ['--offline', '--live', '--fit'],
  init: ['--force', '--discord', '--remove'],
  project: { add: [], list: [], remove: [], rename: [], move: [], default: [] },
  service: { install: ['--dev'], uninstall: [], restart: [], stop: [], start: [], status: [] },
  deploy: ['--force', '--no-ci-check'],
  version: [],
};

/**
 * The forms that take arguments that are no options, each with how many of them it takes: the
 * fewest and the most. Every other command and subcommand takes none.
 */
const ARGUMENTS: Readonly<Record<string, readonly [fewest: number, most: number]>> = {
  'project add': [1, 2],
  'project remove': [1, 1],
  'project rename': [2, 2],
  'project move': [2, 2],
  'project default': [1, 1],
};

/**
 * The options of a form that do not go together: a command line that gives both of a pair was
 * not understood.
 */
const APART: Readonly<Record<string, readonly (readonly [string, string])[]>> = {
  init: [['--force', '--remove']],
};

function isCommand(word: string): word is keyof Commands {
  return Object.hasOwn(ACCEPTS, word);
}

/**
 * Whether the arguments of a command are the ones it takes: known options, each at most once
 * and none beside one it does not go together with, and as many arguments that are no options
 * as its form takes. A word that begins with `-` is an option, and an empty word is no
 * argument.
 */
function understood(name: keyof Commands, args: readonly string[]): boolean {
  const accepted = ACCEPTS[name];
  let options: readonly string[];
  let rest = args;
  let form: string = name;
  if (Array.isArray(accepted)) {
    options = accepted;
  } else {
    const [sub, ...after] = args;
    const bySub = accepted as Readonly<Record<string, readonly string[]>>;
    if (sub === undefined || !Object.hasOwn(bySub, sub)) return false;
    options = bySub[sub] ?? [];
    rest = after;
    form = `${name} ${sub}`;
  }
  const [fewest, most] = (Object.hasOwn(ARGUMENTS, form) ? ARGUMENTS[form] : undefined) ?? [0, 0];
  const words = rest.filter((arg) => !arg.startsWith('-'));
  if (words.length < fewest || words.length > most || words.includes('')) return false;
  const given = rest.filter((arg) => arg.startsWith('-'));
  if (!given.every((arg, index) => options.includes(arg) && given.indexOf(arg) === index)) return false;
  const apart = (Object.hasOwn(APART, form) ? APART[form] : undefined) ?? [];
  return !apart.some((pair) => pair.every((option) => given.includes(option)));
}

/** Print a text that ends with a line break, line by line. */
function printText(print: (line: string) => void, text: string): void {
  for (const line of text.replace(/\n$/, '').split('\n')) print(line);
}

const ERROR_CODE = /^[A-Z][A-Z0-9_]{1,40}$/;

/** The error code of the system an error carries, when it carries one. */
function systemCode(error: unknown): string | undefined {
  let code: unknown;
  try {
    code = (error as { code?: unknown } | null | undefined)?.code;
  } catch {
    code = undefined;
  }
  return typeof code === 'string' && ERROR_CODE.test(code) ? code : undefined;
}

/** An error as it may be shown: its name, and the error code of the system when it has one. */
function nameAndCode(error: unknown): string {
  const name = errorName(error);
  const code = systemCode(error);
  return code === undefined ? name : `${name}, ${code}`;
}

/** An error behind another one, as it may be shown: the error code of the system, or its name. */
function codeOrName(error: unknown): string {
  return systemCode(error) ?? errorName(error);
}

/** The line that says why a command ended early. */
function failureLine(error: unknown): string {
  return error instanceof CliError ? error.message : `명령을 끝내지 못했습니다 (${nameAndCode(error)}).`;
}

/**
 * A command that never throws: what it throws or rejects with is said in one line and becomes
 * exit code 1, and a result that is no exit code becomes 1 as well.
 */
function guarded(command: Command): Command {
  return async (context) => {
    try {
      const code: unknown = await command(context);
      return typeof code === 'number' && Number.isInteger(code) && code >= 0 && code <= 255
        ? code
        : EXIT.failed;
    } catch (error) {
      try {
        context.io.printError(failureLine(error));
      } catch {
        // The error output is gone: there is nowhere left to say it.
      }
      return EXIT.failed;
    }
  };
}

/**
 * Run one command line. See the header.
 * @param commands Replacements for single commands; tests use this.
 * @returns The exit code.
 */
export async function main(io: CliIo, commands: Partial<Commands> = {}): Promise<number> {
  try {
    const [word, ...args] = io.argv;
    if (word !== undefined && HELP.includes(word) && args.length === 0) {
      printText(io.print, usage());
      return EXIT.ok;
    }
    if (word === undefined || !isCommand(word) || !understood(word, args)) {
      printText(io.printError, usage());
      return EXIT.usage;
    }
    return await guarded(commands[word] ?? createCommands()[word])({ io, args });
  } catch {
    // Only the output itself can fail here, and then there is nowhere to say so.
    return EXIT.failed;
  }
}

// ----------------------------------------------------------------------------- environment

const CONTROL = /\p{Cc}/u;

/** The home directory of the account, from `HOME`. */
function homeOf(env: Readonly<Record<string, string | undefined>>): string {
  const home = env.HOME;
  if (typeof home !== 'string' || !home.startsWith('/')) {
    throw new CliError('HOME 환경 변수가 없거나 절대 경로가 아닙니다.');
  }
  return home;
}

/** A variable that is passed on as it is: set, not empty and without a control character. */
function passable(value: string | undefined): string | undefined {
  return typeof value === 'string' && value !== '' && !CONTROL.test(value) ? value : undefined;
}

/**
 * The base environment of agents, from the environment of this process.
 *
 * `path` is `PATH` without entries that are empty or not absolute, each entry once, in order.
 * `home` is `HOME`. `tmpdir` is `TMPDIR` without a trailing slash, or `/tmp` when it is not set.
 * `lang` and `user` are passed on when they are set and hold no control character.
 *
 * A `TMPDIR` that could not be a directory for agents (empty, not absolute, or with a control
 * character) counts as not set.
 *
 * @throws Error with a message fit to print when `HOME` or `PATH` is missing, empty or not
 *   absolute, or when `PATH` has no usable entry.
 */
export function baseEnvOf(env: Readonly<Record<string, string | undefined>>): BaseEnv {
  const home = homeOf(env);
  const entries = typeof env.PATH === 'string' ? env.PATH.split(':') : [];
  const path = [...new Set(entries.filter((entry) => entry.startsWith('/')))].join(':');
  if (path === '') throw new CliError('PATH 환경 변수가 없거나 절대 경로인 항목이 하나도 없습니다.');
  const temporary = passable(env.TMPDIR);
  const tmpdir = temporary?.startsWith('/') === true ? temporary.replace(/\/+$/, '') || '/' : '/tmp';
  const base: BaseEnv = { path, home, tmpdir };
  const lang = passable(env.LANG);
  if (lang !== undefined) base.lang = lang;
  const user = passable(env.USER);
  if (user !== undefined) base.user = user;
  return base;
}

// ----------------------------------------------------------------------------- the machine

/** The part of `process` the daemon's host is made of. */
export type ProcessLike = {
  pid: number;
  on(event: string, listener: (value: unknown) => void): unknown;
  kill(pid: number, signal: number): unknown;
};

/** The largest id a process can have: the system counts them in 32 bits with a sign. */
const LARGEST_PID = 2 ** 31 - 1;

/**
 * Whether a process with that id exists. Only the system's "no such process" says that it does
 * not: a process of another account answers "not permitted" and exists. A number that cannot
 * be the id of a process names none.
 */
export function processExists(
  pid: number,
  kill: (pid: number, signal: number) => unknown = (target, signal) => process.kill(target, signal),
): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > LARGEST_PID) return false;
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: unknown } | null | undefined)?.code !== 'ESRCH';
  }
}

/**
 * What the daemon needs from the process it runs in, made from that process: its signals, the
 * errors nothing caught, the system's processes and boot, and timers.
 */
export function processHost(
  print: (line: string) => void,
  of: ProcessLike = process,
  boot: () => Promise<string | undefined> = () => createProcessPort().bootId(),
): DaemonHost {
  return {
    pid: of.pid,
    onSignal(signals, handler) {
      for (const signal of signals) of.on(signal, () => handler(signal));
    },
    onUncaught(handler) {
      of.on('uncaughtException', (error) => handler(error));
      of.on('unhandledRejection', (reason) => handler(reason));
    },
    isAlive: (pid) => processExists(pid, (target, signal) => of.kill(target, signal)),
    async bootId() {
      const id = await boot();
      if (id === undefined) throw new Error('the system does not tell which boot this is');
      return id;
    },
    after(ms, fn) {
      const timer = setTimeout(fn, ms);
      return () => clearTimeout(timer);
    },
    print,
  };
}

/** The most a program may print before it is ended: the report of a doctor fits many times. */
const OUTPUT_LIMIT = 64 * 1024 * 1024;

/** What a program answered, and the signal that ended it when one from elsewhere did. */
export type ProgramResult = CommandResult & { signal?: NodeJS.Signals };

/**
 * Run a program with a fixed argument list, never through a shell, in exactly the environment
 * given: nothing of this process's own environment reaches it.
 *
 * Resolves with what it answered, also when it failed: a program that could not be started
 * answers with 127, one that was ended by a signal or the time limit with 1. A signal that
 * somebody else sent it is named in the answer; the kill at the time limit is not. At its time
 * limit a program is killed, not asked to end: one that does not listen would run on, and pass
 * for one that worked when it ends well afterwards (docs/probes.md). The program gets no input:
 * its standard input is at its end from the start, so one that reads it does not wait for ever.
 */
export function runProgram(
  command: string,
  args: readonly string[],
  options: { env: Readonly<Record<string, string>>; cwd?: string; timeoutMs?: number },
): Promise<ProgramResult> {
  return new Promise((resolveRun) => {
    try {
      const child = execFile(
        command,
        [...args],
        {
          env: { ...options.env },
          encoding: 'utf8',
          maxBuffer: OUTPUT_LIMIT,
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
          ...(options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs, killSignal: 'SIGKILL' }),
        },
        (error, stdout, stderr) => {
          let code = 0;
          let signal: unknown;
          if (error !== null) {
            const status: unknown = error.code;
            if (typeof status === 'number' && status !== 0) code = status;
            else code = status === 'ENOENT' ? 127 : 1;
            // `killed` says that the kill was this function's own: over its time, or over its output.
            if (error.killed !== true) signal = error.signal;
          }
          const result: ProgramResult = { code, stdout, stderr };
          if (typeof signal === 'string') result.signal = signal as NodeJS.Signals;
          resolveRun(result);
        },
      );
      // A program that has ended, or never started, has nothing left to close.
      child.stdin?.on('error', () => {});
      child.stdin?.end();
    } catch {
      resolveRun({ code: 127, stdout: '', stderr: '' });
    }
  });
}

/** The whole environment `launchctl` runs in. */
export const LAUNCHCTL_ENV: Readonly<Record<string, string>> = Object.freeze({
  PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
  LANG: 'C',
});

/**
 * How long one call of `launchctl` may take. `bootout` answers at once, also while the daemon is
 * still stopping (docs/probes.md); how long `kickstart -k` takes to end a running daemon was not
 * measured, so a call gets longer than launchd gives the daemon to stop.
 */
const LAUNCHCTL_TIMEOUT_MS = STOP_WAIT_MS + 20_000;

/**
 * What `systemctl` and `loginctl` run in, beside the variables the systemd adapter hands them
 * (the runtime directory of the account). The two are found on this PATH, and they answer
 * without a locale: the adapter reads what they say.
 */
export const SYSTEMCTL_ENV: Readonly<Record<string, string>> = Object.freeze({
  PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
  LANG: 'C',
});

/**
 * How long one call of `systemctl` or `loginctl` may take. `systemctl stop` and `restart`
 * answer only once the daemon is gone, so a call gets longer than systemd gives the daemon to
 * stop.
 */
const SYSTEMCTL_TIMEOUT_MS = STOP_WAIT_MS + 20_000;

/** The signals a person, a terminal that closes and the system end a command with. */
const INTERRUPTS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGHUP', 'SIGTERM'];

/**
 * How often a call of a service manager's program that such a signal ended is made again, and
 * how long the command waits before each time: together long enough for a key that is held down
 * to be let go of.
 */
const CALL_REPEATS = 40;
const CALL_REPEAT_MS = 250;

/**
 * One call of a service manager's program, made again when a signal of the terminal ended it.
 *
 * A terminal sends its signals to every process of a command line, so to a `launchctl` or a
 * `systemctl` that is at work as well: the signal ends that program, while this process lives
 * on where it holds the signal. A deploy that holds must not lose the call either. So a call
 * that `SIGINT`, `SIGHUP` or `SIGTERM` ended is made again after `CALL_REPEAT_MS`, at most
 * `CALL_REPEATS` times; then its answer is passed on as it is.
 * @param call Makes the call once. Every call a service makes can be made again without harm.
 */
async function callAgain(
  call: () => Promise<ProgramResult>,
  pause: (ms: number) => Promise<void>,
): Promise<ProgramResult> {
  for (let repeats = 0; ; repeats += 1) {
    const result = await call();
    const interrupted = result.signal !== undefined && INTERRUPTS.includes(result.signal);
    if (!interrupted || repeats >= CALL_REPEATS) return result;
    await pause(CALL_REPEAT_MS);
  }
}

/**
 * One call of `launchctl`, in its own environment and with its time limit, made again when a
 * signal of the terminal ended it (`callAgain`): `print` only asks, a `bootout` of a service
 * that is going or gone and a `bootstrap` of one that is loaded change nothing, and a second
 * `kickstart -k` restarts the daemon once more.
 */
function callLaunchctl(
  run: typeof runProgram,
  pause: (ms: number) => Promise<void>,
  command: string,
  args: readonly string[],
): Promise<ProgramResult> {
  return callAgain(() => run(command, args, { env: LAUNCHCTL_ENV, timeoutMs: LAUNCHCTL_TIMEOUT_MS }), pause);
}

/**
 * One call of `systemctl` or `loginctl`, in an environment of its own, `SYSTEMCTL_ENV` and what
 * the adapter hands over, and with its time limit, made again when a signal of the terminal
 * ended it (`callAgain`): `show` and `loginctl show-user` only ask; a second `daemon-reload`,
 * `enable`, `disable`, `reset-failed` or `enable-linger` leaves things as the first left them;
 * a `start` of a service that is started and a `stop` of one that is going or gone change
 * nothing; and a second `restart` restarts the daemon once more.
 */
function callSystemctl(
  run: typeof runProgram,
  pause: (ms: number) => Promise<void>,
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
): Promise<ProgramResult> {
  return callAgain(
    () => run(command, args, { env: { ...SYSTEMCTL_ENV, ...env }, timeoutMs: SYSTEMCTL_TIMEOUT_MS }),
    pause,
  );
}

/**
 * The runtime directory of the account among what the environment names (see `service` in the
 * header): `dir` when a directory stands there that belongs to the account `uid`, and nothing
 * otherwise, also where the system does not say what stands there. A link counts as what it
 * leads to.
 */
function ownRuntimeDir(dir: string | undefined, uid: number): string | undefined {
  if (typeof dir !== 'string' || !dir.startsWith('/')) return undefined;
  try {
    const entry = statSync(dir);
    return entry.isDirectory() && entry.uid === uid ? dir : undefined;
  } catch {
    return undefined;
  }
}

/** How long a binary gets to print its version before it is killed. */
const VERSION_TIMEOUT_MS = 30_000;

/** `PAIRING_CODE_DIGITS` decimal digits from the system's cryptographic source. */
export function pairingCode(digits: number): string {
  let code = '';
  for (let index = 0; index < digits; index += 1) code += String(randomInt(10));
  return code;
}

/**
 * Runs a binary with `--version` in exactly the environment given, never through a shell;
 * resolves with what it printed and rejects when it could not be started, failed, or was killed
 * at its time limit.
 */
export function printedVersion(
  binary: string,
  env: Readonly<Record<string, string>>,
  timeoutMs: number = VERSION_TIMEOUT_MS,
): Promise<string> {
  return new Promise((resolveVersion, reject) => {
    execFile(
      binary,
      ['--version'],
      { env: { ...env }, encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL' },
      (error, stdout) => {
        if (error === null) resolveVersion(stdout);
        else reject(error);
      },
    );
  });
}

const VERSION_NUMBER = /\d+\.\d+\.\d+[0-9A-Za-z.+-]*/;

/**
 * The pinned binary of an agent, for `doctor`: the version the installed packages pin, and the
 * version number the binary prints when it is run in `env` (`2.1.336` of `2.1.336 (Claude
 * Code)`, `0.174.0` of `codex-cli 0.174.0`).
 *
 * The pinned version of Claude Code is the one the installed Agent SDK names as the one it
 * bundles (`pinnedClaudeCodeVersion`); the Codex binary has the version of its package.
 * `reported` rejects when the binary is not installed for this platform or does not run.
 *
 * @param claudeCode Names the pinned version of Claude Code; tests replace it.
 * @throws when the Agent SDK does not name the version of Claude Code it bundles.
 */
export function pinnedAgent(
  agent: AgentKind,
  env: Readonly<Record<string, string>>,
  run: (binary: string, env: Readonly<Record<string, string>>) => Promise<string> = printedVersion,
  claudeCode: () => string = pinnedClaudeCodeVersion,
): { pinned: string; reported(): Promise<string> } {
  const claude = agent === 'claude';
  const pinned = claude ? claudeCode() : installedVersion('@openai/codex');
  return {
    pinned,
    async reported() {
      const printed = await run(claude ? claudeBinaryPath() : codexBinaryPath(), env);
      const line = (printed.split('\n')[0] ?? '').replace(/\p{Cc}/gu, '').trim();
      return VERSION_NUMBER.exec(line)?.[0] ?? line.slice(0, 80);
    },
  };
}

/**
 * Whether a binary is there: its path leads to a program, a file this account may run. The one
 * judgement of that for `service install`, `doctor`, `deploy`, `service start` and `service
 * restart` (see `service` in the header).
 */
function isProgram(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The path of the Node binary a service definition names (see `service` in the header).
 *
 * `node` as `path` finds it is the first entry that holds a file of that name which this account
 * may run. When that leads to `node` itself (the two have the same real path), it is the path
 * to write. In every other case (no `node` on `path`, one that is another binary, a path that
 * cannot be resolved) it is `node` as it was given.
 *
 * @param path The PATH that goes into the definition.
 * @param node The binary that runs this program.
 */
export function serviceNode(path: string, node: string): string {
  const found = path
    .split(':')
    .filter((entry) => entry.startsWith('/'))
    .map((entry) => join(entry, 'node'))
    .find(isProgram);
  if (found === undefined) return node;
  try {
    return realpathSync(found) === realpathSync(node) ? found : node;
  } catch {
    return node;
  }
}

/** The part of `process` that takes a signal in place of its default action. */
export type SignalSource = {
  on(signal: NodeJS.Signals, listener: () => void): unknown;
  off(signal: NodeJS.Signals, listener: () => void): unknown;
};

const NOT_INTERRUPTED = '서비스를 멈추고 다시 시작하는 사이에는 배포를 중단할 수 없습니다.';

/**
 * What a deploy holds the signals with (`DeployDeps.hold`).
 *
 * While a hold is out, `SIGINT`, `SIGHUP` and `SIGTERM` do not end the process. The first of
 * them says in one line that the deploy cannot be interrupted between stopping and starting the
 * service; the later ones say nothing. Once every hold was given back the signals act as before:
 * nothing of this is left on the process. A hold is given back once, however often that is
 * asked. `letGo` gives back whatever is still out.
 */
function signalHold(of: SignalSource, say: (line: string) => void): { hold(): () => void; letGo(): void } {
  const out = new Set<object>();
  let said = false;
  const onSignal = (): void => {
    if (said) return;
    said = true;
    try {
      say(NOT_INTERRUPTED);
    } catch {
      // The terminal is gone. The deploy goes on all the same.
    }
  };
  const unwatch = (): void => {
    for (const signal of INTERRUPTS) of.off(signal, onSignal);
  };
  return {
    hold() {
      if (out.size === 0) {
        said = false;
        for (const signal of INTERRUPTS) of.on(signal, onSignal);
      }
      const held = {};
      out.add(held);
      return () => {
        if (out.delete(held) && out.size === 0) unwatch();
      };
    },
    letGo() {
      if (out.size === 0) return;
      out.clear();
      unwatch();
    },
  };
}

/**
 * The app manifest of the directory the program lives in: the scopes the Slack app needs. It is
 * never waited for: what stands in its place and is no regular file cannot be read.
 * @throws a `CliError` that says so when the manifest cannot be read or is no JSON.
 */
function readManifest(root: string): unknown {
  try {
    return JSON.parse(readRegularFile(join(root, 'manifest', 'slack-app.json')));
  } catch {
    throw new CliError('manifest/slack-app.json을 읽을 수 없습니다. 설치가 온전한지 확인해 주세요.');
  }
}

/**
 * The app manifest for a command that is not going to need it: nothing is read now. It holds
 * the one part of the manifest a command reads, the scopes of the Slack app
 * (`oauth_config`), and reads the file each time that part is asked for. So a machine that
 * turns out to need the scopes after all, because its configuration was replaced meanwhile, is
 * judged by the scopes the manifest names and not by none. A manifest that cannot be read then
 * names no scope, as `requiredBotScopes` says of every part it cannot read.
 */
function manifestWhenAsked(root: string): unknown {
  return Object.defineProperty({}, 'oauth_config', {
    enumerable: true,
    get(): unknown {
      const manifest = readManifest(root);
      const holds =
        typeof manifest === 'object' && manifest !== null && Object.hasOwn(manifest, 'oauth_config');
      return holds ? (manifest as { oauth_config: unknown }).oauth_config : undefined;
    },
  });
}

/**
 * Whether the configuration of the machine names Discord. A home directory in which the bridge
 * cannot name its configuration names no chat service.
 */
function namesDiscord(home: string): boolean {
  try {
    return chatServiceOfFile(join(bridgePaths(home).configDir, 'config.json')) === 'discord';
  } catch {
    return false;
  }
}

/**
 * What stands where the `config.json` of the account goes, by the one judgement of that
 * (`configFound` of `config.ts`), which the conversations and the removal of `init.ts` ask as
 * well. Undefined for a home directory in which the bridge cannot name its configuration:
 * nothing can be told of a machine there.
 */
function configOfMachine(home: string): ConfigFound | undefined {
  try {
    return configFound(join(bridgePaths(home).configDir, 'config.json'), { home });
  } catch {
    return undefined;
  }
}

/**
 * A chat service as a line of `init` names it: its name alone and with the particles that
 * follow it, and the command of its conversation. The words `init.ts` has for it.
 */
const NAMED: Readonly<
  Record<ChatServiceName, { name: string; object: string; as: string; command: string }>
> = {
  slack: { name: 'Slack', object: 'Slack을', as: 'Slack으로', command: 'init' },
  discord: { name: 'Discord', object: 'Discord를', as: 'Discord로', command: 'init --discord' },
};

/** The other chat service of the two. */
function otherThan(service: ChatServiceName): ChatServiceName {
  return service === 'slack' ? 'discord' : 'slack';
}

/** A command as the thing a sentence says to run: with the particle its last word takes. */
function toRun(command: string): string {
  return `${command}${command.endsWith('init') ? '을' : '를'}`;
}

/**
 * What every form of `init` says of a `config.json` that is there and cannot be read as a
 * configuration: that it cannot be read, or that the account cannot open it, and how a machine
 * is set up from the beginning all the same. They are the lines `init.ts` has for such a file
 * (`SAY.unreadable`, `SAY.cannotOpen` and `SAY.fromTheBeginning` there), word for word. The
 * command line says them before that module is loaded, so the sentences stand in both, and
 * `test/unit/cli-table.test.ts` holds the two to one text.
 *
 * @param why Why the file cannot be read. A configuration directory that cannot be looked
 *   into is none of this: the conversation and the removal say that themselves.
 * @param setsUp The chat service of the conversation, whose command the second line names;
 *   undefined for a removal, which sets nothing up and names both.
 */
function whyNotRead(
  why: Exclude<ConfigUnreadable, { is: 'unseen' }>,
  setsUp: ChatServiceName | undefined,
): string[] {
  const first =
    why.is === 'unopened'
      ? `config.json 파일을 열 수 없어 아무것도 바꾸지 않았습니다${why.code === undefined ? '' : ` (${why.code})`}. ` +
        '파일의 소유자와 권한을 고친 뒤 다시 실행해 주세요.'
      : 'config.json을 설정으로 읽을 수 없어 아무것도 바꾸지 않았습니다. ' +
        'doctor 명령으로 원인을 확인해 고친 뒤 다시 실행해 주세요.';
  const commands =
    setsUp === undefined ? `${NAMED.slack.command} 또는 ${NAMED.discord.command}` : NAMED[setsUp].command;
  return [
    first,
    `설정을 버리고 처음부터 다시 하려면, 데몬을 멈추고 config.json을 config.json.broken으로 옮긴 뒤 ${toRun(commands)} 실행해 주세요.`,
  ];
}

/**
 * What `init` with `--force` says on a machine whose `config.json` holds the other chat
 * service alone: that the machine is set up for that one and that nothing was changed, with
 * the command that adds, and how an owner gets this chat service in the place of the other.
 * The lines `init.ts` has for it (`SAY.otherStays` and `SAY.inPlaceOfOther` there), word for
 * word, held to one text like the lines above.
 */
function otherStays(service: ChatServiceName): string[] {
  const own = NAMED[service];
  const other = NAMED[otherThan(service)];
  return [
    `이 머신은 ${other.as} 설정되어 있어 아무것도 바꾸지 않았습니다. ` +
      `${own.object} 더하려면 --force 없이 ${toRun(own.command)} 실행해 주세요.`,
    `${other.name} 대신 ${own.object} 쓰려면 ${own.object} 더한 뒤 ${other.command} --remove로 ${other.object} 빼 주세요.`,
  ];
}

/**
 * The version of the release the service runs, where that release could not read a
 * `config.json` that holds the sections of both chat services (`readsBothChatServices`): the
 * release the link `<installDir>/current` leads to. Undefined where it reads such a file, and
 * where there is no such release: no link, a link that leads to no directory, and what is no
 * link, which no deploy made.
 */
function releaseOfOne(home: string): string | undefined {
  try {
    const current = join(bridgePaths(home).installDir, 'current');
    if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink() !== true) return undefined;
    const dir = realpathSync(current);
    if (!statSync(dir).isDirectory()) return undefined;
    return readsBothChatServices(dir) ? undefined : bridgeVersion(dir);
  } catch {
    return undefined;
  }
}

/**
 * The app manifest `doctor` hands on (see the rules for every command in the header): read
 * now, unless the configuration of the machine names Discord, where nothing needs it.
 * @throws a `CliError` that says so when the manifest is needed and cannot be read.
 */
function manifestFor(root: string, home: string): unknown {
  return namesDiscord(home) ? manifestWhenAsked(root) : readManifest(root);
}

/** The modules that do the work of the commands. Each is loaded when a command needs it. */
export type Modules = {
  doctor(): Promise<Pick<typeof import('./doctor.ts'), 'runDoctor' | 'formatReport'>>;
  slackCheck(): Promise<Pick<typeof import('./adapters/slack-check.ts'), 'askBotToken' | 'askAppToken'>>;
  liveCheck(): Promise<Pick<typeof import('./live-check.ts'), 'liveTurn' | 'LiveCheckError'>>;
  init(): Promise<
    Pick<
      typeof import('./init.ts'),
      'runInit' | 'pairWithOwner' | 'importClaudeSettings' | 'PAIRING_CODE_DIGITS'
    >
  >;
  terminal(): Promise<Pick<typeof import('./adapters/terminal.ts'), 'createTerminalPrompter'>>;
  project(): Promise<
    Pick<
      typeof import('./project.ts'),
      'addProject' | 'listProjects' | 'removeProject' | 'renameProject' | 'moveProject' | 'setDefaultProject'
    >
  >;
  deploy(): Promise<Pick<typeof import('./deploy.ts'), 'deploy'>>;
};

/** What the real commands take from the machine. Tests replace parts of it. */
export type Wiring = {
  /** Absolute path of the Node binary that runs this program. */
  node: string;
  /** The numeric id of the account that runs this program. */
  uid: number;
  /** The service of the bridge in the account with that home directory. Only asked for on macOS. */
  launchd(home: string): LaunchdService;
  /**
   * The service of the bridge in the user manager of the account with that home directory.
   * `runtimeDir` is `XDG_RUNTIME_DIR` of the environment of the command: the user manager is
   * reached through it only where a directory of the account stands there (`ownRuntimeDir`).
   * Only asked for on Linux.
   */
  systemd(home: string, runtimeDir: string | undefined): SystemdService;
  /** Whether the sandbox works on a platform with a PATH: `probeSandbox`. */
  sandbox: typeof probeSandbox;
  /** The pinned binary of an agent, asked in the environment it is given: `pinnedAgent`. */
  agentVersion(
    agent: AgentKind,
    env: Readonly<Record<string, string>>,
  ): { pinned: string; reported(): Promise<string> };
  runDaemon: typeof runDaemon;
  /** The daemon of the account with that home directory that runs now, if one does: `runningDaemon`. */
  daemon(home: string): Promise<number | undefined>;
  /** Where a deploy holds the signals that would end this process. */
  signals: SignalSource;
  /** The streams `init` talks to the person on. */
  terminal(): { input: TerminalInput; output: NodeJS.WritableStream };
  /** The directory the command was started in, as an absolute path. Throws when the system cannot tell. */
  cwd(): string;
  /** Asks a server on the network. Only a deploy that finds no `gh` uses it, to ask GitHub. */
  fetch: typeof fetch;
  /**
   * What asks Discord for `doctor`: the module `adapters/discord-check.ts`, loaded when it is
   * called and not before. A wiring may name none: the checks are then handed nothing to ask
   * Discord with, as in a run that must not use the network.
   */
  discordCheck?(): Promise<
    Pick<
      typeof import('./adapters/discord-check.ts'),
      'askBot' | 'askApplication' | 'askChannel' | 'askSessionStarts'
    >
  >;
  /**
   * What `init --discord` runs and talks to Discord with: the conversation for Discord of
   * `init.ts`, the questions of `adapters/discord-check.ts` and the pairing of
   * `adapters/discord-pairing.ts`, each loaded when this is called and not before. A wiring may
   * name none: `init --discord` then says that it cannot set Discord up, and exits with 1.
   */
  discordInit?(): Promise<{
    init: Pick<typeof import('./init.ts'), 'runDiscordInit' | 'importClaudeSettings'>;
    check: Pick<typeof import('./adapters/discord-check.ts'), 'askBot' | 'askApplication' | 'askGuilds'>;
    pairing: Pick<
      typeof import('./adapters/discord-pairing.ts'),
      'pairInChannel' | 'proveChannel' | 'PAIRING_CODE_DIGITS'
    >;
  }>;
  /**
   * What `init --remove` takes a chat service away with: `removeChatService` of `init.ts`,
   * loaded when this is called and not before. A wiring may name none: `init --remove` then
   * says that it cannot take a chat service away, and exits with 1.
   */
  initRemoval?(): Promise<Pick<typeof import('./init.ts'), 'removeChatService'>>;
  modules: Modules;
};

/** Waits that long. */
function wait(ms: number): Promise<void> {
  return new Promise((resolveWait) => {
    setTimeout(resolveWait, ms);
  });
}

/**
 * The wiring of this process. Building it does nothing: every part acts only when it is called.
 * @param run Starts the programs of the service manager; `runProgram` unless a test replaces it.
 * @param pause Waits before a call of a service manager's program is made again; a timer unless
 *   a test replaces it.
 */
export function processWiring(
  run: typeof runProgram = runProgram,
  pause: (ms: number) => Promise<void> = wait,
): Wiring {
  const uid = process.getuid?.() ?? userInfo().uid;
  return {
    node: process.execPath,
    uid,
    launchd: (home) =>
      createLaunchdService({
        // launchctl gets a fixed environment of its own and nothing of this process's.
        run: (command, args) => callLaunchctl(run, pause, command, args),
        uid,
        home,
      }),
    systemd: (home, runtimeDir) =>
      createSystemdService({
        // systemctl and loginctl get a fixed environment of their own, the runtime directory of
        // the account, and nothing else of this process's.
        run: (command, args, env) => callSystemctl(run, pause, command, args, env),
        uid,
        home,
        runtimeDir: ownRuntimeDir(runtimeDir, uid),
      }),
    sandbox: probeSandbox,
    agentVersion: pinnedAgent,
    runDaemon,
    daemon(home) {
      // A command is no daemon: it only asks about the lock, and prints nothing through the host.
      const host = processHost(() => {});
      return runningDaemon(home, host);
    },
    signals: process,
    terminal: () => ({ input: process.stdin, output: process.stdout }),
    cwd: () => process.cwd(),
    fetch,
    discordCheck: () => import('./adapters/discord-check.ts'),
    discordInit: async () => {
      const [init, check, pairing] = await Promise.all([
        import('./init.ts'),
        import('./adapters/discord-check.ts'),
        import('./adapters/discord-pairing.ts'),
      ]);
      return { init, check, pairing };
    },
    initRemoval: () => import('./init.ts'),
    modules: {
      doctor: () => import('./doctor.ts'),
      slackCheck: () => import('./adapters/slack-check.ts'),
      liveCheck: () => import('./live-check.ts'),
      init: () => import('./init.ts'),
      terminal: () => import('./adapters/terminal.ts'),
      project: () => import('./project.ts'),
      deploy: () => import('./deploy.ts'),
    },
  };
}

// ----------------------------------------------------------------------------- commands

async function runCommand({ io }: CommandContext, wiring: Wiring): Promise<number> {
  const base = baseEnvOf(io.env);
  const app: AppOptions = {
    home: base.home,
    base,
    version: bridgeVersion(io.root),
    totalMemoryBytes: totalmem(),
  };
  if (io.isTerminal) app.mirror = (line) => io.print(line);
  return wiring.runDaemon({ app, host: processHost((line) => io.printError(line)) });
}

/** A secret shorter than this is not searched for: it would turn up inside ordinary words. */
const SHORTEST_SECRET = 6;

/** What stands in a line of the live turn's log where a secret was struck out of it. */
const REDACTED = '[redacted]';

/** How much of the message of an entry is passed on, and how many of its fields. */
const LOG_MESSAGE_KEPT = 200;
const LOG_FIELDS_KEPT = 8;

/** The longest list of numbers a field is shown with. */
const LOG_LIST_KEPT = 16;

/** Characters that would break a line in two or act on a terminal. */
const UNPRINTABLE = /[\p{Cc}\p{Cf}\u2028\u2029]+/gu;

/** The key of a field: a plain word. */
const FIELD_KEY = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;

/** A text that names something: one short line of letters, digits, spaces and the signs `_.:-`. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9 _.:-]{0,79}$/;

/**
 * A field of a log entry as a line shows it, when it names something: a number, a yes or no, a
 * short list of whole numbers, or a text that reads like a name (`NAME`). Undefined for
 * everything else: a text with any other sign in it or of more than a line (a path, a quotation,
 * what an agent printed), and a value inside a value.
 */
function named(value: unknown): string | undefined {
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : undefined;
  if (typeof value === 'string') return NAME.test(value) ? value : undefined;
  const list: readonly unknown[] = Array.isArray(value) ? value : [];
  if (list.length === 0 || list.length > LOG_LIST_KEPT) return undefined;
  return list.every((item) => Number.isSafeInteger(item)) ? list.join(' ') : undefined;
}

/**
 * The log of the real turn of `doctor --live`, written to `say` (see `doctor` in the header).
 *
 * An entry becomes one line, English like the log of the bridge: its level, its message, and in
 * brackets those of its fields that name something (`named`), as `key: value`.
 *
 * Guarantees:
 * - A line holds no value of `secrets` that is `SHORTEST_SECRET` characters or longer: such a
 *   value is struck out wherever it stands, in the message and in a field.
 * - A field that does not name something is left out with its key. The driver also logs the
 *   messages of errors and what an agent printed, for a log file only the owner reads: of
 *   those, nothing that holds a path, a quotation or more than one short line reaches `say`.
 * - A line is one line without characters that act on a terminal, and its message is cut to
 *   `LOG_MESSAGE_KEPT` characters.
 * - No method throws, whatever is logged and whatever `say` does.
 */
export function liveLogger(say: (line: string) => void, secrets: readonly string[]): Logger {
  const struck = [...new Set(secrets)]
    .filter((secret) => typeof secret === 'string' && secret.length >= SHORTEST_SECRET)
    // The longest first, so that a secret that begins with another one is struck whole.
    .sort((left, right) => right.length - left.length);
  const strike = (text: string): string =>
    struck.reduce((out, secret) => out.replaceAll(secret, REDACTED), text);

  const write = (level: string, message: unknown, fields: unknown): void => {
    try {
      const shown: string[] = [];
      try {
        const entries = typeof fields === 'object' && fields !== null ? Object.entries(fields) : [];
        for (const [key, value] of entries) {
          if (shown.length >= LOG_FIELDS_KEPT) break;
          const text = FIELD_KEY.test(key) ? named(value) : undefined;
          if (text !== undefined) shown.push(`${key}: ${text}`);
        }
      } catch {
        // Fields that cannot be read are left out. The message still says what happened.
      }
      // Struck before it is put on one line and cut: a cut through a secret would leave half of it.
      const text = strike(typeof message === 'string' ? message : '')
        .replace(UNPRINTABLE, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, LOG_MESSAGE_KEPT)
        .toWellFormed();
      const parts = [`${level}:`];
      if (text !== '') parts.push(text);
      if (shown.length > 0) parts.push(`(${shown.join(', ')})`);
      say(strike(parts.join(' ')));
    } catch {
      // A line that cannot be said changes nothing about the turn.
    }
  };

  return {
    info: (message, fields) => write('info', message, fields),
    warn: (message, fields) => write('warn', message, fields),
    error: (message, fields) => write('error', message, fields),
  };
}

/**
 * The real turn of `doctor --live`, with the machine's own `agent.env`. Whatever goes wrong, it
 * rejects with a `LiveCheckError`, whose message is fit for the owner. What the turn logs is
 * said through `say`, without the secrets of `agent.env` (`liveLogger`).
 */
function liveTurnOf(
  wiring: Wiring,
  base: BaseEnv,
  say: (line: string) => void,
): NonNullable<DoctorDeps['live']> {
  return async (agent: AgentKind, config: Config) => {
    const { liveTurn, LiveCheckError } = await wiring.modules.liveCheck();
    let agentSecrets: Record<string, string>;
    try {
      agentSecrets = loadSecrets(join(bridgePaths(base.home).configDir, 'agent.env'));
    } catch {
      throw new LiveCheckError('agent.env를 읽을 수 없어 실제 턴을 실행하지 못했습니다.');
    }
    try {
      const logger = liveLogger(say, secretValues(agentSecrets));
      return await liveTurn(agent, config, { home: base.home, base, agentSecrets, logger });
    } catch (error) {
      if (error instanceof LiveCheckError) throw error;
      throw new LiveCheckError(`실제 턴을 실행하지 못했습니다 (${errorName(error)}).`);
    }
  };
}

async function doctorCommand({ io, args }: CommandContext, wiring: Wiring): Promise<number> {
  const base = baseEnvOf(io.env);
  const deps: DoctorDeps = {
    home: base.home,
    base,
    platform: io.platform,
    nodeVersion: process.versions.node,
    manifest: manifestFor(io.root, base.home),
    sandbox: (path) => wiring.sandbox({ path, platform: io.platform }),
    agentVersion: (agent, env) => wiring.agentVersion(agent, env),
    isAlive: (pid) => processExists(pid),
    isProgram,
  };
  if (io.platform === 'darwin') {
    const service = wiring.launchd(base.home);
    deps.service = { status: () => service.status(DEFAULT_SERVICE_LABEL) };
  }
  if (io.platform === 'linux') {
    const service = wiring.systemd(base.home, io.env.XDG_RUNTIME_DIR);
    deps.service = {
      status: () => service.status(DEFAULT_SERVICE_LABEL),
      linger: { on: () => service.lingering(), command: lingerCommand(wiring.uid) },
    };
  }
  if (!args.includes('--offline')) {
    deps.slack = {
      askBotToken: async (token) => (await wiring.modules.slackCheck()).askBotToken(token),
      askAppToken: async (token) => (await wiring.modules.slackCheck()).askAppToken(token),
    };
    const discordCheck = wiring.discordCheck?.bind(wiring);
    if (discordCheck !== undefined) {
      deps.discord = {
        askBot: async (token) => (await discordCheck()).askBot(token),
        askApplication: async (token) => (await discordCheck()).askApplication(token),
        askChannel: async (token, channelId) => (await discordCheck()).askChannel(token, channelId),
        askSessionStarts: async (token) => (await discordCheck()).askSessionStarts(token),
      };
    }
  }
  if (args.includes('--live')) deps.live = liveTurnOf(wiring, base, (line) => io.printError(line));
  if (args.includes('--fit')) deps.fit = true;

  const { runDoctor, formatReport } = await wiring.modules.doctor();
  const report = await runDoctor(deps);
  printText(io.print, formatReport(report));
  const failed = report.ok !== true || report.checks.some((check) => check.status === 'fail');
  return failed ? EXIT.failed : EXIT.ok;
}

/**
 * What a run of `init` comes to, as far as `config.json` alone decides it (the table of
 * `init.ts`, and `init` in the header): the lines of a refusal the command line says itself;
 * a run that changes nothing, which its conversation or the removal says in its own words; or
 * a run that goes on, to a conversation that sets a machine up, adds a chat service or starts
 * one over, or to a removal that takes one away.
 */
type InitPlan =
  | { is: 'refused'; lines: string[] }
  | { is: 'unchanged' }
  /** `adds` says whether the run writes a section the machine did not have, beside the one it has. */
  | { is: 'goes_on'; adds: boolean };

/**
 * What a form of `init` for a chat service does where `config.json` is `found`, by the rule
 * the conversations and the removal decide by themselves at their first step.
 *
 * @param found What stands where `config.json` goes; undefined where nothing can be told of
 *   the machine, which changes nothing either.
 */
function initPlan(
  found: ConfigFound | undefined,
  service: ChatServiceName,
  force: boolean,
  remove: boolean,
): InitPlan {
  if (found === undefined) return { is: 'unchanged' };
  if (found.is === 'unreadable') {
    // Whether a file is there cannot be told: the conversation and the removal say that.
    if (found.why.is === 'unseen') return { is: 'unchanged' };
    return { is: 'refused', lines: whyNotRead(found.why, remove ? undefined : service) };
  }
  const holds = found.is === 'configuration' ? found.services : [];
  const own = holds.includes(service);
  const other = holds.includes(otherThan(service));
  // A removal takes one of two away, and refuses everywhere else in a line of its own.
  if (remove) return own && other ? { is: 'goes_on', adds: false } : { is: 'unchanged' };
  if (force) {
    // Never the other chat service: where the machine has that one alone, nothing is changed.
    return other && !own ? { is: 'refused', lines: otherStays(service) } : { is: 'goes_on', adds: false };
  }
  // A machine that is set up for this chat service says so; every other one is set up or added to.
  return own ? { is: 'unchanged' } : { is: 'goes_on', adds: other };
}

/**
 * Whether the service runs the daemon of the lock (see `service` in the header): it is loaded
 * and names the process of the lock as its own, or it runs a daemon whose process it does not
 * name. The one judgement of that, for `service install`, `start` and `restart` and for the
 * refusal of `init` beside a daemon.
 */
function servesDaemon(status: ServiceStatus, pid: number): boolean {
  return status.loaded && (status.pid === pid || (status.running && status.pid === undefined));
}

/**
 * Whether the daemon that holds the lock runs outside the service: a bridge that was started
 * by hand, which `service stop` does not stop. On a platform without a service manager the
 * command line knows, and on a Linux without systemd, nothing but a hand can have started it.
 * Where the service manager does not say how the service stands, that cannot be told, and the
 * daemon is taken for the service's.
 */
async function runsOutsideService(io: CliIo, wiring: Wiring, home: string, pid: number): Promise<boolean> {
  if (managerOf(io.platform) === undefined) return true;
  const service = serviceOf(io, wiring, home);
  try {
    return !servesDaemon(await service.status(DEFAULT_SERVICE_LABEL), pid);
  } catch (error) {
    return managerMissing(error);
  }
}

/**
 * The look for a running daemon that a run of `init` takes before it goes on (see `init` in
 * the header), asked before the terminal is touched: the pairing must not share a connection
 * of the chat service with a daemon. Beside a daemon the run does not begin, and two lines say
 * so and what stops that daemon: `service stop` where the service runs it, and the place it
 * was started where it runs outside the service.
 *
 * @param notBegun What the command did not do, without a full stop.
 * @returns The exit code of a run that does not begin; undefined where no daemon runs.
 */
async function refusedBesideDaemon(
  io: CliIo,
  wiring: Wiring,
  home: string,
  notBegun: string,
): Promise<number | undefined> {
  const lock = join(bridgePaths(home).stateDir, LOCK_FILE);
  let daemon: number | undefined;
  try {
    daemon = await wiring.daemon(home);
  } catch (error) {
    io.printError(`데몬이 실행 중인지 확인하지 못해 ${notBegun} (${nameAndCode(error)}).`);
    io.printError(`${lock} 경로에 있는 것을 확인해 주세요.`);
    return EXIT.failed;
  }
  if (daemon === undefined) return undefined;
  if (await runsOutsideService(io, wiring, home, daemon)) {
    return refuseBesideBridge(io, daemon, `${notBegun}.`);
  }
  io.printError(`데몬이 실행 중이어서 ${notBegun} (pid ${daemon}).`);
  io.printError('service stop으로 데몬을 멈춘 뒤 다시 실행해 주세요.');
  return EXIT.failed;
}

async function initCommand({ io, args }: CommandContext, wiring: Wiring): Promise<number> {
  const home = homeOf(io.env);
  const service: ChatServiceName = args.includes('--discord') ? 'discord' : 'slack';
  const force = args.includes('--force');
  const remove = args.includes('--remove');
  // First what `config.json` alone decides. A run that changes nothing looks at nothing else:
  // nobody is told to stop a daemon for it, which might not start again with that file.
  const plan = initPlan(configOfMachine(home), service, force, remove);
  if (plan.is === 'refused') {
    for (const line of plan.lines) io.printError(line);
    return EXIT.failed;
  }
  if (plan.is === 'goes_on') {
    // The command as a line names it, in whichever order its options were given.
    const words = ['init', ...(service === 'discord' ? ['--discord'] : [])];
    const named = [...words, ...(force ? ['--force'] : []), ...(remove ? ['--remove'] : [])].join(' ');
    const notBegun = `${toRun(named)} 시작하지 않았습니다`;
    if (plan.adds) {
      // Looked at first: a daemon that is stopped for this run would not start from that release again.
      const version = releaseOfOne(home);
      if (version !== undefined) {
        io.printError(
          `지금 릴리스(${version})는 Slack과 Discord 항목이 함께 있는 config.json을 읽지 못해 ${notBegun}.`,
        );
        io.printError('deploy로 이 버전을 먼저 배포한 뒤 다시 실행해 주세요.');
        return EXIT.failed;
      }
    }
    const refused = await refusedBesideDaemon(io, wiring, home, notBegun);
    if (refused !== undefined) return refused;
  }
  if (remove) return removeService(io, home, service, wiring);
  if (service === 'discord') return initForDiscord(home, force, wiring);
  // A conversation that goes on sets Slack up, adds it or starts it over, and needs the scopes
  // of the app for that. One that changes nothing asks for none.
  const manifest = plan.is === 'goes_on' ? readManifest(io.root) : manifestWhenAsked(io.root);
  const [init, terminal, slack] = await Promise.all([
    wiring.modules.init(),
    wiring.modules.terminal(),
    wiring.modules.slackCheck(),
  ]);
  const { input, output } = wiring.terminal();
  const prompter = terminal.createTerminalPrompter(input, output);
  try {
    const result = await init.runInit({
      home,
      prompter,
      hostname: hostname(),
      manifest,
      force,
      slack: {
        askBotToken: (token) => slack.askBotToken(token),
        askAppToken: (token) => slack.askAppToken(token),
      },
      pairingCode: () => pairingCode(init.PAIRING_CODE_DIGITS),
      pair: (tokens, expected, signal, listening) =>
        init.pairWithOwner({
          botToken: tokens.botToken,
          appToken: tokens.appToken,
          code: expected.code,
          teamId: expected.teamId,
          signal,
          listening,
        }),
      importClaude: () => init.importClaudeSettings(home),
      after(ms, fn) {
        const timer = setTimeout(fn, ms);
        return () => clearTimeout(timer);
      },
    });
    // A machine that is set up already is what was asked for; `init` has said that it changed nothing.
    return result.outcome === 'configured' || result.outcome === 'already_configured' ? EXIT.ok : EXIT.failed;
  } finally {
    try {
      prompter.close();
    } catch {
      // The conversation is over and its outcome stands, also when the terminal cannot be let go of.
    }
  }
}

/**
 * `init --remove` (see the header): takes one chat service away with the removal the wiring
 * names, and prints what the removal says. Where the removal goes on, the command has looked
 * for a running daemon by then.
 */
async function removeService(
  io: CliIo,
  home: string,
  service: ChatServiceName,
  wiring: Wiring,
): Promise<number> {
  const load = wiring.initRemoval?.bind(wiring);
  if (load === undefined) throw new CliError('이 프로그램으로는 채팅 서비스를 뺄 수 없습니다.');
  const { removeChatService } = await load();
  const result = removeChatService(home, service);
  const removed = result.outcome === 'removed';
  for (const line of result.lines) {
    if (removed) io.print(line);
    else io.printError(line);
  }
  return removed ? EXIT.ok : EXIT.failed;
}

/**
 * `init --discord` (see the header): the conversation for Discord on the terminal of the
 * process, with the questions, the pairing and the proof the wiring names.
 * @param force Whether the run starts a chat service over. Where the conversation goes on,
 *   the command has looked for a running daemon by then.
 */
async function initForDiscord(home: string, force: boolean, wiring: Wiring): Promise<number> {
  const load = wiring.discordInit?.bind(wiring);
  if (load === undefined) throw new CliError('이 프로그램으로는 Discord를 설정할 수 없습니다.');
  const [{ init, check, pairing }, terminal] = await Promise.all([load(), wiring.modules.terminal()]);
  const { input, output } = wiring.terminal();
  const prompter = terminal.createTerminalPrompter(input, output);
  try {
    const result = await init.runDiscordInit({
      home,
      prompter,
      hostname: hostname(),
      force,
      discord: {
        askBot: (token) => check.askBot(token),
        askApplication: (token) => check.askApplication(token),
        askGuilds: (token) => check.askGuilds(token),
      },
      pairingCode: () => pairingCode(pairing.PAIRING_CODE_DIGITS),
      pair: (token, expected, signal, listening, note) =>
        pairing.pairInChannel({
          token,
          code: expected.code,
          guildId: expected.guildId,
          signal,
          listening,
          onNote: note,
          ranForMs: () => performance.now(),
        }),
      prove: (token, place, said) =>
        pairing.proveChannel({
          token,
          channelId: place.channelId,
          messageId: place.messageId,
          threadName: said.threadName,
          text: said.text,
        }),
      importClaude: () => init.importClaudeSettings(home),
      after(ms, fn) {
        const timer = setTimeout(fn, ms);
        return () => clearTimeout(timer);
      },
    });
    // A machine that is set up already is what was asked for; `init` has said that it changed nothing.
    return result.outcome === 'configured' || result.outcome === 'already_configured' ? EXIT.ok : EXIT.failed;
  } finally {
    try {
      prompter.close();
    } catch {
      // The conversation is over and its outcome stands, also when the terminal cannot be let go of.
    }
  }
}

/**
 * `project` (see the header): one form of `project.ts`, which says what it did or why it did
 * not. The command line has checked the number of arguments before the command is called.
 */
async function projectCommand({ io, args }: CommandContext, wiring: Wiring): Promise<number> {
  const home = homeOf(io.env);
  const [form, first = '', second] = args;
  const project = await wiring.modules.project();
  let result: ProjectResult;
  if (form === 'add') result = project.addProject({ home, cwd: () => wiring.cwd() }, first, second);
  else if (form === 'remove') result = project.removeProject({ home }, first);
  else if (form === 'rename') result = project.renameProject({ home }, first, second ?? '');
  else if (form === 'move')
    result = project.moveProject({ home, cwd: () => wiring.cwd() }, first, second ?? '');
  else if (form === 'default') result = project.setDefaultProject({ home }, first);
  else result = project.listProjects({ home });
  const did = result.outcome === 'done';
  for (const line of result.lines) {
    if (did) io.print(line);
    else io.printError(line);
  }
  return did ? EXIT.ok : EXIT.failed;
}

/**
 * The service manager of a platform, as the command line knows it: launchd on macOS, the user
 * manager of systemd on Linux, and none anywhere else.
 */
function managerOf(platform: NodeJS.Platform): 'launchd' | 'systemd' | undefined {
  if (platform === 'darwin') return 'launchd';
  return platform === 'linux' ? 'systemd' : undefined;
}

/**
 * The service of the bridge as the commands use it: the operations both adapters offer, and
 * lingering where the service manager leaves it to the account whether its services start at
 * boot, which only the user manager of systemd does.
 */
type Service = LaunchdService & Partial<Pick<SystemdService, 'lingering' | 'enableLinger'>>;

/**
 * The service of the bridge in the account, through the adapter of the platform's service
 * manager. Asked for only on a platform that has one the command line knows (`managerOf`).
 */
function serviceOf(io: CliIo, wiring: Wiring, home: string): Service {
  return managerOf(io.platform) === 'systemd'
    ? wiring.systemd(home, io.env.XDG_RUNTIME_DIR)
    : wiring.launchd(home);
}

/**
 * How each adapter names a failure: the program of its service manager, the verbs of that
 * program a failure can name, and the word it has for the definition in the place of a verb.
 */
const LAUNCHCTL = {
  program: 'launchctl',
  verbs: ['print', 'bootstrap', 'bootout', 'kickstart'],
  definition: 'plist',
};
const SYSTEMCTL = {
  program: 'systemctl',
  verbs: ['show', 'daemon-reload', 'enable', 'disable', 'start', 'stop', 'restart'],
  definition: 'unit',
};

/** How the adapter that threw an error names its failures; undefined for an error of no adapter. */
function namingOf(error: unknown): typeof LAUNCHCTL | undefined {
  if (error instanceof LaunchdError) return LAUNCHCTL;
  return error instanceof SystemdError ? SYSTEMCTL : undefined;
}

/**
 * What a failure of the service was about, read from the fields of the adapter's error and
 * never from its message: the verb of the service manager's program and what it exited with, or
 * the definition, with the system's code where the system refused a file of it. An error that
 * is neither a `LaunchdError` nor a `SystemdError` is named like every other error.
 */
function serviceFailure(error: unknown): string {
  const naming = namingOf(error);
  if (naming === undefined) return nameAndCode(error);
  let verb: unknown;
  let code: unknown;
  let cause: unknown;
  try {
    ({ verb, code, cause } = error as LaunchdError | SystemdError);
  } catch {
    return nameAndCode(error);
  }
  if (verb === naming.definition) {
    return cause === undefined ? '서비스 정의에 쓸 수 없는 값' : `서비스 정의 파일, ${codeOrName(cause)}`;
  }
  if (typeof verb !== 'string' || !naming.verbs.includes(verb)) return nameAndCode(error);
  const exit = typeof code === 'number' && Number.isSafeInteger(code) ? String(code) : '?';
  return `${naming.program} ${verb} 종료 코드 ${exit}`;
}

/**
 * Whether a failure is the user manager of the account that cannot be reached, as the systemd
 * adapter says it in a field of its error (see `service` in the header).
 */
function managerUnreachable(error: unknown): boolean {
  try {
    return error instanceof SystemdError && error.unreachable === true;
  } catch {
    return false;
  }
}

/**
 * Said for a user manager that cannot be reached, whatever the command was about to do: the
 * usual cause, and what to do about it. The command stands at the end of the line, where no
 * word has to follow it.
 */
const unreachableLine = (uid: number): string =>
  `이 계정의 systemd 사용자 관리자에 연결하지 못했습니다. 이 계정으로 직접 로그인한 세션이 없고(su나 sudo로 들어온 셸은 세션이 아닙니다) lingering이 꺼져 있으면 그렇습니다. 이 계정으로 직접 로그인하거나 다음 명령을 실행한 뒤 다시 실행해 주세요: ${lingerCommand(uid)}`;

/**
 * What a runner answers for a program it could not start because it is not there, as a shell
 * does (`runProgram`). The systemd adapter names it as what the verb of `systemctl` exited with.
 */
const NOT_THERE = 127;

/**
 * Whether a failure is a `systemctl` that could not be started at all: the machine is a Linux
 * without systemd (see `service` in the header). The systemd adapter says it in a field of its
 * error, whatever the verb was.
 */
function managerMissing(error: unknown): boolean {
  try {
    return error instanceof SystemdError && error.code === NOT_THERE;
  } catch {
    return false;
  }
}

/**
 * Said on a Linux without systemd, whatever the command was about to do: there is nothing to
 * register the bridge with, and the command that runs it by hand.
 */
const NO_SYSTEMD =
  '이 머신에는 브리지를 서비스로 등록할 systemd가 없습니다. 직접 실행하려면 node src/cli.ts run을 쓰면 됩니다.';

/**
 * The line that says why a command did not do with the service what it was asked: what it did
 * not do, and what the failure was about (`serviceFailure`). A user manager that cannot be
 * reached, and a machine without one, are said in their own lines instead.
 * @param notDone What the command did not do, without a full stop.
 */
function failedLine(wiring: Wiring, notDone: string, error: unknown): string {
  if (managerMissing(error)) return NO_SYSTEMD;
  return managerUnreachable(error) ? unreachableLine(wiring.uid) : `${notDone} (${serviceFailure(error)}).`;
}

/** Said before a call that waits for the daemon to stop: the wait is silent and can be long. */
const WAITS_FOR_DAEMON = `데몬이 멈추기를 기다립니다 (길면 ${STOP_WAIT_MS / 1000}초쯤).`;

/**
 * Said before a `start` of a service that is loaded and not running: the adapter then waits,
 * `STOP_WAIT_MS` at most, until its daemon runs or the service is gone.
 */
const WAITS_FOR_SERVICE = `데몬이 실행되거나 서비스가 내려가기를 기다립니다 (길면 ${STOP_WAIT_MS / 1000}초쯤).`;

/**
 * What `start` alone reports: the service manager could be asked, and the service stayed loaded
 * without running for as long as the adapter waited (`service-launchd.ts`,
 * `service-systemd.ts`). Nothing was started.
 */
function stayedLoaded(error: unknown): boolean {
  if (error instanceof LaunchdError) return error.verb === 'print' && error.code === 0;
  return error instanceof SystemdError && error.verb === 'show' && error.code === 0;
}

/** Of `start`, a failure about the definition is that there is none: the service is not installed. */
function notInstalled(error: unknown): boolean {
  if (error instanceof LaunchdError) return error.verb === 'plist';
  return error instanceof SystemdError && error.verb === 'unit';
}

/** Said by `service install` on Linux when logind turned lingering on for it. */
const LINGERS_NOW = '부팅할 때 브리지가 시작되도록 이 계정의 lingering을 켰습니다.';

/**
 * Said by `service install` on Linux when lingering is not on and logind did not turn it on:
 * what follows from that, and the command to run once with root. The command stands at the end
 * of the line, where no word has to follow it.
 */
const notAtBootLine = (uid: number): string =>
  `lingering을 켜지 못해 브리지는 부팅할 때가 아니라 이 계정이 로그인할 때 시작하고 로그아웃하면 멈춥니다. 부팅할 때 시작하게 하려면 다음 명령을 한 번 실행해 주세요: ${lingerCommand(uid)}`;

/**
 * What `service install` does about lingering, once the service is installed (see `service` in
 * the header): where it is not on, logind is asked for it, and one line says what came of that.
 * Lingering that is on already needs no line, and neither does a service manager that knows no
 * lingering. A logind that cannot be asked has not turned it on.
 */
async function seeToLingering(io: CliIo, wiring: Wiring, service: Service): Promise<void> {
  if (service.lingering === undefined || service.enableLinger === undefined) return;
  let lingers = false;
  let asked = false;
  try {
    lingers = (await service.lingering()) === true;
    if (!lingers) {
      asked = true;
      lingers = (await service.enableLinger()) === true;
    }
  } catch {
    // What could not be asked for was not turned on.
    lingers = false;
  }
  if (!lingers) io.print(notAtBootLine(wiring.uid));
  else if (asked) io.print(LINGERS_NOW);
}

/** Said about a start that failed that way: by `service start`, and by a deploy, which is handed it. */
const NOT_RUNNING: readonly string[] = Object.freeze([
  '서비스가 올라와 있지만 데몬이 실행되지 않아 시작하지 못했습니다.',
  'doctor로 원인을 확인해 주세요.',
]);

/**
 * What the installed definition of the service runs, for a command that is about to touch the
 * service (see `service` in the header): its entry file, whether the Node binary it names is
 * there, and whether the entry file is (`file`: a stat, nothing is opened). The definition is
 * the one of the platform's service manager, read by its adapter. Undefined where there is no
 * definition as `service install` writes it, and on a platform without a service manager the
 * command line knows. The one look of `deploy`, `service start` and `service restart` at the
 * definition.
 */
function installedService(
  platform: NodeJS.Platform,
  home: string,
): { entry: string; node: boolean; file: boolean } | undefined {
  const manager = managerOf(platform);
  if (manager === undefined) return undefined;
  const program = (manager === 'systemd' ? installedUnit : installedProgram)(home, DEFAULT_SERVICE_LABEL);
  if (program === undefined) return undefined;
  let file = false;
  try {
    file = statSync(program.entry).isFile();
  } catch {
    // Not there, or not to be looked at: nothing a daemon could be started from.
  }
  return { entry: program.entry, node: isProgram(program.node), file };
}

/**
 * The way out of a refusal over the installed definition: `install`, the line that names
 * `service install`, where there is a current release. Where there is none, `service install`
 * has nothing to install and the service has to go first: the line says that instead.
 */
function wayOut(home: string, install: string): string {
  return readRelease(join(bridgePaths(home).installDir, 'current')) === undefined
    ? 'service uninstall로 서비스를 제거하고 배포한 뒤 service install을 실행해 주세요.'
    : install;
}

/**
 * The refusal of a command that leaves the service alone because the Node binary of its
 * definition is not there (see `service` in the header): what the command did not do, and the
 * way out. The one sentence about the binary of `deploy`, `service start` and `service restart`.
 * @param notDone What the command did not do: how the first line ends.
 * @param install The second line where `service install` is the way out.
 * @returns The exit code of the command.
 */
function refuseWithoutNode(io: CliIo, home: string, notDone: string, install: string): number {
  io.printError(`서비스 정의에 적힌 Node 실행 파일이 없어 ${notDone}`);
  io.printError(wayOut(home, install));
  return EXIT.failed;
}

/**
 * The refusal of `service start` and `service restart` for a definition whose entry file is not
 * there (see `service` in the header): what the command did not do, and the way out. For the
 * release link that is a machine without a current release, which a deploy makes; any other
 * definition is written anew by `service install`. The words are those `doctor` has for it.
 * Such another definition on a machine without a current release has the way out of every
 * refusal over the definition there (`wayOut`): `service install` would install nothing.
 * @param notDone What the command did not do: how the first line ends.
 * @returns The exit code of the command.
 */
function refuseWithoutEntry(io: CliIo, home: string, entry: string, notDone: string): number {
  const release = entry === join(bridgePaths(home).installDir, 'current', 'src', 'cli.ts');
  io.printError(
    release
      ? `서비스가 실행할 현재 릴리스가 없어 ${notDone}`
      : `서비스 정의에 적힌 프로그램 파일이 없어 ${notDone}`,
  );
  io.printError(
    release ? 'deploy로 릴리스를 만들어 주세요.' : wayOut(home, 'service install을 다시 실행해 주세요.'),
  );
  return EXIT.failed;
}

/**
 * What `install`, `start` and `restart` did not do, where they leave the service alone: how the
 * first line of such a refusal ends.
 */
const NOT_DONE = {
  install: '서비스를 설치하지 않았습니다.',
  start: '서비스를 시작하지 않았습니다.',
  restart: '서비스를 다시 시작하지 않았습니다.',
} as const;

/**
 * The bridge that was started by hand, for a command that is about to have the service start a
 * daemon (see `service` in the header): a daemon of the account whose lock is live
 * (`Wiring.daemon`) and that the service does not run (`servesDaemon`). The service runs it
 * where it is loaded and names the process of the lock as its own, and is taken to run it
 * where it runs a daemon whose process it does not name.
 *
 * @returns What the lock says of that bridge: the process it names. Undefined where no such
 *   bridge runs, and where that cannot be told: what lies under the name of the lock says
 *   nothing about a daemon, or the service manager does not say how the service stands. The
 *   command goes on then, and finds what it would have found without this look.
 */
async function runsByHand(
  wiring: Wiring,
  home: string,
  service: Service,
  label: string,
): Promise<{ pid: number } | undefined> {
  let pid: number | undefined;
  let status: Awaited<ReturnType<Service['status']>>;
  try {
    pid = await wiring.daemon(home);
    if (pid === undefined) return undefined;
    status = await service.status(label);
  } catch {
    return undefined;
  }
  return servesDaemon(status, pid) ? undefined : { pid };
}

/**
 * The refusal of `service install`, `service start` and `service restart` beside a bridge that
 * was started by hand (see `service` in the header), and of a run of `init` that goes on
 * beside one: what the command did not do, with the process id of that bridge where the lock
 * names one, and that the bridge has to be stopped where it runs.
 * @param notDone What the command did not do: how the first line ends.
 * @returns The exit code of the command.
 */
function refuseBesideBridge(io: CliIo, pid: number, notDone: string): number {
  const named = Number.isSafeInteger(pid) && pid > 0 ? `(pid ${pid})` : '';
  io.printError(`직접 실행한 브리지${named}가 실행 중이어서 ${notDone}`);
  io.printError('node src/cli.ts run을 실행한 곳에서 그 브리지를 멈춘 뒤 다시 실행해 주세요.');
  return EXIT.failed;
}

async function serviceCommand({ io, args }: CommandContext, wiring: Wiring): Promise<number> {
  if (managerOf(io.platform) === undefined) {
    io.printError('이 플랫폼에서는 아직 서비스를 지원하지 않습니다.');
    return EXIT.failed;
  }
  const [action] = args;
  const home = homeOf(io.env);
  const label = DEFAULT_SERVICE_LABEL;

  /**
   * Whether the service is loaded, asked before a call that unloads it. Such a call waits for
   * the daemon of a loaded service to stop, and one line says so before the wait begins.
   */
  const loadedBeforeWait = async (service: Service): Promise<boolean> => {
    const { loaded } = await service.status(label);
    if (loaded) io.print(WAITS_FOR_DAEMON);
    return loaded;
  };

  if (action === 'install') {
    const base = baseEnvOf(io.env);
    const paths = bridgePaths(home);
    const dev = args.includes('--dev');
    const directory = dev ? io.root : join(paths.installDir, 'current');
    if (!dev && readRelease(directory) === undefined) {
      io.printError('현재 릴리스가 없어 서비스를 설치하지 않았습니다.');
      io.printError('먼저 deploy를 실행하세요. 시험해 보려면 service install --dev를 쓸 수 있습니다.');
      return EXIT.failed;
    }
    let service: Service;
    try {
      service = serviceOf(io, wiring, home);
      // Looked at before the service is touched: beside a bridge that runs by hand, the daemon
      // the service starts would exit at once, again and again.
      const byHand = await runsByHand(wiring, home, service, label);
      if (byHand !== undefined) return refuseBesideBridge(io, byHand.pid, NOT_DONE.install);
      await loadedBeforeWait(service);
      await service.install({
        label,
        node: serviceNode(base.path, wiring.node),
        entry: join(directory, 'src', 'cli.ts'),
        args: ['run'],
        workingDirectory: directory,
        home,
        path: base.path,
        ...(base.lang === undefined ? {} : { lang: base.lang }),
        outputDir: join(paths.stateDir, 'logs'),
      });
    } catch (error) {
      io.printError(failedLine(wiring, '서비스를 설치하지 못했습니다', error));
      return EXIT.failed;
    }
    io.print('서비스를 설치했습니다.');
    io.print(dev ? '이 디렉터리의 코드로 실행합니다.' : '현재 릴리스로 실행합니다.');
    await seeToLingering(io, wiring, service);
    return EXIT.ok;
  }

  if (action === 'uninstall') {
    try {
      const service = serviceOf(io, wiring, home);
      await loadedBeforeWait(service);
      await service.uninstall(label);
    } catch (error) {
      io.printError(failedLine(wiring, '서비스를 제거하지 못했습니다', error));
      return EXIT.failed;
    }
    io.print('서비스를 제거했습니다.');
    return EXIT.ok;
  }

  if (action === 'stop') {
    let loaded: boolean;
    try {
      const service = serviceOf(io, wiring, home);
      loaded = await loadedBeforeWait(service);
      await service.stop(label);
    } catch (error) {
      io.printError(failedLine(wiring, '서비스를 멈추지 못했습니다', error));
      return EXIT.failed;
    }
    io.print(loaded ? '서비스를 멈췄습니다.' : '서비스가 올라와 있지 않습니다.');
    return EXIT.ok;
  }

  // Looked at before the service manager is asked anything: from a definition whose binary or
  // entry file is gone nothing starts, and a restart would end the daemon that runs.
  if (action === 'start' || action === 'restart') {
    const installed = installedService(io.platform, home);
    const notDone = NOT_DONE[action];
    if (installed?.node === false) {
      return refuseWithoutNode(io, home, notDone, 'service install을 다시 실행해 주세요.');
    }
    if (installed?.file === false) return refuseWithoutEntry(io, home, installed.entry, notDone);
  }

  if (action === 'start') {
    let up: boolean;
    try {
      const service = serviceOf(io, wiring, home);
      // As before an install: nothing is started beside a bridge that runs by hand.
      const byHand = await runsByHand(wiring, home, service, label);
      if (byHand !== undefined) return refuseBesideBridge(io, byHand.pid, NOT_DONE.start);
      const status = await service.status(label);
      up = status.loaded && status.running;
      // Loaded and not running, the service is waited for until its daemon runs or it is gone.
      if (status.loaded && !status.running) io.print(WAITS_FOR_SERVICE);
      await service.start(label);
    } catch (error) {
      if (notInstalled(error)) {
        io.printError('서비스가 설치되어 있지 않아 시작하지 못했습니다.');
        io.printError('먼저 service install을 실행해 주세요.');
      } else if (stayedLoaded(error)) {
        for (const line of NOT_RUNNING) io.printError(line);
      } else {
        io.printError(failedLine(wiring, '서비스를 시작하지 못했습니다', error));
      }
      return EXIT.failed;
    }
    io.print(up ? '서비스가 이미 올라와 있습니다.' : '서비스를 시작했습니다.');
    return EXIT.ok;
  }

  if (action === 'restart') {
    try {
      const service = serviceOf(io, wiring, home);
      // As before an install: nothing is started beside a bridge that runs by hand.
      const byHand = await runsByHand(wiring, home, service, label);
      if (byHand !== undefined) return refuseBesideBridge(io, byHand.pid, NOT_DONE.restart);
      await service.restart(label);
    } catch (error) {
      io.printError(failedLine(wiring, '서비스를 다시 시작하지 못했습니다', error));
      // A user manager that cannot be reached, and a machine without one, say nothing about
      // whether the service is installed.
      if (managerUnreachable(error) || managerMissing(error)) return EXIT.failed;
      io.printError('서비스가 설치되어 있는지 service status로 확인해 주세요.');
      return EXIT.failed;
    }
    io.print('서비스를 다시 시작했습니다.');
    return EXIT.ok;
  }

  let status: Awaited<ReturnType<LaunchdService['status']>>;
  try {
    status = await serviceOf(io, wiring, home).status(label);
  } catch (error) {
    io.printError(failedLine(wiring, '서비스 상태를 확인하지 못했습니다', error));
    return EXIT.failed;
  }
  if (!status.loaded) {
    io.print('서비스가 올라와 있지 않습니다.');
    return EXIT.failed;
  }
  if (!status.running) {
    io.print('서비스가 올라와 있지만 데몬이 실행 중이 아닙니다.');
    if (status.lastExitCode !== undefined) io.print(`마지막 종료 코드는 ${status.lastExitCode}입니다.`);
    return EXIT.failed;
  }
  io.print(
    status.pid === undefined ? '서비스가 실행 중입니다.' : `서비스가 실행 중입니다 (pid ${status.pid}).`,
  );
  return EXIT.ok;
}

async function deployCommand({ io, args }: CommandContext, wiring: Wiring): Promise<number> {
  const base = baseEnvOf(io.env);
  // What the installed service runs (see `deploy` in the header): the release link with a Node
  // binary that is there, or something a deploy does not touch.
  const installed = installedService(io.platform, base.home);
  if (installed !== undefined) {
    if (installed.entry !== join(bridgePaths(base.home).installDir, 'current', 'src', 'cli.ts')) {
      io.printError('서비스가 작업 사본의 코드를 실행하도록 설치되어 있어 배포하지 않았습니다.');
      io.printError(
        wayOut(base.home, 'service install을 실행해 현재 릴리스로 실행하게 바꾼 뒤 다시 배포해 주세요.'),
      );
      return EXIT.failed;
    }
    if (!installed.node) {
      return refuseWithoutNode(
        io,
        base.home,
        '배포하지 않았습니다.',
        'service install을 다시 실행한 뒤 배포해 주세요.',
      );
    }
  }
  // Everything the deploy starts gets the base variables and nothing of the terminal's environment.
  const env = buildChildEnv(base);
  const signals = signalHold(wiring.signals, (line) => io.printError(line));
  const deps: DeployDeps = {
    home: base.home,
    checkout: io.root,
    node: wiring.node,
    run: (command, programArgs, options) =>
      runProgram(command, programArgs, { env, ...(options?.cwd === undefined ? {} : { cwd: options.cwd }) }),
    isAlive: (pid) => processExists(pid),
    now: () => Date.now(),
    sleep: (ms) =>
      new Promise((resolveSleep) => {
        setTimeout(resolveSleep, ms);
      }),
    say: (line) => io.print(line),
    hold: () => signals.hold(),
    force: args.includes('--force'),
    ciCheck: !args.includes('--no-ci-check'),
    checks: (remote, sha) => commitRuns(remote, sha, { fetch: wiring.fetch }),
  };
  if (installed !== undefined) {
    const service = serviceOf(io, wiring, base.home);
    let said = false;
    /**
     * What the deploy asks of the service. Where that fails on a user manager that cannot be
     * reached, the command line's line about it is said, once: the deploy names the error only.
     */
    const asked = async <T>(act: () => Promise<T>): Promise<T> => {
      try {
        return await act();
      } catch (error) {
        if (!said && managerUnreachable(error)) {
          said = true;
          try {
            io.printError(unreachableLine(wiring.uid));
          } catch {
            // The terminal is gone. The deploy goes back all the same.
          }
        }
        throw error;
      }
    };
    deps.service = {
      loaded: () => asked(async () => (await service.status(DEFAULT_SERVICE_LABEL)).loaded),
      stop: () => asked(() => service.stop(DEFAULT_SERVICE_LABEL)),
      start: () => asked(() => service.start(DEFAULT_SERVICE_LABEL)),
      startFailure: (error) => (stayedLoaded(error) ? NOT_RUNNING : undefined),
    };
  }
  try {
    const { deploy } = await wiring.modules.deploy();
    const result = await deploy(deps);
    return result.outcome === 'deployed' ? EXIT.ok : EXIT.failed;
  } finally {
    // Whatever the deploy still holds ends with it: afterwards the signals act as before.
    signals.letGo();
  }
}

async function versionCommand({ io }: CommandContext): Promise<number> {
  io.print(`slack-agent-bridge ${bridgeVersion(io.root)}`);
  return EXIT.ok;
}

/**
 * The real commands. Each builds what its module needs from the machine and calls it; none
 * throws (see `guarded`).
 */
export function createCommands(wiring: Wiring = processWiring()): Commands {
  const bind = (command: (context: CommandContext, wiring: Wiring) => Promise<number>): Command =>
    guarded((context) => command(context, wiring));
  return {
    run: bind(runCommand),
    doctor: bind(doctorCommand),
    init: bind(initCommand),
    project: bind(projectCommand),
    service: bind(serviceCommand),
    deploy: bind(deployCommand),
    version: bind(versionCommand),
  };
}

// ----------------------------------------------------------------------------- program

/** Resolves when everything written to a stream so far has left the process. */
function flushed(stream: NodeJS.WritableStream): Promise<void> {
  return new Promise((resolveFlush) => {
    try {
      stream.write('', () => resolveFlush());
    } catch {
      resolveFlush();
    }
  });
}

/** The part of `process` the last resort of the program is made of. */
export type Watched = {
  on(event: string, listener: (value: unknown) => void): unknown;
  listenerCount(event: string): number;
};

/**
 * The last resort of the program for an error nothing caught. Left to itself, Node prints such
 * an error with its message, which nothing has struck a secret out of. Here it is said like
 * every other error that is not one of the bridge's own, in one line that names it, and the
 * process is ended with `EXIT.failed`, at once, as Node would end it.
 *
 * It stands back while anybody else watches for such errors: the daemon does from the moment it
 * holds its lock (`processHost`), and stops the bridge in order.
 */
export function endOnUncaught(of: Watched, say: (line: string) => void, end: (code: number) => void): void {
  for (const event of ['uncaughtException', 'unhandledRejection']) {
    of.on(event, (error) => {
      if (of.listenerCount(event) > 1) return;
      try {
        say(failureLine(error));
      } catch {
        // The error output is gone: the exit code still says it.
      }
      end(EXIT.failed);
    });
  }
}

/**
 * The file run as a program: runs one command line on this process through `main`, and ends the
 * process with the exit code of the command. It never returns.
 *
 * Guarantees:
 * - The process is what `main` is given: its environment, its two outputs, whether the standard
 *   output is a terminal, its platform, and as the root the directory this file lives in.
 * - An output whose reader went away does not turn the last lines into an error nothing caught:
 *   the process still ends with the exit code of the command.
 * - An error nothing caught is said in one line and ends the process with 1 (`endOnUncaught`).
 * - The process ends only once everything written to the two outputs has left it.
 *
 * @param commands Replacements for single commands, as `main` takes them; the real ones where
 *   none is named. The entry file of a test starts the real program with one command replaced.
 * @param argv The command line: the arguments of the process after the program's own name,
 *   unless an entry file that takes arguments of its own names another.
 */
export async function runAsProgram(
  commands: Partial<Commands> = {},
  argv: readonly string[] = process.argv.slice(2),
): Promise<never> {
  // A reader that went away must not turn the last lines into an error nothing caught.
  process.stdout.on('error', () => {});
  process.stderr.on('error', () => {});
  endOnUncaught(
    process,
    (line) => {
      process.stderr.write(`${line}\n`);
    },
    (code) => process.exit(code),
  );
  const code = await main(
    {
      argv,
      env: process.env,
      print: (line) => {
        process.stdout.write(`${line}\n`);
      },
      printError: (line) => {
        process.stderr.write(`${line}\n`);
      },
      isTerminal: process.stdout.isTTY === true,
      root: dirname(import.meta.dirname),
      platform: process.platform,
    },
    commands,
  );
  await Promise.all([flushed(process.stdout), flushed(process.stderr)]);
  return process.exit(code);
}

if (import.meta.main) await runAsProgram();
