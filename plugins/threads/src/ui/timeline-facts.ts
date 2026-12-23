import { Schema } from 'effect'
import { makePanelChannels } from '@notrecode/web-plugin/panel-channel'
import { TimelineItem } from '@notrecode/threads/timeline'

/**
 * What the thread view tells its timeline (`timeline-component.ts`) on every draw: the rows it would draw, already
 * windowed, and the per-tab presentation the thread view keeps (which tool rows are open, the thumbnails it read). The
 * thread view keeps the messages, the live step and the run, because the composer, the run control, replay and the
 * page's commands read that Model.
 */
export const TimelineFacts = Schema.Struct({
  /** The panel's id scope (`id-scope.ts`): empty for the focused thread tab, the panel id for every other. */
  scope: Schema.String,
  threadId: Schema.String,
  items: Schema.Array(TimelineItem),
  /** Rows above the window, or a page before the oldest loaded one: the read-ahead mark is drawn above the rows. */
  earlier: Schema.Boolean,
  /**
   * Messages above the drawn window: not loaded yet (`earlier` is the oldest loaded seq, and a thread's seqs are
   * contiguous) plus the loaded ones the window still hides. The timeline reserves their estimated height above the
   * rows, so the scroll range hardly moves as pages land (`timeline-component.ts` `HistoryReserve`).
   */
  above: Schema.Number,
  /** Messages the drawn rows stand for: the per-message height the reservation is estimated from. */
  drawn: Schema.Number,
  /**
   * The seq the rows stop at while newer messages are not loaded; null when they reach the newest one. Those the reader
   * scrolled away from keep their height below the rows (`timeline-component.ts` `LaterReserve`).
   */
  later: Schema.NullOr(Schema.Number),
  /** Tool rows the reader opened. */
  expanded: Schema.Array(Schema.String),
  /**
   * Image thumbnails by uri: sent attachments (`artifact:`) and the images a message names once read (a workspace path);
   * `''` while loading or when unavailable.
   */
  thumbs: Schema.Record(Schema.String, Schema.String),
  /** Images a message names that could not be read, by uri: why, in the page's words. */
  unreadable: Schema.Record(Schema.String, Schema.String),
})
export type TimelineFacts = typeof TimelineFacts.Type

const emptyFacts: TimelineFacts = {
  scope: '',
  threadId: '',
  items: [],
  earlier: false,
  above: 0,
  drawn: 0,
  later: null,
  expanded: [],
  thumbs: {},
  unreadable: {},
}

const sameFacts = (left: TimelineFacts, right: TimelineFacts): boolean =>
  left.scope === right.scope &&
  left.threadId === right.threadId &&
  left.items === right.items &&
  left.earlier === right.earlier &&
  left.above === right.above &&
  left.drawn === right.drawn &&
  left.later === right.later &&
  left.expanded === right.expanded &&
  left.thumbs === right.thumbs &&
  left.unreadable === right.unreadable

/** One channel per thread tab, by the layout's panel id. */
export const timelineChannels = makePanelChannels({ empty: emptyFacts, same: sameFacts })
