import { pageCode } from '@notrecode/web-plugin/page-part'
import { Command, Component, Mount, Subscription, UiSchema, type View } from '@effect/ui'
import { composerRequest } from '@notrecode/web-plugin/composer-requests'
import { pageCommandId } from '@notrecode/web-plugin/palette-command'
import { type Mention, Mentions, type MentionSpan } from '@notrecode/runtime-contracts/mention-tokens'
import { ToolViews } from '@notrecode/runtime-contracts/tool-view'
import type { ToolView } from '@notrecode/runtime-contracts/ui'
import { Html } from '@effect/ui/html'
import { MenuTrigger, PreviewCard, type PreviewCardTriggerElement } from '@effect/ui-kit'
import { Menu } from '@notrecode/web-plugin/menu'
import { type MenuEntry, pageMenuItems } from '@notrecode/web-plugin/menu-items'
import { pageSettings } from '@notrecode/web-plugin/page-settings'
import { textShimmer } from '@notrecode/web-plugin/text-shimmer'
import { Clock, Effect, Match, Option, Queue, Record, Schema, Stream } from 'effect'
import { classes, phoneTargets, srOnly, truncate } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { registryVersions, slotItems } from '@notrecode/web-plugin/slot-items'
import { NearView, ReachEdge } from '@notrecode/web-plugin/reach-edge'
import { Format } from '@notrecode/web-plugin/format'
import { hoverIntent, LeftAt } from '@notrecode/web-plugin/hover-intent'
import { iconMasks, isMask } from '@notrecode/web-plugin/icons'
import { agentToneSlot } from '@notrecode/web-plugin/agent-tile'
import { Identity } from '@notrecode/web-plugin/identity'
import { pageRegistry } from '@notrecode/web-plugin/page-registry'
import { linkNodes } from '@notrecode/web-plugin/link-nodes'
import { codeSpan, prose } from '@notrecode/web-plugin/markdown-blocks'
import { Link } from '@notrecode/web-plugin/link'
import { PageAddress } from '@notrecode/web-plugin/page-address'
import { pagePathOpeners } from '@notrecode/web-plugin/path-openers'
import { pageCodeBlockActions } from '@notrecode/web-plugin/code-block-actions'
import { KernelClient } from '@notrecode/web-plugin/client'
import { makePrepareCalls } from './prepare-calls.ts'
import { commandPresses } from '@notrecode/web-plugin/command-presses'
import {
  type AuthorName,
  CallGroups,
  type Coauthor,
  type FileRef,
  type Item,
  MessageLines,
  timelinePage,
  TimelineRead,
  type ToolRow,
} from '@notrecode/threads/timeline'
import { CompactedSummary } from '@notrecode/threads/contracts/compacted-summary'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { copyRich, copyText, RichCopy } from '@notrecode/web-plugin/clipboard'
import { CommandLines } from '@notrecode/web-plugin/command-line'
import { messageCopyPayload, messageCopyTip } from '@notrecode/threads/web/message-copy'
import type { IslandEvents } from '@notrecode/web-plugin'
import { Attachments } from '@notrecode/threads/web/attachments'
import { CommandNames, leavesCommand, SteerLines } from '@notrecode/threads/web/steer-lines'
import { type MentionLabel, MentionChips, MentionLabels } from '@notrecode/threads/web/mention-chips'
import { chipStyles } from '@notrecode/web-plugin/reference-chip'
import { MentionLabelReads } from '@notrecode/threads/web/mention-labels'
import { AnchorRead, AnchoredPaths } from './anchored-paths.ts'
import { CodeBlockMenu } from './code-block-menu.ts'
import { type MailText, MailTexts } from '../mail-text.ts'
import { laterPart, MessageWindow } from './message-window.ts'
import { type MarkdownRefs, markdownNodes, refNodes } from '@notrecode/web-plugin/markdown'
import { type Embed, InlineRefs } from '@notrecode/web-plugin/inline-refs'
import { type LinkedFile, PageEdge, TimelineFacts, timelineChannels } from './timeline-facts.ts'
import { OwnCount, ThreadLine } from './thread-line.ts'
import { uploadingWords } from './uploading.ts'
import { ClockStyle, TextKit, wallSeconds } from '@notrecode/runtime-contracts/text'
import { type MessageAnchor, Quotes } from '@notrecode/threads/contracts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { sinceFactsChannels } from '@notrecode/web-plugin/since-facts'
import { ScrollPlace } from '@notrecode/web-plugin/scroll-place'
import { pagePart } from '@notrecode/web-plugin/page-part'
import { scrollMotion } from './scroll-motion.ts'
import { turnRowId } from '@notrecode/web-plugin/turn-list'

/** Loaded with the first turn that waits in line for a slot. */
const SlotWait = pagePart('SlotWait', () => import('@notrecode/runs/web/slot-wait-component').then(module => module.SlotWait))

/**
 * A thread tab's timeline as an Effect UI component (`plans/30-effect-ui.md`, phase 3): user bubbles, answers drawn as
 * Markdown, one row per tool call that opens to its input and result, the steering notes, the read-ahead mark that
 * loads older pages as the reader nears the top, and the plugin slots under a tool row, beside its head and after a finished turn. The thread
 * view keeps the messages and the run and publishes the rows on the tab's own channel (`timeline-facts.ts`); this
 * draws them and reports what the person did.
 */

const TimelineProps = Schema.Struct({
  /** The layout's panel id: the channel the thread view publishes this tab's rows on. */
  panel: Schema.String,
  /** `web.clockStyle`: a change reaches the rows as a new prop, so each time they print is drawn again in that form. */
  clockStyle: Schema.optionalKey(ClockStyle),
  /** The thread's one line at the end of the rows (`thread-line.ts`); a page with no composer (a replay) draws none. */
  line: Schema.optionalKey(
    Schema.Struct({
      open: Schema.Boolean,
      asks: Schema.optionalKey(Schema.Boolean),
      own: Schema.optionalKey(OwnCount),
      /** What a card in the transcript's foot already shows: the line leaves those facts out (`thread-line.ts`). */
      omit: Schema.optionalKey(Schema.Array(Schema.String)),
      /** Band ids that stand as buttons in the jump row while live (`threads.edgeBands`): the line leaves them out too. */
      edgeBands: Schema.optionalKey(Schema.Array(Schema.String)),
      version: Schema.String,
      id: Schema.String,
      controls: Schema.String,
    }),
  ),
})

const SinceRead = Schema.Struct({ threadId: Schema.String, text: Schema.String })

/** The row a compaction's summary reads under: the words a summary without sections still says, and nothing new. */
const summaryRow = 'Context compacted'

export const TimelineMessage = UiSchema.TaggedEnum({
  Received: { facts: TimelineFacts },
  SetWorkFolds: { open: Schema.Boolean },
  ToggledTool: { callId: Schema.String },
  /** A group's "Ran 3 commands" pressed: `callId` is one of its calls. */
  ToggledCalls: { callId: Schema.String },
  /** A group's line pressed: its call opens, scrolled into view and washed. */
  RevealedTool: { callId: Schema.String },
  /** A long message's "Show all N lines" or "Show less". */
  ToggledLines: { messageId: Schema.String },
  WrappedLines: { counts: Schema.Record(Schema.String, Schema.Number) },
  /** A point of a compaction's summary was pressed: the message it came from, wherever in the thread it is. */
  SoughtPlace: { seq: Schema.Number },
  /** The press beside a queued steering message: take it now, without waiting for the command the turn is in. */
  DeliverSteer: { messageId: Schema.String, all: Schema.optionalKey(Schema.Literal(true)) },
  /** On a message the server has not confirmed: Send again, Edit and Delete. */
  SendAgain: { id: Schema.String },
  TakeBack: { id: Schema.String },
  Discard: { id: Schema.String },
  ShowedEarlier: {},
  /** The reader nears the last row loaded, with newer messages after it. */
  ShowedLater: {},
  LeftLater: {},
  /** The reader's scroll rested: the pages and rows it held land now. */
  ScrollRested: {},
  /** The top reserve measured itself: its room left, its full height, one page's height, and whether a page just landed. */
  HistoryMeasured: { room: Schema.Number, capacity: Schema.Number, page: Schema.Number, landed: Schema.Boolean },
  /** Retry pressed on a page of messages that did not come. */
  RetriedPage: { edge: PageEdge },
  /** The reader went straight to the end of the space the newer messages keep. */
  ReturnedToNewest: {},
  OpenedImage: { uri: Schema.String },
  /** A picture did not load from `src` (a read handle past its expiry): the thread view asks for a fresh one. */
  BrokeImage: { uri: Schema.String, src: Schema.String },
  /** A right click on an image (a sent thumbnail, an image a message names): its menu opens at the pointer. */
  OpenedImageMenu: { uri: Schema.String, x: Schema.Number, y: Schema.Number },
  /** A second passed while the turn works: the "Working for 12s" clock reads it. */
  Ticked: { now: Schema.Number },
  /** What happened since the reader left, for the line where they stopped (`since-facts.ts`). */
  SinceRead: { since: SinceRead },
  /** The page's plugin UI changed (a tool view or a card arrived): the rows read the registry again. */
  RegistryChanged: { version: Schema.Number },
  /** The presses under way on the page (`command-presses.ts`): a block whose button is one says Starting… */
  ReceivedPresses: { presses: Schema.Array(Schema.String) },
  /**
   * Copy on a message: its Markdown onto the clipboard, the row says "Copied" until another copy. `image`: the message's
   * first image as a data URL, which the clipboard may also carry as a picture (empty when it has none). `message`: the
   * machine-readable copy our own paste reads back (empty for a message of words alone).
   */
  Copied: { key: Schema.String, text: Schema.String, image: Schema.String, message: Schema.String },
  /** Copy pressed on a message the page holds cut: the rest is read first, then the whole message is copied. */
  CopiedCut: { key: Schema.String, messageId: Schema.String },
  RetriedWhole: { messageId: Schema.String },
  CopyAnswered: { key: Schema.String, copied: Schema.Boolean },
  /** A message's ⋯ pressed (shown while a plugin adds an entry to its menu): its menu opens, or closes. */
  ToggledMessageMenu: { key: Schema.String },
  ClosedMessageMenu: {},
  /** `web.answerActions` as the page holds it now: the icons under an answer, in order; empty for Copy, ⋯ and the time. */
  LoadedAnswerActions: { actions: Schema.Array(Schema.String) },
  /** The pointer or focus reached an image a message names: the preview card shows that one. */
  HoveredImage: { uri: Schema.String, name: Schema.String, trigger: Schema.String },
  /** The pointer left an image's link, maybe on its way to the preview card. */
  LeftImage: { trigger: Schema.String, at: LeftAt },
  /** The pointer gave up on the card, for the link it is on or for none. */
  SettledOnImage: {},
  SettledOffImages: {},
  /** Try again on a picture that is not shown. */
  RetriedImage: { uri: Schema.String },
  /** An image a message names is within a screen of the reader, or no longer. */
  NearedImage: { uri: Schema.String, near: Schema.Boolean },
  /** The preview card asked to open, for the trigger it names, or to close. */
  RequestedPreview: { trigger: Schema.NullOr(Schema.String) },
  ClosedPreview: {},
  /** The browser has drawn the preview card's picture from this address. */
  DrewPreview: { src: Schema.String },
  /** A plugin's inline item (a revision chip) asked for a panel. */
  OpenedPanel: { kind: Schema.String, params: Schema.Record(Schema.String, Schema.String) },
  /** A plugin's item beside a tool row asked for one of the page's commands (a refused read's Pick a folder). */
  RanCommand: { command: Schema.NonEmptyString, input: Schema.Record(Schema.String, Schema.Json) },
  /** A pointer, focus or touch reached a block's button: call the operations its buttons prepare, if any. */
  Prepare: { operations: Schema.Array(Schema.String) },
  /** The page took that command: the shell runs it as a palette row. */
  SentCommand: {},
  /** A quote of a sent message was pressed: the passage it quotes scrolls into view, washed for a moment. */
  RevealedQuote: { root: Schema.String, text: Schema.String, messageId: Schema.String },
  QuoteShown: {},
  /** The quoted message is not drawn here: an older page, or what a side chat shares with its thread and keeps folded. */
  QuoteNotDrawn: { root: Schema.String, messageId: Schema.String },
  /** What the references the person's messages name turned out to be: their chips redraw with it. */
  LabeledMentions: { labels: MentionLabels },
  /** What the threads the chips name are doing now, by resolved id. */
  ReadThreadStates: { states: Schema.Record(Schema.String, Schema.String) },
  /** Which files anchored answers name were files at their revision, by message id: their links redraw with it. */
  ReadAnchors: { reads: Schema.Record(Schema.String, AnchorRead) },
  /** The thread's one line was pressed, or left with Escape (`close`). */
  ToldLine: { told: Schema.Literals(['Pressed', 'Left', 'Emptied']) },
})

/** The clipboard write behind a message's Copy: typed, so a replay or a test reads which message it copied. */
export const CopyMessage = Command.make(
  'CopyMessage',
  { args: { key: Schema.String, text: Schema.String, image: Schema.String, message: Schema.String } },
  ({ key, text, image, message }) =>
    Effect.map(message === '' ? (image === '' ? copyText(text) : copyRich({ text, image })) : copyRich({ text, image, message }), copied =>
      TimelineMessage.CopyAnswered({ key, copied }),
    ),
)

const pagePrepareCalls = makePrepareCalls()

/**
 * Calls the operations a block's buttons prepare, so a press finds them ready: one call per operation per minute per
 * page, never a second while one is under way. Failures are dropped: a guest is refused and an offline page has no
 * server.
 */
class PrepareCodeBlock extends Command.Service<PrepareCodeBlock>()('PrepareCodeBlock', {
  args: { operations: Schema.Array(Schema.String) },
  success: Schema.Struct({}),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      // The replay page draws this timeline with no server behind it.
      const client = yield* Effect.serviceOption(KernelClient)

      return ({ operations }) =>
        Effect.gen(function* () {
          if (Option.isNone(client)) return {}
          const now = yield* Clock.currentTimeMillis
          const due = pagePrepareCalls.due(operations, now)
          yield* Effect.forEach(
            due,
            operation =>
              client.value.invokeById(operation, {}).pipe(
                Effect.catchCause(() => Effect.void),
                Effect.ensuring(Effect.sync(() => pagePrepareCalls.ended(operation))),
              ),
            { concurrency: 'unbounded', discard: true },
          )

          return {}
        })
    }),
  )
}

/**
 * Scrolls the tab's timeline (`root`, its scroller's id) to a quoted passage and washes it (`QuoteMarks.reveal`). The
 * marking code loads with the first quote pressed, so a thread that quotes nothing never carries it.
 */
/** A page command an item asked for, run as a palette row runs it (`composer-requests.ts`, the shell's `PaletteCommandRan`). */
export const RunPageCommand = Command.make(
  'RunPageCommand',
  { args: { command: Schema.String, input: Schema.Record(Schema.String, Schema.Json) } },
  ({ command, input }) =>
    Effect.sync(() => {
      composerRequest({ _tag: 'RunPage', command: { id: pageCommandId(command), input } })
      return TimelineMessage.SentCommand()
    }),
)

