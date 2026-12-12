/**
 * `init`: sets one machine up for the bridge, in a conversation at the terminal. There are two
 * conversations, one for each chat service: `runInit` sets a machine up for Slack, and
 * `runDiscordInit` sets one up for Discord ("The conversation for Discord", below). The two
 * share every step that concerns no chat service, and all the rules.
 *
 * A machine can have both chat services, and what a run does is decided by what `config.json`
 * holds ("What a run does, by what `config.json` holds", below). On a machine without a
 * configuration a conversation sets the machine up. On a machine of the other chat service it
 * adds its own beside it. With `force` it starts a machine of its own chat service over, and on
 * a machine of both its own chat service alone. `removeChatService` takes one of the two away.
 * And a `config.json` that is there and cannot be read as a configuration is changed by none
 * of them. What stands before that section is said of a conversation that sets a machine up or
 * starts it over.
 *
 * `runInit` ends with three files in the configuration directory (`bridgePaths(home).configDir`),
 * each readable by the owner only, in a directory only the owner can enter:
 *
 * - `slack.env`: `SLACK_BOT_TOKEN` and `SLACK_APP_TOKEN` of this machine's Slack app.
 * - `agent.env`: what the agent needs to reach Amazon Bedrock (`AWS_BEARER_TOKEN_BEDROCK`).
 * - `config.json`: machine name, workspace and owner, one project, the Claude agent. No secret.
 *
 * # The conversation, in order
 *
 * 1. **What is there? Can it be written?** What `config.json` is, one judgement tells
 *    (`configFound` of `config.ts`), and the table below says what the run does with it. Where
 *    nothing is there, the run sets the machine up, with `force` as without. Where the file
 *    holds the conversation's own chat service alone and `force` is not set, `init` says so in
 *    two lines, changes nothing and ends as `already_configured`; the second line names the
 *    command that starts the machine over, `init --force`. With `force` it starts that machine
 *    over. The old file is kept beside the new one as `config.json.bak` when the new one is
 *    written. The new configuration holds what this conversation asked for and nothing else:
 *    the one project of step 7, whatever the old one held, and no limit and no setting the
 *    owner wrote beside them. Nothing of that is dropped without a word: a line after the one
 *    about the backup names every place of the old configuration that the new one does not
 *    hold ("What a run that starts over drops", below).
 *    A run that goes on makes sure now, before the first question, of what step 8 needs in order
 *    to write: the configuration directory exists or is made, and is closed to everybody but the
 *    owner; a file can be created in it, and is removed again; and where `slack.env`, `agent.env`
 *    and `config.json` go, nothing stands that is no regular file. That is judged as the reader
 *    of the file finds it: a directory, a named pipe, a device and a link to one of them are no
 *    regular file; a link to a regular file is that file, and a link that leads nowhere is
 *    nothing where a secrets file goes. Where `config.json` goes such a link is a file that
 *    cannot be read, and the run has ended over it by then. When one of these does not hold,
 *    `init` says which, asks nothing and ends as `failed`. A run that does not go on makes sure
 *    of nothing and touches nothing, not even the mode of the configuration directory.
 * 2. **Slack tokens.** When `slack.env` can be read (`loadSecrets`) and holds both tokens in
 *    their shapes, the person is asked whether to keep them (default yes); kept, the file is left
 *    untouched (step 8). Otherwise, or on a no, both are asked for without echo. A token of the
 *    wrong shape (`tokenShape`) is asked for again.
 * 3. **Slack confirms.** `askBotToken` and `askAppToken`. A token Slack refuses is asked for
 *    again; when Slack cannot be reached the person may try again or give up. Giving up ends
 *    `init` as `failed`, not as `cancelled`: the input has not ended. A bot token that lacks a
 *    scope of the manifest ends `init` as `failed`: the line names the missing scopes and says to
 *    install the app again from the manifest. The workspace is the one the bot token belongs to.
 * 4. **The owner.** `init` says that it connects to Slack and how long it will wait, and starts
 *    the pairing (`deps.pair`) with a fresh code (`deps.pairingCode()`). Only when the pairing
 *    says that it listens (it calls `listening`) does `init` show the code and ask the person to
 *    send it to the bot as a direct message: a code that is shown earlier can be sent before
 *    anybody would see it. The code is shown once, and neither after the pairing was told to stop
 *    nor after it has ended. A pairing that fails before it listens shows no code at all, and
 *    `init` then says that it could not connect for the code, not that a code failed to come.
 *    `deps.pair` resolves with the user who sent the code. That user is the owner: the only
 *    person this machine will ever obey.
 *    The pairing has `PAIRING_TIMEOUT_MS` from its start, the time it takes to connect included.
 *    When that time is over, the pairing is told to stop (its signal fires) and `init` waits for
 *    it to close its connection, but no longer than `PAIRING_CLOSE_MS`; then `init` ends as
 *    `failed`. A pairing that still names an owner while it closes has paired: the code arrived
 *    at the last moment.
 * 5. **Machine name.** Asked with a default made from `deps.hostname`: its first label, in small
 *    letters, at most 40 characters. An answer the configuration would refuse is asked for again,
 *    and a line says the rule of a name. When the answer holds a character the person does not
 *    see as a part of it (a control character, a zero-width space left by a paste, the joiner
 *    inside some emoji), the line says that instead: the rule would not tell them what is wrong.
 * 6. **Bedrock.** When `agent.env` can be read and holds a Bedrock credential, the person is asked
 *    whether to keep it (default yes); kept, the file is left untouched (step 8). A credential is
 *    what `doctor` takes for one: the Bedrock key, or an access key together with its secret. On
 *    a no the key is asked for, and the import is not offered. When `agent.env` holds no
 *    credential and `deps.importClaude` is given, the person is asked whether to take the values
 *    of their own Claude Code setup (default no), and on a yes what it returns is used for
 *    whatever it names. What is still missing is asked for: the key without echo, the region
 *    (default `us-east-1`), the model id. Region and model must pass the rules of the
 *    configuration and are asked for again when they do not, and a line says the rule. When the
 *    answer holds a character the person does not see as a part of it, the line says that
 *    instead, as for the machine name (step 5); for a model id, which is written in ASCII, that
 *    is every character beyond it. Imported, a region or a model id that holds such a character
 *    is treated as missing, like every value the configuration refuses. A key is written in
 *    visible ASCII characters: one that holds anything else (a space inside, a control character,
 *    a zero-width space a paste brought along, a letter of another script) is no key: typed, it
 *    is refused at the question with a line that says so; imported, it is treated as missing.
 * 7. **Project.** The directory of the first project, default `~/agent-scratch`. It is created
 *    (owner only) when it does not exist. A path that holds a character the person does not see
 *    is asked for again before anything is made, with a line that says so. A directory the
 *    bridge would refuse as a working directory is asked for again, with the bridge's own
 *    sentence for the reason. The bridge takes no path that goes through a symbolic link, so on
 *    a machine whose home directory is reached through one the default is the same directory by
 *    its real path.
 *    Once the directory is accepted, the alias of the project is asked for in a question of its
 *    own: the name by which the owner names the project in a message. Its default is the alias
 *    the directory gets when nobody names one (`aliasFromPath`): the last name of the path as it
 *    was answered, so `~/agent-scratch` offers `agent-scratch`. Where the directory has no such
 *    alias, or has one that is made of the key of the conversation (the key itself, or what a
 *    directory named like the key gets: the key in lower case, with other signs as dashes, cut
 *    to the length of an alias) or is shaped like a token, the question has no default, and an
 *    empty answer is asked for again. An answer the
 *    configuration would refuse as an alias is asked for again, and a line says the rule of an
 *    alias, or, when the answer holds a character the person does not see as a part of it, says
 *    that instead, as for the machine name (step 5). The project of `config.json` carries that
 *    alias, and `defaults.project` names it.
 * 8. **Write.** The configuration is checked with `parseConfig` exactly as the daemon will read
 *    it. Then `init` looks again at what stands at `config.json`, which is minutes older than
 *    step 1 by now, and writes only over what step 1 would have let it write over ("When a run
 *    comes to write", below). Only then are the files written, each as a whole (a temporary file
 *    renamed over the target): the secrets files first, `config.json` last, so that a
 *    half-finished setup is never taken for a finished one. `slack.env` is not written when the
 *    two tokens of the conversation are the ones it holds, and `agent.env` is not written when
 *    its credential was kept: such a file is left untouched, with its other lines, its comments
 *    and its mode. `files` of the result holds the paths of the files that were written, in the
 *    order they took their places; a file that was left untouched and the backup of step 1 are
 *    not among them.
 * 9. **Next steps.** Four lines, in the order the commands are run: `doctor`; then `deploy`,
 *    which makes the release; then `service install`, which registers the service and starts it;
 *    and, for trying things out from the working copy, `service install --dev`.
 *
 * # The conversation for Discord (`runDiscordInit`)
 *
 * It ends with `discord.env` (`DISCORD_BOT_TOKEN` of this machine's bot), `agent.env`, and a
 * `config.json` that holds the section `discord` in the place of `slack`: the server, the
 * machine channel, the owner and the application, each by its id. Nothing of Slack is asked,
 * and `slack.env` is neither read nor written. Steps 1 and 5 to 9 are the ones above, with
 * `discord.env` in the place of `slack.env`. The order differs in one thing: the machine name
 * comes first, because step D6 names the machine in the channel.
 *
 * - D1. **What is there? Can it be written?** Step 1. The second line of a machine of Discord
 *   alone that is set up names `init --discord --force`.
 * - D2. **Machine name.** Step 5. The name goes to chat in step D6, so a name that is a secret
 *   which a file of the setup holds now (the bot token of `discord.env`, the credential of
 *   `agent.env`) ends `init` as `failed` at once.
 * - D3. **The bot token, and Discord confirms.** The token is asked for without echo. It is held
 *   to the one form the adapter holds it to, a text a request can carry (`isSendableToken`),
 *   and to what `discord.env` can hold; anything else is asked for again. When the name of step
 *   D2 turns out to be the token, `init` ends as `failed`, before the name is sent anywhere.
 *   Then Discord is asked who the bot is and which application it belongs to (`askBot`,
 *   `askApplication`). A token Discord refuses, an application whose Message Content Intent is
 *   off, and an application that has an Interactions Endpoint URL each end the step in two
 *   lines, what is wrong and where in the Developer Portal it is repaired, and the token is
 *   asked for again. A bot anybody may add to a server (Public Bot) gets two lines of warning
 *   and goes on. While Discord gives no answer the person may try again or give up, as in
 *   step 3.
 * - D4. **The server.** Discord is asked which servers the bot is in (`askGuilds`). In exactly
 *   one: that is the server, and a line names it. In none: `init` shows the address that adds
 *   the bot to a server with the permissions of the bridge (`invitationAddress`), waits for
 *   Enter and asks Discord again. That address adds no bot of an application that requires the
 *   full OAuth2 code grant (`requiresCodeGrant` of `askApplication`), so for such an
 *   application `init` shows no address: two lines say that the switch is on and where in the
 *   Developer Portal it is turned off, `init` waits for Enter, and asks Discord again how the
 *   application is set up and which servers the bot is in. Of a bot that is in a server, that
 *   switch keeps nothing from working, and nothing is said of it. In several: a line says that
 *   the bot belongs in the owner's own server alone, the servers are listed by name under
 *   numbers, and the person names one by its number. A number that was typed before the list
 *   was shown would choose a server unseen, so it is no answer: as in step D5, a line that
 *   comes before the list has been on the screen for `CONFIRMATION_READ_MS` is not looked at,
 *   a line says which lines are taken, and the question is asked again, which counts like
 *   every asking. A line of its own then names the server that was chosen, by its name, or by
 *   its number where it has no name to show, before the pairing begins.
 * - D5. **The owner and the machine channel.** As step 4, with `deps.pair` in the place of the
 *   pairing of Slack: the code is a pairing code of Discord (`isPairingCode`), it is shown when
 *   the pairing says that it listens, and the person writes it at the top of the text channel
 *   that is to be the channel of the machine. While it waits, the pairing tells of a code that
 *   came where it makes nobody the owner (`PairingNote`), and `init` says in one line each
 *   where the code belongs: not in a thread, not in a direct message, in a text channel, and
 *   not in another server the bot is in. That last line names the server of step D4, by the
 *   name that step showed for it. The time limits are those of step 4. A code that did not
 *   come in time is followed by a line about the two codes that never come: one in a direct
 *   message, which Discord does not send to the pairing, and one in a channel the bot cannot
 *   see. `deps.pair` resolves, its connection closed, with who wrote the code and in which
 *   channel. `init` shows the name Discord shows for that account, with its user name beside
 *   it where the two differ; says so when Discord named an owner of the application and that
 *   is another account; and asks whether the account is the owner.
 *   The answer that makes the account the owner cannot be typed before the account is shown.
 *   The terminal hands a line that was typed while the pairing waited to the next question
 *   (`adapters/terminal.ts`), so a yes would confirm whoever wrote the code, unseen. The
 *   question therefore names a number of `CONFIRMATION_DIGITS` digits, which is made when the
 *   pairing has settled and not before, and the account becomes the owner when the person
 *   types that number. The number is the first digits of a fresh code of the source the
 *   pairing code came from (`deps.pairingCode`). It is never `000`, and never stands in a row
 *   in the pairing code, which has been on the screen for as long as the pairing waited: a
 *   code that begins so, or is no pairing code, gives no number, and another is drawn. When
 *   `CONFIRMATION_DRAWS` codes gave none, a line says that no number could be made and `init`
 *   ends as `failed`, with nobody shown and nothing asked. The question has no default. A no,
 *   in the words every question of yes or no takes for one (`n`, `no`, `아니오`, `아니요`), ends
 *   `init` as `failed`, and a line says what to do: to run the command again, named as it was
 *   run (with `--force` where it replaces a configuration), and to write the new code with
 *   the account that is to be the owner. Any other answer, a yes and an empty line among them,
 *   is asked for again like every answer a question does not take ("Rules"), and a line says
 *   what to type.
 *   A number of three digits can be guessed, and a question takes `ASK_LIMIT` answers: lines
 *   that were typed ahead would be that many guesses, made unseen. So a line that was typed
 *   before the number was shown is no answer, whatever it says: the number, a no, anything.
 *   The terminal hands such a line to the question at once, and nobody reads a number and
 *   types it in less than `CONFIRMATION_READ_MS`: a line that comes before the number has
 *   been on the screen for that long is not looked at, a line says which lines are taken, and
 *   the question is asked again, which counts like every asking. So the lines that waited are
 *   used up, `ASK_LIMIT` of them at the most, long before that time is over: however many
 *   were typed ahead, none of them comes late enough to be looked at. The time is counted with
 *   `deps.after` from the first asking, in two halves, one timer after the other: a program
 *   that stood still for a while (a machine that slept) finds a timer due the moment it runs
 *   again, before it has read the lines that waited, and it does not find two. The number
 *   stands in the question and in no other line, and goes to no file and to no chat.
 * - D6. **The proof.** Before anything is written, the bot shows that it can work in that
 *   channel (`deps.prove`): it adds the receipt of the bridge to the message with the code,
 *   starts a thread on it and posts one line there, which says that the channel is the channel
 *   of this machine from now on. The machine name stands in that line as the chat profile of
 *   Discord writes inert text (`inertText`), and the line notifies nobody. A step that fails
 *   ends `init` as `failed`: one line says which step, and one why. For a missing permission
 *   that line names the permissions as the client of Discord shows them, and a third says where
 *   they are granted.
 * - D7. **Bedrock and the project.** Steps 6 and 7. The question for the alias names Discord.
 * - D8. **Write, and the next steps.** Steps 8 and 9: `discord.env` first, then `agent.env`, and
 *   `config.json` last, checked as the daemon reads the configuration of a machine of Discord.
 *   `discord.env` is not written when it holds the token of the conversation already. Where a
 *   file could not take its place after another had, the line that says to run the command
 *   again names `init --discord`: `init` alone would set the machine up for Slack.
 *
 * `init` writes to Discord in step D6 and nowhere else: the pairing reads, and its connection
 * is closed before the person is asked who the owner is (`adapters/discord-pairing.ts`).
 *
 * # What a run does, by what `config.json` holds
 *
 * "This" is the chat service of the conversation, or the one a removal is to take away, and
 * "the other" the other one.
 *
 * | `config.json`                                  | without `force`                     | with `force`                         | `removeChatService`            |
 * | ---------------------------------------------- | ----------------------------------- | ------------------------------------ | ------------------------------ |
 * | is not there                                   | sets the machine up                 | sets the machine up                  | refuses: nothing is set up     |
 * | holds this chat service alone                  | says that the machine is set up     | starts the machine over              | refuses: the only chat service |
 * | holds the other chat service alone             | adds this beside the other          | refuses, and names the run that adds | refuses: not set up for this   |
 * | holds both                                     | says so, and names the two commands | starts this over, leaves the other   | takes this away                |
 * | is there and cannot be read as a configuration | changes nothing, and says so        | changes nothing, and says so         | changes nothing, and says so   |
 *
 * **What is there** is told by one judgement, `configFound` of `config.ts`, which the command
 * line asks as well: no run has a judgement of its own, and none guesses from the text of a
 * file. Nothing is there where nothing stands under the name: no file, or a file in the place
 * of a directory of the path. A configuration is what the daemon starts with (`parseConfig`
 * for both chat services), and holds one chat service alone, or both. Everything else that
 * stands there cannot be read as a configuration: a file the account cannot open, what is no
 * regular file, a text that is no JSON, and JSON that breaks a rule of the configuration,
 * whichever sections it names and whether it names any. A link that leads nowhere is no
 * regular file: the configuration it leads to may be on a volume that is not mounted today,
 * and a run that took the link for nothing would set a machine up in its place.
 *
 * **A `config.json` that cannot be read is never replaced.** A slip of the hand is enough for
 * one: in the path of one project, in the name of a key, a comma that is missing, a file whose
 * owner changed. A run that started such a machine over would set it up for one chat service
 * with one project; everything else the owner wrote would be in `config.json.bak` and nowhere
 * else, and of a file the account cannot open that backup is one nobody can read either. So
 * every run leaves such a file as it is, with `force` as without, and a removal as well. It
 * changes nothing, not even the mode of the configuration directory, asks nothing and connects
 * to nothing, says two lines, and ends as `failed` (a removal as `refused`). The first line says
 * that `config.json` cannot be read as a configuration, that nothing was changed, that `doctor`
 * says what is wrong with it, and to run the command again once that is repaired. Of a file the
 * system does not let the account open it says that instead, with the code of the system in
 * brackets, and names what is to be repaired: the owner and the permissions of the file. The
 * second line says how a machine is set up from the beginning all the same: stop the daemon,
 * move `config.json` away, and run the command that sets a machine up. It names the name to
 * move it to, `config.json.broken`: a name no command of the bridge writes, where the names an
 * owner reaches for, `config.json.bak` and `config.json.prev`, are written over by the next
 * run of `init` or of the project command. A conversation names its own command, `init` or
 * `init --discord`; a removal, which sets nothing up, names both. Neither line names a form
 * with `--force`: none starts such a machine over.
 * Where the configuration directory cannot even be looked into, whether a file is there
 * cannot be told: the run says that the directory cannot be entered, in one line, a
 * conversation adds that no file was written, and nothing is touched.
 *
 * **`force` never replaces the other chat service.** On a machine whose `config.json` holds
 * the other chat service alone, a conversation with `force` changes nothing and asks nothing,
 * says two lines and ends as `failed`. The first says that the machine is set up for the other
 * chat service and that nothing was changed, and names the run that adds: the same command
 * without `--force`. The second says how an owner gets this chat service in the place of the
 * other: add it, then take the other away with the `--remove` of the other's command. That
 * way keeps the machine, with its name, its projects and its limits.
 *
 * **When a run comes to write** (step 8), the answer of step 1 is minutes old, and the run
 * looks again. A conversation that set a machine up from its first question (it found nothing,
 * or with `force` its own chat service alone) writes where it finds nothing, and with `force`
 * over a configuration of its own chat service alone. It writes over nothing else. A file that
 * cannot be read gets the two lines of such a file. Without `force`, a configuration that
 * holds this chat service, alone or beside the other, is a machine that is set up: the two
 * lines of step 1. Every other configuration holds the other chat service, alone, or beside
 * this one where the run has `force`, and is not written over: the run says that the
 * configuration has changed, as a run that keeps the machine says it, and ends as `failed`
 * with no file written; run again, the command does what the table says of the file that is
 * there now.
 *
 * **Adding, and starting one over.** Such a run keeps the machine: its name, the agent, the
 * projects, the limits and the section of the other chat service stay what `config.json` has,
 * `agent.env` and the secrets file of the other chat service are not written, and nothing is
 * asked that the machine has answered.
 *
 * - The first line says what the run does and what it leaves as it is.
 * - Step 1 makes sure of what this run writes: the secrets file of this chat service and
 *   `config.json`. What stands where `agent.env` goes is nothing to it.
 * - Asked is what this chat service needs, in the words and under the rules it is asked for on
 *   a machine without a configuration. Slack: steps 2 to 4. Discord: steps D3 to D6. The proof
 *   names the machine by the name the configuration holds, which nobody typed now and which
 *   goes to chat all the same: a name that is shaped like a Slack token or is a secret that a
 *   file of the setup holds ends the run as `failed` before anything is asked, and a name that
 *   turns out to be the bot token ends it before anything is sent, as in steps D2 and D3.
 * - Written is the secrets file of this chat service, unless it holds what the conversation
 *   came to, and after it `config.json`: the JSON the file held with the section of this chat
 *   service set, and every other key as the file has it and in its order. A section that is
 *   new stands beside the one of the other chat service, the two in the order of
 *   `CHAT_SERVICES`. A section that is replaced stands where it stood, and holds what this
 *   conversation found and nothing of what it held before. The text is laid out as `init` lays
 *   a configuration out, and is checked as the daemon reads the configuration of a machine of
 *   both before any file is written.
 * - The configuration as it was is kept as `config.json.bak`: the file itself, under that name.
 * - Nothing is written over a configuration that is no longer the one step 1 read, whether a
 *   project was registered meanwhile, the file was changed by hand or it cannot be read any
 *   more: a line says that it has changed, and the run ends as `failed` with no file written.
 * - The last two lines name `doctor` and `service start`. The lines about `deploy` and
 *   `service install` are those of a machine that has no release and no service yet.
 *
 * **What a run that starts over drops.** A machine that is started over holds what its
 * conversation asked for, and a chat service that is started over on a machine of both holds
 * in its section what its conversation found. What the old configuration held beyond that is
 * not in the new one: the other projects, the settings of a project (`network`, `allowWrite`,
 * `secretNames`, `instructions`), `limits`, `notify`, the effort of an agent, another agent,
 * the log channel of Slack. A cap on the tokens of a day that the owner lowered would come
 * back to its default without a word. So a line after the one about the backup names every
 * place the old file holds and the new one does not, and says that it is in `config.json.bak`.
 * A place is named as the file has it, by its keys from the top with a dot between them, and
 * the highest key that is missing stands for all below it: `limits`, `notify`,
 * `agents.claude.effort`, `slack.logChannelId`, `projects.<alias>` for a project the new
 * configuration does not hold, `projects.<alias>.network` for a setting of a project it holds.
 * The places stand in the order of the old file. The line names keys and never a value. A key
 * is shown as a terminal shows it safely: letters, digits, `-` and `_`, cut after
 * `PLACE_SHOWN` characters, and a `?` in the place of a key that holds anything else or that
 * is a secret `init` knows, by its shape or from the conversation. There is no such line where
 * the new configuration holds every place of the old one, and none for a run that adds.
 *
 * **The files of a run that writes over a configuration** take their places in one sequence,
 * whichever run it is (`putInPlace`). Every file is complete under its temporary name before
 * any of them moves. The backup of an earlier run steps aside as `config.json.bak.old`, the
 * configuration as it was becomes `config.json.bak`, and then each file takes its place, the
 * secrets files first and `config.json` last. The backup of the earlier run is gone only once
 * the new configuration is in its place. When a file cannot be prepared or cannot take its
 * place, the temporary files are removed, and what goes back depends on the run:
 *
 * - A run that keeps the machine puts the configuration back under its name, and the backup
 *   of the earlier run under its own, and the lines say exactly what is where: that no file
 *   was written, where nothing took its place; or that the secrets file is the new one and
 *   `config.json` the configuration as it was, with the command to run again; or, where the
 *   configuration could not be put back either, that it is in `config.json.bak` and that there
 *   is no `config.json`, with how to put it back by hand.
 * - A run that starts the machine over puts both back where no file took its place, and says
 *   that no file was written. Where a secrets file took its place, the configuration as it was
 *   stays `config.json.bak`: an old configuration never stands beside new secrets, and without
 *   a `config.json` the half-written setup is taken for unfinished. The lines say that the
 *   setup was not finished, that the configuration as it was is in `config.json.bak` and that
 *   there is no `config.json`, and to run the command of the conversation again, without
 *   `--force`. They say the same where no file took its place and the configuration could not
 *   be put back under its name either.
 * - Where the backup of an earlier run could not go back under its name, or stays aside
 *   because the configuration keeps the name of the backup, a line says that it is in
 *   `config.json.bak.old`.
 *
 * In no case is a machine left without a word that says where its configuration is.
 *
 * **Taking one away** (`removeChatService`) asks nothing. On a machine of both it writes
 * `config.json` without the section of the chat service, every other key as the file has it
 * and in its order, and keeps the configuration as it was as `config.json.bak`. What is left
 * is a configuration of the other chat service, as the daemon reads one: no rule of the
 * configuration relates the two sections. It touches no other file: the secrets file of that
 * chat service stays where it is. Its lines say, in this order: what becomes of what the chat
 * service left in the state file (what was still to be sent there is given up at the next
 * start of the daemon and sent nowhere; its task threads stay on record for as long as the
 * runner keeps a thread, `SESSION_RETENTION_MS` from the last use of each thread and not from
 * the removal, and go on when the chat service is added again with the same place); that the
 * section was taken out; where the configuration as it was is; that the secrets file stays,
 * with the command that deletes it, where such a file is there; and `doctor` and `service
 * start`. It refuses in one line, and changes nothing, on a machine without a configuration,
 * on a machine that is not set up for that chat service and on a machine that has no other
 * one; where `config.json` cannot be read as a configuration it refuses in the lines of such a
 * file. A file that cannot take its place is said as above. It never throws.
 *
 * No run that goes on is for a machine whose daemon runs: a daemon reads its configuration
 * when it starts, and one that holds the chat service of the conversation would be handed the
 * pairing message as a task. That holds on a machine without a `config.json` as well: a
 * daemon that started before its configuration was moved away runs on. Whether a daemon runs
 * is not looked at here. The caller makes sure of it before it calls, for every run that goes
 * on to a conversation or to a removal (the command line, `cli.ts`).
 *
 * # Rules
 *
 * - Before step 8 `init` does two things to the disk and no more: in step 1 it makes the
 *   configuration directory, closes it to everybody but the owner and leaves no file in it, and
 *   in step 7 it makes the project directory. No file of the setup is written before step 8.
 * - A question is asked at most `ASK_LIMIT` times; after that `init` ends as `failed`. Input that
 *   ends (the prompter rejects) ends `init` as `cancelled`. In both cases no file was written.
 * - Secrets never appear in a line `init` shows, in an error, or in `config.json`. A token or key
 *   is never echoed back, not even in part. Identifiers of the workspace and of the owner are
 *   written to `config.json` and are not shown either.
 * - The bot token of Discord is held to the same. It is the default of no question, it is
 *   written to `discord.env` and nowhere else, and neither a line `init` shows nor the line it
 *   sends to chat holds it. It has no shape to know it by, so it is known from the moment it is
 *   typed: no later answer may be it, and the name that was typed before it ends the
 *   conversation when it turns out to be it. Of Discord `init` shows two kinds of names, of a
 *   server and of an account, each on one line and without a character a terminal acts on, and
 *   the address that invites the bot, which names the application; no other identifier.
 * - Of what was typed, the machine name alone goes to chat (step D6). It is none of the secrets
 *   `init` knows by then: a Slack token by its shape, the bot token, a secret that a file of the
 *   setup holds. The key of step D7 is typed after it: a name that turns out to be that key is
 *   not written to `config.json` (step 8), and has been sent by then.
 * - A value taken from a file, from Slack or from Discord is never trusted to be well-formed:
 *   what does not pass the rules of the configuration is treated as missing.
 * - What `init` shows is Korean, one fact or question per line.
 * - `runInit` never rejects.
 *
 * # Pairing (`pairWithOwner`)
 *
 * The real `deps.pair`. It connects to Slack with the two tokens (`createSlackAdapter`), calls
 * `listening` once the connection is open, and resolves with the sender of the first message
 * that
 * - is a direct message to the bot (`channelType` `im`), written by a person (no bot, no
 *   subtype), in the workspace of the bot token, and
 * - whose text, without surrounding whitespace, is exactly the code.
 *
 * It then marks that message with a reaction, closes the connection and resolves. A direct
 * message of a person with another text is a wrong try; after `PAIRING_WRONG_LIMIT` wrong tries
 * it closes the connection and rejects, because somebody is guessing. Wrong tries are counted by
 * message: one that Slack delivers a second time is the same try. Every other message neither
 * pairs nor counts: one of a bot or an app, an edit, a deletion, a file, one of another
 * workspace, one in a channel. It rejects when its signal fires, when Slack refuses the tokens,
 * when the connection cannot be opened, and when the connection ends for good while it waits
 * (Slack refuses the app-level token as the connection is made again, `adapters/slack.ts`): no
 * message can come then. A pairing that ends before its connection is open has not called
 * `listening`. Whatever happens, no connection is left open.
 *
 * The pairing of Discord and its proof are `pairInChannel` and `proveChannel` of
 * `adapters/discord-pairing.ts`, which the command line hands in as `deps.pair` and
 * `deps.prove`.
 *
 * # The person's own Claude Code setup (`importClaudeSettings`)
 *
 * The real `deps.importClaude`. It returns the Bedrock key, the region and the model that the
 * `env` of `<home>/.claude/settings.json` names, each only when it is non-empty text of one line.
 * A file that is missing, unreadable or of another shape gives nothing; what stands in its place
 * and is no regular file is unreadable, and is not waited for. A home that is no absolute path
 * gives nothing either, and nothing is read for it: no file is looked for relative to the
 * directory the program happens to run in. It never throws.
 */

