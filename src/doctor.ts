/**
 * `doctor`: looks at one machine and says, check by check, whether the bridge can run here and
 * what to do about it when it cannot.
 *
 * It is what a person runs after `init`, before and after a deploy, and when something is off. A
 * deploy runs it as well, in the form `fit` (below), before it replaces the release that runs.
 * It changes nothing: no file is written, created or removed, no service is touched, no message
 * is sent to chat. Unless `live` is given it costs nothing.
 *
 * It reads `config.json`, the secrets files, `state.json`, the health file and the definition of
 * the service, and waits for none of them: what stands in the place of one and is no regular
 * file (a named pipe, a device, a socket) is not read. For `config.json`, a secrets file and
 * `state.json` the check then fails and says so; a health file or a service definition of that
 * kind counts as not there. The file a service definition runs is not read at all: the system
 * is asked whether a regular file is there, and nothing is opened.
 *
 * # Checks
 *
 * `runDoctor` runs the checks below in this order and reports every one of them; `service.boot`
 * is a check of Linux alone, and the report of any other platform has no row for it, and a check
 * of one chat service has no row in the report of a machine that is not configured for it ("The
 * chat services" below). A check never stops another: one that cannot run because an earlier one
 * failed is reported as `skip` with the reason, and one that throws is reported as `fail` with
 * the name of the error, never its message.
 *
 * | id              | passes when                                                                    | otherwise |
 * | --------------- | ------------------------------------------------------------------------------ | --------- |
 * | `node`          | the Node version is `MIN_NODE_MAJOR` or newer                                  | fail      |
 * | `config`        | `config.json` is read and valid (`readConfigFile`, for either chat service or both) | fail, with every issue the reader names |
 * | `secrets.slack` | `slack.env` is read (`loadSecrets`) and holds `SLACK_BOT_TOKEN` shaped like a bot token and `SLACK_APP_TOKEN` shaped like an app token | fail |
 * | `secrets.discord` | `discord.env` is read (`loadSecrets`) and holds `DISCORD_BOT_TOKEN` with a value the adapter of the daemon sends (`isSendableToken`): not empty, and written in visible ASCII characters alone, so without white space | fail |
 * | `secrets.agent` | `agent.env` is read and `agentEnvironment` builds an environment from it for every configured agent this version runs | fail; also when a credential of Bedrock that the file holds is not written in visible ASCII characters alone (`isCredentialText`): the variable is named, never its value. `warn` when it builds but names no Bedrock credential (`AWS_BEARER_TOKEN_BEDROCK`, or `AWS_ACCESS_KEY_ID` with `AWS_SECRET_ACCESS_KEY`): a machine may get credentials another way |
 * | `state`         | the state directory is absent or is a directory only the owner can enter, and `inspectStateFile` accepts `state.json` | fail |
 * | `projects`      | every project of the configuration opens (`createProjects(...).open`: its working directory and every extra directory its commands may write to are places the bridge takes) and its directory can be listed | fail, naming each alias with the reason |
 * | `agent.claude`  | the pinned Claude binary runs `--version` and reports the pinned version (`deps.agentVersion`) | fail when it does not run, warn when the version differs |
 * | `sandbox`       | `deps.sandbox` says the sandbox works                                          | fail, with its reason |
 * | `service`       | the service is loaded and running, the Node binary its installed definition names is there as a program (`deps.isProgram`), and so is the file the definition runs | fail when that binary or that file is not there, warn when the service is not loaded, fail when it is loaded and not running; on Linux warn when the user manager of the account cannot be reached; skip where `deps.service` is absent, on a Linux without systemd, and with `fit` |
 * | `service.boot`  | on Linux: lingering is on for the account (`deps.service.linger`), so that the service is started when the machine boots | warn when lingering is off, and when logind did not say; skip where no service is installed, where `deps.service` is absent, and with `fit` |
 * | `health`        | the health file (`readHealth`) names a live process whose state is `connected` | warn when there is no file, and when the process lives and its state is `starting`, `disconnected` or `stopping`; when the state is `failed` or the process is gone, fail while the service is loaded and running and warn otherwise; skip with `fit`. Where the record says why the daemon is not connected, or why its start failed, the row says it (below). On a machine of both chat services the row names each that is not connected, and warns of a daemon that runs with other chat services than the configuration names ("The health file of a machine of both", below) |
 * | `health.slack`, `health.discord` | on a machine of both chat services: the record of a daemon that lives says of that chat service that it is `connected` | warn for every other state, with why and with what comes next ("The connection with each chat service", below); skip where there is no record of a daemon that lives and speaks of exactly the chat services of the configuration, and with `fit` |
 * | `slack.bot`     | Slack confirms the bot token, the workspace is the configured one, the token carries every scope of the manifest, and the clocks agree | fail; for the clock see below; skip without `deps.slack` |
 * | `slack.app`     | Slack confirms the app-level token                                             | fail; skip without `deps.slack` |
 * | `discord.bot`   | Discord takes the bot token and says who the bot is, and the application of the bot is the configured one, shows the switch for the content of messages and has no interactions endpoint | fail, each in a sentence of its own; warn when anybody may add the bot to a server, and when the bot joins a server only through the full OAuth2 code grant; skip without `deps.discord`, and with `fit` |
 * | `discord.channel` | the machine channel of the configuration is a text channel of the server of the configuration, and the bot can see it | fail; skip without `deps.discord`, and with `fit` |
 * | `discord.starts` | Discord allows the bot `SESSION_STARTS_WARN` session starts or more before its limit resets | warn below that; fail below `SESSION_STARTS_FAIL`; skip without `deps.discord`, and with `fit` |
 * | `discord.clock` | the clock of this machine and the clock of Discord agree                       | fail and warn as the clock of `slack.bot`; skip where no answer of Discord told its time, without `deps.discord`, and with `fit` |
 * | `live.claude`   | `deps.live` reports a turn that the configured model answered                  | fail; skip without `deps.live` |
 *
 * Dependencies between checks: `secrets.agent`, `projects`, `slack.bot` (its workspace part),
 * `discord.bot` (its application part), `discord.channel` and `live.claude` need the
 * configuration; `slack.bot` and `slack.app` need the Slack secrets; the four rows that ask
 * Discord need the token of `discord.env`; `live.claude` needs the agent secrets, the sandbox and
 * the binary. `agent.claude` is skipped when the configuration is read and names no `claude`
 * agent.
 *
 * The chat services: a machine has one, or both, and its report has the rows of each it has.
 * `secrets.slack`, `slack.bot` and `slack.app` are the rows of a machine whose configuration
 * names Slack. `secrets.discord`, `discord.bot`, `discord.channel`, `discord.starts` and
 * `discord.clock` are the rows of a machine whose configuration names Discord: on a machine of
 * Discord alone the first stands where `secrets.slack` stands in the report of a machine of
 * Slack, and the four that ask Discord where the two stand that ask Slack; on a machine of both
 * each row of Discord stands behind the rows of Slack it stands for. `health.slack` and
 * `health.discord` are rows of a machine of both alone, and stand behind `health`. A machine reads the
 * secrets file of each chat service it has and of no other, and asks no chat service it has
 * not: on a machine of Slack alone nothing is asked of Discord, and on one of Discord alone
 * nothing of Slack. Every other row is in every report, and says the same in each, but for
 * `health`, which names the chat services of the machine where it speaks of the daemon's
 * connections and has words of its own for the reasons the connection of Discord ends for, and
 * for one hint of `secrets.agent` (below).
 * Which chat services a machine has, the check `config` finds, and the rows of a chat service
 * stand behind it: they are the ones the configuration names, also where the configuration
 * breaks a rule (`chatServicesOfFile`). Where the file names none (it is not there, cannot be
 * read as JSON, or holds neither section), the report has the rows of Slack.
 *
 * Two more things hold of a machine with Discord. Whether the value of its token is one the
 * daemon can use, the row `secrets.discord` asks the judge the Discord adapter sends a token
 * by (`isSendableToken`), and has no judgement of its own: what the row passes, the daemon does
 * not refuse as no token. And no hint names `init` there ("The hints that name `init`",
 * below).
 *
 * The hints that name `init`: a hint names a form of `init` only where that form does, on this
 * machine, what the hint says, at no cost the hint does not name. `init` without an option is
 * the conversation for Slack (`init.ts`). It sets a machine up where nothing stands in the
 * place of `config.json`, the secrets files with it (`initSetsUp`); on a machine that is set up
 * it changes nothing, or adds Slack. So two hints name `init`, on a machine without a
 * `config.json` and nowhere else: the one for a `config.json` that is not there, and the one
 * for a `slack.env` that is not there. No hint names `init --force`: on a machine of Slack
 * alone it starts the whole machine over, and to start a machine over for one file, or for one
 * key nobody can use, would drop what else its configuration holds. Everywhere else a hint
 * says what to do with the file. On a machine of Discord alone `init` adds Slack, and
 * `init --force` changes nothing: it never replaces the other chat service. On a machine of
 * both `init` changes nothing, and `init --force` starts Slack over, which pairs its owner
 * anew and writes no `agent.env`. And where `config.json` is there and cannot be read as a
 * configuration, no form of `init` changes anything, whichever sections the file names. A
 * link that leads nowhere is such a file: the reader finds no file behind it, and `init` sets
 * no machine up over it. So whether nothing is there, the check `config` asks the judgement
 * `init` decides by (`configFound`), and of such a link it says that no regular file stands
 * there.
 *
 * The clock: the bridge does not carry out a message that reaches it more than 30 seconds after
 * it was sent, judged by this machine's clock (`LATE_MS` in `core/bridge.ts`). A clock that runs
 * `CLOCK_FAIL_MS` or more ahead of the chat service's therefore fails the check; one that is off
 * by `CLOCK_WARN_MS` or more in either direction warns. On a machine of Slack that is a part of
 * `slack.bot`, and on a machine of Discord the row `discord.clock`.
 *
 * Asking Discord: the four rows ask through `deps.discord` (`adapters/discord-check.ts`). Each
 * question is one request of the HTTP API with the token of `discord.env`, and none goes over
 * the gateway: a run spends no session start of the bot, and sends nothing to chat.
 *
 * - `discord.bot` asks who the bot is and, where Discord said so, which application it belongs
 *   to. What the daemon refuses to start over, the row fails for: a token Discord does not take,
 *   an application other than the configured one, and a switch for the content of messages
 *   (Message Content Intent) that is off. It says of each what the row `health` says of a start
 *   that was refused over it (`DISCORD_REFUSED`), and what to do in the Developer Portal. An
 *   Interactions Endpoint URL fails the row as well: Discord sends the clicks on a button there
 *   and none to the daemon, which starts all the same. A bot anybody may add to a server (Public
 *   Bot) only warns, and only where Discord plainly says so. So does a bot that joins a server
 *   only through the full OAuth2 code grant (Requires OAuth2 Code Grant): the address by which
 *   the owner adds the bot to a server (`invitationAddress` of `adapters/discord-pairing.ts`)
 *   adds no such bot, and a bot that is in its server works all the same. Everything the row
 *   found is said, and the status and the hints are those of the worst of it. The application
 *   is compared with the configuration where that is read, and the row says so where it is not.
 * - `discord.channel` asks what the machine channel of the configuration is. It fails for a
 *   channel that is no text channel, for one of another server, for one the bot may not see and
 *   for one Discord does not know, each in a sentence of its own. The last two each say to look
 *   whether the bot is in the server: which of them Discord answers with for a channel of a
 *   server the bot is not in is not measured.
 * - `discord.starts` asks how many session starts are left. The gateway client of the daemon
 *   paces itself by that number (`SESSION_START_PACE`): below `SESSION_STARTS_WARN` it waits
 *   five minutes before it connects, longer than a deploy waits for a new release
 *   (`HEALTH_TIMEOUT_MS` of `deploy.ts`), so a deploy would go back; below `SESSION_STARTS_FAIL`
 *   it does not connect before the limit has reset. The row names the time of the reset as the
 *   date and the time of day of this machine, where the answer tells it.
 * - `discord.clock` asks nothing. It judges how far this machine's clock is from Discord's, as
 *   the first answer of the run in which Discord said yes told it.
 *
 * An answer that is no yes and no word about a row's own question is said in the same words by
 * every row: Discord could not be reached (with other words where it answered that there were
 * too many requests), Discord refused the token, there is no token that can be sent, or Discord
 * did not say what was asked. Behind the sentence stand the HTTP status and the JSON error code
 * Discord answered with, as numbers. Each row asks for itself and fails for itself: a token
 * Discord refuses fails three rows.
 *
 * The service: what its installed definition runs is read from the definition itself, whether
 * or not the service is loaded: the property list of launchd, and on Linux the unit of the user
 * manager of systemd (`installedProgram` of the adapter of each). Where none is installed, or it
 * names no program as `service install` writes one, there is nothing to look at and the service
 * counts as not installed. The Node binary a definition names has to be there as a program, a
 * file the account may run. Whether it is, `deps.isProgram` says, and the check has no judgement
 * of its own: the command line hands in the one by which `service install` finds the binary it
 * writes into a definition, so the check and the install never disagree about a binary. An
 * upgrade of Node can remove the binary, and nothing starts the daemon then: the check fails,
 * whatever else is found, and says to run `service install` again, which writes a new
 * definition. The file the definition runs has to be there as well, as a regular file, and is
 * looked at next. A definition that runs the release link (`<installDir>/current/src/cli.ts`)
 * has nothing to run where there is no current release: a first deploy that failed with nothing
 * to go back to leaves the service installed, stopped and without one. The check then fails,
 * whatever the service manager says, and says that the release is missing and that `deploy`
 * makes it. A definition that runs a file elsewhere (a working copy, `service install --dev`)
 * which is not there fails the check as well, and its hint is `service install`. Only then is a
 * service that is not loaded one to bring up: it only warns, and its hint says how. A service
 * whose definition is installed is registered and not up, as it is after `service stop`: the
 * row says that it is not up, in the words `service stop` has for a service it finds so, and
 * the hint is `service start`, which loads it from its definition. Only of a machine without a
 * definition does the row say that no service is registered, and the hint is the order of a
 * first installation: `deploy` makes a release and starts nothing on a machine without a
 * service, `service install` then registers the service and starts it.
 *
 * On Linux the service is one of the user manager of the account, and two things can stand
 * between it and a bridge that is always up. The user manager cannot be reached where the
 * account has no session of its own (a shell entered with `su` or `sudo` is none) and lingering
 * is off: nothing is known of the service then, the definition is still looked at, and the
 * check warns and says how the manager comes up. And the user manager starts the service at
 * boot only where lingering is on for the account; otherwise the bridge starts with the first
 * login and stops with the last logout. That is the check `service.boot`: it warns where a
 * service is installed and lingering is off, or logind did not say whether it is on, and its
 * hint is the command that turns it on (`deps.service.linger`).
 *
 * A Linux without systemd has no service manager the bridge knows, and the bridge is run there
 * by hand. The check finds that out from the error of the systemd adapter: `systemctl` could not
 * be started, which a runner says with the exit code 127 for a program that is not there. The
 * check is skipped then, in the words it has where `deps.service` is absent. Any other error of
 * the adapter, but the one of a user manager that cannot be reached, fails the check.
 *
 * The health file: a daemon that stopped in order removes its file, and one whose start failed
 * leaves it saying `failed` (`app.ts`). So there is no file on a machine whose daemon was
 * stopped, as on one that never ran one. A record that says `failed`, or that names a process
 * which is gone, is a failure only while the service is loaded and running: a daemon is meant to
 * be up then, and is not. Where the service is not running, not loaded, absent or could not be
 * asked, the same record is what an earlier daemon left behind and only warns; a `failed` record
 * then says that the last start failed. A hint that says to bring a daemon up names what does
 * that on the platform. On Linux, where no service is installed, it names `deploy` and then
 * `service install`, and `node src/cli.ts run`, which runs the bridge by hand.
 *
 * Why the daemon is not connected: a record can say it (`Health.why`), and the row then says
 * it, with the name of the chat service of the machine.
 *
 * - Beside `starting` and `disconnected`, of a process that lives, a second sentence of the
 *   detail says what the daemon waits for: that few session starts are left and until when it
 *   waits, as the date and the time of day of this machine, or that the chat service cannot be
 *   reached and the daemon keeps trying. The hint then says to run the check again once that
 *   time has passed, or to look at the network. A time the record holds and nobody can read is
 *   not named.
 * - Beside `failed`, a record whose connection ended for good says that the daemon stopped and
 *   for which reason, where the row otherwise speaks of a start that failed, and the hint says
 *   what to do about that reason, where it otherwise points to the log: such a daemon is not
 *   one that connects again by itself. The row fails and warns as for every `failed` record.
 *   The reasons the connection of Discord gives have their words on a machine of Discord
 *   (`DISCORD_ENDED`). Any other reason is named by its word, when that is small letters and
 *   underscores alone, and the hint points to the log.
 * - Beside `failed`, a record whose connection refused to start says what the row says of
 *   every start that failed and, in a second sentence behind it, what is wrong; the hint says
 *   what to do about that, where it otherwise points to the log. The row fails and warns as for
 *   every `failed` record. The reasons the connection of Discord gives have their words on a
 *   machine of Discord (`DISCORD_REFUSED`). Any other reason is named by its word behind the
 *   words about the start, when that is small letters and underscores alone, and the hint
 *   points to the log. The sentence the record holds is never printed: it is English, it is
 *   what the log holds as well, and the row says the same in its own words for the reason.
 * - A reason beside a state it does not belong to says nothing: the row is the one of a record
 *   without it.
 *
 * The health file of a machine of both: the daemon of such a machine says of each chat service
 * what a daemon of one says of itself (`Health.services`), and `state` is what the two come to.
 * No record, a record of a process that is gone and a record that says `failed` are told as on
 * every machine; the reason beside `failed` is that of the chat service that was lost last, and
 * the row words it for that chat service, which the record tells by holding the same reason
 * with it. Of a process that lives, the row passes when the record says `connected`, which is
 * both, and names both. Otherwise it warns and names each chat service that is not connected
 * with what the record says of it: that it starts, is disconnected, stops or has failed, and
 * beside the last the word of the reason, when that is small letters and underscores alone.
 * What is wrong with a chat service that failed, and what to do about it, the rows of that chat
 * service say. The daemon tries a chat service that failed again by itself where a try can help,
 * and its record then names the time of the next try beside it (`ServiceHealth.retryAt`): where
 * every chat service that failed has such a time, the hint says that the daemon tries again by
 * itself and points to the rows of the connections; where one has none, it stays failed until
 * the daemon is started again, and the hint says that. A record of a live process that does not
 * speak of exactly the chat services
 * of the configuration (it holds no `services`, or names others) was written by a daemon that
 * runs with another configuration than the file holds now, or by a release that knows one chat
 * service for a machine: the row warns, and says to start the daemon again, and to deploy this
 * version first where an older release runs. That holds on a machine of one chat service as
 * well, of a record that speaks of several.
 *
 * The connection with each chat service: on a machine of both, the rows `health.slack` and
 * `health.discord` say of one chat service each what the record of the daemon says of it, in
 * the words the row `health` has on a machine of that chat service alone, with one change. A
 * daemon of both goes on without a chat service that failed, so where those words say that the
 * daemon stopped, or that its start failed, these say that the daemon runs on without that
 * chat service, and where they speak of the daemon stopping again for the same reason, these
 * speak of the chat service failing again: no row of a daemon that runs says that it stopped
 * or may stop. Of a chat service that is connected the row passes. Of one that starts, is
 * disconnected or stops it warns, and says what the daemon waits for where the record says so.
 * Of one that failed it warns, says why where the record says why, and the hint says what to
 * repair and what comes next: that the daemon tries again by itself, and when, as the date and
 * the time of day of this machine, where the record names the time of the next try; that the
 * daemon is trying at that moment, and to run the check again in a moment, where the time the
 * record names is not after the time the record was written, which is how the daemon says that
 * a try is under way (`ServiceHealth.retryAt`), so that no time that has passed is named as the
 * next try; or that it does not, and that `service restart` starts the daemon again, where the
 * record names none. A repair in `config.json` needs that restart in every case, and a hint
 * that names the file says so. The reasons the connection of Slack gives have their words as
 * those of Discord have
 * (`SLACK_ENDED`), on a machine of Slack alone as well, and so has the reason the daemon gives
 * itself for a secrets file it cannot use. The rows never fail: a daemon that runs has not
 * failed. Where the record is none of a daemon that lives and speaks of exactly the chat
 * services of the configuration, the row `health` says what is wrong, and these are skipped.
 *
 * `fit` is the form a deploy runs before it replaces the release that runs (`doctor --fit`). It
 * asks whether a release fits this machine, not how the daemon is doing that the deploy is about
 * to replace. With `deps.fit` exactly `true`, `service`, `service.boot`, `health` and the rows
 * of the connection with each chat service, the checks
 * that describe the daemon that runs now and how it is kept up, are reported as `skip` with a
 * detail that says so, and nothing is asked about the service, its definition, lingering or a
 * process; so a daemon that exits at every start does not keep the release from being deployed
 * that repairs it. The four rows that ask Discord are reported as `skip` in the same words, and
 * nothing is asked of Discord: on a machine of Discord that form asks nobody. Every other check
 * runs as always: on a machine of both, the rows of Slack run as on a machine of Slack.
 *
 * # What a result may say
 *
 * `detail` and `hint` are Korean sentences for the owner of the machine. They may name aliases,
 * file names, versions, scopes, a process id, error codes, a time of the health file and the
 * word a connection has for a reason; of an answer of Discord the HTTP status and the JSON error
 * code as numbers, how many session starts are left and the time their limit resets. They never
 * hold a token, a key or any other secret of a secrets file (every value `secretValues` returns
 * for it), the content of a line of such a file, or an identifier of the workspace or of a
 * person: of the configuration, none of the ids its section of Slack or its section of Discord
 * names, and no id an answer of Discord names. What a secrets file
 * holds that is no secret (a region, a model id, the name of a profile) is not struck out: it
 * would take the same letters out of the paths and names a result is made of. A path below the
 * home directory is written with `~`.
 *
 * `formatReport` turns a report into the text the command prints: one line per check with a
 * mark (✔ ok, ⚠ warn, ✖ fail, – skip), the title and the detail, the hint on a line of its own
 * below, and a last line that counts failures and warnings. It adds nothing a result does not say.
 */

import { opendirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

import type {
  ApplicationAnswer,
  BotAnswer,
  ChannelAnswer,
  SessionStartsAnswer,
} from './adapters/discord-check.ts';
import type { GatewayEndReason } from './adapters/discord-gateway.ts';
import { isSendableToken } from './adapters/discord-rest-shape.ts';
import type { BaseEnv } from './adapters/env.ts';
import { buildChildEnv } from './adapters/env.ts';
import { agentEnvironment, createProjects, type LaunchDeps, LaunchError } from './adapters/launch.ts';
import { createPathIo } from './adapters/path-io.ts';
import type { SandboxCheck } from './adapters/sandbox-probe.ts';
import type { InstalledProgram, ServiceStatus } from './adapters/service-launchd.ts';
import { DEFAULT_SERVICE_LABEL, installedProgram } from './adapters/service-launchd.ts';
import { installedProgram as installedUnit, SystemdError } from './adapters/service-systemd.ts';
import type { SlackEndReason } from './adapters/slack.ts';
import type { AppTokenAnswer, BotTokenAnswer, Manifest, SlackRefusal } from './adapters/slack-check.ts';
import { requiredBotScopes, tokenShape } from './adapters/slack-check.ts';
import { inspectStateFile, StateFileError, type StateSummary } from './adapters/store-file.ts';
import { DISCORD_BOT_TOKEN, type DiscordRefusalReason, SECRETS_FILES } from './chat.ts';
import type { ChatServiceName, Config } from './config.ts';
import {
  bridgePaths,
  CHAT_SERVICES,
  ConfigError,
  chatServicesOf,
  chatServicesOfFile,
  configFound,
  isCredentialText,
  loadSecrets,
  readConfigFile,
  secretValues,
} from './config.ts';
import type { AgentKind } from './core/types.ts';
import {
  type Health,
  type HealthState,
  type HealthWhy,
  healthFile,
  readHealth,
  type ServiceHealth,
} from './health.ts';
import type { Logger } from './ports.ts';
import { readRelease } from './release.ts';

/** The oldest major version of Node the bridge runs on: it relies on type stripping without a flag. */
export const MIN_NODE_MAJOR = 26;

/** A clock this far ahead of the chat service's makes every message late: the check fails. */
export const CLOCK_FAIL_MS = 20_000;

/** A clock this far from the chat service's, either way, is worth a warning. */
export const CLOCK_WARN_MS = 5000;

/**
 * With fewer session starts of Discord left than this, the daemon waits for minutes before it
 * connects: longer than a deploy waits for it. The check warns.
 */
export const SESSION_STARTS_WARN = 500;

/**
 * With fewer session starts of Discord left than this, the daemon does not connect before the
 * limit has reset. The check fails.
 */
export const SESSION_STARTS_FAIL = 100;

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'skip';

export type CheckResult = {
  /** One of the ids of the table above. */
  id: string;
  /** What was checked, in a few Korean words. */
  title: string;
  status: CheckStatus;
  /** What was found. One line. */
  detail?: string;
  /** What the owner can do about it. One line. Only with `warn` and `fail`. */
  hint?: string;
};

export type DoctorReport = {
  /** One result per check of the table that the platform has, in its order. */
  checks: CheckResult[];
  /** True when no check failed. Warnings and skipped checks do not count. */
  ok: boolean;
};

export type DoctorDeps = {
  /**
   * Home directory of the account. Configuration, secrets, state and the definition of the
   * service are looked for below it.
   */
  home: string;
  /** What the daemon would give every agent process. */
  base: BaseEnv;
  platform: NodeJS.Platform;
  /** `process.versions.node`. */
  nodeVersion: string;
  /**
   * The app manifest (`manifest/slack-app.json`): the scopes the Slack app needs. The row
   * `slack.bot` reads them, and no row of a machine of Discord does.
   */
  manifest: Manifest;
  /** Whether the sandbox works with this PATH: `probeSandbox`. */
  sandbox(path: string): Promise<SandboxCheck>;
  /**
   * The pinned binary of an agent: the version the bridge was built for, and what the binary
   * itself reports when it is run in `env`. `reported` rejects when the binary is missing or
   * does not run.
   */
  agentVersion(
    agent: AgentKind,
    env: Readonly<Record<string, string>>,
  ): { pinned: string; reported(): Promise<string> };
  /** Whether a process with that id exists. */
  isAlive(pid: number): boolean;
  /**
   * Whether a program is at that path: a file this account may run. It is asked about the Node
   * binary that the installed definition of the service names.
   */
  isProgram(path: string): boolean;
  /** The service of the bridge on this machine. Absent where the bridge knows no service manager. */
  service?: {
    status(): Promise<ServiceStatus>;
    /**
     * Lingering of the account, where the service is one of a systemd user manager (Linux): `on`
     * says whether it is on, true or false as logind says it and nothing where logind did not
     * say, and `command` is the command that turns it on, which a hint names. Absent where the
     * service manager starts the service at boot by itself.
     */
    linger?: { on(): Promise<boolean | undefined>; command: string };
  };
  /**
   * Asks Slack. Absent for a run that must not use the network. Nothing is asked through it on a
   * machine whose configuration names no Slack.
   */
  slack?: {
    askBotToken(botToken: string): Promise<BotTokenAnswer>;
    askAppToken(appToken: string): Promise<AppTokenAnswer>;
  };
  /**
   * Asks Discord: each question is one request of its HTTP API and none goes over the gateway,
   * so a run spends no session start (`adapters/discord-check.ts`). Absent for a run that must
   * not use the network. Nothing is asked through it on a machine whose configuration names no
   * Discord, and nothing in the form a deploy runs.
   */
  discord?: {
    askBot(token: string): Promise<BotAnswer>;
    askApplication(token: string): Promise<ApplicationAnswer>;
    askChannel(token: string, channelId: string): Promise<ChannelAnswer>;
    askSessionStarts(token: string): Promise<SessionStartsAnswer>;
  };
  /**
   * One real turn of an agent with the machine's own credentials: it costs money, so it is only
   * given when the person asked for it. Resolves with what the agent answered and the model that
   * answered; rejects when the turn could not be made. The message of that rejection is shown,
   * so it must be fit for the owner and hold no secret.
   */
  live?(agent: AgentKind, config: Config): Promise<{ model: string; answer: string }>;
  /**
   * The form a deploy runs before it replaces the release that runs: with exactly `true`, the
   * checks of the daemon that runs now (`service`, `service.boot` and `health`) are left out.
   */
  fit?: boolean;
};

// ----------------------------------------------------------------------------- what a check says

/** What one check found. A hint goes with a warning or a failure only. */
type Outcome =
  | { status: 'ok' | 'skip'; detail?: string }
  | { status: 'warn' | 'fail'; detail: string; hint?: string };

const ok = (detail?: string): Outcome => (detail === undefined ? { status: 'ok' } : { status: 'ok', detail });
const warn = (detail: string, hint: string): Outcome => ({ status: 'warn', detail, hint });
const fail = (detail: string, hint?: string): Outcome =>
  hint === undefined ? { status: 'fail', detail } : { status: 'fail', detail, hint };
const skip = (detail: string): Outcome => ({ status: 'skip', detail });

/** What stands in a result where a value was struck out of it. */
const STRUCK = '[가림]';

/** A value shorter than this is not struck out: it would turn up inside ordinary words. */
const SHORTEST_STRUCK = 6;

/** Text of any origin on one line: no line break, no control character. */
function oneLine(text: string): string {
  return text
    .toWellFormed()
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Text the bridge did not write (a reason, an answer, a key), on one line and cut to `max`.
 * @param strike Takes out of the text what no result may hold. It comes first: put on one line a
 *   value can stand there in another spelling, and cut, in part.
 */
function shown(text: unknown, max: number, strike: (text: string) => string): string {
  if (typeof text !== 'string') return '';
  const line = oneLine(strike(text));
  if (line.length <= max) return line;
  const kept = line.slice(0, max - 1);
  // Never half of a pair: the cut falls between two characters.
  return `${/[\uD800-\uDBFF]$/.test(kept) ? kept.slice(0, -1) : kept}…`;
}

/** A version or a similar short word the bridge did not write: letters, digits and a few signs. */
function word(text: unknown, max = 40): string {
  const kept = typeof text === 'string' ? text.replace(/[^0-9A-Za-z.+_-]/g, '').slice(0, max) : '';
  return kept === '' ? '?' : kept;
}

/** The name of what was thrown. Never its message: that can quote anything. Never throws. */
function errorName(error: unknown): string {
  try {
    const name: unknown = error instanceof Error ? error.name : typeof error;
    return typeof name === 'string' && /^[A-Za-z][A-Za-z0-9_$]{0,59}$/.test(name) ? name : 'Error';
  } catch {
    // What cannot even be read is an error all the same.
    return 'Error';
  }
}

/** The system's code of an error, such as `ENOENT`; its name when it has none. Never throws. */
function errorCode(error: unknown): string {
  try {
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,39}$/.test(code)) return code;
  } catch {
    // An error whose code cannot be read is named instead.
  }
  return errorName(error);
}

/** Where the bridge's configuration directory lies below a home directory. */
const CONFIG_DIR = '/.config/slack-agent-bridge';