export const RevealQuote = Command.make(
  'RevealQuote',
  { args: { root: Schema.String, text: Schema.String, messageId: Schema.String } },
  ({ root, text, messageId }) =>
    pageCode(() => import('@notrecode/web-plugin/quote-marks')).pipe(
      Effect.map(({ QuoteMarks }) => {
        const scroller = document.getElementById(root)
        // The words alone would be found in the sent quote itself, so a message that is not drawn is gone to instead.
        const row = messageId === '' ? null : scroller?.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`)
        if (scroller === null || (messageId !== '' && (!row || row.querySelector('[data-part="message-folded"]') !== null)))
          return TimelineMessage.QuoteNotDrawn({ root, messageId })
        QuoteMarks.reveal({ root: scroller, text, messageId })
        return TimelineMessage.QuoteShown()
      }),
    ),
)

/** What the timeline asks the thread view to do: the same messages its Foldkit rows sent. */
export const TimelineEvents = UiSchema.TaggedEnum({
  SetWorkFolds: { open: Schema.Boolean },
  ToggledTool: { callId: Schema.String },
  ToggledCalls: { callId: Schema.String },
  /** `root`: the id of this tab's scroller, where the opened row is looked for. */
  RevealedTool: { callId: Schema.String, root: Schema.String },
  /** A quoted message that is not drawn: the thread view loads or unfolds it, then shows it. */
  SoughtMessage: { messageId: Schema.String, root: Schema.String },
  /** A queued steering message's Send now: the thread view takes the message the turn already holds, now. */
  DeliverSteer: { messageId: Schema.String, all: Schema.optionalKey(Schema.Literal(true)) },
  /** Send again, Edit or Delete on a message the server has not confirmed: `id` is its press's. */
  SendAgain: { id: Schema.String },
  TakeBack: { id: Schema.String },
  Discard: { id: Schema.String },
  ShowedEarlier: {},
  /** The reader nears the last row loaded, with newer messages after it. */
  ShowedLater: {},
  LeftLater: {},
  /** The reader's scroll rested: the pages and rows it held land now. */
  ScrollRested: {},
  /** The top reserve measured itself: its room left, its full height, one page's height, and whether a page just landed. */
  HistoryMeasured: {
    threadId: Schema.String,
    opened: Schema.Number,
    room: Schema.Number,
    capacity: Schema.Number,
    page: Schema.Number,
    landed: Schema.Boolean,
  },
  /** Retry pressed on a page of messages that did not come. */
  RetriedPage: { edge: PageEdge },
  /** The reader went straight to the end of the space the newer messages keep. */
  ReturnedToNewest: {},
  /** Copy pressed on a message the page holds cut: the thread view reads it whole, and the copy follows. */
  NeededWhole: { messageId: Schema.String },
  /** A sent image's thumbnail, or an image a message names, was pressed: the thread view opens it in the gallery. */
  OpenedImage: { uri: Schema.String },
  /** A picture did not load from `src`: the thread view reads it again when its read handle expired. */
  BrokeImage: { uri: Schema.String, src: Schema.String },
  /** An image a message names is about to be previewed: the thread view reads it if it has not yet. */
  PreviewedImage: { uri: Schema.String },
  /** Try again on a picture that is not shown: the thread view reads it once more. */
  RetriedImage: { uri: Schema.String },
  /** An image a message names came within a screen of the reader, or left: the thread view fetches the near ones ahead. */
  NearedImage: { uri: Schema.String, near: Schema.Boolean },
  /** A right click on an image: the thread view opens its Copy image / Download / Show in Finder menu at the pointer. */
  OpenedImageMenu: { uri: Schema.String, x: Schema.Number, y: Schema.Number },
  /** A plugin's inline item asked for a panel (`IslandEvents.OpenPanel`): the shell opens it beside the thread. */
  OpenedPanel: { kind: Schema.String, params: Schema.Record(Schema.String, Schema.String) },
  /** The thread's one line was pressed: the panel shows the bands it stands for, or folds them; `close` only folds. */
  ToldLine: { told: Schema.Literals(['Pressed', 'Left', 'Emptied']) },
  /**
   * A summary point named its message: the thread view loads the page around that place if the window does not hold it,
   * then puts the row there and washes it (`RevealedMessage`, by seq where the message is not loaded).
   */
  SoughtPlace: { seq: Schema.Number, root: Schema.String },
})

/** One mount value for every draw: a fresh one each render would observe again. */
/**
 * The page before the loaded rows, read as the reader nears the top (`ReachEdge`'s shared read-ahead): the box scrolls from
 * its end (column-reverse), so rows drawn above keep the one under the reader's eye where it was. The row is keyed by the
 * oldest row it sits above, so each page mounts a fresh observer.
 */
const timelineScreens = 4

const reachTop = ReachEdge({ edge: 'start', screens: timelineScreens }).pipe(Mount.map(() => TimelineMessage.ShowedEarlier()))

/** The same read-ahead at the other end, for a window that stops before the newest message. */
const reachEnd = ReachEdge({ edge: 'end', screens: timelineScreens }).pipe(Mount.map(() => TimelineMessage.ShowedLater()))

/** What the grey rows wait for, in the reader's words; each of these pages is asked for again without a press. */
const lateLine = (late: NonNullable<TimelineFacts['late']>) => {
  if (late.waitsFor === 'connection') return 'Waiting for the connection to the server. These messages load once it is back.'
  if (late.reason !== '') return `These messages did not load: ${late.reason} Trying again by itself.`
  return 'Waiting for the server to answer. These messages are asked for again by themselves.'
}

/** A frame with the page's rows laid out, then the work: a mount runs before its node's column has the rows it holds. */
const measuredFrame = (node: HTMLElement, work: () => void) =>
  Effect.callback<void>(resume => {
    let handle = 0
    let tries = 0
    const step = () => {
      tries += 1
      // A mount runs as its node is drawn, maybe before it joins the page: an unattached node measures nothing.
      if (!node.isConnected && tries < 10) {
        handle = requestAnimationFrame(step)
        return
      }
      work()
      resume(Effect.void)
    }
    handle = requestAnimationFrame(step)
    return Effect.sync(() => {
      if (handle !== 0) cancelAnimationFrame(handle)
    })
  })

/**
 * Measures and writes heights with the box's scroll anchoring off. Its offset counts from the end (column-reverse), so it
 * stays right when a reserved block and the rows trade height; the browser, laying out one before the other, would move it.
 */
const unanchored = (box: HTMLElement | null, work: () => void) => {
  if (box === null) return work()
  box.style.overflowAnchor = 'none'
  work()
  // Lays out what `work` wrote before anchoring is back: the browser would otherwise follow that very change.
  box.getBoundingClientRect()
  box.style.overflowAnchor = ''
}

/** About what one message takes, in pixels: only the height of the grey rows for a handful of messages comes from it. */
const messageRoom = 160

/** How many panes of older history the top reserve may hold at once: enough to absorb several pages during one glide. */
const historyPanes = 8

/** How tall the grey rows for `count` messages not loaded may be: an estimate, never more than `historyPanes` panes. */
const greyRoom = (box: HTMLElement, count: string | undefined) => Math.min(Number(count ?? 0) * messageRoom, box.clientHeight * historyPanes)

/** How tall the grey rows after the newest drawn one may be: half a pane at most, so words stay beside them. */
const laterRoom = (box: HTMLElement, count: string | undefined) => Math.min(Number(count ?? 0) * messageRoom, box.clientHeight / 2)

/**
 * The grey rows above the first drawn one, for the pages before it: up to `historyPanes` panes or what the messages still
 * to come are estimated to take. While the scroll moves the block gives its height to a page that lands above (exact to
 * the pixel, row gaps included) so the total stays still and WebKit does not move the text; at rest it fills back up. A
 * rest inside it cuts it to half a pane (as `LaterReserve` does), and a page that lands while the reader is inside cuts
 * it so words come back into view before it fills again.
 *
 * It also reads the page before while the reader is inside it: a thumb held at the top reads page after page, where the
 * read-ahead mark says it only once.
 */
export const HistoryReserve = Mount.makeStream('TimelineHistoryReserve', { args: { scroller: Schema.String } }, (node: HTMLElement, { scroller }) =>
  Stream.callback<typeof TimelineMessage.Type>(queue =>
    measuredFrame(node, () => undefined).pipe(
      Effect.andThen(
        Effect.acquireRelease(
          Effect.sync(() => {
            const box = node.ownerDocument.getElementById(scroller)
            const column = node.parentElement
            if (box === null || column === null) return { stop: () => undefined }
            const capacity = () => greyRoom(box, node.dataset.above)
            const inside = () => {
              const viewport = box.getBoundingClientRect()
              const reserved = node.getBoundingClientRect()
              return reserved.height > 0 && reserved.bottom > viewport.top && reserved.top < viewport.bottom
            }
            const rowsExist = () => MessageWindow.firstRow(column) !== undefined
            const columnHeight = () => column.getBoundingClientRect().height
            /** How tall the rows currently drawn are, estimated for one page of `timelinePage` messages. */
            const pageEstimate = () => {
              const rows = [...column.querySelectorAll<HTMLElement>('[data-message-id]')].filter(row => row.getBoundingClientRect().height > 0)
              const first = rows[0]
              const last = rows.at(-1)
              if (first === undefined || last === undefined) return 0
              const span = last.getBoundingClientRect().bottom - first.getBoundingClientRect().top
              return (span * timelinePage) / rows.length
            }
            let space = capacity()
            let known = columnHeight()
            let lastAbove = node.dataset.above
            let lastOpened = node.dataset.opened
            let landedSinceRest = false
            let anchor: { readonly row: Element; readonly offset: number } | undefined
            const settleAnchor = () => {
              const pane = box.getBoundingClientRect()
              const row = MessageWindow.rowAt(column, pane.top + pane.height / 2)
              anchor = row === undefined ? undefined : { row, offset: column.getBoundingClientRect().bottom - row.getBoundingClientRect().top }
            }
            /**
             * Sets the block's height, unanchored by default: the browser would follow the change. A write `anchored` leaves
             * the browser's own anchoring alone, for a pane that changed in the same frame.
             */
            const setSpace = (value: number, anchored = false) => {
              const next = Math.max(0, value)
              const height = `${String(next)}px`
              space = next
              if (node.style.height === height) return
              if (anchored) node.style.height = height
              else
                unanchored(box, () => {
                  node.style.height = height
                })
            }
            const report = (page: number, landed: boolean) => {
              Queue.offerUnsafe(queue, TimelineMessage.HistoryMeasured({ room: space, capacity: capacity(), page, landed }))
            }
            /** Whether the facts just drew an earlier page: the count above went down (or the tab opened another one). */
            const pageLanded = () => {
              const above = node.dataset.above
              const opened = node.dataset.opened
              const page = opened !== lastOpened || Number(above ?? 0) < Number(lastAbove ?? 0)
              lastAbove = above
              lastOpened = opened
              return page
            }
            /** Whether a change in the column sits above the row under the reader's eye (or on it). */
            const aboveReader = (records: ReadonlyArray<MutationRecord>) => {
              if (anchor === undefined) return false
              const { row, offset } = anchor
              if (row.isConnected) {
                const now = column.getBoundingClientRect().bottom - row.getBoundingClientRect().top
                if (Math.abs(now - offset) < 0.5) return true
              }
              return records.some(record => {
                const target = record.target instanceof Element ? record.target : record.target.parentElement
                if (target === null || target === node || node.contains(target)) return false
                if (target === row || row.contains(target)) return true
                if ((target.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) return true
                return [...record.addedNodes].some(
                  added =>
                    added instanceof Element &&
                    !node.contains(added) &&
                    (added === row || (added.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0),
                )
              })
            }
            /** Gives `delta` pixels of the column to the reserve (or takes them back) so the total does not change. */
            const absorb = (delta: number) => {
              if (delta === 0) return false
              setSpace(space - delta)
              known = columnHeight()
              return true
            }
            const fillAtRest = (cut: boolean, anchored = false) => {
              const target = capacity()
              if (cut && space > 0) {
                setSpace(0)
                // Lays out the shorter column so the browser clamps the offset off the grey space, then lets the reserve
                // stand above the words again: the reader stays at the words.
                const minTop = -(box.scrollHeight - box.clientHeight)
                if (box.scrollTop < minTop) box.scrollTop = minTop
                settleAnchor()
              }
              if (Math.abs(space - target) > 0.01) setSpace(target, anchored)
              known = columnHeight()
              settleAnchor()
              report(0, false)
            }
            /** A rest inside the grey rows cuts the block to half a pane: the words below stay in view (`LaterReserve`'s cut). */
            const trimInside = () => {
              if (scrollMotion.isMoving() || !inside() || !rowsExist()) return
              const limit = Math.min(capacity(), box.clientHeight / 2)
              if (space <= limit + 0.5) return
              setSpace(limit)
              const minTop = -(box.scrollHeight - box.clientHeight)
              if (box.scrollTop < minTop) box.scrollTop = minTop
              known = columnHeight()
              settleAnchor()
              report(0, false)
            }
            const observeChanges = (records: ReadonlyArray<MutationRecord>) => {
              const page = pageLanded()
              const total = columnHeight()
              const delta = total - known
              if (scrollMotion.isMoving()) {
                if (delta !== 0 && (page || aboveReader(records))) {
                  absorb(delta)
                  if (page) {
                    landedSinceRest = true
                    report(delta, true)
                  } else report(0, false)
                } else {
                  known = total
                  if (page) {
                    landedSinceRest = true
                    report(0, true)
                  }
                }
                return
              }
              if (page) landedSinceRest = true
              if (page || records.some(record => record.target === node && record.attributeName === 'data-opened')) {
                fillAtRest(landedSinceRest && inside() && rowsExist())
                landedSinceRest = false
              } else known = total
            }
            const measuredBeforeChange = () => {
              known = columnHeight()
              lastAbove = node.dataset.above
              lastOpened = node.dataset.opened
              settleAnchor()
            }
            beforeRowChange.add(measuredBeforeChange)
            const counted = new MutationObserver(observeChanges)
            counted.observe(column, {
              childList: true,
              subtree: true,
              attributes: true,
              attributeFilter: ['style', 'class', 'hidden', 'open', 'aria-expanded', 'data-above', 'data-opened'],
            })
            const resizedColumn = new ResizeObserver(() => {
              const total = columnHeight()
              const delta = total - known
              if (scrollMotion.isMoving()) {
                if (delta !== 0) {
                  if (aboveReader([])) {
                    absorb(delta)
                    report(0, false)
                  } else known = total
                }
                return
              }
              known = total
            })
            resizedColumn.observe(column)
            const paned = new ResizeObserver(() => {
              if (scrollMotion.isMoving()) return
              if (inside()) trimInside()
              // Anchored: when the message box grows, WebKit keeps the text in place by its own anchoring, and an unanchored
              // write with its layout in the same frame drops that move, so the text would climb a line at a time.
              else fillAtRest(false, true)
            })
            paned.observe(box)
            // Asked once per page and open of the thread, not once per entry: an open drops what the one before asked for.
            let asked = ''
            const wanted = () => {
              const page = inside() ? `${node.dataset.opened ?? ''}:${node.dataset.above ?? ''}` : ''
              const fresh = page !== '' && page !== asked
              asked = page
              return fresh
            }
            const scrolled = () => {
              if (wanted()) Queue.offerUnsafe(queue, TimelineMessage.ShowedEarlier())
              trimInside()
            }
            const stopWatch = scrollMotion.watch(box, moved => {
              if (!moved) return
              const cut = landedSinceRest && inside() && rowsExist()
              landedSinceRest = false
              if (cut) fillAtRest(true)
              else if (inside() && rowsExist()) trimInside()
              else fillAtRest(false)
            })
            // After the watch, so the first scroll of a gesture already counts as moving: a block cut in that very frame
            // sends Safari, which scrolls on its own thread, to the wrong end of the thread.
            box.addEventListener('scroll', scrolled, { passive: true })
            setSpace(capacity())
            known = columnHeight()
            lastAbove = node.dataset.above
            lastOpened = node.dataset.opened
            settleAnchor()
            report(pageEstimate(), false)
            return {
              stop: () => {
                stopWatch()
                beforeRowChange.delete(measuredBeforeChange)
                counted.disconnect()
                resizedColumn.disconnect()
                paned.disconnect()
                box.removeEventListener('scroll', scrolled)
              },
            }
          }),
          ({ stop }) => Effect.sync(stop),
        ),
      ),
      Effect.andThen(Effect.never),
    ),
  ),
)

/** The height the space below takes while the rows are measured, in pixels: more than a window of messages. */
const measuringRoom = 4_000_000

/** A row the space below is measured against, and how far above the column's end it starts and ends. */
interface Anchor {
  readonly row: Element
  readonly above: number
  readonly under: number
  /** It starts in the pane, so what grows inside it grows below its first line. */
  readonly starts: boolean
}

/** The height the page has to draw in: a phone's keyboard takes from it. */
const pageHeight = () => globalThis.visualViewport?.height ?? globalThis.innerHeight

/** How long the scroll rests before the space below is cut to its limit, in milliseconds: writing the offset ends a phone's glide. */
const restAfter = 200

/**
 * Called before a change of the timeline's rows is drawn: the mounted reserves measure their anchors while the rows they
 * count from still stand where they did. Anchors are measured here, before a change, never on each scroll event.
 */
const beforeRowChange = new Set<() => void>()
const measureBeforeRowChange = () => {
  for (const hook of beforeRowChange) hook()
}

/** How near the pane the space below may come before it is cut at once, in panes. */
const cutWithin = 2

/**
 * The grey rows after the last drawn one, for the newer messages a reader scrolled away from. The box scrolls from its end
 * (column-reverse), so rows that leave or come back below the reader would move everything they see: what they gave up or
 * took is measured, never estimated, and goes to this block or to the scroll offset before the browser paints.
 *
 * The measure: rows in the pane are the anchors, and whatever their distance to the column's end lost or gained as the
 * window changed (`data-later`) is what is made up for. While the reader scrolls away the block takes it all, so the glide
 * goes on. Once the scroll rests, or the block comes near the pane, it is cut to half a pane and the offset takes the rest:
 * a reader who throws the scroll back down meets the end of the words, never a screen of grey.
 */
export const LaterReserve = Mount.makeStream('TimelineLaterReserve', { args: { scroller: Schema.String } }, (node: HTMLElement, { scroller }) =>
  Stream.callback<typeof TimelineMessage.Type>(queue =>
    measuredFrame(node, () => undefined).pipe(
      Effect.andThen(
        Effect.acquireRelease(
          Effect.sync(() => {
            const box = node.ownerDocument.getElementById(scroller)
            const column = node.parentElement
            if (box === null || column === null) return { box: null, rested: () => undefined, stop: () => undefined }
            // Whether the browser anchors the box itself; Safari before 27 does not and `follow` keeps the anchor then.
            const browserAnchors = getComputedStyle(box).overflowAnchor === 'auto'
            let through = node.dataset.later
            let space = 0
            let anchors: ReadonlyArray<Anchor> = []
            /** Each drawn row's distance from the column's end, as `settle` last measured it: `follow` holds a row by it. */
            let remembered = new Map<Element, number>()
            /** The scroll offset the anchors were measured at. */
            let offset = box.scrollTop
            let asked = ''
            let gapValue = 0
            const gap = () => gapValue
            const measureGap = () => {
              gapValue = Number.parseFloat(getComputedStyle(column).rowGap) || 0
            }
            /** A sticky header moves against the scroll: hold the box that holds it, whose place follows the scroll. */
            const stableRow = (row: Element | undefined): Element | undefined => {
              if (row === undefined) return undefined
              return getComputedStyle(row).position === 'sticky' ? (row.parentElement ?? row) : row
            }
            /** The pane's and the page's height the offset was read at. */
            let pane = box.clientHeight
            let page = pageHeight()
            /** What stands below the column inside the scroller: a run card drawn under the messages sits here. */
            const beneath = () => box.getBoundingClientRect().bottom - box.scrollTop - column.getBoundingClientRect().bottom
            let below = beneath()
            const read = () => {
              offset = box.scrollTop
              pane = box.clientHeight
              page = pageHeight()
              below = beneath()
            }
            /**
             * What the message box gave the pane since, as it shrinks once a long draft is sent: the offset counts from the
             * pane's foot, so the text would move by as much. A page that itself changed, as when a phone's keyboard opens,
             * moves its text with its foot.
             */
            const grown = () => (page === pageHeight() ? box.clientHeight - pane : 0)
            const settle = () => {
              read()
              const shown = box.getBoundingClientRect()
              // The column's end, not the last row's: the thread's one line stands under the rows, or comes with the change.
              const end = column.getBoundingClientRect().bottom
              const starting = end - shown.top
              // A row that crosses the pane's top edge may gain or lose height out of sight, as a turn does once its start
              // is read: held by its top, it would move all the reader sees. Rows that start in the pane come first.
              anchors = [0, 0.5, 1]
                .flatMap(share => {
                  const row = stableRow(MessageWindow.rowAt(column, shown.top + share * shown.height))
                  if (row === undefined) return []
                  const { top, bottom } = row.getBoundingClientRect()
                  return [{ row, above: end - top, under: end - bottom, starts: end - top <= starting }]
                })
                .toSorted((one, other) => Number(one.above > starting) - Number(other.above > starting))
              if (!browserAnchors) {
                remembered = new Map<Element, number>()
                for (const row of column.querySelectorAll('[data-message-id]')) {
                  const stable = stableRow(row)
                  if (stable !== undefined) remembered.set(stable, end - stable.getBoundingClientRect().top)
                }
              }
            }
            const measuredBeforeChange = () => {
              if (!scrollMotion.isMoving()) settle()
            }
            beforeRowChange.add(measuredBeforeChange)
            /**
             * The one write that keeps the text in place: `by` counts from where the anchors were measured, never from the
             * offset now. Something that reads the layout while a page is drawn makes the browser follow the rows drawn so
             * far, and what it already made up for would be made up for twice. A subpixel remainder is the measure's own,
             * not a move: writing the offset would cut a phone's momentum.
             */
            const keep = (by: number) => {
              if (scrollMotion.isMoving()) return
              // What came to stand under the column since is not in `by`, which counts from the column's end.
              const to = offset + by + grown() - (beneath() - below)
              if (Math.abs(to - box.scrollTop) > 1) box.scrollTop = to
            }
            /**
             * What the rows under the reader gained or lost as a page landed above: that page tells more of the turns
             * below, so their rows change too. The anchor's own growth is above its end, where it moves nothing.
             */
            const hold = () => {
              if (scrollMotion.isMoving()) return
              const anchor = anchors.find(({ row }) => column.contains(row))
              // At the newest message the end itself is what stays in view, as an answer grows.
              if (anchor === undefined || offset > -1) return
              keep(anchor.under - (column.getBoundingClientRect().bottom - anchor.row.getBoundingClientRect().bottom))
            }
            /**
             * The browser follows a row that gets its height late (scroll anchoring); Safari before 27 does not. There the
             * anchor's top is kept, as the browser would, except at the newest message, whose end stays in view. It comes
             * before each measure outside a change of the rows: a height that came since the last one would be taken for the
             * place to keep.
             */
            const follow = () => {
              if (scrollMotion.isMoving()) return
              if (browserAnchors || box.scrollTop > -1) {
                read()
                return
              }
              if (box.scrollTop === offset) {
                const anchor = anchors.find(({ row }) => column.contains(row))
                if (anchor === undefined) read()
                else keep(anchor.above - (column.getBoundingClientRect().bottom - anchor.row.getBoundingClientRect().top))
                return
              }
              /**
               * The reader stands elsewhere than where `anchors` were taken, so those are rows they have passed, and a
               * height that came under them is not in the measure: keeping them would move the text by it. A row's distance
               * from the column's end survives the scroll, and `settle` remembers it for every drawn row, so the first drawn
               * row at or below the pane's top — the row the reader reads, since a row held by its top moves all that stands
               * under it — keeps the place it had. Only when no drawn row starts in the pane does the one crossing that edge
               * serve. `offset` takes the reader's place alone: `read` would drop what `grown` adds for a changed pane.
               */
              const shown = box.getBoundingClientRect()
              const end = column.getBoundingClientRect().bottom
              const drawn = [...remembered]
                .filter(([row]) => column.contains(row))
                .map(([row, distance]) => {
                  const { top, bottom } = row.getBoundingClientRect()
                  return { distance, top, bottom }
                })
              const held = drawn.find(({ top }) => top >= shown.top && top < shown.bottom) ?? drawn.find(({ bottom }) => bottom > shown.top)
              offset = box.scrollTop
              if (held !== undefined) keep(held.distance - (end - held.top))
              settle()
            }
            /**
             * A folded report or output whose whole text came takes its height at once, and `pin` keeps the distance to the
             * end: what grew under the first line in the pane is made up for here. The browser's own following counts, since
             * `keep` writes a place, not a step.
             */
            const rowsGrew = () => {
              const anchor = anchors.find(({ row, starts }) => starts && column.contains(row))
              if (anchor === undefined) return
              const by = anchor.above - (column.getBoundingClientRect().bottom - anchor.row.getBoundingClientRect().top)
              if (Math.abs(by) <= 1) return
              unanchored(box, () => keep(by))
              settle()
            }
            const limit = () => (node.dataset.later === undefined ? 0 : Math.max(laterRoom(box, node.dataset.below), gap() + 1))
            /** The block takes `wanted`, or no more than its limit (`cut`); the scroll offset takes what the block does not. */
            const resize = (wanted: number, cut: boolean) => {
              space = cut || node.dataset.later === undefined ? limit() : Math.max(wanted, limit())
              node.style.display = space > 0 ? '' : 'none'
              node.style.height = `${String(space > 0 ? space - gap() : 0)}px`
              keep(wanted - space)
            }
            const ask = (pane = box.getBoundingClientRect(), reserved = node.getBoundingClientRect()) => {
              if (space === 0 || reserved.top >= pane.bottom || reserved.bottom <= pane.top) {
                if (asked !== '' && space > 0) Queue.offerUnsafe(queue, TimelineMessage.LeftLater())
                asked = ''
                return
              }
              // The very end asks for the next page as well: a throw ends there on every page of the way down. The newest
              // message is the button's and the End key's.
              const key = `${node.dataset.opened ?? ''}:${through ?? ''}`
              if (key === asked) return
              asked = key
              Queue.offerUnsafe(queue, TimelineMessage.ShowedLater())
            }
            /** The reader's scroll has not rested yet. */
            let moving = false
            const cut = () => {
              if (scrollMotion.isMoving()) return
              if (space <= limit() + 1) return
              read()
              unanchored(box, () => resize(space, true))
              // The block is part of the column, so cutting it moved the column's end the anchors count from.
              settle()
            }
            const near = () => node.getBoundingClientRect().top < box.getBoundingClientRect().bottom + cutWithin * box.clientHeight
            const pressed = (event: KeyboardEvent) => {
              const editing = event.target instanceof HTMLElement && event.target.matches('input, textarea, [contenteditable="true"]')
              if (event.key === 'End' && through !== undefined && !editing) Queue.offerUnsafe(queue, TimelineMessage.ReturnedToNewest())
            }
            /**
             * A folded message the reader pressed open (a click, a touch or Enter or Space on the button): its row, and where the
             * row's top stood in the pane at the press. The text opens below that top, so the top is what the reader reads, and
             * the resize that draws the text brings it back, and a scroll forgets it.
             */
            let opening: { readonly row: Element; readonly top: number } | undefined
            const pressedOpen = (event: MouseEvent) => {
              const control = event.target instanceof Element ? event.target.closest('[data-part="message-lines"][aria-expanded="false"]') : null
              const row = control?.closest('[data-message-id]') ?? null
              if (row === null || !column.contains(row)) return
              opening = { row, top: row.getBoundingClientRect().top - box.getBoundingClientRect().top }
            }
            /** The rows after the last drawn one may be others than before. */
            const changed = () => {
              if (node.dataset.later === through) return
              if (scrollMotion.isMoving()) return
              through = node.dataset.later
              // The rows drawn may push the block out of the pane: the reader did not leave it (`LeftLater`).
              asked = ''
              measureGap()
              const anchor = anchors.find(({ row }) => column.contains(row))
              // The range must not be too short for the offset meanwhile: a block taller than any window, up to the layout
              // with the real height.
              unanchored(box, () => {
                if (anchor === undefined) {
                  read()
                  resize(0, true)
                } else {
                  node.style.display = ''
                  node.style.height = `${String(measuringRoom)}px`
                  const now = column.getBoundingClientRect().bottom - anchor.row.getBoundingClientRect().top
                  resize(anchor.above - (now - measuringRoom - gap()), !moving || near())
                }
                settle()
              })
              ask()
            }
            /**
             * A jump's message is put at its place in the change that draws it. Later, the reader would first see it
             * somewhere else, and lose what they scrolled meanwhile. The reveal reads `data-placed` and scrolls no more.
             */
            const jumped = () => {
              const to = node.dataset.jumpedTo
              if (to === node.dataset.placed) return
              const row = to === undefined ? undefined : column.querySelector(`[data-message-id="${CSS.escape(to)}"]`)
              if (row === null) return
              if (to === undefined) delete node.dataset.placed
              else node.dataset.placed = to
              if (row !== undefined) {
                ScrollPlace.sent(row)
                unanchored(box, () => {
                  row.scrollIntoView({ block: 'center' })
                  settle()
                })
              }
            }
            const scrolled = () => {
              // After a scroll the remembered top is no longer the place the reader reads.
              opening = undefined
              if (scrollMotion.isMoving()) return
              // Heights are fractions of a pixel, so a scroll to the end can rest one past it. Only at 0 does the browser
              // keep the end in view as the answer grows. A positive offset during iOS's rubber-banding is left alone
              // there; `rested` clamps it once the bounce ends.
              if (box.scrollTop > 0) box.scrollTop = 0
              moving = true
              follow()
              // In the frame of the scroll itself, before it is painted: one read of the layout, no anchors measured
              // (they move only with a change of the rows, where `settle` takes them).
              const pane = box.getBoundingClientRect()
              const reserved = node.getBoundingClientRect()
              if (reserved.top < pane.bottom + cutWithin * box.clientHeight) {
                cut()
                ask()
              } else ask(pane, reserved)
            }
            let first = MessageWindow.firstRow(column)
            const windowed = new MutationObserver(() => {
              if (scrollMotion.isMoving()) {
                jumped()
                return
              }
              changed()
              // A page landing above keeps the column's height, so no resize tells: without this the rows measured against
              // stay the old ones, and are gone when the window moves up. Its space is not given up yet, so unanchored: what
              // changed below the reader is made up for here.
              const now = MessageWindow.firstRow(column)
              const landed = first !== now
              first = now
              if (landed)
                unanchored(box, () => {
                  hold()
                  settle()
                })
              jumped()
              // Any row above may have grown, not only a page's. At the newest message there is nothing to keep, and no layout is asked.
              if (offset > -1) return
              rowsGrew()
              if (ScrollPlace.leaps()) ScrollPlace.pin(box)
            })
            windowed.observe(node, { attributes: true, attributeFilter: ['data-later', 'data-jumped-to'] })
            // Down to the boxes' rows: an older page of a turn already drawn lands inside its box.
            windowed.observe(column, { childList: true, subtree: true })
            const resized = new ResizeObserver(() => {
              if (scrollMotion.isMoving()) {
                opening = undefined
                return
              }
              // The opened text is drawn once the row is taller: the size change tells, since no row is added. The row's top is
              // measured as it is now (what the browser already made up for is in it) and the offset takes the difference.
              if (opening !== undefined) {
                const { row, top } = opening
                if (!column.contains(row)) opening = undefined
                else if (row.querySelector('[data-part="message-lines"][aria-expanded="true"]') !== null) {
                  opening = undefined
                  read()
                  keep(row.getBoundingClientRect().top - box.getBoundingClientRect().top - top)
                  settle()
                  return
                }
              }
              follow()
              settle()
            })
            resized.observe(column)
            resized.observe(box)
            measureGap()
            box.addEventListener('scroll', scrolled, { passive: true })
            box.addEventListener('keydown', pressed)
            column.addEventListener('click', pressedOpen, { capture: true })
            // A thread opened again on an older window: the messages after it are still to read.
            measureGap()
            if (through !== undefined) unanchored(box, () => resize(0, true))
            settle()
            jumped()
            const rested = () => {
              if (scrollMotion.isMoving()) return
              moving = false
              measureGap()
              // A fractional offset past the end is put back only now: during iOS rubber-banding a write stops the bounce.
              if (box.scrollTop > 0) box.scrollTop = 0
              follow()
              settle()
              cut()
              settle()
            }
            const stopWatch = scrollMotion.watch(box, moved => {
              if (!moved) return
              rested()
              Queue.offerUnsafe(queue, TimelineMessage.ScrollRested())
            })
            const stop = () => {
              stopWatch()
              beforeRowChange.delete(measuredBeforeChange)
              windowed.disconnect()
              resized.disconnect()
              box.removeEventListener('scroll', scrolled)
              box.removeEventListener('keydown', pressed)
              column.removeEventListener('click', pressedOpen, { capture: true })
            }
            return { box, rested, stop }
          }),
          ({ stop }) => Effect.sync(stop),
        ),
      ),
      Effect.flatMap(({ box, rested }) =>
        box === null
          ? Effect.void
          : Stream.fromEventListener<Event>(box, 'scroll', { passive: true }).pipe(
              Stream.debounce(restAfter),
              Stream.runForEach(() => Effect.sync(rested)),
            ),
      ),
      Effect.andThen(Effect.never),
    ),
  ),
)

/** Measure the unclipped paragraph, so folding its parent cannot change the measured number of lines. */
const wrappedLines = (root: HTMLElement) =>
  Stream.callback<typeof TimelineMessage.Type>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const counts = new Map<string, number>()
        const publish = () => Queue.offerUnsafe(queue, TimelineMessage.WrappedLines({ counts: Object.fromEntries(counts) }))
        const resize = new ResizeObserver(entries => {
          let changed = false
          for (const { target, contentRect } of entries) {
            const id = target.getAttribute('data-wrap-message')
            if (!id || !root.contains(target) || !contentRect.width) continue
            const lines = Math.round(contentRect.height / Number.parseFloat(getComputedStyle(target).lineHeight))
            if (lines > MessageLines.fold && counts.get(id) !== lines) {
              counts.set(id, lines)
              changed = true
            } else if (lines <= MessageLines.fold && counts.delete(id)) changed = true
          }
          if (changed) publish()
        })
        const selector = '[data-wrap-message]'
        const observe = (node: Element) => resize.observe(node)
        root.querySelectorAll(selector).forEach(observe)
        const rows = new MutationObserver(records => {
          let changed = false
          const removed = (node: Element) => {
            if (root.contains(node)) return
            resize.unobserve(node)
            if (counts.delete(node.getAttribute('data-wrap-message') ?? '')) changed = true
          }
          for (const record of records) {
            for (const node of record.removedNodes) {
              if (!(node instanceof Element)) continue
              if (node.matches(selector)) removed(node)
              node.querySelectorAll(selector).forEach(removed)
            }
            for (const node of record.addedNodes) {
              if (!(node instanceof Element) || !root.contains(node)) continue
              if (node.matches(selector)) observe(node)
              node.querySelectorAll(selector).forEach(observe)
            }
          }
          if (changed) publish()
        })
        rows.observe(root, { childList: true, subtree: true })
        return () => {
          rows.disconnect()
          resize.disconnect()
        }
      }),
      stop => Effect.sync(stop),
    ),
  )

/** One lifetime for paragraph measurements and the references' hover cards on this timeline. */
export const TimelineRoot = Mount.makeStream('TimelineRoot', { args: {} }, (root: HTMLElement) =>
  Stream.merge(
    wrappedLines(root),
    Stream.fromEffect(
      Effect.scoped(pageCode(() => import('@notrecode/threads/web/mention-card')).pipe(Effect.flatMap(cards => cards.bindMentionCards({ root })))),
    ).pipe(Stream.drain),
  ),
)

const statusWords = {
  running: 'Running',
  approval: 'Waiting for approval',
  done: 'Done',
  failed: 'Failed',
  refused: 'Refused',
  stopped: 'Stopped',
  interrupted: 'Interrupted',
  idle: 'Not run',
} satisfies Record.ReadonlyRecord<ToolRow['status'], string>

/**
 * The states a person has to notice say so in words beside the dot: a row waiting on their approval, a row that failed,
 * and a row whose turn was stopped before it answered. The other states keep the dot alone, with the word for screen
 * readers.
 */
const labelled = {
  idle: false,
  done: false,
  running: false,
  approval: true,
  failed: true,
  refused: true,
  stopped: true,
  interrupted: true,
} satisfies Record.ReadonlyRecord<ToolRow['status'], boolean>

/** A 14 px mask glyph of a group's head and lines: they load with the timeline, not with the page's own icons. */
const glyphBase = {
  display: 'inline-flex',
  flex: 'none',
  width: '14px',
  height: '14px',
  backgroundColor: 'currentColor',
  maskRepeat: 'no-repeat',
  maskPosition: 'center',
  maskSize: 'contain',
} as const

const glyphs = {
  /** DSH's process group: a list with checks (lucide `list-checks`). */
  listChecks: css.class(glyphBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M13 5h8'/%3E%3Cpath d='M13 12h8'/%3E%3Cpath d='M13 19h8'/%3E%3Cpath d='M3 17l2 2 4-4'/%3E%3Cpath d='M3 7l2 2 4-4'/%3E%3C/svg%3E")`,
    '[data-phone-header="project"] &': { display: 'none' },
  }),
  /** A step's thinking (lucide `lightbulb`): the Thought rows' glyph. */
  lightbulb: css.class(glyphBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5'/%3E%3Cpath d='M9 18h6'/%3E%3Cpath d='M10 22h4'/%3E%3C/svg%3E")`,
  }),
  /** What started a turn the person did not (lucide `send`): the Trigger rows' glyph, as dshfiles draws them. */
  send: css.class(glyphBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M14.5 21.7a.5.5 0 0 0 .9-.1l6.5-19a.5.5 0 0 0-.6-.6l-19 6.5a.5.5 0 0 0-.1.9l7.9 3.2a2 2 0 0 1 1.1 1.1z'/%3E%3Cpath d='m21.9 2.1-10.9 10.9'/%3E%3C/svg%3E")`,
  }),
  circleX: css.class(glyphBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='12' cy='12' r='9'/%3E%3Cpath d='M15 9l-6 6'/%3E%3Cpath d='M9 9l6 6'/%3E%3C/svg%3E")`,
  }),
}

/**
 * A process line is drawn at 24 px on every width and reaches the 44 px touch target through its hit area, not its
 * height (DSH's TurnProcessNodeView: `::after` 10 px past each edge): neighbours' areas overlap, the later one wins.
 */
const processLine = {
  minHeight: '24px',
  paddingBlock: 0,
  phone: { position: 'relative', '&::after': { content: '""', position: 'absolute', top: '-10px', bottom: '-10px', left: 0, right: 0 } },
} as const

/**
 * A meta item that draws on the message's edge (`data-meta-edge`, presence's reading stripe on a phone) is placed against
 * its turn, as `data-meta-pinned` keeps the meta line in view: the turn is its containing block only then.
 */
const metaEdgeHost = { '&:has([data-meta-edge])': { position: 'relative' } } as const