import {
  chmodSync,
  closeSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import type { ApplicationAnswer, BotAnswer, GuildsAnswer } from './adapters/discord-check.ts';
import type { Paired, PairingNote, PermissionName, Proof, ProofStep } from './adapters/discord-pairing.ts';
import {
  PairingError as ChannelPairingError,
  inertText,
  invitationAddress,
  isPairingCode,
  PAIRING_TRY_LIMIT,
  PERMISSION_SHOWN,
  PROOF_NEEDS,
  SESSION_STARTS_KEPT,
} from './adapters/discord-pairing.ts';
import { isDiscordId } from './adapters/discord-place.ts';
import { isSendableToken } from './adapters/discord-rest-shape.ts';
import { createProjects, LaunchError } from './adapters/launch.ts';
import { createPathIo } from './adapters/path-io.ts';
import type { SlackIdentity } from './adapters/slack.ts';
import { createSlackAdapter, SLACK_ERROR_CODES } from './adapters/slack.ts';
import type { AppTokenAnswer, BotTokenAnswer, Manifest, SlackRefusal } from './adapters/slack-check.ts';
import { requiredBotScopes, tokenShape } from './adapters/slack-check.ts';
import { DISCORD_BOT_TOKEN, SECRETS_FILES } from './chat.ts';
import type { ChatServiceName, Config, ConfigFound, ConfigUnreadable } from './config.ts';
import {
  AMBIGUOUS_ALIASES,
  aliasFromPath,
  bridgePaths,
  CHAT_SERVICES,
  ConfigError,
  configFound,
  isCredentialText,
  loadSecrets,
  parseConfig,
  RESERVED_ALIASES,
  readRegularFile,
} from './config.ts';
import type { PathIo } from './core/paths.ts';
import { canonicalize, expandHome } from './core/paths.ts';
import type { Inbound, MessageRef } from './core/types.ts';
import type { Logger } from './ports.ts';

/** How long a pairing has from its start: to open its connection, and for the pairing message to arrive. */
export const PAIRING_TIMEOUT_MS = 5 * 60_000;

/** How many direct messages with a wrong code end the pairing. */
export const PAIRING_WRONG_LIMIT = 5;

/** How many digits a pairing code has. */
export const PAIRING_CODE_DIGITS = 8;

/** How often one question is asked before `init` gives up. */
export const ASK_LIMIT = 3;

/** How many digits the number has that the person types to make an account the owner (step D5). */
export const CONFIRMATION_DIGITS = 3;

/**
 * How many fresh codes are drawn for that number before `init` gives up. Of the thousand ways
 * a code can begin, at most five give no number.
 */
export const CONFIRMATION_DRAWS = 5;

/**
 * How long that number has to be on the screen before a line is taken as an answer to the
 * question that names it: longer than the terminal takes to hand over a line that waited, and
 * shorter than anybody takes to read a number and type it. The list of the servers the bot is
 * in has to be on the screen for as long before a line names one of them (step D4).
 */
export const CONFIRMATION_READ_MS = 1000;

/** The terminal, as `init` uses it. */
export type Prompter = {
  /** Shows one line. */
  say(line: string): void;
  /**
   * Asks a question and resolves with the answer without surrounding whitespace; an empty answer
   * gives `default` when there is one. With `secret` the input is not shown while it is typed.
   * Rejects when the input ends before an answer came.
   */
  ask(question: string, options?: { secret?: boolean; default?: string }): Promise<string>;
};

export type InitDeps = {
  /** Home directory of the account. */
  home: string;
  prompter: Prompter;
  /** The machine's host name, for the default machine name. */
  hostname: string;
  /** The parsed app manifest: the scopes the app needs. */
  manifest: Manifest;
  /** Replace an existing configuration. */
  force: boolean;
  slack: {
    askBotToken(botToken: string): Promise<BotTokenAnswer>;
    askAppToken(appToken: string): Promise<AppTokenAnswer>;
  };
  /** A fresh pairing code: `PAIRING_CODE_DIGITS` decimal digits from a cryptographic source. */
  pairingCode(): string;
  /**
   * Waits for the owner. See "Pairing" in the header. It calls `listening` once, when its
   * connection is open and a message would be seen, and not at all when it fails before that.
   */
  pair(
    tokens: { botToken: string; appToken: string },
    expected: { code: string; teamId: string },
    signal: AbortSignal,
    listening: () => void,
  ): Promise<{ userId: string }>;
  /**
   * Reads the Bedrock values of the person's own Claude Code setup. Only called after the person
   * said yes. Whatever it cannot find it leaves out; it never throws.
   */
  importClaude?(): { key?: string; region?: string; model?: string };
  /** Calls `fn` once after `ms` milliseconds; the returned function cancels it. */
  after(ms: number, fn: () => void): () => void;
};

/** What the conversation for Discord takes from the machine. */
export type DiscordInitDeps = {
  /** Home directory of the account. */
  home: string;
  prompter: Prompter;
  /** The machine's host name, for the default machine name. */
  hostname: string;
  /** Replace an existing configuration. */
  force: boolean;
  /** The questions to Discord that need no connection (`adapters/discord-check.ts`). */
  discord: {
    askBot(token: string): Promise<BotAnswer>;
    askApplication(token: string): Promise<ApplicationAnswer>;
    askGuilds(token: string): Promise<GuildsAnswer>;
  };
  /**
   * A fresh pairing code of Discord (`isPairingCode`), from a cryptographic source. It is asked
   * for the code of the pairing, and again, once the pairing has settled, for the digits of
   * the number that confirms the owner (step D5).
   */
  pairingCode(): string;
  /**
   * Waits for the pairing message (`pairInChannel` of `adapters/discord-pairing.ts`). It calls
   * `listening` once, when a message in the server would be seen, and not at all when it fails
   * before that; it calls `note` for a code that came where it makes nobody the owner; and it
   * resolves once its connection is closed.
   */
  pair(
    token: string,
    expected: { code: string; guildId: string },
    signal: AbortSignal,
    listening: () => void,
    note: (note: PairingNote) => void,
  ): Promise<Paired>;
  /**
   * Shows that the bot can work in the channel of the pairing message (`proveChannel` of
   * `adapters/discord-pairing.ts`): the one thing `init` writes to Discord.
   */
  prove(
    token: string,
    place: { channelId: string; messageId: string },
    said: { threadName: string; text: string },
  ): Promise<Proof>;
  /**
   * Reads the Bedrock values of the person's own Claude Code setup. Only called after the person
   * said yes. Whatever it cannot find it leaves out; it never throws.
   */
  importClaude?(): { key?: string; region?: string; model?: string };
  /** Calls `fn` once after `ms` milliseconds; the returned function cancels it. */
  after(ms: number, fn: () => void): () => void;
};

/** What both conversations take from the machine. */
type CommonDeps = Pick<InitDeps, 'home' | 'prompter' | 'hostname' | 'force' | 'importClaude' | 'after'>;

/**
 * How the conversation ended. `files` are the paths of the files that were written, in the order
 * they took their places: a file whose values were kept is not among them (step 8 of the header).
 */
export type InitResult =
  | { outcome: 'configured'; files: string[] }
  | { outcome: 'already_configured' }
  | { outcome: 'cancelled' }
  | { outcome: 'failed' };

// ----------------------------------------------------------------------------- what init writes and says

const SLACK_BOT_TOKEN = 'SLACK_BOT_TOKEN';
const SLACK_APP_TOKEN = 'SLACK_APP_TOKEN';
const BEDROCK_KEY = 'AWS_BEARER_TOKEN_BEDROCK';

/** Where the first project is unless the person says otherwise. */
const PROJECT_DEFAULT = '~/agent-scratch';
const REGION_DEFAULT = 'us-east-1';
/** How much of the host name's first label is offered as the machine name. */
const MACHINE_NAME_LENGTH = 40;
/** The configuration directory as a line names it: its place below anybody's home directory. */
const CONFIG_DIR_SHOWN = '~/.config/slack-agent-bridge';
/**
 * For how many days the runner keeps the record of a thread that is at rest, as a line of
 * `removeChatService` names it: `SESSION_RETENTION_MS` of `core/sessions.ts`, in days. The
 * runner counts them from the last use of the thread.
 */
const THREADS_KEPT_DAYS = 90;

type TokenKind = 'bot' | 'app';

/**
 * A word from outside (a scope of the manifest, an error code of Slack or of the system) as a
 * line may show it: itself when it is short and plain, a mark otherwise.
 */
function plain(word: string): string {
  return /^[A-Za-z0-9:._-]{1,80}$/.test(word) ? word : '?';
}

function inBrackets(code: string | undefined): string {
  return code === undefined ? '' : ` (${plain(code)})`;
}

/**
 * A chat service as a line names it: its name alone and with the particles that follow it, the
 * word for the place its task threads are known by, and the command of its conversation.
 */
const SHOWN: Readonly<
  Record<
    ChatServiceName,
    { name: string; object: string; subject: string; as: string; samePlace: string; command: string }
  >
> = {
  slack: {
    name: 'Slack',
    object: 'Slack을',
    subject: 'Slack이',
    as: 'Slack으로',
    samePlace: '같은 앱으로',
    command: 'init',
  },
  discord: {
    name: 'Discord',
    object: 'Discord를',
    subject: 'Discord가',
    as: 'Discord로',
    samePlace: '같은 채널로',
    command: 'init --discord',
  },
};

/** The other chat service of the two. */
function otherThan(service: ChatServiceName): ChatServiceName {
  return service === 'slack' ? 'discord' : 'slack';
}

/** A command as the thing a sentence says to run: with the particle its last word takes. */
function toRun(command: string): string {
  return `${command}${command.endsWith('init') ? '을' : '를'}`;
}

/** The sentence that says to run a command again, the command as it was run. */
function again(command: string): string {
  return `${toRun(command)} 다시 실행하세요.`;
}

/**
 * Every line and question of the conversation. None is built from an answer, a token, a key or
 * an identifier of the workspace or of a person: beyond its own words a line names only scopes
 * of the manifest, error codes the bridge knows, file names, the configuration directory by its
 * place below a home directory, the words the configuration takes for no alias, the two chat
 * services and the commands of `init`, the pairing code, and the places of a configuration by
 * their keys (`droppedPlaces`). The one line that is not written here is the bridge's own
 * sentence about a directory it refuses to work in.
 *
 * The lines about a `config.json` that cannot be read (`unreadable`, `cannotOpen`,
 * `fromTheBeginning`) and about a machine of the other chat service (`otherStays`,
 * `inPlaceOfOther`) the command line says as well, before this module is loaded: the sentences
 * stand in both, and `test/unit/cli-table.test.ts` holds the two to one text.
 */
const SAY = {
  unexpected: '예상하지 못한 오류로 설정을 중단합니다.',
  nothingWritten: '설정 파일은 쓰지 않았습니다.',
  inputEnded: '입력이 끝나 설정을 중단합니다.',
  askedTooOften: `같은 질문을 ${ASK_LIMIT}번 넘게 물을 수 없어 설정을 중단합니다.`,
  yesOrNo: 'y 또는 n으로 답해 주세요.',
  empty: '값이 비어 있습니다.',
  unstorable: '이 값에는 파일에 저장할 수 없는 문자가 있습니다.',
  secretHere: '토큰이나 키는 여기에 쓸 수 없습니다.',
  secretInConfig: '설정에 토큰이나 키와 같은 값이 있어 쓰지 않았습니다.',

  alreadyConfigured: '이 머신은 이미 설정되어 있습니다.',
  useForce: '다시 설정하려면 init --force를 실행하세요.',
  unreadable:
    'config.json을 설정으로 읽을 수 없어 아무것도 바꾸지 않았습니다. ' +
    'doctor 명령으로 원인을 확인해 고친 뒤 다시 실행해 주세요.',
  cannotOpen: (code: string | undefined): string =>
    `config.json 파일을 열 수 없어 아무것도 바꾸지 않았습니다${inBrackets(code)}. ` +
    '파일의 소유자와 권한을 고친 뒤 다시 실행해 주세요.',
  /** @param service The chat service of the conversation that says it; undefined for a removal, which names both commands. */
  fromTheBeginning: (service: ChatServiceName | undefined): string => {
    const commands =
      service === undefined ? `${SHOWN.slack.command} 또는 ${SHOWN.discord.command}` : SHOWN[service].command;
    return `설정을 버리고 처음부터 다시 하려면, 데몬을 멈추고 config.json을 config.json.broken으로 옮긴 뒤 ${toRun(commands)} 실행해 주세요.`;
  },
  otherStays: (service: ChatServiceName): string =>
    `이 머신은 ${SHOWN[otherThan(service)].as} 설정되어 있어 아무것도 바꾸지 않았습니다. ` +
    `${SHOWN[service].object} 더하려면 --force 없이 ${toRun(SHOWN[service].command)} 실행해 주세요.`,
  inPlaceOfOther: (service: ChatServiceName): string => {
    const other = SHOWN[otherThan(service)];
    const { object } = SHOWN[service];
    return `${other.name} 대신 ${object} 쓰려면 ${object} 더한 뒤 ${other.command} --remove로 ${other.object} 빼 주세요.`;
  },
  bothForms: (service: ChatServiceName): string => {
    const { name, object, command } = SHOWN[service];
    return (
      'Slack과 Discord를 함께 쓰는 머신입니다. ' +
      `${name} 설정만 다시 하려면 ${command} --force를, ${object} 빼려면 ${command} --remove를 실행하세요.`
    );
  },
  adding: (service: ChatServiceName): string =>
    `${SHOWN[otherThan(service)].as} 설정된 머신에 ${SHOWN[service].object} 추가합니다. ` +
    '머신 이름, 에이전트 설정, 프로젝트는 그대로 둡니다.',
  startingOne: (service: ChatServiceName): string =>
    `Slack과 Discord를 함께 쓰는 머신에서 ${SHOWN[service].name} 설정만 다시 합니다. ` +
    `${SHOWN[otherThan(service)].name} 설정, 머신 이름, 에이전트 설정, 프로젝트는 그대로 둡니다.`,

  noAccess: (code: string | undefined): string =>
    `설정 디렉터리(${CONFIG_DIR_SHOWN})에 접근할 수 없습니다${inBrackets(code)}.`,
  noConfigDir: (code: string | undefined): string =>
    `설정 디렉터리(${CONFIG_DIR_SHOWN})를 소유자 전용으로 만들지 못했습니다${inBrackets(code)}.`,
  inTheWay: (names: readonly string[]): string =>
    `설정 디렉터리(${CONFIG_DIR_SHOWN})의 ${names.join(', ')} 자리에 일반 파일이 아닌 것이 있습니다.`,
  notWritable: (code: string | undefined): string =>
    `설정 디렉터리(${CONFIG_DIR_SHOWN})에 파일을 쓸 수 없습니다${inBrackets(code)}.`,

  keepTokens: 'slack.env에 있는 Slack 토큰을 그대로 쓸까요? (y/n)',
  token: (kind: TokenKind): string =>
    kind === 'bot'
      ? '봇 토큰 (xoxb-로 시작, 입력은 화면에 보이지 않습니다):'
      : '앱 토큰 (xapp-로 시작, 입력은 화면에 보이지 않습니다):',
  tokenShape: (kind: TokenKind): string =>
    kind === 'bot' ? '봇 토큰은 xoxb-로 시작해야 합니다.' : '앱 토큰은 xapp-로 시작해야 합니다.',

  askingSlack: 'Slack에 토큰을 확인합니다.',
  refused: (kind: TokenKind, code: string | undefined): string =>
    `Slack이 ${kind === 'bot' ? '봇' : '앱'} 토큰을 받아들이지 않았습니다${inBrackets(code)}.`,
  unreachable: 'Slack에서 답을 받지 못했습니다.',
  retry: '다시 시도할까요? (y/n)',
  gaveUp: 'Slack에 확인하지 못해 설정을 중단합니다.',
  missingScopes: (scopes: readonly string[]): string =>
    `봇 토큰에 권한(${scopes.map(plain).join(', ')})이 없습니다. 매니페스트로 앱을 다시 설치해 주세요.`,
  confirmed: 'Slack이 두 토큰을 확인했습니다.',

  noCode: '페어링 코드를 만들지 못했습니다.',
  pairing: '이 머신의 소유자를 정합니다.',
  connecting: 'Slack에 연결합니다.',
  waiting: `지금부터 ${Math.round(PAIRING_TIMEOUT_MS / 60_000)}분 동안 페어링 코드를 기다립니다.`,
  sendCode: (code: string): string => `Slack에서 이 봇에게 DM으로 이 코드를 보내세요: ${code}`,
  noMessage: '시간 안에 코드가 오지 않았습니다.',
  wrongCodes: `틀린 코드가 ${PAIRING_WRONG_LIMIT}번 와서 페어링을 중단했습니다.`,
  notPaired: 'Slack에 연결해 코드를 받지 못했습니다.',
  ownerUnreadable: '코드를 보낸 사용자를 Slack의 답에서 읽지 못했습니다.',
  paired: '코드를 보낸 사람이 이 머신의 소유자입니다.',

  machine: '이 머신의 이름:',
  machineRule: `이름은 ${MACHINE_NAME_LENGTH}자 이하의 한 줄이고, 공백으로 시작하거나 끝날 수 없습니다.`,
  machineUnseen: '이름에 제어 문자나 보이지 않는 문자가 섞여 있습니다.',

  keepCredential: 'agent.env에 있는 Bedrock 자격증명을 그대로 쓸까요? (y/n)',
  importClaude: 'Claude Code 설정에 있는 Bedrock 값을 가져올까요? (y/n)',
  imported: (names: readonly string[]): string =>
    names.length === 0
      ? 'Claude Code 설정에서 쓸 수 있는 값을 찾지 못했습니다.'
      : `Claude Code 설정에서 가져왔습니다: ${names.join(', ')}`,
  key: 'Bedrock API 키 (입력은 화면에 보이지 않습니다):',
  notAKey: 'Slack 토큰은 Bedrock 키로 쓸 수 없습니다.',
  notInAKey: '키에 공백이나 보이지 않는 문자, 또는 키에 쓰이지 않는 문자가 섞여 있습니다.',
  region: 'AWS 리전:',
  regionRule: 'us-east-1 같은 AWS 리전 이름이어야 합니다.',
  regionUnseen: '리전 이름에 제어 문자나 보이지 않는 문자가 섞여 있습니다.',
  model: 'Bedrock 모델 ID:',
  modelRule: '모델 ID는 공백, 따옴표, 역슬래시가 없는 한 낱말이어야 합니다.',
  modelUnseen: '모델 ID에 보이지 않는 문자나 영문·숫자·기호가 아닌 문자가 섞여 있습니다.',

  project: '첫 프로젝트의 디렉터리:',
  pathRule: '절대 경로나 ~/로 시작하는 경로여야 하고, 홈 디렉터리와 보호된 경로는 쓸 수 없습니다.',
  pathUnseen: '경로에 제어 문자나 보이지 않는 문자가 섞여 있습니다.',
  notCreated: (code: string | undefined): string => `디렉터리를 만들지 못했습니다${inBrackets(code)}.`,
  created: '프로젝트 디렉터리를 만들었습니다.',
  alias: (service: ChatServiceName): string =>
    `첫 프로젝트의 별칭 (${service === 'discord' ? 'Discord' : 'Slack'}에서 이 프로젝트를 부르는 이름):`,
  aliasRule:
    '별칭은 영문 소문자나 숫자로 시작하고 영문 소문자, 숫자, -, _만 쓸 수 있습니다. ' +
    `숫자만으로 된 이름과 다음 낱말은 쓸 수 없습니다: ${[...RESERVED_ALIASES, ...AMBIGUOUS_ALIASES].join(', ')}`,
  aliasUnseen: '별칭에 제어 문자나 보이지 않는 문자가 섞여 있습니다.',

  invalid: (keys: readonly string[]): string =>
    `만든 설정이 규칙에 맞지 않습니다 (${keys.map(plain).join(', ')}).`,
  notWritten: (code: string | undefined): string => `설정 파일을 쓰지 못했습니다${inBrackets(code)}.`,
  halfWritten: '설정이 끝나지 않았습니다.',
  runAgain: 'init을 다시 실행하세요.',
  written: (names: readonly string[]): string => `설정 파일을 썼습니다: ${names.join(', ')}`,
  backedUp: '이전 설정은 config.json.bak으로 남겼습니다.',
  dropped: (places: readonly string[]): string =>
    `새 설정에 없는 이전 설정의 항목은 config.json.bak에 남아 있습니다: ${places.join(', ')}`,
  nextDoctor: '다음 단계: doctor 명령으로 이 머신을 점검하세요.',
  nextDeploy: '그다음: deploy 명령으로 릴리스를 만드세요.',
  nextService: '마지막으로: service install 명령으로 서비스를 등록하고 시작하세요.',
  nextDev: '릴리스 없이 작업 사본의 코드로 시험해 보려면 service install --dev를 실행하세요.',
  nextStart: '그다음: service start 명령으로 서비스를 시작하세요.',

  changed: '그사이에 config.json이 바뀌었습니다. 다시 실행해 주세요.',
  keptAsItWas: (names: readonly string[]): string =>
    `${names.join(', ')}는 새로 썼고, config.json은 이전 그대로입니다.`,
  secretsPlaced: (names: readonly string[]): string => `${names.join(', ')}는 새로 썼습니다.`,
  configAside: '이전 설정은 config.json.bak에 있고, config.json은 없습니다.',
  earlierAside: '그 전에 남겨 둔 백업은 config.json.bak.old에 있습니다.',
  putBack: (command: string): string => `config.json.bak의 이름을 config.json으로 바꾼 뒤 ${again(command)}`,
} as const;

/**
 * The lines of `removeChatService`. Beyond its own words a line names a chat service, a file
 * name and the configuration directory by its place below a home directory.
 */
const ON_REMOVAL = {
  notSetUp: '이 머신은 아직 설정되어 있지 않아 뺄 채팅 서비스가 없습니다.',
  notConfigured: (service: ChatServiceName): string =>
    `이 머신에는 ${SHOWN[service].subject} 설정되어 있지 않습니다.`,
  onlyService: (service: ChatServiceName): string =>
    `이 머신의 채팅 서비스는 ${SHOWN[service].name} 하나뿐이어서 뺄 수 없습니다.`,
  givenUp: (service: ChatServiceName): string =>
    `${SHOWN[service].name}에 아직 보내지 못한 메시지는 데몬이 다음에 시작할 때 어디에도 보내지 않고 버립니다.`,
  threadsKept: (service: ChatServiceName): string => {
    const { name, object, samePlace } = SHOWN[service];
    return (
      `${name}의 작업 스레드 기록은 각 스레드를 마지막으로 쓴 날부터 ${THREADS_KEPT_DAYS}일 동안 남고, ` +
      `${samePlace} ${object} 다시 추가하면 그 스레드에서 이어갈 수 있습니다.`
    );
  },
  removed: (service: ChatServiceName): string => `config.json에서 ${SHOWN[service].name} 항목을 뺐습니다.`,
  secretsLeft: (name: string): string =>
    `${name}는 그대로 두었습니다. 더 쓰지 않는다면 rm ${CONFIG_DIR_SHOWN}/${name} 명령으로 지우세요.`,
} as const;

/**
 * The lines and questions of the conversation for Discord, beside those of `SAY` that the two
 * conversations share. Beyond its own words a line names a server or an account by the name
 * Discord gave it (`shownName`), the address that invites the bot, the pairing code, the number
 * that confirms the owner, permissions as the client of Discord shows them, the status and the
 * code of an answer, and a time in hours and minutes. None is built from a token, a key or an
 * id, but for that address, which names the application.
 *
 * `threadName` and `channelLine` are not shown at the terminal: they are what the proof sends to
 * chat. `channelLine` is handed the machine name as inert text.
 */
const ON_DISCORD = {
  useForce: '다시 설정하려면 init --discord --force를 실행하세요.',

  token: '봇 토큰 (Developer Portal의 Bot 페이지에서 받은 것, 입력은 화면에 보이지 않습니다):',
  tokenForm: '토큰에 공백이나 보이지 않는 문자, 또는 토큰에 쓰이지 않는 문자가 섞여 있습니다.',
  asking: 'Discord에 토큰을 확인합니다.',
  tokenRefused: 'Discord가 봇 토큰을 거부했습니다.',
  tokenRepair: 'Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Reset Token으로 새 토큰을 받아 주세요.',
  contentOff: '애플리케이션의 Message Content Intent가 꺼져 있어 봇이 메시지 내용을 읽을 수 없습니다.',
  contentRepair: 'Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Message Content Intent를 켜 주세요.',
  endpointSet:
    '애플리케이션에 Interactions Endpoint URL이 설정되어 있어 버튼을 눌러도 브리지에 전해지지 않습니다.',
  endpointRepair:
    'Developer Portal에서 애플리케이션의 General Information 페이지에 있는 Interactions Endpoint URL을 비워 주세요.',
  tokenAgain: '고친 뒤 토큰을 다시 입력해 주세요.',
  publicBot: '누구나 이 봇을 자기 서버에 추가할 수 있습니다.',
  publicRepair: 'Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Public Bot을 꺼 주세요.',
  unreachable: 'Discord에서 답을 받지 못했습니다.',
  gaveUp: 'Discord에 확인하지 못해 설정을 중단합니다.',
  confirmed: 'Discord가 봇 토큰을 확인했습니다.',
  notAKey: 'Discord 봇 토큰은 Bedrock 키로 쓸 수 없습니다.',

  server: (name: string): string =>
    name === '' ? '봇이 서버 한 곳에 들어가 있습니다.' : `봇이 들어가 있는 서버: ${name}`,
  noServer: '봇이 아직 어느 서버에도 들어가 있지 않습니다.',
  invite: (address: string): string =>
    `소유자 혼자 쓰는 서버를 정하고, 브라우저에서 이 주소를 열어 봇을 그 서버에 추가해 주세요: ${address}`,
  invited: '봇을 서버에 추가한 뒤 Enter를 누르세요:',
  codeGrantOn:
    '애플리케이션의 Requires OAuth2 Code Grant가 켜져 있어 봇을 서버에 추가하는 주소로는 봇을 추가할 수 없습니다.',
  codeGrantRepair:
    'Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Requires OAuth2 Code Grant를 꺼 주세요.',
  codeGrantOff: 'Requires OAuth2 Code Grant를 끈 뒤 Enter를 누르세요:',
  severalServers: (count: number): string => `봇이 서버 ${count}곳에 들어가 있습니다.`,
  ownServerAlone: '봇은 소유자 혼자 쓰는 서버 한 곳에만 들어가 있어야 합니다.',
  listed: (number: number, name: string): string => `${number}번: ${name === '' ? '(이름 없음)' : name}`,
  whichServer: '이 머신이 쓸 서버의 번호:',
  serverNumber: (count: number): string => `1부터 ${count}까지의 번호로 답해 주세요.`,
  serverTypedAhead: '서버 목록이 화면에 나온 뒤에 입력한 줄만 받습니다.',
  chosenServer: (number: number, name: string): string =>
    `이 머신이 쓸 서버: ${name === '' ? `${number}번 (이름 없음)` : name}`,

  pairing: '이 머신의 소유자와 채널을 정합니다.',
  connecting: 'Discord에 연결합니다.',
  writeCode: (code: string): string =>
    `이 머신의 채널로 쓸 텍스트 채널에 이 코드를 써 주세요 (스레드나 DM이 아니라 채널에 바로): ${code}`,
  notes: {
    in_thread: '스레드 안에 쓴 코드는 받지 않습니다. 채널에 바로 써 주세요.',
    in_dm: 'DM으로 보낸 코드는 받지 않습니다. 서버의 텍스트 채널에 써 주세요.',
    elsewhere: '코드가 온 곳은 텍스트 채널이 아닙니다. 서버의 텍스트 채널에 써 주세요.',
    unchecked: '코드가 온 채널을 Discord에 확인하지 못했습니다. 코드를 한 번 더 써 주세요.',
  },
  inOtherServer: (server: string): string =>
    server === ''
      ? '다른 서버에 쓴 코드는 받지 않습니다. 이 머신이 쓸 서버의 텍스트 채널에 써 주세요.'
      : `다른 서버에 쓴 코드는 받지 않습니다. 이 서버의 텍스트 채널에 써 주세요: ${server}`,
  notSeen:
    'DM으로 보낸 코드와 봇이 볼 수 없는 채널에 쓴 코드는 오지 않습니다. ' +
    '서버의 텍스트 채널에 쓰고, 그 채널에서 봇에게 View Channels 권한이 있는지 확인해 주세요.',
  tries: `받을 수 없는 코드가 ${PAIRING_TRY_LIMIT}번 와서 페어링을 중단했습니다.`,
  fewStarts: `Discord가 하루에 허용하는 세션 시작 횟수가 ${SESSION_STARTS_KEPT}번 아래로 남아 연결하지 않았습니다.`,
  startsBack: (after: string | undefined): string =>
    after === undefined
      ? '횟수가 다시 채워진 뒤에 다시 실행해 주세요.'
      : `횟수는 ${after}쯤 뒤에 다시 채워집니다. 그 뒤에 다시 실행해 주세요.`,
  intentsRefused: 'Discord가 봇이 요청한 인텐트를 허용하지 않았습니다.',
  notPaired: 'Discord에 연결해 코드를 받지 못했습니다.',
  writerUnreadable: '코드를 쓴 계정을 Discord의 답에서 읽지 못했습니다.',
  writer: (name: string): string => `코드를 쓴 계정: ${name}`,
  notTheMaker: '이 계정은 Developer Portal에서 봇 애플리케이션을 가진 계정이 아닙니다.',
  noNumber: '확인 번호를 만들지 못했습니다.',
  isOwner: (number: string): string =>
    `이 계정이 이 머신의 소유자입니까? 맞으면 확인 번호 ${number}, 아니면 n을 입력하세요:`,
  numberOrNo: `확인 번호 ${CONFIRMATION_DIGITS}자리 또는 n으로 답해 주세요.`,
  typedAhead: '확인 번호가 화면에 나온 뒤에 입력한 줄만 받습니다.',
  notOwner: '소유자가 아니라고 답해 설정을 중단합니다.',
  pairAgain: (force: boolean): string =>
    `init --discord${force ? ' --force' : ''}를 다시 실행하고, 새로 나오는 코드를 소유자가 될 계정으로 써 주세요.`,
  paired: '이 계정이 이 머신의 소유자이고, 코드를 쓴 채널이 이 머신의 채널입니다.',

  proving: '봇이 그 채널에서 일할 수 있는지 확인합니다.',
  stepFailed: {
    react: '봇이 코드를 쓴 메시지에 반응을 달지 못했습니다.',
    thread: '봇이 코드를 쓴 메시지에 스레드를 시작하지 못했습니다.',
    post: '봇이 그 스레드에 글을 쓰지 못했습니다.',
  },
  lacks: (names: readonly string[]): string => `그 채널에서 봇에게 이 권한이 없습니다: ${names.join(', ')}`,
  grant:
    'Discord의 서버 설정 > 역할에서 봇의 역할에 그 권한을 주거나, 그 채널의 채널 편집 > 권한에서 봇에게 허용한 뒤 다시 실행해 주세요.',
  refused: (numbers: string): string => `Discord가 그 요청을 받아 주지 않았습니다${numbers}.`,
  proved: '봇이 코드를 쓴 메시지에 반응을 달고, 스레드를 시작하고, 그 스레드에 글을 썼습니다.',

  runAgain: 'init --discord를 다시 실행하세요.',

  threadName: '머신 연결',
  channelLine: (machine: string): string => `이 채널은 이제 머신 ${machine}의 채널입니다.`,
} as const;

// ----------------------------------------------------------------------------- steps and questions

/** How a step ends: with the value the next steps need, or with the outcome `init` ends with. */
type Step<T> = { ok: true; value: T } | { ok: false; outcome: 'cancelled' | 'failed' };

function got<T>(value: T): Step<T> {
  return { ok: true, value };
}

function stop(outcome: 'cancelled' | 'failed'): Step<never> {
  return { ok: false, outcome };
}

/** What a question makes of an answer: the value it stands for, or one line that says why not. */
type Verdict<T> = { ok: true; value: T } | { ok: false; why: string };

function accept<T>(value: T): Verdict<T> {
  return { ok: true, value };
}

function refuse(why: string): Verdict<never> {
  return { ok: false, why };
}

/** The questions of the conversation. Asking one again, in whatever step, counts against its limit. */
type QuestionId =
  | 'keep-tokens'
  | 'bot-token'
  | 'app-token'
  | 'retry'
  | 'machine'
  | 'keep-credential'
  | 'import'
  | 'key'
  | 'region'
  | 'model'
  | 'project'
  | 'alias'
  | 'discord-token'
  | 'invited'
  | 'code-grant'
  | 'server'
  | 'owner';

/**
 * The files of a setup. `chat` is the secrets file of the chat service the conversation sets
 * the machine up for: `slack.env`, or `discord.env`.
 */
type SetupFiles = { dir: string; chat: string; agent: string; config: string; backup: string };

/** One run of a conversation, with what that conversation takes from the machine. */
type Talk<Deps extends CommonDeps = CommonDeps> = {
  deps: Deps;
  /** The chat service the conversation sets the machine up for. */
  service: ChatServiceName;
  /** The home directory, as the daemon hands it to everything that reads the configuration. */
  home: string;
  files: SetupFiles;
  /** How often each question was asked so far. */
  asked: Map<QuestionId, number>;
  /**
   * The secrets the conversation holds that no shape tells: the key, typed, imported or kept,
   * and every bot token of Discord that was typed. A Slack token is known by its shape.
   */
  keys: Set<string>;
};

function say(talk: Talk, line: string): void {
  talk.deps.prompter.say(line);
}

/**
 * Whether a text is a key this conversation holds, or is shaped like a Slack token.
 *
 * Such a text is pasted into the wrong question by mistake, and what `config.json` holds is not
 * kept secret: the machine name stands in every card of the bridge and in the instructions of
 * every agent. So no value of the configuration may be one, whatever its rules say.
 */
function isSecret(talk: Talk, text: string): boolean {
  return talk.keys.has(text) || tokenShape(text) !== 'other';
}

/**
 * Asks one question until `check` accepts an answer. Every question of the conversation goes
 * through here, so the two rules that end it early live here and nowhere else: a question is
 * asked at most `ASK_LIMIT` times, and input that ends cancels the conversation.
 */
async function question<T>(
  talk: Talk,
  spec: {
    id: QuestionId;
    text: string;
    secret?: boolean;
    default?: string;
    check(answer: string): Verdict<T>;
  },
): Promise<Step<T>> {
  for (;;) {
    const before = talk.asked.get(spec.id) ?? 0;
    if (before >= ASK_LIMIT) {
      say(talk, SAY.askedTooOften);
      return stop('failed');
    }
    talk.asked.set(spec.id, before + 1);
    let answer: string;
    try {
      answer = await talk.deps.prompter.ask(spec.text, {
        ...(spec.secret === true ? { secret: true } : {}),
        ...(spec.default === undefined ? {} : { default: spec.default }),
      });
    } catch {
      say(talk, SAY.inputEnded);
      return stop('cancelled');
    }
    const verdict = spec.check(answer);
    if (verdict.ok) return got(verdict.value);
    say(talk, verdict.why);
  }
}

const YES: readonly string[] = ['y', 'yes', '예', '네'];
const NO: readonly string[] = ['n', 'no', '아니오', '아니요'];

/** What an answer to a question of yes or no stands for. */
function yesOrNo(answer: string): Verdict<boolean> {
  const word = answer.toLowerCase();
  if (YES.includes(word)) return accept(true);
  if (NO.includes(word)) return accept(false);
  return refuse(SAY.yesOrNo);
}

function yesNo(talk: Talk, id: QuestionId, text: string, fallback: boolean): Promise<Step<boolean>> {
  return question(talk, { id, text, default: fallback ? 'y' : 'n', check: yesOrNo });
}

// ----------------------------------------------------------------------------- the configuration's rules

/** What the conversation puts into `config.json`. */
type ConfigValues = {
  machine: string;
  teamId: string;
  ownerUserId: string;
  model: string;
  region: string;
  /** The alias of the first project. */
  alias: string;
  /** The directory of the first project, as the person wrote it. */
  path: string;
};

/**
 * The key of a value in the configuration, as `parseConfig` names it in an issue. The project
 * stands under its alias, so the keys of the alias and of the path are those of `values`.
 */
function configKey(field: keyof ConfigValues, values: ConfigValues): string {
  const keys: Readonly<Record<keyof ConfigValues, string>> = {
    machine: 'machine.name',
    teamId: 'slack.teamId',
    ownerUserId: 'slack.ownerUserId',
    model: 'agents.claude.model',
    region: 'agents.claude.region',
    alias: `projects.${values.alias}`,
    path: `projects.${values.alias}.path`,
  };
  return keys[field];
}

/** Values the configuration accepts, to stand beside the one value that is being judged. */
const ACCEPTED: ConfigValues = {
  machine: 'machine',
  teamId: 'T000000000',
  ownerUserId: 'U000000000',
  model: 'model',
  region: REGION_DEFAULT,
  alias: 'project',
  path: PROJECT_DEFAULT,
};

/** `config.json` as `init` writes it: one machine, one owner, one project, the Claude agent. */
function configJson(values: ConfigValues): unknown {
  return {
    machine: { name: values.machine },
    slack: { teamId: values.teamId, ownerUserId: values.ownerUserId },
    defaults: { agent: 'claude', project: values.alias },
    projects: { [values.alias]: { path: values.path } },
    agents: { claude: { model: values.model, region: values.region } },
  };
}

/**
 * Whether the configuration refuses `value` in the place of `field`. The question is put to
 * `parseConfig` itself, so `init` has no rule of its own that could drift from the daemon's.
 */
function refuses(home: string, field: keyof ConfigValues, value: string): boolean {
  const values: ConfigValues = { ...ACCEPTED, [field]: value };
  try {
    parseConfig(configJson(values), { home });
    return false;
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return error.issues.some((issue) => issue.key === configKey(field, values));
  }
}

// ----------------------------------------------------------------------------- secrets files

/** Every kind of line break: `loadSecrets` reads one line per value and stops a line at each of them. */
const LINE_BREAK = /[\n\r\u2028\u2029]/;

/**
 * The line of a secrets file that holds `value` under `name`, or undefined when no line that
 * `loadSecrets` reads would give the value back.
 *
 * `loadSecrets` knows no escapes: it takes a value without quotes only when it holds no
 * whitespace, and ends a quoted value at the next quote of the same kind. So a value cannot be
 * stored when it holds a line break, when it needs quotes and holds both kinds, or when it is
 * not well-formed text (a file cannot hold half of a surrogate pair).
 */
export function secretLine(name: string, value: string): string | undefined {
  if (!value.isWellFormed() || LINE_BREAK.test(value)) return undefined;
  const bare = value !== '' && !/\s/.test(value) && !value.startsWith('"') && !value.startsWith("'");
  if (bare) return `${name}=${value}`;
  if (!value.includes('"')) return `${name}="${value}"`;
  if (!value.includes("'")) return `${name}='${value}'`;
  return undefined;
}

/** What a secrets file holds, or undefined when `loadSecrets` cannot read it. Its reason is not passed on. */
function readSecrets(file: string): Record<string, string> | undefined {
  try {
    return loadSecrets(file);
  } catch {
    return undefined;
  }
}

function held(secrets: Readonly<Record<string, string>>, name: string): string | undefined {
  return Object.hasOwn(secrets, name) ? secrets[name] : undefined;
}

type Tokens = { bot: string; app: string };

/** The two tokens of `slack.env`, when the file can be read and holds both in their shapes. */
function storedTokens(file: string): Tokens | undefined {
  const secrets = readSecrets(file);
  if (secrets === undefined) return undefined;
  const bot = held(secrets, SLACK_BOT_TOKEN);
  const app = held(secrets, SLACK_APP_TOKEN);
  if (bot === undefined || app === undefined) return undefined;
  return tokenShape(bot) === 'bot' && tokenShape(app) === 'app' ? { bot, app } : undefined;
}

/**
 * The credential for Amazon Bedrock that `agent.env` names, as `doctor` knows one: the Bedrock
 * key, or an access key together with its secret. Undefined when the file cannot be read or
 * names none.
 *
 * @returns The secret values of the credential: they are held to be recognised, never to be shown.
 */
function storedCredential(file: string): string[] | undefined {
  const secrets = readSecrets(file);
  if (secrets === undefined) return undefined;
  const key = held(secrets, BEDROCK_KEY) ?? '';
  const accessKey = held(secrets, 'AWS_ACCESS_KEY_ID') ?? '';
  const accessSecret = held(secrets, 'AWS_SECRET_ACCESS_KEY') ?? '';
  const values = [key, accessKey !== '' && accessSecret !== '' ? accessSecret : ''];
  const named = values.filter((value) => value !== '');
  return named.length === 0 ? undefined : named;
}

// ----------------------------------------------------------------------------- step 1: can it be written

/** The file the configuration directory is tried with. It holds nothing and does not stay. */
const PROBE_FILE = 'init-check.tmp';

/**
 * Whether something that is no regular file stands where a file of the setup goes, as whoever
 * reads that file finds it: a directory, a named pipe, a device, or a link that leads to one. A
 * link to a regular file is that file, and a link that leads nowhere is nothing.
 */
function occupied(path: string): boolean {
  try {
    const stat = statSync(path, { throwIfNoEntry: false });
    return stat !== undefined && !stat.isFile();
  } catch {
    // What stands there cannot even be looked at: it is no file anybody could read.
    return true;
  }
}

/**
 * Makes sure, before anything is asked, of what step 8 needs in order to write. The directory
 * is made and closed the way step 8 does it, so that what would stop the writing after the
 * whole conversation stops it here.
 *
 * @param written The files the run may write: where each goes, nothing may stand that is no
 *   regular file.
 * @returns Whether the setup can be written. When it cannot, one line has said what is wrong.
 */
function writable(talk: Talk, written: readonly string[]): boolean {
  const { files } = talk;
  try {
    mkdirSync(files.dir, { recursive: true, mode: 0o700 });
    chmodSync(files.dir, 0o700);
  } catch (error) {
    say(talk, SAY.noConfigDir(systemCode(error)));
    return false;
  }
  const blocked = written.filter(occupied);
  if (blocked.length > 0) {
    say(talk, SAY.inTheWay(blocked.map(fileName)));
    return false;
  }
  const probe = join(files.dir, PROBE_FILE);
  try {
    // A run that died may have left its file behind.
    rmSync(probe, { force: true });
    closeSync(openSync(probe, 'wx', 0o600));
    rmSync(probe, { force: true });
  } catch (error) {
    removeQuietly(probe);
    say(talk, SAY.notWritable(systemCode(error)));
    return false;
  }
  return true;
}

// ----------------------------------------------------------------------------- step 2: Slack tokens

function askToken(talk: Talk, kind: TokenKind): Promise<Step<string>> {
  return question(talk, {
    id: kind === 'bot' ? 'bot-token' : 'app-token',
    text: SAY.token(kind),
    secret: true,
    check: (answer) => {
      if (tokenShape(answer) !== kind) return refuse(SAY.tokenShape(kind));
      const name = kind === 'bot' ? SLACK_BOT_TOKEN : SLACK_APP_TOKEN;
      return secretLine(name, answer) === undefined ? refuse(SAY.unstorable) : accept(answer);
    },
  });
}

/** @param stored The tokens `slack.env` holds in their shapes, if it does. */
async function slackTokens(talk: Talk, stored: Tokens | undefined): Promise<Step<Tokens>> {
  if (stored !== undefined) {
    const keep = await yesNo(talk, 'keep-tokens', SAY.keepTokens, true);
    if (!keep.ok) return keep;
    if (keep.value) return got(stored);
  }
  const bot = await askToken(talk, 'bot');
  if (!bot.ok) return bot;
  const app = await askToken(talk, 'app');
  if (!app.ok) return app;
  return got({ bot: bot.value, app: app.value });
}

// ----------------------------------------------------------------------------- step 3: Slack confirms

/** What Slack said about a token, as far as `init` relies on it. */
type SlackSaid<T> =
  | { is: 'ok'; value: T }
  | { is: 'refused'; code: string | undefined }
  | { is: 'unreachable' };

/**
 * The error codes of Slack a line may show: the ones the bridge knows by name. What stands in
 * the place of a code is only shown when it is one of these words, so that nothing an answer
 * happens to carry there can reach the terminal.
 */
const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set(Object.values(SLACK_ERROR_CODES).flat());

function refusal(answer: SlackRefusal): SlackSaid<never> {
  if (answer.problem !== 'refused') return { is: 'unreachable' };
  const code: unknown = answer.code;
  return { is: 'refused', code: typeof code === 'string' && KNOWN_ERROR_CODES.has(code) ? code : undefined };
}

/**
 * Asks Slack about the bot token. An answer that confirms the token and names no workspace the
 * configuration would take is not Slack as the bridge knows it, and neither is a call that
 * fails: both are read as "no answer", which the person may ask for again.
 */
async function askAboutBot(
  talk: Talk<InitDeps>,
  token: string,
): Promise<SlackSaid<{ teamId: string; scopes: string[] }>> {
  let answer: BotTokenAnswer;
  try {
    answer = await talk.deps.slack.askBotToken(token);
  } catch {
    return { is: 'unreachable' };
  }
  if (typeof answer !== 'object' || answer === null) return { is: 'unreachable' };
  if (answer.ok !== true) return refusal(answer);
  const teamId: unknown = answer.teamId;
  if (typeof teamId !== 'string' || refuses(talk.home, 'teamId', teamId)) return { is: 'unreachable' };
  const scopes: unknown = answer.scopes;
  const carried = Array.isArray(scopes)
    ? scopes.filter((scope: unknown): scope is string => typeof scope === 'string')
    : [];
  return { is: 'ok', value: { teamId, scopes: carried } };
}

async function askAboutApp(talk: Talk<InitDeps>, token: string): Promise<SlackSaid<true>> {
  let answer: AppTokenAnswer;
  try {
    answer = await talk.deps.slack.askAppToken(token);
  } catch {
    return { is: 'unreachable' };
  }
  if (typeof answer !== 'object' || answer === null) return { is: 'unreachable' };
  return answer.ok === true ? { is: 'ok', value: true } : refusal(answer);
}

/**
 * Has Slack confirm one token. A token Slack refuses is asked for again; while Slack gives no
 * answer the person decides whether to try again. Both are questions, so both are bounded: the
 * token question counts with the times it was asked in step 2, and "try again?" is one question
 * whichever token it is about. A person who gives up has not ended the input: `init` has failed.
 */
async function confirmed<T>(
  talk: Talk,
  kind: TokenKind,
  token: string,
  ask: (token: string) => Promise<SlackSaid<T>>,
): Promise<Step<{ token: string; said: T }>> {
  let current = token;
  for (;;) {
    const said = await ask(current);
    if (said.is === 'ok') return got({ token: current, said: said.value });
    if (said.is === 'refused') {
      say(talk, SAY.refused(kind, said.code));
      const next = await askToken(talk, kind);
      if (!next.ok) return next;
      current = next.value;
    } else {
      say(talk, SAY.unreachable);
      const again = await yesNo(talk, 'retry', SAY.retry, true);
      if (!again.ok) return again;
      if (!again.value) {
        say(talk, SAY.gaveUp);
        return stop('failed');
      }
    }
  }
}

async function slackConfirms(
  talk: Talk<InitDeps>,
  tokens: Tokens,
): Promise<Step<{ tokens: Tokens; teamId: string }>> {
  say(talk, SAY.askingSlack);
  const bot = await confirmed(talk, 'bot', tokens.bot, (token) => askAboutBot(talk, token));
  if (!bot.ok) return bot;
  const carried = bot.value.said.scopes;
  const missing = requiredBotScopes(talk.deps.manifest).filter((scope) => !carried.includes(scope));
  if (missing.length > 0) {
    say(talk, SAY.missingScopes(missing));
    return stop('failed');
  }
  const app = await confirmed(talk, 'app', tokens.app, (token) => askAboutApp(talk, token));
  if (!app.ok) return app;
  say(talk, SAY.confirmed);
  return got({ tokens: { bot: bot.value.token, app: app.value.token }, teamId: bot.value.said.teamId });
}

// ----------------------------------------------------------------------------- step 4: the owner

/** A pairing code: exactly `PAIRING_CODE_DIGITS` decimal digits. */
const PAIRING_CODE = new RegExp(`^[0-9]{${PAIRING_CODE_DIGITS}}$`);

/**
 * How long `pair` gets to settle once its signal has fired: the time it takes to close its
 * connection, and to finish with a message that paired at that very moment.
 */
const PAIRING_CLOSE_MS = 20_000;

/** What the wait for `pair` comes to when `pair` itself has come to nothing by the end of it. */
const NOT_SETTLED = Symbol('the pairing did not settle');

/** What became of a pairing under its time limit. */
type Waited =
  /** The pairing resolved with `owner`. */
  | { is: 'paired'; owner: unknown }
  /** The pairing rejected, and `failed` of `underTimeLimit` has said why. */
  | { is: 'failed' }
  /**
   * The pairing had not settled when its time was over, nor in the time it gets to close its
   * connection after that. `shown` says whether the code was shown.
   */
  | { is: 'unsettled'; shown: boolean };

/**
 * Runs a pairing under the time limits of step 4, for either chat service.
 *
 * @param showCode Shows the code. Called at most once.
 * @param pair Starts the pairing: with the signal that tells it to stop, with what it calls to
 *   say that it listens, and with what it calls to have a line said while it waits.
 * @param failed Says why a pairing that rejected did. It is handed what the pairing rejected
 *   with, whether its time was over by then, and whether the code was shown.
 */
async function underTimeLimit(
  talk: Talk,
  showCode: () => void,
  pair: (signal: AbortSignal, listening: () => void, tell: (line: string) => void) => Promise<unknown>,
  failed: (error: unknown, late: boolean, shown: boolean) => void,
): Promise<Waited> {
  const waiting = new AbortController();
  let timedOut = false;
  const expire = (): void => {
    timedOut = true;
    waiting.abort();
  };
  // The code is shown when the pairing says that it listens: once, and neither after the pairing
  // was told to stop nor after it has ended. Sent while nobody listens, it would be seen by nobody.
  let shown = false;
  let over = false;
  // What showing the code failed with. The pairing is not handed it: it is told to stop, and the
  // failure is thrown on from here once the pairing has ended.
  let unshown: { error: unknown } | undefined;
  const showing = (show: () => void): void => {
    try {
      show();
    } catch (error) {
      unshown = { error };
      waiting.abort();
    }
  };
  const listening = (): void => {
    if (shown || over || waiting.signal.aborted) return;
    shown = true;
    showing(showCode);
  };
  // A line of a pairing that waits is held to what the code is held to: none is said after the
  // pairing was told to stop, nor after it has ended.
  const tell = (line: string): void => {
    if (over || waiting.signal.aborted) return;
    showing(() => say(talk, line));
  };
  // No answer in time ends `init`, whatever `pair` does: one that has not settled for its signal
  // after the time it gets to close its connection is not waited for any longer.
  let abandon: () => void = () => {};
  const abandoned = new Promise<typeof NOT_SETTLED>((resolve) => {
    abandon = () => {
      expire();
      resolve(NOT_SETTLED);
    };
  });
  const cancels: (() => void)[] = [];
  let paired: unknown;
  try {
    cancels.push(talk.deps.after(PAIRING_TIMEOUT_MS, expire));
    cancels.push(talk.deps.after(PAIRING_TIMEOUT_MS + PAIRING_CLOSE_MS, abandon));
    try {
      // When the time runs out, `pair` rejects for its signal and has closed its connection by
      // then: the wait ends with it, and nothing is left open behind `init`.
      paired = await Promise.race([pair(waiting.signal, listening, tell), abandoned]);
    } catch (error) {
      if (unshown !== undefined) throw unshown.error;
      failed(error, timedOut, shown);
      return { is: 'failed' };
    }
  } finally {
    over = true;
    for (const cancel of cancels) cancel();
  }
  if (unshown !== undefined) throw unshown.error;
  return paired === NOT_SETTLED ? { is: 'unsettled', shown } : { is: 'paired', owner: paired };
}

async function owner(talk: Talk<InitDeps>, tokens: Tokens, teamId: string): Promise<Step<string>> {
  const code: unknown = talk.deps.pairingCode();
  // Whoever sends the code becomes the owner, so a code that is no code must never be waited for.
  if (typeof code !== 'string' || !PAIRING_CODE.test(code)) {
    say(talk, SAY.noCode);
    return stop('failed');
  }
  say(talk, SAY.pairing);
  say(talk, SAY.connecting);
  say(talk, SAY.waiting);
  const waited = await underTimeLimit(
    talk,
    () => say(talk, SAY.sendCode(code)),
    (signal, listening) =>
      talk.deps.pair({ botToken: tokens.bot, appToken: tokens.app }, { code, teamId }, signal, listening),
    (error, late, shown) => {
      const guessing = error instanceof PairingError && error.reason === 'wrong_tries';
      // Only a code that was shown can have failed to come in time.
      say(talk, late && shown ? SAY.noMessage : guessing ? SAY.wrongCodes : SAY.notPaired);
    },
  );
  if (waited.is === 'failed') return stop('failed');
  if (waited.is === 'unsettled') {
    say(talk, waited.shown ? SAY.noMessage : SAY.notPaired);
    return stop('failed');
  }
  const paired = waited.owner;
  const userId: unknown =
    typeof paired === 'object' && paired !== null ? (paired as { userId?: unknown }).userId : undefined;
  if (typeof userId !== 'string' || refuses(talk.home, 'ownerUserId', userId)) {
    say(talk, SAY.ownerUnreadable);
    return stop('failed');
  }
  say(talk, SAY.paired);
  return got(userId);
}

// ----------------------------------------------------------------------------- step 5: machine name

/** The first label of the host name in small letters, cut to size; undefined when that is no name. */
function suggestedName(talk: Talk): string | undefined {
  const hostname: unknown = talk.deps.hostname;
  if (typeof hostname !== 'string') return undefined;
  const label = (hostname.split('.')[0] ?? '').toLowerCase().slice(0, MACHINE_NAME_LENGTH);
  // Offered only when the cut left whole characters and the question itself would take the name.
  const usable = label.isWellFormed() && !isSecret(talk, label) && !refuses(talk.home, 'machine', label);
  return usable ? label : undefined;
}

/**
 * A character the person does not see as a part of what they typed or pasted: a control
 * character, a format character (a zero-width space, the joiner inside some emoji, a mark that
 * turns the direction of the text), a line or paragraph separator. The configuration takes none
 * of them in a name, a region, a model id or an alias: there this only chooses the sentence for
 * an answer that was refused, and whether an answer is taken is asked of the configuration
 * alone. For the path of the first project it is a rule of `init`'s own (step 7 of the header):
 * of these the configuration refuses only a control character in a path, and `init` makes the
 * directory it is told.
 */
const UNSEEN_CHARACTER = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

function machineName(talk: Talk): Promise<Step<string>> {
  const suggested = suggestedName(talk);
  return question(talk, {
    id: 'machine',
    text: SAY.machine,
    ...(suggested === undefined ? {} : { default: suggested }),
    check: (answer) => {
      if (isSecret(talk, answer)) return refuse(SAY.secretHere);
      if (!refuses(talk.home, 'machine', answer)) return accept(answer);
      // The rule of a name says nothing to a person who cannot see what breaks it.
      return refuse(UNSEEN_CHARACTER.test(answer) ? SAY.machineUnseen : SAY.machineRule);
    },
  });
}

// ----------------------------------------------------------------------------- step 6: Bedrock

/**
 * A character no key holds: anything but a visible ASCII character. In what was typed it is a
 * key pressed by the way (an arrow key, Ctrl-U) or something a paste brought along (a space, a
 * zero-width space, a byte order mark), unseen because nothing typed for a key is shown, and in
 * a file it stands by mistake. Nothing else judges a key before it is stored, and a key with
 * such a character works in no agent. With a NUL it cannot even be handed to one: no
 * environment variable holds a NUL.
 */
const NOT_IN_A_KEY = /[^\x21-\x7E]/;

/**
 * A character an id of Amazon Bedrock does not hold and the person may not see: anything but a
 * space and the visible ASCII characters. This only chooses the sentence for an id that was
 * refused: whether an id is taken is asked of the configuration alone.
 */
const NOT_IN_AN_ID = /[^\x20-\x7E]/;

/**
 * Whether a text can be the Bedrock key of `agent.env`: visible ASCII characters only, a value
 * the file can hold, and no Slack token. What that file holds is handed to every agent process,
 * so a Slack token pasted into the wrong question must not end up there.
 */
function isKey(value: unknown): value is string {
  if (typeof value !== 'string' || value === '' || tokenShape(value) !== 'other') return false;
  return isCredentialText(value) && secretLine(BEDROCK_KEY, value) !== undefined;
}

/**
 * What the person's own Claude Code setup gives, as far as it can be used: a key that can be
 * one (`isKey`), a region and a model the configuration takes. Everything else is missing.
 */
function importedValues(talk: Talk): { key?: string; region?: string; model?: string } {
  let found: unknown;
  try {
    found = talk.deps.importClaude?.();
  } catch {
    found = undefined;
  }
  const { key, region, model } = (typeof found === 'object' && found !== null ? found : {}) as Record<
    string,
    unknown
  >;
  const usable = (field: 'region' | 'model', value: unknown): value is string =>
    typeof value === 'string' && !isSecret(talk, value) && !refuses(talk.home, field, value);
  const values: { key?: string; region?: string; model?: string } = {};
  // A secret the conversation holds already is no key: a bot token of Discord has no shape to know it by.
  if (isKey(key) && !talk.keys.has(key)) {
    values.key = key;
    // Known before the other two are looked at, so that neither of them can be the key again.
    talk.keys.add(key);
  }
  if (usable('region', region)) values.region = region;
  if (usable('model', model)) values.model = model;
  return values;
}

/** The key to write (undefined when the credential of `agent.env` stays), the region and the model. */
type Bedrock = { key: string | undefined; region: string; model: string };

/**
 * Step 6. The import is offered only where `agent.env` holds no credential: a person who
 * declines to keep the credential that is there is asked for the key.
 */
async function bedrock(talk: Talk): Promise<Step<Bedrock>> {
  let kept = false;
  let found: { key?: string; region?: string; model?: string } = {};
  const stored = storedCredential(talk.files.agent);
  if (stored !== undefined) {
    const keep = await yesNo(talk, 'keep-credential', SAY.keepCredential, true);
    if (!keep.ok) return keep;
    kept = keep.value;
    if (kept) for (const value of stored) talk.keys.add(value);
  } else if (talk.deps.importClaude !== undefined) {
    const take = await yesNo(talk, 'import', SAY.importClaude, false);
    if (!take.ok) return take;
    if (take.value) {
      found = importedValues(talk);
      const names = [
        ...(found.key === undefined ? [] : ['키']),
        ...(found.region === undefined ? [] : ['리전']),
        ...(found.model === undefined ? [] : ['모델']),
      ];
      say(talk, SAY.imported(names));
    }
  }

  let key = found.key;
  if (!kept && key === undefined) {
    const asked = await question(talk, {
      id: 'key',
      text: SAY.key,
      secret: true,
      check: (answer) => {
        if (answer === '') return refuse(SAY.empty);
        if (tokenShape(answer) !== 'other') return refuse(SAY.notAKey);
        // What `agent.env` holds reaches every agent process: no bot token of Discord may stand in it.
        if (talk.keys.has(answer)) return refuse(ON_DISCORD.notAKey);
        if (NOT_IN_A_KEY.test(answer)) return refuse(SAY.notInAKey);
        return isKey(answer) ? accept(answer) : refuse(SAY.unstorable);
      },
    });
    if (!asked.ok) return asked;
    key = asked.value;
  }
  if (key !== undefined) talk.keys.add(key);

  let region = found.region;
  if (region === undefined) {
    const asked = await question(talk, {
      id: 'region',
      text: SAY.region,
      default: REGION_DEFAULT,
      check: (answer) => {
        if (isSecret(talk, answer)) return refuse(SAY.secretHere);
        if (!refuses(talk.home, 'region', answer)) return accept(answer);
        // The rule of a region says nothing to a person who cannot see what breaks it.
        return refuse(UNSEEN_CHARACTER.test(answer) ? SAY.regionUnseen : SAY.regionRule);
      },
    });
    if (!asked.ok) return asked;
    region = asked.value;
  }

  let model = found.model;
  if (model === undefined) {
    const asked = await question(talk, {
      id: 'model',
      text: SAY.model,
      check: (answer) => {
        if (isSecret(talk, answer)) return refuse(SAY.secretHere);
        if (!refuses(talk.home, 'model', answer)) return accept(answer);
        // The rule of a model id says nothing to a person who cannot see what breaks it.
        return refuse(NOT_IN_AN_ID.test(answer) ? SAY.modelUnseen : SAY.modelRule);
      },
    });
    if (!asked.ok) return asked;
    model = asked.value;
  }

  return got({ key, region, model });
}

// ----------------------------------------------------------------------------- step 7: project

const SILENT: Logger = { info: () => {}, warn: () => {}, error: () => {} };

/** The code of a failed system call, such as `EACCES`; undefined for any other failure. */
function systemCode(error: unknown): string | undefined {
  const code: unknown = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : '';
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,39}$/.test(code) ? code : undefined;
}