/** A path begins at the start of a text or after a space, a quote or a sign, never inside a longer path. */
const PATH_BEGINS = String.raw`(?<![^\s'"(=:,;[])`;

/** The home directory ends where a text, a segment or a word ends, never inside a longer name. */
const HOME_ENDS = String.raw`(?=$|[/\s'"):,;\]])`;

/**
 * Writes paths below the home directory with `~`: the home directory as it was given and as the
 * bridge spells it, wherever a path begins with it.
 */
function tildeFor(home: unknown): (text: string) => string {
  const spellings = new Set<string>();
  if (typeof home === 'string' && home.startsWith('/')) {
    spellings.add(home.replace(/\/+$/, ''));
    try {
      spellings.add(bridgePaths(home).configDir.slice(0, -CONFIG_DIR.length));
    } catch {
      // A home directory the bridge cannot use has no other spelling.
    }
  }
  const patterns = [...spellings]
    .filter((root) => root !== '')
    .sort((left, right) => right.length - left.length)
    .map((root) => {
      const literal = root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`${PATH_BEGINS}${literal}${HOME_ENDS}`, 'g');
    });
  return (text) => patterns.reduce((out, pattern) => out.replace(pattern, '~'), text);
}

/**
 * Strikes out every value that no result may hold, as it is and as one line spells it: a result
 * is put on one line before it is struck for the last time. The longest goes first, so that a
 * value that begins with another one is struck whole.
 */
function strikeFor(values: readonly unknown[]): (text: string) => string {
  const texts = values.filter((value): value is string => typeof value === 'string');
  const struck = [...new Set(texts.flatMap((value) => [value, oneLine(value)]))]
    .filter((value) => value.length >= SHORTEST_STRUCK)
    .sort((left, right) => right.length - left.length);
  return (text) => struck.reduce((out, value) => out.replaceAll(value, STRUCK), text);
}

// ----------------------------------------------------------------------------- the machine

/**
 * What the checks of one run share: what the run was given, and what an earlier check read for
 * the later ones.
 */
type Machine = {
  deps: DoctorDeps;
  config?: Config;
  /**
   * The chat services of the machine, once the check of the configuration found which ones it
   * names. A run that found none takes the machine for one of Slack (`servicesOf`).
   */
  chats?: readonly ChatServiceName[];
  /**
   * Whether nothing stands where `config.json` goes, once the check of the configuration found
   * that: `init` sets such a machine up, and no other.
   */
  absent?: boolean;
  /** The two tokens of `slack.env`, once they have their shapes. */
  tokens?: { bot: string; app: string };
  /** The token of `discord.env`, once it is one the daemon sends. */
  discordToken?: string;
  /**
   * This machine's clock minus Discord's, in milliseconds, as the first answer of Discord in
   * this run told it.
   */
  discordSkewMs?: number;
  /** The content of `agent.env`, once an agent environment was built from it. */
  agentSecrets?: Record<string, string>;
  /** What the service manager said. */
  service?: ServiceStatus;
  /** The record of the daemon as the check `health` read it, once it has: `read` is undefined where there is none. */
  daemon?: { read: Health | undefined };
  /**
   * What no result may hold, collected as it is read: every secret of a secrets file, and the
   * identifiers of the workspace and of its people. A result is written from names, counts and
   * codes alone; this list is the last line behind that, for text a dependency hands over.
   */
  struck: unknown[];
};

const QUIET: Logger = { info: () => {}, warn: () => {}, error: () => {} };

/** The agents this version runs: the ones `startApp` has a driver for. */
const AGENTS_RUN: readonly AgentKind[] = ['claude'];

/** The configuration a check was promised by the table. */
function configOf(machine: Machine): Config {
  if (machine.config === undefined) throw new Error('the configuration was not read');
  return machine.config;
}

function configFile(machine: Machine, name: string): string {
  return join(bridgePaths(machine.deps.home).configDir, name);
}

/** The chat services of a machine: one at the least. */
type Chats = readonly [ChatServiceName, ...ChatServiceName[]];

/** What a run takes a machine for whose configuration names no chat service: one of Slack. */
const SLACK_ALONE: Chats = Object.freeze(['slack'] as const);

/**
 * The chat services whose rows a run reports and whose names it says: the ones the check of the
 * configuration found, and Slack alone where it found none.
 */
function servicesOf(machine: Machine): Chats {
  const [first, ...others] = machine.chats ?? [];
  return first === undefined ? SLACK_ALONE : [first, ...others];
}

/**
 * Whether a hint may name `init`, the command without an option ("The hints that name `init`"
 * in the header): where nothing stands in the place of `config.json`, it sets the machine up
 * and writes the secrets files with it. On a machine that is set up it does nothing a hint
 * could say: on one of Slack, alone or beside Discord, it changes nothing, and on one of
 * Discord alone it adds Slack. And where `config.json` is there and cannot be read as a
 * configuration, no form of `init` changes anything (`init.ts`).
 */
function initSetsUp(machine: Machine): boolean {
  return machine.absent === true;
}

/**
 * Text a file or a dependency handed over, as a result quotes it: without what the run has read
 * so far that no result may hold, on one line, cut to `max`.
 */
function quoted(machine: Machine, text: unknown, max: number): string {
  return shown(text, max, strikeFor(machine.struck));
}

// ----------------------------------------------------------------------------- node

function checkNode({ deps }: Machine): Outcome {
  const version: unknown = deps.nodeVersion;
  const major = typeof version === 'string' ? /^v?(\d{1,6})(?:\.|$)/.exec(version)?.[1] : undefined;
  const hint = `Node ${MIN_NODE_MAJOR} 이상을 설치해 주세요.`;
  if (major === undefined) return fail('Node 버전을 알 수 없습니다.', hint);
  if (Number(major) < MIN_NODE_MAJOR) {
    return fail(`Node ${word(version)}에서는 브리지를 실행할 수 없습니다.`, hint);
  }
  return ok(`Node ${word(version)}`);
}

// ----------------------------------------------------------------------------- config

function checkConfig(machine: Machine): Outcome {
  const { home } = machine.deps;
  const file = configFile(machine, 'config.json');
  let config: Config;
  try {
    config = readConfigFile(file, { home }, CHAT_SERVICES);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    // A configuration that breaks a rule still says which chat services the machine is meant for.
    machine.chats = chatServicesOfFile(file);
    // Whether nothing is there, the judgement `init` decides by tells: it sets such a machine up.
    machine.absent = configFound(file, { home }).is === 'absent';
    return unusableConfig(machine, error, file);
  }
  machine.config = config;
  machine.chats = chatServicesOf(config);
  if ('discord' in config) {
    const { guildId, channelId, ownerUserId, applicationId } = config.discord;
    machine.struck.push(guildId, channelId, ownerUserId, applicationId);
  }
  if ('slack' in config) {
    machine.struck.push(config.slack.teamId, config.slack.ownerUserId, config.slack.logChannelId);
  }
  return ok(file);
}

/** Why the configuration cannot be used: the file itself, or every key the reader names. */
function unusableConfig(machine: Machine, error: ConfigError, file: string): Outcome {
  const [first] = error.issues;
  if (error.issues.length === 1 && first?.key === '(file)') {
    const code = /^cannot be read \(([A-Za-z0-9_]+)\)$/.exec(first.message)?.[1];
    if (code === 'ENOENT' && machine.absent === true) {
      return fail('config.json 파일이 없습니다.', 'init 명령으로 이 머신을 설정해 주세요.');
    }
    // No file was found and something stands there: a link that leads nowhere, which is no
    // regular file. No form of `init` sets a machine up over it.
    if (code === 'ENOENT' || first.message === 'is not a regular file') {
      return fail(
        'config.json 자리에 일반 파일이 아닌 것이 있습니다.',
        `${file} 경로를 비우고 파일로 다시 만들어 주세요.`,
      );
    }
    if (code !== undefined) {
      return fail(
        `config.json 파일을 읽을 수 없습니다 (${code}).`,
        `${file} 파일의 소유자와 권한을 확인해 주세요.`,
      );
    }
    const place = /^is not valid JSON(?: \(line (\d+) column (\d+)\))?$/.exec(first.message);
    if (place !== null) {
      const where = place[1] === undefined ? '' : ` (${place[1]}번째 줄 ${place[2]}번째 칸)`;
      return fail(`config.json 파일이 올바른 JSON이 아닙니다${where}.`, `${file} 파일을 고쳐 주세요.`);
    }
  }
  const issues = error.issues.map(
    (issue) => `${quoted(machine, issue.key, 200)}: ${quoted(machine, issue.message, 300)}`,
  );
  return fail(
    `설정에 문제가 ${issues.length}건 있습니다. ${issues.join('; ')}`,
    `${file} 파일에서 위 항목을 고쳐 주세요.`,
  );
}

// ----------------------------------------------------------------------------- secrets files

type SecretsRead = { ok: true; values: Record<string, string> } | { ok: false; outcome: Outcome };

/** What `loadSecrets` says about a line it cannot read, and how a result words it. */
const LINE_PROBLEMS: readonly (readonly [RegExp, string])[] = [
  [/^expected KEY=VALUE$/, 'KEY=VALUE 형식이 아닙니다'],
  [/^the quote is not closed$/, '따옴표가 닫히지 않았습니다'],
  [/^nothing may come after the closing quote/, '닫는 따옴표 뒤에 글자가 있습니다'],
  [/^a value with spaces must be quoted/, '공백이 있는 값은 따옴표로 감싸야 합니다'],
  [/ is set twice$/, '같은 이름이 두 번 나옵니다'],
];

/**
 * Read a secrets file as the daemon does. The secrets it holds (`secretValues`) are struck out of
 * every result from here on; what it holds that is no secret is left in the words of a result.
 * @param missing What to do about a file that is not there, where the hint may not name `init`.
 */
function readSecrets(machine: Machine, file: string, missing?: string): SecretsRead {
  let values: Record<string, string>;
  try {
    values = loadSecrets(file);
  } catch (error) {
    return { ok: false, outcome: unreadableSecrets(error, file, missing) };
  }
  machine.struck.push(...secretValues(values));
  return { ok: true, values };
}

/**
 * Why a secrets file cannot be read, in the reader's own terms: the system's code, the mode, or
 * the number of the line and the kind of mistake. Nothing of the message itself is passed on, not
 * even the name a line sets twice: a line that holds only a key can read like `KEY=`.
 * @param missing The hint for a file that is not there; the one that names `init` by default.
 * @throws what was thrown, when it is nothing the reader is known to say.
 */
function unreadableSecrets(error: unknown, file: string, missing?: string): Outcome {
  const name = basename(file);
  // The path is taken out first, so that no part of it is read as a part of the message.
  const said = error instanceof Error ? error.message.replaceAll(file, '(file)') : '';
  const code = /^cannot open secrets file \(file\): ([A-Za-z0-9_]+)$/.exec(said)?.[1];
  if (code === 'ENOENT') {
    return fail(
      `${name} 파일이 없습니다.`,
      missing ?? `init 명령을 실행하거나 ${file} 파일을 만들어 주세요.`,
    );
  }
  if (code !== undefined) {
    return fail(`${name} 파일을 열 수 없습니다 (${code}).`, `${file} 파일의 소유자와 권한을 확인해 주세요.`);
  }
  if (said === 'secrets file (file) is not a regular file') {
    return fail(
      `${name} 자리에 일반 파일이 아닌 것이 있습니다.`,
      `${file} 경로를 비우고 파일로 다시 만들어 주세요.`,
    );
  }
  const mode = /^secrets file \(file\) has mode (\d{3,4});/.exec(said)?.[1];
  if (mode !== undefined) {
    return fail(
      `${name} 파일에 소유자가 아닌 계정도 접근할 수 있습니다 (권한 ${mode}).`,
      `chmod 600 ${file} 명령을 실행해 주세요.`,
    );
  }
  const line = /^secrets file \(file\) line (\d+): (.*)$/s.exec(said);
  if (line !== null) {
    const problem =
      LINE_PROBLEMS.find(([pattern]) => pattern.test(line[2] ?? ''))?.[1] ?? '읽을 수 없는 줄입니다';
    return fail(
      `${name} 파일의 ${line[1]}번째 줄: ${problem}.`,
      `${file} 파일을 한 줄에 KEY=VALUE 하나씩 적도록 고쳐 주세요.`,
    );
  }
  throw error;
}

function tokenProblem(name: string, value: string | undefined, shape: 'bot' | 'app', what: string): string[] {
  if (value === undefined || value === '') return [`${name} 값이 없습니다.`];
  return tokenShape(value) === shape ? [] : [`${name} 값이 ${what} 모양이 아닙니다.`];
}

function checkSlackSecrets(machine: Machine): Outcome {
  const file = configFile(machine, 'slack.env');
  // Where a hint may not name `init`, it says what to put into the file.
  const read = readSecrets(
    machine,
    file,
    initSetsUp(machine)
      ? undefined
      : `${file} 파일을 만들고 두 토큰을 넣어 주세요 (받는 방법: docs/setup-slack-app.md).`,
  );
  if (!read.ok) return read.outcome;
  const bot = read.values.SLACK_BOT_TOKEN;
  const app = read.values.SLACK_APP_TOKEN;
  const problems = [
    ...tokenProblem('SLACK_BOT_TOKEN', bot, 'bot', '봇 토큰(xoxb-)'),
    ...tokenProblem('SLACK_APP_TOKEN', app, 'app', '앱 토큰(xapp-)'),
  ];
  if (problems.length > 0 || bot === undefined || app === undefined) {
    return fail(
      problems.join(' '),
      `${file} 파일에 두 토큰을 다시 넣어 주세요 (받는 방법: docs/setup-slack-app.md).`,
    );
  }
  machine.tokens = { bot, app };
  return ok(file);
}

/**
 * The row of `discord.env`, in the manner of the row of `slack.env`: the file is read as the
 * daemon reads it and holds the one variable of the bot's token. Discord issues a token without
 * a prefix to know it by, so what can be said of its value without asking Discord is that it is
 * there and is one the adapter of the daemon sends (`isSendableToken`): visible ASCII characters
 * alone. White space, a character nobody sees that a paste brought along and a letter of another
 * script make a value the daemon refuses as no token before it asks Discord anything, so the
 * row fails for exactly those. No hint of this row names `init`, as no hint of such a machine
 * does: its hints say what to put into the file.
 */
function checkDiscordSecrets(machine: Machine): Outcome {
  const file = configFile(machine, SECRETS_FILES.discord);
  const put = `${file} 파일에 ${DISCORD_BOT_TOKEN}=<봇 토큰> 한 줄을 넣어 주세요.`;
  const read = readSecrets(
    machine,
    file,
    `${file} 파일을 만들고 ${DISCORD_BOT_TOKEN}=<봇 토큰> 한 줄을 넣어 주세요.`,
  );
  if (!read.ok) return read.outcome;
  const token = read.values[DISCORD_BOT_TOKEN];
  if (token === undefined || token === '') return fail(`${DISCORD_BOT_TOKEN} 값이 없습니다.`, put);
  if (!isSendableToken(token)) {
    return fail(
      `${DISCORD_BOT_TOKEN} 값에 공백이나 보이지 않는 문자, 또는 토큰에 쓰이지 않는 문자가 섞여 있습니다.`,
      put,
    );
  }
  machine.discordToken = token;
  return ok(file);
}

/** The variables of `agent.env` that carry a credential of Amazon Bedrock. */
const BEDROCK_CREDENTIALS: readonly string[] = [
  'AWS_BEARER_TOKEN_BEDROCK',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
];

/** Whether an agent environment names a credential of Amazon Bedrock. An empty value names none. */
function namesBedrockCredential(env: Readonly<Record<string, string>>): boolean {
  const set = (name: string): boolean => typeof env[name] === 'string' && env[name] !== '';
  return set('AWS_BEARER_TOKEN_BEDROCK') || (set('AWS_ACCESS_KEY_ID') && set('AWS_SECRET_ACCESS_KEY'));
}

