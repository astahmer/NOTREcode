import { Mount, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { agentQueueList, QueuedMessage, QueueHold } from '../queue-contracts.ts'
import { Quotes } from '@notrecode/threads/contracts'
import { Effect, Queue as Mailbox, Schedule, Schema, Stream } from 'effect'
import { classes, inlineError, phoneTargets, srOnly } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { unlessNotExposed } from '@notrecode/web-plugin/unless-not-exposed'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Link } from '@notrecode/web-plugin/link'
import { gripGlyph } from '@notrecode/web-plugin/grip'
import { KernelClient } from '@notrecode/web-plugin/client'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { QueueChange } from '@notrecode/threads/web/queue-change'
import { CommandNames, SteerLines } from '@notrecode/threads/web/steer-lines'
import { SteerStatus, SteerWait } from '@notrecode/threads/timeline'
import { RunWaits } from '@notrecode/runs/contracts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { stackBanner, stackCard, stackIcons, stackReadable, stackRow, stackText } from '@notrecode/web-plugin/stack-card'
import { StripFold } from '@notrecode/web-plugin/strip-fold'

/**
 * The thread's queued messages, the bottom card of DSH's stack above the composer: what a person queued while a turn
 * ran (`agent.queue.list`), top first, each sent as its own turn once the running one completes. A header says how many
 * and folds the list; each row has a drag handle (pointer or touch; Alt+↑/↓ on a focused row), the text, and on the
 * right ↑ ↓, edit, Send now and delete. Send now answers in the row as it does under a sent message (`SteerLines`): what it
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
  pending: Schema.Array(Schema.Struct({ text: Schema.String, settled: Schema.Boolean })),
  /** The Send now pressed on each queued message, by its id: on its way, or why it did not go. */
  sends: Schema.Record(Schema.String, SteerStatus),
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

/** A drag in progress, from the handle's pointer: the row it carries and where it would land. */
const Drag = Schema.Union([
  Schema.TaggedStruct('Over', { id: Schema.String, index: Schema.Int }),
  Schema.TaggedStruct('Drop', { id: Schema.String, index: Schema.Int }),
  Schema.TaggedStruct('Cancel', {}),
])
type Drag = typeof Drag.Type

export const QueueMessage = UiSchema.TaggedEnum({
  Loaded: { messages: Schema.Array(QueuedMessage), paused: Schema.Boolean, held: Schema.NullOr(QueueHold) },
  Failed: { message: Schema.String },
  Toggled: {},
  PauseToggled: {},
  Pressed: { id: Schema.String, change: QueueChange },
  Dragged: { drag: Drag },
  /** A row's "N images" or one of its @ImageN names: the gallery opens on that picture. */
  OpenedImages: { id: Schema.String, imageRef: Schema.NullOr(Schema.String) },
  /** The row asks for the Move to thread… dialog. */
  StartedPick: { id: Schema.String },
})

const QueuedImage = Schema.Struct({ uri: Schema.String, name: Schema.String })

export const QueueEvents = UiSchema.TaggedEnum({
  Change: { id: Schema.String, change: QueueChange },
  /** The pictures a queued message carries, the one to open first. */
  OpenImages: { images: Schema.Array(QueuedImage) },
  /** The stored queue was read again: the panel's answered pending rows can go. */
  Read: {},
  /** The header's pause button: pause the thread's queue, or resume it. */
  Pause: { paused: Schema.Boolean },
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
  /** A person paused the thread's queue: nothing moves it but a resume or a Send now. */
  paused: Schema.Boolean,
  /** The failed turn the queue waits behind, and why it failed. */
  held: Schema.NullOr(QueueHold),
  error: Schema.String,
  /** The header's fold: the rows hide, the header stays. */
  folded: Schema.Boolean,
  drag: Schema.NullOr(Schema.Struct({ id: Schema.String, over: Schema.Int })),
})

/**
 * The queue as stored, read again whenever the panel raises `version` (it changed it, or a turn started or ended). While it
 * waits for a refill it is read each minute too: an account gets room without any turn, and Send now then waits no longer.
 */