/**
 * Opens the first project the way the daemon will: `createProjects(...).open` is the bridge's
 * own rule of what a working directory is, and the only one used here. `open` judges a
 * directory and starts no agent, so the environment and the secrets of agents stay empty.
 *
 * @param config A configuration as `configJson` makes it: its one project is its default project.
 * @param isDirectory Replaces the look at the file system, to judge a place before it exists.
 * @throws LaunchError with a sentence fit for the person when the bridge refuses the directory.
 */
function openProject(
  config: Config,
  home: string,
  io: PathIo,
  isDirectory?: (path: string) => boolean,
): { cwd: string } {
  return createProjects({
    config,
    env: { home },
    io,
    base: { path: '', home, tmpdir: '' },
    agentSecrets: {},
    logger: SILENT,
    ...(isDirectory === undefined ? {} : { isDirectory }),
  }).open(config.defaults.project);
}

/**
 * The directory that is offered for the first project: `PROJECT_DEFAULT`, or the same directory
 * by its real path where the bridge would not take `PROJECT_DEFAULT` and would take that. The
 * bridge takes no path that goes through a symbolic link, so on a machine whose home directory
 * is reached through one, no path that begins with `~` can be accepted.
 *
 * @param taken Whether the configuration and the bridge would take a path, were a directory there.
 */
