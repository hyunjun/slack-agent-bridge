/**
 * Turns what a session wants to say into what is sent to chat.
 *
 * `session.ts` names a message (`Saying`) and this module builds it: every card and every text
 * comes from a builder of the renderer (`renderer.ts`), and an agent's answer goes through
 * `safeAnswer`. Nothing else in the core builds a `Card` or a Markdown text for a session, so
 * this file and `renderer.ts` are the two places to read when the question is what can reach
 * chat.
 *
 * The renderer is the one in the context (`PresentContext.renderer`), which writes for the chat
 * profile the session posts under, and an answer is made safe with that chat profile. A context
 * that names no renderer gets the renderer of Slack's chat profile.
 *
 * Text that is not the bridge's own (an agent's answer, a driver's error message, a request's
 * summary and detail, a path, the owner's own words) reaches a message only through the
 * renderer, which makes it inert, or as a `safeAnswer` piece.
 *
 * Pure: no I/O, no state.
 */

import { safeAnswer } from './answer.ts';
import type { OpenApproval } from './approvals.ts';
import type { ActivityView, EndedReason, FinishedView, Renderer, SessionView } from './renderer.ts';
import { cardMessage, rendererOr } from './renderer.ts';
import type {
  PostSlot,
  Redraw,
  Saying,
  SessionEffect,
  SessionLimits,
  SessionState,
  Stage,
} from './session.ts';
import { elapsedMs } from './turn.ts';
import type { Card, MessageRef, Mode, Outgoing } from './types.ts';

/** What `present` needs besides the state. */
export type PresentContext = {
  now: number;
  /** This machine's name, for cards. */
  machine: string;
  /** Home directory of the account the bridge runs as; paths inside it are shown as `~/...`. */
  home?: string;
  ownerUserId: string;
  limits: SessionLimits;
  /** False on a machine without a working sandbox: no button offers automatic mode. */
  autoAvailable: boolean;
  /**
   * The builders of the chat profile the session posts under. Absent means the renderer of
   * Slack's chat profile.
   */
  renderer?: Renderer;
};

/** One thing for the outbox to do, in the session's thread. */
export type Outbound =
  /**
   * Post a message. `alternatives` are tried in order when the chat service rejects it.
   * `attachment` is shared as a file first, and the message is posted only when that worked.
   * `slot` asks for the place of the message, or for word that it could not be posted.
   */
  | {
      op: 'post';
      message: Outgoing;
      alternatives: Outgoing[];
      durable: boolean;
      slot?: PostSlot;
      attachment?: { name: string; content: string };
    }
  /** Share text as a file. `fallback` is posted, in order, when the file cannot be shared. */
  | {
      op: 'upload';
      file: { name: string; content: string; title?: string };
      durable: boolean;
      fallback: Outgoing[];
    }
  /**
   * Replace a message that was posted before. `durable` keeps the replacement across a restart
   * until it is applied.
   */
  | { op: 'update'; ref: MessageRef; message: Outgoing; durable: boolean }
  /** Show this card as the activity message. */
  | { op: 'activity'; card: Card }
  /** Make this card the last state of the activity message. */
  | { op: 'activity_done'; card: Card };

/** The effects of a session that end in chat. */
export type ChatEffect = Extract<
  SessionEffect,
  { type: 'say' | 'redraw_control' | 'approval_outcome' | 'activity' | 'activity_done' }
>;

/** The effects `present` handles, by type: a type added to `ChatEffect` has to be added here. */
const CHAT_EFFECTS: Readonly<Record<ChatEffect['type'], true>> = {
  say: true,
  redraw_control: true,
  approval_outcome: true,
  activity: true,
  activity_done: true,
};

/** Whether an effect is one that `present` handles. */
export function isChatEffect(effect: SessionEffect): effect is ChatEffect {
  if (typeof effect !== 'object' || effect === null) return false;
  return typeof effect.type === 'string' && Object.hasOwn(CHAT_EFFECTS, effect.type);
}