const watchQueue = ([threadId]: readonly [string, string]) =>
  Stream.fromEffectSchedule(
    KernelClient.use(client =>
      client.invoke(agentQueueList, { threadId }).pipe(
        Effect.map(found => QueueMessage.Loaded(found)),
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
  ).pipe(Stream.takeUntil(message => message._tag === 'Loaded' && (message.held?.continuesAt ?? null) === null))

/**
 * Where a dragged row would land: how many of the other rows have their middle above the pointer, which is the `index`
 * `agent.queue.move` takes (the list without the moving row).
 */
const landing = (list: HTMLElement, id: string, y: number) =>
  Array.from(list.querySelectorAll('[data-queued]')).filter(row => {
    if (row.getAttribute('data-queued') === id) return false
    const box = row.getBoundingClientRect()
    return y > box.top + box.height / 2
  }).length

/**
 * The handles' drag, with pointer events so a mouse, a pen and a finger drag alike: the pointer is captured on the
 * handle, each move that changes the landing reports `Over`, release reports `Drop`, a cancelled touch `Cancel`.
 */
export const DragQueued = Mount.makeStream('DragQueued', { args: {} }, (list: HTMLElement) =>
  Stream.callback<Drag>(queue =>
    Effect.gen(function* () {
      const onDown = (down: PointerEvent) => {
        if (!(down.target instanceof Element)) return
        const grip = down.target.closest('[data-queue-grip]')
        const row = grip?.closest('[data-queued]')
        const id = row?.getAttribute('data-queued') ?? ''
        if (!(grip instanceof HTMLElement) || id === '') return
        down.preventDefault()
        grip.setPointerCapture(down.pointerId)
        let index = landing(list, id, down.clientY)
        Mailbox.offerUnsafe(queue, { _tag: 'Over', id, index })
        const onMove = (move: PointerEvent) => {
          const next = landing(list, id, move.clientY)
          if (next === index) return
          index = next
          Mailbox.offerUnsafe(queue, { _tag: 'Over', id, index })
        }
        const end = (drag: Drag) => () => {
          grip.removeEventListener('pointermove', onMove)
          grip.removeEventListener('pointerup', onUp)
          grip.removeEventListener('pointercancel', onCancel)
          Mailbox.offerUnsafe(queue, drag._tag === 'Drop' ? { _tag: 'Drop', id, index } : drag)
        }
        const onUp = end({ _tag: 'Drop', id, index })
        const onCancel = end({ _tag: 'Cancel' })
        grip.addEventListener('pointermove', onMove)
        grip.addEventListener('pointerup', onUp)
        grip.addEventListener('pointercancel', onCancel)
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => list.addEventListener('pointerdown', onDown)),
        () => Effect.sync(() => list.removeEventListener('pointerdown', onDown)),
      )
      return yield* Effect.never
    }),
  ),
)

/** The list with `id` at `index`, as the store will answer it: the row is drawn there before the read confirms it. */
const moved = (messages: ReadonlyArray<QueuedMessage>, id: string, index: number) => {
  const moving = messages.find(message => message.id === id)
  if (moving === undefined) return messages
  const rest = messages.filter(message => message.id !== id)
  return [...rest.slice(0, index), moving, ...rest.slice(index)]
}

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
  /** The row's fold, all of its line but the button at its end: the mark that turns is drawn after that button. */
  header: css.class({ alignSelf: 'stretch', _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' } }),
  /** Room for the fold's mark at the row's end. */
  headerRow: css.class({ position: 'relative', $raw: { paddingRight: '36px' }, phone: { $raw: { paddingRight: '44px' } } }),
  mark: css.class({
    position: 'absolute',
    insetInlineEnd: '15px',
    top: 0,
    bottom: 0,
    display: 'inline-flex',
    alignItems: 'center',
    color: 'fg-muted',
    // The whole end of the row folds it, not the mark alone: a thumb needs 44 px.
    phone: { insetInlineEnd: 0, width: '44px', justifyContent: 'flex-end' },
  }),
  markIcon: css.class({ width: '14px', height: '14px', phone: { marginInlineEnd: '23px' } }),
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
    $raw: { paddingRight: '36px' },
    paddingLeft: 1.5,
    paddingBottom: 1,
    color: 'fg-muted',
    fontSize: 'xs',
    textAlign: 'end',
    phone: { $raw: { paddingRight: '44px' } },
  }),
  /** Left out on a phone, where Send now and the tip say it: broken over two lines it began with its dot. */
  wide: css.class({ phone: { display: 'none' } }),
  /** The whole reason, over the open queue's rows: it runs over several lines, on a phone too. */
  paused: css.class({
    margin: 0,
    $raw: { paddingLeft: '28px' },
    paddingRight: 1.5,
    paddingBottom: 0.5,
    color: 'fg-muted',
    fontSize: 'sm',
    overflowWrap: 'anywhere',
  }),
  list: css.class({ display: 'flex', flexDirection: 'column', margin: 0, padding: 0, paddingBottom: 0.5, listStyle: 'none' }),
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
    phone: { minHeight: '44px', gap: 0.5, paddingInline: 0.5, paddingBlock: 0, lineHeight: 3.385 },
  }),
  grip: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '20px',
    height: '28px',
    color: 'fg-subtle',
    cursor: 'grab',
    touchAction: 'none',
    _active: { cursor: 'grabbing' },
    phone: { width: '32px', height: '44px' },
  }),
  text: css.class({ minWidth: 0, flex: 1 }),
  /** A draft the server has not stored yet: muted, no grip and no actions until its stored row replaces it. */
  pending: css.class({ color: 'fg-muted' }),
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
  carries: css.class({
    flex: 'none',
    display: 'inline-flex',
    alignItems: 'center',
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
    phone: { height: '44px', $raw: { lineHeight: '44px' } },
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
  /** ↑ and ↓ give way on a phone: the handle drags by touch there, and the row keeps its text. */
  arrow: css.class({ phone: { display: 'none' } }),
}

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
    case 'queued':
      return queued.retryAt === null ? null : 'Tries again by itself'
  }
}