function offeredProject(home: string, io: PathIo, taken: (path: string) => boolean): string {
  if (taken(PROJECT_DEFAULT)) return PROJECT_DEFAULT;
  let real: string;
  try {
    real = expandHome(PROJECT_DEFAULT, canonicalize(home, io));
  } catch {
    // A home directory that cannot be resolved has no other spelling to offer.
    return PROJECT_DEFAULT;
  }
  return taken(real) ? real : PROJECT_DEFAULT;
}

/**
 * Step 7. An answer that holds a character nobody sees (`UNSEEN_CHARACTER`) is asked for again
 * before the place it names is looked at. Every other answer passes three checks, in this
 * order, and nothing is created before the first two have passed: the rules of the
 * configuration for a project path; the bridge's rule for a working directory, asked of the
 * place as if the directory stood there already; and, once the directory exists, that same rule
 * again on what is really there.
 *
 * The alias is asked for afterwards, and a directory is judged the same under any alias: here
 * the project stands under one the configuration accepts.
 *
 * @returns The path as the person wrote it, which is how `config.json` holds it.
 */
async function projectDirectory(
  talk: Talk,
  values: Omit<ConfigValues, 'alias' | 'path'>,
): Promise<Step<string>> {
  const { home } = talk;
  const io = createPathIo({ home });
  const at = (path: string): ConfigValues => ({ ...values, alias: ACCEPTED.alias, path });
  const taken = (path: string): boolean => {
    try {
      openProject(parseConfig(configJson(at(path)), { home }), home, io, () => true);
      return true;
    } catch (error) {
      if (error instanceof ConfigError || error instanceof LaunchError) return false;
      throw error;
    }
  };
  let created = false;
  const asked = await question(talk, {
    id: 'project',
    text: SAY.project,
    default: offeredProject(home, io, taken),
    check: (answer) => {
      if (isSecret(talk, answer)) return refuse(SAY.secretHere);
      // Asked before anything is made: a directory under a name nobody can read would stay behind.
      if (UNSEEN_CHARACTER.test(answer)) return refuse(SAY.pathUnseen);
      let config: Config;
      try {
        config = parseConfig(configJson(at(answer)), { home });
      } catch (error) {
        const key = configKey('path', at(answer));
        const aboutPath = error instanceof ConfigError && error.issues.every((issue) => issue.key === key);
        if (!aboutPath) throw error;
        return refuse(SAY.pathRule);
      }
      let made = false;
      try {
        // Without this first look a directory would be created where the bridge refuses to work:
        // behind a link that leads into a protected path, for one.
        const { cwd } = openProject(config, home, io, () => true);
        if (mkdirSync(cwd, { recursive: true, mode: 0o700 }) !== undefined) {
          chmodSync(cwd, 0o700);
          made = true;
        }
      } catch (error) {
        if (error instanceof LaunchError) return refuse(error.message);
        // Something that is no directory stands there: the bridge says so below, in its own words.
        if (systemCode(error) !== 'EEXIST') return refuse(SAY.notCreated(systemCode(error)));
      }
      try {
        openProject(config, home, io);
      } catch (error) {
        if (error instanceof LaunchError) return refuse(error.message);
        throw error;
      }
      created = made;
      return accept(answer);
    },
  });
  if (asked.ok && created) say(talk, SAY.created);
  return asked;
}