/**
 * Build what the outbox is to do for one effect, from the state AFTER the `reduce` that produced it.
 *
 * - `say`: one post, or several for an answer. `durable`, `slot` and the mention are the effect's.
 *   A mention is the owner's, on a card as `withMention`, on Markdown as `mentionPrefix` and a
 *   BLANK LINE in front of the first message, added after the text was made safe; the
 *   alternatives of that message carry it the same way. A single line break is not enough: text
 *   directly above a piece can change how the piece is read (a line above `2. ...` keeps it from
 *   starting a list item, and a code block under that item is then ordinary text). Nothing else
 *   is ever put in front of or behind a piece of an answer.
 *   - `control`: `controlCard` from the record.
 *   - `approval`: `approvalCard` for that open approval. A detail too long for the card becomes
 *     the `attachment` of the post, so the buttons never stand under a text the owner cannot read
 *     whole. No alternatives: a card that cannot be posted is not replaced by less.
 *   - `control` and `approval` with a place (`redraw`): no post. One update of the message at
 *     `redraw.on` with the same card, built as the question it asks before the switch to
 *     automatic mode where `redraw.asking` says so, and carrying the mention as the post of that
 *     card carries it. It is not durable, and no file goes with it: where the detail of the
 *     request went into a file, that file stands in the thread since the card was posted, and
 *     the card is built with the same excerpt of it. Nothing where the place is not known.
 *   - `answer`: `safeAnswer(text)` with the chat profile of the renderer. Chunks: one post each,
 *     with the alternatives `[plainTextCard(chunk), unpostableCard(sessionId)]`. A file: first a
 *     post of the summary,
 *     with the alternatives `[plainTextCard(summary), answerAsFile()]`, or of `answerAsFile()`
 *     without alternatives when there is no summary; then an `upload` of the file, whose
 *     fallback is `unpostableCard(sessionId)` and nothing else. The post says that the file is
 *     being attached, which holds before the file is there; a file that cannot be shared leaves
 *     the card that says so as the last message, and nothing stands in the thread twice.
 *     Characters missing from the start are said in a message of their own in front
 *     (`answerCutNote`), which then carries the mention. An empty answer is `no_answer`.
 *   - `stopped`: `stoppedCard` with the reason, the number of messages of the owner that stay
 *     behind (`undelivered`) and what the stop took with it: the waiting messages of the owner
 *     it dropped (`dropped`) and the messages the agent may not have read (`unread`). Nothing
 *     for the reason `thread_gone`, which the renderer has no words for: such a thread is told
 *     nothing.
 *   - `cancelled_before_start`: `cancelledBeforeStart`, with the number of other waiting
 *     messages that went with the task (`dropped`).
 *   - `agent_died`: `diedCard` with the text of the driver, whether the conversation is lost
 *     (`lost`), the number of messages of the owner that stay behind (`undelivered`), of
 *     messages the agent may not have read (`unread`) and of waiting messages of the owner that
 *     a stop of the owner took back before the agent had ended (`dropped`).
 *   - `daily_cap`: `notices.dailyCapReached`, with the session and the number of messages of
 *     the owner that stay waiting when `kept` counts at least one. A `kept` that is no number,
 *     or that rounds to less than one, counts none.
 *   - `retracted`: `notices.retracted`, with the number of other waiting messages of the owner
 *     that were dropped with the message (`dropped`).
 *   - `waiting_dropped`: `notices.waitingDropped`, with the number of waiting messages of the
 *     owner that the stop took back (`count`).
 *   - `project_gone`: `notices.projectGone`, with the alias the record names its project by
 *     and the number of waiting messages of the owner that were dropped (`dropped`).
 *   - every other `Saying`: the card of the same name of the renderer.
 * - `redraw_control`: a durable update of the control card at `record.controlTs`; nothing when
 *   the record does not know the place. The session redraws the card in the answer of `reduce`
 *   that holds the record with its mode, and no run that finds that record draws the card again
 *   by itself: a redraw that is not kept across a restart would leave the card showing a mode
 *   the session does not have, and offering the switch to the one it has.
 * - `approval_outcome`: a durable update at each of `refs` with `approvalResolved`. The session
 *   decides an approval once, and no run that finds its record decided replaces its card: a
 *   replacement that is not kept across a restart would leave the card with its buttons, and
 *   with its mention, until somebody pressed one of them.
 * - `activity`: `activityCard` from the stage, the turn (its steps and totals, its note, and
 *   `elapsedMs` of `turn.ts` for the time) and the place in the queue. The card shows the time
 *   of a running turn only: a session that waits (in the queue, for its agent, for the owner)
 *   or is being stopped shows none, because nothing draws its card again as time passes. While
 *   the session is being stopped the card says so and has no buttons.
 * - `activity_done`: `finishedActivity(finished)`, or `endedActivity(ended)` for an activity that
 *   ended without a turn.
 *
 * Guarantees:
 * - Never throws; an effect it cannot present (an approval that is not open any more, a place
 *   that is not known) gives no outbound at all.
 * - Every `Outgoing` it returns passes `outgoingProblem` with the limits of the chat profile of
 *   its renderer, whatever the state and the effect hold.
 * - A Markdown text it returns is left unchanged by the neutraliser of that chat profile when
 *   the mention of the owner in front of it, if any, is taken off; no card line or fallback
 *   holds what the chat service acts on (on Slack, a `<` that is not part of an entity), except
 *   the line that is the mention of the owner.
 * - Only the configured owner is ever mentioned.
 */
