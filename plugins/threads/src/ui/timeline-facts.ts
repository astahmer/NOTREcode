import { Schema } from 'effect'
import { makePanelChannels } from '@notrecode/web-plugin/panel-channel'
import { TimelineItem } from '@notrecode/threads/timeline'

/**
 * What the thread view tells its timeline (`timeline-component.ts`) on every draw: the rows it would draw, already
 * windowed, and the per-tab presentation the thread view keeps (which tool rows are open, the thumbnails it read). The
 * thread view keeps the messages, the live step and the run, because the composer, the run control, replay and the
 * page's commands read that Model.
 */
/** The end of the loaded messages a page is read at. */
export const PageEdge = Schema.Literals(['earlier', 'later'])

/** A stored file an `artifact:` link names that is not a picture: its id, what it is and the name to show. */
export const LinkedFile = Schema.Struct({ id: Schema.String, mediaType: Schema.String, name: Schema.String })
export type LinkedFile = typeof LinkedFile.Type

export const TimelineFacts = Schema.Struct({
  /** The panel's id scope (`id-scope.ts`): empty for the focused thread tab, the panel id for every other. */
  scope: Schema.String,
  threadId: Schema.String,
  items: Schema.Array(TimelineItem),
  /** Rows above the window, or a page before the oldest loaded one: the read-ahead mark is drawn above the rows. */
  earlier: Schema.Boolean,
  /**
   * Messages above the drawn window: not loaded yet (`earlier` is the oldest loaded seq, and a thread's seqs are
   * contiguous) plus the loaded ones the window still hides. The timeline draws grey rows for them, half a pane at most
   * (`timeline-component.ts` `HistoryReserve`).
   */
  above: Schema.Number,
  /**
   * The seq the rows stop at while newer messages are not loaded; null when they reach the newest one. Grey rows
   * stand for them, half a pane at most once the scroll rests (`timeline-component.ts` `LaterReserve`).
   */
  later: Schema.NullOr(Schema.Number),
  /** How many messages come after `later`, as far as this page knows: at least one while `later` is set, 0 when it is null. */
  below: Schema.Number,
  /** A jump is still on its way to its row: the end of the rows is not watched until it is there. */
  landing: Schema.Boolean,
  /** The message a jump draws in this very change, put at its place before the browser paints (`LaterReserve`); `''` for none. */
  jumpedTo: Schema.String,
  /** Which open of the thread this is: a page asked for by the one before is asked for again. */
  opened: Schema.Number,
  /**
   * Why the page the grey rows stand for is not there: it failed (`reason`), or takes long (`reason` empty) and waits for
   * the server or for the connection to it. It is asked for again by itself meanwhile. Null: neither.
   */
  late: Schema.NullOr(Schema.Struct({ edge: PageEdge, reason: Schema.String, waitsFor: Schema.Literals(['server', 'connection']) })),
  /** The reader went back to the newest message, which the window does not hold: it is on its way. */
  newestAsked: Schema.Boolean,
  /** Tool rows the reader opened. */
  tintOwnMessages: Schema.optionalKey(Schema.Boolean),
  expanded: Schema.Array(Schema.String),
  /**
   * Image thumbnails by uri: sent attachments (`artifact:`) and the images a message names once read (a workspace path);
   * `''` while loading or when unavailable.
   */
  thumbs: Schema.Record(Schema.String, Schema.String),
  /** Images a message names that could not be read, by uri: why, in the page's words. */
  unreadable: Schema.Record(Schema.String, Schema.String),
  /** `artifact:` links whose file is not a picture, by uri: drawn as a file that opens in File preview. */
  files: Schema.Record(Schema.String, LinkedFile),
})
export type TimelineFacts = typeof TimelineFacts.Type

const emptyFacts: TimelineFacts = {
  scope: '',
  threadId: '',
  items: [],
  earlier: false,
  above: 0,
  later: null,
  below: 0,
  landing: false,
  jumpedTo: '',
  opened: 0,
  late: null,
  newestAsked: false,
  expanded: [],
  thumbs: {},
  unreadable: {},
  files: {},
}

const sameFacts = (left: TimelineFacts, right: TimelineFacts): boolean =>
  left.scope === right.scope &&
  left.threadId === right.threadId &&
  left.items === right.items &&
  left.earlier === right.earlier &&
  left.above === right.above &&
  left.below === right.below &&
  left.later === right.later &&
  left.opened === right.opened &&
  left.late?.edge === right.late?.edge &&
  left.late?.reason === right.late?.reason &&
  left.late?.waitsFor === right.late?.waitsFor &&
  left.newestAsked === right.newestAsked &&
  left.jumpedTo === right.jumpedTo &&
  left.expanded === right.expanded &&
  left.thumbs === right.thumbs &&
  left.unreadable === right.unreadable &&
  left.files === right.files

/** One channel per thread tab, by the layout's panel id. */
export const timelineChannels = makePanelChannels({ empty: emptyFacts, same: sameFacts })