/**
 * The alias that is offered for the project in a directory: the one the directory gets when
 * nobody names one (`aliasFromPath`), which the configuration takes; undefined where it has
 * none. What is offered is shown, so a name that is a key of the conversation or is shaped like
 * a token is not offered: the question would not take it either. Neither is the alias that a
 * directory named like a key would get, which is made of that key: the key in lower case, with
 * its other signs as dashes, or cut to the length of an alias.
 */
function suggestedAlias(talk: Talk, path: string): string | undefined {
  const alias = aliasFromPath(path);
  if (alias === undefined || isSecret(talk, alias)) return undefined;
  return [...talk.keys].some((key) => aliasFromPath(key) === alias) ? undefined : alias;
}

/**
 * The second question of step 7: the alias of the project in the directory that was accepted.
 * Whether an answer is taken is asked of the configuration alone; `UNSEEN_CHARACTER` only
 * chooses the sentence for one that was refused.
 *
 * @param path The directory of the project, as the person wrote it.
 */
function projectAlias(talk: Talk, path: string): Promise<Step<string>> {
  const suggested = suggestedAlias(talk, path);
  return question(talk, {
    id: 'alias',
    text: SAY.alias(talk.service),
    ...(suggested === undefined ? {} : { default: suggested }),
    check: (answer) => {
      if (isSecret(talk, answer)) return refuse(SAY.secretHere);
      if (!refuses(talk.home, 'alias', answer)) return accept(answer);
      // The rule of an alias says nothing to a person who cannot see what breaks it.
      return refuse(UNSEEN_CHARACTER.test(answer) ? SAY.aliasUnseen : SAY.aliasRule);
    },
  });
}

// ----------------------------------------------------------------------------- step 8: write

/** Whether anything stands at `path`, a link that leads nowhere included. */
function exists(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch (error) {
    // A file where a directory of the path should be: nothing can stand below it.
    if (systemCode(error) === 'ENOTDIR') return false;
    throw error;
  }
}

function removeQuietly(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // Best effort: the failure that matters is already being reported.
  }
}

/** One file of the setup on its way to its place: complete under a temporary name beside it. */
type Staged = { file: string; temporary: string };

/**
 * Writes `text` under a temporary name in the directory of `file`, readable by the owner only
 * from the moment it exists, and returns once the content has reached the disk.
 */
function stage(file: string, text: string): Staged {
  const temporary = `${file}.tmp`;
  // A run that died may have left its temporary file behind.
  rmSync(temporary, { force: true });
  // Created exclusively: never written through a link or into a file somebody else made.
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    fchmodSync(fd, 0o600);
    writeFileSync(fd, text);
    fsyncSync(fd);
  } catch (error) {
    removeQuietly(temporary);
    throw error;
  } finally {
    closeSync(fd);
  }
  return { file, temporary };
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

/** Everything a conversation decided, as step 8 writes it. */
type Answers = {
  /**
   * What the secrets file of the chat service is to hold, each value under its name; undefined
   * when the file holds it already and stays.
   */
  tokens: readonly (readonly [name: string, value: string])[] | undefined;
  /** The key `agent.env` is to hold; undefined when the credential of the file is kept and it stays. */
  key: string | undefined;
  /** `config.json`, as the JSON that is written. */
  config: unknown;
  /** Every value of that configuration that the person or the chat service gave. */
  values: readonly string[];
  /** The alias of the one project the configuration holds. */
  alias: string;
};

/**
 * The text of a secrets file.
 * @throws TypeError for a value no line can hold. Every question refuses such a value, so this
 *   is never reached; it is here so that such a value could never be written down wrongly.
 */
function secretsText(entries: readonly (readonly [string, string])[]): string {
  const lines = entries.map(([name, value]) => {
    const line = secretLine(name, value);
    if (line === undefined) throw new TypeError(`${name} holds a value no secrets file can hold`);
    return line;
  });
  return `${lines.join('\n')}\n`;
}

function fileName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/** The configuration of a machine that is set up, as a run reads it: what `configFound` found. */
type Machine = Extract<ConfigFound, { is: 'configuration' }>;

/**
 * What a run says of a `config.json` that it does not read as a configuration ("A
 * `config.json` that cannot be read is never replaced" in the header): that the file cannot be
 * read, or that the account cannot open it, and how a machine is set up from the beginning all
 * the same. Of a configuration directory that cannot be looked into it is the one line that
 * says so.
 *
 * @param setsUp The chat service of the conversation that says it, whose command the second
 *   line names; undefined for a removal, which sets nothing up and names both.
 */
function whyNotRead(why: ConfigUnreadable, setsUp: ChatServiceName | undefined): string[] {
  if (why.is === 'unseen') return [SAY.noAccess(why.code)];
  const first = why.is === 'unopened' ? SAY.cannotOpen(why.code) : SAY.unreadable;
  return [first, SAY.fromTheBeginning(setsUp)];
}

/**
 * What a conversation says of such a file, and how it ends: its lines, and `failed`. Nothing
 * was changed, and the lines say so.
 */
function leftUnread(talk: Talk, why: ConfigUnreadable): InitResult {
  for (const line of whyNotRead(why, talk.service)) say(talk, line);
  // Whether the machine is set up cannot be told there: what can be said is that nothing was written.
  if (why.is === 'unseen') say(talk, SAY.nothingWritten);
  return { outcome: 'failed' };
}

/**
 * What `init` says of a machine that is set up already, and how it ends: nothing was asked for
 * and nothing is changed. The second line names what the conversation's own command does to
 * such a machine: on a machine of its chat service alone the command that starts the machine
 * over, and on a machine of both the two commands of its chat service, the one that starts
 * that chat service over and the one that takes it away.
 *
 * @param both Whether the configuration holds the other chat service as well.
 */
function alreadySetUp(talk: Talk, both: boolean): InitResult {
  say(talk, SAY.alreadyConfigured);
  if (both) say(talk, SAY.bothForms(talk.service));
  else say(talk, talk.service === 'discord' ? ON_DISCORD.useForce : SAY.useForce);
  return { outcome: 'already_configured' };
}