export function present(effect: ChatEffect, state: SessionState, ctx: PresentContext): Outbound[] {
  try {
    switch (effect.type) {
      case 'say':
        return said(effect, state, ctx);
      case 'redraw_control':
        return controlRedrawn(state, ctx);
      case 'approval_outcome':
        return outcomeShown(effect, rendererOf(ctx));
      case 'activity':
        return activityShown(state, ctx);
      case 'activity_done':
        return [{ op: 'activity_done', card: lastActivity(effect, rendererOf(ctx)) }];
      default:
        return [];
    }
  } catch {
    // Only an effect, a state or a context the types rule out gets here: nothing can be built from it.
    return [];
  }
}

/**
 * What `sessions.ts` says in a thread when it settles a session after a restart: a turn was cut
 * (`cut`), and `undelivered` messages of the owner were accepted and not carried out. A turn was
 * cut when it was running as the bridge went away, and also when it was over by then and the
 * owner was never told how it ended. Offers the continue button. Mentions the owner.
 */
export function restartNotice(
  state: SessionState,
  ctx: PresentContext,
  what: { cut: boolean; undelivered: number },
): Outbound[] {
  const card = rendererOf(ctx).restartCard(sessionIdOf(state), what);
  // Durable, as `sessions.ts` queues it: it is all the thread hears of a turn that was cut, so it
  // has to arrive even when the bridge restarts once more before it is posted.
  return [{ op: 'post', message: cardMessage(mentioning(card, ctx)), alternatives: [], durable: true }];
}

/**
 * The builders of a context: those of the chat profile the session posts under, or those of
 * Slack's chat profile where the context names none or is no context at all.
 */
function rendererOf(ctx: PresentContext): Renderer {
  return rendererOr(ctx?.renderer);
}

/** The id of the session, or an empty one when the state holds no record to read it from. */
function sessionIdOf(state: SessionState): string {
  try {
    return state.record.id;
  } catch {
    return '';
  }
}

/**
 * The card that replaces the activity message of a session whose turn was cut by a restart.
 *
 * With the numbers of the turn it is the last state of a turn that was interrupted, whatever
 * outcome the numbers come with: a turn that was cut never reads as completed. Without them it
 * says that the restart of the bridge cut the turn.
 *
 * @param renderer The builders of the chat profile the session posts under; those of Slack's
 *   chat profile when none is named.
 */
export function interruptedActivity(finished?: FinishedView, renderer?: Renderer): Card {
  const { endedActivity, finishedActivity } = rendererOr(renderer);
  if (typeof finished !== 'object' || finished === null) return endedActivity('interrupted');
  return finishedActivity({ ...finished, outcome: 'interrupted' });
}

// ----------------------------------------------------------------------------- the owner's mention

/**
 * The token that mentions the owner, or undefined when the configured id is not shaped like a
 * user id: then nobody can be mentioned, and the message goes out without a mention.
 */
function ownerMention(ctx: PresentContext): string | undefined {
  try {
    return rendererOf(ctx).mentionPrefix(ctx.ownerUserId);
  } catch {
    return undefined;
  }
}