/** A fold's header line, closed or open: one quiet row, a chevron that turns when open. */
const foldLine = {
  display: 'flex',
  alignItems: 'center',
  gap: 1,
  ...processLine,
  marginLeft: '-1',
  paddingInline: 1,
  border: 0,
  borderRadius: 'sm',
  color: 'fg-muted',
  font: 'inherit',
  fontSize: 'sm',
  lineHeight: 'none',
  cursor: 'pointer',
  _hover: { backgroundColor: 'bg-hover', color: 'fg' },
  '& > [data-part="fold-chevron"]': {
    flex: 'none',
    width: '14px',
    height: '14px',
    color: 'fg-subtle',
    transitionProperty: 'transform',
    transitionDuration: 'fast',
  },
  '&[aria-expanded="true"] > [data-part="fold-chevron"]': { transform: 'rotate(90deg)' },
} as const

/**
 * A group's indent guide, before its side: a 1 px rule (2 px under a pointer) in the gutter a group's rows hang from, in
 * a band wide enough to press. It starts under the group's collapse control (a 24 px header) and runs to the group's end.
 */
const guideBand = {
  position: 'absolute',
  top: '24px',
  bottom: 0,
  width: '18px',
  margin: 0,
  padding: 0,
  border: 0,
  backgroundColor: 'transparent',
  cursor: 'pointer',
  zIndex: 1,
  '&::before': {
    content: '""',
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: '50%',
    width: '1px',
    marginLeft: '-0.5px',
    backgroundColor: 'border',
  },
  phone: { width: 'tap' },
} as const

const styles = {
  // `web.fontSize`, set on the thread panel: prose and code follow it, the meta lines keep their own fixed sizes. A phone
  // reads it at 15 px or more, DSH's phone prose step (dshfiles `--dshx-density-text-prose`).
  // dshfiles' rhythm (ChatView.module.css, owner 2026-12-11: ours read too airy): 12 px around a reply inside a turn,
  // 28 px above a person's message, so a new turn reads as one by its space alone.
  timeline: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    '& > [data-turn="user"]:not(:first-child)': { marginTop: 2 },
    $raw: { fontSize: 'var(--notre-conversation-text, 14px)' },
    phone: { minWidth: 0, overflowWrap: 'anywhere', $raw: { fontSize: 'max(var(--notre-conversation-text, 14px), 15px)' } },
    // `threads.phoneHeader: crumb` (t3code's phone): the prose keeps the thread's own size, as t3code's 14 px.
    '[data-phone] [data-phone-header="crumb"] &': { $raw: { fontSize: 'var(--notre-conversation-text, 14px)' } },
  }),
  author: css.class({ margin: 0, marginBottom: 0.25, color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium' }),
  // The author line with its face (M20 in the timeline): the face before the name, centred on the line.
  authorFaced: css.class({ display: 'flex', alignItems: 'center', gap: 1 }),
  /**
   * The author's face, 18 px: a person's circle in their profile colour with their first initial, an agent's square
   * corners; a picture sits over the initials inside a ring of the colour, as the presence faces draw it.
   */
  face: css.class({
    position: 'relative',
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '18px',
    height: '18px',
    borderRadius: 'full',
    overflow: 'hidden',
    fontSize: '3xs',
    fontWeight: 'semibold',
    lineHeight: 'none',
  }),
  faceAgent: css.class({ borderRadius: 'md' }),
  /**
   * "· with Lee" after the author (M41): the people who typed the message with them, in the line's own muted type. Their
   * faces follow the names, shown while the pointer is on the message and always on touch, where nothing hovers; kept
   * in the line when hidden, so showing them never moves it.
   */
  coauthors: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5, minWidth: 0 }),
  coauthorFaces: css.class({
    display: 'inline-flex',
    gap: 0.25,
    opacity: 0,
    transitionProperty: 'opacity',
    transitionDuration: 'fast',
    _groupHover: { opacity: 1 },
    touch: { opacity: 1 },
    phone: { opacity: 1 },
  }),
  coauthorFace: css.class({ width: '14px', height: '14px' }),
  /** An agent's glyph inside its 18 px square (M33): the tile's mark, scaled to the face. */
  faceGlyph: css.class({ width: '12px', height: '12px' }),
  faceColor: {
    cobalt: css.class({ backgroundColor: 'accent', color: 'bg' }),
    green: css.class({ backgroundColor: 'success', color: 'bg' }),
    ink: css.class({ backgroundColor: 'fg', color: 'bg' }),
  },
  facePhoto: css.class({
    position: 'absolute',
    top: '1.5px',
    left: '1.5px',
    width: 'calc(100% - 3px)',
    height: 'calc(100% - 3px)',
    borderRadius: 'full',
    objectFit: 'cover',
    pointerEvents: 'none',
    userSelect: 'none',
  }),
  chipState: css.class({
    flex: 'none',
    alignSelf: 'center',
    width: '6px',
    height: '6px',
    borderRadius: 'full',
    '&[data-thread-state="working"]': { backgroundColor: 'accent' },
    '&[data-thread-state="waiting"]': { backgroundColor: 'warning' },
    '&[data-thread-state="failed"]': { backgroundColor: 'danger' },
  }),
  mailHead: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.75, minWidth: 0 }),
  mailIcon: css.class({ flex: 'none', width: '14px', height: '14px' }),
  mailCount: css.class({ paddingInline: 0.75, borderRadius: 'sm', backgroundColor: 'bg-muted', color: 'fg', fontVariantNumeric: 'tabular-nums' }),
  // A message is yours by its right edge and a narrower measure than the answers (owner 2026-12-18: a 600 px cap left a
  // long message tall beside full-width answers, a full-width bubble was hard to tell apart and to read). A sidebar-wide
  // pane has no room to spare for the indent: the bubble's fill already marks it.
  turnUser: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-end',
    alignSelf: 'flex-end',
    maxWidth: 'min(85%, 880px)',
    paneTight: { maxWidth: '100%' },
    ...metaEdgeHost,
    // `web.replyMeta: hidden` on a wide screen (t3code's thread): the message's Copy row stands beside the bubble's foot,
    // to its left, instead of a line under it, so the turn under it starts 28 px closer. Beside, never under: it cannot
    // lie over the next message.
    '[data-reply-meta="hidden"] &': {
      '&:not([data-phone] *)': {
        position: 'relative',
        '& > [data-part="message-actions"]': { position: 'absolute', right: '100%', bottom: 0, marginTop: 0, marginRight: 0.5 },
      },
    },
  }),
  tintedBubble: css.class({ backgroundColor: 'accent-bubble', color: 'bubble-text' }),
  greyBubble: css.class({ backgroundColor: 'bg-muted' }),
  bubble: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    minWidth: 0,
    // The turn's width is definite: a mail's wide table would otherwise size the card past the turn's start edge.
    maxWidth: '100%',
    boxSizing: 'border-box',
    paddingBlock: 1,
    paddingInline: 1.75,
    borderRadius: 'xl',
    paneTight: { paddingInline: 1.25 },
  }),
  // A person's message a plugin draws (the answers they gave) takes their side and measure, and no bubble of its own.
  partMine: css.class({ alignSelf: 'flex-end', minWidth: 0, maxWidth: 'min(85%, 880px)', paneTight: { maxWidth: '100%' } }),
  // Another agent's mail steers the thread but is not the person's: the left side and a rule down its sender and body, the
  // way Slack and Telegram set off a forwarded message, keep the filled right-hand bubble for what the person wrote. The
  // rule is an edge, not a blockquote's hairline, so a quote inside an agent's answer never reads as a mail.
  turnMail: css.class({ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', minWidth: 0, ...metaEdgeHost }),
  mailRule: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    minWidth: 0,
    // The turn's width is definite: a wide table would otherwise size the card past the turn's end edge.
    maxWidth: '100%',
    boxSizing: 'border-box',
    paddingLeft: 1.5,
    borderLeftWidth: '2px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'field-edge',
  }),
  mailBody: css.class({ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }),
  bubbleText: css.class({ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
  /** A long message folded to its first lines (DSH's r10-img8): the last of them fade out above "Show all N lines". */
  foldedBubble: css.class({
    // `MessageLines.fold` lines: the stylesheet is extracted at build time, so the number is written out.
    maxHeight: '12lh',
    overflow: 'hidden',
    // A mask reads only the alpha: any opaque token draws the lines, and the last three fade to nothing.
    $raw: { maskImage: 'linear-gradient(to bottom, var(--notre-color-fg) calc(100% - 3lh), transparent)' },
  }),
  lines: css.class({
    minHeight: '24px',
    marginTop: 0.5,
    paddingInline: 0.75,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    font: 'inherit',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    phone: { minHeight: 'tap' },
  }),
  turnAgent: css.class({ minWidth: 0, ...metaEdgeHost }),
  quotes: css.class({ display: 'flex', flexDirection: 'column', gap: 1, margin: 0, padding: 0, listStyle: 'none' }),
  // DSH's annotation (r12-img1): the passage is a link back into the thread, in the accent after a quote mark, cut to
  // one line; the person's comment reads under it in the bubble's own text.
  quote: css.class({
    display: 'grid',
    gridTemplateColumns: 'auto minmax(0, 1fr)',
    columnGap: 0.75,
    rowGap: 0.25,
    boxSizing: 'border-box',
    width: '100%',
    padding: 0,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
    // A link back into the thread: the passage underlines under the pointer, so the quote lines up with the words below.
    _hover: { '& > [data-part="message-quote-text"]': { textDecoration: 'underline' } },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
    phone: { minHeight: 'tap' },
  }),
  quoteMark: css.class({ color: 'accent-ink', fontFamily: 'mono', fontSize: 'lg', lineHeight: 'none', transform: 'translateY(2px)' }),
  quoteText: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'accent-ink' }),
  quoteComment: css.class({ gridColumn: '2', color: 'fg', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
  // A comment on a file's lines (the Files panel's): `path:line` where the quote mark sits, then the code's first line.
  quoteFile: css.class({ color: 'fg-muted', fontFamily: 'mono', fontSize: 'xs', whiteSpace: 'nowrap', alignSelf: 'baseline' }),
  quoteCode: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: 'mono', fontSize: 'code' }),
  quoteStatic: css.class({ cursor: 'default' }),
  /** The blinking caret after the last block of an answer that is still streaming. */
  liveCaret: css.class({
    '& > :last-child::after': {
      content: '""',
      display: 'inline-block',
      width: '7px',
      height: '1em',
      marginLeft: 0.25,
      verticalAlign: '-0.15em',
      borderRadius: 'px',
      backgroundColor: 'fg-muted',
      animation: 'pulse 1s steps(2, start) infinite',
    },
  }),
  notice: css.class({ margin: 0, color: 'fg-subtle', fontSize: 'xs', textAlign: 'center' }),
  // ChatGPT's and Claude's model line under an answer: one quiet line, aligned with the prose it describes.
  // `web.replyMeta: hidden` takes the quiet lines under a reply away (t3code's replies end with their words).
  receipt: css.class({
    margin: 0,
    color: 'fg-subtle',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    '[data-reply-meta="hidden"] &': { display: 'none' },
  }),
  // DSH's process list (ReasoningRow, ToolRow; owner round 52): a turn's Thought, tool and group rows are one tight list
  // of 24 px lines 2 px apart (a 26 px pitch, DSH's "›_ Bash · Check stuck process 2s") on every width; prose keeps the
  // timeline's own gap from them.
  process: css.class({ '& + &': { marginTop: '-1.25' } }),
  /** DSH's 2 × 2 dot between a row's kind and what it did. */
  processSep: css.class({ flex: 'none', width: '2px', height: '2px', marginInline: 0.25, borderRadius: 'xs', backgroundColor: 'fg-subtle' }),
  toolHeadRow: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }),
  toolMeta: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    flex: 'none',
    marginLeft: 'auto',
    color: 'fg-subtle',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
  }),
  turnFooter: css.class({ color: 'fg-subtle', fontSize: 'xs', '[data-reply-meta="hidden"] &': { display: 'none' } }),
  toolHead: css.class({
    display: 'flex',
    // The trigger is the row's target, not its label's width: a short call still opens from anywhere the row has room,
    // and the plugin's meta sits beside it, outside the button (`flex: 1` leaves the button what the meta does not take).
    flex: '1',
    alignItems: 'center',
    gap: 1,
    minWidth: 0,
    maxWidth: '100%',
    ...processLine,
    marginLeft: '-1',
    paddingInline: 1,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    lineHeight: 'none',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    '& > [data-part="tool-icon"]': { width: '14px', height: '14px', color: 'fg-subtle' },
    '&[data-status="running"] > [data-part="tool-icon"]': { color: 'accent' },
    '&[data-status="failed"] > [data-part="tool-icon"]': { color: 'danger-ink' },
    '&[data-status="approval"] > [data-part="tool-icon"]': { color: 'warning-ink' },
    // A tool's own meta reads on from its title (dshfiles' "Send message · land-10x-i · Message delivered").
    '&[data-own-meta]': { flex: '0 1 auto' },
  }),
  /** A tool's own meta (`timeline.tool.meta:<tool>`), right after its title rather than at the row's end. */
  toolOwnMeta: css.class({ display: 'flex', alignItems: 'center', flex: '0 1 auto', minWidth: 0 }),
  /** The word a state that needs the person says, leading the row: the dot alone carries no meaning at a glance. */
  toolStatus: css.class({
    flex: 'none',
    fontWeight: 'medium',
    '&[data-status="failed"]': { color: 'danger-ink' },
    '&[data-status="approval"]': { color: 'warning-ink' },
    '&[data-status="refused"]': { color: 'fg-muted' },
    '&[data-status="stopped"]': { color: 'fg-muted' },
    '&[data-status="interrupted"]': { color: 'fg-muted' },
  }),
  toolName: css.class({ flex: 'none', color: 'fg' }),
  /** A title that is the call's own summary: it shortens, so the row's meta keeps its place beside it. */
  toolTitle: css.class({ flex: '0 1 auto', minWidth: 0, color: 'fg' }),
  toolArgs: css.class({ minWidth: 0, fontFamily: 'mono', fontSize: 'xs' }),
  toolResult: css.class({ flex: 'none', maxWidth: '40%', color: 'fg-subtle', fontSize: 'xs' }),
  toolBody: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    marginTop: 0.5,
    marginRight: 0,
    marginBottom: 1,
    $raw: { marginLeft: '3px' },
    paddingLeft: 2,
    borderLeftWidth: '1px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'border',
  }),
  toolPre: css.class({
    maxHeight: '320px',
    margin: 0,
    paddingBlock: 1,
    paddingInline: 1.25,
    overflow: 'auto',
    borderRadius: 'md',
    backgroundColor: 'bg-code',
    fontFamily: 'mono',
    fontSize: 'xs',
    lineHeight: 'tight',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
  }),
  toolError: css.class({ color: 'danger-ink' }),
  usedYes: css.class({ marginTop: 0.5, marginRight: 0, marginBottom: 1, marginLeft: 0, color: 'danger-ink', fontSize: 'sm', overflowWrap: 'anywhere' }),
  /** Under a message on its way: as high as the actions that take its place, so nothing moves when it is confirmed. */
  sending: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    flexWrap: 'wrap',
    gap: 0.5,
    minHeight: '28px',
    marginTop: 0.5,
    color: 'fg-subtle',
    fontSize: 'xs',
    phone: { minHeight: 'tap' },
  }),
  /** Most sends are confirmed within a second: what can be done with one comes in after that, in room it already has. */
  sendingActions: css.class({ display: 'flex', alignItems: 'center', animation: 'fade 150ms linear 1s backwards' }),
  /**
   * A steering message's line under its bubble: what it waits for, then a slot of one width at the bubble's edge that holds
   * the press or the word that takes its place. One line of one height in every state, so nothing moves under a pointer.
   * A phone has no hover to read a cut reason with, so there the line takes the column's whole width, not the bubble's.
   * Words with no tip to be read whole in (`data-whole`) take a second line where one is too short.
   */
  steerLine: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 0.5,
    minHeight: 'control-sm',
    maxWidth: '100%',
    marginTop: 0.25,
    phone: { minHeight: 'tap', maxWidth: 'calc(100vw - 76px)' },
    touch: { minHeight: 'tap' },
  }),
  /** What a queued message waits for, or why it did not go: cut with an ellipsis, whole in its tip. */
  steerDetail: css.class({
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: 'fg-muted',
    fontSize: '2xs',
    fontVariantNumeric: 'tabular-nums',
    '&[data-tone="refused"]': { color: 'danger-ink' },
    '[data-whole] > &': { whiteSpace: 'normal', textAlign: 'right', textWrap: 'balance' },
  }),
  steerSlot: css.class({ flex: 'none', display: 'flex', justifyContent: 'flex-end', minWidth: '60px', '&[data-none]': { minWidth: 0 } }),
  /** The word in the press's place, on the press's own inset and size. */
  steerWord: css.class({ paddingInline: 0.5, color: 'fg-subtle', fontSize: '2xs', '&[data-state="applied"]': { color: 'success-ink' } }),
  /**
   * The read-ahead mark above the oldest row (owner round 52: no "Show earlier messages" button): one pixel nobody sees,
   * which `ReachEdge` watches two screens ahead, so older pages arrive while the reader still scrolls through the last.
   */
  earlier: css.class({ height: '1px', flex: 'none', overflowAnchor: 'none' }),
  /**
   * The estimated height of the pages still to load, above the oldest drawn row. Never the browser's scroll anchor: it is
   * remeasured and resized as pages land, and anchoring on it would move the rows it stands for.
   */
  // `clip`, not `hidden`: a hidden overflow is a scroll box of its own, and the placeholder would stick to it, off screen.
  // `greyRoom` before it is measured: 160 px a message (`messageRoom`), at most 8 screens (`historyPanes`). Literals, because
  // the compiler reads no `${…}` in a style.
  historyReserve: css.class({ flex: 'none', overflowAnchor: 'none', overflow: 'clip', height: 'min(calc(var(--messages-above, 0) * 160px), 800vh)' }),
  /**
   * Slack's and Vercel's placeholder for history still arriving, filling the pane (owner, 2026-12-22: "scrolling too fast
   * still gives me a white screen"). It is as tall as its bars, or as the reserved height when that is shorter, and sticks to
   * the top of the pane: wherever the reader lands inside that height the pane holds a column of message-shaped bars
   * instead of an empty area (an author line, then two lines of an answer, per message).
   */
  earlierPlaceholder: css.class({
    // Never the browser's scroll anchor: anchoring on the bars would move the rows when the page replaces them.
    overflowAnchor: 'none',
    position: 'sticky',
    top: 0,
    maxHeight: '100%',
    boxSizing: 'border-box',
    display: 'grid',
    alignContent: 'start',
    gap: 2.5,
    paddingBlock: 2,
    overflow: 'hidden',
    pointerEvents: 'none',
    '& > div': { display: 'grid', gap: 0.75 },
    '& > div > span': { display: 'block', height: '10px', borderRadius: 'sm', backgroundColor: 'bg-hover' },
    '& > div > span:nth-child(1)': { width: '64px', height: '8px' },
    '& > div > span:nth-child(2)': { width: '72%' },
    '& > div > span:nth-child(3)': { width: '48%' },
  }),
  /** Sticks to the top of the pane over the grey rows, so it is read wherever in their space the reader stands. */
  pageLate: css.class({
    position: 'sticky',
    top: 0,
    zIndex: 1,
    overflowAnchor: 'none',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 2,
    minHeight: '44px',
    backgroundColor: 'bg',
    color: 'fg-muted',
    fontSize: 'sm',
    overflowWrap: 'anywhere',
  }),
  pageRetry: css.class({
    flex: 'none',
    minHeight: '44px',
    paddingInline: 2,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  }),
  // One row of equal-height tiles (DSH's): a picture is cropped to its tile, the gallery shows it whole.
  files: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 0.75,
    '[data-turn="user"] > &': { justifyContent: 'flex-end' },
  }),
  imageButton: css.class({
    display: 'block',
    padding: 0,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    cursor: 'zoom-in',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
  }),
  image: css.class({
    display: 'block',
    boxSizing: 'border-box',
    height: '72px',
    minWidth: '48px',
    maxWidth: '144px',
    borderRadius: 'md',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    objectFit: 'cover',
    backgroundColor: 'bg-raised',
  }),
  placeholder: css.class({ display: 'block', width: '96px', height: '72px', borderRadius: 'md', backgroundColor: 'bg-raised' }),
  /** A picture drawn where the text names it: inline, on the line's middle, a little smaller than the row's. */
  inlineImage: css.class({ display: 'inline-block', verticalAlign: 'middle', marginBlock: 0.5, marginInline: 0.25, '& img': { height: '56px' } }),
  chip: css.class({
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    boxSizing: 'border-box',
    maxWidth: '220px',
    minHeight: '36px',
    paddingBlock: 0.5,
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    fontSize: 'xs',
    color: 'fg-muted',
    phone: { minHeight: 'tap' },
  }),
  chipName: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'fg' }),
  /** An image a message names (DSH's r5-img2): link-coloured, a dotted underline, its glyph before the label. */
  imageRef: css.class({
    display: 'inline-flex',
    alignItems: 'baseline',
    gap: 0.5,
    color: 'accent-ink',
    textDecoration: 'underline',
    textDecorationStyle: 'dotted',
    textUnderlineOffset: '3px',
    cursor: 'zoom-in',
    '&[data-file-ref]': { cursor: 'pointer' },
    '&[data-broken]': { color: 'fg-muted', cursor: 'help' },
    '& code': { color: 'inherit' },
    '& > [data-part="image-ref-icon"]': { alignSelf: 'center', width: '14px', height: '14px' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px', borderRadius: 'xs' },
  }),
  /**
   * A picture or video an answer shows in place (`![alt](path)`), as DSH draws a reply's image: its own line, as wide as
   * the column allows and at most 420 px tall, rounded like a card's media, the whole picture (never cropped).
   */
  embed: css.class({
    display: 'block',
    width: 'fit-content',
    maxWidth: '100%',
    marginBlock: 1,
    padding: 0,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    cursor: 'zoom-in',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
  }),
  embedMedia: css.class({
    display: 'block',
    boxSizing: 'border-box',
    maxWidth: '100%',
    maxHeight: '420px',
    height: 'auto',
    borderRadius: 'md',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    backgroundColor: 'bg-muted',
    objectFit: 'contain',
  }),
  embedPending: css.class({
    display: 'grid',
    placeItems: 'center',
    boxSizing: 'border-box',
    width: 'min(320px, 100%)',
    height: '180px',
    marginBlock: 1,
    paddingInline: 2,
    borderRadius: 'md',
    backgroundColor: 'bg-muted',
    color: 'fg-subtle',
    fontSize: 'sm',
    textAlign: 'center',
  }),
  /** Why a picture the answer shows is not there, and what to do: one quiet block in place of the picture. */
  embedProblem: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    boxSizing: 'border-box',
    maxWidth: '100%',
    marginBlock: 1,
    paddingBlock: 1,
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'dashed',
    borderColor: 'border-strong',
    borderRadius: 'md',
    color: 'fg-muted',
    fontSize: 'sm',
    overflowWrap: 'anywhere',
  }),
  problemSteps: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    gap: 1,
    marginTop: 0.5,
    phone: { '& button': { minHeight: 'tap' } },
    touch: { '& button': { minHeight: 'tap' } },
  }),
  embedProblemName: css.class({ color: 'fg', fontFamily: 'mono', fontSize: 'xs' }),
  previewPositioner: css.class({ margin: 0, padding: 0, border: 0, backgroundColor: 'transparent', overflow: 'visible', outline: 'none' }),
  previewPopup: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.75,
    width: 'min(344px, 90vw)',
    padding: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'xl',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    outline: 'none',
  }),
  /**
   * One box for the read, the picture and the reason it could not be read: the card has its final size from its first
   * frame, so it is placed once instead of again when the picture decodes (an img has no size until then).
   */
  previewFrame: css.class({
    display: 'grid',
    placeItems: 'center',
    height: '240px',
    paddingInline: 2,
    overflow: 'hidden',
    borderRadius: 'md',
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
    fontSize: 'sm',
    textAlign: 'center',
  }),
  previewProblem: css.class({ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 0.5 }),
  previewImage: css.class({ display: 'block', width: '100%', height: '100%', objectFit: 'contain' }),
  /** Asked for and not drawn yet: out of the way of the words that say so. */
  previewWaiting: css.class({ position: 'absolute', width: '1px', height: '1px', opacity: 0 }),
  previewName: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  chipMeta: css.class({ flex: 'none', whiteSpace: 'nowrap' }),
  /** Under a message: its time and Copy, quiet until the message is hovered or focused (always on touch and the last answer). */
  actions: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    minHeight: '24px',
    marginTop: 0.5,
    color: 'fg-subtle',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    opacity: 0,
    transitionProperty: 'opacity',
    transitionDuration: 'fast',
    _groupHover: { opacity: 1 },
    // A slot item that must stay readable without hover (a count of open comments) marks itself `data-meta-pinned`.
    '&:focus-within, &[data-last="true"], &:has([aria-expanded="true"]), &:has([data-meta-pinned])': { opacity: 1 },
    // On a phone under the project or crumb header, a message's time and Copy take no height until the message is touched,
    // focused or holds its keyboard (an open menu), and the newest answer keeps them; focus reveals them in place, so
    // Tab still reaches Copy and the ⋯.
    ':is([data-phone-header="project"], [data-phone-header="crumb"]) &': { opacity: 0, minHeight: 0, maxHeight: 0, marginTop: 0, overflow: 'hidden' },
    ':is([data-phone-header="project"], [data-phone-header="crumb"]) &:focus-within, :is([data-phone-header="project"], [data-phone-header="crumb"]) &[data-last="true"], :is([data-phone-header="project"], [data-phone-header="crumb"]) &:active, :is([data-phone-header="project"], [data-phone-header="crumb"]) &:has([aria-expanded="true"]), :is([data-phone-header="project"], [data-phone-header="crumb"]) &:has([data-meta-pinned]), :is([data-phone-header="project"], [data-phone-header="crumb"]) [data-turn]:is(:active, :focus-within) &':
      {
        opacity: 1,
        minHeight: '24px',
        maxHeight: 'none',
        marginTop: 0.5,
        overflow: 'visible',
      },
    // A slot item that belongs at the row's right end (a reading mark, `data-meta-end`) goes last, at the right on either side.
    '[data-turn="user"] > &': { justifyContent: 'flex-end', '& > :has([data-meta-end])': { marginLeft: 0 } },
    '& > :has([data-meta-end])': { order: 1, marginLeft: 'auto' },
    // `web.replyMeta: hidden` on a wide screen: the newest answer's Copy waits for the hover too, as every other message's
    // does (t3code's replies end with their words).
    // A touch screen has no hover to wait for, so the rule rides the `hoverable` media.
    hoverable: {
      '[data-reply-meta="hidden"] [data-turn]:not(:hover) &': {
        '&[data-last="true"]:not(:focus-within, :has([aria-expanded="true"]), :has([data-meta-pinned]))': {
          opacity: 0,
          phone: { opacity: 1 },
        },
      },
    },
    // `web.replyMeta: hidden` on a phone: an answer's row lines up under its words, as t3code's does. The 44 px target
    // centres a 16 px icon 14 px in; pulled back 8 px, the icon starts 6 px after the text's edge, t3code's inset.
    '[data-reply-meta="hidden"] [data-turn="agent"] > &': { phone: { $raw: { marginLeft: '-8px' } } },
    // Every message's row keeps its own line under the message, shown or not: a row hung in the gap below (dshfiles'
    // zero-height tail) lay over the next message's first line whenever that line reached the row's edge (owner
    // 2026-12-14, after 2026-12-12's two narrower hangs), and hovering must never move the rows under the pointer.
    touch: { opacity: 1 },
    phone: { opacity: 1 },
  }),
  // A message's ⋯ menu, as the tab menu draws its own (DSH's popover: small radius, quiet border).
  menuPositioner: css.class({
    margin: 0,
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    overflow: 'visible',
    zIndex: 30,
    '&:not([style*="--anchor-width"])': { opacity: 0, pointerEvents: 'none' },
  }),
  menuPopup: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 'px',
    minWidth: '200px',
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    outline: 'none',
  }),
  menuEntry: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.25,
    minHeight: '32px',
    paddingInline: 1.25,
    borderRadius: 'md',
    fontSize: 'sm',
    cursor: 'pointer',
    userSelect: 'none',
    outline: 'none',
    '&[data-highlighted]': { backgroundColor: 'bg-hover' },
    phone: { minHeight: 'tap' },
  }),
  menuLabel: css.class({ flex: 1, minWidth: 0 }),
  // A linked file a plugin opens: code, in the link colour, underlined on hover, as VS Code's terminal draws a path.
  // The name is part of the sentence, so a selection holds it although a button's label is not content: a quote or a copy
  // of the passage named no file.
  pathOpen: css.class({
    userSelect: 'text',
    $raw: { WebkitUserSelect: 'text' },
    borderWidth: 0,
    color: 'accent-ink',
    lineHeight: 'inherit',
    cursor: 'pointer',
    textUnderlineOffset: '2px',
    _hover: { textDecoration: 'underline' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
  }),
  // `web.pathLinks: plain`: t3code's file link, coloured text in the prose's own face after a small file icon, no chip.
  pathPlain: css.class({
    '[data-path-links="plain"] &': { $raw: { backgroundColor: 'transparent', fontFamily: 'inherit', fontSize: 'inherit', paddingInline: '0' } },
  }),
  pathIcon: css.class({
    'html:not([data-path-links="plain"]) &': { display: 'none' },
    '[data-path-links="plain"] &': { width: '12px', height: '12px', $raw: { marginRight: '3px' }, verticalAlign: '-1px', display: 'inline-block' },
  }),
  pathTab: css.class({ overflowWrap: 'anywhere' }),
  // The room Copy link takes at the end of a path. It is part of the line's text and the button is laid over it: a line
  // breaks on either side of a button, which left the icon, or the comma after it, alone on the next line.
  // It ends where the icon does, so the punctuation follows the icon and not the button's own margin.
  pathCopySlot: css.class({ position: 'relative', paddingRight: 2.5 }),
  pathCopy: css.class({
    position: 'absolute',
    top: '50%',
    right: 0,
    transform: 'translateY(-50%)',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    padding: 0,
    width: '24px',
    height: '24px',
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    cursor: 'pointer',
    _hover: { color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    // A finger's target reaches past the line without spreading it; the icon stays where the line leaves room for it.
    phone: { width: 'tap', height: 'tap', right: '-10px', paddingRight: 1.25 },
  }),
  action: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    minHeight: '28px',
    paddingInline: 0.75,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    font: 'inherit',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    phone: { minHeight: 'tap', minWidth: 'tap', justifyContent: 'center' },
  }),
  divider: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.5,
    margin: 0,
    color: 'fg-subtle',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    '&::before, &::after': { content: '""', flex: 1, height: '1px', backgroundColor: 'border' },
    // `web.timeDividers: hidden` (t3code's thread): no day-and-time line between the messages.
    '[data-time-dividers="hidden"] &': { '&[data-part="divider"]': { display: 'none' } },
  }),
  /** The one rule that parts two threads, not two times: it reads before the quiet ones around it. */
  sideStart: css.class({ color: 'fg', fontWeight: 'medium', '&::before, &::after': { backgroundColor: 'border-strong' } }),
  // The divider in the accent: where the reader stopped reading, not a time.
  since: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.5,
    margin: 0,
    color: 'accent',
    fontSize: 'xs',
    fontWeight: 'medium',
    '&::before, &::after': { content: '""', flex: 1, height: '1px', backgroundColor: 'accent' },
  }),
  // DSH's working line: its word sweeps while the turn runs (a static tint under reduced motion). The turn live view's
  // items flow on the same line when they fit (a thread's running processes, subagents, test runs), and a plugin's card
  // list takes a line of its own under it.
  // The row scrolls away with the text (owner 2026-12-22, RM-2): nothing in the messages is pinned over the composer.
  working: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    gap: 1,
    minWidth: 0,
    margin: 0,
    color: 'fg-muted',
    fontSize: 'xs',
  }),
  // The line's place under the last message, held whether it has something to say or not: opencode's lane, so a line
  // that comes or goes never moves the text. It sticks to the scroller's foot, the top of the stack over the message box,
  // and stands over the messages that scroll behind it (owner 2026-12-31: "collé" above the queue, over the text).
  lane: css.class({
    position: 'sticky',
    bottom: 0,
    zIndex: 3,
    boxSizing: 'content-box',
    height: '32px',
    paddingBottom: 0.75,
    // Its foot under the line is filled too: no word of the messages shows between it and the stack.
    '&:has(> [data-part="thread-line"])': { backgroundColor: 'bg' },
    phone: { height: 'tap' },
    // An empty line takes no room, nor the timeline's gap above it: at rest the newest answer's actions sit on the
    // composer's row instead of a blank line above it (owner 2026-12-29).
    '&:has(> [hidden]:only-child)': { height: 0, paddingBottom: 0, marginTop: -1.5 },
    // The open over-page phone bar lifts the message box 24 px (`timelineColumn`): the line rides above it too.
    'body:has(#phone-nav[data-phone-bar-over]) [data-phone] &': { bottom: '24px' },
  }),
  /** A turn that has not started, in the reading colour: it is the one thing the thread has to say now. */
  inLine: css.class({ minWidth: 0, margin: 0, color: 'fg', fontSize: 'sm', fontWeight: 'medium' }),
  turnLive: css.class({
    display: 'contents',
    '& > [data-slot-item="agent-loop.turn-work"]': { display: 'contents' },
  }),
  workingLabel: css.class({ flex: 'none', color: 'fg' }),
  workingClock: css.class({ flex: 'none', color: 'fg-subtle', fontVariantNumeric: 'tabular-nums' }),
  workingThought: css.class({ minWidth: 0, color: 'fg-subtle', fontStyle: 'italic' }),
  /** The call a long-running turn is in, beside its clock: quiet, whole words until the row runs out. */
  workingTool: css.class({ minWidth: 0, color: 'fg-muted' }),
  /** The fold and thought rows: one quiet line, a chevron that turns when open. */
  /** A group's box, so its indent guide can span the rows it holds. */
  group: css.class({ position: 'relative' }),
  /**
   * A group's indent guide (GitHub's review-thread line, VS Code's indent guide): one quiet 1 px rule from the group's
   * collapse control down through the rows it folds, so the rows that belong to the group read as one block, and pressing
   * the line folds the group where the reading is. The band is 18 px around the line under a pointer and 44 px on a phone
   * while the drawn line stays 1 px; hover widens it to 2 px. The button takes no tab stop and is hidden from a reader:
   * the group's own control stays the one keyboard path (and the one screen-reader path).
   */
  groupGuide: css.class({
    ...guideBand,
    left: '-2px',
    // A pointer widens the drawn rule; a tap on a phone must not, so it rides the `hoverable` media (a condition key
    // cannot reach a pseudo-element: `_hover` composes `&::before` into `::before:is(:hover)`, which never matches).
    hoverable: { '&:hover::before': { width: '2px', marginLeft: -1, backgroundColor: 'border-strong' } },
    phone: { ...guideBand.phone, left: '-15px' },
  }),
  /** A turn's work in one box, spaced as the rows around it are: a sticky header is held in it, so it lets go once the turn scrolls past. */
  workBox: css.class({ display: 'flex', flexDirection: 'column', gap: 'inherit', minWidth: 0 }),
  /** The box of an open turn. */
  foldGroup: css.class({
    // The turn's line runs down the gutter its rows' glyphs sit in: the agent's words between those rows start where the
    // rows' labels nearly do, so the line never strikes through their first letters (owner 2026-12-11).
    '& > [data-turn="agent"]': { paddingLeft: 2.5 },
  }),
  foldActions: css.class({ display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap' }),
  foldSticky: css.class({ position: 'sticky', top: 0, zIndex: 1, backgroundColor: 'bg' }),
  // The `ruled` work row (t3code's) folds one turn at a time: no Expand all beside it.
  foldAll: css.class({ ...foldLine, backgroundColor: 'transparent', whiteSpace: 'nowrap', '[data-work-row="ruled"] &': { display: 'none' } }),
  /** The row after an open turn's work: folds it back in one press, where the reading ended. */
  foldCollapse: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    alignSelf: 'flex-start',
    minHeight: '28px',
    marginLeft: '-1',
    paddingBlock: 0.25,
    paddingInline: 1,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    '& > [data-part="fold-chevron"]': { transform: 'rotate(-90deg)' },
    phone: { minHeight: 'tap' },
  }),
  foldHead: css.class({
    ...foldLine,
    alignSelf: 'flex-start',
    backgroundColor: 'transparent',
    // t3code's head: "Worked for 0s ⌄", the chevron after the words.
    '[data-work-summary="actions"] &': { '& > [data-part="fold-chevron"]': { order: 1, transform: 'rotate(90deg)' } },
    // The `ruled` work row (`web.workRow`): across the column, its end time at the end and a line under it, t3code's.
    '[data-work-row="ruled"] &': {
      alignSelf: 'stretch',
      flex: 1,
      color: 'fg',
      position: 'relative',
      marginLeft: 0,
      // t3code's `pt-1 pb-2 pe-0.5`, its words 3 px in from the column's edge.
      $raw: { paddingTop: '4px', paddingBottom: '8px', paddingLeft: '3px', paddingRight: '2px' },
      borderRadius: 0,
      _hover: { backgroundColor: 'transparent' },
      '& > [data-part="fold-end"]': { order: 2 },
      // t3code's `border-border/60`: the line under the row, fainter than a border.
      '&::after': {
        content: '""',
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: 0,
        height: '1px',
        backgroundColor: 'border',
        opacity: 0.6,
        pointerEvents: 'none',
      },
    },
  }),
  /** The turn's end time, shown only by the `ruled` work row (`web.workRow`), at the row's end. */
  foldEnd: css.class({
    display: 'none',
    marginLeft: 'auto',
    paddingLeft: 2,
    color: 'fg-subtle',
    fontSize: 'xs',
    '[data-work-row="ruled"] &': { display: 'inline' },
  }),
  /** The head's call count; the `actions` work summary says it on the line under the head instead. */
  foldCalls: css.class({ whiteSpace: 'pre', '[data-work-summary="actions"] &': { display: 'none' } }),
  /** The closed turn's "Read 1 file and ran 1 command" line (t3code), shown only with the `actions` work summary. */
  foldSummary: css.class({
    display: 'none',
    alignItems: 'center',
    gap: 1,
    minWidth: 0,
    maxWidth: '100%',
    ...processLine,
    paddingInline: 1,
    color: 'fg-muted',
    fontSize: 'sm',
    '& > [aria-hidden]': { flex: 'none', width: '14px', height: '14px', color: 'fg-subtle' },
    '[data-work-summary="actions"] &': { display: 'flex' },
  }),
  /** A Thought row is a process line like a tool row: its glyph, "Thought", and the thinking's first line. */
  thoughtHead: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minWidth: 0,
    maxWidth: '100%',
    ...processLine,
    marginLeft: '-1',
    paddingInline: 1,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    lineHeight: 'none',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    '& > [data-part="thought-icon"]': { color: 'fg-subtle' },
  }),
  thoughtLine: css.class({ minWidth: 0, color: 'fg-subtle' }),
  /**
   * A turn's trigger opens the turn after another one: the air above it is what splits the two, the 28 px a person's
   * message gets (the timeline's 12 px gap plus this), not more (owner 2026-12-14: too much white space).
   */
  trigger: css.class({
    marginTop: 2,
    // dshfiles' ⌄ closed and ⌃ open, after the time.
    '& [data-part="fold-chevron"]': {
      flex: 'none',
      width: '14px',
      height: '14px',
      color: 'fg-subtle',
      transform: 'rotate(90deg)',
      transitionProperty: 'transform',
      transitionDuration: 'fast',
    },
    '& [aria-expanded="true"] > [data-part="fold-chevron"]': { transform: 'rotate(-90deg)' },
  }),
  triggerLead: css.class({ margin: 0, color: 'fg-subtle' }),
  triggerText: css.class({ margin: 0, marginTop: 1, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
  // A fold's counts never wrap and never shrink: the words beside them give way, with the row's own ellipsis.
  foldRefused: css.class({ flex: 'none', whiteSpace: 'nowrap', '&::before': { content: '"· "', color: 'fg-subtle' } }),
  foldFailed: css.class({ flex: 'none', whiteSpace: 'nowrap', color: 'danger-ink', '&::before': { content: '"· "', color: 'fg-subtle' } }),
  /** DSH's group head: quiet, its words underlined (r11-img3), the same height as a tool row. */
  callsHead: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    alignSelf: 'flex-start',
    maxWidth: '100%',
    ...processLine,
    marginLeft: '-1',
    paddingInline: 1,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    lineHeight: 'none',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg', '& > [data-part="calls-label"]': { textDecoration: 'underline' } },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    '&:focus-visible > [data-part="calls-label"]': { textDecoration: 'underline' },
    '& > [data-part="calls-icon"], & > [data-part="calls-chevron"]': { color: 'fg-subtle' },
    '&[data-status="running"] > [data-part="calls-icon"], &[data-status="running"] > [data-part="calls-chevron"]': { color: 'accent' },
    '&[aria-expanded="true"] > [data-part="calls-chevron"]': { transform: 'rotate(90deg)' },
  }),
  callsChevron: css.class({
    display: 'none',
    flex: 'none',
    width: '16px',
    height: '16px',
    backgroundColor: 'currentColor',
    maskRepeat: 'no-repeat',
    maskPosition: 'center',
    maskSize: 'contain',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M9 6l6 6-6 6'/%3E%3C/svg%3E")`,
    transitionProperty: 'transform',
    transitionDuration: 'fast',
    '[data-phone-header="project"] &': { display: 'inline-flex' },
  }),
  callsLabel: css.class({
    textDecoration: 'underline',
    textDecorationColor: 'border-strong',
    textUnderlineOffset: '3px',
    // Under a phone's project header the tool line is quiet at rest; `callsHead` underlines it on hover or keyboard focus.
    '[data-phone-header="project"] &': { textDecoration: 'none' },
  }),
  /** The running call the head names, in mono like a call line; the head stays one line, so a long command is cut. */
  callsRunning: css.class({ minWidth: 0, fontFamily: 'mono', fontSize: 'xs', color: 'fg' }),
  callsDone: css.class({ flex: 'none', whiteSpace: 'nowrap', '&::before': { content: '"· "', color: 'fg-subtle' } }),
  /** Open, the calls sit under the label, past the icon: DSH's indented list, no rule of its own. */
  callsBody: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    margin: 0,
    marginTop: 0.25,
    padding: 0,
    paddingLeft: 2.5,
    listStyle: 'none',
  }),
  callLine: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    minWidth: 0,
    ...processLine,
    paddingInline: 1,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    '& > [data-part="call-icon"]': { width: '14px', height: '14px', color: 'fg-subtle' },
    '&[data-status="failed"] > [data-part="call-icon"]': { color: 'danger-ink' },
  }),
  callText: css.class({ minWidth: 0, fontFamily: 'mono', fontSize: 'xs' }),
  callKind: css.class({ flex: 'none', color: 'fg', fontSize: 'sm' }),
  callTitle: css.class({ flex: '0 1 auto', minWidth: 0, color: 'fg', fontSize: 'sm' }),
  callFailed: css.class({ flex: 'none', minWidth: 0, maxWidth: '55%', color: 'danger-ink', fontSize: 'xs', fontWeight: 'medium' }),
  rest: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs' }),
  thoughtBody: css.class({
    margin: 0,
    marginLeft: 0.5,
    paddingLeft: 2,
    borderLeftWidth: '1px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'border',
    color: 'fg-muted',
    fontSize: 'sm',
    whiteSpace: 'pre-wrap',
  }),
  /**
   * A compaction's summary, laid out as meeting notes (`plans/work/thread-notes-layout.md`): one quiet column under the
   * row that names it, a heading per section and one line per point. It takes the same left rule as a thought's body, so
   * the notes read as a note about the thread rather than as a message in it.
   */
  summary: css.class({ display: 'flex', flexDirection: 'column', gap: 2, fontSize: 'sm', phone: { gap: 0.5 } }),
  /** The notes under the row: the rule on the left is theirs, so a folded summary leaves no stub of it behind. */
  summaryBody: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    marginLeft: 0.5,
    paddingLeft: 2,
    borderLeftWidth: '1px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'border',
    phone: { gap: 0.5, paddingLeft: 1.25 },
  }),
  summaryHead: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minWidth: 0,
    alignSelf: 'flex-start',
    marginLeft: '-1',
    paddingInline: 1,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    lineHeight: 'none',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    '& [data-part="fold-chevron"]': { flex: 'none', width: '14px', height: '14px', color: 'fg-subtle', transform: 'rotate(90deg)' },
    '&[aria-expanded="true"] > [data-part="fold-chevron"]': { transform: 'rotate(-90deg)' },
    // A phone's row is a grid of two columns and two rows: chevron and title, then the counts under the title. The row
    // stays one 44 px target.
    phone: { display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr)', alignItems: 'center', rowGap: 0, lineHeight: 'normal' },
  }),
  /**
   * The counts on the row. On a phone they take a second line of their own, in the title's column of the row's grid, at the
   * normal line height: squeezing them beside the title split "3 follow-ups" across two lines that nearly touched (owner,
   * on the folded phone row).
   */
  summaryCounts: css.class({
    minWidth: 0,
    color: 'fg-subtle',
    fontSize: 'xs',
    whiteSpace: 'nowrap',
    phone: { gridColumn: '2', lineHeight: 'normal', whiteSpace: 'normal' },
  }),
  /** One count, number and word together, so a line never ends between them. */
  summaryCount: css.class({ whiteSpace: 'nowrap' }),
  /** On a phone the notes hold together: no gap between points, and less between the three groups (the owner's "so much
   * of the screen space"). A point keeps its 44 px target, so two targets meet but never overlap. */
  summarySection: css.class({ display: 'flex', flexDirection: 'column', gap: 1, phone: { gap: 0 } }),
  summaryTitle: css.class({ margin: 0, color: 'fg', fontSize: 'xs', fontWeight: 'medium' }),
  /**
   * The points, with the kit's own list bullet (markdown's prose list: a native marker, quiet, in the margin) and a hanging
   * indent, so a point's second line starts under its first word rather than under the bullet. The bullet is what says
   * where a point ends, which the gaps alone did not (peer review, the phone's four-line paragraph).
   */
  summaryPoints: css.class({
    margin: 0,
    padding: 0,
    listStyle: 'none',
    '& li + li': { marginTop: 1, phone: { marginTop: 0 } },
  }),
  summaryPoint: css.class({ margin: 0, overflowWrap: 'anywhere', color: 'fg-muted' }),
  /**
   * What a point's words sit in, pressed or not. Its words start 12 px in, and the bullet pulls itself back by those 12 px,
   * so the bullet's left edge is on the heading's left edge and a wrapped line starts under the first word (peer review:
   * the bullets sat glued to the note's rule, and the dots were off the heading's edge).
   */
  summaryPointBox: css.class({
    display: 'block',
    width: '100%',
    margin: 0,
    border: 0,
    padding: 0,
    paddingLeft: 1.5,
    font: 'inherit',
    textAlign: 'left',
    color: 'inherit',
    overflowWrap: 'anywhere',
    phone: { paddingBlock: 0.5 },
  }),
  /** The bullet: a 4 px dot pulled 12 px back onto the heading's edge, then 8 px of air, on the line's middle. */
  summaryBullet: css.class({
    display: 'inline-block',
    width: '4px',
    height: '4px',
    marginLeft: -1.5,
    marginRight: 1,
    borderRadius: 'full',
    backgroundColor: 'fg-subtle',
    verticalAlign: 'middle',
  }),
  /**
   * A point that names its message: the whole line is the press, and it reads as one until the pointer is on it. The layout
   * and the phone's 4 px of air belong to `summaryPointBox`, so a point with a message and one without sit identically;
   * the box is border-box, so a one-line point still measures 44 px with its padding taken out of the target.
   */
  summaryLink: css.class({
    boxSizing: 'border-box',
    backgroundColor: 'transparent',
    textDecorationLine: 'underline',
    textDecorationStyle: 'dotted',
    textDecorationColor: 'fg-subtle',
    textUnderlineOffset: '2px',
    cursor: 'pointer',
    _hover: { color: 'fg', textDecorationStyle: 'solid' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
  }),
}