/**
 * What a conversation with `force` says on a machine of the other chat service alone, and how
 * it ends ("`force` never replaces the other chat service" in the header): the two lines, and
 * `failed`. Nothing was asked for and nothing is changed.
 */
function otherStays(talk: Talk): InitResult {
  say(talk, SAY.otherStays(talk.service));
  say(talk, SAY.inPlaceOfOther(talk.service));
  return { outcome: 'failed' };
}

/** What a run says of a configuration that is no longer the one it may write over, and how it ends. */
function hasChanged(talk: Talk): InitResult {
  say(talk, SAY.changed);
  say(talk, SAY.nothingWritten);
  return { outcome: 'failed' };
}

/** The longest key of a place that a line shows; a longer one is cut and ends in `…`. */
const PLACE_SHOWN = 80;

/**
 * One key of a place in `config.json` as a line may show it: a key of the configuration or an
 * alias, which are written in letters, digits, `-` and `_`. A key that holds anything else is
 * shown as a mark, and so is one that is a secret `init` knows: an alias that is shaped like a
 * token is not repeated on the screen.
 */
function shownKey(talk: Talk, key: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(key) || isSecret(talk, key)) return '?';
  return key.length <= PLACE_SHOWN ? key : `${key.slice(0, PLACE_SHOWN - 1)}…`;
}

/**
 * The places of a configuration that another one does not hold ("What a run that starts over
 * drops" in the header): each by its keys from the top, with a dot between them, in the order
 * of the file. The highest key that is missing stands for all below it. A place both hold is
 * none, whatever its value is. Only keys are named, never a value.
 *
 * @param was The JSON of the configuration as it was.
 * @param now The JSON that is written in its place.
 */
function droppedPlaces(talk: Talk, was: unknown, now: unknown, above = ''): string[] {
  if (!isRecord(was)) return [];
  const held: Record<string, unknown> = isRecord(now) ? now : {};
  return Object.entries(was).flatMap(([key, value]) => {
    const place = `${above}${shownKey(talk, key)}`;
    return Object.hasOwn(held, key) ? droppedPlaces(talk, value, held[key], `${place}.`) : [place];
  });
}

/** A configuration as the text of `config.json`: laid out as `init` writes one. */
function textOf(json: unknown): string {
  return `${JSON.stringify(json, null, 2)}\n`;
}

/**
 * The configuration a file holds with the section of one chat service set, and every other key
 * as the file has it and in its order. A section that is there keeps its place. One that is
 * new stands beside the section of the other chat service, the two in the order of
 * `CHAT_SERVICES`.
 */
function withSection(
  json: Readonly<Record<string, unknown>>,
  service: ChatServiceName,
  section: unknown,
): Record<string, unknown> {
  const entries = Object.entries(json);
  if (Object.hasOwn(json, service)) {
    return Object.fromEntries(entries.map(([key, value]) => [key, key === service ? section : value]));
  }
  const other = otherThan(service);
  const first = CHAT_SERVICES.indexOf(service) < CHAT_SERVICES.indexOf(other);
  return Object.fromEntries(
    entries.flatMap(([key, value]): [string, unknown][] => {
      if (key !== other) return [[key, value]];
      return first
        ? [
            [service, section],
            [key, value],
          ]
        : [
            [key, value],
            [service, section],
          ];
    }),
  );
}

/** The configuration a file holds without the section of one chat service: every other key as the file has it, in its order. */
function withoutSection(
  json: Readonly<Record<string, unknown>>,
  service: ChatServiceName,
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(json).filter(([key]) => key !== service));
}

/** Whether `config.json` holds what a run read of it. A file that cannot be read does not. */
function holdsStill(file: string, text: string): boolean {
  try {
    return readRegularFile(file) === text;
  } catch {
    return false;
  }
}

/** How putting the files of a run in their places ended. */
type Placement =
  /** Every file is in its place, and where the run wrote over a configuration, that one is `config.json.bak`. */
  | { is: 'placed'; written: string[] }
  /** `config.json` no longer holds what the run was to write over: nothing was written. */
  | { is: 'changed' }
  /**
   * A file could not be prepared or could not take its place. `placed` are the files that had
   * taken theirs by then, `restored` says whether `config.json` is what it was before the run
   * (the configuration as it was under its name or never moved from it, or nothing where
   * nothing stood), and `earlierAside` whether the backup of an earlier run is left under the
   * name it stepped aside to.
   */
  | { is: 'failed'; code: string | undefined; placed: string[]; restored: boolean; earlierAside: boolean };

/**
 * Puts the files of a run in their places, in the order they are given: the secrets files
 * first, where the run writes any, and `config.json` last. The one sequence of every run that
 * writes ("The files of a run that writes over a configuration" in the header).
 *
 * Nothing is written where `config.json` is no longer what the run was to write over. Every
 * file is written whole under a temporary name, and only when all of them are complete does
 * the configuration as it was become `config.json.bak` and each file take its place. The
 * backup of an earlier run is not gone before that: until the new configuration is in its
 * place it stands aside as `config.json.bak.old`. When a step fails, the temporary files are
 * removed, the configuration goes back under its name as `how.back` says, and the backup of
 * the earlier run under its own where the configuration went back.
 *
 * @param how.over The text of the configuration the run writes over, which becomes the
 *   backup; undefined where nothing stands at `config.json`, and nothing is backed up.
 * @param how.dir What is done to the configuration directory first: `make` makes it and
 *   closes it to everybody but the owner, as a run does that sets a machine up; `close` closes
 *   it, as a run does that writes a secrets file into it; `leave` leaves it as it is.
 * @param how.back When the configuration as it was goes back under its name after a step
 *   failed: `always`, for a run that keeps the machine, or only where no file took its place
 *   (`untouched`), for a run that starts the machine over, whose old configuration never
 *   stands beside new secrets.
 */
function putInPlace(
  files: SetupFiles,
  contents: readonly { file: string; text: string }[],
  how: { over: string | undefined; dir: 'make' | 'close' | 'leave'; back: 'always' | 'untouched' },
): Placement {
  // What the run decided, it decided for the configuration it read: that answer may be minutes
  // old, and a project that was registered since must not be written away.
  if (how.over !== undefined && !holdsStill(files.config, how.over)) return { is: 'changed' };
  const aside = `${files.backup}.old`;
  const staged: Staged[] = [];
  let placed = 0;
  let backedUp = false;
  let earlierAside = false;
  try {
    if (how.dir === 'make') mkdirSync(files.dir, { recursive: true, mode: 0o700 });
    if (how.dir !== 'leave') chmodSync(files.dir, 0o700);
    for (const { file, text } of contents) staged.push(stage(file, text));
    if (how.over !== undefined) {
      // The backup of an earlier run steps aside. A directory in its place is no backup: it
      // stays where it is, and the system refuses the rename over it.
      if (lstatSync(files.backup, { throwIfNoEntry: false })?.isDirectory() === false) {
        renameSync(files.backup, aside);
        earlierAside = true;
      }
      // Before the first new file takes its place and not after the last: while the new files
      // are half in place, no configuration stands beside secrets that are not its own.
      renameSync(files.config, files.backup);
      backedUp = true;
    }
    for (const { file, temporary } of staged) {
      renameSync(temporary, file);
      placed += 1;
    }
  } catch (error) {
    for (const { temporary } of staged.slice(placed)) removeQuietly(temporary);
    let restored = !backedUp;
    if (backedUp && (how.back === 'always' || placed === 0)) {
      // The new configuration is not in its place: the one that was goes back under its name.
      try {
        renameSync(files.backup, files.config);
        restored = true;
      } catch {
        // It stays under its other name, and the lines say where it is.
      }
    }
    if (earlierAside && restored) {
      // And the backup of the earlier run under its own, which is free again.
      try {
        renameSync(aside, files.backup);
        earlierAside = false;
      } catch {
        // It stays aside, and a line says where it is.
      }
    }
    return {
      is: 'failed',
      code: systemCode(error),
      placed: staged.slice(0, placed).map(({ file }) => file),
      restored,
      earlierAside,
    };
  }
  // The backup of the earlier run has done its part.
  if (earlierAside) removeQuietly(aside);
  flushDirectory(files.dir);
  return { is: 'placed', written: staged.map(({ file }) => file) };
}

/**
 * Steps 8 and 9 of a conversation that sets a machine up or starts it over. The configuration
 * is checked as text, parsed back the way the daemon reads the file. Then the run looks again
 * at what stands at `config.json` ("When a run comes to write" in the header), and puts its
 * files in their places (`putInPlace`): the secrets files first, `config.json` last.
 *
 * A file whose values the person kept is not written: it stays exactly as it is. `files` of the
 * result names the files that were written, in the order they took their places.
 */
function write(talk: Talk, answers: Answers): InitResult {
  const { files } = talk;
  // A name that was typed before the key was known can still turn out to be that key.
  if (answers.values.some((value) => isSecret(talk, value))) {
    say(talk, SAY.secretInConfig);
    say(talk, SAY.nothingWritten);
    return { outcome: 'failed' };
  }
  const configText = textOf(answers.config);
  try {
    parseConfig(JSON.parse(configText), { home: talk.home }, [talk.service]);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    say(talk, SAY.invalid(error.issues.map((issue) => issue.key)));
    say(talk, SAY.nothingWritten);
    return { outcome: 'failed' };
  }

  // The files to write, in the order they take their places.
  const contents: { file: string; text: string }[] = [];
  if (answers.tokens !== undefined) {
    contents.push({ file: files.chat, text: secretsText(answers.tokens) });
  }
  if (answers.key !== undefined) {
    contents.push({ file: files.agent, text: secretsText([[BEDROCK_KEY, answers.key]]) });
  }
  contents.push({ file: files.config, text: configText });

  // The answer of step 1 may be minutes old. This run asked for a whole machine, and writes
  // where nothing stands, or with `force` over a configuration of its own chat service alone.
  const found = configFound(files.config, { home: talk.home });
  if (found.is === 'unreadable') return leftUnread(talk, found.why);
  let over: Machine | undefined;
  if (found.is === 'configuration') {
    const own = Object.hasOwn(found.config, talk.service);
    const other = Object.hasOwn(found.config, otherThan(talk.service));
    // A machine of this chat service that appeared meanwhile is set up, and is not replaced unasked.
    if (own && !talk.deps.force) return alreadySetUp(talk, other);
    // One that holds the other chat service is replaced by no run: run again, the command
    // adds to it, or starts its own chat service over beside the other.
    if (other) return hasChanged(talk);
    over = found;
  }

  const placement = putInPlace(files, contents, { over: over?.text, dir: 'make', back: 'untouched' });
  if (placement.is === 'changed') return hasChanged(talk);
  if (placement.is === 'failed') {
    const untouched = placement.placed.length === 0 && placement.restored;
    say(talk, SAY.notWritten(placement.code));
    say(talk, untouched ? SAY.nothingWritten : SAY.halfWritten);
    // The configuration the run wrote over is not under its name any more: a line says where it is.
    if (over !== undefined && !placement.restored) say(talk, SAY.configAside);
    if (placement.earlierAside) say(talk, SAY.earlierAside);
    // There is no `config.json` now: the command of the conversation finishes the setup without --force.
    if (!untouched) say(talk, talk.service === 'discord' ? ON_DISCORD.runAgain : SAY.runAgain);
    return { outcome: 'failed' };
  }

  say(talk, SAY.written(placement.written.map(fileName)));
  if (over !== undefined) {
    say(talk, SAY.backedUp);
    // The new configuration holds what this conversation asked for, whatever the old one held.
    const dropped = droppedPlaces(talk, over.json, answers.config);
    if (dropped.length > 0) say(talk, SAY.dropped(dropped));
  }
  say(talk, SAY.nextDoctor);
  say(talk, SAY.nextDeploy);
  say(talk, SAY.nextService);
  say(talk, SAY.nextDev);
  return { outcome: 'configured', files: placement.written };
}

// ----------------------------------------------------------------------------- a machine that is kept

/**
 * What is said of the files of a run that keeps the machine when they are not all in their
 * places ("The files of a run that writes over a configuration" in the header): exactly what
 * is where, and what to do.
 *
 * @param command The command of the run, as it was run.
 */
function whyNotPlaced(placement: Exclude<Placement, { is: 'placed' }>, command: string): string[] {
  if (placement.is === 'changed') return [SAY.changed, SAY.nothingWritten];
  const failed = SAY.notWritten(placement.code);
  const secrets = placement.placed.map(fileName);
  const earlier = placement.earlierAside ? [SAY.earlierAside] : [];
  if (placement.restored) {
    if (secrets.length === 0) return [failed, SAY.nothingWritten, ...earlier];
    return [failed, SAY.keptAsItWas(secrets), ...earlier, again(command)];
  }
  return [
    failed,
    ...(secrets.length === 0 ? [] : [SAY.secretsPlaced(secrets)]),
    SAY.configAside,
    ...earlier,
    SAY.putBack(command),
  ];
}

/**
 * Steps 8 and 9 of a run that adds a chat service or starts one over: the secrets file of the
 * chat service, unless it stays, and `config.json` with the section of the chat service set.
 */
function writeBeside(talk: Talk, machine: Machine, answers: ServiceAnswers): InitResult {
  const { files } = talk;
  if (Object.values(answers.section).some((value) => isSecret(talk, value))) {
    say(talk, SAY.secretInConfig);
    say(talk, SAY.nothingWritten);
    return { outcome: 'failed' };
  }
  const config = withSection(machine.json, talk.service, answers.section);
  const configText = textOf(config);
  try {
    parseConfig(JSON.parse(configText), { home: talk.home }, CHAT_SERVICES);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    say(talk, SAY.invalid(error.issues.map((issue) => issue.key)));
    say(talk, SAY.nothingWritten);
    return { outcome: 'failed' };
  }
  const contents = [
    ...(answers.tokens === undefined ? [] : [{ file: files.chat, text: secretsText(answers.tokens) }]),
    { file: files.config, text: configText },
  ];
  const placement = putInPlace(files, contents, { over: machine.text, dir: 'close', back: 'always' });
  if (placement.is !== 'placed') {
    const command = `${SHOWN[talk.service].command}${talk.deps.force ? ' --force' : ''}`;
    for (const line of whyNotPlaced(placement, command)) say(talk, line);
    return { outcome: 'failed' };
  }
  say(talk, SAY.written(placement.written.map(fileName)));
  say(talk, SAY.backedUp);
  // A section that is started over holds what this conversation found, and nothing of what it held before.
  const dropped = droppedPlaces(talk, machine.json, config);
  if (dropped.length > 0) say(talk, SAY.dropped(dropped));
  say(talk, SAY.nextDoctor);
  say(talk, SAY.nextStart);
  return { outcome: 'configured', files: placement.written };
}

// ----------------------------------------------------------------------------- the conversation

/** What the questions about one chat service come to: its secrets file, and its section of `config.json`. */
type ServiceAnswers<Section extends Readonly<Record<string, string>> = Readonly<Record<string, string>>> = {
  /**
   * What the secrets file of the chat service is to hold, each value under its name; undefined
   * when the file holds it already and stays.
   */
  tokens: Answers['tokens'];
  /** The section of the chat service, as the JSON that is written. */
  section: Section;
};

/** The section `slack` as `init` writes it: the workspace and the owner. */
type SlackSection = { teamId: string; ownerUserId: string };

/** Steps 2 to 4: everything that is asked about Slack. Nothing is written here. */
async function askSlack(talk: Talk<InitDeps>): Promise<Step<ServiceAnswers<SlackSection>>> {
  const stored = storedTokens(talk.files.chat);
  const first = await slackTokens(talk, stored);
  if (!first.ok) return first;
  const slack = await slackConfirms(talk, first.value);
  if (!slack.ok) return slack;
  const { tokens, teamId } = slack.value;
  const ownerUserId = await owner(talk, tokens, teamId);
  if (!ownerUserId.ok) return ownerUserId;
  const unchanged = stored !== undefined && stored.bot === tokens.bot && stored.app === tokens.app;
  return got({
    tokens: unchanged
      ? undefined
      : [
          [SLACK_BOT_TOKEN, tokens.bot],
          [SLACK_APP_TOKEN, tokens.app],
        ],
    section: { teamId, ownerUserId: ownerUserId.value },
  });
}

/** Steps 2 to 7: everything that is asked. Nothing is written here but the project directory. */
async function ask(talk: Talk<InitDeps>): Promise<Step<Answers>> {
  const slack = await askSlack(talk);
  if (!slack.ok) return slack;
  const { teamId, ownerUserId } = slack.value.section;
  const machine = await machineName(talk);
  if (!machine.ok) return machine;
  const agent = await bedrock(talk);
  if (!agent.ok) return agent;
  const { key, region, model } = agent.value;
  const values = { machine: machine.value, teamId, ownerUserId, model, region };
  const path = await projectDirectory(talk, values);
  if (!path.ok) return path;
  const alias = await projectAlias(talk, path.value);
  if (!alias.ok) return alias;
  const written: ConfigValues = { ...values, alias: alias.value, path: path.value };
  return got({
    tokens: slack.value.tokens,
    key,
    config: configJson(written),
    values: Object.values(written),
    alias: alias.value,
  });
}

// ----------------------------------------------------------------------------- the conversation for Discord

/** The longest name of a server or of an account that a line shows; a longer one is cut and ends in `…`. */
const NAME_SHOWN = 100;

/** A secret shorter than this is not looked for inside a name: it would turn up inside ordinary ones. */
const SHORTEST_SECRET_SOUGHT = 8;

/**
 * A name Discord gave, of a server or of an account, as a line may show it: on one line, without
 * a character a terminal acts on or nobody sees, and cut to `NAME_SHOWN` characters. The empty
 * text for what is no text, and for a name that holds a secret of the conversation.
 */
function shownName(talk: Talk, value: unknown): string {
  if (typeof value !== 'string') return '';
  const line = value
    .toWellFormed()
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Never half of a pair: the cut falls between two characters.
  const name =
    line.length <= NAME_SHOWN ? line : `${line.slice(0, NAME_SHOWN - 1).replace(/[\ud800-\udbff]$/, '')}…`;
  const secret = [...talk.keys].some((key) => key.length >= SHORTEST_SECRET_SOUGHT && value.includes(key));
  return secret ? '' : name;
}

/** What Discord said to a question of `init`, as far as `init` relies on it. */
type DiscordSaid<T> = { is: 'ok'; value: T } | { is: 'token_refused' } | { is: 'unreachable' };

/**
 * Asks Discord one thing and reads the answer. An answer in which Discord says yes and that
 * `read` cannot make anything of is not Discord as the bridge knows it, and neither is a call
 * that fails, nor an answer that says neither yes nor that the token will not do: all of them
 * are read as "no answer", which the person may ask for again.
 */
async function saidByDiscord<T>(
  ask: () => Promise<unknown>,
  read: (answer: Record<string, unknown>) => T | undefined,
): Promise<DiscordSaid<T>> {
  let answer: unknown;
  try {
    answer = await ask();
  } catch {
    return { is: 'unreachable' };
  }
  if (!isRecord(answer)) return { is: 'unreachable' };
  if (answer.ok === true) {
    const value = read(answer);
    return value === undefined ? { is: 'unreachable' } : { is: 'ok', value };
  }
  const refused =
    answer.ok === false && (answer.problem === 'token_refused' || answer.problem === 'no_token');
  return refused ? { is: 'token_refused' } : { is: 'unreachable' };
}

/**
 * Has Discord answer one question. While it gives no answer the person decides whether to try
 * again: that is the question of step 3, and counts with it. A person who gives up has not
 * ended the input: `init` has failed.
 *
 * @returns What Discord said; undefined when it refused the token, which two lines have said.
 */
async function answeredByDiscord<T>(
  talk: Talk,
  ask: () => Promise<DiscordSaid<T>>,
): Promise<Step<T | undefined>> {
  for (;;) {
    const said = await ask();
    if (said.is === 'ok') return got(said.value);
    if (said.is === 'token_refused') {
      say(talk, ON_DISCORD.tokenRefused);
      say(talk, ON_DISCORD.tokenRepair);
      return got(undefined);
    }
    say(talk, ON_DISCORD.unreachable);
    const again = await yesNo(talk, 'retry', SAY.retry, true);
    if (!again.ok) return again;
    if (!again.value) {
      say(talk, ON_DISCORD.gaveUp);
      return stop('failed');
    }
  }
}

/** The application of the bot, as far as the conversation goes on with it. */
type Application = {
  applicationId: string;
  /** The account that owns the application, where Discord named one. */
  ownerUserId: string | undefined;
  /** Whether the bot joins a server only through the full OAuth2 code grant, as Discord last said. */
  requiresCodeGrant: boolean;
};

