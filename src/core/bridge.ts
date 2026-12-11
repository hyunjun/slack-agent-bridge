/**
 * The way into the bridge: every message and every button click the chat adapter receives is
 * handed to `handle`, and nothing reaches a session any other way.
 *
 * `handle` awaits nothing between its steps, so two events are never handled out of order, and
 * what it posts (notices, reactions) is queued, not awaited. The adapter acknowledges a message
 * when `handle` resolves and leaves it unacknowledged, to be delivered again, when `handle`
 * rejects. A click it acknowledges before it hands the click over (`SlackAdapterOptions.onInbound`
 * in `adapters/slack.ts`): a click for which `handle` rejects is lost, and the owner clicks
 * again. The claim of an event is a write of its own, made before anything acts on the event;
 * what the runner writes for it follows in the runner's own batch, and what the bridge keeps of
 * a task that waits for its project in a batch of the bridge. A crash between the two leaves a
 * message that was claimed and not carried out: it has no receipt, which tells the owner to
 * send it again.
 *
 * ## A message
 *
 * 1. `authorize`. Anything that is not a new message typed by the owner is dropped here, before
 *    anything is stored: the bridge's own posts and edits come back as events and must stay
 *    cheap. One exception: an edit or a deletion (subtype `message_changed` or `message_deleted`)
 *    of a message the owner wrote (no bot, the owner's user and workspace) goes to step 5. Under
 *    a chat profile whose deletions name no author, a deletion that names no user goes there as
 *    well, for the one thing it can do: see "A deletion that names no user".
 * 2. `route`. A message this bot does not act on is dropped.
 * 3. `Store.claim` with the key `message:<channel>:<ts>`; a message seen before is dropped.
 *    When the claim cannot be written, `handle` rejects and nothing has happened.
 * 4. A message that is older than `LATE_MS` when it arrives is not carried out, whatever it is:
 *    the owner went without a receipt for longer than the receipt promises and may have sent it
 *    again. Its thread is told that it came late and was not carried out. Its age is counted
 *    from the time it was sent: see "The time a message was sent".
 *    Otherwise act on the intent:
 *    - `new_task`: the agent is the directive's, else the default; the project is the
 *      directive's. Without one it is the default project where the machine has no other, and
 *      on a machine with several projects the task is not started: it waits for the owner to
 *      choose one (see "A task that waits for its project"). The mode is the directive's, else
 *      `ask`, and `ask` with a notice when the directive says `auto` on a machine where that is
 *      not available. `Projects.open` gives the working directory. Then `Sessions.begin` with a
 *      new record (the title is the first line of the prompt, cut to `TITLE_KEPT`) and the
 *      prompt. The message carries what it chose besides the prompt as `directives`: the agent,
 *      the project and the mode of the record, written as a JSON array in that order. Step 5
 *      compares an edit with them; they are never shown and never handed to an agent. A task
 *      that cannot start (an agent this machine does not run, a project that cannot be opened)
 *      gets one notice in its thread and no record.
 *    - `follow_up`: the text goes to the session of the thread as `message`. Where the project
 *      of that session is gone, the session is handed `project_gone` in its place (see "A
 *      thread whose project is gone").
 *    - `command`: see below.
 *    - `notice`: the matching notice is posted into the thread.
 *    A `new_task` and a `follow_up` that were accepted get the receipt reaction, once the
 *    session has the message; a `new_task` that waits for its project gets it once its record
 *    is written, before any session has it. When files were dropped from the message, the
 *    thread is told.
 * 5. An edit or a deletion: when the message is still waiting in the session of its thread and,
 *    for an edit, does not ask for the same any more, the session gets `retract`. Any other is
 *    dropped, except that of the message of a task that waits for its project (see the end of
 *    this step). An edited message asks for the same when the text it would hand over now is the
 *    text that is waiting and, for the message a session began with (the one that carries
 *    `directives`), it would begin the same task: routed and resolved as in step 4, it is a
 *    `new_task` that can start, with the same agent, project and mode. So an edit that changes
 *    one of these three and nothing else takes the message back (one that only spells out a
 *    default does not), and so does an edit after which the message would not be handed over at
 *    all (a command, a notice, a blank text, a message for another bot) or would start nothing
 *    (an agent this machine does not run, a project that cannot be opened). The three are
 *    compared with what the waiting message chose, not with the record: a mode the owner
 *    switched with a button or a command does not touch the message, and no edit is taken for a
 *    change because of it. A message that names no project, on a machine with several, asks for
 *    the project its task runs in, which is the one the owner chose on the card: the first
 *    message of such a task is taken back only for another text, agent or mode, or for a
 *    directive that names another project. (The chat service also reports an edit when it adds
 *    a link preview to a message; the message then asks for the same. The deletion of a message
 *    that has replies is likely to arrive as an edit that replaces its text.) An edit or a
 *    deletion of the message of a task that still waits for its project ends that wait: see
 *    "In the thread of a waiting task".
 *
 * ## The time a message was sent
 *
 * Step 4 counts the age of a message from the time it was sent to the time of this machine's
 * clock when the message arrives. When it was sent, its `sentAt` says, in milliseconds since
 * the epoch: the adapter of a chat service whose message id is not a time sets it. Where a
 * `sentAt` is there, it alone counts, whatever the timestamp reads as.
 *
 * A message without a `sentAt` is read by its timestamp, a decimal number of seconds since the
 * epoch, where the id of a message is a time. The chat profile this machine posts under says
 * whether it is, and the bridge is told (`BridgeDeps.messageIdIsTime`); a bridge that is told
 * nothing goes by Slack's chat profile, where it is. Where it is not, no timestamp is read as
 * a time, whatever it looks like, and a message without a `sentAt` has no time: an adapter
 * that leaves the `sentAt` out has every new message told that it came late, and no old
 * message carried out because its id reads as a time ahead of the clock.
 *
 * A `sentAt` that is no finite number is no time, and neither is a timestamp that is no decimal
 * number or no finite one. A message whose time is no time cannot show that it is fresh, and
 * counts as late. One whose time lies ahead of the clock is not late.
 *
 * The `sentAt` is read after step 2 and before the claim. A new message that is dropped before
 * that (in step 1 or step 2, or because it is not shaped as a message) is dropped whatever its
 * `sentAt` is. A message whose `sentAt` cannot be read (reading it throws) is not claimed:
 * nothing is stored for it, nothing is said, and the log says so.
 *
 * Nothing else asks for that time. It is neither stored nor handed on, and an edit or a
 * deletion (step 5) is never late. An edit or a deletion of a message the owner wrote leads to
 * nothing but a line in the log when one of its fields cannot be read, and `sentAt` is such a
 * field.
 *
 * ## A deletion that names no user
 *
 * A chat service may report that a message was deleted without saying who wrote it. Its chat
 * profile says so (`ChatProfile.deletionNamesAuthor` is false), and its adapter hands such a
 * deletion on without a user (`InboundMessage.userId` is absent) where it does not remember the
 * author itself. The bridge is told what the chat profile says
 * (`BridgeDeps.deletionNamesAuthor`); one that is told nothing goes by Slack's chat profile,
 * where a deletion names its author, and only `false` says that it does not.
 *
 * Where a deletion names its author, one that names no user is dropped in step 1, as every
 * event is that names nobody.
 *
 * Where it does not, a deletion that names no user goes to step 5 when no bot is named as its
 * author and it comes from the owner's workspace: with the owner in the place of the user it
 * does not name, it would be the deletion of a message the owner wrote. In step 5 it does what
 * the owner's own deletion does, which is one thing: it takes back the message of its id that
 * the bridge still holds waiting, in the session of its thread or as the message of the task
 * that waits for its project there, with the notice of that. What waits under the id of a
 * message of the chat service is a message of the owner: the one other thing that waits, the
 * message the continue button makes, has an id of the bridge's own, which no deletion names.
 * So whoever deleted it, a message of the owner is not carried out once it is deleted, also
 * when the process that took it is gone.
 *
 * Nothing else comes of such a deletion. It is not claimed and nothing is stored for it, it
 * starts no task, stops no turn, is answered with nothing and gets no receipt. A deletion of a
 * message that does not wait (one an agent has taken, one of the bridge, one of somebody else,
 * one the bridge never saw) is dropped without a word. An edit that names no user is dropped
 * under every chat profile, and so is a deletion that names a user who is not the owner.
 *
 * ## A task that waits for its project
 *
 * A `new_task` that names no project, on a machine whose configuration registers more than one,
 * is not started: the owner is asked in which project it is to run. With one project the task
 * runs there, with a directive in the project it names, and a task in a channel always has its
 * project (the router sees to that).
 *
 * What refuses a start whatever the project is refuses this one as well, with the same notice
 * and without a card: an agent this machine does not run. When none of the projects can be
 * opened there is nothing to choose: the thread is told so, with every project and the reason
 * it cannot be used, nothing is kept and the message gets no receipt.
 *
 * Otherwise one `Store.batch` holds two things: the record of the waiting task (`ChoiceRecord`)
 * and the card that asks (`projectChoiceCard`), handed to the outbox as a durable post into the
 * thread the message starts. When that is written the message gets its receipt and, where files
 * were dropped from it, the notice about them: nothing has been handed to an agent at that
 * moment, and the notice does not say that anything was (`notices.attachmentsIgnored`). It is
 * not said again when the task starts. When it cannot be written, nothing is kept, the
 * message gets no receipt, so that the owner sends it again, and the log says so. A record the
 * store does not take ends the batch before the card is handed over. When it is the write at
 * the end of the batch that fails, the outbox has the card by then and sends it all the same
 * (`outbox.ts`): it is a card whose record is gone, and is treated as one (see "Where the line
 * goes"). A process that dies after the receipt leaves the record and the card in the store,
 * and the next start posts the card once (`Outbox.recover`).
 *
 * The record keeps the thread, the message as a session will be handed it (its chat timestamp
 * as the id, and the prompt), the agent and the mode only where the message named them, so
 * that the defaults of the moment of the start apply otherwise, the aliases the card offers in
 * the order of its buttons, and when it was made. A message starts one thread and is claimed
 * once, so a thread holds at most one record. Should the message of a thread that holds a
 * record or a session ever arrive as new once more (its claim was forgotten), it starts nothing
 * and gets no receipt.
 *
 * ### A click on the card
 *
 * The value of every button of the card is the id of the record. A project button has the
 * action id `ACTIONS.chooseProject`, a dot and the place of its project among the aliases the
 * record offers, counted from zero (`project.choose.0`); the cancel button is
 * `ACTIONS.cancelChoice`. A log line names a project button `project.choose`, without the
 * number. After `authorize` and the claim, which are those of every click, the first of these
 * that applies decides:
 *
 * 1. No record has that id (the choice was made, cancelled, or its time ran out): the clicked
 *    message is replaced by the line of a click that finds no open choice (see below). Nothing
 *    else happens.
 * 2. The clicked message is not in the thread of the record, judged as for a session button:
 *    logged and dropped.
 * 3. The thread of the record holds a session: the task has started (see below). The record is
 *    removed, and the clicked message is replaced by the line of a click that finds no open
 *    choice.
 * 4. The time of the record is over: the choice ends as "Time" says, and the line takes the
 *    place of the clicked message.
 * 5. The cancel button: the choice ends, with the line that says that the task was cancelled
 *    and not started.
 * 6. A project button whose number names none of the aliases the record offers: logged and
 *    dropped; the record stays.
 * 7. A project button: the task starts exactly as a new message with a directive for that
 *    project would start at this moment, through the same code: the agent and the mode of the
 *    record, else the defaults of now; `Projects.open` now; `Sessions.begin` with the message
 *    of the record and its `directives`; the notice about automatic mode now.
 *    - It began: the choice ends, with the line that names the project. The message has its
 *      receipt already; whatever the session says from here on is as for any task.
 *    - The project cannot be opened now: the thread is told why, with the notice a task in that
 *      project gets. The record and the card stay, for another project or a cancel.
 *    - The agent cannot be run now (the configuration changed over a restart): the thread is
 *      told with the notice for that, and the choice ends, with the line that says that the
 *      task was not started.
 *    - `Sessions.begin` throws: nothing changes, the owner clicks again, and the log says so.
 *
 * The line of a click that finds no open choice (steps 1 and 3) goes by the thread of the
 * clicked message, judged as in step 2. Where that thread holds a session, the task began
 * there, and the line is the one the click that started it left: it names the project of the
 * session (`projectChoiceEnded('chosen', …)`). The card keeps its buttons until that line has
 * been sent, a second or two, and a second tap in that time leaves the card saying where the
 * task started, not that its choice is over. Where the thread holds no session (the choice
 * was cancelled, taken back or ran out of time, or the click names no thread), and where the
 * record of the session names no project, the line says that this choice is over (`over`).
 *
 * The record of a task that began is removed after `Sessions.begin`, in a write of its own.
 * When that write fails, or the process dies in between, the record is still there while its
 * thread holds a session. Such a record is over without a word: nothing ever starts from it, a
 * click on its card gets the line that names the project of that session, and it is removed
 * when it is next looked at (a click, its timer, the start of the bridge). So a task that was
 * kept starts at most once.
 *
 * ### In the thread of a waiting task
 *
 * The thread holds no session while its task waits, and it counts as a thread of this bot
 * (`RouterContext.ownsThread`), so what is typed there is routed as in the thread of a session:
 *
 * - A reply that would be a follow-up gets one notice: the task has not started yet, and its
 *   project is chosen on the card above. The reply gets no receipt and is not kept.
 * - `!stop`, with or without `all`, cancels the choice as the cancel button does; with `all`
 *   every busy session is stopped as well, as anywhere. Typed anywhere else, `!stop` and
 *   `!stop all` leave the tasks that wait alone.
 * - `!mode` and `!new` show their usage for wrong arguments, as anywhere, and otherwise get the
 *   notice of a reply.
 * - Every other command is answered as anywhere.
 * - A deletion of the message that waits ends the choice, and so does an edit, unless the
 *   message still asks for the same: routed as a new message it is a `new_task` with the same
 *   prompt that still names no project, and it names the agent and the mode the record holds
 *   (none, where the record holds none). The line says that the message was edited or deleted
 *   and that the task was not started. A link preview, which the chat service reports as an
 *   edit a moment after the message, changes nothing.
 *
 * ### Time
 *
 * A choice is open until `approvalTtlMs` has passed since its record was made, by the clock of
 * the bridge. Whoever looks at a record after that ends it: its timer (one for every record,
 * set for what is left; one that finds the time not over, because the clock was set back, waits
 * for the rest), a click, and a reply, a command, an edit or a deletion in its thread, and the
 * start of the bridge. The line says that the task was not started because no project was
 * chosen and that the message is to be sent again, and it mentions the owner, so that the
 * owner is told ("Where the line goes" says in which message the mention stands). What looked
 * at the record gets nothing more for it: a reply, `!stop`, `!mode` and `!new` are answered by
 * that line alone.
 *
 * When the bridge is created it reads the records the previous run left, before it takes its
 * first event. A record whose thread holds a session is removed without a word, one whose time
 * is over ends as above, and every other is waited for again, with a timer for what is left of
 * its time: its buttons work as before. `close` stops the timers and leaves the records in the
 * store for the next start.
 *
 * ### Where the line goes
 *
 * A choice ends in one `Store.batch`: its record is removed, and the line that says how it
 * ended (`projectChoiceEnded`) is handed to the outbox as durable. So the line is in the store
 * with the removal of the record or not at all: a run that goes away before the line was sent
 * leaves it to the next (`Outbox.recover`), and no line is said twice. When the record cannot
 * be removed, nothing was said and nothing has changed: the choice is as open as it was, and
 * the log says so. When it is the write at the end of the batch that fails, the outbox has the
 * line and sends it all the same, so the record is removed once more, in a write of its own.
 *
 * The line takes the place of the card where the place of the card is known: the clicked
 * message for a click, otherwise the place the record holds. The record learns that place when
 * the outbox reports the post of the card, in the same run, and only while the record is still
 * there. Where the place is not known when the choice ends (the card is still on its way, or a
 * restart came between the record and the post), the line is posted into the thread as a
 * message of its own. A card that arrives after its record is gone is replaced, when its post
 * reports, by the line that says that the choice is over, unless the line of its end has taken
 * its place already (a click that was faster than the report). A card whose place nobody
 * learned keeps its buttons, and a click on it is answered then as a click that finds no open
 * choice is ("A click on the card"). These two replacements are not durable: a card that keeps
 * its buttons starts nothing.
 *
 * The line of a choice whose time ran out mentions the owner. Where it takes the place of the
 * card, the mention is added by an edit: the one place where the bridge adds a mention by an
 * edit. Whether such a mention notifies, the chat profile says (`ChatProfile.editNotifies`),
 * and the bridge is told (`BridgeDeps.editNotifies`); one that is told nothing goes by Slack's
 * chat profile, where it is taken to, and what is there and is not `true` says that it does
 * not. Where it does not, the line takes the place of the card without the mention, and the
 * line with the mention is posted into the thread as a message of its own: the two are handed
 * to the outbox as durable in the one write that removes the record, the edit first. Where the
 * owner cannot be mentioned, the line takes the place of the card and nothing more is posted.
 * A line that is posted because the place of the card is not known carries the mention under
 * every chat profile.
 *
 * A card the outbox gives up in the run that made it (the chat service refused it, or its thread
 * is gone) leaves the owner nothing to choose on. The choice ends then, whatever is left of its
 * time: the line, posted into the thread, says that the card could not be posted and that the
 * message is to be sent again with the alias of its project in front, which asks nobody. (A
 * record whose thread holds a session is removed without a word here as well.) A card the
 * outbox was stopped with is in the store, and the next run posts it; what becomes of a card
 * that a later run posts from the store nobody is told, and its choice ends with its time.
 *
 * ## A click
 *
 * After `authorize`, a click is claimed (`action:<channel>:<message ts>:<action id>:<action ts>`)
 * so that one click delivered twice acts once. When the claim cannot be written, `handle` rejects
 * and nothing has happened; the adapter has acknowledged the click by then, so it does not come
 * again, and the owner clicks again. Then:
 * - An approval button: `checkClick` against `Sessions.approval(value)` and the thread of its
 *   session. A click that counts goes to the session as `approval_click`. A click on a card whose
 *   approval is no longer open (`not_pending`) replaces the clicked message with the line that
 *   says how it ended. The line is made with the rule the record keeps where the policy decided,
 *   so that a request the policy refused does not read as refused by the owner. A click for an
 *   approval nobody knows (`unknown`) replaces it with a line that says the request is no longer
 *   valid. Everything else is logged and dropped.
 * - A session button (stop, a mode switch, continue, start afresh): the value names a session.
 *   The click counts only when the clicked message is in that session's thread (same
 *   conversation; the thread timestamp of the click, or for a top-level message its own
 *   timestamp, equals the thread's). It goes to the session as `stop` (reason `owner`),
 *   `set_mode` (without announcement), `resume` or `fresh`. A button whose session is not known
 *   any more answers in the thread of the click that there is no task there. A click that
 *   counts for a session whose project is gone goes to the session as `project_gone`, whichever
 *   button it was on (see "A thread whose project is gone").
 * - A button of the card that asks for a project: see "A click on the card".
 * - A button of a question, under a chat profile that confirms by a second tap: see "A switch
 *   that takes two taps".
 * - Any other action is logged and dropped.
 *
 * ### A switch that takes two taps
 *
 * The switch of a task to automatic mode needs confirmation, and the chat profile says how it
 * is confirmed (`ChatProfile.confirmation`). The bridge reads that from the renderer it is
 * handed, which writes for that chat profile; a bridge that is handed none goes by Slack's.
 *
 * Under `dialog` the chat service asks, and the click of the switch arrives once the owner has
 * confirmed there: `ACTIONS.setAuto` on a session button, `ACTIONS.approveAndAuto` on an
 * approval. No card carries a button of a question then, and a click that names one is a click
 * on a button this version does not know: it is logged, without its id, and dropped.
 *
 * Under `second_tap` the card asks. The control card and the card of an approval carry a
 * button that only asks, and the card that asks carries one that cancels beside the click
 * itself (`QUESTION_ACTIONS`). A tap on one of those two switches nothing and decides nothing,
 * and it is held to the rules of the click it stands in front of:
 * - On the control card (`askAuto`, `cancelAuto`), to those of a session button: the session is
 *   known, the tapped message is in its thread, and a session whose project is gone is handed
 *   `project_gone`. Otherwise the tap goes to the session as `question` for the control card.
 * - On the card of an approval (`askApproveAndAuto`, `cancelApproveAndAuto`), to those of the
 *   choice "approve, then automatic": `checkClick` judges it as that choice. A tap that counts
 *   goes to the session as `question` for that approval. A tap on a card whose approval is not
 *   open, or is not known, is answered as every click on such a card is, with the line that
 *   says how it ended or that the request is no longer valid.
 * The session draws the tapped card again, as the question or without it (`session.ts`), and
 * nothing else happens. The second tap, on the button that confirms, is the click of that
 * button and is taken by the rules above as ever: `set_mode` to `auto`, or `approval_click`
 * with `approve_auto`. So the bridge keeps nothing of a question. Its buttons carry the id of
 * the session or of the approval as every button does: a question that is open when the bridge
 * restarts is answered by the run that follows, and a tap on one whose approval was decided,
 * whose session is gone or whose mode is automatic already is answered as a late click is.
 *
 * ## Commands
 *
 * In the thread of a session a command concerns that session. In the thread of a task that
 * waits for its project it concerns that task: see "In the thread of a waiting task". In the
 * thread of a session whose project is gone, the session is handed `project_gone` in place of
 * what the table hands it, and in place of the answer to `!mode` alone: see "A thread whose
 * project is gone".
 *
 * | command             | in a session's thread                  | elsewhere                               |
 * | ------------------- | -------------------------------------- | --------------------------------------- |
 * | `!help`             | the help text                          | the same                                |
 * | `!status`           | this machine's sessions that are not dormant or failed, and how many tasks wait for their project | the same |
 * | `!projects`         | the projects of this machine           | the same                                |
 * | `!version`          | the version of the bridge              | the same                                |
 * | `!stop`             | `stop` (reason `owner`)                | with exactly one busy session on this machine, stop it; with several, say how many and how to stop one or all; with none, say so |
 * | `!stop all`         | stop every busy session of this machine, say how many | the same                 |
 * | `!mode ask`, `auto` | `set_mode` with announcement           | say that it needs a thread              |
 * | `!mode`             | say which mode the session is in       | say that it needs a thread              |
 * | `!new`              | `fresh`                                | say that it needs a thread              |
 * | other commands      | say that the command is not available yet                                       |
 * | an unknown `!word`  | say so and list the commands                                                    |
 *
 * Busy means `queued`, `starting`, `running` or `waiting_approval`. `!mode` switches only with
 * exactly one argument that is `ask` or `auto`; anything else changes nothing and shows the
 * usage. `!projects` lists a project that cannot be used with the reason in place of its
 * directory: the reason `Projects.open` gives, which is the one a task started in that project
 * is told. A command is answered in the thread it was typed in, or in the thread its message
 * starts.
 *
 * `!status` counts the tasks that wait for their project at that moment: the records whose
 * thread holds no session and whose time is not over. A task that waits is no session, so it
 * is not among the sessions the status lists: the status says how many there are, in one line,
 * and holds no word about them when there is none. Counting ends no choice: a record whose
 * time is over is ended by whoever looks at it (see "Time"), and `!status` looks at the task
 * of the thread it was typed in, like every command, and at no other.
 *
 * ### On a machine of several chat services
 *
 * The sessions of a bridge are those of its chat service (`BridgeDeps.sessions`), and so are
 * the tasks that wait for their project (`BridgeDeps.store`). Three commands are about the
 * whole machine all the same, and their words say "this machine": `!status`, `!stop` outside
 * the thread of a session or of a waiting task, and `!stop all`. For these three a bridge is
 * handed what the other chat services of its machine hold (`BridgeDeps.elsewhere`, `Elsewhere`
 * of `front.ts`); a bridge that is handed none answers them for its own chat service, which is
 * the whole of a machine of one.
 *
 * - `!status` lists the sessions of its own chat service that are neither dormant nor failed,
 *   in the order of the runner, and behind them those of the other chat services, each with
 *   the name its chat service is shown by. What a list leaves out for its length it leaves out
 *   from the end, so what the owner can act on in a thread here stands first. The tasks that
 *   wait for their project are counted on every chat service together.
 * - `!stop` outside a thread counts the busy sessions of every chat service: with exactly one
 *   it stops that one, on whichever chat service it runs; with several it says how many; with
 *   none it says so.
 * - `!stop all` stops every busy session of every chat service and says how many.
 *
 * A session of another chat service is handed the stop of the owner through what the bridge
 * was handed, and says that it was stopped in its own thread, on its own chat service; the
 * command is answered where it was typed. Nothing else of the bridge asks about another chat
 * service: every other command, every reply, edit, deletion and click finds the records of its
 * own chat service and no other, and a task that waits for its project on another chat service
 * is left alone by every stop, as one in another thread is. The three commands are carried out
 * for whom every command is: the owner of the chat service they are typed on, whose message
 * was claimed and did not come late.
 *
 * ## A thread whose project is gone
 *
 * The record of a session names the project it was started in, by its alias. The configuration
 * is read when the daemon starts, and a project that was removed from it, or given another
 * alias, is not among the projects of this machine afterwards (`Projects.aliases`). No agent
 * can be opened for a session of such a project: the launch refuses a project the configuration
 * does not hold. So nothing of that session can go on in its thread, by a reply, by the
 * continue button, by `!new` or by the button that starts afresh, and the bridge says so where
 * the owner asks, in place of handing over what would end in that refusal or in a promise that
 * leads to it.
 *
 * The project of a session is gone when the session is at rest (its phase is `dormant` or
 * `failed`) and its record names a project that is not among `Projects.aliases`. A session
 * that names no project runs in the default one, which the configuration always holds. In the
 * thread of a session whose project is gone, each of these is handed to the session as
 * `project_gone`, in place of what it would hand over otherwise, and nothing else happens:
 *
 * - A reply that would be a follow-up. It gets no receipt and no word about its files: nothing
 *   of it is taken.
 * - `!stop` without `all`, `!mode` with or without a mode, and `!new`: the commands that
 *   concern the session of their thread.
 * - A click on a session button (stop, a mode switch, continue, start afresh) that counts for
 *   that session.
 *
 * The session answers each of them with one notice (`project_gone` in `session.ts`, worded by
 * `notices.projectGone`). The notice names the project, says that it is no longer in the
 * configuration and that a new message outside the thread starts a new task. It has no button
 * and promises nothing about the thread. Messages of the owner that waited in the session, each
 * with its receipt, are not carried out: the session drops them with that notice, which says
 * how many, and a notice that names any is kept across a restart until it is posted. So they
 * are told once, and no message waits on in a thread in which nothing can start.
 * `project_gone` asks for no slot, so no agent is opened for the session either.
 *
 * Everything else in that thread is as in the thread of any session: wrong arguments show the
 * usage, `!stop all` stops every busy session, every other command is answered as anywhere, an
 * edit or a deletion of a message that waits in the session takes it back, and a click on an
 * approval card is answered with the line of its approval. A session that is not at rest is
 * handed everything as ever, whatever the projects say: a stop always reaches a task that runs.
 * The record keeps its conversation. When a later start finds the project in the configuration
 * again, the thread goes on with it, without the messages that were dropped.
 *
 * What stands in the thread from before is not taken back. A card of the run before may offer
 * to continue or say that a reply goes on, and so may the notice of a restart, which the runner
 * posts without knowing the projects (`Sessions.recover`): the click and the reply are answered
 * as above.
 *
 * ## Texts
 *
 * This module builds no card and no Markdown itself: every notice comes from a builder of the
 * renderer it is handed (`BridgeDeps.renderer`, the builders of `renderer.ts` for the chat
 * profile this machine posts under), and text typed by the owner or read from the configuration
 * goes into a notice only as an argument of such a builder. A bridge that is handed no renderer
 * answers with the renderer of Slack's chat profile.
 *
 * ## The receipt
 *
 * The reaction `eyes` is the owner's proof that this machine has taken the message: it was
 * handed to its session, or it is kept until the owner has chosen its project. It does not say
 * that the message is being carried out: on a day whose token cap is used up the session
 * answers with the cap notice, and the message carries the receipt all the same. A message
 * without it after ten seconds was not received.
 *
 * ## Also kept
 *
 * The conversation of the first direct message from the owner is stored under `OWNER_DM_KEY`, for
 * messages that belong to no thread. A bridge that is handed a key of its own
 * (`BridgeDeps.ownerDmKey`) stores it under that key in its place, and neither reads nor writes
 * `OWNER_DM_KEY`: the bridges of a machine of several chat services each keep the conversation
 * of their own owner in one store.
 */

