import { Schema } from 'effect'
import { makePanelChannels } from '@notrecode/web-plugin/panel-channel'
import { Arriving, Pending } from '@notrecode/threads/web/attachments'
import { DraftCaret, DraftEdit } from '@notrecode/threads/web/image-draft'

/**
 * What the thread view tells its composer (`composer-component.ts`) on every draw: the thread view keeps the draft, the
 * files and the run, because the page's commands (`page.composer.type`, `page.composer.send`) and its readback act on
 * that Model, while the composer owns the typing and the keys.
 */
export const ComposerFacts = Schema.Struct({
  /** The panel's id scope (`id-scope.ts`): empty for the focused thread tab, the panel id for every other. */
  scope: Schema.String,
  threadId: Schema.String,
  /** This thread is a side chat drawn beside the one it was made from: its empty field says which of the two it writes to. */
  sideChat: Schema.Boolean,
  /** How many threads this tab opened (`ThreadViewModel.opened`): a new thread that gets its id is still the same open. */
  opened: Schema.Number,
  draft: Schema.String,
  /** How many times the thread view replaced the draft outside the field's typing: a send cleared it, a command typed it. */
  draftReplaces: Schema.Number,
  /** The draft the last replacement took to send it, null when that replacement was no send. */
  taken: Schema.NullOr(Schema.String),
  draftCaret: Schema.optionalKey(Schema.NullOr(DraftCaret)),
  /** The tray's × rewrote the draft: one Undo step of the field, not a new draft. */
  draftEdits: Schema.optionalKey(Schema.NullOr(Schema.Array(DraftEdit))),
  /** The draft is an earlier message ↑ recalled, unedited: ↑ and ↓ walk the recall (`composer-recall.ts`). */
  recalling: Schema.Boolean,
  busy: Schema.Boolean,
  /** The CLI subagent this thread mirrors works, while no turn of the thread's own runs: a reply starts one beside it. */
  subagentWorking: Schema.Boolean,
  /** The turn waits on a question it asked: the card above answers it, and nothing runs to stop or steer. */
  answerWait: Schema.Boolean,
  /** The turn waits for a free slot: it has not started, so nothing runs to steer. */
  inLine: Schema.Boolean,
  runId: Schema.String,
  pending: Schema.Array(Pending),
  /** Files still being read into the composer: a Send or Queue pressed now waits for them (`thread-view-part.ts` `held`). */
  preparing: Schema.Number,
  /** The files those reads were given: the tray draws them at once, however long the reads take. */
  arriving: Schema.Array(Arriving),
  /** What Enter does while a turn runs (`web.busyEnter`): queue the draft, or steer the turn. */
  busyEnter: Schema.Literals(['queue', 'steer']),
  /** A new thread's folder and the paired server it runs on: the params of the `thread.composer.lead` items, which name the draft's words. */
  draftProject: Schema.optionalKey(Schema.String),
  draftHost: Schema.optionalKey(Schema.String),
  /** What a new thread's empty, idle field says instead of the built-in line (`web.composerPlaceholder`). */
  newPlaceholder: Schema.optionalKey(Schema.String),
  /** What an open thread's empty, idle field says instead of the built-in line (`web.replyPlaceholder`). */
  replyPlaceholder: Schema.optionalKey(Schema.String),
  /** How many queued messages Send now sends from the empty field; 0 when that is not several of them. */
  sendsQueued: Schema.Number,
})
export type ComposerFacts = typeof ComposerFacts.Type

const emptyFacts: ComposerFacts = {
  scope: '',
  threadId: '',
  sideChat: false,
  opened: 0,
  draft: '',
  draftReplaces: 0,
  taken: null,
  recalling: false,
  busy: false,
  subagentWorking: false,
  answerWait: false,
  inLine: false,
  runId: '',
  pending: [],
  preparing: 0,
  arriving: [],
  busyEnter: 'queue',
  sendsQueued: 0,
}

const sameOtherFacts = (left: ComposerFacts, right: ComposerFacts): boolean =>
  left.scope === right.scope &&
  left.threadId === right.threadId &&
  left.sideChat === right.sideChat &&
  left.opened === right.opened &&
  left.draftReplaces === right.draftReplaces &&
  left.taken === right.taken &&
  left.draftCaret === right.draftCaret &&
  left.draftEdits === right.draftEdits &&
  left.recalling === right.recalling &&
  left.busy === right.busy &&
  left.subagentWorking === right.subagentWorking &&
  left.answerWait === right.answerWait &&
  left.inLine === right.inLine &&
  left.runId === right.runId &&
  left.pending === right.pending &&
  left.preparing === right.preparing &&
  left.arriving === right.arriving &&
  left.busyEnter === right.busyEnter &&
  left.draftProject === right.draftProject &&
  left.draftHost === right.draftHost &&
  left.newPlaceholder === right.newPlaceholder &&
  left.replyPlaceholder === right.replyPlaceholder &&
  left.sendsQueued === right.sendsQueued

const sameFacts = (left: ComposerFacts, right: ComposerFacts): boolean => left.draft === right.draft && sameOtherFacts(left, right)

/** One channel per thread tab, by the layout's panel id. */
export const composerChannels = makePanelChannels({ empty: emptyFacts, same: sameFacts })

/**
 * Publishes the facts the thread view drew for its composer on `panel`. A keystroke the composer reported (`typed`) is
 * already in its field: drawing it back would render the composer a second time for every key, so the channel only
 * keeps it, and a composer drawn again (a tab switch remounts it) starts from the newest draft, not the one before the
 * typing (owner 2026-12-18: the last words came back seconds later). A command's draft, a send's empty draft or any
 * other fact still goes through.
 */
export const drawComposerFacts = (input: { readonly panel: string; readonly facts: ComposerFacts; readonly typed: boolean }) => {
  const channel = composerChannels.of(input.panel)
  if (input.typed && sameOtherFacts(channel.current(), input.facts)) return channel.keep(input.facts)
  channel.publish(input.facts)
}