/** `card` with the mention of the owner as its first line; `card` as it is when the owner cannot be mentioned. */
function mentioning(card: Card, ctx: PresentContext): Card {
  try {
    return rendererOf(ctx).withMention(card, ctx.ownerUserId);
  } catch {
    return card;
  }
}

// ----------------------------------------------------------------------------- what a session says

type Say = Extract<ChatEffect, { type: 'say' }>;
type Post = Extract<Outbound, { op: 'post' }>;

const MINUTE_MS = 60_000;

function said(effect: Say, state: SessionState, ctx: PresentContext): Outbound[] {
  const { what } = effect;
  switch (what.kind) {
    case 'answer':
      return answerSaid(what, effect, state, ctx);
    case 'approval':
      return approvalAsked(what, effect, state, ctx);
    case 'control': {
      if (what.redraw === undefined) return [cardPost(controlOf(state, ctx, false), effect, ctx)];
      return redrawn(controlOf(state, ctx, what.redraw.asking === true), what.redraw, effect, ctx);
    }
    default: {
      const card = cardOf(what, state, ctx);
      return card === undefined ? [] : [cardPost(card, effect, ctx)];
    }
  }
}

/**
 * A card of a saying that names a place, as the replacement of the message that stands there:
 * with the mention its effect asks for, as the post of that card has it, and not durable.
 * Nothing when the place is not known.
 */
function redrawn(card: Card, redraw: Redraw, effect: Say, ctx: PresentContext): Outbound[] {
  const place = placeOf(redraw.on);
  if (place === undefined) return [];
  const message = cardMessage(effect.mention === true ? mentioning(card, ctx) : card);
  return [{ op: 'update', ref: place, message, durable: false }];
}

/** The control card as the state is now: as the question in front of the switch to automatic mode where `asking` says so. */
function controlOf(state: SessionState, ctx: PresentContext, asking: boolean): Card {
  const view = sessionView(state, ctx);
  return rendererOf(ctx).controlCard(asking ? { ...view, asking: true } : view);
}

/** One card as the only message of a saying, with the mention and the slot its effect asks for. */
function cardPost(card: Card, effect: Say, ctx: PresentContext): Post {
  return {
    op: 'post',
    message: cardMessage(effect.mention === true ? mentioning(card, ctx) : card),
    alternatives: [],
    durable: effect.durable === true,
    ...(effect.slot === undefined ? {} : { slot: effect.slot }),
  };
}

/**
 * The card of a saying that is one card. Undefined when there is nothing to show: a reminder of
 * an approval that is not open any more, a stop whose thread is gone (the renderer has no words
 * for it: such a thread is told nothing), and a kind this version does not know.
 */
function cardOf(
  what: Exclude<Saying, { kind: 'answer' | 'approval' | 'control' }>,
  state: SessionState,
  ctx: PresentContext,
): Card | undefined {
  const sessionId = state.record.id;
  const { cancelledBeforeStart, diedCard, errorCard, notices, openFailedCard, stoppedCard } = rendererOf(ctx);
  switch (what.kind) {
    case 'approval_reminder': {
      const open = openApproval(state, what.approvalId);
      return open === undefined ? undefined : notices.approvalReminder(open.record.summary, what.waitedMs);
    }
    case 'approval_unshowable':
      return notices.approvalUnshowable(what.summary);
    case 'no_answer':
      return notices.noAnswer();
    case 'turn_failed':
      return errorCard(what.errorClass, what.message, sessionId);
    case 'stopped':
      return what.reason === 'thread_gone'
        ? undefined
        : stoppedCard(what.reason, sessionId, what.undelivered, {
            dropped: what.dropped,
            unread: what.unread,
          });
    case 'cancelled_before_start':
      return cancelledBeforeStart(what.dropped);
    case 'agent_died':
      return diedCard(what.message, sessionId, {
        lost: what.lost,
        undelivered: what.undelivered,
        unread: what.unread,
        dropped: what.dropped,
      });
    case 'open_failed':
      return openFailedCard(what.message, sessionId, what.undelivered);
    case 'cannot_continue':
      return notices.cannotContinue(sessionId, what.undelivered);
    case 'nothing_to_continue':
      return notices.nothingToContinue();
    case 'fresh_start':
      return notices.freshStart();
    case 'busy':
      return notices.busy();
    case 'nothing_running':
      return notices.nothingRunning();
    case 'waiting_dropped':
      return notices.waitingDropped(what.count);
    case 'project_gone':
      // The bridge hands the word in for a record that names its project; one that names none shows none.
      return notices.projectGone(state.record.project ?? '', what.dropped);
    case 'mode_changed':
      return notices.modeChanged(what.mode, appliesTo(what.mode, state));
    case 'mode_is':
      return notices.modeIs(what.mode);
    case 'auto_unavailable':
      return notices.autoUnavailable();
    case 'daily_cap':
      return notices.dailyCapReached(
        what.usedTokens,
        what.capTokens,
        countsSome(what.kept) ? { sessionId, undelivered: what.kept } : undefined,
      );
    case 'retracted':
      return notices.retracted(what.dropped);
    case 'send_again':
      return notices.sendAgain();
    case 'offline_gap':
      return notices.offlineGap(what.awayMs / MINUTE_MS);
    case 'policy_denied':
      return notices.policyDenied(what.rule, what.tool);
    default:
      return undefined;
  }
}

