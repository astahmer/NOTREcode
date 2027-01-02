import { Mount, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { agentQueueList, QueuedMessage, QueueHold } from '../queue-contracts.ts'
import { Quotes } from '@notrecode/threads/contracts'
import { Effect, Schedule, Schema, Stream } from 'effect'
import { classes, inlineError, phoneTargets, popupHeight, srOnly } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { unlessNotExposed } from '@notrecode/web-plugin/unless-not-exposed'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Link } from '@notrecode/web-plugin/link'
import { gripGlyph } from '@notrecode/web-plugin/grip'
import { DragRows, RowDrag, RowDrags, rowGrip } from '@notrecode/web-plugin/row-drag'
import { Menu } from '@notrecode/web-plugin/menu'
import { KernelClient } from '@notrecode/web-plugin/client'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { QueueChange } from '@notrecode/threads/web/queue-change'
import { Uploading, uploadingWords } from '@notrecode/threads/web/uploading'
import { CommandNames, leavesCommand, SteerLines } from '@notrecode/threads/web/steer-lines'
import { SteerStatus, SteerWait } from '@notrecode/threads/timeline'
import { RunWaits } from '@notrecode/runs/contracts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { stackBanner, stackCard, stackIcons, stackReadable, stackRow, stackText } from '@notrecode/web-plugin/stack-card'
import { ShortcutKeys } from '@notrecode/web-plugin/shortcut-keys'
import { StripFold } from '@notrecode/web-plugin/strip-fold'

/**
 * The thread's queued messages, the bottom card of DSH's stack above the composer: what a person queued while a turn
 * ran (`agent.queue.list`), top first, each sent as its own turn once the running one completes. A header says how many
 * and folds the list; each row has a drag handle (pointer or touch; Alt+↑/↓ on a focused row), the text, and on the
 * right Send now. ↑ ↓, edit, move to another thread and delete stand beside it once the row is pointed at or focused; a
 * finger, a phone and a narrow pane get them in one "…" menu, so the text keeps its width. Send now answers in the row as it does under a sent message (`SteerLines`): what it
 * stops while it is on its way, or why it did not go. Every action is a `QueueChange` the row emits: the thread panel runs it
 * (`page.thread.queue`, the same command a driver calls) and reads the queue again by raising `version`. A move is drawn
 * at once and confirmed by that read. An empty queue draws nothing.
 */

/**
 * `version` changes whenever the queue may have: the panel queued or changed a message, or a turn started or ended.
 * `paused`: the thread's last turn was stopped or failed, which sends nothing from the queue until a person does.
 */
const QueueProps = Schema.Struct({
  /** The tab that draws the card: two tabs on one thread fold apart. */
  panel: Schema.String,
  threadId: Schema.String,
  version: Schema.String,
  busy: Schema.Boolean,
  paused: Schema.NullOr(Schema.Literals(['stopped', 'failed'])),
  /** Drafts this page pressed into the queue and the card has not read back: drawn at once, marked pending. */
  pending: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      text: Schema.String,
      state: Schema.Literals(['sending', 'queued', 'checking', 'unconfirmed']),
      uploading: Schema.NullOr(Uploading),
      kept: Schema.Boolean,
      lost: Schema.Int,
    }),
  ),
  /** The Send now pressed on each queued message, by its id: on its way, or why it did not go. */
  sends: Schema.Record(Schema.String, SteerStatus),
  /** Send all was pressed, here, by its shortcut or from the palette: every waiting row goes. */
  sendingAll: Schema.NullOr(Schema.Literals(['sending', 'slow'])),
  /** The rows whose message the thread already shows: each says it goes until the queue is read again without it. */
  landed: Schema.Array(Schema.String),
  /** The call the running turn is in while one is on its way: what that Send now does not wait for. */
  wait: Schema.NullOr(SteerWait),
})

/** Words of the header's one line; `wide` ones are left out on a phone. */
interface HeldWord {
  readonly text: string
  readonly wide?: true
}

/** Why the queue holds: the header's few words, and the whole of it over the open rows. */
interface HeldLine {
  readonly words: ReadonlyArray<HeldWord>
  readonly why: string
  /** The words name the step that ends the wait. */
  readonly wayOut?: true
}

const heldWords = (input: { readonly held: QueueHold | null; readonly paused: 'stopped' | 'failed' | null }): HeldLine => {
  const refill = input.held?.continuesAt ?? null
  if (refill !== null) {
    const at = RunWaits.clock({ at: refill, now: WallClock.currentTimeMillis() })
    return { words: [{ text: `until ${at}` }, { text: ' · usage limit', wide: true }], why: `Goes on by itself at ${at}, when the usage limit refills.` }
  }
  if (input.paused !== 'failed')
    return { words: [{ text: 'you stopped it' }, { text: ' · send to go on', wide: true }], why: 'You stopped the turn. Send to go on.' }
  // The failed turn's own line has the provider's words; the queue says what gets past them, beside its Send now.
  if (input.held?.limit === true)
    return {
      words: [{ text: 'limit' }, { text: ' reached', wide: true }, { text: ' · switch account' }],
      wayOut: true,
      why: 'The turn reached a limit, and nothing goes on by itself. Switch the account, or send to try again.',
    }
  // The whole reason reads in the open row, the tip and the failed turn's own line: cut in half here, it told nothing.
  const reason = input.held?.reason
  return {
    words: [{ text: 'the turn failed' }, { text: ' · send to go on', wide: true }],
    why: `Send to go on. The turn failed${reason === undefined ? '.' : `: ${reason}`}`,
  }
}

export const QueueMessage = UiSchema.TaggedEnum({
  Loaded: { messages: Schema.Array(QueuedMessage), paused: Schema.Boolean, held: Schema.NullOr(QueueHold), at: Schema.optionalKey(Schema.Number) },
  Aged: { now: Schema.Number },
  Failed: { message: Schema.String },
  /** The names of the other people whose messages wait, by participant id. */
  Named: { writers: Schema.Record(Schema.String, Schema.String) },
  /** The first read, or the add of these pressed drafts, has no answer after `patience`. */
  Waited: { ids: Schema.Array(Schema.String) },
  /** An unconfirmed draft's Send again, and Edit and Delete on any draft the server has not confirmed. */
  PressedAgain: { id: Schema.String },
  PressedTakeBack: { id: Schema.String },
  PressedDiscard: { id: Schema.String },
  Toggled: {},
  PauseToggled: {},
  /** The header's Send all. */
  PressedSendAll: { mode: Schema.optionalKey(Schema.Literals(['next', 'split'])) },
  Pressed: { id: Schema.String, change: QueueChange },
  /** The rows' drag: where the carried row would land, that it was dropped there, or that it was cancelled. */
  Dragged: { drag: RowDrag },
  /** A row's "N images" or one of its @ImageN names: the gallery opens on that picture. */
  OpenedImages: { id: Schema.String, imageRef: Schema.NullOr(Schema.String) },
  /** The row asks for the Move to thread… dialog. */
  StartedPick: { id: Schema.String },
  /** The "…" of a row, where no pointer hovers: its menu opens, or closes when it is open. */
  PressedMore: { id: Schema.String },
  ClosedMore: {},
})

const QueuedImage = Schema.Struct({ uri: Schema.String, name: Schema.String })