import type { Clock, IdGen, Logger, PostTarget, Store } from '../ports.ts';
import { APPROVAL_CHOICES, APPROVAL_QUESTION, checkClick } from './approvals.ts';
import type { DenyReason, OwnerIdentity } from './authz.ts';
import { authorize } from './authz.ts';
import type { Command, Task, UnknownCommand } from './directives.ts';
import { AVAILABLE_COMMANDS } from './directives.ts';
import type { Elsewhere } from './front.ts';
import type { Delivery, Outbox } from './outbox.ts';
import { profileOr } from './profile.ts';
import type { ChoiceOutcome, ProjectsView, Renderer, StatusView } from './renderer.ts';
import { ACTIONS, cardMessage, QUESTION_ACTIONS, rendererOr } from './renderer.ts';
import type { Intent, RouterContext } from './router.ts';
import { route } from './router.ts';
import type { OwnerInput, Sessions } from './sessions.ts';
import type {
  AgentKind,
  Card,
  ChoiceRecord,
  Inbound,
  InboundAction,
  InboundMessage,
  MessageRef,
  Mode,
  Outgoing,
  OwnerMessage,
  SessionPhase,
  SessionRecord,
  ThreadRef,
} from './types.ts';

/** The reaction that tells the owner this machine has the message. */
export const RECEIPT_EMOJI = 'eyes';