/** When `mode` takes effect, as far as the state knows: the timing it holds is that of the record's mode. */
function appliesTo(mode: Mode, state: SessionState): 'now' | 'next_turn' | undefined {
  return mode === state.record.mode ? state.modeApplies : undefined;
}

/** What the control card shows: the record, this machine, and when the mode takes effect. */
function sessionView(state: SessionState, ctx: PresentContext): SessionView {
  const { record } = state;
  return {
    sessionId: record.id,
    agent: record.agent,
    machine: ctx.machine,
    cwd: record.cwd,
    mode: record.mode,
    // Only `true` says that automatic mode can be used; the card takes a missing value for it.
    autoAvailable: ctx.autoAvailable === true,
    ...(record.project === undefined ? {} : { project: record.project }),
    ...(ctx.home === undefined ? {} : { home: ctx.home }),
    ...(state.modeApplies === undefined ? {} : { modeApplies: state.modeApplies }),
  };
}

// ----------------------------------------------------------------------------- approvals

/** The approval with this id when it is open: one of the state's, with a record that is still pending. */
function openApproval(state: SessionState, approvalId: string): OpenApproval | undefined {
  if (typeof approvalId !== 'string') return undefined;
  return state.approvals.find((open) => open.record.id === approvalId && open.record.state === 'pending');
}

/**
 * The card that asks the owner to decide an open approval. A detail too long for the card travels
 * with the post as its attachment. Such a post is never durable: a stored message has no file, so
 * after a restart the buttons would stand under an excerpt, and the outbox takes no attachment
 * with a durable message.
 *
 * Where the saying names a place (`redraw`), the card that stands there is drawn again, as the
 * question in front of its third choice or without it, and nothing is posted: the file of a
 * long detail stands in the thread since the card was posted, and the card that is drawn again
 * shows the same excerpt of it.
 */
function approvalAsked(
  what: Extract<Saying, { kind: 'approval' }>,
  effect: Say,
  state: SessionState,
  ctx: PresentContext,
): Outbound[] {
  const open = openApproval(state, what.approvalId);
  if (open === undefined) return [];
  const { record } = state;
  const { redraw } = what;
  const { card, attachment } = rendererOf(ctx).approvalCard(open.request, {
    agent: record.agent,
    sessionId: record.id,
    approvalId: open.record.id,
    mode: record.mode,
    machine: ctx.machine,
    cwd: record.cwd,
    offers: open.record.offers,
    ...(ctx.home === undefined ? {} : { home: ctx.home }),
    ...(redraw?.asking === true ? { asking: true } : {}),
  });
  if (redraw !== undefined) return redrawn(card, redraw, effect, ctx);
  const post = cardPost(card, effect, ctx);
  return [attachment === undefined ? post : { ...post, durable: false, attachment }];
}

/**
 * The line that says how an approval ended, in place of its card, at every place that is known.
 * Durable at each of them: a run that finds an approval decided replaces no card for it.
 */