/**
 * Why no agent environment is built from `agent.env`, in the builder's own terms: the names of
 * the variables it refuses, which are names the bridge knows, never a value.
 * @throws what was thrown, when it is nothing the builder is known to say.
 */
function refusedEnvironment(error: unknown, file: string): Outcome {
  const hint = `${file} 파일에서 그 줄을 지워 주세요.`;
  const said = error instanceof Error ? error.message : '';
  const kept = /^refusing to pass ([A-Z][A-Z0-9_]{0,63}) to an agent process$/.exec(said)?.[1];
  if (kept !== undefined) return fail(`agent.env 파일의 ${kept} 변수는 에이전트에 넘길 수 없습니다.`, hint);
  const others =
    /^agent environment carries non-Bedrock credentials: ([A-Z][A-Z0-9_]*(?:, [A-Z][A-Z0-9_]*)*)$/.exec(
      said,
    )?.[1];
  if (others !== undefined) {
    return fail(`agent.env 파일에 Bedrock이 아닌 모델 서비스의 자격증명이 있습니다: ${others}`, hint);
  }
  throw error;
}

function checkAgentSecrets(machine: Machine): Outcome {
  const config = configOf(machine);
  const file = configFile(machine, 'agent.env');
  // The row is of a machine whose configuration was read, where `init` sets nothing up: the
  // hint for a file that is not there says what to do with the file and no more.
  const read = readSecrets(machine, file, `${file} 파일을 만들어 주세요.`);
  if (!read.ok) return read.outcome;
  let credential = true;
  for (const agent of AGENTS_RUN) {
    const settings = Object.hasOwn(config.agents, agent) ? config.agents[agent] : undefined;
    if (settings === undefined) continue;
    try {
      const env = agentEnvironment(machine.deps.base, agent, settings.region, read.values);
      credential &&= namesBedrockCredential(env);
    } catch (error) {
      return refusedEnvironment(error, file);
    }
  }
  machine.agentSecrets = read.values;
  // A credential that holds what no credential is written in works in no agent, and nothing
  // shows why: a turn fails at the model service. The variable is named, never its value.
  const unwritten = BEDROCK_CREDENTIALS.find((name) => {
    const value = read.values[name];
    return typeof value === 'string' && value !== '' && !isCredentialText(value);
  });
  if (unwritten !== undefined) {
    return fail(
      `agent.env 파일의 ${unwritten} 값에 공백이나 보이지 않는 문자, 또는 키에 쓰이지 않는 문자가 섞여 있습니다.`,
      `${file} 파일의 그 줄을 고쳐 주세요.`,
    );
  }
  if (credential) return ok(file);
  return warn(
    'agent.env 파일에 Bedrock 자격증명이 없습니다.',
    `이 머신이 자격증명을 다른 방법으로 얻지 않는다면 ${file} 파일에 AWS_BEARER_TOKEN_BEDROCK을 넣어 주세요.`,
  );
}

// ----------------------------------------------------------------------------- state

/** Why the daemon could not start from the state file, without a word of the file. */
function unusableState(error: StateFileError, stateDir: string): Outcome {
  const prefix = `state file ${error.file} `;
  const problem = error.message.startsWith(prefix) ? error.message.slice(prefix.length) : '';
  const restore = '백업을 복원하거나 state.json 파일을 다른 곳으로 옮겨 주세요.';
  if (problem.startsWith('cannot be read')) {
    return fail(
      `state.json 파일을 읽을 수 없습니다 (${errorCode(error.cause)}).`,
      `${stateDir} 디렉터리와 그 안 파일의 소유자와 권한을 확인해 주세요.`,
    );
  }
  if (problem === 'is not a regular file') {
    return fail(
      'state.json 자리에 일반 파일이 아닌 것이 있습니다.',
      `${join(stateDir, 'state.json')} 경로를 비워 주세요.`,
    );
  }
  if (problem.startsWith('is not valid JSON')) {
    return fail('state.json 파일이 올바른 JSON이 아닙니다.', restore);
  }
  if (problem.startsWith('was written by a newer version')) {
    return fail(
      'state.json 파일은 더 새로운 버전의 브리지가 쓴 것입니다.',
      '그 버전 이상의 브리지를 배포해 주세요.',
    );
  }
  return fail('state.json 파일의 내용을 이 버전이 읽을 수 없습니다.', restore);
}

function checkState({ deps }: Machine): Outcome {
  const { stateDir } = bridgePaths(deps.home);
  let entry: ReturnType<typeof statSync> | undefined;
  try {
    entry = statSync(stateDir);
  } catch (error) {
    // Absent is fine: the daemon makes the directory. Anything else stands in its way.
    if (errorCode(error) !== 'ENOENT') {
      return fail(
        `상태 디렉터리를 확인할 수 없습니다 (${errorCode(error)}).`,
        `${stateDir} 경로를 확인해 주세요.`,
      );
    }
  }
  if (entry !== undefined) {
    if (!entry.isDirectory()) {
      return fail('상태 디렉터리 자리에 디렉터리가 아닌 것이 있습니다.', `${stateDir} 경로를 비워 주세요.`);
    }
    const mode = Number(entry.mode) & 0o777;
    if ((mode & 0o077) !== 0) {
      return fail(
        `상태 디렉터리에 소유자가 아닌 계정도 들어갈 수 있습니다 (권한 ${mode.toString(8).padStart(3, '0')}).`,
        `chmod 700 ${stateDir} 명령을 실행해 주세요.`,
      );
    }
  }
  let summary: StateSummary;
  try {
    summary = inspectStateFile(join(stateDir, 'state.json'));
  } catch (error) {
    if (error instanceof StateFileError) return unusableState(error, stateDir);
    throw error;
  }
  if (!summary.exists) return ok('저장된 상태가 아직 없습니다.');
  const sessions = Object.values(summary.sessions).reduce((sum, count) => sum + (count ?? 0), 0);
  return ok(`세션 ${sessions}개, 답을 기다리는 승인 ${summary.pendingApprovals}건`);
}

// ----------------------------------------------------------------------------- projects

/** Why a project cannot be worked in; undefined when it opens and its directory can be listed. */
function projectProblem(projects: ReturnType<typeof createProjects>, alias: string): string | undefined {
  let cwd: string;
  try {
    cwd = projects.open(alias).cwd;
  } catch (error) {
    return error instanceof LaunchError ? error.message : `열 수 없습니다 (${errorName(error)}).`;
  }
  try {
    opendirSync(cwd).closeSync();
  } catch (error) {
    return `디렉터리의 내용을 읽을 수 없습니다 (${errorCode(error)}).`;
  }
  return undefined;
}

function checkProjects(machine: Machine): Outcome {
  const { home, base } = machine.deps;
  const launch: LaunchDeps = {
    config: configOf(machine),
    env: { home },
    io: createPathIo({ home }),
    base,
    agentSecrets: machine.agentSecrets ?? {},
    logger: QUIET,
  };
  const projects = createProjects(launch);
  const problems = projects.aliases.flatMap((alias) => {
    const reason = projectProblem(projects, alias);
    return reason === undefined ? [] : [`${alias}: ${reason}`];
  });
  if (problems.length > 0) {
    // For a directory that was moved the hint names `project move`, which keeps every setting of
    // the project: removing the project and adding it again would drop them.
    return fail(
      problems.join(' '),
      'project list로 이유를 확인해 주세요. 디렉터리를 옮겼다면 project move <별칭> <디렉터리>를 실행하고' +
        '(프로젝트의 설정은 그대로 남습니다), 더 쓰지 않는 등록이라면 project remove <별칭>으로 지워 주세요.',
    );
  }
  return ok(`${projects.aliases.length}개: ${projects.aliases.join(', ')}`);
}

// ----------------------------------------------------------------------------- agent binary

const REINSTALL = '저장소에서 npm ci를 실행해 고정된 버전을 다시 설치해 주세요.';