/** A message older than this when it arrives is not carried out. */
export const LATE_MS = 30_000;

/** Longest title stored with a session, in characters. */
export const TITLE_KEPT = 120;

/** The store key of the owner's direct-message conversation. */
export const OWNER_DM_KEY = 'owner.dm';

/** The projects of this machine, as far as the bridge needs them to start a session. */
export type Projects = {
  /**
   * Every configured alias, in the order of the configuration. A session names its project by
   * one of them; a session whose project is not among them cannot be opened any more (see "A
   * thread whose project is gone").
   */
  readonly aliases: readonly string[];
  /**
   * The default project of the configuration. A direct message without a directive runs in it
   * where it is the only project; on a machine with several it starts nothing by itself and is
   * the first project the owner is offered.
   */
  readonly defaultAlias: string;
  /**
   * The working directory of a project: the place the configuration names, an existing directory
   * with no symbolic link in its path, that is neither the home directory nor inside a
   * protected path.
   * @throws with a message fit for the owner when the directory, or an extra writable directory
   *   of the project, cannot be used.
   */
  open(alias: string): { cwd: string };
};

export type BridgeDeps = {
  /** Who may drive this bridge. The app id is known once the chat adapter is connected. */
  owner: OwnerIdentity;
  /** The user id of this machine's bot. */
  selfUserId: string;
  machine: string;
  home?: string;
  version?: string;
  sessions: Sessions;
  outbox: Outbox;
  store: Store;
  clock: Clock;
  ids: IdGen;
  logger: Logger;
  projects: Projects;
  /** The agents this machine can run; a directive for another one is refused. */
  agents: readonly AgentKind[];
  defaultAgent: AgentKind;
  /** False on a machine whose sandbox does not work; a task that asks for `auto` starts in `ask`. */
  autoAvailable: boolean;
  /**
   * How long a task waits for the owner to choose its project, in milliseconds: the lifetime of
   * an approval (the limit `approvalTtlSec`). What is no number of at least zero is no time at
   * all, and such a choice is over when it is next looked at.
   */
  approvalTtlMs: number;
  /** Shown by `!status`. */
  maxRunningTurns?: number;
  /**
   * The builders of the chat profile this machine posts under: everything the bridge says comes
   * from them. Absent means the renderer of Slack's chat profile.
   */
  renderer?: Renderer;
  /**
   * Whether the id of a message is the time it was sent, as the chat profile this machine posts
   * under says (`ChatProfile.messageIdIsTime`): see "The time a message was sent". Absent means
   * what Slack's chat profile says. What is there and is not `true` says that it is no time.
   */
  messageIdIsTime?: boolean;
  /**
   * Whether a deletion names the author of the message, as the chat profile this machine posts
   * under says (`ChatProfile.deletionNamesAuthor`): see "A deletion that names no user". Absent
   * means what Slack's chat profile says. Only `false` says that it names none: what is there
   * and is anything else leaves a deletion that names no user dropped.
   */
  deletionNamesAuthor?: boolean;
  /**
   * Whether a mention that an edit adds to a message notifies, as the chat profile this machine
   * posts under says (`ChatProfile.editNotifies`): see "Where the line goes". Absent means what
   * Slack's chat profile says. What is there and is not `true` says that it does not.
   */
  editNotifies?: boolean;
  /**
   * The store key under which this bridge keeps the conversation of the owner's direct
   * messages: see "Also kept". Absent means `OWNER_DM_KEY`.
   */
  ownerDmKey?: string;
  /**
   * What the other chat services of this machine hold, for the commands that are about the
   * whole machine: see "On a machine of several chat services". Absent means that the machine
   * has no other chat service: `sessions` and `store` hold all of it.
   */
  elsewhere?: Elsewhere;
};

export interface Bridge {
  /**
   * Take one event from the chat adapter. Resolves once the event is claimed and handed on; what
   * it leads to happens afterwards. Rejects only when nothing has happened and the event should
   * come again: its claim could not be written, or the bridge is closed. The adapter then leaves
   * a message unacknowledged, and it is delivered again; a click it has acknowledged already,
   * and the owner has to click again.
   */
  handle(inbound: Inbound): Promise<void>;
  /**
   * Stop taking events: afterwards `handle` rejects without storing or posting anything, so a
   * message that arrives during a shutdown gets no receipt and counts as not received. The
   * timers of the tasks that wait for their project are stopped; their records stay in the store
   * for the next start. What the outbox still reports of a card that was on its way is taken as
   * before: the record learns the place of its card, and a card that was given up ends its choice.
   */
  close(): void;
}

// ----------------------------------------------------------------------------- what the bridge knows by name

/**
 * Thrown inside `handle` when the claim of an event could not be written: the one failure that
 * makes it reject.
 */
class NotClaimed extends Error {}

/**
 * `error` when it says that the claim of an event could not be written, otherwise undefined. A
 * field of a malformed event can throw anything, also a value that fails when it is looked at:
 * that is no failed claim.
 */