function outcomeShown(
  effect: Extract<ChatEffect, { type: 'approval_outcome' }>,
  renderer: Renderer,
): Outbound[] {
  const outbounds: Outbound[] = [];
  for (const ref of Array.isArray(effect.refs) ? effect.refs : []) {
    const place = placeOf(ref);
    if (place === undefined) continue;
    const card = renderer.approvalResolved(effect.state, effect.summary, effect.rule);
    outbounds.push({ op: 'update', ref: place, message: cardMessage(card), durable: true });
  }
  return outbounds;
}

/** A place in chat when it is known: a conversation and a timestamp that are both text and not empty. */
function placeOf(ref: Partial<MessageRef> | undefined): MessageRef | undefined {
  const channel = ref?.channel;
  const ts = ref?.ts;
  if (typeof channel !== 'string' || channel === '' || typeof ts !== 'string' || ts === '') return undefined;
  return { channel, ts };
}

// ----------------------------------------------------------------------------- the answer

/**
 * Whether a count says that there is at least one: a finite number that rounds to one or more,
 * which is how the renderer reads a count.
 */
function countsSome(value: number): boolean {
  return Number.isFinite(value) && Math.round(value) >= 1;
}

/**
 * One Markdown message of an answer. The first message of the saying carries the mention of the
 * owner, when the effect asks for one, and the slot, when the effect has one; what stands in for
 * it carries the mention as well.
 *
 * @param text Text that is safe as it stands: a piece of `safeAnswer`, or a note of the renderer.
 *   The mention goes in front of it afterwards, and a blank line between the two keeps the text
 *   read as it is read alone (see `present`).
 * @param stands What to try in its place, in order, when the chat service refuses it: a card, or
 *   text that is safe as it stands, which is posted as Markdown the way `text` is.
 */
function markdownPost(
  text: string,
  stands: readonly (Card | string)[],
  first: boolean,
  effect: Say,
  ctx: PresentContext,
): Post {
  const mentions = first && effect.mention === true;
  const mention = mentions ? ownerMention(ctx) : undefined;
  const markdown = (safe: string): Outgoing => ({
    kind: 'markdown',
    text: mention === undefined ? safe : `${mention}\n\n${safe}`,
  });
  return {
    op: 'post',
    message: markdown(text),
    alternatives: stands.map((stand) =>
      typeof stand === 'string' ? markdown(stand) : cardMessage(mentions ? mentioning(stand, ctx) : stand),
    ),
    durable: effect.durable === true,
    ...(first && effect.slot !== undefined ? { slot: effect.slot } : {}),
  };
}

/**
 * The messages of an answer, by the procedure `present` describes.
 *
 * The card that shows a chunk as plain text gets the chunk as it would have been posted, which is
 * the text `safeAnswer` made inert for Markdown. Where the agent wrote a chat token outside code,
 * the card therefore shows what the neutraliser rewrote it to (on Slack the entity,
 * `&lt;!here&gt;`, and a link as `label (url)`). There is no other text of one chunk to show: the
 * split is made on the text that was made inert, and what the agent wrote cannot be told from it
 * again. Undoing the rewriting would also change what the agent wrote that way itself, in code
 * too, where chat shows it as written. The same holds for the summary of a file, which is cut
 * from the text that was made inert. The card holds a chunk whole: a chat profile keeps a chunk
 * within what the card has room for, and where preformatted text cannot hold a run of three
 * backticks, the fences of a block of code stand on the card as the chat profile writes them
 * there (`card.unfenced`).
 *
 * The post that goes with a file stands in front of the file: it is posted before it is known
 * whether the file can be shared, and nothing takes it back when the file cannot. It therefore
 * speaks of a file that is being attached, not of one that is there: a summary opens with that
 * sentence, and `answerAsFile()` is nothing else. What stands in for a summary is the summary
 * as plain text and then that note. The card that says an answer could not be posted is none
 * of them, because the answer is still to come: it is the fallback of the upload, and the only
 * one. When the file cannot be shared, that card is the last message of the answer and the
 * summary above it stands in the thread once.
 */