/** The turn that refused this message reads none until it ends: said on the row while that turn runs, also after a reload. */
const cannotInterrupt = 'Can’t interrupt this turn. The message keeps its place.'

/**
 * What a row's Send now says about itself, in the words a sent message uses (`SteerLines`): `going` while it is on its
 * way (one status: the card right above names the command the turn leaves, and the row's tip has it whole), `reason` once it did not go. A row the server marked failed already says why in its own state words.
 */
const sendWordsOf = (queued: QueuedMessage, props: typeof QueueProps.Type) => {
  const steer = props.sends[queued.id]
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
    readonly className?: string
  },
) =>
  h.button
    .attr('type', 'button')
    .class(classes(action, options.className ?? ''))
    .attr('data-queue-action', options.part)
    .attr('aria-label', options.label)
    .attr('data-tip', options.tip)
    .attr('disabled', options.disabled === true ? '' : undefined)
    .on('click', options.message)
    .children(h.span.class(options.icon).attr('aria-hidden', 'true'))

/**
 * The pending rows to draw: every draft the server has not answered yet, and every answered one the last read does not
 * hold yet (its stored row, same words, takes its place; one stored row stands for one pending draft).
 */
const pendingRows = (pending: (typeof QueueProps.Type)['pending'], stored: ReadonlyArray<QueuedMessage>) => {
  const unclaimed = stored.map(message => message.text)
  return pending.filter(entry => {
    if (!entry.settled) return true
    const at = unclaimed.indexOf(entry.text)
    if (at === -1) return true
    unclaimed.splice(at, 1)
    return false
  })
}

const dropSide = (model: typeof QueueModel.Type, id: string, index: number): string | null => {
  const drag = model.drag
  if (drag === null || drag.id === id) return null
  const from = model.messages.findIndex(message => message.id === drag.id)
  // The landing counts the rows without the dragged one: row `index` is under the line when the drag comes from above.
  const at = from < index ? index - 1 : index
  if (at !== drag.over) return null
  return from < index ? 'after' : 'before'
}

const QueueDef = Html.component({ name: 'Queue', props: QueueProps, model: QueueModel, message: QueueMessage, events: QueueEvents })