/** What `askApplication` said, read as untrusted: undefined for what is no such answer. */
function readApplication(
  answer: Record<string, unknown>,
):
  | (Application & { messageContent: boolean; interactionsEndpoint: boolean; publicBot: boolean })
  | undefined {
  const { applicationId, messageContent, interactionsEndpoint, publicBot, ownerUserId } = answer;
  if (!isDiscordId(applicationId)) return undefined;
  if (typeof messageContent !== 'boolean' || typeof interactionsEndpoint !== 'boolean') return undefined;
  return {
    applicationId,
    ownerUserId: isDiscordId(ownerUserId) ? ownerUserId : undefined,
    messageContent,
    interactionsEndpoint,
    // Only a plain yes says that anybody may add the bot, and that the bot needs the code grant.
    publicBot: publicBot === true,
    requiresCodeGrant: answer.requiresCodeGrant === true,
  };
}

function discordToken(talk: Talk): Promise<Step<string>> {
  return question(talk, {
    id: 'discord-token',
    text: ON_DISCORD.token,
    secret: true,
    check: (answer) => {
      if (answer === '') return refuse(SAY.empty);
      // The one form the adapter holds a token to: a text a request can carry.
      if (!isSendableToken(answer)) return refuse(ON_DISCORD.tokenForm);
      return secretLine(DISCORD_BOT_TOKEN, answer) === undefined ? refuse(SAY.unstorable) : accept(answer);
    },
  });
}

/**
 * Step D3: the bot token, and what Discord says of it and of its application. Each round asks
 * for the token and ends in one of three ways: Discord confirms it, the conversation ends, or
 * something has to be repaired first and the token is asked for again. The question is bounded
 * like every other, so the rounds are.
 *
 * @param machine The machine name of step D2, which was typed before any token was known.
 */
async function discordBot(
  talk: Talk<DiscordInitDeps>,
  machine: string,
): Promise<Step<{ token: string; application: Application }>> {
  const { discord } = talk.deps;
  for (;;) {
    const typed = await discordToken(talk);
    if (!typed.ok) return typed;
    const token = typed.value;
    // Known from here on: no later answer may be it, whether Discord takes it or not.
    talk.keys.add(token);
    // The name turns out to be the token: it must not be sent to chat, as step D6 would.
    if (isSecret(talk, machine)) {
      say(talk, SAY.secretInConfig);
      return stop('failed');
    }
    say(talk, ON_DISCORD.asking);
    const bot = await answeredByDiscord(talk, () =>
      saidByDiscord(
        () => discord.askBot(token),
        (answer) => (isDiscordId(answer.botUserId) ? true : undefined),
      ),
    );
    if (!bot.ok) return bot;
    if (bot.value === undefined) continue;
    const application = await answeredByDiscord(talk, () =>
      saidByDiscord(() => discord.askApplication(token), readApplication),
    );
    if (!application.ok) return application;
    if (application.value === undefined) continue;
    const { applicationId, ownerUserId, requiresCodeGrant } = application.value;
    const { messageContent, interactionsEndpoint, publicBot } = application.value;
    if (!messageContent) {
      say(talk, ON_DISCORD.contentOff);
      say(talk, ON_DISCORD.contentRepair);
    }
    if (interactionsEndpoint) {
      say(talk, ON_DISCORD.endpointSet);
      say(talk, ON_DISCORD.endpointRepair);
    }
    if (!messageContent || interactionsEndpoint) {
      say(talk, ON_DISCORD.tokenAgain);
      continue;
    }
    if (publicBot) {
      say(talk, ON_DISCORD.publicBot);
      say(talk, ON_DISCORD.publicRepair);
    }
    say(talk, ON_DISCORD.confirmed);
    return got({ token, application: { applicationId, ownerUserId, requiresCodeGrant } });
  }
}

/** The servers `askGuilds` listed, read as untrusted: each under an id of Discord, once, with a name that can be shown. */
function readServers(
  talk: Talk,
  answer: Record<string, unknown>,
): { id: string; name: string }[] | undefined {
  const { guilds } = answer;
  if (!Array.isArray(guilds)) return undefined;
  const servers: { id: string; name: string }[] = [];
  for (const guild of guilds as unknown[]) {
    const id: unknown = isRecord(guild) ? guild.id : undefined;
    if (!isDiscordId(id) || servers.some((listed) => listed.id === id)) continue;
    servers.push({ id, name: shownName(talk, isRecord(guild) ? guild.name : undefined) });
  }
  return servers;
}

/**
 * The server of the machine: its id, and its name as a line shows it (`shownName`), which is
 * empty where there is none to show.
 */
type Server = { id: string; name: string };

/**
 * Step D4: the server of the machine. One server is the server. With none, the person adds the
 * bot by the address that is shown, and Discord is asked again. With several, the person names
 * one by its number, and a line names the server that number chose. A line that was typed
 * while Discord was asked is no answer to that question: it comes before the list has been on
 * the screen for `CONFIRMATION_READ_MS`.
 *
 * While the application requires the full OAuth2 code grant, the address would add no bot. It
 * is not shown: the person is told where the switch is, and after their Enter Discord is asked
 * how the application is set up now, before it is asked for the servers again.
 */
async function server(
  talk: Talk<DiscordInitDeps>,
  token: string,
  application: Application,
): Promise<Step<Server>> {
  let { requiresCodeGrant } = application;
  for (;;) {
    const listed = await answeredByDiscord(talk, () =>
      saidByDiscord(
        () => talk.deps.discord.askGuilds(token),
        (answer) => readServers(talk, answer),
      ),
    );
    if (!listed.ok) return listed;
    // Discord took this token a moment ago: without it there is nothing to go on with.
    if (listed.value === undefined) return stop('failed');
    const servers = listed.value;
    const [only] = servers;
    if (only === undefined) {
      say(talk, ON_DISCORD.noServer);
      if (requiresCodeGrant) {
        say(talk, ON_DISCORD.codeGrantOn);
        say(talk, ON_DISCORD.codeGrantRepair);
        const switched = await question(talk, {
          id: 'code-grant',
          text: ON_DISCORD.codeGrantOff,
          check: () => accept(true),
        });
        if (!switched.ok) return switched;
        // Whether the switch is off now is asked of Discord, not taken from the Enter.
        const now = await answeredByDiscord(talk, () =>
          saidByDiscord(() => talk.deps.discord.askApplication(token), readApplication),
        );
        if (!now.ok) return now;
        // Discord refuses the token now, which two lines have said: there is nothing to go on with.
        if (now.value === undefined) return stop('failed');
        requiresCodeGrant = now.value.requiresCodeGrant;
        continue;
      }
      const address = invitationAddress(application.applicationId);
      if (address === undefined) throw new TypeError('the application has no id an address can name');
      say(talk, ON_DISCORD.invite(address));
      const added = await question(talk, {
        id: 'invited',
        text: ON_DISCORD.invited,
        check: () => accept(true),
      });
      if (!added.ok) return added;
      continue;
    }
    if (servers.length === 1) {
      say(talk, ON_DISCORD.server(only.name));
      return got(only);
    }
    say(talk, ON_DISCORD.severalServers(servers.length));
    say(talk, ON_DISCORD.ownServerAlone);
    for (const [index, each] of servers.entries()) say(talk, ON_DISCORD.listed(index + 1, each.name));
    // No line that was there before the list was: a number that was typed while Discord was
    // asked would choose a server nobody has seen named.
    const onScreen = shownSince(talk, CONFIRMATION_READ_MS);
    let chosen: Step<{ number: number; named: Server }>;
    try {
      chosen = await question(talk, {
        id: 'server',
        text: ON_DISCORD.whichServer,
        check: (answer) => {
          // The terminal hands over a line that waited at once: this one was typed unseen, and is not looked at.
          if (!onScreen.longEnough()) return refuse(ON_DISCORD.serverTypedAhead);
          const number = /^[0-9]{1,3}$/.test(answer) ? Number(answer) : 0;
          const named = servers[number - 1];
          return named === undefined
            ? refuse(ON_DISCORD.serverNumber(servers.length))
            : accept({ number, named });
        },
      });
    } finally {
      onScreen.stop();
    }
    if (!chosen.ok) return chosen;
    // The server the number chose, on a line of its own: the pairing waits in that one.
    say(talk, ON_DISCORD.chosenServer(chosen.value.number, chosen.value.named.name));
    return got(chosen.value.named);
  }
}