function answerSaid(
  what: Extract<Saying, { kind: 'answer' }>,
  effect: Say,
  state: SessionState,
  ctx: PresentContext,
): Outbound[] {
  const renderer = rendererOf(ctx);
  const { answerAsFile, answerCutNote, notices, plainTextCard, unpostableCard } = renderer;
  const answer = safeAnswer(what.text, {}, renderer.profile);
  if (answer.kind === 'empty') return [cardPost(notices.noAnswer(), effect, ctx)];
  const sessionId = state.record.id;
  const outbounds: Outbound[] = [];
  const post = (text: string, stands: readonly (Card | string)[] = []): void => {
    const first = !outbounds.some((outbound) => outbound.op === 'post');
    outbounds.push(markdownPost(text, stands, first, effect, ctx));
  };

  if (countsSome(what.dropped)) post(answerCutNote(what.dropped));
  if (answer.kind === 'chunks') {
    for (const chunk of answer.chunks) post(chunk, [plainTextCard(chunk), unpostableCard(sessionId)]);
    return outbounds;
  }
  if (answer.summary === undefined) post(answerAsFile());
  else post(answer.summary, [plainTextCard(answer.summary), answerAsFile()]);
  outbounds.push({
    op: 'upload',
    file: answer.file,
    durable: effect.durable === true,
    fallback: [cardMessage(unpostableCard(sessionId))],
  });
  return outbounds;
}

// ----------------------------------------------------------------------------- the control card

/**
 * The control card as the state is now, in place of the one that was posted; nothing when its
 * place is not known. Durable: a run that finds the record with its mode draws no card for it,
 * so the redraw that came with that record is kept until it is applied.
 */
function controlRedrawn(state: SessionState, ctx: PresentContext): Outbound[] {
  const place = placeOf({ channel: state.record.thread.channel, ts: state.record.controlTs });
  if (place === undefined) return [];
  const message = cardMessage(rendererOf(ctx).controlCard(sessionView(state, ctx)));
  return [{ op: 'update', ref: place, message, durable: true }];
}

// ----------------------------------------------------------------------------- the activity message

/**
 * What the activity card shows as the phase, for every stage that has an activity message. While
 * the agent is closing the card says that the task is being stopped in place of any phase.
 */
const ACTIVITY_PHASE: Readonly<Partial<Record<Stage, ActivityView['phase']>>> = {
  queued: 'queued',
  opening: 'starting',
  running: 'running',
  waiting_approval: 'waiting_approval',
  closing: 'running',
};

/**
 * The activity message as the state is now. Nothing when the state shows none: its `activity`
 * flag is off, or its stage is one that has no turn and waits for none.
 *
 * The time is the turn's, waits included, and the card shows it while the turn runs. A session
 * without a turn has no time to show: how long it has waited is kept nowhere.
 */
function activityShown(state: SessionState, ctx: PresentContext): Outbound[] {
  const phase = Object.hasOwn(ACTIVITY_PHASE, state.stage) ? ACTIVITY_PHASE[state.stage] : undefined;
  if (state.activity !== true || phase === undefined) return [];
  const { record, turn } = state;
  const view: ActivityView = {
    sessionId: record.id,
    mode: record.mode,
    phase,
    steps: turn?.steps ?? [],
    elapsedMs: turn === undefined ? 0 : elapsedMs(turn, ctx.now),
    stopping: state.stage === 'closing' || state.stopping !== undefined,
    autoAvailable: ctx.autoAvailable === true,
    ...(turn === undefined ? {} : { totals: turn.totals }),
    ...(turn?.note === undefined ? {} : { note: turn.note }),
    ...(state.queuePosition === undefined ? {} : { queuedPosition: state.queuePosition }),
  };
  return [{ op: 'activity', card: rendererOf(ctx).activityCard(view) }];
}

/**
 * The last state of the activity message: the numbers of the turn that ended, or how the wait
 * ended. An effect that holds neither still ends the message, with a card that reads as unknown:
 * a message left as it is would go on showing a task in progress, with a stop button.
 */
function lastActivity(effect: Extract<ChatEffect, { type: 'activity_done' }>, renderer: Renderer): Card {
  const { finished, ended } = effect;
  if (typeof finished === 'object' && finished !== null) return renderer.finishedActivity(finished);
  return renderer.endedActivity(ended as EndedReason);
}

export type { Saying };