/** The queue part on Effect UI: its read goes through the page's connection, provided by the panel at mount. */
export const Queue = QueueDef.make({
  init: $ =>
    $.set({
      messages: [],
      paused: false,
      held: null,
      error: '',
      folded: !StripFold.mount('queue', [{ panel: $.props.panel, thread: $.props.threadId }]),
      drag: null,
    }),
  subscriptions: $ => [Subscription.make('queue', [$.props.threadId, $.props.version] as const, watchQueue)],
  update: {
    // Only an answered pending row waits for a read: the panel hears of one then, and of none otherwise.
    Loaded: ($, { messages, paused, held }) => {
      const loaded = $.evolve({ messages, paused, held, error: '' })
      return $.props.pending.some(entry => entry.settled) ? loaded.emit(QueueEvents.Read()) : loaded
    },
    // What was read earlier may no longer hold: nothing is said about an account's room.
    Failed: ($, { message }) => $.evolve({ error: message, held: $.model.held === null ? null : { ...$.model.held, sendWaitsUntil: null } }),
    Toggled: $ => {
      StripFold.press('queue', [{ panel: $.props.panel, thread: $.props.threadId }], $.model.folded)
      return $.evolve({ folded: !$.model.folded })
    },
    PauseToggled: $ => $.emit(QueueEvents.Pause({ paused: !$.model.paused })),
    StartedPick: ($, { id }) => $.emit(QueueEvents.PickThread({ id })),
    Pressed: ($, { id, change }) => {
      if (change._tag === 'Move') {
        const index = Math.min(change.index, Math.max(0, $.model.messages.length - 1))
        const from = $.model.messages.findIndex(message => message.id === id)
        if (from === -1 || from === index) return $
        return $.evolve({ messages: moved($.model.messages, id, index), error: '' }).emit(QueueEvents.Change({ id, change: { _tag: 'Move', index } }))
      }
      return $.evolve({ error: '' }).emit(QueueEvents.Change({ id, change }))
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
      return $.evolve({ drag: null, messages: moved($.model.messages, drag.id, drag.index), error: '' }).emit(
        QueueEvents.Change({ id: drag.id, change: { _tag: 'Move', index: drag.index } }),
      )
    },
  },
  view: (h, model) => {
    const pending = pendingRows(h.props.pending, model.messages)
    if (model.messages.length === 0 && pending.length === 0 && model.error === '' && !model.paused) return h.div.attr('data-part', 'queue')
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
    const state = model.paused ? 'Paused' : holds ? 'On hold' : unsent
    const needs = !model.paused && (holds ? refill === null : unsent !== null)
    const next = top?.text ?? pending[0]?.text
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
      const stateWords = going === undefined ? stateWordsOf(queued) : null
      const said = going === undefined ? (stateWords ?? reason?.words ?? null) : [going.words, going.tip ?? ''].join(' ').trim()
      return h.li
        .key(queued.id)
        .class(classes(styles.row, 'group', reason === null ? '' : styles.explained))
        .attr('data-taking', h.props.sends[queued.id]?.taking)
        .attr('data-queued', queued.id)
        .attr('data-dragging', model.drag?.id === queued.id ? 'true' : 'false')
        .attr('data-drop', dropSide(model, queued.id, index) ?? '')
        .attr('tabindex', '0')
        .attr('data-queue-state', queued.state)
        .attr('aria-label', `Queued ${index + 1} of ${count}${said === null ? '' : ` (${said})`}: ${queued.text}${carries === '' ? '' : `, with ${carries}`}`)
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
          h.span
            .class(styles.grip)
            .attr('data-queue-grip', '')
            .attr('data-tip', 'Drag to reorder')
            .attr('aria-hidden', 'true')
            .children(h.span.class(gripGlyph)),
          h.span
            .class(classes(styles.text, stackText))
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
          // The running turn refused this message on Send now: the way out is to stop that turn and send it (DSH's steer).
          queued.heldBy !== null &&
            h.props.busy &&
            going === undefined &&
            h.button
              .attr('type', 'button')
              .attr('data-queue-action', 'stop-and-send')
              .attr('aria-label', `Stop the running turn and send: ${queued.text}`)
              .class(classes(buttonClasses.ghostSm, phoneTargets))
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
              iconButton(h, {
                part: 'up',
                label: `Move up: ${queued.text}`,
                tip: 'Move up',
                icon: stackIcons.chevronUp,
                message: QueueMessage.Pressed({ id: queued.id, change: { _tag: 'Move', index: index - 1 < 0 ? 0 : index - 1 } }),
                disabled: index === 0,
                className: styles.arrow,
              }),
              iconButton(h, {
                part: 'down',
                label: `Move down: ${queued.text}`,
                tip: 'Move down',
                icon: iconMasks.chevronDown,
                message: QueueMessage.Pressed({ id: queued.id, change: { _tag: 'Move', index: index + 1 } }),
                disabled: index === last,
                className: styles.arrow,
              }),
              // Words a refused send already put in the thread are not edited here: that would post a second message.
              !queued.posted &&
                iconButton(h, {
                  part: 'edit',
                  label: `Edit in the composer: ${queued.text}`,
                  tip: 'Edit in the composer',
                  icon: iconMasks.pencil,
                  message: QueueMessage.Pressed({ id: queued.id, change: { _tag: 'Edit' } }),
                }),
              queued.state !== 'sending' &&
                iconButton(h, {
                  part: 'transfer',
                  label: `Move to another thread: ${queued.text}`,
                  tip: 'Move to thread…',
                  icon: iconMasks.arrowRight,
                  message: QueueMessage.StartedPick({ id: queued.id }),
                }),
              iconButton(h, {
                part: 'remove',
                label: `Delete: ${queued.text}`,
                tip: 'Delete',
                icon: stackIcons.trash,
                message: QueueMessage.Pressed({ id: queued.id, change: { _tag: 'Remove' } }),
              }),
              // The same press as under a sent message: while a turn runs it does not wait for the command that turn is in.
              iconButton(h, {
                part: 'steer',
                label: `Send now: ${queued.text}`,
                tip: h.props.busy ? 'Send now: the agent reads this message now, without waiting for the command it runs' : 'Send now',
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
    // Linear's optimistic rows: the words leave the composer and show here at the press, dimmed until the server stored them.
    const pendingItems = pending.map((entry, index) =>
      h.li
        .key(`pending:${index}`)
        .class(classes(styles.row, styles.pending))
        .attr('data-queue-pending', '')
        .attr('aria-label', `Queued ${model.messages.length + index + 1} of ${count} (Queuing…): ${entry.text}`)
        .children(
          h.span.class(classes(styles.text, stackText)).attrs(stackReadable(entry.text)).children(entry.text),
          h.span.class(styles.state).attr('data-state', 'pending').children('Queuing…'),
        ),
    )
    return h.div
      .class(stackCard)
      .attr('data-part', 'queue')
      .attr('data-version', h.props.version)
      .attr('aria-label', 'Queued messages')
      .children(
        h.div.class(classes(stackRow.line, styles.headerRow)).children(
          h.button
            .attr('type', 'button')
            .class(classes(stackBanner.fold, styles.header))
            .attr('data-part', 'queue-header')
            .attr('aria-expanded', model.folded ? 'false' : 'true')
            .on('click', QueueMessage.Toggled())
            .children(
              h.span.class(stackRow.word).attr('data-banner-title', '').children('Queue'),
              h.span.class(stackBanner.count).children(String(count), h.span.class(srOnly).children(' queued')),
              state !== null &&
                h.span
                  .class(model.folded && holds && wayOut === true ? classes(styles.headerState, styles.wide) : styles.headerState)
                  .attr('data-part', 'queue-state')
                  .attr('data-needs', needs ? '' : undefined)
                  .children(state),
              model.folded &&
                holds &&
                h.span
                  .class(wayOut === true ? styles.wayOut : styles.hold)
                  .attr('data-part', 'queue-hold')
                  .attr('data-tip', why)
                  .children(...words.map(word => (word.wide === true ? h.span.class(styles.wide).children(word.text) : word.text))),
              model.folded && !holds && next !== undefined && h.span.class(styles.next).attr('data-part', 'queue-next').children(next),
              h.span
                .class(styles.mark)
                .attr('aria-hidden', 'true')
                .children(h.span.class(classes(stackIcons.chevron, styles.markIcon)).attr('data-banner-chevron', '')),
            ),
          model.paused &&
            h.button
              .attr('type', 'button')
              .class(stackBanner.button)
              .attr('data-queue-action', 'resume')
              .on('click', QueueMessage.PauseToggled())
              .children('Resume', h.span.class(srOnly).children(' the queue')),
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
          !model.folded &&
            !model.paused &&
            !holds &&
            h.button
              .attr('type', 'button')
              .class(stackBanner.button)
              .attr('data-queue-action', 'pause')
              .on('click', QueueMessage.PauseToggled())
              .children('Pause', h.span.class(srOnly).children(' the queue')),
        ),
        sendWaits !== null &&
          h.p
            .class(styles.sendWaits)
            .attr('data-part', 'queue-send-waits')
            .children(`Send now also waits until ${RunWaits.clock({ at: sendWaits, now: WallClock.currentTimeMillis() })}`),
        !model.folded && holds && h.p.class(styles.paused).attr('data-part', 'queue-paused').children(why),
        !model.folded &&
          h.ul
            .class(styles.list)
            .attr('data-part', 'queue-list')
            .onMount(DragQueued({}).pipe(Mount.map(drag => QueueMessage.Dragged({ drag }))))
            .children(...rows, ...pendingItems),
        model.error !== '' && h.p.class(inlineError).attr('role', 'alert').children(model.error),
      )
  },
})