export const QueueEvents = UiSchema.TaggedEnum({
  Change: { id: Schema.String, change: QueueChange },
  /** The pictures a queued message carries, the one to open first. */
  OpenImages: { images: Schema.Array(QueuedImage) },
  /** The stored queue was read again: the panel's answered pending rows can go. */
  Read: { grouped: Schema.optionalKey(Schema.Boolean), ids: Schema.Array(Schema.String), sendable: Schema.Number },
  /** Send an unconfirmed draft again, put it back in the composer, or forget it. */
  SendAgain: { id: Schema.String },
  TakeBack: { id: Schema.String },
  Discard: { id: Schema.String },
  /** The header's pause button: pause the thread's queue, or resume it. */
  Pause: { paused: Schema.Boolean },
  /** The header's Send all: the whole queue goes now, in order. */
  SendAll: { mode: Schema.optionalKey(Schema.Literals(['next', 'split'])) },
  /** A row's Move to thread…: the panel asks which thread, then answers a `Transfer` change. */
  PickThread: { id: Schema.String },
})

/** A queued message's pictures in the order its words name them, `first` leading. */
const imagesOf = (queued: QueuedMessage, first: string | null) => {
  const images = queued.attachments.flatMap(part =>
    part._tag === 'AttachmentRef' && part.mediaType.startsWith('image/')
      ? [{ uri: part.uri, name: part.name ?? part.imageRef ?? part.uri, imageRef: part.imageRef }]
      : [],
  )
  const at =
    first === null
      ? 0
      : Math.max(
          0,
          images.findIndex(image => image.imageRef === first),
        )
  return [...images.slice(at), ...images.slice(0, at)].map(image => ({ uri: image.uri, name: image.name }))
}

/** `@ImageN` the way the composer draws it: an accent name that opens its picture, the rest of the words as typed. */
const imageRefPattern = /(?<![\p{L}\p{N}_@])@Image[1-9]\d*(?![\p{L}\p{N}_])/gu

/** A queued message's words split at each @ImageN it carries a picture for, so the row draws those as the composer does. */
const segmentsOf = (queued: QueuedMessage) => {
  const carried = new Set(queued.attachments.flatMap(part => (part._tag === 'AttachmentRef' && part.imageRef !== undefined ? [part.imageRef] : [])))
  const segments: Array<{ readonly _tag: 'Words'; readonly text: string } | { readonly _tag: 'Image'; readonly imageRef: string }> = []
  let at = 0
  if (carried.size > 0)
    for (const match of queued.text.matchAll(imageRefPattern)) {
      if (!carried.has(match[0])) continue
      segments.push({ _tag: 'Words', text: queued.text.slice(at, match.index) }, { _tag: 'Image', imageRef: match[0] })
      at = match.index + match[0].length
    }
  segments.push({ _tag: 'Words', text: queued.text.slice(at) })
  return segments
}

const QueueModel = Schema.Struct({
  messages: Schema.Array(QueuedMessage),
  /** Who wrote the messages of others, by participant id: a person's own rows name nobody. */
  writers: Schema.Record(Schema.String, Schema.String),
  /** The queue was read once: before that, an empty `messages` says nothing. */
  read: Schema.Boolean,
  readVersion: Schema.NullOr(Schema.String),
  readAt: Schema.Number,
  now: Schema.Number,
  /** No answer after `patience`: to the first read, and to the add of these drafts. */
  late: Schema.Boolean,
  slow: Schema.Array(Schema.String),
  /** A person paused the thread's queue: nothing moves it but a resume or a Send now. */
  paused: Schema.Boolean,
  /** The failed turn the queue waits behind, and why it failed. */
  held: Schema.NullOr(QueueHold),
  error: Schema.String,
  /** The header's fold: the rows hide, the header stays. */
  folded: Schema.Boolean,
  drag: Schema.NullOr(Schema.Struct({ id: Schema.String, over: Schema.Int })),
  /** The row whose "…" menu is open. */
  more: Schema.NullOr(Schema.String),
})

const decodeWriters = Schema.decodeUnknownEffect(Schema.Struct({ profiles: Schema.Array(Schema.Struct({ participant: Schema.String, name: Schema.String })) }))

/** Names the other people with a message in the queue. Without their profiles a row names them by participant id. */
const namesWriters = (messages: ReadonlyArray<QueuedMessage>): Stream.Stream<typeof QueueMessage.Type, never, KernelClient> =>
  Stream.unwrap(
    KernelClient.use(client => {
      const ids = [
        ...new Set(messages.flatMap(({ sender }) => (sender === null || sender.kind !== 'human' || sender.id === client.participant.id ? [] : [sender.id]))),
      ]
      if (ids.length === 0) return Effect.succeed(Stream.empty)
      return client.invokeById('participants.resolve', { ids }, { readOnly: true }).pipe(
        Effect.flatMap(decodeWriters),
        Effect.map(({ profiles }) => profiles),
        Effect.orElseSucceed(() => []),
        Effect.map(profiles => {
          const names = new Map(profiles.map(({ participant, name }) => [participant, name]))
          return Stream.succeed(QueueMessage.Named({ writers: Object.fromEntries(ids.map(id => [id, names.get(id) ?? id])) }))
        }),
      )
    }),
  )

/**
 * The queue as stored, read again whenever the panel raises `version` (it changed it, or a turn started or ended). While it
 * waits for a refill it is read each minute too: an account gets room without any turn, and Send now then waits no longer.
 */
const watchQueue = ([threadId]: readonly [string, string]) =>
  Stream.fromEffectSchedule(
    KernelClient.use(client =>
      client.invoke(agentQueueList, { threadId }).pipe(
        Effect.map(found => QueueMessage.Loaded({ ...found, at: WallClock.currentTimeMillis() })),
        Effect.catch(error =>
          Effect.succeed(
            unlessNotExposed<typeof QueueMessage.Type>(error, {
              quiet: QueueMessage.Loaded({ messages: [], paused: false, held: null }),
              failed: said => QueueMessage.Failed({ message: `Could not read the queue: ${said}` }),
            }),
          ),
        ),
      ),
    ),
    Schedule.spaced('1 minute'),
  ).pipe(
    Stream.takeUntil(message => message._tag === 'Loaded' && (message.held?.continuesAt ?? null) === null),
    Stream.flatMap((message): Stream.Stream<typeof QueueMessage.Type, never, KernelClient> =>
      message._tag === 'Loaded' ? Stream.concat(Stream.succeed(message), namesWriters(message.messages)) : Stream.succeed(message),
    ),
  )

/** How long a call may stay unanswered before the card says what it waits for. */
const patience = '2500 millis'

/** The rows' handles drag the queue into another order (`RowDrags`): a press on a grip, a move, a drop or an Escape. */
export const queueDrag = DragRows({ row: 'data-queued', grip: 'data-queue-grip' })

const action = css.class({
  display: 'inline-flex',
  flex: 'none',
  alignItems: 'center',
  justifyContent: 'center',
  width: '28px',
  height: '28px',
  padding: 0,
  border: 0,
  borderRadius: 'sm',
  backgroundColor: 'transparent',
  color: 'fg-subtle',
  cursor: 'pointer',
  _hover: { backgroundColor: 'bg-hover', color: 'fg' },
  _disabled: { opacity: 0.4, cursor: 'default' },
  _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
})