/** `@Image2` as the composer writes it, what a sent picture's `imageRef` names: captured, so `split` keeps it. */
const imageRefPiece = /(@Image\d+)\b/u
const imageRefPattern = /@Image\d+\b/gu

const ShellCall = Schema.Struct({ command: Schema.NonEmptyString, description: Schema.optionalKey(Schema.String) })
const decodeShellCall = Schema.decodeUnknownOption(ShellCall)

/** A call of a tool that runs commands ("Ran 3 commands"): its command line, drawn as one (`CommandLines`). */
const commandOf = (view: ToolView | undefined, input: Schema.Json) =>
  view?.activity?.verb === 'Ran' ? Option.getOrUndefined(decodeShellCall(input)) : undefined

/** A thought's first non-empty line: what its collapsed row says (DSH's reasoning summary). */
const firstLine = (text: string): string =>
  text
    .split('\n')
    .map(line => line.trim())
    .find(line => line !== '') ?? ''

/** A divider names the day too, even today: "Today 21:40". */
const dividerOf = (at: number, now: number): string => {
  const clock = TextKit.clock({ at, now })
  return /^\d/u.test(clock) ? `Today ${clock}` : clock
}

/**
 * The image preview card: the image it shows, the file name it is written under (a copy the message carries loads from an
 * `artifact:` uri, which names nothing), whether it is open and the trigger it is placed against.
 */
const Preview = Schema.Struct({
  uri: Schema.String,
  name: Schema.String,
  open: Schema.Boolean,
  trigger: Schema.NullOr(Schema.String),
  /** The address the card's picture was last drawn from: until it is the current one, the card says it is reading. */
  drawn: Schema.String,
  /** Where the mouse left the open card's link, while it may be on its way to the card; `null` otherwise. */
  from: LeftAt,
  /** The other link that mouse is over: its picture shows once the mouse stops there or gives up on the card. */
  crossed: Schema.NullOr(Schema.Struct({ uri: Schema.String, name: Schema.String, trigger: Schema.String })),
})

const TimelineModel = Schema.Struct({
  wrapped: Schema.Record(Schema.String, Schema.Number),
  facts: TimelineFacts,
  now: Schema.Number,
  copied: Schema.String,
  /** The row whose Copy waits for the rest of its message, by key; `''` for none. */
  copying: Schema.String,
  /** The message whose ⋯ menu is open, by its row key; `''` for none. */
  menu: Schema.String,
  /** `web.answerActions`: the icons under an answer, in order (`copy`, `time`, `more`, `<plugin>/<id>`); empty keeps Copy, ⋯ and the time. */
  answerActions: Schema.Array(Schema.String),
  registry: Schema.Number,
  /** The presses under way on the page, by `commandPresses.of` (`command-presses.ts`). */
  presses: Schema.Array(Schema.String),
  preview: Preview,
  /** What each reference the person's messages name turned out to be, by `MentionChips.key`. */
  mentionLabels: MentionLabels,
  /** What each thread a chip names is doing (`idle`, `working`, `waiting`, `failed`), by its resolved id; `''` unknown. */
  threadStates: Schema.Record(Schema.String, Schema.String),
  /** Each anchored answer's files at its revision, by message id (`vcs.paths`). */
  anchors: Schema.Record(Schema.String, AnchorRead),
  sinceFacts: SinceRead,
  /**
   * Answers that change how drawn rows read (chips, path tabs, the since line) while the reader's scroll moves: the
   * rows drawn may not change until it rests (`scroll-motion.ts`), so they wait here and apply on `ScrollRested`.
   */
  held: Schema.Struct({
    mentionLabels: MentionLabels,
    threadStates: Schema.Record(Schema.String, Schema.String),
    anchors: Schema.Record(Schema.String, AnchorRead),
    since: Schema.NullOr(SinceRead),
  }),
})

/** The posted answers stamped with a revision whose files nobody has read yet, each with its whole text. */
const unreadAnchors = (model: typeof TimelineModel.Type) => {
  const answers = new Map<string, { messageId: string; threadId: string; anchor: MessageAnchor; text: string; failures: number }>()
  for (const item of model.facts.items) {
    if (item._tag !== 'Prose' || item.live || item.anchor === undefined || !AnchoredPaths.due(model.anchors[item.messageId])) continue
    const known = answers.get(item.messageId)
    answers.set(item.messageId, {
      messageId: item.messageId,
      threadId: model.facts.threadId,
      anchor: item.anchor,
      text: known === undefined ? item.text : `${known.text}\n${item.text}`,
      failures: model.anchors[item.messageId]?.failures ?? 0,
    })
  }
  return [...answers.values()]
}

/**
 * A ref written without its `@`, by a mention source's kind (`thread:<id>`) or its one-letter alias (`b:k3f9`): asked
 * like a mention, and drawn as its chip only once a source finds the target; a scheme no source declares stays text.
 */
const bareMentionsOf = (text: string): ReadonlyArray<Mention> => InlineRefs.tokensOf(text).map(token => ({ kind: token.scheme, target: token.value }))

const threadStateWords: Record.ReadonlyRecord<string, string> = { idle: 'Idle', working: 'Working', waiting: 'Waiting for you', failed: 'Failed' }

/** The thread a found thread chip resolved to (its click's `threadId`): a short id's full one. */
const resolvedThread = (label: MentionLabel | undefined) => {
  const thread = label?.found === true ? label.open?.input['threadId'] : undefined
  return typeof thread === 'string' ? thread : undefined
}

/** The threads found chips name whose state nobody has read yet. */
const unstatedThreads = (model: typeof TimelineModel.Type): ReadonlyArray<string> => {
  const threads = new Set<string>()
  for (const [key, label] of Object.entries(model.mentionLabels)) {
    const thread = key.startsWith('thread:') || key.startsWith('t:') ? resolvedThread(label) : undefined
    if (thread !== undefined && model.threadStates[thread] === undefined) threads.add(thread)
  }
  return [...threads]
}