/** Whether what a binary reports names a version as a whole: 2.1.33 is not found in 2.1.336. */
function namesVersion(reported: string, version: string): boolean {
  const literal = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![0-9A-Za-z.+-])${literal}(?![0-9A-Za-z+-]|\\.[0-9A-Za-z])`).test(reported);
}

async function checkClaudeBinary(machine: Machine): Promise<Outcome> {
  const { deps, config } = machine;
  if (
    config !== undefined &&
    (!Object.hasOwn(config.agents, 'claude') || config.agents.claude === undefined)
  ) {
    return skip('설정에 claude 에이전트가 없습니다.');
  }
  let reported: unknown;
  let pinned: unknown;
  try {
    // Asked with the machine's base variables alone: a version needs no credential.
    const binary = deps.agentVersion('claude', buildChildEnv(deps.base));
    pinned = binary.pinned;
    reported = await binary.reported();
  } catch (error) {
    return fail(`고정된 Claude 바이너리가 실행되지 않습니다 (${errorCode(error)}).`, REINSTALL);
  }
  if (typeof reported !== 'string') throw new TypeError('the binary reported no text');
  const version = typeof pinned === 'string' ? pinned.trim() : '';
  if (version !== '' && namesVersion(reported, version)) return ok(`버전 ${word(version)}`);
  return warn(
    `고정된 버전은 ${word(version)}인데 바이너리는 "${quoted(machine, reported, 60)}"라고 답합니다.`,
    REINSTALL,
  );
}

// ----------------------------------------------------------------------------- sandbox

const SANDBOX_HINTS: Readonly<Record<string, string>> = {
  darwin: '/usr/bin/sandbox-exec이 실행되는지 확인해 주세요.',
  linux:
    'bubblewrap과 socat이 설치되어 있는지 확인하고, docs/linux.md에서 이 배포판의 준비 사항을 따라 주세요.',
};

async function checkSandbox(machine: Machine): Promise<Outcome> {
  const { deps } = machine;
  const check = await deps.sandbox(deps.base.path);
  if (check.ok === true) return ok();
  if (check.ok !== false) throw new TypeError('the sandbox check has an unknown shape');
  const platform = String(deps.platform);
  return fail(
    `샌드박스가 동작하지 않습니다: ${quoted(machine, check.reason, 300) || '이유를 알 수 없습니다'}`,
    Object.hasOwn(SANDBOX_HINTS, platform)
      ? SANDBOX_HINTS[platform]
      : '브리지는 macOS와 Linux에서만 에이전트를 실행합니다.',
  );
}

// ----------------------------------------------------------------------------- service and daemon

/** Whether a regular file is at that path. The system is asked, and nothing is opened. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * What the installed definition of the service runs, read from the definition of the platform's
 * service manager: the unit of systemd on Linux, the property list of launchd everywhere else.
 * Undefined where no service is installed.
 */
function installedOn(deps: DoctorDeps): InstalledProgram | undefined {
  const read = deps.platform === 'linux' ? installedUnit : installedProgram;
  return read(deps.home, DEFAULT_SERVICE_LABEL);
}

/**
 * The command that turns lingering on, as a hint names it: the text the run was handed, on one
 * line. Undefined where the run was handed none.
 */
function lingerCommandOf(machine: Machine): string | undefined {
  const command = quoted(machine, machine.deps.service?.linger?.command, 120);
  return command === '' ? undefined : command;
}

/**
 * What the service check says of a user manager that cannot be reached, as the systemd adapter
 * says it in a field of its error: nothing is known of the service, and the hint says how the
 * manager comes up. Undefined for any other error.
 */
function managerUnreachable(machine: Machine, error: unknown): Outcome | undefined {
  let unreachable = false;
  try {
    unreachable = error instanceof SystemdError && error.unreachable === true;
  } catch {
    unreachable = false;
  }
  if (!unreachable) return undefined;
  const command = lingerCommandOf(machine);
  return warn(
    '이 계정의 systemd 사용자 관리자에 연결하지 못해 서비스 상태를 알 수 없습니다.',
    command === undefined
      ? '이 계정으로 직접 로그인한 뒤(su나 sudo로 들어온 셸은 세션이 아닙니다) 다시 실행해 주세요.'
      : `이 계정으로 직접 로그인하거나(su나 sudo로 들어온 셸은 세션이 아닙니다) lingering을 켠 뒤 다시 실행해 주세요: ${command}`,
  );
}

/**
 * What is wrong with the installed definition of the service: nothing can be started from it.
 * The Node binary it names is not there as a program, or, looked at after that, the file it
 * runs is not there. Undefined when both are there, and when the service is not installed. The
 * binary counts as there only when that is plainly said.
 * @param program What the installed definition runs; undefined when the service is not installed.
 */
function definitionProblem(deps: DoctorDeps, program: InstalledProgram | undefined): Outcome | undefined {
  if (program === undefined) return undefined;
  // An install needs a release to install from, and a deploy is refused while such a service is
  // installed: without a registered release the service has to go first. The command line names
  // the same way out for the same machine (`service start`, `service restart`, `deploy`).
  const installAgain =
    readRelease(join(bridgePaths(deps.home).installDir, 'current')) === undefined
      ? 'service uninstall로 서비스를 제거하고 배포한 뒤 service install을 실행해 주세요.'
      : 'service install을 다시 실행해 주세요.';
  if (deps.isProgram(program.node) !== true) {
    return fail('서비스 정의에 적힌 Node 실행 파일이 없습니다.', installAgain);
  }
  if (isFile(program.entry)) return undefined;
  // The release link is what a deploy points at a release: without a current release it leads nowhere.
  if (program.entry === join(bridgePaths(deps.home).installDir, 'current', 'src', 'cli.ts')) {
    return fail('서비스가 실행할 현재 릴리스가 없습니다.', 'deploy로 릴리스를 만들어 주세요.');
  }
  return fail('서비스 정의에 적힌 프로그램 파일이 없습니다.', installAgain);
}

/**
 * What a runner answers for a program it could not start because it is not there, as a shell
 * does. The systemd adapter names it as the exit code of `systemctl`.
 */
const NOT_THERE = 127;

/**
 * Whether the error says that `systemctl` could not be started: the machine is a Linux without
 * systemd, which has no service manager the bridge knows. The systemd adapter says it in the
 * fields of its error: the verb the service is asked about with, and that exit code.
 */
function managerMissing(error: unknown): boolean {
  try {
    return error instanceof SystemdError && error.verb === 'show' && error.code === NOT_THERE;
  } catch {
    return false;
  }
}

async function checkService(machine: Machine): Promise<Outcome> {
  const { deps } = machine;
  if (deps.service == null) throw new Error('no service was given');
  let status: ServiceStatus;
  try {
    status = await deps.service.status();
  } catch (error) {
    // As where the run was given no service: there is no service manager to ask about one.
    if (managerMissing(error)) return skip(NOT_GIVEN.service);
    const unreachable = managerUnreachable(machine, error);
    if (unreachable === undefined) throw error;
    // The definition is what the next start runs, also where nobody can say how the service stands.
    return definitionProblem(deps, installedOn(deps)) ?? unreachable;
  }
  if (status.loaded === false) {
    machine.service = status;
    const program = installedOn(deps);
    return (
      definitionProblem(deps, program) ??
      // An installed service is registered and not up, and is loaded again from its definition;
      // without a definition none is registered, and there is nothing to load.
      (program === undefined
        ? warn(
            '서비스가 등록되어 있지 않습니다.',
            '먼저 deploy로 릴리스를 만들고, 그다음 service install로 서비스를 등록해 시작해 주세요.',
          )
        : warn('서비스가 올라와 있지 않습니다.', 'service start로 서비스를 시작해 주세요.'))
    );
  }
  if (status.loaded !== true || typeof status.running !== 'boolean') {
    throw new TypeError('the service status has an unknown shape');
  }
  machine.service = status;
  // Before what the service manager says: the definition is what the next start runs, also of a
  // daemon that runs.
  const broken = definitionProblem(deps, installedOn(deps));
  if (broken !== undefined) return broken;
  if (status.running) {
    return ok(Number.isSafeInteger(status.pid) ? `실행 중 (pid ${status.pid})` : '실행 중');
  }
  const exit = Number.isSafeInteger(status.lastExitCode) ? ` (마지막 종료 코드 ${status.lastExitCode})` : '';
  return fail(
    `서비스가 등록되어 있지만 실행 중이 아닙니다${exit}.`,
    `${join(bridgePaths(deps.home).stateDir, 'logs')} 디렉터리의 로그를 확인한 뒤 service restart를 실행해 주세요.`,
  );
}

/**
 * The check of Linux alone: whether the user manager of the account starts the service when the
 * machine boots, which it does where lingering is on. Without lingering the bridge starts with
 * the first login of the account and stops with its last logout. A machine without a service
 * has nothing to start at boot.
 */
async function checkBoot(machine: Machine): Promise<Outcome> {
  const { deps } = machine;
  const linger = deps.service?.linger;
  if (linger == null) throw new TypeError('no lingering was given');
  if (installedOn(deps) === undefined) return skip('서비스가 설치되어 있지 않아 건너뜁니다.');
  const on: unknown = await linger.on();
  if (on === true) return ok('lingering이 켜져 있어 부팅할 때 시작합니다.');
  const command = lingerCommandOf(machine);
  const hint =
    command === undefined
      ? '부팅할 때 시작하게 하려면 이 계정의 lingering을 켜 주세요.'
      : `부팅할 때 시작하게 하려면 다음 명령을 한 번 실행해 주세요: ${command}`;
  // Only a plain no says that lingering is off: anything else is a logind that did not say.
  return on === false
    ? warn(
        'lingering이 꺼져 있어 브리지가 부팅할 때가 아니라 이 계정이 로그인할 때 시작하고 로그아웃하면 멈춥니다.',
        hint,
      )
    : warn(
        'lingering이 켜져 있는지 확인하지 못했습니다. 꺼져 있다면 브리지는 부팅할 때 시작하지 않습니다.',
        hint,
      );
}

/**
 * What a hint of the health check says in the place of its words about the service, where those
 * would not be true: on Linux without an installed service, the order of a first installation
 * and the command that runs the bridge by hand. Undefined everywhere else.
 */
function bringUpHint(deps: DoctorDeps): string | undefined {
  if (deps.platform !== 'linux' || installedOn(deps) !== undefined) return undefined;
  return 'deploy로 릴리스를 만든 다음 service install로 서비스를 등록해 시작해 주세요. 직접 실행하려면 node src/cli.ts run을 쓰면 됩니다.';
}

/**
 * How the health check names a chat service of the machine: as what the daemon's connection is
 * with, as what the daemon is connected to, as what allows or refuses something, and by its
 * name alone.
 */
const CONNECTION: Readonly<
  Record<ChatServiceName, { with: string; to: string; subject: string; name: string }>
> = {
  slack: { with: 'Slack과', to: 'Slack에', subject: 'Slack이', name: 'Slack' },
  discord: { with: 'Discord와', to: 'Discord에', subject: 'Discord가', name: 'Discord' },
};

/** What a connection is with where the record does not tell which chat service it was of. */
const WITH_A_CHAT_SERVICE = '채팅 서비스와';

/** A time of the health file as the owner reads it: the date and the time of day of this machine. */
function shownTime(time: string): string | undefined {
  const at = new Date(Date.parse(time));
  if (Number.isNaN(at.getTime())) return undefined;
  const two = (part: number): string => String(part).padStart(2, '0');
  const date = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
  return `${date} ${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`;
}

/**
 * What a daemon that is not connected waits for, where its record says so: the sentence that
 * says it, and what to do meanwhile. Undefined for a record that names no wait.
 */
function waitOf(
  chat: ChatServiceName,
  why: HealthWhy | undefined,
): { sentence: string; hint: string } | undefined {
  if (why?.kind === 'unreachable') {
    return {
      sentence: `${CONNECTION[chat].to} 연결하지 못해 계속 다시 시도하고 있습니다.`,
      hint: '데몬이 스스로 다시 시도하니 네트워크를 확인해 주세요.',
    };
  }
  if (why?.kind !== 'session_starts') return undefined;
  const few = `${CONNECTION[chat].subject} 하루에 허용하는 세션 시작 횟수가 얼마 남지 않아`;
  const until = shownTime(why.until);
  return until === undefined
    ? { sentence: `${few} 기다렸다가 연결합니다.`, hint: '잠시 뒤 다시 실행해 주세요.' }
    : {
        sentence: `${few} ${until}까지 기다렸다가 연결합니다.`,
        hint: '그 시각이 지난 뒤 다시 실행해 주세요.',
      };
}

/** Said behind what to repair where the daemon connects by itself once that is done. */
const THEN_IT_CONNECTS = '고친 뒤 데몬이 다시 시작되면 연결됩니다.';

/**
 * What became of the daemon over a connection that failed, and what comes next: the parts of a
 * detail and of a hint that differ between a daemon that stopped over it and a daemon of
 * several chat services that goes on without the one that failed.
 */
type Sequel = {
  /** What became of the daemon over it: the end of a detail, without its full stop. */
  became: string;
  /** Said behind what to repair: what brings the connection back once that is done. */
  mended: string;
  /**
   * The same behind a repair that may be one of `config.json`, which a daemon reads at its
   * start alone.
   */
  mendedInConfig: string;
  /** Said where nothing is to be repaired and another start may work: what makes one. */
  again: string;
  /**
   * How the sentence begins that says what it means when the connection ends for the same
   * reason once more: what becomes of the daemon over it then, as a condition. A daemon that
   * goes on without the chat service does not stop over it a second time either.
   */
  ifAgain: string;
  /** Said behind a hint that only points to the log: what comes next, or nothing. */
  beside: string;
};

/** The condition of a chat service, or of a start, that fails once more for the reason it failed for. */
const IF_IT_FAILS_AGAIN = '같은 이유로 또 실패하면';

/** The daemon stopped over it, or could not start: it is started again, by the service manager or by a person. */
const DAEMON_STOPPED: Sequel = {
  became: '데몬이 멈췄습니다',
  mended: THEN_IT_CONNECTS,
  mendedInConfig: THEN_IT_CONNECTS,
  again: '데몬을 다시 시작해 주세요.',
  ifAgain: '같은 이유로 또 멈추면',
  beside: '',
};

/** Said of a chat service the daemon goes on without and tries again by itself. */
const TRIES_AGAIN = '데몬이 스스로 다시 연결을 시도합니다.';

/** Said of one the daemon was trying again when it wrote its record: what came of the try, a later run says. */
const TRIES_NOW = '데몬이 지금 다시 연결을 시도하고 있으니, 잠시 뒤 다시 실행해 주세요.';

/** Said behind a repair in `config.json`, where the daemon tries again by itself: a try reads no configuration. */
const CONFIG_NEEDS_RESTART = 'config.json을 고쳤다면 service restart로 데몬을 다시 시작해야 반영됩니다.';

/**
 * What comes next for a chat service a daemon of several goes on without, by what the record
 * says of the next try: the daemon tries again by itself, at the time the record names where it
 * is one that can be read, or it does not, and `service restart` starts the daemon again. A
 * time that is not after the time the record was written is no time of a try to come: the
 * daemon writes its record when a try begins, with the time it began, so the try was under way
 * then, and no time is named.
 * @param retryAt The time of the next try, as the record holds it; undefined where it names none.
 * @param writtenAt When the record was written, as the record says (`Health.updatedAt`).
 */
function goesOnWithout(chat: ChatServiceName, retryAt: string | undefined, writtenAt: string): Sequel {
  const became = `데몬이 ${CONNECTION[chat].name} 없이 돌고 있습니다`;
  if (retryAt === undefined) {
    const mended = '데몬은 스스로 다시 시도하지 않으니, 고친 뒤 service restart로 데몬을 다시 시작해 주세요.';
    const again = '데몬은 스스로 다시 시도하지 않으니, service restart로 데몬을 다시 시작해 주세요.';
    return { became, mended, mendedInConfig: mended, again, ifAgain: IF_IT_FAILS_AGAIN, beside: ` ${again}` };
  }
  const at = shownTime(retryAt);
  const underWay = Date.parse(retryAt) <= Date.parse(writtenAt);
  const toCome = at === undefined ? TRIES_AGAIN : `${TRIES_AGAIN} 다음 시도는 ${at}입니다.`;
  const tries = underWay ? TRIES_NOW : toCome;
  return {
    became,
    mended: tries,
    mendedInConfig: `${tries} ${CONFIG_NEEDS_RESTART}`,
    again: tries,
    ifAgain: IF_IT_FAILS_AGAIN,
    beside: ` ${tries}`,
  };
}

/**
 * What each reason for which the connection of Discord ends for good means for the owner: what
 * happened, and what to do about it. `file` is the secrets file of the machine, and `sequel`
 * what became of the daemon over it and what comes next.
 */
const DISCORD_ENDED: Readonly<
  Record<GatewayEndReason, (file: string, sequel: Sequel) => readonly [detail: string, hint: string]>
> = {
  token_refused: (file, { became, mended }) => [
    `Discord가 봇 토큰을 거부해 ${became}.`,
    `${file} 파일의 ${DISCORD_BOT_TOKEN}에 유효한 봇 토큰을 넣어 주세요. 새 토큰은 Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Reset Token으로 받습니다. ${mended}`,
  ],
  intents_not_allowed: (_file, { became, mended }) => [
    `Discord가 봇이 요청한 인텐트를 허용하지 않아 ${became}.`,
    `Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Message Content Intent를 켜 주세요. ${mended}`,
  ],
  close_code: (_file, { became }) => [
    `Discord가 다시 연결할 수 없다는 코드로 연결을 닫아 ${became}.`,
    '브리지를 새 버전으로 업데이트해 주세요. Discord가 이 버전의 연결 방식을 더는 받지 않습니다.',
  ],
  no_token: (file, { became, mended }) => [
    `봇 토큰을 Discord에 보낼 수 없어 ${became}.`,
    `${file} 파일의 ${DISCORD_BOT_TOKEN} 값을 확인해 주세요. ${mended}`,
  ],
  no_identity: (_file, { became, again, ifAgain }) => [
    `Discord가 봇이 누구인지 알려 주지 않아 ${became}.`,
    `${again} ${ifAgain} 브리지를 새 버전으로 업데이트해야 합니다.`,
  ],
};

/**
 * What the one reason for which the connection of Slack ends for good means for the owner: what
 * happened, and what to do about it. `file` is the secrets file of the machine.
 */
const SLACK_ENDED: Readonly<
  Record<SlackEndReason, (file: string, sequel: Sequel) => readonly [detail: string, hint: string]>
> = {
  app_token_refused: (file, { became, mended }) => [
    `Slack이 앱 토큰을 거부해 ${became}.`,
    `${file} 파일의 SLACK_APP_TOKEN에 유효한 앱 토큰을 넣고, Slack 앱이 워크스페이스에 설치되어 켜져 있는지 확인해 주세요. ${mended}`,
  ],
};

/** The word of a connection for a reason, when it is one a result may show: small letters and underscores. */
const REASON_WORD = /^[a-z][a-z_]{0,39}$/;

/** What a record says of one chat service of a machine of several, where it says anything of it. */
function saidOf(health: Health, chat: ChatServiceName): ServiceHealth | undefined {
  const { services } = health;
  return services !== undefined && Object.hasOwn(services, chat) ? services[chat] : undefined;
}

/**
 * The chat service whose connection gave the reason a record holds beside `failed`. On a machine
 * of one chat service it is that one. On a machine of several it is the one the record holds
 * the same reason with (`Health.services`), and none where the record tells of no such one.
 */
function lostService(machine: Machine, health: Health): ChatServiceName | undefined {
  const chats = servicesOf(machine);
  if (chats.length === 1) return chats[0];
  const reason = JSON.stringify(health.why);
  return chats.find((chat) => JSON.stringify(saidOf(health, chat)?.why) === reason);
}

/**
 * What the health check says of a daemon that stopped because its connection ended for good,
 * where its record says so: what happened, and what to do about it. A reason of Discord has
 * its own words where the connection was that of Discord, and so has the reason of Slack where
 * it was that of Slack. Any other is named by its word, when that is a plain one, and the hint
 * is `logs`. Undefined for a record that names no such end.
 * @param chat The chat service the connection was of, where that is known.
 * @param sequel What became of the daemon over it and what comes next: that it stopped, unless
 *   the row is one of a chat service a daemon of several goes on without.
 */
function endedOf(
  machine: Machine,
  chat: ChatServiceName | undefined,
  why: HealthWhy | undefined,
  logs: string,
  sequel: Sequel = DAEMON_STOPPED,
): { detail: string; hint: string } | undefined {
  if (why?.kind !== 'ended') return undefined;
  if (chat === 'discord' && Object.hasOwn(DISCORD_ENDED, why.reason)) {
    const said = DISCORD_ENDED[why.reason as GatewayEndReason];
    const [detail, hint] = said(configFile(machine, SECRETS_FILES.discord), sequel);
    return { detail, hint };
  }
  if (chat === 'slack' && Object.hasOwn(SLACK_ENDED, why.reason)) {
    const said = SLACK_ENDED[why.reason as SlackEndReason];
    const [detail, hint] = said(configFile(machine, SECRETS_FILES.slack), sequel);
    return { detail, hint };
  }
  const word = REASON_WORD.test(why.reason) ? ` (${why.reason})` : '';
  const withWhom = chat === undefined ? WITH_A_CHAT_SERVICE : CONNECTION[chat].with;
  return {
    detail: `${withWhom} 연결이 완전히 끝나 ${sequel.became}${word}.`,
    hint: `${logs}${sequel.beside}`,
  };
}

/** Said where a start may work the next time, and the bridge is too old for Discord where it does not. */
const againOrUpdate = ({ again }: Sequel): string =>
  `${again} ${IF_IT_FAILS_AGAIN} 브리지를 새 버전으로 업데이트해야 합니다.`;

/**
 * What each reason for which the connection of Discord refuses a start means for the owner: what
 * is wrong, and what to do about it. `token` is the secrets file of the machine and `config` its
 * configuration.
 */
const DISCORD_REFUSED: Readonly<
  Record<
    DiscordRefusalReason,
    (files: { token: string; config: string }, sequel: Sequel) => readonly [why: string, hint: string]
  >
> = {
  token_refused: ({ token }, { mended }) => [
    'Discord가 봇 토큰을 거부했습니다.',
    `${token} 파일의 ${DISCORD_BOT_TOKEN}에 유효한 봇 토큰을 넣어 주세요. 새 토큰은 Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Reset Token으로 받습니다. ${mended}`,
  ],
  no_token: ({ token }, { mended }) => [
    'Discord에 보낼 수 있는 봇 토큰이 없습니다.',
    `${token} 파일의 ${DISCORD_BOT_TOKEN} 값을 확인해 주세요. ${mended}`,
  ],
  no_bot: (_files, sequel) => ['Discord가 봇이 누구인지 알려 주지 않았습니다.', againOrUpdate(sequel)],
  no_application: (_files, sequel) => [
    'Discord가 봇이 어느 애플리케이션에 속하는지 알려 주지 않았습니다.',
    againOrUpdate(sequel),
  ],
  message_content_off: (_files, { mended }) => [
    '애플리케이션의 Message Content Intent가 꺼져 있어 봇이 메시지 내용을 읽을 수 없습니다.',
    `Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Message Content Intent를 켜 주세요. ${mended}`,
  ],
  no_machine_channel: ({ config }, { mendedInConfig }) => [
    '설정에 적힌 머신 채널이 설정에 적힌 서버의 텍스트 채널이 아니거나 봇이 볼 수 없는 채널입니다.',
    `${config} 파일의 discord.channelId와 discord.guildId를 확인하고, 봇이 그 채널을 볼 수 있게 해 주세요. ${mendedInConfig}`,
  ],
  other_bot: (_files, { again }) => [
    '게이트웨이가 알려 준 봇이나 애플리케이션이 HTTP API가 알려 준 것과 다릅니다.',
    `${again} 시작하는 동안 토큰이 바뀌었습니다.`,
  ],
  other_application: ({ token, config }, { mendedInConfig }) => [
    '봇 토큰이 설정에 적힌 애플리케이션의 것이 아닙니다.',
    `${token} 파일의 ${DISCORD_BOT_TOKEN}과 ${config} 파일의 discord.applicationId가 같은 애플리케이션을 가리키는지 확인해 주세요. ${mendedInConfig}`,
  ],
};

/**
 * What the health check says of a start that failed, where its record says that the connection
 * refused it: `first`, the words about the start that failed, and behind them what is wrong, with
 * what to do about it. A reason of Discord has its own words where the connection was that of
 * Discord. Any other is named by its word behind `first`, when that is a plain one, and the hint
 * is `logs`. The sentence of the record is not printed. Undefined for a record that names no
 * such refusal.
 * @param chat The chat service the connection was of, where that is known.
 * @param first What the row says of a start that failed, without the full stop at its end.
 * @param sequel What comes next: that the daemon is started again, unless the row is one of a
 *   chat service a daemon of several goes on without.
 */
function refusedOf(
  machine: Machine,
  chat: ChatServiceName | undefined,
  why: HealthWhy | undefined,
  first: string,
  logs: string,
  sequel: Sequel = DAEMON_STOPPED,
): { detail: string; hint: string } | undefined {
  if (why?.kind !== 'refused') return undefined;
  if (chat === 'discord' && Object.hasOwn(DISCORD_REFUSED, why.reason)) {
    const said = DISCORD_REFUSED[why.reason as DiscordRefusalReason];
    const [wrong, hint] = said(
      { token: configFile(machine, SECRETS_FILES.discord), config: configFile(machine, 'config.json') },
      sequel,
    );
    return { detail: `${first}. ${wrong}`, hint };
  }
  const word = REASON_WORD.test(why.reason) ? ` (${why.reason})` : '';
  return { detail: `${first}${word}.`, hint: `${logs}${sequel.beside}` };
}

/** What a daemon that lives and is not connected is doing, and what to do about it. */
function notConnected(
  chat: ChatServiceName,
): Readonly<Record<string, readonly [detail: string, hint: string]>> {
  return {
    starting: ['데몬이 시작하는 중입니다.', '잠시 뒤 다시 실행해 주세요.'],
    disconnected: [
      `데몬이 ${CONNECTION[chat].with} 연결이 끊긴 상태입니다.`,
      '데몬이 스스로 다시 연결하니 네트워크를 확인해 주세요.',
    ],
    stopping: ['데몬이 멈추는 중입니다.', '잠시 뒤 다시 실행해 주세요.'],
  };
}

/** What a record says of a chat service that is not connected, as the row of a machine of several words it. */
const STATE_WORDS: Readonly<Record<Exclude<HealthState, 'connected'>, string>> = {
  starting: '시작하는 중',
  disconnected: '연결 끊김',
  stopping: '멈추는 중',
  failed: '실패',
};

/**
 * What the health check says of a daemon that lives on a machine of several chat services, from
 * what its record says of each: that it is connected to all of them, or which of them it is not
 * connected to, each with what the record says of it and, beside a failure, the word of the
 * reason where that is a plain one. What mends a chat service that failed, the hint says by
 * whether the record names a next try of each.
 * @param said What the record says of each chat service of the machine, in the order of the report.
 */
function severalConnections(
  health: Health,
  said: readonly (readonly [chat: ChatServiceName, of: ServiceHealth])[],
  logs: string,
): Outcome {
  const apart = said.flatMap(([chat, { state, why }]) => {
    if (state === 'connected') return [];
    const reason = why?.kind === 'ended' || why?.kind === 'refused' ? why.reason : '';
    const named = state === 'failed' && REASON_WORD.test(reason) ? ` (${reason})` : '';
    return [{ state, text: `${CONNECTION[chat].name}: ${STATE_WORDS[state]}${named}` }];
  });
  if (apart.length === 0) {
    const all = said.map(([chat], index) => CONNECTION[chat][index === said.length - 1 ? 'to' : 'with']);
    return ok(`${all.join(' ')} 연결되어 있습니다 (pid ${health.pid}, 버전 ${word(health.version, 60)}).`);
  }
  const detail = `데몬과 연결되지 않은 채팅 서비스가 있습니다. ${apart.map(({ text }) => text).join(', ')}.`;
  const states = apart.map(({ state }) => state);
  const failed = said.filter(([, { state }]) => state === 'failed');
  if (failed.length > 0) {
    // The daemon tries a chat service that failed again by itself where its record names the
    // time of a try. One that names none is set aside until the daemon is started again.
    return failed.every(([, { retryAt }]) => retryAt !== undefined)
      ? warn(
          detail,
          `실패한 채팅 서비스는 ${TRIES_AGAIN} 원인과 다음 시도 시각은 그 채팅 서비스의 연결 항목을 확인해 주세요.`,
        )
      : warn(
          detail,
          `실패한 채팅 서비스는 원인을 고친 뒤 service restart로 데몬을 다시 시작해야 연결됩니다. 원인은 그 채팅 서비스의 항목과 ${logs}`,
        );
  }
  return states.includes('starting') || states.includes('stopping')
    ? warn(detail, '잠시 뒤 다시 실행해 주세요.')
    : warn(detail, '데몬이 스스로 다시 연결하니 네트워크를 확인해 주세요.');
}

function checkHealth(machine: Machine): Outcome {
  const { deps, service } = machine;
  const chats = servicesOf(machine);
  const { stateDir } = bridgePaths(deps.home);
  const health = readHealth(healthFile(stateDir));
  // The rows of the connections say of each chat service what this one record says of it.
  machine.daemon = { read: health };
  const bringUp = bringUpHint(deps);
  if (health === undefined) {
    return warn(
      '데몬이 남긴 상태 기록이 없습니다.',
      bringUp ?? '서비스를 등록하고 시작했는지 확인해 주세요.',
    );
  }
  // A record that says `failed`, or whose process is gone, is a failure only while the service is
  // loaded and running: a daemon is meant to be up then. Otherwise it is what an earlier daemon
  // left behind, and a machine on which nothing is meant to run has not failed.
  const serviceRuns = service?.loaded === true && service.running === true;
  const logs = `${join(stateDir, 'logs')} 디렉터리의 로그를 확인해 주세요.`;
  const start = bringUp ?? '데몬을 돌리려면 서비스를 등록하거나 시작해 주세요.';
  if (health.state === 'failed') {
    // A daemon whose connection ended for good says why: that reason, and what to do about it,
    // stand where the words about a start that failed stand.
    const lost = lostService(machine, health);
    const ended = endedOf(machine, lost, health.why, logs);
    if (ended !== undefined) {
      return serviceRuns ? fail(ended.detail, ended.hint) : warn(ended.detail, ended.hint);
    }
    // A start the connection refused says why: that stands behind the words about the start
    // that failed, and what to do about it where those words point to the log.
    const first = serviceRuns ? '데몬이 시작하지 못했다고 기록했습니다' : '데몬의 마지막 시작이 실패했습니다';
    const refused = refusedOf(machine, lost, health.why, first, logs) ?? { detail: `${first}.`, hint: logs };
    return serviceRuns ? fail(refused.detail, refused.hint) : warn(refused.detail, refused.hint);
  }
  if (deps.isAlive(health.pid) !== true) {
    const detail = `상태를 기록한 데몬(pid ${health.pid})이 실행 중이 아닙니다.`;
    return serviceRuns ? fail(detail, logs) : warn(detail, start);
  }
  // A daemon of several chat services says of each what a daemon of one says of itself, and a
  // daemon of one says nothing of that kind.
  const [chat] = chats;
  const said = chats.flatMap((each) => {
    const of = saidOf(health, each);
    return of === undefined ? [] : [[each, of] as const];
  });
  const spokenOf = health.services === undefined ? 0 : Object.keys(health.services).length;
  if (chats.length > 1 || spokenOf > 0) {
    // A record that does not speak of exactly the chat services of the configuration is that
    // of a daemon which runs with another configuration, or which knows one chat service alone.
    if (chats.length === 1 || said.length !== chats.length || spokenOf !== chats.length) {
      return warn(
        `실행 중인 데몬(pid ${health.pid})이 지금 설정과 다른 채팅 서비스 구성으로 돌고 있습니다.`,
        'service restart로 데몬을 다시 시작해 주세요. 두 채팅 서비스를 함께 쓰지 못하는 이전 버전이 돌고 있다면 먼저 이 버전을 배포해 주세요.',
      );
    }
    return severalConnections(health, said, logs);
  }
  const states = notConnected(chat);
  const waiting = Object.hasOwn(states, health.state) ? states[health.state] : undefined;
  if (waiting !== undefined) {
    // What the daemon waits for is said behind what it is doing, where its record says so.
    const wait = health.state === 'stopping' ? undefined : waitOf(chat, health.why);
    return wait === undefined
      ? warn(waiting[0], waiting[1])
      : warn(`${waiting[0]} ${wait.sentence}`, wait.hint);
  }
  return ok(
    `${CONNECTION[chat].to} 연결되어 있습니다 (pid ${health.pid}, 버전 ${word(health.version, 60)}).`,
  );
}

/** The word of the daemon for a chat service whose secrets file it cannot use (`SECRETS_UNUSABLE` of `app.ts`). */
const SECRETS_UNUSABLE = 'secrets_unusable';

/** The title of the row about the secrets file of each chat service, as a hint names it. */
const SECRETS_ROW: Readonly<Record<ChatServiceName, string>> = {
  slack: 'Slack 토큰 파일',
  discord: 'Discord 토큰 파일',
};

/**
 * What the row of a connection says of a chat service a daemon of several goes on without: why
 * it failed, where the record says why, in the words the row `health` has for a daemon of that
 * chat service alone, and what comes next (`goesOnWithout`).
 * @param writtenAt When the record was written, as the record says.
 */
function failedConnection(
  machine: Machine,
  chat: ChatServiceName,
  of: ServiceHealth,
  logs: string,
  writtenAt: string,
): Outcome {
  const sequel = goesOnWithout(chat, of.retryAt, writtenAt);
  const ended = endedOf(machine, chat, of.why, logs, sequel);
  if (ended !== undefined) return warn(ended.detail, ended.hint);
  const { name } = CONNECTION[chat];
  const first = `데몬이 ${name} 연결을 시작하지 못해 ${name} 없이 돌고 있습니다`;
  if (of.why?.kind === 'refused' && of.why.reason === SECRETS_UNUSABLE) {
    const file = configFile(machine, SECRETS_FILES[chat]);
    return warn(
      `${first}. ${file} 파일을 쓸 수 없습니다.`,
      `${file} 파일을 고쳐 주세요. 무엇이 잘못되었는지는 ${SECRETS_ROW[chat]} 항목과 로그에 있습니다. ${sequel.mended}`,
    );
  }
  const refused = refusedOf(machine, chat, of.why, first, logs, sequel) ?? {
    detail: `${first}.`,
    hint: `${logs}${sequel.beside}`,
  };
  return warn(refused.detail, refused.hint);
}

/**
 * The check of a machine of several chat services about the connection of its daemon with one
 * of them: what the record of a daemon that lives says of that chat service. See "The connection
 * with each chat service" in the header.
 */
function checkConnection(chat: ChatServiceName): (machine: Machine) => Outcome {
  return (machine) => {
    const { deps } = machine;
    const chats = servicesOf(machine);
    const { stateDir } = bridgePaths(deps.home);
    const health = machine.daemon === undefined ? readHealth(healthFile(stateDir)) : machine.daemon.read;
    if (health === undefined) return skip('데몬이 남긴 상태 기록이 없어 건너뜁니다.');
    if (health.state === 'failed' || deps.isAlive(health.pid) !== true) {
      return skip('데몬이 돌고 있지 않아 건너뜁니다.');
    }
    const of = saidOf(health, chat);
    const spokenOf = health.services === undefined ? 0 : Object.keys(health.services).length;
    if (
      of === undefined ||
      spokenOf !== chats.length ||
      chats.some((each) => saidOf(health, each) === undefined)
    ) {
      return skip('실행 중인 데몬이 지금 설정과 다른 채팅 서비스 구성으로 돌고 있어 건너뜁니다.');
    }
    if (of.state === 'connected') return ok(`${CONNECTION[chat].to} 연결되어 있습니다.`);
    const logs = `${join(stateDir, 'logs')} 디렉터리의 로그를 확인해 주세요.`;
    if (of.state === 'failed') return failedConnection(machine, chat, of, logs, health.updatedAt);
    if (of.state === 'stopping') return warn('데몬이 멈추는 중입니다.', '잠시 뒤 다시 실행해 주세요.');
    // What the daemon waits for is said behind what it is doing, where its record says so.
    const wait = waitOf(chat, of.why);
    const [detail, hint] =
      of.state === 'starting'
        ? [`데몬이 ${CONNECTION[chat].to} 연결하는 중입니다.`, '잠시 뒤 다시 실행해 주세요.']
        : [
            `데몬이 ${CONNECTION[chat].with} 연결이 끊긴 상태입니다.`,
            '데몬이 스스로 다시 연결하니 네트워크를 확인해 주세요.',
          ];
    return wait === undefined ? warn(detail, hint) : warn(`${detail} ${wait.sentence}`, wait.hint);
  };
}

// ----------------------------------------------------------------------------- slack

/** One thing found wrong with the bot token. */
type Finding = { status: 'warn' | 'fail'; detail: string; hint: string };

/** What a refusal of Slack means for a token of `slack.env`. */
function refusedToken(answer: SlackRefusal, hint: string): Outcome {
  if (answer.ok !== false) throw new TypeError('the answer of Slack has an unknown shape');
  if (answer.problem === 'unreachable') {
    return fail('Slack에서 쓸 수 있는 답을 받지 못했습니다.', '네트워크 연결을 확인하고 다시 실행해 주세요.');
  }
  if (answer.problem !== 'refused') throw new TypeError('the answer of Slack has an unknown shape');
  const code =
    typeof answer.code === 'string' && /^[a-z0-9_]{1,80}$/.test(answer.code) ? answer.code : undefined;
  // A refusal for too many requests says nothing about the token: the hint about the token would
  // mislead. (`slack-check.ts` answers `unreachable` for the status 429; this is the same word
  // of Slack in the body of an answer with another status.)
  if (code === 'ratelimited') {
    return fail(
      'Slack이 요청이 너무 많다며 토큰을 확인해 주지 않았습니다 (ratelimited).',
      '잠시 뒤 다시 실행해 주세요.',
    );
  }
  return fail(
    code === undefined ? 'Slack이 토큰을 거부했습니다.' : `Slack이 토큰을 거부했습니다 (${code}).`,
    hint,
  );
}

/**
 * What the difference between this machine's clock and the chat service's means. The bridge does
 * not carry out a message that looks late, so a clock far ahead fails; one that is off either
 * way warns.
 * @param skewMs This machine's clock minus the chat service's.
 * @param service The chat service, as a result names it.
 */
function clockFinding(skewMs: number, service: 'Slack' | 'Discord'): Finding | undefined {
  const hint = '이 머신의 시계를 자동으로 맞추도록 설정해 주세요.';
  const seconds = Math.round(Math.abs(skewMs) / 1000);
  if (skewMs >= CLOCK_FAIL_MS) {
    return {
      status: 'fail',
      detail: `이 머신의 시계가 ${service}보다 ${seconds}초 빨라 메시지가 늦게 도착한 것으로 보여 실행되지 않습니다.`,
      hint,
    };
  }
  if (Math.abs(skewMs) >= CLOCK_WARN_MS) {
    const direction = skewMs > 0 ? '빠릅니다' : '느립니다';
    return { status: 'warn', detail: `이 머신의 시계가 ${service}보다 ${seconds}초 ${direction}.`, hint };
  }
  return undefined;
}

async function checkBotToken(machine: Machine): Promise<Outcome> {
  const { deps, config, tokens } = machine;
  if (deps.slack == null || tokens === undefined) throw new Error('Slack or its tokens were not given');
  const file = configFile(machine, 'slack.env');
  const answer = await deps.slack.askBotToken(tokens.bot);
  if (answer.ok !== true) return refusedToken(answer, `${file} 파일의 SLACK_BOT_TOKEN을 확인해 주세요.`);
  machine.struck.push(answer.teamId, answer.botUserId, answer.appId);

  const findings: Finding[] = [];
  const notes: string[] = [];
  if (config === undefined) {
    notes.push('워크스페이스는 설정을 읽지 못해 비교하지 않았습니다.');
  } else if (!('slack' in config) || answer.teamId !== config.slack.teamId) {
    findings.push({
      status: 'fail',
      detail: '토큰이 설정에 적힌 워크스페이스의 것이 아닙니다.',
      hint: 'config.json의 slack.teamId와 slack.env의 토큰이 같은 워크스페이스의 것인지 확인해 주세요.',
    });
  }
  const required = requiredBotScopes(deps.manifest);
  const carried: readonly unknown[] = Array.isArray(answer.scopes) ? answer.scopes : [];
  const missing = required.filter((scope) => !carried.includes(scope));
  if (missing.length > 0) {
    findings.push({
      status: 'fail',
      detail: `토큰에 권한 ${missing.length}개가 없습니다 (${missing.map((scope) => quoted(machine, scope, 80)).join(', ')}).`,
      hint: 'manifest/slack-app.json으로 Slack 앱을 다시 설치해 주세요.',
    });
  }
  // A skew Slack's answer did not tell is not judged: nothing says that the clocks differ.
  const skewMs: unknown = answer.clockSkewMs;
  const told = typeof skewMs === 'number' && Number.isFinite(skewMs);
  const clock = told ? clockFinding(skewMs, 'Slack') : undefined;
  if (clock !== undefined) findings.push(clock);
  if (!told) notes.push('Slack의 시각을 받지 못해 시계는 비교하지 않았습니다.');

  if (findings.length === 0) {
    const checked = told
      ? `권한 ${required.length}개와 시계를 확인했습니다.`
      : `권한 ${required.length}개를 확인했습니다.`;
    return ok([checked, ...notes].join(' '));
  }
  // Everything that was found is said; the status and the hint are those of the worst of it.
  const worst = findings.some((finding) => finding.status === 'fail') ? 'fail' : 'warn';
  const hints = new Set(
    findings.filter((finding) => finding.status === worst).map((finding) => finding.hint),
  );
  return {
    status: worst,
    detail: [...findings.map((finding) => finding.detail), ...notes].join(' '),
    hint: [...hints].join(' '),
  };
}

async function checkAppToken(machine: Machine): Promise<Outcome> {
  const { deps, tokens } = machine;
  if (deps.slack == null || tokens === undefined) throw new Error('Slack or its tokens were not given');
  const answer = await deps.slack.askAppToken(tokens.app);
  if (answer.ok === true) return ok('Socket Mode 연결을 열 수 있습니다.');
  return refusedToken(
    answer,
    `${configFile(machine, 'slack.env')} 파일의 SLACK_APP_TOKEN과 그 토큰의 connections:write 범위를 확인해 주세요.`,
  );
}

// ----------------------------------------------------------------------------- discord

/** What to do about an answer of Discord that the bridge does not read. */
const AGAIN_OR_NEWER = '다시 실행해 주세요. 같은 답이 이어지면 브리지를 새 버전으로 업데이트해야 합니다.';

/** Whether a value is a whole number of at least zero: a count. */
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** The longest JSON error code a result shows. Discord's are numbers of up to seven digits. */
const LONGEST_CODE = 9_999_999;

/**
 * The HTTP status and the JSON error code of an answer of Discord, as a result shows them in
 * brackets behind its sentence. Only what is a number a status or a code can be is shown: a
 * status from 100 to 999, and a code from 1 to `LONGEST_CODE`. Empty where the answer names
 * neither.
 */
function numbersOf(answer: unknown): string {
  const { status, code } = (answer ?? {}) as { status?: unknown; code?: unknown };
  const shownNumbers: string[] = [];
  if (isCount(status) && status >= 100 && status <= 999) shownNumbers.push(`HTTP ${status}`);
  if (isCount(code) && code >= 1 && code <= LONGEST_CODE) shownNumbers.push(`코드 ${code}`);
  return shownNumbers.length === 0 ? '' : ` (${shownNumbers.join(', ')})`;
}

/** The files a row about Discord names: the secrets file of the machine, and its configuration. */
function discordFiles(machine: Machine): { token: string; config: string } {
  return {
    token: configFile(machine, SECRETS_FILES.discord),
    config: configFile(machine, 'config.json'),
  };
}

/**
 * What an answer of Discord that is no yes means for a row, where it is no word about the row's
 * own question: Discord could not be reached, the token will not do, or Discord did not say what
 * was asked. Of the token it says what the row about the daemon says of a start that was refused
 * over it (`DISCORD_REFUSED`), with what to do in the Developer Portal.
 * @param notSaid What the row says where Discord answered and did not say what was asked,
 *   without the full stop at its end: the numbers Discord answered with stand behind it.
 * @throws TypeError for what is no such answer.
 */
function notConfirmed(machine: Machine, answer: unknown, notSaid: string): Outcome {
  const refusal = (answer ?? {}) as { ok?: unknown; problem?: unknown; status?: unknown };
  if (refusal.ok !== false) throw new TypeError('the answer of Discord has an unknown shape');
  const files = discordFiles(machine);
  const numbers = numbersOf(refusal);
  switch (refusal.problem) {
    case 'unreachable':
      // Too many requests say nothing about the network: the owner is told to wait.
      return refusal.status === 429
        ? fail(`Discord가 요청이 너무 많다며 답해 주지 않았습니다${numbers}.`, '잠시 뒤 다시 실행해 주세요.')
        : fail(
            `Discord에서 쓸 수 있는 답을 받지 못했습니다${numbers}.`,
            '네트워크 연결을 확인하고 다시 실행해 주세요.',
          );
    case 'token_refused':
      return fail(
        DISCORD_REFUSED.token_refused(files, DAEMON_STOPPED)[0],
        `${files.token} 파일의 ${DISCORD_BOT_TOKEN}에 유효한 봇 토큰을 넣어 주세요. 새 토큰은 Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Reset Token으로 받습니다.`,
      );
    case 'no_token':
      return fail(
        DISCORD_REFUSED.no_token(files, DAEMON_STOPPED)[0],
        `${files.token} 파일의 ${DISCORD_BOT_TOKEN} 값을 확인해 주세요.`,
      );
    case 'refused':
      return fail(`${notSaid}${numbers}.`, AGAIN_OR_NEWER);
    default:
      throw new TypeError('the answer of Discord has an unknown shape');
  }
}

/**
 * Keep how far this machine's clock is from Discord's, as an answer in which Discord said yes
 * told it: the first such answer of a run is the one the row about the clock judges.
 */
function heardClock(machine: Machine, answer: { clockSkewMs?: unknown }): void {
  const skewMs = answer.clockSkewMs;
  if (machine.discordSkewMs === undefined && typeof skewMs === 'number' && Number.isFinite(skewMs)) {
    machine.discordSkewMs = skewMs;
  }
}

/**
 * What a row comes to that looked at several things: everything it found is said, and the status
 * and the hints are those of the worst of it. `checked` is what it says when it found nothing.
 */
function verdictOf(findings: readonly Finding[], notes: readonly string[], checked: string): Outcome {
  if (findings.length === 0) return ok([checked, ...notes].join(' '));
  const worst = findings.some((finding) => finding.status === 'fail') ? 'fail' : 'warn';
  const hints = new Set(
    findings.filter((finding) => finding.status === worst).map((finding) => finding.hint),
  );
  return {
    status: worst,
    detail: [...findings.map((finding) => finding.detail), ...notes].join(' '),
    hint: [...hints].join(' '),
  };
}

/** What a row needs to ask Discord: what the run was given to ask with, and the token of `discord.env`. */
function askingDiscord(machine: Machine): { discord: NonNullable<DoctorDeps['discord']>; token: string } {
  const { discord } = machine.deps;
  const token = machine.discordToken;
  if (discord == null || token === undefined) throw new Error('Discord or its token was not given');
  return { discord, token };
}

/**
 * The row about the bot: Discord takes the token and says who the bot is (GET /users/@me), and
 * the application the bot belongs to (GET /applications/@me) is the configured one, shows the
 * switch for the content of messages and has no interactions endpoint. Each of these fails the
 * row in a sentence of its own, with what to do about it in the Developer Portal. A bot that
 * anybody may add to a server only warns, and so does a bot that joins a server only through
 * the full OAuth2 code grant. The application is not asked for where Discord did not say who
 * the bot is.
 *
 * documented: quick-start/getting-started: the Bot page of the app's settings has the token
 * ("Reset Token") and the privileged intents, and its General Information page the Application
 * ID and the Interactions Endpoint URL; topics/oauth2 (Bot Authorization Flow): "you can leave
 * the `Public Bot` option unchecked in your application's settings. If unchecked, only you can
 * add the bot to guilds"; (Advanced Bot Authorization): "consider requiring the Oauth2 code
 * grant in your bot's settings. Enabling it requires anyone adding your bot to a server to go
 * through a full OAuth2 authorization code grant flow".
 * recalled, to be measured: the Bot page names that switch Requires OAuth2 Code Grant.
 */
async function checkDiscordBot(machine: Machine): Promise<Outcome> {
  const { discord, token } = askingDiscord(machine);
  const files = discordFiles(machine);

  const bot = await discord.askBot(token);
  if (bot?.ok !== true) return notConfirmed(machine, bot, 'Discord가 봇이 누구인지 알려 주지 않았습니다');
  if (typeof bot.botUserId !== 'string') throw new TypeError('the answer of Discord has an unknown shape');
  machine.struck.push(bot.botUserId);
  heardClock(machine, bot);

  const application = await discord.askApplication(token);
  if (application?.ok !== true) {
    return notConfirmed(
      machine,
      application,
      'Discord가 봇이 어느 애플리케이션에 속하는지 알려 주지 않았습니다',
    );
  }
  const { applicationId, messageContent, interactionsEndpoint } = application;
  if (
    typeof applicationId !== 'string' ||
    typeof messageContent !== 'boolean' ||
    typeof interactionsEndpoint !== 'boolean'
  ) {
    throw new TypeError('the answer of Discord has an unknown shape');
  }
  machine.struck.push(applicationId, application.ownerUserId);
  heardClock(machine, application);

  const findings: Finding[] = [];
  const notes: string[] = [];
  const { config } = machine;
  if (config === undefined) {
    notes.push('애플리케이션은 설정을 읽지 못해 비교하지 않았습니다.');
  } else if (!('discord' in config) || applicationId !== config.discord.applicationId) {
    findings.push({
      status: 'fail',
      detail: DISCORD_REFUSED.other_application(files, DAEMON_STOPPED)[0],
      hint: `${files.token} 파일의 ${DISCORD_BOT_TOKEN}과 ${files.config} 파일의 discord.applicationId가 같은 애플리케이션을 가리키는지 확인해 주세요. Application ID는 Developer Portal에서 애플리케이션의 General Information 페이지에 있습니다.`,
    });
  }
  if (!messageContent) {
    findings.push({
      status: 'fail',
      detail: DISCORD_REFUSED.message_content_off(files, DAEMON_STOPPED)[0],
      hint: 'Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Message Content Intent를 켜 주세요.',
    });
  }
  if (interactionsEndpoint) {
    findings.push({
      status: 'fail',
      detail:
        '애플리케이션에 Interactions Endpoint URL이 설정되어 있어 버튼을 눌러도 브리지에 전해지지 않습니다.',
      hint: 'Developer Portal에서 애플리케이션의 General Information 페이지에 있는 Interactions Endpoint URL을 비워 주세요.',
    });
  }
  // Only a plain yes says that anybody may add the bot: an answer that does not say warns of nothing.
  if (application.publicBot === true) {
    findings.push({
      status: 'warn',
      detail: '누구나 이 봇을 자기 서버에 추가할 수 있습니다.',
      hint: 'Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Public Bot을 꺼 주세요.',
    });
  }
  // Only a plain yes says that the bot needs the full code grant, as for the switch above.
  if (application.requiresCodeGrant === true) {
    findings.push({
      status: 'warn',
      detail:
        '애플리케이션의 Requires OAuth2 Code Grant가 켜져 있어 봇을 서버에 추가하는 주소로는 봇을 추가할 수 없습니다.',
      hint: 'Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Requires OAuth2 Code Grant를 꺼 주세요.',
    });
  }
  return verdictOf(findings, notes, '봇 토큰과 애플리케이션 설정을 확인했습니다.');
}

/**
 * The row about the machine channel: the channel the configuration names (GET /channels/{id}) is
 * a text channel of the server the configuration names, and the bot can see it. A channel the
 * bot may not see and a channel Discord does not know each have a sentence of their own.
 *
 * recalled, to be measured: which of the two Discord answers for a channel of a server the bot
 * was never added to. So neither sentence says that the channel is not there, and both hints
 * name the server: whichever answer comes, the row says what is true and what to do.
 */
async function checkDiscordChannel(machine: Machine): Promise<Outcome> {
  const { discord, token } = askingDiscord(machine);
  const config = configOf(machine);
  if (!('discord' in config)) throw new Error('the configuration names no machine channel');
  const { guildId, channelId } = config.discord;
  const files = discordFiles(machine);

  const channel = await discord.askChannel(token, channelId);
  if (channel?.ok !== true) {
    const problem: unknown = (channel as { problem?: unknown } | null | undefined)?.problem;
    if (channel?.ok === false && problem === 'not_visible') {
      return fail(
        `봇이 설정에 적힌 머신 채널을 볼 수 없습니다${numbersOf(channel)}.`,
        '봇이 설정에 적힌 서버에 들어와 있는지 확인하고, 서버에서 봇이 그 채널을 볼 수 있게(View Channels) 해 주세요.',
      );
    }
    if (channel?.ok === false && problem === 'not_found') {
      return fail(
        `Discord가 설정에 적힌 머신 채널을 모른다고 답했습니다${numbersOf(channel)}.`,
        `${files.config} 파일의 discord.channelId를 확인해 주세요. ID가 맞다면 봇이 설정에 적힌 서버에 들어와 있는지 확인해 주세요.`,
      );
    }
    return notConfirmed(machine, channel, 'Discord가 머신 채널이 어떤 채널인지 알려 주지 않았습니다');
  }
  if (typeof channel.channelId !== 'string' || typeof channel.text !== 'boolean') {
    throw new TypeError('the answer of Discord has an unknown shape');
  }
  machine.struck.push(channel.channelId, channel.guildId);
  heardClock(machine, channel);

  const findings: Finding[] = [];
  if (!channel.text) {
    findings.push({
      status: 'fail',
      detail: '설정에 적힌 머신 채널이 텍스트 채널이 아닙니다.',
      hint: `${files.config} 파일의 discord.channelId에 서버의 텍스트 채널 ID를 넣어 주세요.`,
    });
  }
  if (channel.guildId !== guildId) {
    findings.push({
      status: 'fail',
      detail: '설정에 적힌 머신 채널이 설정에 적힌 서버의 채널이 아닙니다.',
      hint: `${files.config} 파일의 discord.guildId와 discord.channelId를 확인해 주세요.`,
    });
  }
  return verdictOf(findings, [], '설정에 적힌 서버의 텍스트 채널이고 봇이 볼 수 있습니다.');
}

/** A time in epoch milliseconds as the owner reads it; undefined for what is no time a date can say. */
function shownAt(ms: unknown): string | undefined {
  if (typeof ms !== 'number') return undefined;
  const at = new Date(ms);
  return Number.isNaN(at.getTime()) ? undefined : shownTime(at.toISOString());
}

/**
 * The row about the session starts: how many Discord allows the bot before its limit resets
 * (GET /gateway/bot). The gateway client of the daemon paces itself by that number
 * (`SESSION_START_PACE` of `adapters/discord-gateway-state.ts`). Below `SESSION_STARTS_WARN` it
 * waits five minutes before it identifies, which is longer than a deploy waits for the new
 * release to connect (`HEALTH_TIMEOUT_MS` of `deploy.ts`): the row warns. Below
 * `SESSION_STARTS_FAIL` it does not identify before the limit has reset: the row fails, and
 * names the time of the reset as the clock of this machine shows it. A daemon that is connected
 * stays connected: the number counts for the next connection it has to make.
 */
async function checkDiscordStarts(machine: Machine): Promise<Outcome> {
  const { discord, token } = askingDiscord(machine);
  const starts = await discord.askSessionStarts(token);
  if (starts?.ok !== true) {
    return notConfirmed(machine, starts, 'Discord가 남은 세션 시작 횟수를 알려 주지 않았습니다');
  }
  const { remaining, total } = starts;
  if (!isCount(remaining)) throw new TypeError('the answer of Discord has an unknown shape');
  heardClock(machine, starts);

  const left = `Discord가 하루에 허용하는 세션 시작 횟수가 ${remaining}번 남았습니다.`;
  const reset = shownAt(starts.resetsAt);
  if (remaining < SESSION_STARTS_FAIL) {
    return reset === undefined
      ? fail(
          `${left} ${SESSION_STARTS_FAIL}번 아래에서는 데몬이 횟수가 다시 채워질 때까지 새로 연결하지 않습니다.`,
          '횟수가 다시 채워지면 데몬이 스스로 연결합니다. 그때까지 서비스를 다시 시작하거나 배포하지 말아 주세요.',
        )
      : fail(
          `${left} ${SESSION_STARTS_FAIL}번 아래에서는 데몬이 횟수가 다시 채워지는 ${reset}까지 새로 연결하지 않습니다.`,
          '그 시각이 지나면 데몬이 스스로 연결합니다. 그때까지 서비스를 다시 시작하거나 배포하지 말아 주세요.',
        );
  }
  if (remaining < SESSION_STARTS_WARN) {
    return warn(
      `${left} ${SESSION_STARTS_WARN}번 아래에서는 데몬이 새로 연결할 때마다 5분을 기다려, 배포가 새 릴리스를 기다리다 이전 릴리스로 돌아갑니다.`,
      reset === undefined
        ? '횟수가 다시 채워진 뒤에 배포해 주세요.'
        : `횟수가 다시 채워지는 ${reset} 뒤에 배포해 주세요.`,
    );
  }
  return ok(
    isCount(total) ? `Discord가 하루에 허용하는 세션 시작 ${total}번 중 ${remaining}번이 남았습니다.` : left,
  );
}

/**
 * The row about the clock, judged as the clock of a machine of Slack is: by how far this
 * machine's clock is from Discord's, as the first answer of this run in which Discord said yes
 * told it. The row asks nothing itself. Where no answer told the time of Discord, nothing says
 * that the clocks differ, and the row is skipped with a detail that says so.
 */
function checkDiscordClock(machine: Machine): Outcome {
  const skewMs = machine.discordSkewMs;
  if (skewMs === undefined) return skip('Discord의 시각을 받지 못해 시계는 비교하지 않았습니다.');
  return clockFinding(skewMs, 'Discord') ?? ok('이 머신의 시계가 Discord의 시계와 맞습니다.');
}

// ----------------------------------------------------------------------------- live turn

async function checkLiveClaude(machine: Machine): Promise<Outcome> {
  const { deps } = machine;
  const config = configOf(machine);
  if (deps.live == null) throw new Error('no live turn was given');
  const hint = 'agent.env의 자격증명과 config.json의 agents.claude(모델, 리전)를 확인해 주세요.';
  let turn: { model: string; answer: string };
  try {
    turn = await deps.live('claude', config);
  } catch (error) {
    // The one place where the message of a rejection is shown: it is written for the owner.
    const said = error instanceof Error ? quoted(machine, error.message, 300) : '';
    return fail(said === '' ? `실제 턴을 실행하지 못했습니다 (${errorName(error)}).` : said, hint);
  }
  if (typeof turn?.model !== 'string' || typeof turn.answer !== 'string') {
    throw new TypeError('the live turn reported no model and answer');
  }
  if (turn.model !== config.agents.claude.model) {
    return fail(
      '설정한 모델이 아닌 다른 모델이 답했습니다.',
      'config.json의 agents.claude.model을 확인해 주세요.',
    );
  }
  const answer = quoted(machine, turn.answer, 200);
  if (answer === '') return fail('모델이 아무 답도 하지 않았습니다.', hint);
  return ok(`설정한 모델(${quoted(machine, turn.model, 100)})이 답했습니다: ${answer}`);
}

// ----------------------------------------------------------------------------- the table

/** What a check needs an earlier one to have found, and what a check finds for the later ones. */
type Fact = 'config' | 'slack secrets' | 'discord secrets' | 'agent secrets' | 'sandbox' | 'binary';

/** A part of the machine a run is given or not. */
type Asked = 'service' | 'slack' | 'discord' | 'live';

type Check = {
  id: string;
  title: string;
  /** The check is skipped unless every one of these was found, in the words of the first that was not. */
  needs: readonly Fact[];
  /**
   * The check is skipped where the run was not given this. A check that asks Discord is left out
   * of the form a deploy runs (`fit`) as well.
   */
  asks?: Asked;
  /**
   * The check describes the daemon that runs now or how it is kept up: the form a deploy runs
   * (`fit`) leaves it out.
   */
  ofDaemon?: true;
  /** The check is one of this platform alone: the report of any other has no row for it. */
  on?: NodeJS.Platform;
  /**
   * The check is one of this chat service alone: the report of a machine that is not configured
   * for it has no row for it. Such a check stands behind `config`, which finds the chat services
   * of the machine.
   */
  of?: ChatServiceName;
  /**
   * The check is one of a machine of several chat services alone: the report of a machine of one
   * has no row for it.
   */
  ofSeveral?: true;
  /** What the check has found when it passes or only warns. */
  finds?: Fact;
  run(machine: Machine): Outcome | Promise<Outcome>;
};

/** Every check, in the order of the report. The dependencies between them are these columns. */
const CHECKS: readonly Check[] = [
  { id: 'node', title: 'Node 버전', needs: [], run: checkNode },
  { id: 'config', title: '설정 파일', needs: [], finds: 'config', run: checkConfig },
  {
    id: 'secrets.slack',
    title: 'Slack 토큰 파일',
    needs: [],
    of: 'slack',
    finds: 'slack secrets',
    run: checkSlackSecrets,
  },
  {
    id: 'secrets.discord',
    title: 'Discord 토큰 파일',
    needs: [],
    of: 'discord',
    finds: 'discord secrets',
    run: checkDiscordSecrets,
  },
  {
    id: 'secrets.agent',
    title: '에이전트 자격증명 파일',
    needs: ['config'],
    finds: 'agent secrets',
    run: checkAgentSecrets,
  },
  { id: 'state', title: '상태 저장소', needs: [], run: checkState },
  { id: 'projects', title: '프로젝트', needs: ['config'], run: checkProjects },
  { id: 'agent.claude', title: 'Claude 바이너리', needs: [], finds: 'binary', run: checkClaudeBinary },
  { id: 'sandbox', title: '샌드박스', needs: [], finds: 'sandbox', run: checkSandbox },
  { id: 'service', title: '서비스', needs: [], asks: 'service', ofDaemon: true, run: checkService },
  {
    id: 'service.boot',
    title: '부팅 시 시작',
    needs: [],
    asks: 'service',
    ofDaemon: true,
    on: 'linux',
    run: checkBoot,
  },
  { id: 'health', title: '데몬 상태', needs: [], ofDaemon: true, run: checkHealth },
  {
    id: 'health.slack',
    title: 'Slack 연결',
    needs: [],
    ofDaemon: true,
    of: 'slack',
    ofSeveral: true,
    run: checkConnection('slack'),
  },
  {
    id: 'health.discord',
    title: 'Discord 연결',
    needs: [],
    ofDaemon: true,
    of: 'discord',
    ofSeveral: true,
    run: checkConnection('discord'),
  },
  {
    id: 'slack.bot',
    title: 'Slack 봇 토큰',
    needs: ['slack secrets'],
    asks: 'slack',
    of: 'slack',
    run: checkBotToken,
  },
  {
    id: 'slack.app',
    title: 'Slack 앱 토큰',
    needs: ['slack secrets'],
    asks: 'slack',
    of: 'slack',
    run: checkAppToken,
  },
  {
    id: 'discord.bot',
    title: 'Discord 봇',
    needs: ['discord secrets'],
    asks: 'discord',
    of: 'discord',
    run: checkDiscordBot,
  },
  {
    id: 'discord.channel',
    title: 'Discord 머신 채널',
    needs: ['config', 'discord secrets'],
    asks: 'discord',
    of: 'discord',
    run: checkDiscordChannel,
  },
  {
    id: 'discord.starts',
    title: 'Discord 세션 시작 횟수',
    needs: ['discord secrets'],
    asks: 'discord',
    of: 'discord',
    run: checkDiscordStarts,
  },
  {
    id: 'discord.clock',
    title: '머신 시계',
    needs: ['discord secrets'],
    asks: 'discord',
    of: 'discord',
    run: checkDiscordClock,
  },
  {
    id: 'live.claude',
    title: 'Claude 실제 응답',
    needs: ['config', 'agent secrets', 'sandbox', 'binary'],
    asks: 'live',
    run: checkLiveClaude,
  },
];

/** Why a check is skipped when a fact it needs was not found. */
const WITHOUT: Readonly<Record<Fact, string>> = {
  config: '설정 파일을 읽지 못해 건너뜁니다.',
  'slack secrets': 'slack.env의 토큰을 쓸 수 없어 건너뜁니다.',
  'discord secrets': 'discord.env의 토큰을 쓸 수 없어 건너뜁니다.',
  'agent secrets': 'agent.env를 쓸 수 없어 건너뜁니다.',
  sandbox: '샌드박스가 동작하지 않아 건너뜁니다.',
  binary: 'Claude 바이너리를 쓸 수 없어 건너뜁니다.',
};

/** Why a check is skipped when the run was not given what it asks. */
const NOT_GIVEN: Readonly<Record<Asked, string>> = {
  service: '이 운영체제의 서비스 관리자는 아직 다루지 않습니다.',
  slack: '네트워크를 쓰지 않는 실행이라 Slack에 묻지 않았습니다.',
  discord: '네트워크를 쓰지 않는 실행이라 Discord에 묻지 않았습니다.',
  live: '실제 턴은 비용이 들어 --live를 줄 때만 실행합니다.',
};

/** Why a check is skipped in the form a deploy runs: one of the daemon that runs now, and one that asks Discord. */
const BEFORE_DEPLOY = '배포 전 점검에서는 건너뜁니다.';

/**
 * Whether the form a deploy runs leaves a check out: it describes the daemon that runs now, or it
 * asks Discord.
 */
function leftOutOfFit(check: Check): boolean {
  return check.ofDaemon === true || check.asks === 'discord';
}

/** One check: skipped by the table, or run; whatever it throws is a failure named by its error. */
async function outcomeOf(check: Check, machine: Machine, found: ReadonlySet<Fact>): Promise<Outcome> {
  try {
    if (machine.deps.fit === true && leftOutOfFit(check)) return skip(BEFORE_DEPLOY);
    if (check.asks !== undefined && machine.deps[check.asks] == null) return skip(NOT_GIVEN[check.asks]);
    const missing = check.needs.find((fact) => !found.has(fact));
    if (missing !== undefined) return skip(WITHOUT[missing]);
    return await check.run(machine);
  } catch (error) {
    return fail(`검사를 실행하지 못했습니다 (${errorName(error)}).`);
  }
}

/**
 * Run every check. Never rejects and never throws, whatever the machine looks like.
 * See the header for the checks and for what a result may say.
 */
export async function runDoctor(deps: DoctorDeps): Promise<DoctorReport> {
  const machine: Machine = { deps, struck: [] };
  const found = new Set<Fact>();
  const outcomes: Outcome[] = [];
  const platform: unknown = (deps as { platform?: unknown } | null)?.platform;
  const checksRun: Check[] = [];
  for (const check of CHECKS) {
    // A check of one platform alone has no row in the report of another, a check of one chat
    // service none in the report of a machine that has not that one, and a check of a machine
    // of several chat services none in the report of a machine of one. Which chat services the
    // machine has is known by the time such a check has its turn: it stands behind the check
    // that finds them.
    if (check.on !== undefined && check.on !== platform) continue;
    if (check.of !== undefined && !servicesOf(machine).includes(check.of)) continue;
    if (check.ofSeveral === true && servicesOf(machine).length < 2) continue;
    checksRun.push(check);
    const outcome = await outcomeOf(check, machine, found);
    if (check.finds !== undefined && (outcome.status === 'ok' || outcome.status === 'warn')) {
      found.add(check.finds);
    }
    outcomes.push(outcome);
  }
  // Written once everything was read: a value learned late is struck out of early results too.
  const strike = strikeFor(machine.struck);
  const tilde = tildeFor((deps as { home?: unknown } | null)?.home);
  const said = (text: string): string => tilde(oneLine(strike(text)));
  const checks = checksRun.map((check, index): CheckResult => {
    const outcome = outcomes[index] ?? fail('검사를 실행하지 못했습니다.');
    const result: CheckResult = { id: check.id, title: check.title, status: outcome.status };
    if (typeof outcome.detail === 'string' && outcome.detail !== '') result.detail = said(outcome.detail);
    if ('hint' in outcome && typeof outcome.hint === 'string' && outcome.hint !== '') {
      result.hint = said(outcome.hint);
    }
    return result;
  });
  return { checks, ok: checks.every((check) => check.status !== 'fail') };
}

const MARKS: Readonly<Record<CheckStatus, string>> = { ok: '✔', warn: '⚠', fail: '✖', skip: '–' };

/** The report as the text the command prints. See the header. Ends with a line break. */
export function formatReport(report: DoctorReport): string {
  const lines: string[] = [];
  let failures = 0;
  let warnings = 0;
  for (const check of report.checks) {
    if (check.status === 'fail') failures += 1;
    if (check.status === 'warn') warnings += 1;
    const mark = Object.hasOwn(MARKS, check.status) ? MARKS[check.status] : MARKS.skip;
    const detail = typeof check.detail === 'string' ? oneLine(check.detail) : '';
    const head = `${mark} ${oneLine(String(check.title))}`;
    lines.push(detail === '' ? head : `${head}: ${detail}`);
    const hint = typeof check.hint === 'string' ? oneLine(check.hint) : '';
    if (hint !== '') lines.push(`  ${hint}`);
  }
  lines.push(`실패 ${failures}건, 경고 ${warnings}건`);
  return `${lines.join('\n')}\n`;
}