/** After how long something comes, as a line says it: in hours and minutes, a day at the most. */
function durationShown(ms: unknown): string | undefined {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return undefined;
  const minutes = Math.min(Math.max(1, Math.ceil(ms / 60_000)), 24 * 60);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${rest}분`;
  return rest === 0 ? `${hours}시간` : `${hours}시간 ${rest}분`;
}

/** Why a pairing of Discord that rejected did, as the lines that say it. */
function whyNotPaired(error: unknown, late: boolean, shown: boolean): string[] {
  // Only a code that was shown can have failed to come in time.
  if (late && shown) return [SAY.noMessage, ON_DISCORD.notSeen];
  if (!(error instanceof ChannelPairingError)) return [ON_DISCORD.notPaired];
  switch (error.reason) {
    case 'tries':
      return [ON_DISCORD.tries];
    case 'few_starts':
      return [ON_DISCORD.fewStarts, ON_DISCORD.startsBack(durationShown(error.resetAfterMs))];
    case 'token_refused':
      return [ON_DISCORD.tokenRefused, ON_DISCORD.tokenRepair];
    case 'intents':
      return [ON_DISCORD.intentsRefused, ON_DISCORD.contentRepair];
    default:
      return [ON_DISCORD.notPaired];
  }
}

/**
 * The line for what a pairing tells of a code that made nobody the owner; undefined for what is
 * no such note.
 *
 * @param server The name of the server the pairing waits in, as step D4 showed it: the line
 *   about a code in another server names it.
 */
function noteLine(note: unknown, server: string): string | undefined {
  if (note === 'in_other_server') return ON_DISCORD.inOtherServer(server);
  const notes: Readonly<Record<string, string>> = ON_DISCORD.notes;
  return typeof note === 'string' && Object.hasOwn(notes, note) ? notes[note] : undefined;
}

/**
 * The number the person types to make the account that wrote the code the owner: the first
 * `CONFIRMATION_DIGITS` digits of a fresh code of the source the pairing code came from. A
 * fresh code that is no pairing code gives no number, and neither does one whose first digits
 * are zeros alone or stand in a row in the pairing code; another is drawn then.
 *
 * It is called when the pairing has settled and not before: nobody who typed a line until then
 * knew the number, and a line that guessed it is no answer (`CONFIRMATION_READ_MS`).
 *
 * @param code The pairing code of this conversation.
 * @returns undefined when `CONFIRMATION_DRAWS` codes gave no number.
 */
function confirmationNumber(talk: Talk<DiscordInitDeps>, code: string): string | undefined {
  for (let draw = 0; draw < CONFIRMATION_DRAWS; draw += 1) {
    const fresh: unknown = talk.deps.pairingCode();
    if (!isPairingCode(fresh)) continue;
    const number = fresh.slice(0, CONFIRMATION_DIGITS);
    if (!/^0+$/.test(number) && !code.includes(number)) return number;
  }
  return undefined;
}

/**
 * Counts how long something has been on the screen that a line is to answer: the list of
 * servers (step D4), and the number that confirms the owner (step D5). It is called the moment
 * before the question about it is asked for the first time, and counts on while that question
 * is asked again.
 *
 * The time is counted in two halves, one timer after the other. A program that stood still for
 * a while (a machine that slept) finds a timer due the moment it runs again, before it has read
 * the lines that waited for it. It does not find two: the second half is counted from then, and
 * the lines that waited are read meanwhile.
 *
 * @returns `longEnough` says whether `ms` are over, and `stop` ends the count.
 */
function shownSince(talk: Talk, ms: number): { longEnough(): boolean; stop(): void } {
  let longEnough = false;
  let cancel = talk.deps.after(ms / 2, () => {
    cancel = talk.deps.after(ms / 2, () => {
      longEnough = true;
    });
  });
  return { longEnough: () => longEnough, stop: () => cancel() };
}

/**
 * The account that wrote the code, as a line names it: the name Discord shows for it, and its
 * user name beside it where the two differ. Undefined when neither can be shown.
 */
function shownAccount(talk: Talk, name: unknown, username: unknown): string | undefined {
  const shown = shownName(talk, name);
  const user = shownName(talk, username);
  if (shown === '') return user === '' ? undefined : user;
  return user === '' || user === shown ? shown : `${shown} (${user})`;
}

/** Who wrote the pairing message, and where: the owner, the machine channel, and the message itself. */
type PairedPlace = { userId: string; channelId: string; messageId: string };

/**
 * Step D5: the owner and the machine channel. The pairing runs under the time limits of step 4.
 * Whoever wrote the code is shown by name, and becomes the owner only when the person at the
 * terminal types the number the question names, which is made once the pairing has settled.
 * The question has no default, and a line that was typed while the pairing waited is no answer
 * to it: it comes before the number has been on the screen for `CONFIRMATION_READ_MS`.
 *
 * @param guild The server of step D4.
 */
async function channelOwner(
  talk: Talk<DiscordInitDeps>,
  token: string,
  guild: Server,
  application: Application,
): Promise<Step<PairedPlace>> {
  const code: unknown = talk.deps.pairingCode();
  // Whoever writes the code becomes the owner, so a code that is no code must never be waited for.
  if (!isPairingCode(code)) {
    say(talk, SAY.noCode);
    return stop('failed');
  }
  say(talk, ON_DISCORD.pairing);
  say(talk, ON_DISCORD.connecting);
  say(talk, SAY.waiting);
  const waited = await underTimeLimit(
    talk,
    () => say(talk, ON_DISCORD.writeCode(code)),
    (signal, listening, tell) =>
      talk.deps.pair(token, { code, guildId: guild.id }, signal, listening, (note) => {
        const line = noteLine(note, guild.name);
        if (line !== undefined) tell(line);
      }),
    (error, late, shown) => {
      for (const line of whyNotPaired(error, late, shown)) say(talk, line);
    },
  );
  if (waited.is === 'failed') return stop('failed');
  if (waited.is === 'unsettled') {
    for (const line of waited.shown ? [SAY.noMessage, ON_DISCORD.notSeen] : [ON_DISCORD.notPaired]) {
      say(talk, line);
    }
    return stop('failed');
  }
  const paired: Record<string, unknown> = isRecord(waited.owner) ? waited.owner : {};
  const { userId, channelId, messageId } = paired;
  const account = shownAccount(talk, paired.name, paired.username);
  if (!isDiscordId(userId) || !isDiscordId(channelId) || !isDiscordId(messageId) || account === undefined) {
    say(talk, ON_DISCORD.writerUnreadable);
    return stop('failed');
  }
  // Made now, when the pairing has settled: whoever typed a line before did not know it.
  const number = confirmationNumber(talk, code);
  if (number === undefined) {
    say(talk, ON_DISCORD.noNumber);
    return stop('failed');
  }
  say(talk, ON_DISCORD.writer(account));
  if (application.ownerUserId !== undefined && application.ownerUserId !== userId) {
    say(talk, ON_DISCORD.notTheMaker);
  }
  // No default, no yes, and no line that was there before the number was: whatever was typed
  // while the pairing waited confirms nobody, a guess at the number included.
  const onScreen = shownSince(talk, CONFIRMATION_READ_MS);
  let confirmed: Step<boolean>;
  try {
    confirmed = await question(talk, {
      id: 'owner',
      text: ON_DISCORD.isOwner(number),
      check: (answer) => {
        // The terminal hands over a line that waited at once: this one was typed unseen, and is not looked at.
        if (!onScreen.longEnough()) return refuse(ON_DISCORD.typedAhead);
        if (answer === number) return accept(true);
        return NO.includes(answer.toLowerCase()) ? accept(false) : refuse(ON_DISCORD.numberOrNo);
      },
    });
  } finally {
    onScreen.stop();
  }
  if (!confirmed.ok) return confirmed;
  if (!confirmed.value) {
    say(talk, ON_DISCORD.notOwner);
    // Nothing was written, so the command is run again as it was run: with --force where it replaces a configuration.
    say(talk, ON_DISCORD.pairAgain(talk.deps.force));
    return stop('failed');
  }
  say(talk, ON_DISCORD.paired);
  return got({ userId, channelId, messageId });
}

/** The largest status and the largest JSON error code of an answer that a line shows. */
const LARGEST_STATUS = 999;
const LARGEST_CODE = 9_999_999;

/** The status and the code of an answer of Discord, in brackets, as far as they are numbers of their kind. */
function numbersShown(answer: Record<string, unknown>): string {
  const whole = (value: unknown, from: number, to: number): number | undefined =>
    typeof value === 'number' && Number.isInteger(value) && value >= from && value <= to ? value : undefined;
  const status = whole(answer.status, 100, LARGEST_STATUS);
  const code = whole(answer.code, 1, LARGEST_CODE);
  const parts = [
    ...(status === undefined ? [] : [`HTTP ${status}`]),
    ...(code === undefined ? [] : [`코드 ${code}`]),
  ];
  return parts.length === 0 ? '' : ` (${parts.join(', ')})`;
}

function isProofStep(step: unknown): step is ProofStep {
  return typeof step === 'string' && Object.hasOwn(PROOF_NEEDS, step);
}

function isPermissionName(name: unknown): name is PermissionName {
  return typeof name === 'string' && Object.hasOwn(PERMISSION_SHOWN, name);
}

/** Why a proof that did not pass did not, as the lines that say it: which step, and why. */
function whyNotProved(result: unknown): string[] {
  const failed: Record<string, unknown> = isRecord(result) ? result : {};
  const step = isProofStep(failed.step) ? failed.step : undefined;
  const lines: string[] = step === undefined ? [] : [ON_DISCORD.stepFailed[step]];
  if (failed.problem === 'permission' && step !== undefined) {
    const named = (Array.isArray(failed.needs) ? (failed.needs as unknown[]) : []).filter(isPermissionName);
    const needs = named.length > 0 ? named : PROOF_NEEDS[step];
    return [...lines, ON_DISCORD.lacks(needs.map((name) => PERMISSION_SHOWN[name])), ON_DISCORD.grant];
  }
  if (failed.problem === 'token_refused') return [...lines, ON_DISCORD.tokenRefused, ON_DISCORD.tokenRepair];
  if (failed.problem === 'refused') return [...lines, ON_DISCORD.refused(numbersShown(failed))];
  return [...lines, ON_DISCORD.unreachable];
}

/**
 * Step D6: the proof. The one line it posts names the machine, as the chat profile of Discord
 * writes inert text: whatever the name holds, it is text there.
 */
async function proof(
  talk: Talk<DiscordInitDeps>,
  token: string,
  machine: string,
  place: PairedPlace,
): Promise<Step<true>> {
  say(talk, ON_DISCORD.proving);
  let result: unknown;
  try {
    result = await talk.deps.prove(
      token,
      { channelId: place.channelId, messageId: place.messageId },
      {
        threadName: ON_DISCORD.threadName,
        text: ON_DISCORD.channelLine(inertText(machine)),
      },
    );
  } catch {
    // What it failed with is not shown: an error of unknown origin may quote what it was given.
    result = undefined;
  }
  if (isRecord(result) && result.ok === true) {
    say(talk, ON_DISCORD.proved);
    return got(true);
  }
  for (const line of whyNotProved(result)) say(talk, line);
  return stop('failed');
}

/** What the conversation for Discord puts into `config.json`. */
type DiscordValues = {
  machine: string;
  guildId: string;
  channelId: string;
  ownerUserId: string;
  applicationId: string;
  model: string;
  region: string;
  alias: string;
  path: string;
};

/** `config.json` as `init` writes it for Discord: one machine, its server, channel, owner and application, one project, the Claude agent. */
function discordConfigJson(values: DiscordValues): unknown {
  const { guildId, channelId, ownerUserId, applicationId } = values;
  return {
    machine: { name: values.machine },
    discord: { guildId, channelId, ownerUserId, applicationId },
    defaults: { agent: 'claude', project: values.alias },
    projects: { [values.alias]: { path: values.path } },
    agents: { claude: { model: values.model, region: values.region } },
  };
}

/** The bot token `discord.env` holds, when the file can be read and holds one. */
function storedDiscordToken(file: string): string | undefined {
  const secrets = readSecrets(file);
  return secrets === undefined ? undefined : held(secrets, DISCORD_BOT_TOKEN);
}

/**
 * The secrets the files of the setup hold now, as far as the files can be read: the bot token of
 * `discord.env` and the credential of `agent.env`.
 */
function storedSecrets(talk: Talk): string[] {
  const token = storedDiscordToken(talk.files.chat);
  return [...(token === undefined ? [] : [token]), ...(storedCredential(talk.files.agent) ?? [])];
}

/** The section `discord` as `init` writes it: the server, the machine channel, the owner and the application. */
type DiscordSection = { guildId: string; channelId: string; ownerUserId: string; applicationId: string };

/**
 * Steps D3 to D6: everything that is asked about Discord, and the proof. Nothing is written to
 * the disk here.
 *
 * @param machine The name of the machine, which the proof sends to chat.
 * @returns The bot token Discord confirmed, and the section of the machine.
 */
async function askDiscord(
  talk: Talk<DiscordInitDeps>,
  machine: string,
): Promise<Step<{ token: string; section: DiscordSection }>> {
  // The name goes to chat in step D6, before step D7 looks into `agent.env`: a secret that a file
  // of the setup holds must not be it.
  if (storedSecrets(talk).includes(machine)) {
    say(talk, SAY.secretInConfig);
    return stop('failed');
  }
  const bot = await discordBot(talk, machine);
  if (!bot.ok) return bot;
  const { token, application } = bot.value;
  const guild = await server(talk, token, application);
  if (!guild.ok) return guild;
  const paired = await channelOwner(talk, token, guild.value, application);
  if (!paired.ok) return paired;
  const proved = await proof(talk, token, machine, paired.value);
  if (!proved.ok) return proved;
  return got({
    token,
    section: {
      guildId: guild.value.id,
      channelId: paired.value.channelId,
      ownerUserId: paired.value.userId,
      applicationId: application.applicationId,
    },
  });
}

/** Steps D2 to D7: everything that is asked. Nothing is written to the disk here but the project directory. */
async function askForDiscord(talk: Talk<DiscordInitDeps>): Promise<Step<Answers>> {
  const machine = await machineName(talk);
  if (!machine.ok) return machine;
  const discord = await askDiscord(talk, machine.value);
  if (!discord.ok) return discord;
  const { token, section } = discord.value;
  const agent = await bedrock(talk);
  if (!agent.ok) return agent;
  const { key, region, model } = agent.value;
  // A directory is judged the same for either chat service: here the machine stands in a workspace the configuration accepts.
  const { teamId, ownerUserId } = ACCEPTED;
  const path = await projectDirectory(talk, { machine: machine.value, teamId, ownerUserId, model, region });
  if (!path.ok) return path;
  const alias = await projectAlias(talk, path.value);
  if (!alias.ok) return alias;
  const written: DiscordValues = {
    machine: machine.value,
    guildId: section.guildId,
    channelId: section.channelId,
    ownerUserId: section.ownerUserId,
    applicationId: section.applicationId,
    model,
    region,
    alias: alias.value,
    path: path.value,
  };
  return got({
    tokens: storedDiscordToken(talk.files.chat) === token ? undefined : [[DISCORD_BOT_TOKEN, token]],
    key,
    config: discordConfigJson(written),
    values: Object.values(written),
    alias: alias.value,
  });
}

/**
 * The questions of a run that adds Discord or starts it over ("A machine of the other chat
 * service, and of both" in the header): steps D3 to D6, for the machine as it is named.
 */
async function askDiscordBeside(
  talk: Talk<DiscordInitDeps>,
  machine: Machine,
): Promise<Step<ServiceAnswers>> {
  const { name } = machine.config.machine;
  // Nobody typed this name now, and it goes to chat all the same: one that is shaped like a
  // Slack token is refused as the question of step D2 refuses it.
  if (isSecret(talk, name)) {
    say(talk, SAY.secretInConfig);
    return stop('failed');
  }
  const discord = await askDiscord(talk, name);
  if (!discord.ok) return discord;
  const { token, section } = discord.value;
  return got({
    tokens: storedDiscordToken(talk.files.chat) === token ? undefined : [[DISCORD_BOT_TOKEN, token]],
    section,
  });
}

// ----------------------------------------------------------------------------- running a conversation

/** The files of a setup for one chat service, in the configuration directory of a home. */
function setupFiles(home: string, service: ChatServiceName): SetupFiles {
  const dir = bridgePaths(home).configDir;
  return {
    dir,
    chat: join(dir, SECRETS_FILES[service]),
    agent: join(dir, 'agent.env'),
    config: join(dir, 'config.json'),
    backup: join(dir, 'config.json.bak'),
  };
}

/**
 * Step 1, the questions of one conversation, and steps 8 and 9: what a conversation does by
 * what `config.json` holds ("What a run does, by what `config.json` holds" in the header).
 *
 * @param service The chat service the conversation sets the machine up for.
 * @param ask Everything that conversation asks to set a machine up.
 * @param askBeside What it asks to add its chat service to a machine that is set up for the
 *   other one, or to start its chat service over on a machine of both.
 */
async function converse<Deps extends CommonDeps>(
  deps: Deps,
  service: ChatServiceName,
  ask: (talk: Talk<Deps>) => Promise<Step<Answers>>,
  askBeside: (talk: Talk<Deps>, machine: Machine) => Promise<Step<ServiceAnswers>>,
): Promise<InitResult> {
  const talk: Talk<Deps> = {
    deps,
    service,
    home: deps.home,
    files: setupFiles(deps.home, service),
    asked: new Map(),
    keys: new Set(),
  };
  const { files } = talk;
  // What `config.json` is decides what the run does: the table of the header. A run that
  // changes nothing ends here, before anything is touched.
  const found = configFound(files.config, { home: talk.home });
  if (found.is === 'unreadable') return leftUnread(talk, found.why);
  const machine = found.is === 'configuration' ? found : undefined;
  const own = machine !== undefined && Object.hasOwn(machine.config, service);
  const other = machine !== undefined && Object.hasOwn(machine.config, otherThan(service));
  if (own && !deps.force) return alreadySetUp(talk, other);
  if (other && !own && deps.force) return otherStays(talk);
  // Beside the other chat service a run keeps the machine: without `force` it adds its own
  // chat service, and with `force` it starts its own over. Such a run writes no `agent.env`.
  const kept = other ? machine : undefined;
  const written = kept === undefined ? [files.chat, files.agent, files.config] : [files.chat, files.config];
  if (!writable(talk, written)) {
    say(talk, SAY.nothingWritten);
    return { outcome: 'failed' };
  }
  if (kept !== undefined) {
    say(talk, deps.force ? SAY.startingOne(service) : SAY.adding(service));
    const beside = await askBeside(talk, kept);
    if (!beside.ok) {
      say(talk, SAY.nothingWritten);
      return { outcome: beside.outcome };
    }
    return writeBeside(talk, kept, beside.value);
  }
  const answers = await ask(talk);
  if (!answers.ok) {
    say(talk, SAY.nothingWritten);
    return { outcome: answers.outcome };
  }
  return write(talk, answers.value);
}

/** Run the conversation for Slack. See the header. */
export async function runInit(deps: InitDeps): Promise<InitResult> {
  try {
    return await converse(deps, 'slack', ask, askSlack);
  } catch {
    // Whatever failed is not shown: an error of unknown origin may quote what it was given.
    try {
      deps.prompter.say(SAY.unexpected);
    } catch {
      // Nothing can be shown either; the outcome still says it.
    }
    return { outcome: 'failed' };
  }
}

/**
 * Run the conversation for Discord. See "The conversation for Discord" in the header. Like
 * `runInit`, it never rejects.
 */
export async function runDiscordInit(deps: DiscordInitDeps): Promise<InitResult> {
  try {
    return await converse(deps, 'discord', askForDiscord, askDiscordBeside);
  } catch {
    // Whatever failed is not shown: an error of unknown origin may quote what it was given.
    try {
      deps.prompter.say(SAY.unexpected);
    } catch {
      // Nothing can be shown either; the outcome still says it.
    }
    return { outcome: 'failed' };
  }
}

/** How taking a chat service away ended, and what is said of it (`removeChatService`). */
export type RemoveResult = {
  /**
   * `removed`: the section is gone from `config.json`. `refused`: nothing was changed.
   * `failed`: the files could not be written and are not all as they were, and the lines say
   * what is where.
   */
  outcome: 'removed' | 'refused' | 'failed';
  /** Korean, one fact per line. */
  lines: string[];
};

/** Whether anything stands at `path`. What cannot be looked at stands for nothing. */
function standsAt(path: string): boolean {
  try {
    return exists(path);
  } catch {
    return false;
  }
}

function takeAway(home: string, service: ChatServiceName): RemoveResult {
  const files = setupFiles(home, service);
  const refused = (...lines: string[]): RemoveResult => ({ outcome: 'refused', lines });
  // What `config.json` is decides whether there is anything to take away: the table of the header.
  const found = configFound(files.config, { home });
  if (found.is === 'absent') return refused(ON_REMOVAL.notSetUp);
  if (found.is === 'unreadable') return refused(...whyNotRead(found.why, undefined));
  const machine = found;
  if (!Object.hasOwn(machine.config, service)) return refused(ON_REMOVAL.notConfigured(service));
  if (!Object.hasOwn(machine.config, otherThan(service))) return refused(ON_REMOVAL.onlyService(service));
  // What is left is a configuration of the other chat service: no rule relates the two sections.
  const text = textOf(withoutSection(machine.json, service));
  const placement = putInPlace(files, [{ file: files.config, text }], {
    over: machine.text,
    dir: 'leave',
    back: 'always',
  });
  if (placement.is !== 'placed') {
    const lines = whyNotPlaced(placement, `${SHOWN[service].command} --remove`);
    const asItWas = placement.is === 'changed' || placement.restored;
    return { outcome: asItWas ? 'refused' : 'failed', lines };
  }
  return {
    outcome: 'removed',
    lines: [
      ON_REMOVAL.givenUp(service),
      ON_REMOVAL.threadsKept(service),
      ON_REMOVAL.removed(service),
      SAY.backedUp,
      ...(standsAt(files.chat) ? [ON_REMOVAL.secretsLeft(fileName(files.chat))] : []),
      SAY.nextDoctor,
      SAY.nextStart,
    ],
  };
}

/**
 * Take one chat service away from a machine of both. See "Taking one away" in the header. It
 * asks nothing, and never throws.
 *
 * @param home Home directory of the account.
 * @param service The chat service that is taken away.
 */
export function removeChatService(home: string, service: ChatServiceName): RemoveResult {
  try {
    return takeAway(home, service);
  } catch {
    // Whatever failed is not shown: an error of unknown origin may quote what it was given.
    return { outcome: 'failed', lines: [SAY.unexpected] };
  }
}

export type PairingOptions = {
  botToken: string;
  appToken: string;
  code: string;
  /** The workspace the bot token belongs to. */
  teamId: string;
  signal: AbortSignal;
  /** Called once, when the connection is open and a direct message to the bot would be seen. */
  listening: () => void;
  /** Base URL of the Web API; tests point it at a local stand-in. */
  slackApiUrl?: string;
};

/** The reaction that marks the message a pairing took. */
export const PAIRING_REACTION = 'white_check_mark';

/** How long one request to Slack may take while pairing. */
const PAIRING_REQUEST_TIMEOUT_MS = 10_000;

/** Why a pairing ended without an owner. */
export type PairingFailure =
  /** The signal fired. */
  | 'aborted'
  /** `PAIRING_WRONG_LIMIT` direct messages held another text than the code. */
  | 'wrong_tries'
  /** Slack refused the tokens, named another workspace, or the connection could not be opened. */
  | 'connection';

const PAIRING_FAILURES: Readonly<Record<PairingFailure, string>> = {
  aborted: 'the pairing was given up before the code arrived',
  wrong_tries: 'the pairing ended after too many direct messages with another text than the code',
  connection: 'the pairing could not connect to Slack',
};

/**
 * What `pairWithOwner` rejects with. Its message is one of three fixed sentences: it holds no
 * token, and nothing Slack or a client said is attached to it.
 */
export class PairingError extends Error {
  readonly reason: PairingFailure;

  constructor(reason: PairingFailure) {
    super(PAIRING_FAILURES[reason]);
    this.name = 'PairingError';
    this.reason = reason;
  }
}

/** What a pairing makes of one event. */
export type PairingVerdict =
  /** The message of the owner: it holds the code. */
  | { is: 'owner'; userId: string; message: MessageRef }
  /** A direct message of a person that holds another text: a wrong try. */
  | { is: 'wrong' }
  /** Not a message a pairing listens to. It neither pairs nor counts. */
  | { is: 'ignored' };

/**
 * Judges one normalised event for a pairing, by the rules of the header in their order.
 *
 * Only a message that could make its sender the owner is listened to: a direct message to the
 * bot (`surface` `dm`), written by a person (no `botId`, no `subtype`, a user who is not the bot
 * itself), in the workspace of the bot token. Such a message pairs when its text, without
 * surrounding whitespace, is exactly the code, and is a wrong try otherwise.
 *
 * Every other event is ignored, wherever it was written: a message in a channel, one of a bot
 * or an app, an edit, a deletion, a file, one of another workspace, a click. None of them can
 * ever pair, so none of them is a guess, and counting them would let the echo of an edit end a
 * pairing. A place of the event that could not be read arrives as a mark in `botId` or
 * `subtype`, or as an empty `teamId`: such a message is ignored like the others.
 */
export function judgePairingMessage(
  inbound: Inbound,
  expected: { code: string; teamId: string; botUserId: string },
): PairingVerdict {
  const ignored: PairingVerdict = { is: 'ignored' };
  if (inbound.kind !== 'message' || inbound.surface !== 'dm') return ignored;
  if (inbound.botId !== undefined || inbound.subtype !== undefined) return ignored;
  if (inbound.userId === undefined || inbound.userId === '') return ignored;
  if (inbound.userId === expected.botUserId) return ignored;
  if (expected.teamId === '' || inbound.teamId !== expected.teamId) return ignored;
  if (expected.code === '' || inbound.text.trim() !== expected.code) return { is: 'wrong' };
  return { is: 'owner', userId: inbound.userId, message: inbound.ref };
}

/** How a pairing ends: with an owner, without one, or over what `listening` threw. */
type PairingEnd = { owner: string; message: MessageRef } | { failure: PairingFailure } | { thrown: unknown };

/**
 * Wait for the owner's pairing message. See "Pairing" in the header.
 *
 * - `listening` is called once, when the adapter's `start()` has resolved for the expected
 *   workspace: from then on a direct message to the bot is seen. It is not called for a pairing
 *   that ends before that, nor once the signal has fired. What it throws ends the pairing: the
 *   connection is closed and the pairing rejects with that very error, which is the caller's own.
 * - Which message pairs, which counts as a wrong try and which is ignored: `judgePairingMessage`.
 *   Wrong tries are counted by message (`ref`): one that Slack delivers a second time is one try.
 * - Otherwise it rejects with a `PairingError` that names the reason, never with what Slack or a
 *   client said. Two things are refused before anything is sent: a code that is not
 *   `PAIRING_CODE_DIGITS` decimal digits (a `TypeError`), and what `createSlackAdapter` refuses
 *   (an empty token, an address that would carry the tokens unencrypted), with its own error.
 * - Slack naming another workspace for the bot token than `teamId` ends it as `connection`.
 * - While Slack cannot be reached the adapter keeps trying; the signal is what ends that. A
 *   connection the adapter says has ended for good ends the pairing as `connection`.
 * - Every message is acknowledged, the pairing message included, before the connection closes:
 *   one that was left unacknowledged would be delivered again, to the daemon, as a task.
 * - The reaction is a courtesy to the person: when it cannot be added, the pairing still holds.
 */
export async function pairWithOwner(options: PairingOptions): Promise<{ userId: string }> {
  const { code, teamId, signal, listening } = options;
  if (typeof code !== 'string' || !PAIRING_CODE.test(code)) {
    throw new TypeError(`a pairing code is ${PAIRING_CODE_DIGITS} decimal digits`);
  }
  if (signal.aborted) throw new PairingError('aborted');

  // The first call decides. Later ones change nothing: what arrives after the message that
  // paired, or after the pairing was given up, makes nobody the owner.
  let decide: (end: PairingEnd) => void = () => {};
  const decided = new Promise<PairingEnd>((resolve) => {
    decide = resolve;
  });
  let announce: (who: SlackIdentity | undefined) => void = () => {};
  const identified = new Promise<SlackIdentity | undefined>((resolve) => {
    announce = resolve;
  });
  // The messages that were wrong tries, each named by its place. Slack delivers a message again
  // when its acknowledgement was late or lost, and the same message is the same try.
  const wrongTries = new Set<string>();

  const adapter = createSlackAdapter({
    botToken: options.botToken,
    appToken: options.appToken,
    ...(options.slackApiUrl === undefined ? {} : { slackApiUrl: options.slackApiUrl }),
    requestTimeoutMs: PAIRING_REQUEST_TIMEOUT_MS,
    logger: SILENT,
    onInbound: async (inbound) => {
      // A message can arrive before `start()` has said who the bot is.
      const who = await identified;
      if (who === undefined) return;
      const verdict = judgePairingMessage(inbound, { code, teamId, botUserId: who.botUserId });
      if (verdict.is === 'owner') {
        decide({ owner: verdict.userId, message: verdict.message });
      } else if (verdict.is === 'wrong' && inbound.kind === 'message') {
        wrongTries.add(`${inbound.ref.channel} ${inbound.ref.ts}`);
        if (wrongTries.size >= PAIRING_WRONG_LIMIT) decide({ failure: 'wrong_tries' });
      }
    },
    // No connection is made again: the message the pairing waits for cannot come.
    onEnded: () => decide({ failure: 'connection' }),
  });

  const abort = (): void => decide({ failure: 'aborted' });
  signal.addEventListener('abort', abort, { once: true });
  try {
    adapter.start().then(
      (who) => {
        if (who.teamId !== teamId) {
          decide({ failure: 'connection' });
        } else if (!signal.aborted) {
          // Said before the first message is judged: whoever is told can send the code at once.
          try {
            listening();
          } catch (error) {
            decide({ thrown: error });
          }
        }
        announce(who);
      },
      () => {
        decide({ failure: 'connection' });
        announce(undefined);
      },
    );
    const end = await decided;
    // Bolt acknowledges a message right after `onInbound` returned. One turn of the event loop
    // lets the acknowledgement of the last message leave before the connection is closed.
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    if ('thrown' in end) throw end.thrown;
    if ('failure' in end) throw new PairingError(end.failure);
    await adapter.chat.react(end.message, PAIRING_REACTION).catch(() => {});
    return { userId: end.owner };
  } finally {
    signal.removeEventListener('abort', abort);
    await adapter.stop().catch(() => {});
  }
}

/**
 * The Bedrock values of a Claude Code settings file (`env.AWS_BEARER_TOKEN_BEDROCK`,
 * `env.AWS_REGION`, `env.ANTHROPIC_MODEL` of `<home>/.claude/settings.json`), each only when it is
 * non-empty text of one line. A file that is missing, unreadable or of another shape gives an
 * empty object, and so does a home directory that is no absolute path: nothing is read relative
 * to the directory the program happens to run in. What stands in the place of the file and is no
 * regular file (a named pipe, a device, a socket) is unreadable: it is not waited for, and nothing
 * is read from it. Never throws, and reads nothing else.
 */
export function importClaudeSettings(home: string): { key?: string; region?: string; model?: string } {
  const values: { key?: string; region?: string; model?: string } = {};
  try {
    if (typeof home !== 'string' || !home.startsWith('/')) return {};
    const text = readRegularFile(join(home, '.claude', 'settings.json'));
    const settings: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
    const env: unknown = isRecord(settings) && Object.hasOwn(settings, 'env') ? settings.env : undefined;
    if (!isRecord(env)) return {};
    const key = oneLine(env, BEDROCK_KEY);
    const region = oneLine(env, 'AWS_REGION');
    const model = oneLine(env, 'ANTHROPIC_MODEL');
    if (key !== undefined) values.key = key;
    if (region !== undefined) values.region = region;
    if (model !== undefined) values.model = model;
    return values;
  } catch {
    // Missing, unreadable, or not JSON: the person's setup gives nothing.
    return {};
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** What `env` holds under `name`, when that is text of one line with something in it. */
function oneLine(env: Record<string, unknown>, name: string): string | undefined {
  const value: unknown = Object.hasOwn(env, name) ? env[name] : undefined;
  if (typeof value !== 'string' || value.trim() === '' || LINE_BREAK.test(value)) return undefined;
  return value;
}