function notClaimed(error: unknown): NotClaimed | undefined {
  try {
    return error instanceof NotClaimed ? error : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What a new task runs with: what its message chose, with the defaults of this machine applied.
 * `missing` names what a task cannot start without.
 */
type Choices =
  | {
      missing?: undefined;
      agent: AgentKind;
      project: string;
      /** The working directory of the project. */
      cwd: string;
      mode: Mode;
      /** The message asked for `auto` on a machine where that is not available, so the mode is `ask`. */
      autoRefused: boolean;
    }
  /** An agent this machine does not run. */
  | { missing: 'agent'; agent: AgentKind }
  /** A project that cannot be opened; `problem` says why, in words fit for the owner. */
  | { missing: 'project'; project: string; problem: string };

/**
 * What became of an attempt to begin a session. `started` is false where nothing began: the
 * agent or the project cannot be used, of which the thread was told, or the runner refused.
 */
type Begun =
  | { started: true; session: string; agent: AgentKind; project: string; mode: Mode; autoRefused: boolean }
  | { started: false; reason: 'agent_unavailable' | 'project_unavailable' | 'not_begun' };

/**
 * What a look at the record of a waiting task found. `started`: its thread holds a session, so
 * the task began and the record was left behind. `expired`: its time was over. Either way the
 * record is over and the look has dealt with it.
 */
type Standing = 'open' | 'started' | 'expired';

/**
 * The task that waits for its project in a thread, as a message in that thread finds it:
 * `record` while the choice is open, `over` when its time had run out and the look ended it.
 */
type Waiting = { record?: ChoiceRecord; over: boolean };

/** A thread in which no task waits for its project. */
const NOTHING_WAITS: Waiting = { over: false };

/** Busy: the phases in which a session has work under way, which is what `!stop` stops. */
const BUSY: ReadonlySet<SessionPhase> = new Set<SessionPhase>([
  'queued',
  'starting',
  'running',
  'waiting_approval',
]);

/** What a click on each session button hands to the session its value names. */
const SESSION_BUTTONS: ReadonlyMap<string, OwnerInput> = new Map<string, OwnerInput>([
  [ACTIONS.stop, { type: 'stop', reason: 'owner' }],
  [ACTIONS.setAuto, { type: 'set_mode', mode: 'auto', announce: false }],
  [ACTIONS.setAsk, { type: 'set_mode', mode: 'ask', announce: false }],
  [ACTIONS.resume, { type: 'resume' }],
  [ACTIONS.startFresh, { type: 'fresh' }],
]);

/**
 * The two buttons of the question a control card asks by a second tap, and whether each asks:
 * the one that asks, and the one that cancels. A tap on either goes to the session its value
 * names as `question`, by the rules of a session button.
 */
const CONTROL_QUESTION: ReadonlyMap<string, boolean> = new Map<string, boolean>([
  [QUESTION_ACTIONS.askAuto, true],
  [QUESTION_ACTIONS.cancelAuto, false],
]);

/**
 * The action id of every button of a question. They are buttons of the bridge only under a
 * chat profile that confirms by a second tap, and a log line repeats them only there.
 */
const QUESTION_BUTTONS: ReadonlySet<string> = new Set<string>(Object.values(QUESTION_ACTIONS));

/** What the action id of a project button starts with: the place of its project follows. */
const PROJECT_BUTTON = `${ACTIONS.chooseProject}.`;

/** A place among the offered projects as a button names it: a whole number, written without a sign or a leading zero. */
const PLACE = /^(?:0|[1-9]\d{0,3})$/;

/**
 * The action id of every button the bridge posts under a fixed id, whatever its chat profile:
 * the ones a log line repeats, beside those of a question where the cards carry one
 * (`QUESTION_BUTTONS`). A project button is named by what its id starts with (`actionName`).
 */
const KNOWN_ACTIONS: ReadonlySet<string> = new Set<string>(
  Object.values(ACTIONS).filter((actionId) => actionId !== ACTIONS.chooseProject),
);

/** What the id of a session starts with. */
const SESSION_ID_PREFIX = 's';

/** What the id of the record of a task that waits for its project starts with. */
const CHOICE_ID_PREFIX = 'choice';

/** How the commands that take a fixed form are typed, as the notices about them show it. */
const MODE_USAGE = '!mode ask|auto';
const NEW_USAGE = '!new';

/** A chat timestamp: seconds since the epoch, written as a decimal number. */
const CHAT_TIME = /^\d+(?:\.\d+)?$/;

/** Where a reader may see a line end. */
const LINE_END = /[\n\r\v\f\u0085\u2028\u2029]/;

/** White space and control characters: what a title on one line holds as a single space. */
const GAPS = /[\s\p{Cc}]+/gu;

/** What an id looks like: a short word of letters, digits and the marks ids are written with. */
const ID_SHAPED = /^[\w.:-]{1,80}$/;

/**
 * Create the entry point of one bridge.
 *
 * Guarantees:
 * - `handle` never throws, and rejects only as its comment says.
 * - Nothing is stored, posted or handed to a session for an event that `authorize` refuses,
 *   except what step 5 does for an edit or a deletion of a message the owner wrote: the
 *   `retract`, and the end of a task that waits for its project. Under a chat profile whose
 *   deletions name no author, step 5 does the same for a deletion that names no user, and
 *   nothing else comes of one.
 * - A message leads to at most one action, however often the chat service delivers it, and so
 *   does a click.
 * - A `!command` is never handed to an agent, and neither is the value of a button.
 * - A click reaches a session only for an open approval of that session, or from a message in
 *   that session's thread. A click starts a task only from a message in the thread of a task
 *   that waits there, in a project the card of that task offers.
 * - A task that was kept until its project is chosen starts at most once.
 * - A session at rest whose project is not among the projects of this machine is handed no
 *   reply and no `stop`, `set_mode`, `resume` or `fresh` from its thread: it is handed
 *   `project_gone` in their place, which tells the thread that the project is gone and opens no
 *   agent for what could not go on.
 * - What the other chat services of the machine hold (`BridgeDeps.elsewhere`) is asked for, and
 *   a session of theirs is stopped, only by `!status`, by `!stop` outside the thread of a task
 *   and by `!stop all`, each carried out as every command is: for a message of the owner that
 *   was claimed and did not come late. No other event asks about another chat service.
 * - A log line names things (ids, kinds, reasons) and never quotes a message or a button value.
 */
export function createBridge(deps: BridgeDeps): Bridge {
  const renderer = rendererOr(deps.renderer);
  const {
    approvalResolved,
    helpText,
    notices,
    noUsableProjectText,
    projectChoiceCard,
    projectChoiceEnded,
    projectsText,
    statusText,
    versionText,
    withMention,
  } = renderer;

  // Whether the cards of this machine ask before the switch to automatic mode by a second tap:
  // what the chat profile of the renderer says. Only `second_tap` says that they do, and only
  // then is a button of a question a button of this bridge.
  const confirmation: unknown = renderer.profile.confirmation;
  const twoTaps = confirmation === 'second_tap';

  // Whether a message that does not say when it was sent is read by its timestamp: what the
  // bridge is told of the id of a message, or what Slack's chat profile says where it is told
  // nothing. Only `true` says that the id is a time.
  const told: unknown = deps.messageIdIsTime;
  const idIsTime = (told === undefined ? profileOr(undefined).messageIdIsTime : told) === true;

  // Whether a deletion names the author of its message, and whether a mention that an edit adds
  // notifies: what the bridge is told of each, or what Slack's chat profile says where it is
  // told nothing. Only `false` says that a deletion names no author, and only `true` that such
  // a mention notifies.
  const toldOfDeletions: unknown = deps.deletionNamesAuthor;
  const deletionNamesAuthor =
    (toldOfDeletions === undefined ? profileOr(undefined).deletionNamesAuthor : toldOfDeletions) !== false;
  const toldOfEdits: unknown = deps.editNotifies;
  const editNotifies = (toldOfEdits === undefined ? profileOr(undefined).editNotifies : toldOfEdits) === true;

  let closed = false;

  /** What cancels the timer of every task that waits for its project, by the id of its record. */
  const timers = new Map<string, () => void>();

  /**
   * The cards whose post has not reported yet, by the id of their record, each with whether the
   * line of its end has taken the place of the card meanwhile.
   */
  const arriving = new Map<string, boolean>();

  // --------------------------------------------------------------------------- saying and logging

  /** Write a log line. A log that fails must not keep an event that was claimed from being carried out. */
  function log(level: 'info' | 'warn' | 'error', message: string, fields: Record<string, unknown>): void {
    try {
      deps.logger[level](message, fields);
    } catch {
      // Nothing to tell anybody: the log is the place where it would be told.
    }
  }

  /**
   * Let a request to the outbox go without waiting for it. The outbox promises that nothing it
   * returns rejects; a promise that does all the same must not end the process.
   */
  function unawaited(queued: Promise<unknown>): void {
    Promise.resolve(queued).catch((error: unknown) => {
      log('error', 'bridge: the outbox rejected a request', { error: nameOf(error) });
    });
  }

  /** Queue a message for a thread. Not durable: it answers something the owner just did. */
  function say(thread: ThreadRef, message: Outgoing): void {
    const to: PostTarget = { channel: thread.channel, threadTs: thread.threadTs };
    unawaited(deps.outbox.post(to, message));
  }

  /** Queue the card that takes the place of the message a click was on. */
  function replaceClicked(action: InboundAction, card: Card): void {
    // The place of the replacement among the items of a thread: the thread the click names, or
    // the top level of the conversation for a message that stands there.
    const thread: PostTarget | undefined = isText(action.threadTs)
      ? { channel: action.on.channel, threadTs: action.threadTs }
      : undefined;
    unawaited(deps.outbox.update(refOf(action.on), cardMessage(card), thread));
  }

  /** Hand an input to a session. False, and a log line, when the runner did not take it. */
  function hand(sessionId: string, input: OwnerInput): boolean {
    const taken = deps.sessions.deliver(sessionId, input) === true;
    if (!taken)
      log('warn', 'bridge: a session did not take an input', { session: sessionId, input: input.type });
    return taken;
  }

  /**
   * Record that an event was seen. False when it was seen before.
   * @throws `NotClaimed` when the store cannot write it: the event then has to come again.
   */
  function claim(key: string): boolean {
    try {
      return deps.store.claim(key, deps.clock.now());
    } catch (error) {
      log('error', 'bridge: the claim of an event could not be written', { error: nameOf(error) });
      throw new NotClaimed('the claim of an event could not be written', { cause: error });
    }
  }

  // --------------------------------------------------------------------------- the way in

  function take(inbound: Inbound): void {
    const verdict = authorize(inbound, deps.owner);
    if (verdict.ok) {
      // `authorize` allows no other kind than these two.
      if (inbound.kind === 'message') takeMessage(inbound);
      else if (inbound.kind === 'action') takeClick(inbound);
      return;
    }
    if (verdict.reason === 'subtype' && isChange(inbound) && (wroteIt(inbound) || namesNoUser(inbound))) {
      takeChange(inbound);
      return;
    }
    refuse(inbound, verdict.reason);
  }

  /**
   * Whether the owner wrote the message an edit or a deletion is about: as a new message, the same
   * event would be authorized (no bot, the owner's user and workspace).
   */
  function wroteIt(change: InboundMessage): boolean {
    return authorize({ ...change, subtype: undefined }, deps.owner).ok;
  }

  /**
   * Whether an event is a deletion that names no user and counts for the one thing such a
   * deletion can do: the chat profile says that a deletion names no author, the event names
   * none, and with the owner in that place it would be the deletion of a message the owner
   * wrote (no bot, the owner's workspace). See "A deletion that names no user".
   */
  function namesNoUser(change: InboundMessage): boolean {
    if (deletionNamesAuthor || change.subtype !== 'message_deleted' || change.userId !== undefined) {
      return false;
    }
    return wroteIt({ ...change, userId: deps.owner.ownerUserId });
  }

  function refuse(inbound: Inbound, reason: DenyReason): void {
    const kind = kindOf(inbound);
    // The bridge's own posts and edits come back as events, one for every redraw of an activity
    // message. They are dropped without a line.
    if (kind === 'message' && (reason === 'bot' || reason === 'subtype')) return;
    log(kind === 'message' ? 'info' : 'warn', 'bridge: an event was refused', {
      kind: kind ?? 'unknown',
      reason,
      ...placeOf(inbound),
    });
  }

  function routing(): RouterContext {
    return {
      selfUserId: deps.selfUserId,
      // A thread is this bot's while it holds a session, and while a task waits there for its project.
      ownsThread: (thread) =>
        deps.sessions.find(thread) !== undefined || deps.store.findChoiceByThread(thread) !== undefined,
      // No channel is bound to a project in this version: `!bind` is not available yet.
      boundProject: () => undefined,
      aliases: deps.projects.aliases,
    };
  }

  // --------------------------------------------------------------------------- a message

  function takeMessage(message: InboundMessage): void {
    if (!isMessage(message)) {
      log('warn', 'bridge: a message that is not shaped as one was dropped', {});
      return;
    }
    const place = placeOf(message);
    const intent = route(message, routing());
    if (intent.kind === 'ignore') {
      log('info', 'bridge: a message is not for this bot', { ...place, reason: intent.reason });
      return;
    }
    // Read after routing and before the claim: a message this bot does not act on is not asked
    // for it, and a message whose `sentAt` cannot be read stores nothing.
    const sentAt: unknown = message.sentAt;
    if (!claim(`message:${message.ref.channel}:${message.ref.ts}`)) {
      log('info', 'bridge: a message was delivered again', place);
      return;
    }
    rememberOwnerConversation(message);
    const now = deps.clock.now();
    const age = ageOf(message.ref.ts, sentAt, now, idIsTime);
    // A time that is no time cannot show that the message is fresh, so the message counts as late.
    if (age === undefined || age > LATE_MS) {
      say(intent.thread, cardMessage(notices.arrivedLate()));
      log('warn', 'bridge: a message came late and was not carried out', { ...place, intent: intent.kind });
      return;
    }
    switch (intent.kind) {
      case 'new_task':
        startTask(message, intent, now);
        return;
      case 'follow_up':
        followUp(message, intent);
        return;
      case 'command':
        runCommand(intent.thread, intent.command);
        log('info', 'bridge: a command was answered', { ...place, command: commandName(intent.command) });
        return;
      case 'notice':
        say(intent.thread, cardMessage(noticeOf(intent)));
        log('info', 'bridge: a message was answered with a notice', { ...place, notice: intent.notice });
        return;
    }
  }

  /**
   * Keep the conversation of the owner's direct messages, for messages that belong to no thread.
   * There is one such conversation between an owner and a bot, so the value is written with the
   * first direct message and again only if it ever names another conversation.
   */
  function rememberOwnerConversation(message: InboundMessage): void {
    if (message.surface !== 'dm') return;
    try {
      const key = deps.ownerDmKey ?? OWNER_DM_KEY;
      if (deps.store.getValue(key) !== message.ref.channel) {
        deps.store.setValue(key, message.ref.channel);
      }
    } catch (error) {
      // The message is claimed: it is carried out whether or not this could be written.
      log('warn', 'bridge: the conversation of the owner could not be stored', { error: nameOf(error) });
    }
  }

  function startTask(
    message: InboundMessage,
    intent: Extract<Intent, { kind: 'new_task' }>,
    now: number,
  ): void {
    const { task, thread } = intent;
    const place = placeOf(message);
    if (asksForProject(task)) {
      askForProject(message, intent, now);
      return;
    }
    const begun = begin(thread, { id: message.ref.ts, text: task.prompt }, task, now, place);
    if (!begun.started) return;
    deps.outbox.react(refOf(message.ref), RECEIPT_EMOJI);
    if (begun.autoRefused) say(thread, cardMessage(notices.autoUnavailable()));
    if (intent.attachmentsIgnored) say(thread, cardMessage(notices.attachmentsIgnored()));
    const { session, agent, project, mode } = begun;
    log('info', 'bridge: a task was started', { ...place, session, agent, project, mode });
  }

  /**
   * Begin the session of a task in `thread` with its first message, as step 4 says. One function
   * for a message that starts its task at once and for the click that chooses the project of a
   * task that waited. A task that cannot start is told why in its thread, and the log says so.
   * @param fields What a log line names the event by.
   */
  function begin(
    thread: ThreadRef,
    message: { id: string; text: string },
    task: Task,
    now: number,
    fields: Record<string, unknown>,
  ): Begun {
    const chosen = choicesOf(task);
    if (chosen.missing === 'agent') {
      const { agent } = chosen;
      say(thread, cardMessage(notices.agentUnavailable(agent, deps.agents)));
      log('warn', 'bridge: a task was not started', { ...fields, reason: 'agent_unavailable', agent });
      return { started: false, reason: 'agent_unavailable' };
    }
    if (chosen.missing === 'project') {
      const { project } = chosen;
      say(thread, cardMessage(notices.projectUnavailable(project, chosen.problem)));
      log('warn', 'bridge: a task was not started', { ...fields, reason: 'project_unavailable', project });
      return { started: false, reason: 'project_unavailable' };
    }
    const { agent, project, cwd, mode, autoRefused } = chosen;
    const record: SessionRecord = {
      id: deps.ids.next(SESSION_ID_PREFIX),
      thread: { channel: thread.channel, threadTs: thread.threadTs },
      agent,
      project,
      cwd,
      mode,
      phase: 'dormant',
      title: titleOf(task.prompt),
      waiting: [],
      createdAt: now,
      activeAt: now,
      processGroups: [],
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    };
    try {
      deps.sessions.begin(record, { id: message.id, text: message.text, directives: directivesOf(chosen) });
    } catch (error) {
      // Nothing was started. A message gets no receipt for it, and the owner sends it again; a
      // task that waited goes on waiting, and the owner clicks again.
      log('warn', 'bridge: a task was not started', { ...fields, reason: 'not_begun', error: nameOf(error) });
      return { started: false, reason: 'not_begun' };
    }
    return { started: true, session: record.id, agent, project, mode, autoRefused };
  }

  /**
   * Whether a task has to wait for the owner to choose its project: it names none, and this
   * machine has more than one. A task in a channel always names one (the router sees to that).
   */
  function asksForProject(task: Task): boolean {
    return task.project === undefined && deps.projects.aliases.length > 1;
  }

  /**
   * What a task chooses besides its prompt, as step 4 says. One function for a new message, for
   * the edit of a waiting one, which is judged as the new message it would be, and for the task
   * whose project the owner has just chosen. A task that names no project is asked for here only
   * where it does not wait for one (`asksForProject`): it runs in the default project.
   */
  function choicesOf(task: Task): Choices {
    const agent = task.agent ?? deps.defaultAgent;
    if (!deps.agents.includes(agent)) return { missing: 'agent', agent };
    const project = task.project ?? deps.projects.defaultAlias;
    const opened = openProject(project);
    if (opened.cwd === undefined) return { missing: 'project', project, problem: opened.problem };
    // Only `true` says that automatic mode can be used on this machine.
    const autoRefused = task.mode === 'auto' && deps.autoAvailable !== true;
    const mode: Mode = task.mode === 'auto' && !autoRefused ? 'auto' : 'ask';
    return { agent, project, cwd: opened.cwd, mode, autoRefused };
  }

  /** The working directory of a project, or why it cannot be used, in words fit for the owner. */
  function openProject(
    alias: string,
  ): { cwd: string; problem?: undefined } | { cwd?: undefined; problem: string } {
    try {
      const { cwd } = deps.projects.open(alias);
      return isText(cwd) ? { cwd } : { problem: '' };
    } catch (error) {
      return { problem: error instanceof Error ? error.message : '' };
    }
  }

  function followUp(message: InboundMessage, intent: Extract<Intent, { kind: 'follow_up' }>): void {
    const place = placeOf(message);
    const session = deps.sessions.find(intent.thread);
    if (session === undefined) {
      const waiting = waitingIn(intent.thread);
      if (waiting.record !== undefined) {
        // Nothing has started that the reply could go on with, and it is not kept for later.
        say(intent.thread, cardMessage(notices.projectNotChosen()));
        log('info', 'bridge: a reply came for a task that waits for its project', {
          ...place,
          choice: idOf(waiting.record.id),
        });
      } else if (!waiting.over) {
        // The router asked the same question a moment ago and was told that the thread has a session.
        log('warn', 'bridge: the session of a thread is gone', place);
      }
      return;
    }
    if (toldProjectGone(session)) {
      // Nothing could go on with the reply: it is not handed over, and gets no receipt.
      log('info', 'bridge: a reply came for a session whose project is gone', {
        ...place,
        session: session.id,
      });
      return;
    }
    if (!hand(session.id, { type: 'message', message: { id: message.ref.ts, text: intent.text } })) return;
    deps.outbox.react(refOf(message.ref), RECEIPT_EMOJI);
    if (intent.attachmentsIgnored) say(intent.thread, cardMessage(notices.attachmentsIgnored()));
    log('info', 'bridge: a message was handed to its session', { ...place, session: session.id });
  }

  /**
   * Whether the project of a session is gone: the session is at rest and names a project that
   * is not among the projects of this machine. See "A thread whose project is gone".
   */
  function projectIsGone(session: SessionRecord): boolean {
    if (session.phase !== 'dormant' && session.phase !== 'failed') return false;
    const { project } = session;
    return isText(project) && !deps.projects.aliases.includes(project);
  }

  /**
   * Hand a session whose project is gone the word about that, in place of what the owner did:
   * the session drops what waits in it and tells its thread that nothing of it goes on there.
   * @returns False, with nothing handed over, for every other session: what the owner did is
   *   the session's to answer.
   */
  function toldProjectGone(session: SessionRecord): boolean {
    if (!projectIsGone(session)) return false;
    hand(session.id, { type: 'project_gone' });
    return true;
  }

  function noticeOf(intent: Extract<Intent, { kind: 'notice' }>): Card {
    switch (intent.notice) {
      case 'foreign_thread':
        return notices.foreignThread(deps.machine);
      case 'no_session':
        return notices.noSession();
      case 'needs_binding':
        return notices.needsBinding(deps.projects.aliases);
      case 'attachments_unsupported':
        return notices.attachmentsUnsupported();
      case 'unknown_project':
        return notices.unknownProject(intent.detail ?? '', deps.projects.aliases);
    }
  }

  // --------------------------------------------------------------------------- commands

  /**
   * Carry out a command. It concerns the session that lives in `thread`, if one does, or the task
   * that waits there for its project; `thread` is also where it is answered.
   */
  function runCommand(thread: ThreadRef, command: Command | UnknownCommand): void {
    const session = deps.sessions.find(thread);
    // Any command in the thread of a task that waits for its project looks at that task.
    const waiting = session === undefined ? waitingIn(thread) : NOTHING_WAITS;
    if ('unknown' in command) {
      say(thread, cardMessage(notices.unknownCommand(command.unknown, AVAILABLE_COMMANDS)));
      return;
    }
    if (!AVAILABLE_COMMANDS.includes(command.name)) {
      say(thread, cardMessage(notices.commandUnavailable(command.name)));
      return;
    }
    switch (command.name) {
      case 'help':
        say(
          thread,
          markdown(helpText({ machine: deps.machine, agents: deps.agents, commands: AVAILABLE_COMMANDS })),
        );
        return;
      case 'status':
        say(thread, markdown(statusText(statusView())));
        return;
      case 'projects':
        say(thread, markdown(projectsText(projectsView())));
        return;
      case 'version':
        say(thread, markdown(versionText({ machine: deps.machine, version: deps.version })));
        return;
      case 'stop':
        stop(thread, command.args, session, waiting);
        return;
      case 'mode':
        switchMode(thread, command.args, session, waiting);
        return;
      case 'new':
        startAfresh(thread, command.args, session, waiting);
        return;
      default:
        // Listed as available and without a branch here: not carried out either.
        say(thread, cardMessage(notices.commandUnavailable(command.name)));
    }
  }

  /**
   * What `!status` shows: this machine's sessions that are neither dormant nor failed, and how
   * many tasks wait for their project. The sessions of this chat service stand first, and
   * behind them those of the other chat services of the machine, each with the name of its
   * chat service.
   */
  function statusView(): StatusView {
    const shown = (session: SessionRecord): boolean =>
      session.phase !== 'dormant' && session.phase !== 'failed';
    const own = deps.sessions.list().filter(shown);
    const { elsewhere } = deps;
    return {
      machine: deps.machine,
      home: deps.home,
      version: deps.version,
      maxRunningTurns: deps.maxRunningTurns,
      sessions: elsewhere === undefined ? own : [...own, ...elsewhere.sessions().filter(shown)],
      waitingForProject: waitingTasks(),
    };
  }

  /**
   * How many tasks wait for their project at this moment: the records whose thread holds no
   * session and whose time is not over, on this chat service and on the others of the machine.
   * Counting changes nothing: a record that is over is ended by whoever looks at it (`lookAt`),
   * not by a question about all of them.
   */
  function waitingTasks(): number {
    const now = deps.clock.now();
    const own = deps.store
      .listChoices()
      .filter(
        (record) => deps.sessions.find(record.thread) === undefined && now - record.createdAt < lifetime(),
      ).length;
    const { elsewhere } = deps;
    return elsewhere === undefined ? own : own + elsewhere.waitingForProject(now);
  }

  function projectsView(): ProjectsView {
    return {
      machine: deps.machine,
      home: deps.home,
      defaultAlias: deps.projects.defaultAlias,
      // A project whose directory cannot be used is still listed: with the reason a task started
      // in it is told, which the list shows in place of the directory.
      projects: deps.projects.aliases.map((alias) => {
        const opened = openProject(alias);
        return opened.cwd === undefined
          ? { alias, cwd: '', problem: opened.problem }
          : { alias, cwd: opened.cwd };
      }),
    };
  }

  /**
   * `!stop`. A stop is never refused over a word that follows it: `all` as the first argument
   * stops every busy session, and anything else is read as `!stop` alone.
   *
   * In the thread of a session the session answers. Elsewhere the bridge does, in the thread of
   * the command, as for every command: the sessions it stops say so in threads of their own.
   * Elsewhere, and with `all`, the busy sessions are those of the machine: of this chat service
   * and of the others, which are stopped through what the bridge was handed of them
   * (`BridgeDeps.elsewhere`) and say so on their own chat service.
   *
   * In the thread of a task that waits for its project the stop cancels that choice, as the cancel
   * button of its card does, and the line that ends the choice is the answer: without `all`
   * nothing else is stopped and nothing else is said, also where the look at the task found its
   * time over.
   *
   * In the thread of a session whose project is gone the session is handed `project_gone`, and
   * its notice is the answer.
   */
  function stop(
    thread: ThreadRef,
    args: readonly string[],
    session: SessionRecord | undefined,
    waiting: Waiting,
  ): void {
    const everything = args[0] === 'all';
    if (!everything && session !== undefined) {
      if (!toldProjectGone(session)) hand(session.id, { type: 'stop', reason: 'owner' });
      return;
    }
    if (waiting.record !== undefined) end(waiting.record, 'cancelled', waiting.record.card);
    if (!everything && (waiting.record !== undefined || waiting.over)) return;
    const busy = deps.sessions.list().filter((task) => BUSY.has(task.phase));
    const { elsewhere } = deps;
    // The busy sessions of the other chat services of this machine, where it has any.
    const others = elsewhere === undefined ? [] : elsewhere.sessions().filter((task) => BUSY.has(task.phase));
    const tasks = busy.length + others.length;
    if (!everything && tasks > 1) {
      say(thread, cardMessage(notices.severalBusy(tasks)));
      return;
    }
    let stopped = 0;
    for (const task of busy) {
      if (hand(task.id, { type: 'stop', reason: 'owner' })) stopped += 1;
    }
    for (const task of others) {
      if (elsewhere?.stop(task.id) === true) stopped += 1;
      else log('warn', 'bridge: a session did not take an input', { session: task.id, input: 'stop' });
    }
    say(thread, cardMessage(notices.stoppedAll(stopped)));
  }

  /**
   * `!mode`. Arguments that are neither none nor exactly one of `ask` and `auto` change nothing
   * and show the usage, wherever they were typed. In the thread of a session whose project is
   * gone the session is handed `project_gone`, with a mode and without one, and its notice is
   * the answer.
   */
  function switchMode(
    thread: ThreadRef,
    args: readonly string[],
    session: SessionRecord | undefined,
    waiting: Waiting,
  ): void {
    const [word] = args;
    const wanted: Mode | undefined =
      args.length === 1 && (word === 'ask' || word === 'auto') ? word : undefined;
    if (args.length > 0 && wanted === undefined) {
      say(thread, cardMessage(notices.usage(MODE_USAGE)));
    } else if (session === undefined) {
      withoutSession(thread, waiting, '!mode');
    } else if (!toldProjectGone(session)) {
      if (wanted === undefined) say(thread, cardMessage(notices.modeIs(session.mode)));
      else hand(session.id, { type: 'set_mode', mode: wanted, announce: true });
    }
  }

  /**
   * `!new`. It drops a conversation, so it does that only when it was typed alone: with anything
   * behind it, nothing changes and the usage is shown. In the thread of a session whose project
   * is gone no new conversation could start: the session is handed `project_gone`, its notice
   * is the answer, and the conversation is not dropped.
   */
  function startAfresh(
    thread: ThreadRef,
    args: readonly string[],
    session: SessionRecord | undefined,
    waiting: Waiting,
  ): void {
    if (args.length > 0) say(thread, cardMessage(notices.usage(NEW_USAGE)));
    else if (session === undefined) withoutSession(thread, waiting, NEW_USAGE);
    else if (!toldProjectGone(session)) hand(session.id, { type: 'fresh' });
  }

  /**
   * Answer a command that concerns one session where the thread holds none. A task that waits
   * there for its project has not started: the answer is the notice a reply gets. One whose time
   * was found over has been answered by the line that ended it. Anywhere else the command needs
   * the thread of a task.
   */
  function withoutSession(thread: ThreadRef, waiting: Waiting, usage: string): void {
    if (waiting.record !== undefined) say(thread, cardMessage(notices.projectNotChosen()));
    else if (!waiting.over) say(thread, cardMessage(notices.needsThread(usage)));
  }

  // --------------------------------------------------------------------------- an edit or a deletion

  /**
   * Step 5. For a message that waits in a session nothing is stored and nothing is posted here:
   * the session says what a retraction leads to, and a retraction that is delivered twice finds
   * nothing waiting the second time. For the message of a task that waits for its project the
   * bridge ends the choice itself, and a change that is delivered twice finds no record the
   * second time.
   */
  function takeChange(change: InboundMessage): void {
    if (!isMessage(change)) {
      log('warn', 'bridge: a message that is not shaped as one was dropped', {});
      return;
    }
    const thread = threadOf(change);
    const session = deps.sessions.find(thread);
    if (session === undefined) {
      changeOfWaitingTask(change, thread);
      return;
    }
    const waiting = session.waiting.find((held) => held.id === change.ref.ts);
    if (waiting === undefined) return;
    // The chat service reports an edit for more than a change of the text (a link preview that
    // was added, for one). Only what the message asks for decides.
    if (change.subtype === 'message_changed' && asksTheSame(change, waiting)) return;
    if (!hand(session.id, { type: 'retract', messageId: waiting.id })) return;
    log('info', 'bridge: a waiting message was taken back', {
      ...placeOf(change),
      session: session.id,
      change: change.subtype,
    });
  }

  /**
   * An edit or a deletion in a thread that holds no session: when it is about the message of the
   * task that waits there for its project, the choice ends, unless an edit leaves the message
   * asking for the same.
   */
  function changeOfWaitingTask(change: InboundMessage, thread: ThreadRef): void {
    const record = deps.store.findChoiceByThread(thread);
    if (record === undefined || record.message.id !== change.ref.ts) return;
    if (lookAt(record, record.card) !== 'open') return;
    // The chat service reports an edit for more than a change of the text (a link preview that
    // was added, for one). Only what the message asks for decides.
    if (change.subtype === 'message_changed' && stillWaits(change, record)) return;
    end(record, 'retracted', record.card);
  }

  /**
   * Whether a message, as it reads now, is still the one a task waits with: routed as a new
   * message is, it is a new task with the same prompt that names no project and names the agent
   * and the mode the record holds. A record that holds none is met by a message that names none.
   */
  function stillWaits(message: InboundMessage, record: ChoiceRecord): boolean {
    const intent = route(message, routing());
    if (intent.kind !== 'new_task') return false;
    const { task } = intent;
    return (
      task.prompt === record.message.text &&
      task.project === undefined &&
      task.agent === record.agent &&
      task.mode === record.mode
    );
  }

  /**
   * Whether a message, as it reads now, still asks for what is waiting. A message that waits
   * without `directives` (a reply) does when it would hand over the same text. The message a
   * session began with carries what it chose: it does when, routed as a new message is, it would
   * begin a task with the same prompt and the same choices. A task that cannot start begins
   * nothing. A message that names no project, on a machine that would ask for one, asks for the
   * project that was chosen for it: the one its `directives` name.
   */
  function asksTheSame(message: InboundMessage, waiting: OwnerMessage): boolean {
    if (waiting.directives === undefined) return textHandedOver(message) === waiting.text;
    const intent = route(message, routing());
    if (intent.kind !== 'new_task' || intent.task.prompt !== waiting.text) return false;
    const { task } = intent;
    const project = asksForProject(task) ? projectIn(waiting.directives) : undefined;
    const chosen = choicesOf(project === undefined ? task : { ...task, project });
    return chosen.missing === undefined && directivesOf(chosen) === waiting.directives;
  }

  /**
   * The text a message would hand to an agent as it reads now, routed as a new message is;
   * undefined when it would not be handed over at all (it is a command now, a notice, or not for
   * this bot).
   */
  function textHandedOver(message: InboundMessage): string | undefined {
    const intent = route(message, routing());
    if (intent.kind === 'new_task') return intent.task.prompt;
    return intent.kind === 'follow_up' ? intent.text : undefined;
  }

  // --------------------------------------------------------------------------- a click

  function takeClick(action: InboundAction): void {
    if (!isClick(action)) {
      log('warn', 'bridge: a click that names no button or no message was dropped', {});
      return;
    }
    const what = { ...placeOf(action), action: nameOfButton(action.actionId) };
    // A click that carries no time cannot be told from the next one on the same button: it then
    // counts once for that button of that message.
    const clickedAt = isText(action.actionTs) ? action.actionTs : '';
    if (!claim(`action:${action.on.channel}:${action.on.ts}:${action.actionId}:${clickedAt}`)) {
      log('info', 'bridge: a click was delivered again', what);
      return;
    }
    const input = SESSION_BUTTONS.get(action.actionId);
    // A button of a question is a button of this bridge only where its cards ask by a second tap.
    const asking = twoTaps ? CONTROL_QUESTION.get(action.actionId) : undefined;
    if (APPROVAL_CHOICES.has(action.actionId) || (twoTaps && APPROVAL_QUESTION.has(action.actionId))) {
      approvalClick(action, what);
    } else if (input !== undefined) sessionClick(action, input, what);
    else if (asking !== undefined) {
      sessionClick(action, { type: 'question', card: 'control', asking, on: refOf(action.on) }, what);
    } else if (action.actionId === ACTIONS.cancelChoice || offerOf(action.actionId) !== undefined) {
      choiceClick(action, what);
    } else log('warn', 'bridge: a click on a button this version does not know was dropped', what);
  }

  /**
   * The id of a button for a log line: as `actionName` names it, and the id of a button of a
   * question where the cards of this machine carry one. Anywhere else such an id names no
   * button of the bridge.
   */
  function nameOfButton(actionId: string): string {
    return twoTaps && QUESTION_BUTTONS.has(actionId) ? actionId : actionName(actionId);
  }

  function approvalClick(action: InboundAction, what: Record<string, unknown>): void {
    const record = isText(action.value) ? deps.sessions.approval(action.value) : undefined;
    const session = record === undefined ? undefined : deps.sessions.get(record.sessionId);
    const check = checkClick(record, action, session?.thread);
    if (record === undefined || (!check.ok && check.problem === 'unknown')) {
      replaceClicked(action, notices.requestInvalid());
      log('info', 'bridge: a click named no approval', what);
      return;
    }
    const named = { ...what, approval: record.id, session: record.sessionId };
    if (check.ok) {
      const on = refOf(action.on);
      if ('asking' in check) {
        // A tap on a button of the question decides nothing: the session draws the card again.
        const { asking } = check;
        if (hand(record.sessionId, { type: 'question', card: { approval: record.id }, asking, on })) {
          log('info', 'bridge: a tap on the question of an approval was handed to its session', {
            ...named,
            asking,
          });
        }
        return;
      }
      if (
        hand(record.sessionId, { type: 'approval_click', approvalId: record.id, choice: check.choice, on })
      ) {
        log('info', 'bridge: a click on an approval was handed to its session', {
          ...named,
          choice: check.choice,
        });
      }
      return;
    }
    if (check.problem === 'not_pending' && check.state !== undefined && check.state !== 'pending') {
      // The record keeps the rule when the policy decided: the line then says that the policy did.
      replaceClicked(action, approvalResolved(check.state, record.summary, record.rule));
      log('info', 'bridge: a click came for an approval that was decided', { ...named, state: check.state });
      return;
    }
    log('warn', 'bridge: a click on an approval did not count', { ...named, problem: check.problem });
  }

  function sessionClick(action: InboundAction, input: OwnerInput, what: Record<string, unknown>): void {
    const session = isText(action.value) ? deps.sessions.get(action.value) : undefined;
    const clicked = threadOfClick(action);
    if (session === undefined) {
      if (clicked !== undefined) say(clicked, cardMessage(notices.noSession()));
      log('info', 'bridge: a click named no session', what);
      return;
    }
    if (clicked === undefined || !sameThread(clicked, session.thread)) {
      log('warn', 'bridge: a click from outside the thread of its session did not count', {
        ...what,
        session: session.id,
      });
      return;
    }
    if (toldProjectGone(session)) {
      log('info', 'bridge: a click came for a session whose project is gone', {
        ...what,
        session: session.id,
      });
      return;
    }
    // A copy: the session keeps what it is handed.
    if (hand(session.id, { ...input })) {
      log('info', 'bridge: a click was handed to its session', { ...what, session: session.id });
    }
  }

  /** A click on the card that asks for a project: the steps of "A click on the card". */
  function choiceClick(action: InboundAction, what: Record<string, unknown>): void {
    const record = isText(action.value) ? deps.store.getChoice(action.value) : undefined;
    const clicked = threadOfClick(action);
    if (record === undefined) {
      replaceClicked(action, lineWithoutChoice(clicked));
      log('info', 'bridge: a click named no task that waits for its project', what);
      return;
    }
    const named = { ...what, choice: idOf(record.id) };
    if (clicked === undefined || !sameThread(clicked, record.thread)) {
      log('warn', 'bridge: a click from outside the thread of its task did not count', named);
      return;
    }
    const on = refOf(action.on);
    const standing = lookAt(record, on);
    if (standing === 'started') replaceClicked(action, lineWithoutChoice(clicked));
    if (standing !== 'open') return;
    if (action.actionId === ACTIONS.cancelChoice) {
      end(record, 'cancelled', on);
      return;
    }
    const alias = record.offered[offerOf(action.actionId) ?? -1];
    if (alias === undefined) {
      log('warn', 'bridge: a click named a project its card does not offer', named);
      return;
    }
    startChosen(record, alias, on, named);
  }

  /**
   * The line for a click that finds no open choice, by the thread of the clicked message. Where
   * that thread holds a session, the task began there, and the line is the one the click that
   * started it left: it names the project of the session. Otherwise, and where the record of the
   * session names no project, the line says that the choice is over.
   */
  function lineWithoutChoice(clicked: ThreadRef | undefined): Card {
    const session = clicked === undefined ? undefined : deps.sessions.find(clicked);
    return session !== undefined && isText(session.project)
      ? projectChoiceEnded('chosen', session.project)
      : projectChoiceEnded('over');
  }

  /**
   * Start the task of `record` in the project the owner chose, as a new message with a directive
   * for that project would start now: step 7 of "A click on the card".
   */
  function startChosen(
    record: ChoiceRecord,
    alias: string,
    on: MessageRef,
    fields: Record<string, unknown>,
  ): void {
    const task: Task = {
      ...(record.agent !== undefined && { agent: record.agent }),
      ...(record.mode !== undefined && { mode: record.mode }),
      project: alias,
      prompt: record.message.text,
    };
    const { thread } = record;
    const begun = begin(thread, record.message, task, deps.clock.now(), fields);
    if (!begun.started) {
      // A project that cannot be opened leaves the choice open, and so does a runner that refused.
      if (begun.reason === 'agent_unavailable') end(record, 'unavailable', on);
      return;
    }
    end(record, 'chosen', on, begun.project);
    if (begun.autoRefused) say(thread, cardMessage(notices.autoUnavailable()));
    const { session, agent, project, mode } = begun;
    log('info', 'bridge: a task was started', { ...fields, session, agent, project, mode });
  }

  // --------------------------------------------------------------------------- a task that waits for its project

  /**
   * Keep a new task until the owner has chosen its project, and ask: the record and the card in
   * one write, then the receipt. See "A task that waits for its project".
   */
  function askForProject(
    message: InboundMessage,
    intent: Extract<Intent, { kind: 'new_task' }>,
    now: number,
  ): void {
    const { task, thread } = intent;
    const place = placeOf(message);
    const agent = task.agent ?? deps.defaultAgent;
    if (!deps.agents.includes(agent)) {
      say(thread, cardMessage(notices.agentUnavailable(agent, deps.agents)));
      log('warn', 'bridge: a task was not started', { ...place, reason: 'agent_unavailable', agent });
      return;
    }
    // A thread holds one task. The claim of a message keeps it from arriving as new twice; this
    // holds also where that claim was forgotten.
    if (deps.sessions.find(thread) !== undefined || deps.store.findChoiceByThread(thread) !== undefined) {
      log('warn', 'bridge: a task was not started', { ...place, reason: 'thread_taken' });
      return;
    }
    const view = projectsView();
    const usable = view.projects.some((project) => project.problem === undefined);
    const id = usable ? deps.ids.next(CHOICE_ID_PREFIX) : '';
    const { card, offered } = projectChoiceCard({ ...view, choiceId: id });
    if (offered.length === 0) {
      say(thread, markdown(noUsableProjectText(view)));
      log('warn', 'bridge: a task was not started', { ...place, reason: 'no_project_usable' });
      return;
    }
    const record: ChoiceRecord = {
      id,
      thread: { channel: thread.channel, threadTs: thread.threadTs },
      message: { id: message.ref.ts, text: task.prompt },
      ...(task.agent !== undefined && { agent: task.agent }),
      ...(task.mode !== undefined && { mode: task.mode }),
      offered,
      createdAt: now,
    };
    const to: PostTarget = { channel: thread.channel, threadTs: thread.threadTs };
    let posted: Promise<Delivery> | undefined;
    try {
      deps.store.batch(() => {
        deps.store.putChoice(record);
        posted = deps.outbox.post(to, cardMessage(card), { durable: true });
      });
    } catch (error) {
      // Nothing is kept, and the message gets no receipt: the owner sends it again. A card the
      // outbox was handed before the write failed is sent all the same, and has no record.
      log('error', 'bridge: a task that waits for its project could not be kept', {
        ...place,
        error: nameOf(error),
      });
      if (posted !== undefined) watchCard(id, thread, posted);
      return;
    }
    deps.outbox.react(refOf(message.ref), RECEIPT_EMOJI);
    if (intent.attachmentsIgnored) say(thread, cardMessage(notices.attachmentsIgnored()));
    arm(record);
    if (posted !== undefined) watchCard(id, thread, posted);
    log('info', 'bridge: a task waits for its project', {
      ...place,
      choice: idOf(id),
      offered: offered.length,
    });
  }

  /** Wait for the outbox to say what became of the card of a waiting task. */
  function watchCard(id: string, thread: ThreadRef, posted: Promise<Delivery>): void {
    arriving.set(id, false);
    Promise.resolve(posted)
      .then((delivery) => cardArrived(id, thread, delivery))
      .catch((error: unknown) => {
        arriving.delete(id);
        log('error', 'bridge: the card of a waiting task could not be followed', {
          choice: idOf(id),
          error: nameOf(error),
        });
      });
  }

  /**
   * The outbox reports the post of a card. The record learns where its card is, while there is a
   * record; a card whose record is gone is replaced by the line that says that the choice is
   * over, unless the line of its end stands in its place already. A card the outbox gave up ends
   * its choice.
   */
  function cardArrived(id: string, thread: ThreadRef, delivery: Delivery): void {
    const replaced = arriving.get(id) === true;
    arriving.delete(id);
    if (delivery.ok !== true) {
      // A card the outbox was stopped with is in the store, and the next run posts it.
      if (delivery.reason !== 'stopped') cardGivenUp(id, delivery.reason);
      return;
    }
    if (!namesMessage(delivery.ref)) return;
    const card = refOf(delivery.ref);
    const record = deps.store.getChoice(id);
    if (record !== undefined) {
      deps.store.putChoice({ ...record, card });
      return;
    }
    if (replaced) return;
    const to: PostTarget = { channel: thread.channel, threadTs: thread.threadTs };
    unawaited(deps.outbox.update(card, cardMessage(projectChoiceEnded('over')), to));
    log('info', 'bridge: the card of a task arrived after its choice was over', { choice: idOf(id) });
  }

  /**
   * The outbox gave the card of a waiting task up: the chat service refused it, or its thread is
   * gone. The owner has nothing to choose on, so the choice ends, whatever is left of its time,
   * and the thread is told that the card could not be posted.
   */
  function cardGivenUp(id: string, reason: string): void {
    log('warn', 'bridge: the card of a waiting task could not be posted', { choice: idOf(id), reason });
    const record = deps.store.getChoice(id);
    if (record === undefined) return;
    // A record whose thread holds a session is over without a word, here as anywhere.
    if (deps.sessions.find(record.thread) !== undefined) forget(record);
    else end(record, 'unshowable', undefined);
  }

  /**
   * The task that waits for its project in a thread that holds no session, for a message in
   * that thread. The look ends a choice whose time is over.
   */
  function waitingIn(thread: ThreadRef): Waiting {
    const record = deps.store.findChoiceByThread(thread);
    if (record === undefined) return NOTHING_WAITS;
    const standing = lookAt(record, record.card);
    return standing === 'open' ? { record, over: false } : { over: standing === 'expired' };
  }

  /**
   * Look at the record of a waiting task and deal with one that is over: a record whose thread
   * holds a session is removed without a word, and one whose time is over ends with its line.
   * @param place Where the card is, as far as whoever looks knows: the line of an end takes its place.
   */
  function lookAt(record: ChoiceRecord, place: MessageRef | undefined): Standing {
    if (deps.sessions.find(record.thread) !== undefined) {
      forget(record);
      return 'started';
    }
    if (deps.clock.now() - record.createdAt < lifetime()) return 'open';
    end(record, 'expired', place);
    return 'expired';
  }

  /** How long a choice is open. What is no time of at least zero is no time at all. */
  function lifetime(): number {
    const ttl: unknown = deps.approvalTtlMs;
    return typeof ttl === 'number' && Number.isFinite(ttl) && ttl > 0 ? ttl : 0;
  }

  /** Remove the record of a task that has started: there is nothing to say about it. */
  function forget(record: ChoiceRecord): void {
    try {
      deps.store.removeChoice(record.id);
    } catch (error) {
      // It stays over without a word, and is removed when it is next looked at.
      log('warn', 'bridge: the record of a task that has started could not be removed', {
        choice: idOf(record.id),
        error: nameOf(error),
      });
      return;
    }
    disarm(record.id);
    log('info', 'bridge: the record of a task that has started was removed', { choice: idOf(record.id) });
  }

  /**
   * End a choice: the record is removed and the line that says how it ended is handed to the
   * outbox, in one write. See "Where the line goes". The line of a time that ran out mentions
   * the owner; where a mention that an edit adds notifies nobody, it takes the place of the
   * card without the mention, and is posted into the thread with it in the same write.
   * @param place Where the card is, when that is known: the line takes its place. Otherwise the
   *   line is posted into the thread.
   * @param alias The project that was chosen, for the line of `chosen`.
   * @returns False when nothing was said and nothing has changed: the record could not be removed.
   */
  function end(
    record: ChoiceRecord,
    how: Exclude<ChoiceOutcome, 'over'>,
    place: MessageRef | undefined,
    alias?: string,
  ): boolean {
    const fields = { choice: idOf(record.id), how };
    const line = projectChoiceEnded(how, alias);
    // The line of a time that ran out mentions the owner, where the owner can be mentioned.
    const mentioned = how === 'expired' ? mentioning(line) : line;
    // Where a mention that an edit adds notifies nobody, the line takes the place of the card as
    // it is, and the line with the mention is a message of its own.
    const apart = place !== undefined && mentioned !== line && !editNotifies;
    const to: PostTarget = { channel: record.thread.channel, threadTs: record.thread.threadTs };
    let said = false;
    try {
      deps.store.batch(() => {
        deps.store.removeChoice(record.id);
        if (place !== undefined) {
          const shown = apart ? line : mentioned;
          unawaited(deps.outbox.update(refOf(place), cardMessage(shown), to, { durable: true }));
          said = true;
        }
        if (place === undefined || apart) {
          unawaited(deps.outbox.post(to, cardMessage(mentioned), { durable: true }));
          said = true;
        }
      });
    } catch (error) {
      log('error', 'bridge: the end of a choice could not be written', { ...fields, error: nameOf(error) });
      if (!said) return false;
      // The outbox sends the line it was handed whatever became of the write: the record must
      // not stay behind a line that says the choice is over.
      try {
        deps.store.removeChoice(record.id);
      } catch {
        return true;
      }
    }
    disarm(record.id);
    // A card that is still on its way has its line already when it arrives.
    if (place !== undefined && arriving.has(record.id)) arriving.set(record.id, true);
    log('info', 'bridge: a choice ended', fields);
    return true;
  }

  /** A line with a mention of the owner in front of it; the line as it is when the owner cannot be mentioned. */
  function mentioning(line: Card): Card {
    try {
      return withMention(line, deps.owner.ownerUserId);
    } catch {
      return line;
    }
  }

  /** Set the timer of a waiting task for what is left of its time. */
  function arm(record: ChoiceRecord): void {
    disarm(record.id);
    const { id } = record;
    const left = Math.max(0, record.createdAt + lifetime() - deps.clock.now());
    const cancel = deps.clock.after(left, () => {
      timers.delete(id);
      try {
        timeUp(id);
      } catch (error) {
        log('error', 'bridge: the timer of a waiting task failed', {
          choice: idOf(id),
          error: nameOf(error),
        });
      }
    });
    timers.set(id, cancel);
  }

  function disarm(id: string): void {
    timers.get(id)?.();
    timers.delete(id);
  }

  /** The timer of a waiting task has fired: its time is over, unless the clock was set back. */
  function timeUp(id: string): void {
    if (closed) return;
    const record = deps.store.getChoice(id);
    // A timer that fires before the time is over, because the clock was set back, waits for the rest.
    if (record !== undefined && lookAt(record, record.card) === 'open') arm(record);
  }

  /**
   * Take up the tasks the previous run left waiting, before the first event: see "Time". One
   * record that cannot be dealt with does not keep the others from being looked at.
   */
  function wake(): void {
    let records: ChoiceRecord[];
    try {
      records = deps.store.listChoices();
    } catch (error) {
      log('error', 'bridge: the tasks that wait for their project could not be read', {
        error: nameOf(error),
      });
      return;
    }
    for (const record of records) {
      try {
        if (lookAt(record, record.card) === 'open') arm(record);
      } catch (error) {
        log('error', 'bridge: a task that waits for its project could not be taken up', {
          choice: idOf(record.id),
          error: nameOf(error),
        });
      }
    }
  }

  wake();

  return {
    handle(inbound) {
      // Closed: every event is turned away before it is looked at, whoever sent it, so that the
      // chat service delivers a message again to the bridge that starts next.
      if (closed) return Promise.reject(new Error('the bridge is closed'));
      try {
        take(inbound);
      } catch (error) {
        const unclaimed = notClaimed(error);
        if (unclaimed !== undefined) return Promise.reject(unclaimed.cause);
        log('error', 'bridge: an event could not be handled', { error: nameOf(error) });
      }
      return Promise.resolve();
    },
    close() {
      closed = true;
      for (const cancel of timers.values()) cancel();
      timers.clear();
    },
  };
}

// ----------------------------------------------------------------------------- values the types rule out

/** A usable identifier: a string that is not empty. */
function isText(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

/** Whether `value` says which message it is: a conversation and a timestamp, both text. */
function namesMessage(value: unknown): value is MessageRef {
  if (typeof value !== 'object' || value === null) return false;
  const { channel, ts }: { channel?: unknown; ts?: unknown } = value;
  return isText(channel) && isText(ts);
}

/** `message` or `action` for an event of that kind, undefined for anything else. */
function kindOf(inbound: Inbound): Inbound['kind'] | undefined {
  if (typeof inbound !== 'object' || inbound === null) return undefined;
  return inbound.kind === 'message' || inbound.kind === 'action' ? inbound.kind : undefined;
}

/** Whether an event reports that a message was edited or deleted. */
function isChange(inbound: Inbound): inbound is InboundMessage {
  if (typeof inbound !== 'object' || inbound === null || inbound.kind !== 'message') return false;
  return inbound.subtype === 'message_changed' || inbound.subtype === 'message_deleted';
}

/**
 * Whether a message is shaped as its type says, as far as routing, the store and a session rely
 * on it. An adapter parses untyped data, and what passes here is handed on as it is.
 */
function isMessage(message: InboundMessage): boolean {
  const { ref, threadTs, text, mentions, hasFiles }: { [Field in keyof InboundMessage]?: unknown } = message;
  return (
    namesMessage(ref) &&
    (threadTs === undefined || typeof threadTs === 'string') &&
    typeof text === 'string' &&
    Array.isArray(mentions) &&
    typeof hasFiles === 'boolean'
  );
}

/** Whether a click says which button it is and which message carries it. */
function isClick(action: InboundAction): boolean {
  const { on, actionId }: { [Field in keyof InboundAction]?: unknown } = action;
  return namesMessage(on) && isText(actionId);
}

// ----------------------------------------------------------------------------- threads and time

/** The thread a message stands in: the one it replies in, or for a top-level message the one it starts. */
function threadOf(message: InboundMessage): ThreadRef {
  const root = isText(message.threadTs) ? message.threadTs : message.ref.ts;
  return { channel: message.ref.channel, threadTs: root };
}

/**
 * The thread the clicked message is in, judged as `checkClick` judges it: the thread the click
 * names, or for a top-level message the thread that message starts. A click that names a thread
 * timestamp which is not text, or is empty, is in no thread.
 */
function threadOfClick(action: InboundAction): ThreadRef | undefined {
  const threadTs: unknown = action.threadTs ?? action.on.ts;
  return isText(threadTs) ? { channel: action.on.channel, threadTs } : undefined;
}

/** A reference to the same message that holds nothing else, whatever the event carried in its place. */
function refOf(ref: MessageRef): MessageRef {
  return { channel: ref.channel, ts: ref.ts };
}

function sameThread(a: ThreadRef, b: ThreadRef): boolean {
  return a.channel === b.channel && a.threadTs === b.threadTs;
}

/**
 * How old a message is at `now`, by the time it was sent; undefined when that is no time. The
 * time is `sentAt`, in milliseconds since the epoch, where the message has one: one that is no
 * finite number is no time, whatever the timestamp reads as. A message without one is read by
 * its own timestamp `ts`, as seconds since the epoch, where the id of a message is a time
 * (`idIsTime`); where it is not, such a message has no time.
 */
function ageOf(ts: string, sentAt: unknown, now: number, idIsTime: boolean): number | undefined {
  if (sentAt === undefined && !idIsTime) return undefined;
  const sent = sentAt === undefined ? timeOf(ts) : sentAt;
  if (typeof sent !== 'number') return undefined;
  const age = now - sent;
  return Number.isFinite(age) ? age : undefined;
}

/**
 * What a chat timestamp reads as, in milliseconds since the epoch; undefined when it is no
 * decimal number. A number that is too large reads as one that is not finite, which is no time.
 */
function timeOf(ts: string): number | undefined {
  return CHAT_TIME.test(ts) ? Number(ts) * 1000 : undefined;
}

// ----------------------------------------------------------------------------- text

/**
 * The title of a task: the first line of its prompt, on one line (white space and control
 * characters as single spaces), at most `TITLE_KEPT` characters. A longer line ends in `…`, and
 * the cut never splits a surrogate pair.
 */
function titleOf(prompt: string): string {
  const firstLine = prompt.split(LINE_END, 1)[0] ?? '';
  const line = firstLine.toWellFormed().replace(GAPS, ' ').trim();
  if (line.length <= TITLE_KEPT) return line;
  const last = line.charCodeAt(TITLE_KEPT - 2);
  const end = last >= 0xd800 && last <= 0xdbff ? TITLE_KEPT - 2 : TITLE_KEPT - 1;
  return `${line.slice(0, end).trimEnd()}…`;
}

/**
 * What the first message of a task chose besides its prompt, in the one form it is kept in: the
 * agent, the project and the mode of the record, as a JSON array in that order. Two messages
 * chose the same exactly when this text is the same for both.
 */
function directivesOf(chosen: { agent: AgentKind; project: string; mode: Mode }): string {
  return JSON.stringify([chosen.agent, chosen.project, chosen.mode]);
}

/**
 * The project in what the first message of a task chose, as `directivesOf` wrote it; undefined
 * when that cannot be read.
 */
function projectIn(directives: string): string | undefined {
  try {
    const chose: unknown = JSON.parse(directives);
    const project: unknown = Array.isArray(chose) ? chose[1] : undefined;
    return isText(project) ? project : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The place among the offered projects that the action id of a project button names; undefined
 * for any other action id.
 */
function offerOf(actionId: string): number | undefined {
  if (!actionId.startsWith(PROJECT_BUTTON)) return undefined;
  const place = actionId.slice(PROJECT_BUTTON.length);
  return PLACE.test(place) ? Number(place) : undefined;
}

/** A text of the renderer as a message. */
function markdown(text: string): Outgoing {
  return { kind: 'markdown', text };
}

// ----------------------------------------------------------------------------- what a log line may hold

/**
 * The name of what was thrown. Its text is not logged: it can quote what the event held. A value
 * that fails when it is looked at, or whose name is no text, is named by a word of the bridge.
 */
function nameOf(error: unknown): string {
  try {
    const name: unknown = error instanceof Error ? error.name : typeof error;
    return typeof name === 'string' ? name : 'Error';
  } catch {
    return 'unknown';
  }
}

/** `value` when it is shaped like an id, otherwise a word that says it is none. */
function idOf(value: unknown): string {
  return typeof value === 'string' && ID_SHAPED.test(value) ? value : '(no id)';
}

/** The message an event is about, for a log line; nothing when the event does not say. */
function placeOf(inbound: Inbound): { channel?: string; ts?: string } {
  if (typeof inbound !== 'object' || inbound === null) return {};
  const place: unknown = inbound.kind === 'message' ? inbound.ref : inbound.on;
  return namesMessage(place) ? { channel: idOf(place.channel), ts: idOf(place.ts) } : {};
}

/** The id of a button the bridge posts, a project button without its number, or a word for any other. */
function actionName(actionId: string): string {
  if (offerOf(actionId) !== undefined) return ACTIONS.chooseProject;
  return KNOWN_ACTIONS.has(actionId) ? actionId : 'unknown';
}

/** The canonical name of a command, or a word for a `!word` that is none. The word itself is not logged. */
function commandName(command: Command | UnknownCommand): string {
  return 'unknown' in command ? 'unknown' : command.name;
}
