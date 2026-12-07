/**
 * Every message the bridge posts on Slack, built by pure functions: the renderer of Slack's chat
 * profile (`createRenderer(slackProfile)` of `renderer.ts`) under the names its builders had
 * before there was a chat profile. Text shown to the owner is Korean.
 *
 * The builders, their guarantees and the arithmetic that keeps a card inside one message are
 * those of `renderer.ts`; this module adds nothing to them. No module of the bridge imports it:
 * `present.ts`, `sessions.ts`, `bridge.ts` and `runtime.ts` take the renderer of the chat
 * profile they are wired with. It is here for whoever asks what the bridge says on Slack, which
 * the tests of the renderer do.
 *
 * Conventions the Slack adapter relies on, which are what `renderer.ts` promises of any chat
 * profile, said of Slack's:
 * - `Card.lines` and `Card.fallback` are chat markup (Slack mrkdwn) and are sent as they are. Text
 *   that comes from an agent, a file or a typed message goes through `inertLine` first: one visible
 *   line with `&`, `<` and `>` escaped, so it cannot mention anyone, broadcast to a channel, or
 *   show a link whose target is hidden.
 * - `Card.header`, button labels and confirm dialogs are plain text written by the renderer. They
 *   hold no agent text; the machine name in a header is reduced to plain characters: it holds
 *   none of `&`, `<`, `>`, `*`, `_`, `~` and the backtick, because the adapter sets the header in
 *   bold inside one section and escapes the first three only. The one label that is not written
 *   by the renderer is that of a project button: the alias of the project as the configuration
 *   spells it, on one visible line.
 * - `Card.code` is raw text with invisible characters removed (`sanitizeCode`). The adapter shows
 *   it preformatted and must make sure nothing in it (a run of backticks, an angle bracket) is
 *   read as markup.
 * - A button carries an approval id, a session id or the id of a task that waits for its project,
 *   never text to act on. A mode button names the mode it switches TO, and the one that switches
 *   to automatic asks for confirmation. A project button names its project by a number in its
 *   action id, never by the alias.
 * - A live mention is written in two places only, `withMention` (cards) and `mentionPrefix`
 *   (Markdown). Both take the owner's user id from the bridge's configuration, accept nothing that
 *   is not shaped like a user id, and never take text from an agent. Every other `<` the renderer
 *   puts into a line or a fallback is an entity. In a Markdown text it is an entity too, except
 *   inside a code span on one line, where the chat service reads no token and decodes no entity
 *   (docs/probes.md): there fixed text and names from the configuration are shown as written.
 * - A Markdown text built here is a fixed point of `neutralizeMarkdown` (`markdown-safety.ts`),
 *   which is what every Markdown message of the bridge is held to on Slack. A text with a name or
 *   a title in it passes through the neutraliser as its last step; where that does not take a
 *   code span for one, a chat token in a name inside the span is written with entities as well.
 *   Such a text starts with a line of its own words, so a mention of the owner in front of it, on
 *   that line or on a line before it, changes nothing about how the text is read.
 *
 * Sizes: every card built here fits into one Slack message, which is to say that `cardProblem`
 * (`cards.ts`) finds nothing wrong with it under `CARD_LIMITS`, and still fits once `withMention`
 * has added its line. A Markdown text built here stays within `MARKDOWN_LIMIT`.
 *
 * `mentionPrefix` and `withMention` throw, by design, for an owner id that is not shaped like a
 * Slack user id.
 */

import { slackProfile } from './profile.ts';
import { createRenderer } from './renderer.ts';

export type {
  ActivityStep,
  ActivityView,
  ApprovalContext,
  ApprovalMessage,
  ApprovalOutcome,
  ChoiceOutcome,
  EndedReason,
  FinishedView,
  HelpOptions,
  Lost,
  OpenRefusal,
  ProjectChoice,
  ProjectChoiceView,
  ProjectsView,
  SessionView,
  StatusSession,
  StatusView,
  StoppedReason,
  VersionView,
} from './renderer.ts';
export {
  ACTIONS,
  ACTIVITY_STEPS_SHOWN,
  agentFailures,
  cardMessage,
  INLINE_DETAIL_LIMIT,
  sanitizeCode,
} from './renderer.ts';

const slack = createRenderer(slackProfile);

/** How many projects one card offers at most on Slack: a button each, and the last button of the card cancels. */
export const PROJECTS_OFFERED = slack.projectsOffered;

export const notices = slack.notices;

export const inertLine = slack.inertLine;
export const mentionPrefix = slack.mentionPrefix;
export const withMention = slack.withMention;

export const controlCard = slack.controlCard;
export const activityCard = slack.activityCard;
export const finishedActivity = slack.finishedActivity;
export const endedActivity = slack.endedActivity;
export const approvalCard = slack.approvalCard;
export const approvalResolved = slack.approvalResolved;
export const errorCard = slack.errorCard;
export const stoppedCard = slack.stoppedCard;
export const cancelledBeforeStart = slack.cancelledBeforeStart;
export const diedCard = slack.diedCard;
export const openFailedCard = slack.openFailedCard;
export const restartCard = slack.restartCard;
export const plainTextCard = slack.plainTextCard;
export const unpostableCard = slack.unpostableCard;
export const projectChoiceCard = slack.projectChoiceCard;
export const projectChoiceEnded = slack.projectChoiceEnded;

export const helpText = slack.helpText;
export const statusText = slack.statusText;
export const projectsText = slack.projectsText;
export const noUsableProjectText = slack.noUsableProjectText;
export const versionText = slack.versionText;
export const answerCutNote = slack.answerCutNote;
export const answerAsFile = slack.answerAsFile;