/** The mail a message another agent sent answers, read as a `mail` reference for its card's "reply to". */
const mailRepliesOf = (replyTo: string | null | undefined): ReadonlyArray<Mention> => {
  return replyTo === undefined || replyTo === null ? [] : [{ kind: 'mail', target: replyTo }]
}

/**
 * The cards consecutive mails with one sender and one body fold into (an agent answering N queued mails with the same
 * words): the first one's key with its count, and the keys of the rest, which draw nothing.
 */
const mailRepeatsOf = (items: ReadonlyArray<Item>) => {
  const counts = new Map<string, number>()
  const folded = new Set<string>()
  let first: { readonly key: string; readonly mail: MailText } | null = null
  for (const item of items) {
    // Two mails the page holds cut may differ below the fold, so neither counts as the other's repeat.
    const mail = item._tag === 'User' && item.cut === undefined ? (item.mail ?? null) : null
    if (mail === null) {
      first = null
      continue
    }
    if (first !== null && MailTexts.repeats(first.mail, mail)) {
      counts.set(first.key, (counts.get(first.key) ?? 1) + 1)
      folded.add(item.key)
      continue
    }
    first = { key: item.key, mail }
  }
  return { counts, folded }
}

/**
 * The references the messages name (a person's or an answer's) that the model has no label for yet: their `@` tokens,
 * and the thread ids an answer writes as inline code.
 */
const unlabelled = (model: typeof TimelineModel.Type): ReadonlyArray<Mention> => {
  const seen = new Set<string>()
  return model.facts.items.flatMap(item =>
    item._tag === 'User' || (item._tag === 'Prose' && !item.live)
      ? [
          ...Mentions.spans(item.text),
          ...(item._tag === 'Prose' ? MentionChips.inCode(item.text) : []),
          ...bareMentionsOf(item.text),
          ...mailRepliesOf(item._tag === 'User' ? item.mail?.replyTo : undefined),
          ...InlineRefs.shortIdsOf(item.text).map(target => ({ kind: 'thread', target })),
        ].filter(mention => {
          const key = MentionChips.key(mention)
          if (model.mentionLabels[key] !== undefined || seen.has(key)) return false
          seen.add(key)
          return true
        })
      : [],
  )
}

/** An answer's copies of the files it names, why the others were not copied, and whether it is still streaming. */
interface NamedMedia {
  readonly media: Record.ReadonlyRecord<string, string>
  readonly unshown: Record.ReadonlyRecord<string, string>
  readonly live: boolean
  /** Pixel sizes by `artifact:` uri, when the server read them. */
  readonly sizes: Record.ReadonlyRecord<string, { readonly width: number; readonly height: number }>
}
const noNamedMedia: NamedMedia = { media: {}, unshown: {}, live: false, sizes: {} }

/** The tallest an answer's picture is drawn (DESIGN.md: an embed is at most 420 px tall). */
const embedMaxHeight = 420

/** A video's size is unknown until its metadata loads: it holds this ratio (not a pixel size) instead of growing from nothing. */
const videoRatio = { width: 16, height: 9 }

/**
 * The box a picture of known size takes before and after it loads, so the column never jumps when its bytes arrive: as
 * wide as the column allows, never wider than its own pixels or than 420 px of height allows (`width`), at its own ratio
 * (`ratio`). The width goes on the picture's button: an image with no bytes yet has no width of its own to give it.
 */
const reservedBox = (size: { readonly width: number; readonly height: number } | undefined, pixels: boolean) => {
  if (size === undefined || size.width <= 0 || size.height <= 0) return undefined
  const tallest = (embedMaxHeight * size.width) / size.height
  const widest = Math.round((pixels ? Math.min(size.width, tallest) : tallest) * 100) / 100
  const width = `width: min(100%, ${widest}px)`
  const ratio = `aspect-ratio: ${size.width} / ${size.height}`
  return { width, ratio, whole: `${ratio}; ${width}; height: auto`, filled: `${ratio}; width: 100%; height: auto` }
}

/** An http(s) image is drawn from its address; a workspace path or an artifact from what the thread view read. */
const sourceOf = (facts: TimelineFacts, uri: string): string => (/^https?:\/\//iu.test(uri) ? uri : (facts.thumbs[uri] ?? ''))

/**
 * What Copy puts on the clipboard: the message's Markdown (text, annotations, file references) and its first image's
 * drawn source, when one was read (a thumbnail, an `artifact:` image a message names).
 */
const copyOf = (facts: TimelineFacts, item: Extract<Item, { readonly _tag: 'User' }> | Extract<Item, { readonly _tag: 'Prose' }>) => {
  const payload =
    item._tag === 'User'
      ? messageCopyPayload({ text: item.text, files: item.files, quotes: item.quotes })
      : messageCopyPayload({ text: item.text, files: [], quotes: [] })
  return { text: payload.text, image: payload.imageUri === '' ? '' : sourceOf(facts, payload.imageUri), message: payload.message }
}

/** An element id inside this tab's timeline: the focused tab's ids are plain, another tab's carry its scope. */
const scoped = (facts: TimelineFacts, base: string) => (facts.scope === '' ? base : `${base}--${facts.scope}`)

/** A plugin item's `OpenPanel` (a revision chip, a subagent's notice) or `RunCommand`, as the timeline takes it. */
const openedPanel = (event: IslandEvents) => {
  if (event._tag === 'RunCommand') return TimelineMessage.RanCommand({ command: event.command, input: event.input })
  return event._tag === 'OpenPanel'
    ? TimelineMessage.OpenedPanel({
        kind: event.kind,
        params: Record.map(event.params, value => (typeof value === 'string' ? value : JSON.stringify(value))),
      })
    : undefined
}

/** A group's line, DSH's ranked summary with the counts: "Ran 3 commands, read 2 files" (`ToolViews.groupLabel`). */
const callsLabel = (calls: ReadonlyArray<ToolRow>): string =>
  ToolViews.groupLabel({ tools: calls.map(call => call.tool), viewOf: tool => pageRegistry.of().toolView(TimelineRead.kernelTool(tool)) })

/** How a tool's row reads from its view (`ToolView`), the same in its own row and in a group's line. */
class TimelineTools {
  static readonly icon = (view: ToolView | undefined) => (view?.icon !== undefined && isMask(view.icon) ? iconMasks[view.icon] : iconMasks.wrench)

  /** The tool's own meta when a plugin fills it (`timeline.tool.meta:<tool>`), else every row's. */
  static readonly metaSlot = (tool: string) => (pageRegistry.of().hasItems(`timeline.tool.meta:${tool}`) ? `timeline.tool.meta:${tool}` : 'timeline.tool.meta')

  /** A state the person must notice says so in words, unless the tool's own meta says how it ended (`outcome: meta`). */
  static readonly saysState = (view: ToolView | undefined, status: ToolRow['status']) => labelled[status] && (status === 'approval' || view?.outcome !== 'meta')
}

/** A DOM id from a row key and a counter: keys hold `:`, which a selector would have to escape. */
const domId = (text: string) => text.replaceAll(/[^\w-]/gu, '-')

/** What the rows read of the page beside their facts: its registry, and what plugins answered for their code block actions. */
const pageVersion = () => pageRegistry.of().version() + pageCodeBlockActions.version()

/**
 * Every registration on the page's registry and every changed answer: plugin UI loads after the first frame, and the rows
 * redraw with it. One that came between the first frame and this subscription is caught up with at once.
 */
const registryChanges = Stream.merge(
  registryVersions,
  Stream.callback<unknown>(queue =>
    Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.sync(() => pageCodeBlockActions.subscribe(() => Queue.offerUnsafe(queue, undefined))),
        leave => Effect.sync(leave),
      )
      if (pageCodeBlockActions.version() > 0) yield* Queue.offer(queue, undefined)
      return yield* Effect.never
    }),
  ),
).pipe(Stream.map(() => TimelineMessage.RegistryChanged({ version: pageVersion() })))

/** A row as the timeline draws it: on its own, or an open turn's fold with the rows of work it holds. */
type FoldEntry =
  | { readonly _tag: 'Row'; readonly item: Item }
  | {
      readonly _tag: 'Group'
      /** The run's box: the same key while the turn works, once it folds and when the fold opens. */
      readonly key: string
      readonly fold: Extract<Item, { readonly _tag: 'Fold' }> | undefined
      readonly rows: ReadonlyArray<Item>
    }

/** The rows a fold holds: a turn's work, its tools, thoughts and in-between text (`timeline.ts` places them after it). */
const workTags: ReadonlySet<Item['_tag']> = new Set(['Tool', 'Calls', 'Thought', 'Prose'])

/**
 * The run whose box starts at this row: its fold, or its first call while it has none (it still works, or it was
 * stopped). A call that draws a card never starts one, because no fold holds it.
 */
const boxRunOf = (item: Item, pinned: (tool: string) => boolean): string => {
  if (item._tag === 'Fold') return item.runId
  return item._tag === 'Calls' || (item._tag === 'Tool' && !pinned(item.tool)) ? CallGroups.runOf(item.key) : ''
}

/**
 * The timeline's rows with each turn's work in one box from its first call on. The box is there before the turn folds,
 * so a row someone opened keeps its node, and the focus on it, when the fold's header joins the box. An open fold holds
 * the work until the first row that is not work, and a text that closes the run is its answer, which stays outside, in
 * view below the fold (`timeline.ts`); without an open fold every text after the last call stays outside.
 */
const grouped = (items: ReadonlyArray<Item>, pinned: (tool: string) => boolean): ReadonlyArray<FoldEntry> => {
  const entries: Array<FoldEntry> = []
  const boxed = new Set<string>()
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    if (item === undefined) continue
    // The thoughts right before a call are its turn's work too, so they are in the box with it.
    let lead = index
    while (items[lead]?._tag === 'Thought') lead += 1
    const starts = items[lead]
    const run = starts === undefined || (starts._tag === 'Fold' && lead > index) ? '' : boxRunOf(starts, pinned)
    // A steer splits a run: its later rows are not in the box its first ones have.
    if (run === '' || boxed.has(run)) {
      entries.push({ _tag: 'Row', item })
      continue
    }
    boxed.add(run)
    const fold = item._tag === 'Fold' ? item : undefined
    const from = fold === undefined ? index : index + 1
    let end = from
    while (end < items.length && workTags.has(items[end]?._tag ?? 'Divider')) end += 1
    if (fold?.open === true) {
      if (items[end - 1]?._tag === 'Prose' && end > from) end -= 1
    } else while (end > from && items[end - 1]?._tag === 'Prose') end -= 1
    entries.push({ _tag: 'Group', key: `group:fold:${run}`, fold, rows: items.slice(from, end) })
    index = end - 1
  }
  return entries
}

/** How the timeline draws a turn's work: in one box, which gets a sticky header and a Collapse row when its fold is open. */
class TimelineFolds {
  static readonly grouped = grouped
}

/**
 * Whether the page's second has anything to say in this timeline: the Working line's clock, or a queued steering
 * message's wait, whose line appears at 10 s and whose clock moves after. A wait parked on a person reads a fixed
 * sentence, and an idle thread keeps no timer at all.
 */
const clockRuns = (items: ReadonlyArray<Item>): boolean =>
  items.some(
    item =>
      (item._tag === 'Working' && item.inLine === undefined) || (item._tag === 'User' && item.steer?.state === 'queued' && item.wait?.state === 'running'),
  )

const TimelineDef = Html.component({
  name: 'Timeline',
  props: TimelineProps,
  model: TimelineModel,
  message: TimelineMessage,
  events: TimelineEvents,
})