const styles = {
  /** The row's fold, all of its line but the button at its end. */
  header: css.class({ alignSelf: 'stretch', _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' } }),
  /** A phone's row with Send again on it: the message takes a second line, or eight letters of it are left. */
  twoLines: css.class({ phone: { flexWrap: 'wrap', alignContent: 'center', $raw: { lineHeight: '20px', paddingBlock: '4px' } } }),
  fullLine: css.class({ phone: { flex: '0 0 100%' } }),
  /** The folded row's second line: under its title, past the fold's mark (16 px) and the gap after it (6 px). */
  underTitle: css.class({ phone: { flex: '0 0 100%', boxSizing: 'border-box', $raw: { paddingInlineStart: '22px' } } }),
  /** The shortcut beside Send all's words, where a keyboard and the room for it are. */
  keys: css.class({ marginInlineStart: '4px', color: 'fg-muted', phone: { display: 'none' }, touch: { display: 'none' }, paneNarrow: { display: 'none' } }),
  playback: css.class({ justifyContent: 'center', phone: { minWidth: 'tap' }, touch: { minWidth: 'tap' } }),
  headerState: css.class({ flex: 'none', color: 'fg-muted', '&[data-needs]': { color: 'warning', fontWeight: 'semibold' } }),
  /** What runs next, cut to one line. */
  next: css.class({ minWidth: 0, flex: 1, color: 'fg-muted', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  /** Why the queue holds: one line, and on a phone up to two small ones inside the same 44 px, so a time with its day is never cut. */
  hold: css.class({
    minWidth: 0,
    flex: 1,
    color: 'fg-muted',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    phone: { whiteSpace: 'normal', fontSize: 'xs', maxHeight: '36px', $raw: { lineHeight: '18px' } },
  }),
  /** The step that ends the wait, on one line on a phone too, in the colour of the state it stands in for there. */
  wayOut: css.class({
    minWidth: 0,
    flex: 1,
    color: 'fg-muted',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    phone: { fontSize: 'xs', color: 'warning' },
  }),
  /** That a message sent by hand waits as well: small, under the button it is about. */
  sendWaits: css.class({
    margin: 0,
    paddingLeft: 1.5,
    paddingRight: 1,
    paddingBottom: 1,
    color: 'fg-muted',
    fontSize: 'xs',
    textAlign: 'end',
  }),
  /** Left out on a phone, where Send now and the tip say it: broken over two lines it began with its dot. */
  wide: css.class({ phone: { display: 'none' } }),
  /** The whole reason, over the open queue's rows: it runs over several lines, on a phone too. */
  paused: css.class({
    margin: 0,
    $raw: { paddingLeft: '28px' },
    '[data-part="thread-status"][data-open]:not(:has([data-dock-approval])) &': { $raw: { paddingLeft: '40px' } },
    paddingRight: 1.5,
    paddingBottom: 0.5,
    color: 'fg-muted',
    fontSize: 'sm',
    overflowWrap: 'anywhere',
  }),
  list: css.class({
    display: 'flex',
    flexDirection: 'column',
    margin: 0,
    padding: 0,
    paddingBottom: 0.5,
    listStyle: 'none',
    ':root[data-stack-unwrap="upward"] [data-part="thread-status"] :has(> [data-row-fold]) > &': { paddingTop: 0.5, paddingBottom: 0 },
  }),
  row: css.class({
    display: 'flex',
    /**
     * The line starts at the top, so a text that unfolds further lines grows the row under its own first line and never
     * moves the grip or the icons beside it (owner 2026-12-22: a press on a row's words moved them). The block inset and
     * the words' 28 px line box put that top where a centred line sat, so a folded row reads as it did.
     */
    alignItems: 'flex-start',
    boxSizing: 'border-box',
    gap: 1,
    minHeight: '36px',
    paddingInline: 1,
    paddingBlock: 0.5,
    borderRadius: 'md',
    // The drop line: a transparent edge on each side that turns accent where the dragged row would land.
    borderBlockWidth: '2px',
    borderInlineWidth: 0,
    borderStyle: 'solid',
    borderColor: 'transparent',
    color: 'fg',
    fontSize: 'sm',
    lineHeight: 2.154,
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    '&[data-dragging="true"]': { opacity: 0.5 },
    '&[data-drop="before"]': { borderTopColor: 'accent' },
    '&[data-drop="after"]': { borderBottomColor: 'accent' },
    phone: { minHeight: 'tap', gap: 0.5, paddingInline: 0.5, paddingBlock: 0, lineHeight: 3.385 },
  }),
  text: css.class({ minWidth: 0, flex: 1 }),
  /** Who wrote a row that is not the reader's own; the words keep the room a long name would take. */
  writer: css.class({ flex: 'none', maxWidth: '30%', fontSize: 'xs', color: 'fg-muted' }),
  /** A draft the server has not stored yet: muted, no grip and no actions until its stored row replaces it. */
  pending: css.class({ color: 'fg-muted', $raw: { paddingLeft: '12px' }, phone: { $raw: { paddingLeft: '12px' } } }),
  /** An unconfirmed one on a phone: its words have the first line, its state and its buttons the second. */
  stacked: css.class({ phone: { flexWrap: 'wrap', justifyContent: 'flex-end' } }),
  stackedState: css.class({ phone: { flex: 1, minWidth: 0, maxWidth: 'none', alignSelf: 'center', lineHeight: 1.5 } }),
  actions: css.class({
    display: 'flex',
    flex: 'none',
    alignItems: 'center',
    gap: 0.25,
    opacity: 0.6,
    transitionProperty: 'opacity',
    transitionDuration: 'fast',
    _groupHover: { opacity: 1 },
    _focusWithin: { opacity: 1 },
    touch: { opacity: 1 },
  }),
  /** The words end where they end, and what the message carries stands right behind them. */
  textCarrying: css.class({ minWidth: 0, flex: '0 1 auto' }),
  /** On the first line of the words, in that line's own box, with the free room of the row behind it. */
  carries: css.class({
    flex: 'none',
    display: 'inline-flex',
    alignItems: 'center',
    height: '28px',
    marginInlineEnd: 'auto',
    phone: { height: 'tap' },
    gap: '2',
    fontSize: 'xs',
    color: 'fg-muted',
    whiteSpace: 'nowrap',
    fontVariantNumeric: 'tabular-nums',
    backgroundColor: 'transparent',
    borderWidth: '0',
    padding: '0',
  }),
  carriesOpen: css.class({ cursor: 'zoom-in', _hover: { color: 'fg' } }),
  carriedGlyph: css.class({ display: 'inline-flex', alignItems: 'center', gap: '0.5' }),
  carriedIcon: css.class({ width: '12px', height: '12px' }),
  imageRef: css.class({ color: 'accent', cursor: 'zoom-in', whiteSpace: 'nowrap' }),
  /** A row that did not go out: its state in words, the reason on hover and focus. */
  /** A reason can be a sentence: it wraps in its half of the row, so a phone shows all of it without a tooltip. */
  state: css.class({
    flex: 'none',
    maxWidth: '50%',
    fontSize: 'xs',
    color: 'fg-muted',
    '&[data-state="failed"]': { color: 'danger' },
    '&[data-state="uncertain"]': { color: 'warning' },
  }),
  /** A message on its way: the word a sent one shows, and what is stopped for it, on the row's own line. */
  going: css.class({
    flex: '0 1 auto',
    minWidth: 0,
    maxWidth: '60%',
    paddingInline: 0.5,
    fontSize: 'xs',
    // The line box of the row's own words, so both read on one line.
    $raw: { lineHeight: '28px' },
    color: 'fg-muted',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    // The height of the actions it stands in for, so the row keeps its box.
    phone: { height: 'tap', $raw: { lineHeight: '44px' } },
  }),
  /** A row that says why it did not go: the reason takes the line under the words, whole. */
  explained: css.class({ flexWrap: 'wrap' }),
  reason: css.class({
    flex: '0 0 100%',
    boxSizing: 'border-box',
    margin: 0,
    $raw: { paddingLeft: '28px' },
    paddingBottom: 0.5,
    fontSize: 'xs',
    lineHeight: 1.5,
    color: 'fg-muted',
    '&[data-tone="refused"]': { color: 'danger-ink' },
    phone: { $raw: { paddingLeft: '36px' } },
  }),
  /**
   * All but Send now: unseen until the row is pointed at or focused, in room of their own so nothing moves under the
   * pointer. Where nothing hovers, or the text needs the room, the "…" menu holds them.
   */
  others: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.25,
    opacity: 0,
    transitionProperty: 'opacity',
    transitionDuration: 'fast',
    _groupHover: { opacity: 1 },
    '.group:focus-within &': { opacity: 1 },
    phone: { display: 'none' },
    touch: { display: 'none' },
    paneNarrow: { display: 'none' },
  }),
  more: css.class({ display: 'none', phone: { display: 'flex' }, touch: { display: 'flex' }, paneNarrow: { display: 'flex' } }),
  /** Until the kit has placed the menu (`--anchor-width` written) it sits at the page's corner: see-through, and no press lands on it. */
  menuPositioner: css.class({
    margin: 0,
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    overflow: 'visible',
    outline: 'none',
    '&:not([style*="--anchor-width"])': { opacity: 0, pointerEvents: 'none' },
  }),
  menuPopup: css.class({
    display: 'flex',
    flexDirection: 'column',
    minWidth: '220px',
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
    fontSize: 'md',
    cursor: 'pointer',
    outline: 'none',
    '&[data-highlighted]': { backgroundColor: 'bg-hover' },
    '&[data-disabled]': { color: 'fg-subtle', cursor: 'default' },
    phone: { minHeight: 'tap' },
    touch: { minHeight: 'tap' },
  }),
  menuIcon: css.class({ flex: 'none', color: 'fg-muted' }),
}

/** How many messages Send all would send into a running turn: none once that turn refused the first. */
const sendableOf = (messages: ReadonlyArray<QueuedMessage>) =>
  messages[0]?.heldBy === null && !messages.some(row => row.grouped) ? messages.filter(message => message.state === 'queued').length : 0

const counted = (count: number, one: string) => (count === 0 ? [] : [`${count} ${one}${count === 1 ? '' : 's'}`])

/**
 * What a queued message carries besides its words, which goes out with it: its pictures, files and annotations (the
 * annotations plugin moves the composer's drafts into the row it queues). `''` for words alone.
 */
const carriedCounts = (attachments: QueuedMessage['attachments']) => {
  const files = attachments.flatMap(part => (part._tag === 'AttachmentRef' ? [part] : []))
  const images = files.filter(file => file.mediaType.startsWith('image/')).length
  return { images, files: files.length - images, annotations: Quotes.of(attachments).length }
}

const carried = (attachments: QueuedMessage['attachments']): string => {
  const counts = carriedCounts(attachments)
  return [...counted(counts.images, 'image'), ...counted(counts.files, 'file'), ...counted(counts.annotations, 'annotation')].join(' · ')
}

/** The glyphs a row draws for what it carries (dshfiles' muted icon and count), the words staying its accessible name. */
const carriedGlyphs = (attachments: QueuedMessage['attachments']) => {
  const counts = carriedCounts(attachments)
  return [
    { icon: iconMasks.image, count: counts.images },
    { icon: iconMasks.file, count: counts.files },
    { icon: iconMasks.chat, count: counts.annotations },
  ].filter(glyph => glyph.count > 0)
}

/**
 * What a row that is not simply waiting says about itself: sending, who refused it and why, that a send refused for now
 * is tried again by itself, or maybe already sent. `null` for a row that only waits its turn.
 */
const stateWordsOf = (queued: QueuedMessage): string | null => {
  switch (queued.state) {
    case 'sending':
      return 'Sending…'
    case 'uncertain':
      return 'Maybe sent'
    case 'failed':
      return queued.error ?? 'Not sent, and no reason was given'
    case 'queued': {
      if (queued.retryAt === null) return null
      // A recovered send uses zero for immediate retry, not a calendar date.
      const next = queued.retryAt === 0 ? 'Retries now' : `Retries at ${RunWaits.clock({ at: queued.retryAt, now: WallClock.currentTimeMillis() })}`
      return queued.error === null ? next : `${next} · ${queued.error}`
    }
  }
}

/** The turn that refused this message reads none until it ends: said on the row while that turn runs, also after a reload. */
const cannotInterrupt = 'This turn can’t take messages while it works. Stop it to send now, or they wait their turn.'

/**
 * What a row's Send now says about itself, in the words a sent message uses (`SteerLines`): `going` while it is on its
 * way (one status: the card right above names the command the turn leaves, and the row's tip has it whole), `reason` once it did not go. A row the server marked failed already says why in its own state words.
 */
const sendWordsOf = (queued: QueuedMessage, props: typeof QueueProps.Type) => {
  const own = props.sends[queued.id]
  const all = props.sendingAll ?? (props.landed.includes(queued.id) ? 'sending' : null)
  const steer: SteerStatus | undefined =
    all !== null && queued.state === 'queued' && own?.taking === undefined ? { state: 'queued', mode: 'next-step', taking: all, row: true } : own
  const line = steer === undefined ? undefined : SteerLines.of({ steer, wait: props.wait, at: 0, now: 0, title: CommandNames.title })
  if (steer?.taking !== undefined && line !== undefined) {
    // One status at a time: beside both, a phone cut the message to a few letters.
    if (steer.taking === 'slow') return { going: { words: line.detail, tip: undefined }, reason: null }
    return { going: { words: line.slot ?? '', tip: line.tip === '' ? line.detail : line.tip }, reason: null }
  }
  if (queued.heldBy !== null && props.busy) return { going: undefined, reason: { words: cannotInterrupt, tip: steer?.refused, tone: 'plain' } }
  if (steer?.refused === undefined || queued.state === 'failed') return { going: undefined, reason: null }
  return { going: undefined, reason: { words: steer.refused, tip: undefined, tone: 'refused' } }
}

/** What a row offers besides Send now: icons beside it on a desk, the rows of its "…" menu elsewhere. */
const othersOf = (queued: QueuedMessage, index: number, last: number) => [
  {
    part: 'up',
    tip: 'Move up',
    icon: stackIcons.chevronUp,
    message: QueueMessage.Pressed({ id: queued.id, change: { _tag: 'Move', index: Math.max(0, index - 1) } }),
    disabled: index === 0,
  },
  {
    part: 'down',
    tip: 'Move down',
    icon: iconMasks.chevronDown,
    message: QueueMessage.Pressed({ id: queued.id, change: { _tag: 'Move', index: index + 1 } }),
    disabled: index === last,
  },
  // Words a refused send already put in the thread are not edited here: that would post a second message.
  ...(queued.posted
    ? []
    : [
        {
          part: 'edit',
          tip: 'Edit in the composer',
          icon: iconMasks.pencil,
          message: QueueMessage.Pressed({ id: queued.id, change: { _tag: 'Edit' } }),
          disabled: false,
        },
      ]),
  ...(queued.state === 'sending'
    ? []
    : [
        // Not an arrow: beside the paper plane that read as a second way to send.
        { part: 'transfer', tip: 'Move to another thread…', icon: iconMasks.threads, message: QueueMessage.StartedPick({ id: queued.id }), disabled: false },
      ]),
  {
    part: 'remove',
    tip: 'Remove',
    icon: stackIcons.trash,
    message: QueueMessage.Pressed({ id: queued.id, change: { _tag: 'Remove' } }),
    disabled: false,
  },
]

/** One icon button: the glyph is decoration, the name is the label and the tooltip. */
const iconButton = (
  h: Html.H<typeof QueueMessage.Type>,
  options: {
    readonly part: string
    readonly label: string
    readonly tip: string
    readonly icon: string
    readonly message: typeof QueueMessage.Type
    readonly disabled?: boolean
  },
) =>
  h.button
    .attr('type', 'button')
    .class(action)
    .attr('data-queue-action', options.part)
    .attr('aria-label', options.label)
    .attr('data-tip', options.tip)
    .attr('disabled', options.disabled === true ? '' : undefined)
    .on('click', options.message)
    .children(h.span.class(options.icon).attr('aria-hidden', 'true'))

/** The pending rows to draw: every draft the last read does not hold; its stored row has its id and takes its place. */
const pendingRows = (pending: (typeof QueueProps.Type)['pending'], stored: ReadonlyArray<QueuedMessage>) => {
  const ids = new Set(stored.map(message => message.id))
  return pending.filter(entry => !ids.has(entry.id))
}

type PendingDraft = (typeof QueueProps.Type)['pending'][number]

/** What a pending row says: `short` where one line has little room, `whole` in the row. */
interface PendingWords {
  readonly short: string
  readonly whole: string
}

const pendingWords = (entry: PendingDraft, slow: boolean): PendingWords => {
  const files = entry.lost === 0 ? '' : `${String(entry.lost)} ${entry.lost === 1 ? 'file' : 'files'}`
  if (entry.state === 'queued') return { short: 'Queued', whole: 'Queued' }
  if (entry.state === 'checking') return { short: 'Checking…', whole: 'Checking whether it was sent…' }
  if (entry.state === 'unconfirmed')
    return {
      short: 'Not confirmed',
      whole: files === '' ? 'Not confirmed: it may not have arrived' : `Not confirmed. ${files} too large to keep on this device`,
    }
  if (entry.uploading !== null) {
    const words = uploadingWords(entry.uploading)
    return { short: words, whole: words }
  }
  if (!slow) return { short: 'Sending…', whole: 'Sending…' }
  if (!entry.kept) return { short: 'Not sent yet', whole: 'Not sent yet. Keep this page open: it could not be saved on this device' }
  return { short: 'Not sent yet', whole: files === '' ? 'Not sent yet, saved on this device' : `Not sent yet, saved on this device without ${files}` }
}

const dropSide = (model: typeof QueueModel.Type, index: number): string | null => {
  const drag = model.drag
  if (drag === null) return null
  const from = model.messages.findIndex(message => message.id === drag.id)
  // The landing counts the rows without the dragged one: `RowDrags.edge` says which row draws the line, and on which edge.
  return RowDrags.edge({ from, over: drag.over, row: index }) ?? null
}

const QueueDef = Html.component({ name: 'Queue', props: QueueProps, model: QueueModel, message: QueueMessage, events: QueueEvents })

/** The queue part on Effect UI: its read goes through the page's connection, provided by the panel at mount. */
export const Queue = QueueDef.make({
  init: $ =>
    $.set({
      messages: [],
      writers: {},
      // A thread still being made has nothing stored to read.
      read: $.props.threadId === '',
      readVersion: null,
      readAt: 0,
      now: 0,
      late: false,
      slow: [],
      paused: false,
      held: null,
      error: '',
      folded: !StripFold.mount('queue', [{ panel: $.props.panel, thread: $.props.threadId }]),
      drag: null,
      more: null,
    }),
  subscriptions: $ => {
    const sending = $.props.pending.filter(entry => entry.state === 'sending' && !$.model.slow.includes(entry.id)).map(entry => entry.id)
    return [
      ...($.props.threadId === '' ? [] : [Subscription.make('queue', [$.props.threadId, $.props.version] as const, watchQueue)]),
      ...($.model.messages.length > 0 && $.model.readVersion !== $.props.version
        ? [
            Subscription.make('queue-age', $.props.threadId, () =>
              Stream.fromEffectSchedule(
                Effect.sync(() => QueueMessage.Aged({ now: WallClock.currentTimeMillis() })),
                Schedule.spaced('1 minute'),
              ),
            ),
          ]
        : []),
      ...($.model.read && sending.length === 0
        ? []
        : [Subscription.make('waited', sending.join(' '), () => Stream.fromEffect(Effect.as(Effect.sleep(patience), QueueMessage.Waited({ ids: sending }))))]),
    ]
  },
  update: {
    // The panel counts what waits and lets go of the drafts the queue holds: it hears of a read that changes either.
    Aged: ($, { now }) => $.evolve({ now }),
    Loaded: ($, { messages, paused, held, at = WallClock.currentTimeMillis() }) => {
      const ids = messages.map(message => message.id)
      const sendable = sendableOf(messages)
      const grouped = messages.some(row => row.grouped)
      const same =
        grouped === $.model.messages.some(row => row.grouped) &&
        $.model.read &&
        ids.join(' ') === $.model.messages.map(message => message.id).join(' ') &&
        sendable === sendableOf($.model.messages)
      const loaded = $.evolve({ messages, paused, held, error: '', read: true, late: false, readVersion: $.props.version, readAt: at, now: at })
      return same && !$.props.pending.some(entry => entry.state === 'queued' || ids.includes(entry.id))
        ? loaded
        : loaded.emit(QueueEvents.Read({ ids, sendable, ...(grouped ? { grouped: true } : {}) }))
    },
    Named: ($, { writers }) => $.evolve({ writers }),
    Waited: ($, { ids }) => $.evolve({ late: !$.model.read, slow: [...$.model.slow, ...ids] }),
    PressedAgain: ($, { id }) => $.evolve({ slow: $.model.slow.filter(each => each !== id) }).emit(QueueEvents.SendAgain({ id })),
    PressedTakeBack: ($, { id }) => $.emit(QueueEvents.TakeBack({ id })),
    PressedDiscard: ($, { id }) => $.emit(QueueEvents.Discard({ id })),
    // What was read earlier may no longer hold: nothing is said about an account's room.
    Failed: ($, { message }) => $.evolve({ error: message, readVersion: null, held: $.model.held === null ? null : { ...$.model.held, sendWaitsUntil: null } }),
    Toggled: $ => {
      StripFold.press('queue', [{ panel: $.props.panel, thread: $.props.threadId }], $.model.folded)
      return $.evolve({ folded: !$.model.folded })
    },
    PauseToggled: $ => $.emit(QueueEvents.Pause({ paused: !$.model.paused })),
    PressedSendAll: ($, { mode }) => $.emit(QueueEvents.SendAll(mode ? { mode } : {})),
    PressedMore: ($, { id }) => $.evolve({ more: $.model.more === id ? null : id }),
    ClosedMore: $ => $.evolve({ more: null }),
    StartedPick: ($, { id }) => $.evolve({ more: null }).emit(QueueEvents.PickThread({ id })),
    Pressed: ($, { id, change }) => {
      if (change._tag === 'Move') {
        const index = Math.min(change.index, Math.max(0, $.model.messages.length - 1))
        const from = $.model.messages.findIndex(message => message.id === id)
        if (from === -1 || from === index) return $.evolve({ more: null })
        return $.evolve({ messages: RowDrags.placed($.model.messages, from, index), error: '', more: null }).emit(
          QueueEvents.Change({ id, change: { _tag: 'Move', index } }),
        )
      }
      return $.evolve({ error: '', more: null }).emit(QueueEvents.Change({ id, change }))
    },
    OpenedImages: ($, { id, imageRef }) => {
      const queued = $.model.messages.find(message => message.id === id)
      const images = queued === undefined ? [] : imagesOf(queued, imageRef)
      return images.length === 0 ? $ : $.emit(QueueEvents.OpenImages({ images }))
    },
    Dragged: ($, { drag }) => {
      if (drag._tag === 'Over') return $.evolve({ drag: { id: drag.id, over: drag.index } })
      if (drag._tag === 'Cancel') return $.evolve({ drag: null })
      const from = $.model.messages.findIndex(message => message.id === drag.id)
      if (from === -1 || from === drag.index) return $.evolve({ drag: null })
      return $.evolve({ drag: null, messages: RowDrags.placed($.model.messages, from, drag.index), error: '' }).emit(
        QueueEvents.Change({ id: drag.id, change: { _tag: 'Move', index: drag.index } }),
      )
    },
  },
  view: (h, model) => {
    const pending = pendingRows(h.props.pending, model.messages)
    if (model.messages.length === 0 && pending.length === 0 && model.error === '' && !model.paused)
      return model.read || !model.late
        ? h.div.attr('data-part', 'queue')
        : h.div
            .class(stackCard)
            .attr('data-part', 'queue')
            .attr('data-queue-shown', '')
            .children(
              h.div
                .class(stackRow.line)
                .attr('role', 'status')
                .children(h.span.class(stackRow.word).children('Queue'), h.span.class(styles.next).children('Checking for queued messages…')),
            )
    const count = model.messages.length + pending.length
    const last = count - 1
    const top = model.messages[0]
    // Claude Code puts the queued text back in the input after Esc; here it stays queued, so the card says so (QA 2026-12-12).
    const refill = model.held?.continuesAt ?? null
    const holds = !model.paused && top !== undefined && (refill !== null || (h.props.paused !== null && !h.props.busy))
    const { words, why, wayOut } = heldWords({ held: model.held, paused: h.props.paused })
    const sendWaits = holds && refill !== null ? (model.held?.sendWaitsUntil ?? null) : null
    const refused = model.messages.filter(message => message.state === 'failed').length
    const unsure = model.messages.filter(message => message.state === 'uncertain').length
    const unsent = refused > 0 ? `${refused} not sent` : unsure > 0 ? `${unsure} to check` : null
    // A hold is not a pause a person made: nothing to resume, and no pause button that would read as a queue that moves.
    // A draft nobody confirmed comes first: only the person can send it again.
    const unconfirmed = pending.find(entry => entry.state === 'unconfirmed')
    const waiting = unconfirmed ?? pending.find(entry => entry.state !== 'queued')
    const pressed = waiting === undefined ? null : pendingWords(waiting, model.slow.includes(waiting.id)).short
    const state = unconfirmed === undefined ? (model.paused ? 'Paused' : holds ? 'On hold' : (unsent ?? pressed)) : pressed
    const needs = unconfirmed !== undefined || (!model.paused && (holds ? refill === null : unsent !== null))
    const next = unconfirmed?.text ?? top?.text ?? pending[0]?.text
    const again = (entry: PendingDraft) =>
      h.button
        .attr('type', 'button')
        .attr('data-queue-action', 'send-unconfirmed')
        .attr('aria-label', `Send again: ${entry.text}`)
        .attr('data-tip', 'Checks first whether it arrived, so it is never sent twice')
        .on('click', QueueMessage.PressedAgain({ id: entry.id }))
        .children('Send again')
    const goingAll = h.props.sendingAll !== null || (model.messages.length > 1 && model.messages.every(queued => h.props.landed.includes(queued.id)))
    // Folded, the header is one line that a hold, a pause or an unconfirmed message already fills: Send all waits for the
    // open queue there. A turn that already refused the first message reads none until it ends, so the row's own Stop and
    // send is the way out.
    const grouped = model.messages.some(row => row.grouped)
    const canGroup = h.props.busy && !goingAll && !model.paused && model.messages.filter(row => row.state === 'queued' && !row.posted).length > 1
    const sendsAll =
      goingAll ||
      (!grouped &&
        model.messages.filter(message => message.state === 'queued').length > 1 &&
        !(h.props.busy && top?.heldBy !== null) &&
        (!model.folded || (h.props.busy && !model.paused && !holds && unconfirmed === undefined)))
    const moreId = (id: string) => `queue-more-${h.props.panel}-${id}`
    /** A queued message's words, each @ImageN it carries drawn as the composer draws it. */
    const wordsOf = (queued: QueuedMessage) =>
      segmentsOf(queued).map(segment =>
        segment._tag === 'Words'
          ? segment.text
          : Link.on(h.span.class(styles.imageRef).attr('data-image-reference', segment.imageRef), {
              activate: () => QueueMessage.OpenedImages({ id: queued.id, imageRef: segment.imageRef }),
            }).children(segment.imageRef),
      )
    const glyphs = (queued: QueuedMessage) =>
      carriedGlyphs(queued.attachments).map(glyph =>
        h.span.class(styles.carriedGlyph).children(h.span.class(classes(glyph.icon, styles.carriedIcon)).attr('aria-hidden', 'true'), String(glyph.count)),
      )
    const rows = model.messages.map((queued, index) => {
      const carries = carried(queued.attachments)
      const { going, reason } = sendWordsOf(queued, h.props)
      const refusedByTurn = queued.heldBy !== null && h.props.busy
      const writer = queued.sender === null ? undefined : model.writers[queued.sender.id]
      const stateWords = going === undefined ? stateWordsOf(queued) : null
      const said = going === undefined ? (stateWords ?? reason?.words ?? null) : [going.words, going.tip ?? ''].join(' ').trim()
      return h.li
        .key(queued.id)
        .class(classes(styles.row, 'group', reason === null ? '' : styles.explained))
        .attr('data-taking', going === undefined ? undefined : (h.props.sends[queued.id]?.taking ?? h.props.sendingAll ?? 'sending'))
        .attr('data-queued', queued.id)
        .attr('data-dragging', model.drag?.id === queued.id ? 'true' : 'false')
        .attr('data-drop', dropSide(model, index) ?? '')
        .attr('tabindex', '0')
        .attr('data-queue-state', queued.state)
        .attr(
          'aria-label',
          `Queued ${index + 1} of ${count}${writer === undefined ? '' : `, from ${writer}`}${said === null ? '' : ` (${said})`}: ${queued.text}${carries === '' ? '' : `, with ${carries}`}`,
        )
        .attr('aria-keyshortcuts', 'Alt+ArrowUp Alt+ArrowDown')
        .on(
          'keydown',
          ({ key, alt, editable }) => {
            if (!alt || editable) return undefined
            if (key === 'ArrowUp' && index > 0) return QueueMessage.Pressed({ id: queued.id, change: { _tag: 'Move', index: index - 1 } })
            if (key === 'ArrowDown' && index < last) return QueueMessage.Pressed({ id: queued.id, change: { _tag: 'Move', index: index + 1 } })
            return undefined
          },
          { preventDefault: true },
        )
        .children(
          h.span.class(rowGrip).attr('data-queue-grip', '').attr('data-tip', 'Drag to reorder').attr('aria-hidden', 'true').children(h.span.class(gripGlyph)),
          queued.grouped && h.span.class(styles.headerState).attr('data-queue-grouped', '').children('Next'),
          writer !== undefined &&
            h.span.class(classes(styles.writer, stackText)).attr('data-queue-writer', '').attr('data-tip', `Written by ${writer}`).children(writer),
          h.span
            .class(classes(carries === '' ? styles.text : styles.textCarrying, stackText))
            .attrs(stackReadable(queued.text))
            .children(...wordsOf(queued)),
          carries !== '' &&
            (imagesOf(queued, null).length === 0
              ? h.span
                  .class(styles.carries)
                  .attr('data-queue-carries', carries)
                  .attr('data-tip', carries)
                  .attr('aria-hidden', 'true')
                  .children(...glyphs(queued))
              : h.button
                  .attr('type', 'button')
                  .class(classes(styles.carries, styles.carriesOpen))
                  .attr('data-queue-carries', carries)
                  .attr('data-tip', carries)
                  .attr('aria-label', `Open the pictures of: ${queued.text}`)
                  .on('click', QueueMessage.OpenedImages({ id: queued.id, imageRef: null }))
                  .children(...glyphs(queued))),
          stateWords !== null &&
            h.span
              .class(styles.state)
              .attr('data-state', queued.state)
              .attr('data-tip', queued.state === 'failed' ? undefined : (queued.error ?? undefined))
              .children(stateWords),
          going !== undefined &&
            h.span.class(styles.going).attr('data-part', 'queue-going').attr('aria-live', 'polite').attr('data-tip', going.tip).children(going.words),
          // Before the row's own buttons, so the room they keep at rest never stands between two that show.
          going === undefined &&
            h.span
              .class(styles.others)
              .children(...othersOf(queued, index, last).map(other => iconButton(h, { ...other, label: `${other.tip.replace('…', '')}: ${queued.text}` }))),
          // The running turn refused this message on Send now: the way out is to stop that turn and send it (DSH's steer).
          queued.heldBy !== null &&
            refusedByTurn &&
            going === undefined &&
            h.button
              .attr('type', 'button')
              .attr('data-queue-action', 'stop-and-send')
              .attr('aria-label', `Stop the running turn and send: ${queued.text}`)
              .class(classes(buttonClasses.secondarySm, phoneTargets))
              .on('click', QueueMessage.Pressed({ id: queued.id, change: { _tag: 'StopAndSend', runId: queued.heldBy } }))
              .children('Stop and send'),
          // A message on its way takes no other change: moving, editing or deleting it would race its send.
          going === undefined &&
            h.span.class(classes(styles.actions, phoneTargets)).children(
              queued.state === 'failed' &&
                iconButton(h, {
                  part: 'retry',
                  label: `Retry: ${queued.text}`,
                  tip: 'Retry',
                  icon: iconMasks.refresh,
                  message: QueueMessage.Pressed({ id: queued.id, change: { _tag: 'Retry' } }),
                }),
              queued.state === 'uncertain' &&
                iconButton(h, {
                  part: 'send-again',
                  label: `Send again: ${queued.text}`,
                  tip: 'Send again (asks first: it may already be in the thread)',
                  icon: iconMasks.refresh,
                  message: QueueMessage.Pressed({ id: queued.id, change: { _tag: 'SendAgain' } }),
                }),
              h.span.class(styles.more).children(
                iconButton(h, {
                  part: 'more',
                  label: `More actions: ${queued.text}`,
                  tip: 'More actions',
                  icon: iconMasks.dots,
                  message: QueueMessage.PressedMore({ id: queued.id }),
                })
                  .attr('id', moreId(queued.id))
                  .attr('aria-haspopup', 'menu')
                  .attr('aria-expanded', model.more === queued.id ? 'true' : 'false'),
              ),
              // The same press as under a sent message: while a turn runs it does not wait for the command that turn is in.
              !refusedByTurn &&
                iconButton(h, {
                  part: 'steer',
                  label: `Send now: ${queued.text}`,
                  tip: h.props.busy ? `Send now: the agent reads this message now. ${leavesCommand}` : 'Send now',
                  icon: stackIcons.paperPlane,
                  message: QueueMessage.Pressed({ id: queued.id, change: { _tag: h.props.busy ? 'SendNow' : 'RunNext' } }),
                }),
            ),
          reason !== null &&
            h.p
              .class(styles.reason)
              .attr('data-part', 'queue-reason')
              .attr('data-tone', reason.tone)
              .attr('data-tip', reason.tip)
              .attr('aria-live', 'polite')
              .children(reason.words),
        )
    })
    const at = model.more === null ? -1 : model.messages.findIndex(queued => queued.id === model.more)
    const chosen = model.messages[at]
    // A row that left, or went on its way meanwhile, takes its menu with it.
    const entries = chosen === undefined || model.folded || sendWordsOf(chosen, h.props).going !== undefined ? [] : othersOf(chosen, at, last)
    const moreMenu =
      chosen !== undefined &&
      entries.length > 0 &&
      Menu(h, {
        key: 'queue-more',
        props: {
          open: true,
          id: `queue-more-menu-${h.props.panel}`,
          triggerId: moreId(chosen.id),
          anchor: moreId(chosen.id),
          items: entries.map(entry => ({ value: entry.part, label: entry.tip, disabled: entry.disabled })),
          side: 'top',
          align: 'end',
        },
        onEmit: {
          Picked: ({ value }) => entries.find(entry => entry.part === value)?.message,
          Highlighted: () => undefined,
          RequestedQuery: () => undefined,
          Settled: () => undefined,
          RequestedOpen: () => undefined,
          RequestedClose: () => QueueMessage.ClosedMore(),
        },
        view: menu =>
          menu.positioner(h.div.class(styles.menuPositioner)).children(
            menu
              .popup(h.div.class(classes(styles.menuPopup, popupHeight)))
              .attr('aria-label', 'Queued message actions')
              .children(
                ...entries.map(entry =>
                  menu
                    .item({ element: h.div, value: entry.part })
                    .class(styles.menuEntry)
                    .attr('data-queue-more', entry.part)
                    .children(h.span.class(classes(entry.icon, styles.menuIcon)).attr('aria-hidden', 'true'), entry.tip),
                ),
              ),
          ),
      })
    // Linear's optimistic rows: the words leave the composer and show here at the press, dimmed until the server stored them.
    const pendingItems = pending.map((entry, index) =>
      h.li
        .key(`pending:${entry.id}`)
        .class(classes(styles.row, styles.pending, entry.state === 'unconfirmed' && styles.stacked))
        .attr('data-queue-pending', entry.state)
        .attr(
          'aria-label',
          `Queued ${model.messages.length + index + 1} of ${count} (${pendingWords(entry, model.slow.includes(entry.id)).whole}): ${entry.text}`,
        )
        .children(
          h.span
            .class(classes(styles.text, stackText, entry.state === 'unconfirmed' && styles.fullLine))
            .attrs(stackReadable(entry.text))
            .children(entry.text),
          h.span
            .class(classes(styles.state, entry.state === 'unconfirmed' && styles.stackedState))
            .attr('data-state', entry.state === 'unconfirmed' ? 'uncertain' : 'pending')
            .attr('aria-live', 'polite')
            .children(pendingWords(entry, model.slow.includes(entry.id)).whole),
          entry.state === 'unconfirmed' && again(entry).class(classes(buttonClasses.ghostSm, phoneTargets)),
          entry.state !== 'queued' &&
            h.span.class(classes(styles.actions, phoneTargets)).children(
              iconButton(h, {
                part: 'take-back',
                label: `Edit in the composer: ${entry.text}`,
                tip: 'Edit in the composer',
                icon: iconMasks.pencil,
                message: QueueMessage.PressedTakeBack({ id: entry.id }),
              }),
              iconButton(h, {
                part: 'discard',
                label: `Remove: ${entry.text}`,
                tip: 'Remove',
                icon: stackIcons.trash,
                message: QueueMessage.PressedDiscard({ id: entry.id }),
              }),
            ),
        ),
    )
    return h.div
      .class(stackCard)
      .attr('data-part', 'queue')
      .attr('data-queue-shown', '')
      .attr('data-version', h.props.version)
      .attr('aria-label', 'Queued messages')
      .children(
        h.div
          .class(stackRow.line)
          .attr('data-row-fold', '')
          .children(
            h.button
              .attr('type', 'button')
              .class(classes(stackBanner.fold, styles.header, model.folded && unconfirmed !== undefined && styles.twoLines))
              .attr('data-part', 'queue-header')
              .attr('aria-expanded', model.folded ? 'false' : 'true')
              .on('click', QueueMessage.Toggled())
              .children(
                h.span.class(classes(stackIcons.chevron, stackBanner.chevron)).attr('data-banner-chevron', '').attr('aria-hidden', 'true'),
                h.span.class(stackRow.word).attr('data-banner-title', '').children('Queue'),
                h.span.class(stackBanner.count).children(String(count), h.span.class(srOnly).children(' queued')),
                state !== null &&
                  h.span
                    .class(
                      model.folded && holds && wayOut === true && unconfirmed === undefined ? classes(styles.headerState, styles.wide) : styles.headerState,
                    )
                    .attr('data-part', 'queue-state')
                    .attr('data-needs', needs ? '' : undefined)
                    .children(state),
                model.folded &&
                  holds &&
                  unconfirmed === undefined &&
                  h.span
                    .class(wayOut === true ? styles.wayOut : styles.hold)
                    .attr('data-part', 'queue-hold')
                    .attr('data-tip', why)
                    .children(...words.map(word => (word.wide === true ? h.span.class(styles.wide).children(word.text) : word.text))),
                model.folded &&
                  (!holds || unconfirmed !== undefined) &&
                  next !== undefined &&
                  h.span
                    .class(classes(styles.next, unconfirmed !== undefined && styles.underTitle))
                    .attr('data-part', 'queue-next')
                    .children(next),
              ),
            model.folded && unconfirmed !== undefined && again(unconfirmed).class(stackBanner.button),
            holds &&
              top !== undefined &&
              h.button
                .attr('type', 'button')
                .class(stackBanner.button)
                .attr('data-queue-action', 'send-paused')
                .attr('data-tip', 'Send the first queued message now')
                .attr('disabled', h.props.sends[top.id]?.taking === undefined ? undefined : '')
                .on('click', QueueMessage.Pressed({ id: top.id, change: { _tag: refill === null ? 'RunNext' : 'SendNow' } }))
                .children('Send now'),
            sendsAll &&
              h.button
                .attr('type', 'button')
                .class(stackBanner.button)
                .attr('data-queue-action', 'send-all')
                .attr('data-tip', h.props.busy ? `Send every queued message now, in order. ${leavesCommand}` : 'Send every queued message now, in order')
                .attr('aria-keyshortcuts', h.props.busy ? 'Meta+Enter Control+Enter' : undefined)
                .attr('disabled', goingAll ? '' : undefined)
                .on('click', QueueMessage.PressedSendAll({}))
                .children(
                  goingAll ? 'Sending…' : 'Send all now',
                  !goingAll &&
                    h.props.busy &&
                    h.span.class(styles.keys).attr('data-part', 'queue-send-all-keys').attr('aria-hidden', 'true').children(ShortcutKeys.sendNow()),
                ),
            (grouped || canGroup) &&
              h.button
                .attr('type', 'button')
                .class(stackBanner.button)
                .attr('data-queue-action', grouped ? 'split' : 'merge-all')
                .attr('data-tip', grouped ? 'Give each message its own turn.' : 'Send these messages together in the next turn.')
                .on('click', QueueMessage.PressedSendAll({ mode: grouped ? 'split' : 'next' }))
                .children(grouped ? 'Split' : 'Merge all'),
            (model.paused || (!model.folded && !holds)) &&
              h.button
                .attr('type', 'button')
                .class(classes(stackBanner.button, styles.playback))
                .attr('aria-label', model.paused ? 'Resume' : 'Pause')
                .attr('data-tip', model.paused ? 'Resume' : 'Pause')
                .attr('data-queue-action', model.paused ? 'resume' : 'pause')
                .on('click', QueueMessage.PauseToggled())
                .children(h.span.class(model.paused ? stackIcons.play : stackIcons.pause).attr('aria-hidden', 'true')),
          ),
        sendWaits !== null &&
          h.p
            .class(styles.sendWaits)
            .attr('data-part', 'queue-send-waits')
            .children(`Send now also waits until ${RunWaits.clock({ at: sendWaits, now: WallClock.currentTimeMillis() })}`),
        model.messages.length > 0 &&
          model.readVersion !== h.props.version &&
          h.p
            .class(styles.paused)
            .attr('data-part', 'queue-age')
            .children(`Last known queue · read ${TextKit.age({ at: model.readAt, now: model.now, style: 'detail' })}`),
        !model.folded && holds && h.p.class(styles.paused).attr('data-part', 'queue-paused').children(why),
        !model.folded &&
          h.ul
            // Lines above it come and go while a list is being dragged: it stays the same element.
            .key('queue-list')
            .class(styles.list)
            .attr('data-part', 'queue-list')
            .onMount(queueDrag.pipe(Mount.map(drag => QueueMessage.Dragged({ drag }))))
            .children(...rows, ...pendingItems),
        moreMenu,
        model.error !== '' && h.p.class(inlineError).attr('role', 'alert').children(model.error),
      )
  },
})