export const Timeline = TimelineDef.make({
  init: $ =>
    $.set({
      facts: timelineChannels.of($.props.panel).current(),
      wrapped: {},
      now: WallClock.currentTimeMillis(),
      copied: '',
      copying: '',
      menu: '',
      answerActions: [],
      registry: pageVersion(),
      presses: [...commandPresses.current()],
      preview: { uri: '', name: '', open: false, trigger: null, drawn: '', from: null, crossed: null },
      mentionLabels: {},
      threadStates: {},
      anchors: {},
      sinceFacts: sinceFactsChannels.of($.props.panel).current(),
      held: { mentionLabels: {}, threadStates: {}, anchors: {}, since: null },
    }),
  subscriptions: $ => {
    const unread = unlabelled($.model)
    const unstated = unstatedThreads($.model)
    const anchored = unreadAnchors($.model)
    const { preview } = $.model
    return [
      ...(preview.open && preview.from !== null
        ? hoverIntent.subscriptions({
            key: 'image',
            state: { open: preview.trigger ?? '', pointing: preview.crossed?.trigger ?? '', from: preview.from },
            card: '[data-image-preview]',
            rested: () => TimelineMessage.SettledOnImage(),
            closed: () => TimelineMessage.SettledOffImages(),
          })
        : []),
      Subscription.make('registry', registryChanges),
      Subscription.make('command-presses', commandPresses.changes.pipe(Stream.map(presses => TimelineMessage.ReceivedPresses({ presses: [...presses] })))),
      Subscription.make('facts', timelineChannels.of($.props.panel).changes.pipe(Stream.map(facts => TimelineMessage.Received({ facts })))),
      Subscription.make('since', sinceFactsChannels.of($.props.panel).changes.pipe(Stream.map(since => TimelineMessage.SinceRead({ since })))),
      Subscription.make(
        'answer-actions',
        Stream.suspend(() => pageSettings.of().follow(['web.answerActions'])).pipe(
          Stream.map(([value]) => TimelineMessage.LoadedAnswerActions({ actions: Array.isArray(value) ? value.filter(each => typeof each === 'string') : [] })),
        ),
      ),
      // The clock runs only while a turn works, or while a queued steer says what it waits for: an idle thread costs no
      // timer.
      clockRuns($.model.facts.items)
        ? Subscription.make(
            'working-clock',
            // The page's wall-second tick: the Working line agrees with every subagent timer on the page.
            wallSeconds.pipe(Stream.map(now => TimelineMessage.Ticked({ now }))),
          )
        : false,
      // The labels of the references nobody has read yet: one read, restarted when another message names a new one.
      unread.length === 0
        ? false
        : Subscription.make(
            `mention-labels:${unread.map(MentionChips.key).join(' ')}`,
            Stream.fromEffect(MentionLabelReads.resolve(unread)).pipe(Stream.map(labels => TimelineMessage.LabeledMentions({ labels }))),
          ),
      // What the threads the found chips name are doing: one read, restarted when another chip finds a thread.
      unstated.length === 0
        ? false
        : Subscription.make(
            `thread-states:${unstated.join(' ')}`,
            Stream.fromEffect(MentionLabelReads.threadStates(unstated)).pipe(Stream.map(states => TimelineMessage.ReadThreadStates({ states }))),
          ),
      // The files anchored answers name, read at their revisions: one read, restarted when another anchored answer posts,
      // and one retry after a failure; a second failure leaves that answer's links on the current files.
      anchored.length === 0
        ? false
        : Subscription.make(
            `anchored-paths:${anchored.map(answer => (answer.failures === 0 ? answer.messageId : `${answer.messageId}:retry`)).join(' ')}`,
            Stream.fromEffect(AnchoredPaths.read(anchored)).pipe(Stream.map(reads => TimelineMessage.ReadAnchors({ reads }))),
          ),
    ]
  },
  update: {
    Received: ($, { facts }) => {
      measureBeforeRowChange()
      if ($.model.facts.threadId === facts.threadId) {
        // The message a Copy waited for is whole now (or gone from the page): it goes to the clipboard as it stands.
        const waiting = $.model.copying === '' ? undefined : facts.items.find(item => item.key === $.model.copying)
        if (waiting?._tag === 'User' && waiting.cut === undefined)
          return $.evolve({ facts, copying: '' }).run(CopyMessage.make({ key: waiting.key, ...copyOf(facts, waiting) }))
        return $.evolve({ facts, copying: waiting === undefined ? '' : $.model.copying })
      }
      return $.evolve({
        facts,
        wrapped: {},
        copied: '',
        copying: '',
        menu: '',
        preview: { uri: '', name: '', open: false, trigger: null, drawn: '', from: null, crossed: null },
        mentionLabels: {},
        threadStates: {},
        anchors: {},
      })
    },
    Ticked: ($, { now }) => $.evolve({ now }),
    SinceRead: ($, { since }) => {
      if (scrollMotion.isMoving()) return $.evolve({ held: { ...$.model.held, since } })
      measureBeforeRowChange()
      return $.evolve({ sinceFacts: since })
    },
    RegistryChanged: ($, { version }) => {
      measureBeforeRowChange()
      return $.evolve({ registry: version })
    },
    ReceivedPresses: ($, { presses }) => $.evolve({ presses }),
    Copied: ($, { key, text, image, message }) => $.run(CopyMessage.make({ key, text, image, message })),
    CopiedCut: ($, { key, messageId }) => $.evolve({ copying: key }).emit(TimelineEvents.NeededWhole({ messageId })),
    RetriedWhole: ($, { messageId }) => $.emit(TimelineEvents.NeededWhole({ messageId })),
    CopyAnswered: ($, { key, copied }) => $.evolve({ copied: copied ? key : '' }),
    ToggledMessageMenu: ($, { key }) => $.evolve({ menu: $.model.menu === key ? '' : key }),
    ClosedMessageMenu: $ => $.evolve({ menu: '' }),
    LoadedAnswerActions: ($, { actions }) => $.evolve({ answerActions: actions }),
    SetWorkFolds: ($, { open }) => $.emit(TimelineEvents.SetWorkFolds({ open })),
    ToggledTool: ($, { callId }) => $.emit(TimelineEvents.ToggledTool({ callId })),
    ToggledCalls: ($, { callId }) => $.emit(TimelineEvents.ToggledCalls({ callId })),
    RevealedTool: ($, { callId }) => $.emit(TimelineEvents.RevealedTool({ callId, root: scoped($.model.facts, 'thread-scroll') })),
    ToggledLines: ($, { messageId }) => $.emit(TimelineEvents.ToggledTool({ callId: MessageLines.key(messageId) })),
    WrappedLines: ($, { counts }) => $.evolve({ wrapped: counts }),
    SoughtPlace: ($, { seq }) => $.emit(TimelineEvents.SoughtPlace({ seq, root: scoped($.model.facts, 'thread-scroll') })),
    DeliverSteer: ($, { messageId, all }) => $.emit(TimelineEvents.DeliverSteer(all === true ? { messageId, all } : { messageId })),
    SendAgain: ($, { id }) => $.emit(TimelineEvents.SendAgain({ id })),
    TakeBack: ($, { id }) => $.emit(TimelineEvents.TakeBack({ id })),
    Discard: ($, { id }) => $.emit(TimelineEvents.Discard({ id })),
    ShowedEarlier: $ => $.emit(TimelineEvents.ShowedEarlier()),
    ShowedLater: $ => $.emit(TimelineEvents.ShowedLater()),
    ScrollRested: $ => {
      const { mentionLabels, threadStates, anchors, since } = $.model.held
      if (since !== null || Object.keys(mentionLabels).length > 0 || Object.keys(threadStates).length > 0 || Object.keys(anchors).length > 0)
        measureBeforeRowChange()
      return $.evolve({
        mentionLabels: { ...$.model.mentionLabels, ...mentionLabels },
        threadStates: { ...$.model.threadStates, ...threadStates },
        anchors: { ...$.model.anchors, ...anchors },
        ...(since === null ? {} : { sinceFacts: since }),
        held: { mentionLabels: {}, threadStates: {}, anchors: {}, since: null },
      }).emit(TimelineEvents.ScrollRested())
    },
    HistoryMeasured: ($, { room, capacity, page, landed }) =>
      $.emit(TimelineEvents.HistoryMeasured({ threadId: $.model.facts.threadId, opened: $.model.facts.opened, room, capacity, page, landed })),
    LeftLater: $ => $.emit(TimelineEvents.LeftLater()),
    RetriedPage: ($, { edge }) => $.emit(TimelineEvents.RetriedPage({ edge })),
    ReturnedToNewest: $ => $.emit(TimelineEvents.ReturnedToNewest()),
    OpenedImage: ($, { uri }) => $.evolve({ preview: { ...$.model.preview, open: false } }).emit(TimelineEvents.OpenedImage({ uri })),
    OpenedImageMenu: ($, { uri, x, y }) => $.evolve({ preview: { ...$.model.preview, open: false } }).emit(TimelineEvents.OpenedImageMenu({ uri, x, y })),
    BrokeImage: ($, { uri, src }) => $.emit(TimelineEvents.BrokeImage({ uri, src })),
    HoveredImage: ($, { uri, name, trigger }) => {
      const { preview } = $.model
      if (preview.open && preview.from !== null && trigger !== preview.trigger) return $.evolve({ preview: { ...preview, crossed: { uri, name, trigger } } })
      const next = $.evolve({ preview: { ...preview, uri, name, from: null, crossed: null } })
      return preview.uri === uri ? next : next.emit(TimelineEvents.PreviewedImage({ uri }))
    },
    LeftImage: ($, { trigger, at }) => {
      const { preview } = $.model
      if (preview.open && trigger === preview.trigger) return $.evolve({ preview: { ...preview, from: at, crossed: null } })
      return preview.crossed?.trigger === trigger ? $.evolve({ preview: { ...preview, crossed: null } }) : $
    },
    SettledOnImage: $ => {
      const { crossed, ...preview } = $.model.preview
      return crossed === null
        ? $
        : $.evolve({ preview: { ...preview, ...crossed, from: null, crossed: null } }).emit(TimelineEvents.PreviewedImage({ uri: crossed.uri }))
    },
    // The kit's card closes itself, on its own delay.
    SettledOffImages: $ => $.evolve({ preview: { ...$.model.preview, from: null, crossed: null } }),
    RetriedImage: ($, { uri }) => $.emit(TimelineEvents.RetriedImage({ uri })),
    NearedImage: ($, { uri, near }) => $.emit(TimelineEvents.NearedImage({ uri, near })),
    // The kit's card moves to any link the mouse enters: one it only crosses on its way to the card waits in `crossed`.
    RequestedPreview: ($, { trigger }) => {
      const { preview } = $.model
      if (preview.open && preview.from !== null && trigger !== preview.trigger) return $
      return $.evolve({ preview: { ...preview, open: preview.uri !== '', trigger, from: null, crossed: null } })
    },
    ClosedPreview: $ => $.evolve({ preview: { ...$.model.preview, open: false } }),
    DrewPreview: ($, { src }) => $.evolve({ preview: { ...$.model.preview, drawn: src } }),
    OpenedPanel: ($, { kind, params }) => $.emit(TimelineEvents.OpenedPanel({ kind, params })),
    RanCommand: ($, { command, input }) => $.evolve({ menu: '' }).run(RunPageCommand.make({ command, input })),
    Prepare: ($, { operations }) => $.run(PrepareCodeBlock.make({ operations }).pipe(Command.asNoop)),
    SentCommand: $ => $.evolve({}),
    RevealedQuote: ($, { root, text, messageId }) => $.run(RevealQuote.make({ root, text, messageId })),
    QuoteShown: $ => $.evolve({}),
    QuoteNotDrawn: ($, { root, messageId }) => (messageId === '' ? $.evolve({}) : $.emit(TimelineEvents.SoughtMessage({ messageId, root }))),
    LabeledMentions: ($, { labels }) => {
      if (scrollMotion.isMoving()) return $.evolve({ held: { ...$.model.held, mentionLabels: { ...$.model.held.mentionLabels, ...labels } } })
      measureBeforeRowChange()
      return $.evolve({ mentionLabels: { ...$.model.mentionLabels, ...labels } })
    },
    ReadThreadStates: ($, { states }) => {
      if (scrollMotion.isMoving()) return $.evolve({ held: { ...$.model.held, threadStates: { ...$.model.held.threadStates, ...states } } })
      measureBeforeRowChange()
      return $.evolve({ threadStates: { ...$.model.threadStates, ...states } })
    },
    ReadAnchors: ($, { reads }) => {
      if (scrollMotion.isMoving()) return $.evolve({ held: { ...$.model.held, anchors: { ...$.model.held.anchors, ...reads } } })
      measureBeforeRowChange()
      return $.evolve({ anchors: { ...$.model.anchors, ...reads } })
    },
    ToldLine: ($, { told }) => $.emit(TimelineEvents.ToldLine({ told })),
  },
  view: (h, model) => {
    const facts = model.facts
    const id = (base: string) => scoped(facts, base)

    /** One of the preview card's triggers, by its DOM id: the card is placed against the one it opens for. */
    type Trigger = (triggerId: string) => PreviewCardTriggerElement<typeof TimelineMessage.Type>

    /**
     * What one message names, drawn (`markdown-view.ts` `MarkdownRefs`): a token as the items plugins put in
     * `markdown.inline:<scheme>` (the revision chip), an image as its preview's trigger. Each ref takes the message's key
     * and its place in the message, so a ref keeps its instance while the answer streams.
     */
    const refsOf = (
      itemKey: string,
      triggerOf: Trigger,
      named: NamedMedia = noNamedMedia,
      anchoredTo?: { readonly messageId: string; readonly anchored: boolean },
    ): MarkdownRefs<typeof TimelineMessage.Type> => {
      let index = 0
      /** What the page loads for a path the text names: the copy its message carries, when there is one. */
      const resolved = (uri: string) => named.media[uri] ?? uri
      /**
       * Where a file the text names opens: an anchored answer's as the answer saw it (`revision`), `null` (stays code)
       * while that is being read; an absolute path, or an anchor whose revision is gone, as now. One that was no file then
       * is `unversioned`: code, unless an opener takes files version control does not hold (a build output to download).
       */
      const openedAt = (path: string): { readonly path: string; readonly revision?: string; readonly unversioned?: boolean } | null => {
        const relative = anchoredTo?.anchored === true ? AnchoredPaths.repoPath(path) : undefined
        if (anchoredTo === undefined || relative === undefined) return { path }
        const read = model.anchors[anchoredTo.messageId]
        if (read === undefined) return null
        if (read.commitId === null) return { path }
        return read.present.includes(relative) ? { path: relative, revision: read.commitId } : { path, unversioned: true }
      }
      return {
        threadId: facts.threadId,
        key: itemKey,
        mention: span => chipView(span),
        // A closed fenced block's actions, in the menu its chevron opens beside Copy (`CodeBlockAction`): each row runs the
        // page command a plugin declares for the block's language.
        codeMenu: (block, key) => {
          const buttons = pageCodeBlockActions.buttons({ text: block.text, language: block.language, threadId: facts.threadId })
          const busy = buttons.some(button => model.presses.includes(commandPresses.of(button.command, button.input)))
          return buttons.length === 0
            ? undefined
            : [
                CodeBlockMenu(h, {
                  key,
                  props: {
                    actions: buttons.map(button => ({
                      value: button.id,
                      title: button.title,
                      ...(button.icon === undefined ? {} : { icon: button.icon }),
                    })),
                    busy,
                  },
                  onEmit: event => {
                    if (event._tag === 'Approached') {
                      const operations = [...new Set(buttons.flatMap(button => (button.prepares === undefined ? [] : [button.prepares])))]
                      return operations.length === 0 ? undefined : TimelineMessage.Prepare({ operations })
                    }
                    const picked = buttons.find(button => button.id === event.value)
                    return picked === undefined ? undefined : TimelineMessage.RanCommand({ command: picked.command, input: picked.input })
                  },
                }),
              ]
        },
        codePaths: true,
        // A file the answer links to or names in inline code, as a button running the opener a plugin declares for it (`PathOpener`).
        path: (target, label) => {
          const at = openedAt(target.path)
          if (at === null) return null
          const opening = pagePathOpeners.opening({
            path: at.path,
            line: target.line,
            threadId: facts.threadId,
            revision: at.revision,
            unversioned: at.unversioned,
          })
          if (opening === undefined) return null
          const ran = TimelineMessage.RanCommand({ command: opening.command.replace(/^page\./u, ''), input: opening.input })
          const name = `${opening.title}: ${target.path}${target.line === undefined ? '' : `:${target.line}`}`
          if (opening.href === undefined)
            return [
              h.button
                .attr('type', 'button')
                .class(classes(codeSpan, styles.pathOpen, styles.pathPlain))
                .attr('data-path-open', target.path)
                .attr('data-path-revision', at.revision)
                .attr('data-tip', opening.title)
                .attr('aria-label', name)
                .on('click', ran)
                .children(h.span.class(classes(iconMasks.file, styles.pathIcon)).attr('aria-hidden', 'true'), ...label),
            ]
          const link = h.a
            .attr('href', opening.href)
            .attr('target', '_blank')
            .attr('rel', 'noopener')
            .class(classes(codeSpan, styles.pathOpen, styles.pathPlain))
            .attr('data-path-open', target.path)
            .attr('data-path-revision', at.revision)
            .attr('data-tip', opening.title)
            .attr('aria-label', name)
            .children(h.span.class(classes(iconMasks.file, styles.pathIcon)).attr('aria-hidden', 'true'), ...label)
          // A plain press runs the opener's command; with a modifier the browser follows the address, as for any link.
          if (opening.newTab !== true)
            return [link.on('click', (press: Html.PointerPayload) => (Link.intent(press) === 'current' ? ran : undefined), { preventDefault: true })]
          index += 1
          const key = `${itemKey}:path-${index}`
          const copied = model.copied === key
          return [
            h.span.class(styles.pathTab).children(
              link,
              h.span.class(styles.pathCopySlot).children(
                h.button
                  .attr('type', 'button')
                  .class(styles.pathCopy)
                  .attr('data-path-copy', target.path)
                  .attr('data-tip', copied ? 'Copied' : 'Copy link')
                  .attr('aria-label', copied ? 'Copied' : `Copy link: ${target.path}`)
                  .on('click', TimelineMessage.Copied({ key, text: PageAddress.of(opening.href), image: '', message: '' }))
                  .children(h.span.class(copied ? iconMasks.check : iconMasks.copy).attr('aria-hidden', 'true')),
              ),
            ),
          ]
        },
        token: ({ scheme, value }) => {
          // A bare short id (`67cd6304`) is a thread's chip once its read found one, and its text otherwise; a prefixed id
          // (`trg_ae18f58e`) goes on to the plugins (`markdown.inline:id`).
          if (scheme === 'id' && InlineRefs.isShortId(value)) {
            const thread = { kind: 'thread', target: value }
            return model.mentionLabels[MentionChips.key(thread)]?.found === true ? [chipView({ ...thread, start: 0, end: 0 })] : null
          }
          const named = scheme === 'code' ? MentionChips.ofCode(value) : null
          const label = named === null ? undefined : model.mentionLabels[MentionChips.key(named)]
          // A thread id in inline code is its chip once its read found the thread, and code while the read is out. A bare
          // UUID no thread answered goes on to the plugins (the runs plugin's run chip); a `thread-<id>` stays code.
          if (named !== null && label?.found === true) return [chipView({ ...named, start: 0, end: 0 })]
          // A short id (`32c2de09`) is as often a revision: while its read is out it goes on to the plugins like one.
          if (named !== null && ((label === undefined && !InlineRefs.isShortId(value)) || value !== named.target)) return null
          index += 1
          const items = slotItems(h, {
            slot: `markdown.inline:${scheme}`,
            params: { threadId: facts.threadId, value, scheme },
            key: `${itemKey}:ref-${index}`,
            inline: true,
            onEmit: openedPanel,
          })
          if (items.length > 0) return items
          // No plugin draws the scheme: a bare ref its mention source found reads as that source's chip (`b:k3f9`).
          const known = model.mentionLabels[MentionChips.key({ kind: scheme, target: value })]
          return known?.chip === true && known.found ? [chipView({ kind: scheme, target: value, start: 0, end: 0 })] : null
        },
        image: (image, label) => {
          const refused = named.unshown[image.uri]
          if (refused !== undefined && TimelineRead.isNoFile({ path: image.uri, reason: refused })) return label
          index += 1
          const uri = resolved(image.uri)
          const file = facts.files[uri]
          if (file !== undefined) return [fileRef(uri, file, label)]
          // A read that already failed shows on the link itself; its card still says why.
          const broken = problemOf(uri, refused) !== undefined
          const trigger = domId(`${id('image-ref')}-${itemKey}-${index}`)
          return [
            triggerOf(trigger)
              .attr('role', 'button')
              .attr('tabindex', '0')
              .attr('data-image-ref', image.uri)
              .attr('data-broken', broken ? '' : undefined)
              .attr('aria-label', `Open ${image.name}`)
              .class(styles.imageRef)
              .on('mouseenter', TimelineMessage.HoveredImage({ uri, name: image.name, trigger }))
              .on('mouseleave', payload => TimelineMessage.LeftImage({ trigger, at: hoverIntent.at(payload) }))
              .on('focus', TimelineMessage.HoveredImage({ uri, name: image.name, trigger }))
              .on('click', TimelineMessage.OpenedImage({ uri }))
              .on('contextmenu', ({ x, y }) => TimelineMessage.OpenedImageMenu({ uri, x, y }), { preventDefault: true })
              .on('keydown', ({ key }) => (key === 'Enter' || key === ' ' ? TimelineMessage.OpenedImage({ uri }) : undefined))
              .children(
                h.span
                  .key(`near:${uri}`)
                  .onMount(NearView({}).pipe(Mount.map(near => TimelineMessage.NearedImage({ uri, near }))))
                  .class(broken ? iconMasks.imageOff : iconMasks.image)
                  .attr('data-part', 'image-ref-icon')
                  .attr('aria-hidden', 'true'),
                ...label,
              ),
          ]
        },
        embed: embed => [embedView(embed, resolved(embed.uri), named)],
      }
    }

    /**
     * An `artifact:` link to a stored file that is not a picture (an HTML page, a PDF, a text): a press opens it in File
     * preview, which draws a page in its sandboxed frame and offers the download; it is never drawn as a picture.
     */
    const fileRef = (uri: string, file: LinkedFile, label: View.Children<typeof TimelineMessage.Type>) => {
      const open = TimelineMessage.RanCommand({ command: 'artifacts.preview', input: { threadId: facts.threadId, id: file.id, name: file.name } })
      return h.span
        .attr('role', 'button')
        .attr('tabindex', '0')
        .attr('data-file-ref', uri)
        .attr('data-media-type', file.mediaType)
        .attr('aria-label', `Open ${file.name}`)
        .class(styles.imageRef)
        .on('click', open)
        .on('keydown', ({ key }) => (key === 'Enter' || key === ' ' ? open : undefined))
        .children(h.span.class(iconMasks.file).attr('data-part', 'image-ref-icon').attr('aria-hidden', 'true'), ...label)
    }

    /**
     * Why a picture is not there: what its last read said (a refused path is tried again as its thread opens), else, until
     * it is drawn, the reason recorded when its message was posted.
     */
    const problemOf = (uri: string, refused: string | undefined) => facts.unreadable[uri] ?? (sourceOf(facts, uri) === '' ? refused : undefined)

    /** What a reader can do about a picture that is not shown: read it again, or open the file where the page opens files. */
    const problemSteps = (uri: string) => {
      const opening =
        uri.startsWith('artifact:') || /^https?:/iu.test(uri)
          ? undefined
          : pagePathOpeners.opening({ path: uri, line: undefined, threadId: facts.threadId, unversioned: true })
      return h.span
        .class(styles.problemSteps)
        .attr('data-part', 'image-problem-steps')
        .children(
          h.button.attr('type', 'button').class(buttonClasses.secondarySm).on('click', TimelineMessage.RetriedImage({ uri })).children('Retry'),
          opening !== undefined &&
            h.button
              .attr('type', 'button')
              .class(buttonClasses.secondarySm)
              .on('click', TimelineMessage.RanCommand({ command: opening.command.replace(/^page\./u, ''), input: opening.input }))
              .children(opening.title),
        )
    }

    /**
     * `![alt](path)` in an answer: the picture itself (a press opens the gallery), or a video with its controls, served
     * over HTTP from the copy its message carries. While it loads, a quiet box names it; when it cannot be shown, the
     * box says why and what to do (golden rule 11); a streaming answer waits for its message before loading anything.
     */
    const embedView = (embed: Embed, uri: string, named: NamedMedia) => {
      const name = embed.alt === '' ? embed.name : embed.alt
      const size = named.sizes[uri]
      const box = size === undefined && embed.kind === 'video' ? reservedBox(videoRatio, false) : reservedBox(size, true)
      const file = facts.files[uri]
      if (file !== undefined) return fileRef(uri, file, [name])
      const problem = problemOf(uri, named.unshown[embed.uri])
      if (problem !== undefined)
        return h.span
          .class(styles.embedProblem)
          .attr('data-part', 'embed-problem')
          .attr('role', 'note')
          .children(h.span.class(styles.embedProblemName).children(embed.uri), h.span.children(problem), problemSteps(uri))
      const src = named.live ? '' : sourceOf(facts, uri)
      if (src === '')
        return h.span
          .class(styles.embedPending)
          .attr('data-part', 'embed-loading')
          .attr('style', box?.whole)
          .attr('aria-busy', 'true')
          .children(named.live ? name : `Loading ${name}…`)
      if (embed.kind === 'video')
        return h.video
          .class(classes(styles.embed, styles.embedMedia))
          .attr('data-part', 'embed-video')
          .attr('data-embed', embed.uri)
          .attr('style', box?.whole)
          .attr('src', src)
          .attr('controls', '')
          .attr('preload', 'metadata')
          .attr('aria-label', name)
      return h.button
        .attr('type', 'button')
        .class(styles.embed)
        .attr('data-part', 'embed-image')
        .attr('data-embed', embed.uri)
        .attr('style', box?.width)
        .attr('aria-label', `Open ${name}`)
        .on('click', TimelineMessage.OpenedImage({ uri }))
        .on('contextmenu', ({ x, y }) => TimelineMessage.OpenedImageMenu({ uri, x, y }), { preventDefault: true })
        .children(
          h.img
            .class(styles.embedMedia)
            .attr('src', src)
            .attr('alt', name)
            .attr('width', size === undefined ? undefined : String(size.width))
            .attr('height', size === undefined ? undefined : String(size.height))
            .attr('style', box?.filled)
            .attr('loading', 'lazy')
            .attr('decoding', 'async'),
        )
    }

    /** The image the preview card shows (DSH's r5-img2): in ~320 px, its name under it; why when it could not be read. */
    const previewBody = () => {
      const uri = model.preview.uri
      const src = uri === '' ? '' : sourceOf(facts, uri)
      const problem = facts.unreadable[uri]
      const name = model.preview.name
      const frame = h.div.class(styles.previewFrame).attr('data-part', 'image-preview-frame')
      const image = () => {
        if (problem !== undefined)
          return frame.attr('role', 'alert').children(h.span.class(styles.previewProblem).children(h.span.children(problem), problemSteps(uri)))
        if (src === '') return frame.attr('aria-busy', 'true').children('Reading the image…')
        const drawn = model.preview.drawn === src
        return frame.attr('aria-busy', drawn ? undefined : 'true').children(
          ...(drawn ? [] : [h.span.children('Reading the image…')]),
          h.img
            .key(src)
            .class(classes(styles.previewImage, !drawn && styles.previewWaiting))
            .attr('src', src)
            .attr('alt', name)
            .on('load', TimelineMessage.DrewPreview({ src }))
            .on('error', TimelineMessage.BrokeImage({ uri, src })),
        )
      }
      return [image(), h.p.class(styles.previewName).attr('data-part', 'image-preview-name').children(name)]
    }

    /**
     * A reference in a message, as DSH draws one: accent text with its icon, its card on hover (`mention-card.ts`, bound
     * on the timeline's root) and the page command its plugin declares on a click. A kind no plugin declares stays text.
     */
    const chipView = (span: MentionSpan) => {
      const face = MentionChips.faceOf(span, model.mentionLabels[MentionChips.key(span)])
      if (face === null) return Mentions.token(span)
      const mark = face.icon === '' ? [] : [h.span.class(classes(face.icon, chipStyles.icon)).attr('aria-hidden', 'true')]
      // An agent's chip wears the glyph its square face wears in rows and the presence stack (M35), in its tone's colour.
      const glyph =
        face.glyph === '' || !isMask(face.glyph)
          ? []
          : [
              h.span
                .class(classes(iconMasks[face.glyph], chipStyles.icon))
                .attr('data-part', 'chip-glyph')
                .attr('data-agent-glyph', face.glyph)
                .attr('aria-hidden', 'true'),
            ]
      const prefix = face.prefix === '' ? [] : [h.span.class(chipStyles.prefix).children(face.prefix)]
      // A thread's chip says what it is doing now: a dot on the chip and the word on its card.
      const thread = span.kind === 'thread' || span.kind === 't' ? resolvedThread(model.mentionLabels[MentionChips.key(span)]) : undefined
      const state = thread === undefined ? '' : (model.threadStates[thread] ?? '')
      const stateWord = threadStateWords[state] ?? ''
      return h.button
        .attr('type', 'button')
        .class(classes(chipStyles.chip, face.tone))
        .attr('data-mention-chip', span.kind)
        .attr('data-mention-target', span.target)
        .attr('data-state', face.state)
        .attr('data-agent-tone', face.slot === null ? undefined : String(face.slot))
        .attr('data-thread-state', state === '' ? undefined : state)
        .attr('data-card', (stateWord === '' ? face.card : [stateWord, ...face.card]).join('\n'))
        .attr('data-open-command', face.open?.command ?? '')
        .attr('data-open-input', face.open === null ? '' : JSON.stringify(face.open.input))
        .attr('data-actions', face.actions.length === 0 ? undefined : JSON.stringify(face.actions))
        .attr('aria-label', MentionChips.describe(face))
        .children(
          h.span
            .attr('data-part', 'chip-face')
            .class(chipStyles.face)
            .children(
              ...glyph,
              ...mark,
              h.span.class(chipStyles.label).children(...prefix, face.label),
              ...(state === '' || state === 'idle'
                ? []
                : [h.span.class(styles.chipState).attr('data-part', 'chip-state').attr('data-thread-state', state).attr('aria-hidden', 'true')]),
            ),
        )
    }

    /**
     * The one press beside a queued steering message that takes it now: the turn leaves the command it
     * waits for (moved to the background, or interrupted where nothing can move), so the runtime reads the message it
     * already holds. It never posts the message again — the copy the turn waits with is the
     * one it reads — and a long command is never cut on its own, which is why a person presses.
     */
    const sendNow = (item: Extract<Item, { _tag: 'User' }>) =>
      h.button
        .attr('type', 'button')
        .class(buttonClasses.ghostSm)
        .attr('data-part', 'steer-send-now')
        .attr('data-tip', `The agent reads ${item.together === undefined ? 'this message' : 'these messages'} now. ${leavesCommand}`)
        .attr('aria-label', `Send now: the agent reads ${item.together === undefined ? 'this message' : 'these messages'}. ${leavesCommand}`)
        .on('click', TimelineMessage.DeliverSteer(item.together === undefined ? { messageId: item.messageId } : { messageId: item.together.first, all: true }))
        .children('Send now')

    /** A message the server has not confirmed: its state, and what a queued one's row offers, in the same words. */
    const sendingView = ({ press, text }: Extract<Item, { _tag: 'User' }>) => {
      const unconfirmed = press?.unconfirmed === true
      const icon = (part: string, label: string, mask: string, message: typeof TimelineMessage.Type) =>
        h.button
          .attr('type', 'button')
          .class(styles.action)
          .attr('data-part', part)
          .attr('aria-label', `${label}: ${text}`)
          .attr('data-tip', label)
          .on('click', message)
          .children(h.span.class(mask).attr('aria-hidden', 'true'))
      return h.div.class(styles.sending).children(
        h.span
          .attr('data-part', 'message-sending')
          .attr('role', 'status')
          .children(unconfirmed ? 'Not confirmed: it may not have arrived' : press?.uploading ? uploadingWords(press.uploading) : 'Sending…'),
        press !== undefined &&
          h.span.class(classes(styles.sendingActions, phoneTargets)).children(
            unconfirmed &&
              h.button
                .attr('type', 'button')
                .class(buttonClasses.ghostSm)
                .attr('data-part', 'send-again')
                .attr('aria-label', `Send again: ${text}`)
                .attr('data-tip', 'If it did arrive, it is not posted a second time')
                .on('click', TimelineMessage.SendAgain({ id: press.id }))
                .children('Send again'),
            icon('take-back', 'Edit in the composer', iconMasks.pencil, TimelineMessage.TakeBack({ id: press.id })),
            icon('discard', 'Delete', iconMasks.trash, TimelineMessage.Discard({ id: press.id })),
          ),
      )
    }

    const steerView = (item: Extract<Item, { _tag: 'User' }>) => {
      const steer = item.steer
      if (steer === undefined) return []
      const line = SteerLines.of({ steer, wait: item.wait, at: item.at, now: model.now, count: item.together?.count ?? 1, title: CommandNames.title })
      const inSlot = () => {
        if (line.slot === null) return item.messageId === '' ? [] : [sendNow(item)]
        if (line.slot === '') return []
        return [h.span.class(styles.steerWord).attr('data-part', 'steer-word').attr('data-state', steer.state).children(line.slot)]
      }
      return [
        h.div
          .class(styles.steerLine)
          .attr('data-part', 'steer-status')
          .attr('data-state', steer.state)
          .attr('data-mode', steer.mode)
          .attr('data-taking', steer.taking)
          .attr('data-whole', line.tip === '' ? '' : undefined)
          .children(
            ...(line.detail === ''
              ? []
              : [
                  h.span
                    .class(styles.steerDetail)
                    .attr('data-part', 'steer-detail')
                    .attr('data-wait', line.wait ?? undefined)
                    .attr('data-tone', line.tone)
                    .attr('data-tip', line.tip === '' ? undefined : line.tip)
                    .children(line.detail),
                ]),
            h.span
              .class(styles.steerSlot)
              .attr('data-none', line.slot === '' ? '' : undefined)
              .attr('aria-live', 'polite')
              .children(...inSlot()),
          ),
      ]
    }

    /**
     * A sent message's files, one tidy row (DSH's): images as small thumbnails once loaded, everything else as a chip with
     * its name and size. Inside the bubble under the text; alone (a message of only files) it stands at the turn's edge.
     */
    /** A sent picture as its thumbnail (a press opens the gallery), or a quiet box while it loads. */
    const imageThumb = (file: FileRef, inline: boolean) => {
      // A message on its way draws its pictures from the bytes the person picked; keyed by `@ImageN` when it has one, so
      // the picture stays the same node as the server's copy takes its place.
      const thumb = file.uri.startsWith('data:') ? file.uri : facts.thumbs[file.uri]
      const named = Attachments.shownName(file.name)
      const name = file.imageRef === undefined || named === '' ? (file.imageRef?.slice(1) ?? file.name) : `${file.imageRef.slice(1)} · ${named}`
      const key = file.imageRef ?? file.uri
      return thumb === undefined || thumb === ''
        ? h.span
            .key(key)
            .class(classes(styles.placeholder, inline && styles.inlineImage))
            .attr('aria-label', name)
            .attr('data-part', 'file-loading')
        : h.button
            .key(key)
            .attr('type', 'button')
            .class(classes(styles.imageButton, inline && styles.inlineImage))
            .attr('data-part', inline ? 'inline-image' : 'file-image')
            .attr('data-image-ref', file.imageRef)
            .attr('aria-label', `Open ${name}`)
            .on('click', TimelineMessage.OpenedImage({ uri: file.uri }))
            .on('contextmenu', ({ x, y }) => TimelineMessage.OpenedImageMenu({ uri: file.uri, x, y }), { preventDefault: true })
            .children(
              h.img
                .class(styles.image)
                .attr('src', thumb)
                .attr('alt', name)
                .attr('data-tip', name)
                .on('error', TimelineMessage.BrokeImage({ uri: file.uri, src: thumb })),
            )
    }

    /**
     * A person's words with each `@ImageN` they wrote drawn as that picture, in place (DSH's message): the text between
     * them keeps its chips and refs.
     */
    const userTextNodes = (text: string, files: ReadonlyArray<FileRef>, refs: MarkdownRefs<typeof TimelineMessage.Type>) => {
      const byRef = new Map(files.flatMap(file => (file.imageRef !== undefined && Attachments.isImage(file.mediaType) ? [[file.imageRef, file] as const] : [])))
      if (byRef.size === 0) return refNodes(h, text, refs)
      return text.split(imageRefPiece).flatMap((piece, index) => {
        const file = index % 2 === 1 ? byRef.get(piece) : undefined
        return file === undefined ? refNodes(h, piece, refs) : [imageThumb(file, true)]
      })
    }

    const filesView = (files: ReadonlyArray<FileRef>) =>
      h.div
        .class(styles.files)
        .attr('data-part', 'message-files')
        .children(
          ...files.map(file => {
            if (Attachments.isImage(file.mediaType)) return imageThumb(file, false)
            return h.span
              .key(file.uri)
              .class(styles.chip)
              .attr('data-part', 'file-chip')
              .attr('data-tip', file.mediaType)
              .children(
                h.span.class(styles.chipName).children(file.name),
                ...(file.size === undefined ? [] : [h.span.class(styles.chipMeta).children(Attachments.sizeLabel(file.size))]),
              )
          }),
        )

    const toolView = (row: Extract<Item, { _tag: 'Tool' }>) => {
      // The plugin that owns the tool says how its row reads (`ToolView`); a tool nobody describes gets the generic row.
      const view = pageRegistry.of().toolView(TimelineRead.kernelTool(row.tool))
      const resultLine = view === undefined || row.result === undefined ? '' : ToolViews.result(view, { input: row.input, output: row.result.output })
      const open = facts.expanded.includes(row.callId)
      const bodyId = id(`tool-${row.callId}`)
      const label = view === undefined ? Format.toolLabel(row.tool) : view.label
      const summary = view === undefined ? Format.summarizeInput(row.input) : ToolViews.summary(view, row)
      const titled = view?.title === 'summary' && summary !== ''
      const command = commandOf(view, row.input)
      const metaSlot = TimelineTools.metaSlot(row.tool)
      // DSH's ToolRow, one line: the tool's glyph (tinted by its state), its kind, a dot, what it did; the duration sits
      // after it in the plugins' meta. The state is a word only where the person must act or read a failure.
      // One home per fact (owner round 44): while a call waits, the approval card under it names it ("Write lee-1.txt"),
      // so the row keeps its one-line state and names the call only to a screen reader.
      const waiting = row.status === 'approval'
      // A failed call says why in one line: the command is the summary, the error follows it without a press.
      // A change that failed after the person's yes says all of it under the row: they have to read it to the end.
      const usedYesError = TimelineRead.usedYesError(row)
      const failedLine = (row.status === 'failed' || row.status === 'refused') && usedYesError === '' ? TimelineRead.shortError(row.result?.output) : ''
      const head = h.button
        .attr('type', 'button')
        .class(styles.toolHead)
        .attr('data-part', 'tool-head')
        .attr('data-status', row.status)
        .attr('data-own-meta', metaSlot === 'timeline.tool.meta' ? undefined : '')
        .attr('data-tip', statusWords[row.status])
        .attr('aria-expanded', open ? 'true' : 'false')
        .attr('aria-controls', bodyId)
        .attr('aria-label', waiting ? `${statusWords[row.status]}: ${label} ${summary}`.trim() : undefined)
        .on('click', TimelineMessage.ToggledTool({ callId: row.callId }))
        .children(
          // A failure trades the tool's glyph for the cross, as its line in a group does (DSH's ToolCallTree).
          h.span
            .class(row.status === 'failed' ? glyphs.circleX : TimelineTools.icon(view))
            .attr('data-part', 'tool-icon')
            .attr('aria-hidden', 'true'),
          ...(TimelineTools.saysState(view, row.status)
            ? [h.span.class(styles.toolStatus).attr('data-part', 'tool-status').attr('data-status', row.status).children(statusWords[row.status])]
            : [h.span.class(srOnly).children(statusWords[row.status])]),
          ...(waiting
            ? []
            : titled
              ? [h.span.class(srOnly).children(label), h.span.class(classes(styles.toolTitle, truncate)).attr('data-part', 'tool-title').children(summary)]
              : [
                  h.span.class(styles.toolName).children(label),
                  ...(summary === ''
                    ? []
                    : [
                        h.span.class(styles.processSep).attr('aria-hidden', 'true'),
                        h.span.class(classes(styles.toolArgs, truncate)).children(command === undefined ? summary : CommandLines.inline(h, command.command)),
                      ]),
                  ...(resultLine === '' ? [] : [h.span.class(classes(styles.toolResult, truncate)).attr('data-part', 'tool-result').children(resultLine)]),
                ]),
          ...(failedLine === ''
            ? []
            : [
                h.span
                  .class(classes(styles.toolResult, row.status === 'failed' && styles.toolError, truncate))
                  .attr('data-part', 'tool-error')
                  .attr('data-tip', failedLine)
                  .children(failedLine),
              ]),
        )
      // Plugin details beside the row's head (`timeline.tool.meta`, or the tool's own), outside its button.
      const meta = slotItems(h, {
        slot: metaSlot,
        params: {
          threadId: facts.threadId,
          callId: row.callId,
          tool: row.tool,
          at: String(row.at),
          status: row.status,
          clockStyle: h.props.clockStyle ?? 'none',
        },
        key: `meta:${row.key}`,
        onEmit: openedPanel,
      })
      // Slot items are keyed by the row's run-scoped key, not its call id: two runs may reuse a call id (`call-1-0`), and
      // two hosts under one key made the whole timeline fail to draw.
      // A card or an opened body may open a panel (a 3D view of the file a tool showed) or run a page command, as a
      // row's meta can: the same handler, so no card needs the shell to know it.
      // The call travels with the card too: a card that draws what this call produced (the plan a write recorded) reads
      // it here instead of asking a read for the thread's latest state.
      const card = slotItems(h, {
        slot: `timeline.card:${TimelineRead.kernelTool(row.tool)}`,
        params: {
          threadId: facts.threadId,
          callId: row.callId,
          input: JSON.stringify(row.input),
          output: row.result === undefined ? '' : JSON.stringify(row.result.output),
          isError: row.result?.isError === true ? 'true' : 'false',
        },
        key: `card:${row.key}`,
        onEmit: openedPanel,
      })
      // The opened row: the tool's own body when its plugin draws one, the call's JSON otherwise. The call travels with
      // the slot: the page holds it already, and the body decodes it with the tool's own contract.
      const body =
        open && row.cut === undefined
          ? slotItems(h, {
              slot: `timeline.tool.body:${row.tool}`,
              params: {
                threadId: facts.threadId,
                callId: row.callId,
                tool: row.tool,
                input: JSON.stringify(row.input),
                output: row.result === undefined ? '' : JSON.stringify(row.result.output),
                isError: row.result?.isError === true ? 'true' : 'false',
              },
              key: `body:${row.key}`,
              onEmit: openedPanel,
            })
          : []
      const callRow = h.div
        .key(row.key)
        .class(styles.process)
        .attr('data-part', 'tool')
        .attr('data-call', row.callId)
        .attr('data-status', row.status)
        .children(
          meta.length === 0
            ? head
            : h.div.class(styles.toolHeadRow).children(
                head,
                h.span
                  .class(metaSlot === 'timeline.tool.meta' ? styles.toolMeta : styles.toolOwnMeta)
                  .attr('data-part', 'tool-meta')
                  .children(...meta),
              ),
          ...(usedYesError === '' ? [] : [h.p.class(styles.usedYes).attr('data-part', 'used-yes').children(usedYesError)]),
          open
            ? h.div
                .attr('id', bodyId)
                .class(styles.toolBody)
                .attr('data-part', 'tool-body')
                .children(
                  ...(row.cut !== undefined
                    ? [restView(row.cut, row.callId)]
                    : body.length > 0
                      ? body
                      : [
                          ...(command === undefined ? [] : [CommandLines.block(h, command)]),
                          h.pre.class(styles.toolPre).children(...linkNodes(h, Format.prettyJson(row.input))),
                          ...(row.result === undefined
                            ? []
                            : [
                                // The pictures the tool answered with (a screenshot, an image it read), above its JSON.
                                ...TimelineRead.toolImages(row.result.output).map(image =>
                                  embedView(
                                    { kind: 'image', uri: image.uri, name: 'Tool image', alt: '' },
                                    image.uri,
                                    image.width === null || image.height === null
                                      ? noNamedMedia
                                      : { ...noNamedMedia, sizes: { [image.uri]: { width: image.width, height: image.height } } },
                                  ).key(`${row.callId}:${image.uri}`),
                                ),
                                h.pre
                                  .class(classes(styles.toolPre, row.result.isError && styles.toolError))
                                  .children(...linkNodes(h, Format.prettyJson(row.result.output))),
                              ]),
                        ]),
                )
            : h.div.attr('id', bodyId).attr('hidden', ''),
        )
      // A tool whose own card draws the row (a plan card's header) gets no generic row above it.
      return [...(view?.row === 'hidden' ? [] : [callRow]), ...(card.length === 0 ? [] : [h.div.key(`${row.key}:card`).children(...card)])]
    }

    /** An open row whose text or payload is still being read: its size, where the rest will be drawn. */
    const restView = (cut: number, key: string) => {
      const messageId = facts.failedWhole?.[key]
      return typeof messageId === 'string'
        ? h.button
            .class(styles.lines)
            .attr('type', 'button')
            .attr('data-part', 'retry-rest')
            .on('click', TimelineMessage.RetriedWhole({ messageId }))
            .children("Couldn't load the rest. Retry")
        : h.p
            .class(styles.rest)
            .attr('data-part', 'loading-rest')
            .attr('role', 'status')
            .children(`Loading ${TextKit.bytes(cut)}…`)
    }

    /** An opened thought's words, and the line that says the rest is on its way. */
    const thoughtText = (thought: { readonly key: string; readonly text: string; readonly cut?: number }) => [
      h.p.class(styles.thoughtBody).children(...linkNodes(h, thought.text)),
      ...(thought.cut === undefined ? [] : [restView(thought.cut, thought.key)]),
    ]

    /**
     * DSH's process group: "Ran 3 commands, read 2 files" underlined, its icon before. Open, one line per call (its state,
     * what it ran or read in mono, its time); pressing a line opens that call's whole row in its place and washes it.
     * `sole`: the group is an open turn's only child, so its lines draw straight under the turn's header with no second
     * disclosure to open (owner 2026-12-16: opening something twice is bad UX when it is the only item).
     */
    const callsView = (group: Extract<Item, { _tag: 'Calls' }>, sole = false) => {
      const bodyId = id(`calls-${group.key}`)
      const failed = group.calls.filter(call => call.status === 'failed').length
      const refused = group.calls.filter(call => call.status === 'refused').length
      const lineOf = (call: (typeof group.calls)[number]) => {
        const view = pageRegistry.of().toolView(TimelineRead.kernelTool(call.tool))
        const summary = view === undefined ? Format.summarizeInput(call.input) : ToolViews.summary(view, call)
        const label = view === undefined ? Format.toolLabel(call.tool) : view.label
        const titled = view?.title === 'summary' && summary !== ''
        const command = commandOf(view, call.input)
        const metaSlot = TimelineTools.metaSlot(call.tool)
        const unmet = call.status === 'failed' || call.status === 'refused'
        const failedError = unmet ? TimelineRead.shortError(call.result?.output) : ''
        const meta = slotItems(h, {
          slot: metaSlot,
          params: {
            threadId: facts.threadId,
            callId: call.callId,
            tool: call.tool,
            at: String(call.at),
            status: call.status,
            place: 'line',
            clockStyle: h.props.clockStyle ?? 'none',
          },
          key: `meta:${call.key}`,
        })
        return h.li.key(call.key).children(
          h.button
            .attr('type', 'button')
            .class(styles.callLine)
            .attr('data-part', 'call-line')
            .attr('data-call-line', call.callId)
            .attr('data-status', call.status)
            .attr('aria-label', `${statusWords[call.status]}: ${label} ${summary}`.trim())
            .on('click', TimelineMessage.RevealedTool({ callId: call.callId }))
            .children(
              // The tool's own glyph, as its row draws it (DSH's ToolCallTree); a failure trades it for the cross.
              h.span
                .class(call.status === 'failed' ? glyphs.circleX : TimelineTools.icon(view))
                .attr('data-part', 'call-icon')
                .attr('aria-hidden', 'true'),
              ...(titled
                ? [h.span.class(classes(styles.callTitle, truncate)).attr('data-part', 'call-kind').children(summary)]
                : [
                    h.span.class(styles.callKind).attr('data-part', 'call-kind').children(label),
                    ...(summary === ''
                      ? []
                      : [
                          h.span.class(styles.processSep).attr('aria-hidden', 'true'),
                          h.span
                            .class(classes(styles.callText, truncate))
                            .attr('data-part', 'call-text')
                            .children(command === undefined ? summary : CommandLines.inline(h, command.command)),
                        ]),
                  ]),
              ...(unmet && view?.outcome !== 'meta'
                ? [
                    h.span
                      .class(classes(call.status === 'failed' ? styles.callFailed : styles.callText, truncate))
                      .attr('data-part', 'call-failed')
                      .attr('data-tip', failedError === '' ? statusWords[call.status] : failedError)
                      .children(failedError === '' ? statusWords[call.status] : `${statusWords[call.status]} · ${failedError}`),
                  ]
                : []),
              ...(meta.length === 0
                ? []
                : [
                    h.span
                      .class(metaSlot === 'timeline.tool.meta' ? styles.toolMeta : styles.toolOwnMeta)
                      .attr('data-part', 'tool-meta')
                      .children(...meta),
                  ]),
            ),
        )
      }
      /** A thought inside the group: one line, its glyph and the thinking's first line; pressed, it opens under the line. */
      const thoughtLine = (thought: (typeof group.thoughts)[number]) =>
        h.li.key(thought.key).children(
          h.button
            .attr('type', 'button')
            .class(styles.callLine)
            .attr('data-part', 'call-thought')
            .attr('aria-expanded', thought.open ? 'true' : 'false')
            .on('click', TimelineMessage.ToggledTool({ callId: thought.key }))
            .children(
              h.span.class(glyphs.lightbulb).attr('data-part', 'call-icon').attr('aria-hidden', 'true'),
              h.span.class(styles.callKind).children('Thought'),
              h.span.class(styles.processSep).attr('aria-hidden', 'true'),
              h.span.class(classes(styles.thoughtLine, truncate)).attr('data-part', 'call-thought-text').children(firstLine(thought.text)),
            ),
          ...(thought.open ? thoughtText(thought) : []),
        )
      // While a call in the burst runs, the head names it in place; the counts of the settled ones follow it.
      const running = group.calls.findLast(call => call.status === 'running')
      const settled = group.calls.filter(call => call.status !== 'running')
      const runningView = running === undefined ? undefined : pageRegistry.of().toolView(TimelineRead.kernelTool(running.tool))
      const runningWords =
        running === undefined
          ? ''
          : firstLine(runningView === undefined ? Format.summarizeInput(running.input) : ToolViews.summary(runningView, running)) ||
            (runningView === undefined ? Format.toolLabel(running.tool) : runningView.label)
      const lines = group.calls.flatMap((call, index) => [
        ...group.thoughts.filter(thought => thought.before === index).map(thoughtLine),
        facts.expanded.includes(call.callId) ? h.li.key(call.key).children(...toolView(call)) : lineOf(call),
      ])
      if (sole)
        return [
          h.div
            .key(group.key)
            .class(styles.process)
            .attr('data-part', 'calls')
            .attr('data-calls', String(group.calls.length))
            .attr('data-sole', 'true')
            .children(
              h.ul
                .key('calls-body')
                .class(styles.callsBody)
                .attr('data-part', 'calls-body')
                .children(...lines),
            ),
        ]
      return [
        h.div
          .key(group.key)
          .class(styles.process)
          .attr('data-part', 'calls')
          .attr('data-calls', String(group.calls.length))
          .children(
            h.button
              .key('calls-head')
              .attr('type', 'button')
              .class(styles.callsHead)
              .attr('data-part', 'calls-head')
              .attr('data-status', running === undefined ? 'settled' : 'running')
              .attr('aria-expanded', group.open ? 'true' : 'false')
              .attr('aria-controls', bodyId)
              .on('click', TimelineMessage.ToggledCalls({ callId: group.calls[0]?.callId ?? '' }))
              .children(
                h.span.class(styles.callsChevron).attr('data-part', 'calls-chevron').attr('aria-hidden', 'true'),
                h.span.class(glyphs.listChecks).attr('data-part', 'calls-icon').attr('aria-hidden', 'true'),
                ...(running === undefined
                  ? [h.span.class(styles.callsLabel).children(callsLabel(group.calls))]
                  : [
                      h.span
                        .class(classes(styles.callsRunning, truncate))
                        .attr('data-part', 'calls-running')
                        .children(h.span.class(textShimmer).attr('data-shimmer', '').children('Running'), ` ${runningWords}`),
                      settled.length === 0 ? null : h.span.class(styles.callsDone).children(`${String(settled.length)} done`),
                    ]),
                ...(refused === 0 ? [] : [h.span.class(styles.foldRefused).children(`${refused} refused`)]),
                ...(failed === 0 ? [] : [h.span.class(styles.foldFailed).children(`${failed} failed`)]),
              ),
            group.open
              ? h.ul
                  .key('calls-body')
                  .attr('id', bodyId)
                  .class(styles.callsBody)
                  .attr('data-part', 'calls-body')
                  .children(...lines)
              : h.div.key('calls-closed').attr('id', bodyId).attr('hidden', ''),
          ),
      ]
    }

    /** The newest finished answer keeps its actions in view, as DSH's latest turn does. */
    const lastProse = facts.items.findLast(item => item._tag === 'Prose' && !item.live)?.key ?? ''

    /**
     * A message's Copy and what plugins put beside it (`timeline.message.meta`: its time, from the timestamps plugin),
     * DSH's MessageIconActions: the meta before Copy on a person's message, after on an answer.
     */
    const actionsView = (item: Extract<Item, { readonly _tag: 'User' }> | Extract<Item, { readonly _tag: 'Prose' }>, side: 'user' | 'agent') => {
      const copied = model.copied === item.key
      const copy = copyOf(facts, item)
      const cut = item._tag === 'User' && item.cut !== undefined
      const copying = cut && model.copying === item.key && facts.failedWhole?.[MessageLines.key(item.messageId)] === undefined
      const clock =
        item.at === 0
          ? []
          : slotItems(h, {
              slot: 'timeline.message.meta',
              params: {
                threadId: facts.threadId,
                messageId: item.messageId,
                at: String(item.at),
                clockStyle: h.props.clockStyle ?? 'none',
                // Its first words, for a plugin quoting the message (the comments popover): sliced first, since it runs per draw.
                excerpt: TextKit.clip({ text: item.text.slice(0, 400).replaceAll(/\s+/gu, ' ').trim(), max: 280 }),
              },
              key: `message-meta:${item.key}`,
              inline: true,
              // A meta item may run a page command, as a tool row's does: a reading mark follows its reader.
              onEmit: openedPanel,
            })
      const copyButton = h.button
        .attr('type', 'button')
        .class(styles.action)
        .attr('data-part', 'copy-message')
        .attr('data-copy', item.key)
        .attr('aria-label', copied ? 'Copied' : 'Copy message')
        .attr('aria-busy', copying ? 'true' : undefined)
        .attr('data-tip', copied ? 'Copied' : messageCopyTip({ imagesCopy: RichCopy.available() }))
        .on(
          'click',
          cut
            ? TimelineMessage.CopiedCut({ key: item.key, messageId: item.messageId })
            : TimelineMessage.Copied({ key: item.key, text: copy.text, image: copy.image, message: copy.message }),
        )
        .children(h.span.class(copied ? iconMasks.check : iconMasks.copy).attr('aria-hidden', 'true'), copied ? 'Copied' : '')
      const entries = messageEntries(item)
      const chosen = side === 'agent' ? model.answerActions : []
      const row = h.div
        .class(styles.actions)
        .attr('data-part', 'message-actions')
        .attr('data-last', item.key === lastProse ? 'true' : 'false')
      if (chosen.length === 0) {
        const more = messageMenu(item, side, entries)
        return row.children(...(side === 'user' ? [...clock, copyButton, ...more] : [copyButton, ...more, ...clock]))
      }
      // `web.answerActions`: the listed icons in their order, a plugin's action as its own button; the ⋯ keeps the rest.
      // An action whose plugin is off has no entry, so it leaves no gap.
      const inline = new Set(chosen.map(name => `plugin:${name}`))
      return row.attr('data-answer-actions', '').children(
        ...chosen.flatMap(
          (
            name,
          ): ReadonlyArray<
            typeof copyButton | (typeof clock)[number] | ReturnType<typeof messageMenu>[number] | ReturnType<typeof entryButton>
          > => {
          if (name === 'copy') return [copyButton]
          if (name === 'time') return clock
          if (name === 'more')
            return messageMenu(
              item,
              side,
              entries.filter(entry => !inline.has(entry.value)),
            )
          const entry = entries.find(each => each.value === `plugin:${name}`)
          return entry === undefined ? [] : [entryButton(item, entry)]
          },
        ),
      )
    }

    /** A message's plugin actions (`MenuItem` on `message`), filled with it: its seq only once it is posted. */
    const messageEntries = (item: Extract<Item, { readonly _tag: 'User' }> | Extract<Item, { readonly _tag: 'Prose' }>) =>
      pageMenuItems.entries({
        menu: 'message',
        facts: {
          threadId: facts.threadId,
          messageId: item.messageId,
          text: item.text.slice(0, 500),
          title: (item.text.trim().split('\n')[0] ?? '').trim().slice(0, 120),
          ...(item.seq === undefined ? {} : { seq: item.seq }),
        },
      })

    /** One plugin action drawn beside Copy (`web.answerActions`): its icon, its title as the tip and the name. */
    const entryButton = (item: Extract<Item, { readonly _tag: 'User' }> | Extract<Item, { readonly _tag: 'Prose' }>, entry: MenuEntry) =>
      h.button
        .key(`${item.key}:${entry.value}`)
        .attr('type', 'button')
        .class(styles.action)
        .attr('data-part', 'message-action')
        .attr('data-action', entry.value.slice('plugin:'.length))
        .attr('aria-label', entry.label)
        .attr('data-tip', entry.label)
        .on('click', TimelineMessage.RanCommand(pageMenuItems.runArgs(entry)))
        .children(h.span.class(iconMasks[entry.icon !== undefined && isMask(entry.icon) ? entry.icon : 'command']).attr('aria-hidden', 'true'))

    /**
     * The ⋯ beside Copy and its menu: the entries plugins add to a message (`MenuItem` on `message`, VS Code's `menus`),
     * filled with this message. Nothing is drawn while no plugin adds one: Copy is the icon beside it, never a menu row.
     */
    const messageMenu = (
      item: Extract<Item, { readonly _tag: 'User' }> | Extract<Item, { readonly _tag: 'Prose' }>,
      side: 'user' | 'agent',
      entries: ReadonlyArray<MenuEntry>,
    ) => {
      if (entries.length === 0) return []
      const open = model.menu === item.key
      const trigger = id(`message-menu-${domId(item.key)}`)
      // The kit's trigger, as the thread row's ⋯: it places the popup against this button and gives the focus back to it.
      const button = MenuTrigger(h, {
        element: h.button
          .attr('type', 'button')
          .attr('id', trigger)
          .class(styles.action)
          .attr('data-message-menu', item.key)
          .attr('aria-label', 'More message actions')
          .attr('data-tip', 'More'),
        props: { open, popupId: id('message-menu') },
        onPress: TimelineMessage.ToggledMessageMenu({ key: item.key }),
      }).children(h.span.class(iconMasks.dots).attr('aria-hidden', 'true'))
      if (!open) return [button]
      const picked = ({ value }: { readonly value: string }) => {
        const entry = entries.find(each => each.value === value)
        return entry === undefined ? undefined : TimelineMessage.RanCommand(pageMenuItems.runArgs(entry))
      }
      return [
        button,
        Menu(h, {
          key: 'message-menu',
          props: {
            open: true,
            id: id('message-menu'),
            triggerId: trigger,
            items: entries.map(entry => ({ value: entry.value, label: entry.label })),
            side: 'bottom',
            align: side === 'user' ? 'end' : 'start',
          },
          onEmit: {
            Picked: picked,
            Highlighted: () => undefined,
            RequestedQuery: () => undefined,
            Settled: () => undefined,
            RequestedOpen: () => undefined,
            RequestedClose: () => TimelineMessage.ClosedMessageMenu(),
          },
          view: menu =>
            menu.positioner(h.div.class(styles.menuPositioner)).children(
              menu
                .popup(h.div.class(styles.menuPopup))
                .attr('aria-label', 'Message actions')
                .children(
                  ...entries.map(entry =>
                    menu
                      .item({ element: h.div, value: entry.value })
                      .class(styles.menuEntry)
                      .attr('data-message-menu-item', entry.value)
                      .children(
                        h.span.class(iconMasks[entry.icon !== undefined && isMask(entry.icon) ? entry.icon : 'command']).attr('aria-hidden', 'true'),
                        h.span.class(classes(styles.menuLabel, truncate)).children(entry.label),
                      ),
                  ),
                ),
            ),
        }),
      ]
    }

    /**
     * The passages a sent message quotes, with the person's comments (annotations, DSH's quote blocks): numbered, the
     * passage cut to two lines, the comment under it. Pressing one shows the passage where the thread says it.
     */
    const quotesView = (quotes: Extract<Item, { readonly _tag: 'User' }>['quotes']) =>
      h.ol
        .class(styles.quotes)
        .attr('data-part', 'message-quotes')
        .attr('aria-label', quotes.length === 1 ? 'One annotation' : `${quotes.length.toString()} annotations`)
        .children(
          ...quotes.map((quote, index) => {
            const number = (index + 1).toString()
            const at = Quotes.location(quote)
            if (at !== null)
              return h.li.key(`${number}:${at}`).children(
                h.div
                  .class(`${styles.quote} ${styles.quoteStatic}`)
                  .attr('data-part', 'message-quote')
                  .attr('data-quote-file', at)
                  .children(
                    h.span.class(styles.quoteFile).children(at),
                    h.span.class(styles.quoteCode).children(
                      quote.text
                        .split('\n')
                        .find(line => line.trim() !== '')
                        ?.trim() ?? '',
                    ),
                    quote.comment !== '' && h.span.class(styles.quoteComment).children(quote.comment),
                  ),
              )
            return h.li.key(`${number}:${quote.text}`).children(
              h.button
                .attr('type', 'button')
                .class(styles.quote)
                .attr('data-part', 'message-quote')
                .attr('aria-label', `Show annotation ${number} in the thread: ${quote.text}`)
                .on('click', TimelineMessage.RevealedQuote({ root: id('thread-scroll'), text: quote.text, messageId: quote.messageId }))
                .children(
                  h.span.class(styles.quoteMark).attr('aria-hidden', 'true').children('“'),
                  h.span.class(styles.quoteText).attr('data-part', 'message-quote-text').children(quote.text),
                  quote.comment !== '' && h.span.class(styles.quoteComment).children(quote.comment),
                ),
            )
          }),
        )

    const mailRepeats = mailRepeatsOf(facts.items)

    /**
     * An agent author's face (M33): the glyph it declares, else its name's letter, on its tone in a rounded square, the
     * tile the Agents panel and presence draw, so one agent wears one mark in every thread and every turn. Carries its
     * identity so a reader (and a test) can tell which agent across installations spoke.
     */
    const agentFace = (agent: NonNullable<AuthorName['agent']>, name: string) => {
      const glyph = isMask(agent.glyph) ? agent.glyph : ''
      const tone = agentToneSlot(agent)
      return h.span
        .attr('aria-hidden', 'true')
        .attr('data-part', 'author-face')
        .attr('data-agent-identity', agent.identity)
        .attr('data-agent-glyph', glyph === '' ? 'letter' : glyph)
        .attr('data-agent-tone', String(tone))
        .class(classes(styles.face, styles.faceAgent, Identity.tints[tone] ?? Identity.tints[0] ?? ''))
        .children(glyph === '' ? name.slice(0, 1).toUpperCase() : h.span.attr('data-part', 'agent-glyph').class(classes(iconMasks[glyph], styles.faceGlyph)))
    }

    /** "Lee", "Lee and you", "Lee, Kim and you": names as a sentence says them. */
    const spokenList = (names: ReadonlyArray<string>) => {
      const last = names.at(-1) ?? ''
      return names.length < 2 ? last : `${names.slice(0, -1).join(', ')} and ${last}`
    }

    /** One person's face, 18 px unless `size` says otherwise: their picture, else their initial in their colour. */
    const personFace = (profile: AuthorName, size?: string) =>
      profile.kind === 'agent' && profile.agent != null
        ? agentFace(profile.agent, profile.name)
        : h.span
            .attr('aria-hidden', 'true')
            .attr('data-part', 'author-face')
            .class(classes(styles.face, styles.faceColor[profile.color], profile.kind === 'agent' && styles.faceAgent, size ?? false))
            .children(
              profile.initials.slice(0, 1),
              ...(profile.avatar === undefined || profile.kind === 'agent'
                ? []
                : [h.img.attr('src', profile.avatar).attr('alt', '').attr('draggable', 'false').attr('data-part', 'author-photo').class(styles.facePhoto)]),
            )

    /**
     * "with Lee", or "with Lee and you": the others who typed a person's message with its author (M41). The names are
     * the text, read aloud and on a phone alike; the faces only repeat them, so they are hidden from a screen reader.
     */
    const coauthorsLine = (people: ReadonlyArray<Coauthor>, after: boolean) => {
      const names = spokenList(people.map(person => person.name))
      const faces = people.flatMap(person => (person.authorName === undefined ? [] : [personFace(person.authorName, styles.coauthorFace)]))
      return h.span
        .class(styles.coauthors)
        .attr('data-part', 'coauthors')
        .attr('data-tip', `Typed together with ${names}`)
        .children(
          `${after ? '· ' : ''}with ${names}`,
          ...(faces.length === 0
            ? []
            : [
                h.span
                  .class(styles.coauthorFaces)
                  .attr('data-part', 'coauthor-faces')
                  .children(...faces),
              ]),
        )
    }

    /**
     * The line over a message: another author's face (picture, else initial in their colour) and name, then who typed
     * it with them. My own message has a line only when someone typed it with me.
     */
    const authorLine = (item: {
      readonly author: string | undefined
      readonly authorName: AuthorName | undefined
      readonly coauthors?: ReadonlyArray<Coauthor> | undefined
    }) => {
      const people = item.coauthors ?? []
      if (item.author === undefined && people.length === 0) return []
      const profile = item.author === undefined ? undefined : item.authorName
      return [
        h.p
          .class(classes(styles.author, (profile !== undefined || people.length > 0) && styles.authorFaced))
          .attr('data-part', 'author')
          .attr('data-tip', profile?.handle ?? undefined)
          .children(
            ...(profile === undefined ? [] : [personFace(profile)]),
            ...(item.author === undefined ? [] : [item.author]),
            ...(people.length === 0 ? [] : [coauthorsLine(people, item.author !== undefined)]),
          ),
      ]
    }

    /**
     * A mail's head over its body: the sender, the mail it answers as that mail's chip once its read found it (its short
     * id while the read is out or found nothing), and how many identical mails the card stands for.
     */
    const mailHead = (mail: MailText, count: number, refs: MarkdownRefs<typeof TimelineMessage.Type>) => {
      const reply = mail.replyTo === null ? null : { kind: 'mail', target: mail.replyTo }
      const replyLabel = reply === null ? undefined : model.mentionLabels[MentionChips.key(reply)]
      return h.p
        .class(classes(styles.author, styles.mailHead))
        .attr('data-part', 'mail-head')
        .children(
          h.span.class(classes(iconMasks.mail, styles.mailIcon)).attr('aria-hidden', 'true'),
          h.span.attr('data-part', 'mail-from').children(...refNodes(h, mail.from, refs)),
          ...(reply === null
            ? []
            : [
                h.span
                  .attr('data-part', 'mail-reply')
                  .children(
                    'reply to ',
                    replyLabel?.found === true || replyLabel === undefined ? chipView({ ...reply, start: 0, end: 0 }) : reply.target.slice(0, 8),
                  ),
              ]),
          ...(count > 1
            ? [
                h.span
                  .class(styles.mailCount)
                  .attr('data-part', 'mail-count')
                  .children(`×${String(count)}`),
              ]
            : []),
        )
    }

    const itemView = (item: Item, triggerOf: Trigger, options?: { readonly sole?: boolean }): View.Children<typeof TimelineMessage.Type> => {
      return Match.valueTags(item, {
        User: item => {
          // Another agent's `agents_send`: its sender and the mail it answers head the card, the body is the text, and the
          // line telling the model how to answer is left out.
          const mail = item.mail ?? null
          const text = mail?.body ?? item.text
          // A picture embedded in the prose adds height that isn't a line of text.
          const paragraph =
            mail === null &&
            item.messageId !== '' &&
            MessageLines.mayWrap(text) &&
            !item.files.some(file => file.imageRef && Attachments.isImage(file.mediaType) && text.includes(file.imageRef))
          const lineCount = (paragraph ? model.wrapped[item.messageId] : undefined) ?? item.lines ?? text.split('\n').length
          const foldable = lineCount > MessageLines.fold
          const unfolded = facts.expanded.includes(MessageLines.key(item.messageId))
          // Folded until the rest is here: the row then grows in one step, and what the reader looks at below it stays in place.
          const shortened = foldable && (!unfolded || item.cut !== undefined)
          const textId = id(`msg-${item.messageId}-text`)
          // A picture the text names (`@Image2`) is drawn there; the rest stay in the row under the words.
          const named = new Set([...text.matchAll(imageRefPattern)].map(match => match[0]))
          const belowText = item.files.filter(file => file.imageRef === undefined || !named.has(file.imageRef) || !Attachments.isImage(file.mediaType))
          // One bubble holds what the person sent (DSH's r12-img1): the passages they annotated, their words with
          // the chips they picked, then the files. A message of only files keeps its row and no bubble.
          const body =
            text === '' && item.quotes.length === 0
              ? item.files.length === 0
                ? []
                : [filesView(item.files)]
              : [
                  h.div
                    .attr('id', foldable ? textId : undefined)
                    .class(
                      mail === null
                        ? classes(styles.bubble, item.author === undefined && facts.tintOwnMessages !== false ? styles.tintedBubble : styles.greyBubble)
                        : styles.mailBody,
                    )
                    .attr('data-part', mail === null ? 'message-bubble' : 'mail-body')
                    .children(
                      ...(item.quotes.length === 0 ? [] : [quotesView(item.quotes)]),
                      ...(text === ''
                        ? []
                        : [
                            h.div
                              .class(classes(styles.bubbleText, mail !== null && prose, shortened && styles.foldedBubble))
                              .attr('data-part', shortened ? 'message-folded' : 'message-text')
                              .children(
                                // An agent's mail is an agent's answer: Markdown, as its own thread draws it.
                                ...(mail === null
                                  ? paragraph
                                    ? [
                                        h.div
                                          .attr('data-wrap-message', item.messageId)
                                          .children(...userTextNodes(text, item.files, refsOf(item.key, triggerOf))),
                                      ]
                                    : userTextNodes(text, item.files, refsOf(item.key, triggerOf))
                                  : markdownNodes(h, text, { ...refsOf(item.key, triggerOf, { ...noNamedMedia, ...item.named }), breaks: true })),
                              ),
                          ]),
                      ...(belowText.length === 0 ? [] : [filesView(belowText)]),
                    ),
                ]
          return [
            h.div
              .key(item.key)
              .attr('id', item.seq === undefined ? undefined : id(turnRowId(item.seq)))
              .class(classes(mail === null ? styles.turnUser : styles.turnMail, 'group'))
              .attr('data-turn', 'user')
              .attr('data-message-id', item.messageId)
              .attr('data-mail', mail?.id ?? undefined)
              .children(
                ...(mail !== null
                  ? [
                      h.div
                        .class(styles.mailRule)
                        .attr('data-part', 'mail-card')
                        .children(mailHead(mail, mailRepeats.counts.get(item.key) ?? 1, refsOf(item.key, triggerOf)), ...body),
                    ]
                  : [...authorLine(item), ...body]),
                ...(item.cut !== undefined && facts.failedWhole?.[MessageLines.key(item.messageId)] !== undefined
                  ? [restView(item.cut, MessageLines.key(item.messageId))]
                  : foldable
                    ? [
                        h.button
                          .attr('type', 'button')
                          .class(styles.lines)
                          .attr('data-part', 'message-lines')
                          .attr('aria-expanded', unfolded ? 'true' : 'false')
                          .attr('aria-controls', textId)
                          .on('click', TimelineMessage.ToggledLines({ messageId: item.messageId }))
                          .attr('aria-busy', unfolded && item.cut !== undefined ? 'true' : undefined)
                          .children(!unfolded ? `Show all ${lineCount} lines` : item.cut === undefined ? 'Show less' : `Loading ${lineCount} lines…`),
                      ]
                    : []),
                ...steerView(item),
                // On its way: no message exists yet to copy or act on, and the line says so instead of a bare "Working".
                // Held by the server but not read back: an empty line keeps the row's height until its actions take the place.
                ...(item.pending === true
                  ? [item.posted === true ? h.div.class(styles.sending).attr('aria-hidden', 'true') : sendingView(item)]
                  : [actionsView(item, mail === null ? 'user' : 'agent')]),
              ),
          ]
        },
        Prose: item => {
          const streams = item.live && item.over !== true
          return [
            h.div
              .key(item.key)
              .class(classes(styles.turnAgent, 'group'))
              .attr('data-turn', 'agent')
              .attr('data-message-id', item.live ? undefined : item.messageId)
              .attr('id', streams ? id('thread-streaming') : undefined)
              .attr('aria-busy', streams ? 'true' : undefined)
              .children(
                ...authorLine(item),
                h.div.class(classes(prose, streams && styles.liveCaret)).children(
                  ...markdownNodes(
                    h,
                    item.text,
                    // An agent's single newlines are line breaks (QA 2026-12-12 #3: a 3-line answer drew on one line).
                    {
                      ...refsOf(
                        item.key,
                        triggerOf,
                        { media: item.media, unshown: item.unshown, live: item.live, sizes: item.sizes },
                        { messageId: item.messageId, anchored: item.anchor !== undefined && !item.live },
                      ),
                      breaks: true,
                    },
                  ),
                ),
                ...(item.live ? [] : [actionsView(item, 'agent')]),
              ),
          ]
        },
        Tool: item => toolView(item),
        Calls: item => callsView(item, options?.sole === true),
        Part: item => {
          const first = item.parts?.[0]
          const drawn = slotItems(h, {
            slot: `timeline.part:${item.kind}`,
            params: {
              threadId: facts.threadId,
              messageId: first === undefined ? item.messageId : first.messageId,
              at: String(first === undefined ? item.at : first.at),
              data: JSON.stringify(first === undefined ? item.data : first.data),
              text: first === undefined ? item.text : first.text,
            },
            ...(item.parts === undefined
              ? {}
              : {
                  live: {
                    parts: JSON.stringify(
                      item.parts.map(part => ({ messageId: part.messageId, at: part.at, data: JSON.stringify(part.data), text: part.text })),
                    ),
                  },
                }),
            key: item.key,
            onEmit: openedPanel,
          })
          return drawn.length === 0
            ? []
            : [
                h.div
                  .key(item.key)
                  .attr('id', item.seq === undefined ? undefined : id(turnRowId(item.seq)))
                  .class(item.mine === true ? styles.partMine : undefined)
                  .attr('data-turn', item.mine === true ? 'user' : undefined)
                  .attr('data-message-id', item.mine === true ? item.messageId : undefined)
                  .attr('data-part', 'message-part')
                  .attr('data-kind', item.kind)
                  .children(...drawn),
              ]
        },
        Notice: item =>
          item.receipt === true
            ? [
                h.p
                  .key(item.key)
                  .class(styles.receipt)
                  .attr('data-part', 'answer-receipt')
                  .children(...linkNodes(h, item.text)),
              ]
            : [
                h.p
                  .key(item.key)
                  .class(styles.notice)
                  .children(...linkNodes(h, item.text)),
              ],
        // A compaction's summary: the row names it and counts what is inside, and the notes read under it, one section per
        // kind of point, a point that names its message opening it (the same jump a search hit and a quoted passage take).
        Summary: item => [
          h.div
            .key(item.key)
            .class(styles.summary)
            .attr('data-part', 'summary')
            .children(
              h.button
                .attr('type', 'button')
                .class(classes(styles.summaryHead, phoneTargets))
                .attr('data-part', 'summary-head')
                .attr('aria-expanded', item.closed ? 'false' : 'true')
                .on('click', TimelineMessage.ToggledTool({ callId: item.key }))
                .children(
                  h.span.class(iconMasks.chevron).attr('data-part', 'fold-chevron').attr('aria-hidden', 'true'),
                  h.span.class(styles.toolName).children(summaryRow),
                  // What is inside reads on the row too, so a folded summary still says what it holds.
                  h.span
                    .class(styles.summaryCounts)
                    .attr('data-part', 'summary-counts')
                    .children(
                      // One count stays whole and a line may break only between them: "3 follow-ups" is never split.
                      CompactedSummary.counts(item.sections).flatMap(({ title, points }, at) => [
                        ...(at === 0 ? [] : [' · ']),
                        h.span
                          .key(title)
                          .class(styles.summaryCount)
                          .attr('data-part', 'summary-count')
                          .attr('data-count', title)
                          .children(TextKit.plural({ count: points, one: CompactedSummary.names[title] })),
                      ]),
                    ),
                ),
              ...(item.closed
                ? []
                : [
                    h.div
                      .class(styles.summaryBody)
                      .attr('data-part', 'summary-body')
                      .children(
                        ...item.sections.map(section =>
                          h.section
                            .key(section.title)
                            .class(styles.summarySection)
                            .attr('data-part', 'summary-section')
                            .attr('data-section', section.title)
                            .children(
                              h.h4.class(styles.summaryTitle).attr('data-part', 'summary-title').children(CompactedSummary.words[section.title]),
                              h.ul.class(styles.summaryPoints).children(
                                ...section.points.map((point, index) =>
                                  h.li
                                    .key(`${section.title}:${String(index)}`)
                                    .class(styles.summaryPoint)
                                    .attr('data-part', 'summary-point')
                                    .children(
                                      point.seq === null
                                        ? [
                                            h.span
                                              .class(styles.summaryPointBox)
                                              .children(
                                                h.span.class(styles.summaryBullet).attr('data-part', 'summary-bullet').attr('aria-hidden', 'true'),
                                                point.text,
                                              ),
                                          ]
                                        : [
                                            h.button
                                              .attr('type', 'button')
                                              .class(classes(styles.summaryPointBox, styles.summaryLink, phoneTargets))
                                              .attr('data-seq', String(point.seq))
                                              .on('click', TimelineMessage.SoughtPlace({ seq: point.seq }))
                                              .children(
                                                h.span.class(styles.summaryBullet).attr('data-part', 'summary-bullet').attr('aria-hidden', 'true'),
                                                point.text,
                                              ),
                                          ],
                                    ),
                                ),
                              ),
                            ),
                        ),
                      ),
                  ]),
            ),
        ],
        Divider: item => {
          const at = item.after === undefined ? item.at : model.now
          if (item.after !== undefined && !TimelineRead.divides(item.after, at)) return []
          return [h.p.key(item.key).class(styles.divider).attr('data-part', 'divider').children(dividerOf(at, model.now))]
        },
        SideStart: item => [
          h.p
            .key(item.key)
            .class(classes(styles.divider, styles.sideStart))
            .attr('data-part', 'side-start')
            .attr('role', 'separator')
            .children('Side chat starts here'),
        ],
        Since: item => [
          h.p
            .key(item.key)
            .class(styles.since)
            .attr('data-part', 'since')
            .attr('data-seq', String(item.seq))
            .attr('role', 'separator')
            .children(
              model.sinceFacts.threadId === facts.threadId && model.sinceFacts.text !== '' ? `Since you left · ${model.sinceFacts.text}` : 'Since you left',
            ),
        ],
        Working: item => {
          // A turn in line for a run slot does nothing yet: its place, with no shimmer, clock or live work.
          if (item.inLine !== undefined)
            return [
              h.div
                .key(item.key)
                .attr('id', id('thread-working'))
                .class(styles.inLine)
                .attr('data-part', 'in-line')
                .attr('role', 'status')
                .children(
                  item.place === undefined
                    ? item.inLine
                    : SlotWait(h, {
                        key: 'slot-wait',
                        props: { variant: 'line', id: id('slot-wait-line'), threadId: facts.threadId, place: item.place },
                        fallback: () => h.span.children(item.inLine ?? ''),
                      }),
                ),
            ]
          const liveKey = `live:${item.runId === '' ? `since:${String(item.since)}` : item.runId}`
          // A thread mirroring a CLI subagent runs no turn of its own (`runId` is ''), yet its work is live all the
          // same: the turn live view draws under its Working line too.
          const live = slotItems(h, {
            slot: 'timeline.turn.live',
            // `turn: running` tells an item it draws under a turn still at work, not under one that ended.
            params: { threadId: facts.threadId, panel: h.props.panel, runId: item.runId, turn: 'running', since: String(item.since) },
            key: liveKey,
            onEmit: openedPanel,
          })
          const { clock, tool } = workingNow(item)
          // The thread's one line says the turn too, beside what needs the person (owner 2026-12-24). It stands in the lane
          // at the timeline's end, over the messages, glued to the stack above the message box.
          const line = threadLine({ clock, tool, thought: item.thought })
          return [
            h.div
              .key(item.key)
              .attr('id', id('thread-working'))
              .class(styles.working)
              .attr('data-part', 'working')
              .attr('role', 'status')
              .children(
                ...(line.length === 0
                  ? [
                      h.span.class(styles.workingLabel).children(h.span.class(textShimmer).attr('data-shimmer', '').children('Working')),
                      h.span.class(styles.workingClock).children(clock === '' ? '' : `for ${clock}`),
                      ...(tool === ''
                        ? []
                        : [
                            h.span.class(styles.processSep).attr('aria-hidden', 'true'),
                            h.span.class(classes(styles.workingTool, truncate)).attr('data-part', 'working-tool').children(tool),
                          ]),
                      ...(item.thought === '' ? [] : [h.span.class(classes(styles.workingThought, truncate)).children(item.thought)]),
                    ]
                  : [h.span.key('said').class(srOnly).children('Working')]),
                ...(live.length === 0
                  ? []
                  : [
                      h.div
                        .key(liveKey)
                        .class(styles.turnLive)
                        .attr('data-part', 'turn-live')
                        .attr('data-turn-run', item.runId)
                        .children(...live),
                    ]),
              ),
          ]
        },
        Fold: item => [
          h.div
            .key(item.key)
            .class(item.open ? classes(styles.foldActions, styles.foldSticky) : styles.foldActions)
            .attr('data-part', 'fold-head')
            .children(
              h.button
                .attr('type', 'button')
                .class(classes(styles.foldHead, styles.process))
                .attr('data-part', 'fold')
                .attr('data-run', item.runId)
                .attr('aria-expanded', item.open ? 'true' : 'false')
                .on('click', TimelineMessage.ToggledTool({ callId: item.key }))
                .children(
                  h.span.class(iconMasks.chevron).attr('data-part', 'fold-chevron').attr('aria-hidden', 'true'),
                  `Worked for ${TextKit.duration({ millis: item.ms })}`,
                  // The `actions` work summary (`web.workSummary`) leaves the count to the line under the head.
                  ...(item.count === 0
                    ? []
                    : [
                        h.span
                          .class(styles.foldCalls)
                          .attr('data-part', 'fold-calls')
                          .children(` · ${TextKit.plural({ count: item.count, one: 'tool call' })}`),
                      ]),
                  ...(item.refused === 0 ? [] : [h.span.class(styles.foldRefused).attr('data-part', 'fold-refused').children(`${item.refused} refused`)]),
                  ...(item.failed === 0 ? [] : [h.span.class(styles.foldFailed).attr('data-part', 'fold-failed').children(`${item.failed} failed`)]),
                  // The `ruled` work row (`web.workRow`, t3code's) ends with the time the turn ended.
                  ...(item.end === 0
                    ? []
                    : [
                        h.span
                          .class(styles.foldEnd)
                          .attr('data-part', 'fold-end')
                          .children(TextKit.clock({ at: item.end, now: model.now })),
                      ]),
                ),
              h.button
                .attr('type', 'button')
                .class(styles.foldAll)
                .attr('data-part', 'fold-all')
                .attr('aria-label', item.open ? 'Collapse all finished turns in this thread' : 'Expand all finished turns in this thread')
                .on('click', TimelineMessage.SetWorkFolds({ open: !item.open }))
                .children(item.open ? 'Collapse all' : 'Expand all'),
            ),
          // t3code's closed turn: "Read 1 file and ran 1 command" under its head, drawn only with `web.workSummary` set to actions.
          ...(item.open || item.tools.length === 0
            ? []
            : [
                h.div
                  .key(`${item.key}:actions`)
                  .class(styles.foldSummary)
                  .attr('data-part', 'fold-actions')
                  .children(
                    h.span.class(iconMasks.hammer).attr('aria-hidden', 'true'),
                    h.span.class(truncate).children(
                      ToolViews.groupLabel({
                        tools: item.tools,
                        viewOf: tool => pageRegistry.of().toolView(TimelineRead.kernelTool(tool)),
                        join: 'and',
                      }),
                    ),
                  ),
              ]),
        ],
        Thought: item => [
          h.div
            .key(item.key)
            .class(styles.process)
            .attr('data-part', 'thought')
            .children(
              h.button
                .attr('type', 'button')
                .class(styles.thoughtHead)
                .attr('data-part', 'thought-head')
                .attr('aria-expanded', item.open ? 'true' : 'false')
                .on('click', TimelineMessage.ToggledTool({ callId: item.key }))
                .children(
                  h.span.class(glyphs.lightbulb).attr('data-part', 'thought-icon').attr('aria-hidden', 'true'),
                  h.span.class(styles.toolName).children('Thought'),
                  h.span.class(styles.processSep).attr('aria-hidden', 'true'),
                  h.span.class(classes(styles.thoughtLine, truncate)).children(firstLine(item.text)),
                ),
              ...(item.open ? thoughtText(item) : []),
            ),
        ],
        // dshfiles' "Message from another agent 13:04 ⌄": closed, it names what started the turn; open, it says what it said.
        Trigger: item => [
          h.div
            .key(item.key)
            .class(classes(styles.process, styles.trigger))
            .attr('data-part', 'trigger')
            .attr('data-turn-run', item.runId)
            .children(
              h.button
                .attr('type', 'button')
                .class(styles.thoughtHead)
                .attr('data-part', 'trigger-head')
                .attr('aria-expanded', item.open ? 'true' : 'false')
                .on('click', TimelineMessage.ToggledTool({ callId: item.key }))
                .children(
                  h.span.class(glyphs.send).attr('data-part', 'thought-icon').attr('aria-hidden', 'true'),
                  h.span.class(styles.toolName).children(item.label),
                  h.span.class(styles.thoughtLine).children(TextKit.clock({ at: item.at, now: model.now })),
                  h.span.class(iconMasks.chevron).attr('data-part', 'fold-chevron').attr('aria-hidden', 'true'),
                ),
              ...(item.open
                ? [
                    h.div
                      .class(styles.thoughtBody)
                      .attr('data-part', 'trigger-body')
                      .children(
                        h.p.class(styles.triggerLead).children('This started the turn below.'),
                        h.p.class(styles.triggerText).children(...linkNodes(h, item.text)),
                        ...(item.cut === undefined ? [] : [restView(item.cut, item.key)]),
                      ),
                  ]
                : []),
            ),
        ],
        TurnEnd: item => {
          const footer = slotItems(h, {
            slot: 'timeline.turn.footer',
            params: { threadId: facts.threadId, panel: h.props.panel, runId: item.runId, latest: String(item.latest) },
            key: `footer:${item.runId}`,
            onEmit: openedPanel,
          })
          return footer.length === 0
            ? []
            : [
                h.div
                  .key(item.key)
                  .class(styles.turnFooter)
                  .attr('data-part', 'turn-footer')
                  .attr('data-turn-run', item.runId)
                  .attr('data-latest', item.latest ? '' : undefined)
                  .children(...footer),
              ]
        },
      })
    }

    const workingNow = (item: Extract<Item, { readonly _tag: 'Working' }>) => {
      // A command that has run a minute is the turn's work: the line names it instead of only timing the turn
      // (owner 2026-12-22: "not even sure what" it waits on).
      const running = item.tool !== undefined && item.tool !== null && item.tool.state === 'running' ? item.tool : null
      return {
        clock: item.since === 0 ? '' : TextKit.elapsed({ since: item.since, now: model.now }),
        tool: running !== null && running.since > 0 && model.now - running.since >= 60_000 ? CommandNames.title(running) : '',
      }
    }
    const lineProps = h.props.line
    const threadLine = (working?: { readonly clock: string; readonly tool: string; readonly thought: string }) =>
      lineProps === undefined || facts.threadId === ''
        ? []
        : [
            ThreadLine(h, {
              key: `line:${facts.threadId}`,
              props: { threadId: facts.threadId, panel: h.props.panel, ...lineProps, ...(working === undefined ? {} : { working }) },
              onEmit: event => TimelineMessage.ToldLine({ told: event._tag }),
            }),
          ]
    const atWork = facts.items.find((item): item is Extract<Item, { readonly _tag: 'Working' }> => item._tag === 'Working' && item.inLine === undefined)
    const lane = atWork === undefined ? threadLine() : threadLine({ ...workingNow(atWork), thought: atWork.thought })

    // One preview card for every image the rows name: each is one of its triggers.
    return PreviewCard(h, {
      key: 'image-preview',
      props: { open: model.preview.open, triggerId: model.preview.trigger, side: 'top', align: 'start', sideOffset: 6, collisionPadding: 8 },
      onEmit: {
        RequestedOpen: ({ triggerId }) => TimelineMessage.RequestedPreview({ trigger: triggerId }),
        RequestedClose: () => TimelineMessage.ClosedPreview(),
        Settled: () => undefined,
      },
      view: card => {
        // Twenty-four message-shaped groups, about 1,450 px: past a 390 px phone's pane and a tall window's, so the
        // placeholder covers whatever part of the reserved space the reader is looking at.
        const placeholder = (part: string) =>
          h.div
            .key(part)
            .class(styles.earlierPlaceholder)
            .attr('data-part', part)
            .attr('aria-hidden', 'true')
            .children(...Array.from({ length: 24 }, (_, group) => h.div.key(`skeleton:${String(group)}`).children(h.span, h.span, h.span)))
        // Over the grey rows, for a page that failed or takes long: grey that says nothing reads as a page that broke.
        const pageLate = (edge: typeof PageEdge.Type) =>
          facts.late?.edge !== edge
            ? edge === 'later' && facts.newestAsked
              ? [
                  h.div
                    .key('page-late')
                    .class(styles.pageLate)
                    .attr('data-part', 'timeline-newest-asked')
                    .attr('role', 'status')
                    .children('The newest messages are on their way.'),
                ]
              : []
            : [
                h.div
                  .key('page-late')
                  .class(styles.pageLate)
                  .attr('data-part', 'timeline-page-late')
                  .attr('role', 'status')
                  .children(
                    h.span.children(lateLine(facts.late)),
                    h.button.attr('type', 'button').class(styles.pageRetry).on('click', TimelineMessage.RetriedPage({ edge })).children('Retry'),
                  ),
              ]
        const triggerOf: Trigger = triggerId => card.trigger({ element: h.a.attr('id', triggerId) })
        return h.div
          .attr('id', id('messages'))
          .class(styles.timeline)
          .onMount(TimelineRoot({}))
          .attr('role', 'log')
          .attr('aria-label', 'Messages')
          .children(
            ...(facts.earlier
              ? [
                  h.div
                    .key(`history-reserve:${facts.threadId}`)
                    .class(styles.historyReserve)
                    .attr('data-part', 'timeline-history-reserve')
                    .attr('data-opened', String(facts.opened))
                    .attr('data-above', String(facts.above))
                    // A height from the first draw on, never its placeholder's own; the pane's half is written over it.
                    .style({ '--messages-above': String(facts.above) })
                    .onMount(HistoryReserve({ scroller: id('thread-scroll') }))
                    .children(...pageLate('earlier'), placeholder('timeline-earlier-placeholder')),
                  h.div
                    .key(`earlier:${String(facts.opened)}:${facts.items[0]?.key ?? ''}`)
                    .attr('id', id('timeline-earlier'))
                    .attr('data-part', 'timeline-earlier')
                    .attr('aria-hidden', 'true')
                    .class(styles.earlier)
                    .onMount(reachTop),
                ]
              : []),
            ...TimelineFolds.grouped(facts.items, tool => pageRegistry.of().hasItems(`timeline.card:${TimelineRead.kernelTool(tool)}`)).flatMap(entry => {
              if (entry._tag === 'Row') return mailRepeats.folded.has(entry.item.key) ? [] : itemView(entry.item, triggerOf)
              const { fold, rows } = entry
              const open = fold?.open === true
              return [
                // An open turn's work in one box: its header sticks to the top while its rows scroll under it, and a
                // Collapse row after them folds the turn back without scrolling up to it (VS Code's sticky scroll).
                h.div
                  .key(entry.key)
                  .class(open ? classes(styles.workBox, styles.foldGroup, styles.group) : styles.workBox)
                  .attr('data-part', open ? 'fold-group' : 'turn-work')
                  .attr('data-run', fold?.runId)
                  .children(
                    ...(fold === undefined ? [] : itemView(fold, triggerOf)),
                    ...rows.flatMap(row => itemView(row, triggerOf, { sole: open && rows.length === 1 && row._tag === 'Calls' })),
                    ...(fold === undefined || !open
                      ? []
                      : [
                          h.button
                            .key('fold-collapse')
                            .attr('type', 'button')
                            .class(styles.foldCollapse)
                            .attr('data-part', 'fold-collapse')
                            .on('click', TimelineMessage.ToggledTool({ callId: fold.key }))
                            .children(h.span.class(iconMasks.chevron).attr('data-part', 'fold-chevron').attr('aria-hidden', 'true'), 'Collapse'),
                          // The turn's line, from its header down to the work's end: pressing it folds the turn back, and the
                          // header keeps the one tab stop and the one name a reader hears (GitHub's thread line).
                          h.button
                            .key('fold-guide')
                            .attr('type', 'button')
                            .attr('tabindex', '-1')
                            .attr('aria-hidden', 'true')
                            .attr('data-part', 'fold-guide')
                            .class(styles.groupGuide)
                            .on('click', () => TimelineMessage.ToggledTool({ callId: fold.key })),
                        ]),
                  ),
              ]
            }),
            // While a jump lands, the mark holds its line without watching for the end: a mark that came in after the
            // landing would push every row above it, the one the reader jumped to included.
            ...(facts.later === null
              ? []
              : facts.landing
                ? [h.div.key('later:landing').attr('data-part', 'timeline-later').attr('aria-hidden', 'true').class(styles.earlier)]
                : [
                    h.div
                      .key(`later:${String(facts.opened)}:${String(facts.later)}`)
                      .attr('data-part', 'timeline-later')
                      .attr('aria-hidden', 'true')
                      .class(styles.earlier)
                      .onMount(reachEnd),
                  ]),
            // Always there, empty: it measures the rows before the first ones below the reader are let go.
            h.div
              .key(`later-reserve:${facts.threadId}`)
              .class(styles.historyReserve)
              .style({ display: 'none' })
              .attr('data-part', laterPart)
              .attr('data-later', facts.later === null ? undefined : String(facts.later))
              .attr('data-below', String(facts.below))
              .attr('data-opened', String(facts.opened))
              .attr('data-jumped-to', facts.jumpedTo === '' ? undefined : facts.jumpedTo)
              .onMount(LaterReserve({ scroller: id('thread-scroll') }))
              .children(...(facts.later === null ? [] : [...pageLate('later'), placeholder('timeline-later-placeholder')])),
            ...lane.map(line => h.div.key('thread-lane').class(styles.lane).attr('data-part', 'thread-lane').children(line)),
            card.portal(h.div)?.children(
              card.positioner(h.div.class(styles.previewPositioner)).children(
                card
                  .popup(h.div.class(styles.previewPopup))
                  .attr('data-image-preview', model.preview.uri)
                  .children(...previewBody()),
              ),
            ),
          )
      },
    })
  },
}).pipe(Component.provide([PrepareCodeBlock.layer]))
