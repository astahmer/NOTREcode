import { Command, Component, Mount, Subscription, UiSchema, type View } from '@effect/ui'
import { Html, HtmlCommand } from '@effect/ui/html'
import { Menu } from '@notrecode/web-plugin/menu'
import { agentEvents, isAgentProgress } from '@notrecode/agent-loop/contracts'
import { cardStillReading, ContextCardView, uiContextCards, uiContextCardsChanges, uiContextCardsLate } from '@notrecode/runtime-contracts/context-cards'
import { TextKit, wallSeconds } from '@notrecode/runtime-contracts/text'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { hoverCard } from '@notrecode/web-plugin/hover-card'
import { HoverIntent, hoverIntent, LeftAt } from '@notrecode/web-plugin/hover-intent'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Link } from '@notrecode/web-plugin/link'
import { BrandMarks } from '@notrecode/web-plugin/provider-icon'
import { Identity, Meta } from '@notrecode/web-plugin/identity'
import { Clock, Duration, Effect, Predicate, Queue, Schema, Stream } from 'effect'
import { ColumnHandle } from '@notrecode/web-plugin/column-handle'
import { ContextColumnBounds } from '@notrecode/web-plugin/context-column'
import { classes, phoneTargets, popupHeight, srOnly, truncate } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { makePanelChannels } from '@notrecode/web-plugin/panel-channel'
import { changeEvents } from '@notrecode/web-plugin/change-signals'
import { type FollowedWatch, watchOf } from '@notrecode/web-plugin/followed-watch'
import { LiveRead } from '@notrecode/web-plugin/live-read'
import { describeError } from '../errors.ts'
import { KernelClient } from '../kernel-client.ts'
import { isNotExposed } from '@notrecode/web-plugin/client'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { Ui } from '@notrecode/web-plugin/parts'
import { slotSource } from '@notrecode/web-plugin/page-sources'
import { slotItems } from '@notrecode/web-plugin/slot-items'
import { stackIcons } from '@notrecode/web-plugin/stack-card'
import { DragPreview, DragPreviews, DropEdge, dragPreviewRow } from '@notrecode/web-plugin/drag-preview'
import { grabHandle, gripGlyph } from '@notrecode/web-plugin/grip'
import { threadStarts } from '@notrecode/web-plugin/thread-starts'
import { switchControl } from '@notrecode/web-plugin/switch'
import { CardArrangement, ContextArrangement } from './context-arrangement.ts'
import { CardFolds, ContextCardFolds } from './context-card-folds.ts'
import { cardTabs } from '@notrecode/web-plugin/card-tabs'
import { PageVisibility } from '@notrecode/web-plugin/visibility'

/**
 * The thread's context column (owner round 39): t3code's and Claude's right-side cards beside the conversation. Every card
 * is a plugin's `ContextCard`, evaluated by `ui.contextCards`; this view draws them and decides nothing about any of them.
 *
 * Two parts per thread tab: `column`, the 320 px column on a wide pane (it reads the cards and publishes them on the tab's
 * channel), and `strip`, the one line above the composer on a narrow one (GPT Sol's and DeepSeek Flash's round 2: a 44 px
 * button with the branch and the top signal, opening a sheet with every card, instead of tabs). The cards that need you
 * come first (`needs`), the order is frozen while the panel stays open (Flash: a card that jumps kills muscle memory), and
 * each card's fold and the column's own are the page's state (`page.context.fold`, `page.context.toggle`), run as commands.
 * The column's frame is its first render, from that state alone: its cards, loading or empty, never move the thread.
 */

const Cards = Schema.Array(Schema.Struct({ ...ContextCardView.fields, readAt: Schema.optionalKey(Schema.Number), kept: Schema.optionalKey(Schema.Boolean) }))
type Cards = typeof Cards.Type

/** The newest cards of each thread tab: the column reads, the strip draws the same. */
const cardChannels = makePanelChannels<Cards | null>({ empty: null, same: (left, right) => left === right })

interface Remembered {
  readonly since: number | null
  readonly cards: Cards
  readonly order: ReadonlyArray<string>
}

/**
 * The last read of each tab's column, by panel and thread. Closing another panel rebuilds the dock around this one and
 * mounts its column again: it draws what it read, in the same order, and reads again on its own clock, never at once.
 */
export const rememberedCards = new Map<string, Remembered>()
const rememberedKey = (props: { readonly panel: string; readonly threadId: string }) => `${props.panel}:${props.threadId}`

const ContextColumnProps = Schema.Struct({
  /** The layout's panel id: the channel the column publishes its cards on. */
  panel: Schema.String,
  part: Schema.Literals(['column', 'strip']),
  threadId: Schema.String,
  /** When this viewer last read the thread (`threads.seen` at open): what each card counts as new. */
  since: Schema.NullOr(Schema.Number),
  /** The column shown (`true`), folded (`false`), or as the pane's width says (`null`). */
  open: Schema.NullOr(Schema.Boolean),
  /** How the person left each card, by id (`ContextCardFolds`): a card absent opens only when it needs them. */
  folds: CardFolds,
  /** Its width on this device in px (`page.context.width`): what its edge's handle carries. */
  width: Schema.Number,
  /** A phone's page: its header folds Land into the ⋯, so the strip keeps the lines a narrow pane's header shows. */
  phone: Schema.Boolean,
  /** The thread's run card answers a question in place: a card that declares `answeredInPlace` folds to that counter. */
  answering: Schema.Boolean,
  /** The person's order and the cards they took off (`web.regions['context.cards']`); an empty order is the column's own. */
  arrangement: CardArrangement,
})

export const ContextColumnMessage = UiSchema.TaggedEnum({
  Loaded: { threadId: Schema.String, cards: Cards },
  /** The cards the first answer had no time for, read again on their own: of `asked`, one without a view has nothing to say. */
  LoadedLate: { threadId: Schema.String, asked: Schema.Array(Schema.String), cards: Cards },
  /** No card answered within `readBudget`, or a later read keeps failing: a column with no cards yet says why and offers Retry. */
  LoadFailed: { message: Schema.String },
  PressedRetry: {},
  Received: { cards: Cards },
  /** The run card started or stopped answering a question in place (the `answering` prop). */
  AnsweringChanged: { answering: Schema.Boolean },
  Ticked: { now: Schema.Number },
  PressedToggle: { open: Schema.Boolean },
  PressedFold: { card: Schema.String, folded: Schema.Boolean, attention: Schema.NullOr(Schema.String) },
  PressedRow: {
    command: Schema.String,
    input: Schema.Record(Schema.String, Schema.Json),
    intent: Schema.optionalKey(Schema.Literals(['current', 'newTab', 'split'])),
  },
  /** A row's action that says it works (`busy`): the column stays, and reads its card again until the action is gone. */
  PressedBusyAction: { card: Schema.String, command: Schema.String, input: Schema.Record(Schema.String, Schema.Json) },
  /** A second passed while such an action works. */
  WaitedOnAction: {},
  OpenedSheet: { open: Schema.Boolean },
  /** The sheet's second stop: a phone's context sheet is a 50% fold until the person asks for more. */
  ToggledSheet: {},
  PressedKey: { key: Schema.String },
  Focused: {},
  /** The column is drawn again after a strip icon's press: scroll to the card pressed. */
  Revealed: { card: Schema.String },
  /** A fact's copy button: its whole value (a folder's path) onto the clipboard. */
  PressedCopy: { label: Schema.String, text: Schema.String },
  Copied: { label: Schema.String, copied: Schema.Boolean },
  /** A row that opens nothing pressed on its words: they unfold whole (an automation's long prompt), or fold back. */
  ToggledRow: { row: Schema.String },
  /** A card's tab picked (Unanswered, Answered, All): that card draws the tab's rows. */
  SelectedCardTab: { card: Schema.String, tab: Schema.String },
  /** A panel action's chevron: the menu of places the dock has opens under it, or closes (`''`). */
  PressedPlace: { action: Schema.String },
  /** A place picked in that menu: the action's command runs with `to` set. */
  PickedPlace: { command: Schema.String, input: Schema.Record(Schema.String, Schema.Json) },
  /** The folded strip: the pointer came onto a card's icon or its floating card. */
  PointedStrip: { card: Schema.String },
  /** The folded strip: keyboard focus came onto a card's icon, which floats its card at once. */
  FocusedStrip: { card: Schema.String },
  /** The folded strip: the pointer left a card's icon and its floating card. */
  LeftStrip: { card: Schema.String, at: LeftAt },
  /** The folded strip: the pointer stayed on a card's icon long enough to float its card. */
  RestedOnStrip: { card: Schema.String },
  /** The folded strip: nothing pointed at the floating card for its linger, so it closes. */
  ClosedPeek: {},
  /** The folded strip: a card's icon pressed pins the column open with that card unfolded. */
  PressedStripIcon: { card: Schema.String },
  /** The column's edge dragged (`null`: its default width). */
  Resized: { width: Schema.NullOr(Schema.Number) },
  /** The widest the column may be in the room it has now (`ContextColumnBounds.widest`): the stage or the window moved. */
  Roomed: { widest: Schema.Number },
  /** The column's Arrange: its cards become one row each to order, show or hide, until Done. */
  PressedArrange: {},
  ToggledShown: { card: Schema.String, shown: Schema.Boolean },
  SteppedCard: { card: Schema.String, by: Schema.Literals([-1, 1]) },
  /** A card dropped on `edge` of `target`: an Arrange row, or a card's head dragged in the column itself. */
  DroppedCard: { card: Schema.String, target: Schema.String, edge: DropEdge },
  DraggedCard: { card: Schema.String },
  DraggedOverCard: { card: Schema.String, edge: DropEdge },
  DragLeftCard: { card: Schema.String },
  DragEndedCard: {},
  OpenedCardMenu: { card: Schema.String, x: Schema.Number, y: Schema.Number },
  PickedCardMenu: { value: Schema.String },
  ClosedCardMenu: {},
  /** Done writes the arrangement once (`page.context.arrange`); Reset gives the column its own order back. */
  PressedArrangeDone: {},
  PressedArrangeReset: {},
})
type ContextColumnMessage = typeof ContextColumnMessage.Type

/** What the column asks the page for: one of its commands (`page.*`), as the palette runs it. */
export const ContextColumnEvents = UiSchema.TaggedEnum({ Ran: { command: Schema.String, input: Schema.Record(Schema.String, Schema.Json) } })

const ContextColumnModel = Schema.Struct({
  cards: Cards,
  /** Whether a read answered yet: before it the column draws its frame with its cards loading, never nothing at all. */
  loaded: Schema.Boolean,
  /** How often a fresh read was asked for by hand (Retry) or by an answer given in place: each starts the live read over. */
  asks: Schema.Number,
  /** The cards the last read had no time for. A late answer for any other card is older than what the column shows. */
  late: Schema.Array(Schema.String),
  /** Why the last read failed, `''` when it answered: drawn only while no card was ever drawn, also while the read is tried again. */
  failure: Schema.String,
  /** Card ids in the order first seen: a card that needs you later is marked, never moved, until the panel opens again. */
  order: Schema.Array(Schema.String),
  now: Schema.Number,
  sheet: Schema.Boolean,
  /** The sheet dragged to its second stop (92%): the conversation stays visible at the first (60%). */
  sheetTall: Schema.Boolean,
  /** The panel action whose places menu is open (`<card>:<action>`), `''` for none. */
  placing: Schema.String,
  /** The fact whose value was just copied, so its button says so. */
  copied: Schema.String,
  /** The rows whose words are unfolded whole (`rowKey`), by a press on them. */
  unfolded: Schema.Array(Schema.String),
  /** The rows' actions pressed and still at work (`actionKey`), their card, and how many more reads wait for them. */
  working: Schema.Array(Schema.Struct({ key: Schema.String, card: Schema.String, reads: Schema.Int })),
  /** A read of the working actions' cards is out: the next one waits for it. */
  rereading: Schema.Boolean,
  /** The tab each card with tabs shows, by card id; a card absent shows its first declared tab, empty or not. */
  tabs: Schema.Record(Schema.String, Schema.String),
  /** The run card was answering a question in place: once it stops, the folded card's count is read again. */
  answeredInPlace: Schema.Boolean,
  /** The folded strip's card that floats beside it (VS Code's activity bar peek), and the icon the pointer is on. */
  peek: HoverIntent,
  /** The widest its edge may be dragged to in the room it has, once measured (`null`: not yet). */
  widest: Schema.NullOr(Schema.Number),
  /** The `[threadId, since]` whose cards were drawn from `rememberedCards` at mount: its first read is skipped. */
  seeded: Schema.String,
  /**
   * The arrangement being edited, `null` outside Arrange: written once on Done, so another page's change never moves a
   * row under the pointer and a half-made order is never saved.
   */
  arranging: Schema.NullOr(CardArrangement),
  /** The card a strip icon's press opened the column on, until the column is drawn and scrolled to it. */
  revealing: Schema.String,
  /** The card a drag carries, in Arrange or by its head, and where it would land. */
  drag: DragPreview,
  /** A card head's right-click menu, open at the pointer. */
  cardMenu: Schema.NullOr(Schema.Struct({ card: Schema.String, x: Schema.Number, y: Schema.Number })),
})
type ContextColumnModel = typeof ContextColumnModel.Type

/** The sheet takes the focus as it opens (its Close), and gives it back to the strip as it closes (Sol, round 2). */
export const StripButton = Html.ref('ContextColumnStrip', 'button')
export const SheetCloseButton = Html.ref('ContextColumnSheetClose', 'button')
const cardSections = new Map<string, ReturnType<typeof Html.ref<'section'>>>()
/** One card's section in one column, the same ref each time: a command names the element it acts on by identity. */
export const ContextCardSection = (column: string, card: string) => {
  const name = `ContextCard-${column}-${card}`
  const known = cardSections.get(name)
  if (known !== undefined) return known
  const made = Html.ref(name, 'section')
  cardSections.set(name, made)
  return made
}

/** How long one read of the cards may take before the column says so instead of loading on (a card that hangs, a busy server). */
const readBudget = Duration.seconds(15)

/**
 * How long the column waits for its cards before it draws the ones that answered. The rest come in on their own
 * through one stream. On 2026-12-24 twelve cards were ready in 0.2 s and drew after 5.3 s, behind the Branch map's counts.
 */
const firstAnswerMillis = 400

const dated = (cards: Cards) => Effect.map(Clock.currentTimeMillis, readAt => cards.map(card => (card.unread === true ? card : { ...card, readAt })))

const cardsAsked = { threadId: Schema.String, since: Schema.NullOr(Schema.Number), cards: Schema.Array(Schema.String) }

/** Reads only the cards asked for, within the server's own budget per card. One that fails says nothing: the next read of the column asks again. */
const readAsked = Effect.gen(function* () {
  const client = yield* KernelClient

  return ({ threadId, since, cards: asked }: { readonly threadId: string; readonly since: number | null; readonly cards: ReadonlyArray<string> }) =>
    client.invoke(uiContextCards, { threadId, cards: asked, ...(since === null ? {} : { since }) }).pipe(
      Effect.timeout(readBudget),
      Effect.flatMap(dated),
      Effect.map(cards => ContextColumnMessage.LoadedLate({ threadId, asked, cards })),
      Effect.catch(() => Effect.succeed(ContextColumnMessage.LoadedLate({ threadId, asked: [], cards: [] }))),
    )
})

/** The first read stays conditional, so a timer need not transfer unchanged cards. Only unread ids need the stream. */
const finishCards = (threadId: string, since: number | null, message: ContextColumnMessage) => {
  const first = Stream.make(message)
  if (message._tag !== 'Loaded') return first
  const cards = message.cards.filter(card => card.unread === true).map(card => card.id)
  if (cards.length === 0) return first
  const late = Stream.unwrap(Effect.map(KernelClient, client => client.stream(uiContextCardsLate, { threadId, cards, ...(since === null ? {} : { since }) })))
  return Stream.concat(
    first,
    late.pipe(
      Stream.timeout(readBudget),
      Stream.mapEffect(({ id, view }) =>
        dated(view === null ? [] : [view]).pipe(Effect.map(cards => ContextColumnMessage.LoadedLate({ threadId, asked: [id], cards }))),
      ),
      // A lost stream leaves the first answer in place. The usual unread-card timer asks again.
      Stream.catch(() => Stream.empty),
    ),
  )
}

/** An action refreshes its own cards without interrupting the column's stream. */
export class RereadCards extends Command.Service<RereadCards>()('context-column/RereadCards', {
  args: cardsAsked,
  success: ContextColumnMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(readAsked)
}

/** A tool call that ended or a turn that finished may change any card. */
const threadWork =
  (threadId: string): FollowedWatch =>
  client =>
    Stream.unwrap(Effect.map(threadStarts.reading(threadId), options => client.stream(agentEvents, { threadId }, options))).pipe(
      Stream.filter(delivery => isAgentProgress(delivery) && (delivery.event._tag === 'ToolFinished' || delivery.event._tag === 'TurnFinished')),
    )

interface CardsRead {
  readonly panel: string
  readonly threadId: string
  readonly since: number | null
  readonly alreadyRead: boolean
}

/**
 * The cards, kept up to date while the thread works: its tool calls and turns, what a card watches (a draft annotation
 * added, a landing settled), and every 30 s for what changed without either (a check another page ran). A card the
 * server had no time for is asked again after 10 s. Each read starts work on the server (the Branch map's counts run
 * `jj log`), so a busy thread gets one every 2 s at most.
 */
const cardsRead = ({ panel, threadId, since, alreadyRead }: CardsRead) =>
  LiveRead.follow({
    alreadyRead,
    rest: { atLeast: '2 seconds', since: null },
    changes: changeEvents({
      watch: [
        threadWork(threadId),
        watchOf(uiContextCardsChanges, { input: { threadId }, retried: true }),
        () => PageVisibility.rereads('30 seconds'),
        () =>
          PageVisibility.rereads('10 seconds').pipe(
            Stream.filter(
              () =>
                cardChannels
                  .of(panel)
                  .current()
                  ?.some(card => card.unread === true) === true,
            ),
          ),
      ],
      reloads: true,
    }),
    // `letGo`: a Retry asks the server anew. Else it joins the read just given up, which may never answer.
    read: KernelClient.use(client =>
      client.invoke(uiContextCards, { threadId, timeoutMillis: firstAnswerMillis, ...(since === null ? {} : { since }) }, { letGo: true }),
    ).pipe(
      // A server without the layout's read draws no column: it is never worth an error line beside the thread.
      Effect.catchIf(
        error => Predicate.isTagged(error, 'ResolutionError') || isNotExposed(error),
        () => Effect.succeed<Cards>([]),
      ),
      Effect.flatMap(dated),
      Effect.map(cards => ContextColumnMessage.Loaded({ threadId, cards })),
    ),
    failed: error => ContextColumnMessage.LoadFailed({ message: describeError(error) }),
  }).pipe(Stream.switchMap(message => finishCards(threadId, since, message)))

/** Says why nothing is drawn yet, while the read is tried again: a skeleton for good tells nobody that the server is stuck. */
const unanswered = PageVisibility.follow(
  Stream.fromEffect(
    Effect.delay(
      Effect.sync(() => ContextColumnMessage.LoadFailed({ message: `the server did not answer within ${Duration.format(readBudget)}` })),
      readBudget,
    ),
  ),
)

/** An action at work reads its card every second, this many times; then the action is offered again. */
const workingReads = 10
const workingTick = PageVisibility.rereads('1 second').pipe(Stream.map(() => ContextColumnMessage.WaitedOnAction()))

/** Escape closes the open sheet wherever the focus is: it may still be on the strip, before the sheet takes it a frame later. */
const escapes = Stream.suspend(() =>
  Stream.fromEventListener<KeyboardEvent>(globalThis.document, 'keydown').pipe(
    // Escape in the places menu closes the menu (the kit's own shortcut), never the sheet under it as well.
    Stream.filter(event => event.key === 'Escape' && !(event.target instanceof Element && event.target.closest('[role="menu"]') !== null)),
    Stream.map(event => {
      event.preventDefault()
      return ContextColumnMessage.PressedKey({ key: event.key })
    }),
  ),
)

/**
 * The room the column has: half the window, less the conversation's own minimum (`ContextColumnBounds.widest`), each time the
 * thread's stage or the window changes width. The handle's bound follows it, so a drag reaches as far as the column is drawn.
 */
const MeasureRoom = Mount.makeStream('ContextColumnRoom', { args: {} }, (node: HTMLElement) =>
  Stream.callback<number>(queue =>
    Effect.gen(function* () {
      // The mount runs before the node is in the page: its stage is found once it is.
      while (!node.isConnected) yield* Effect.yieldNow
      const stage = node.closest('[data-part="thread-stage"]')
      if (!(stage instanceof HTMLElement)) return yield* Effect.never
      const measure = () =>
        Queue.offerUnsafe(queue, ContextColumnBounds.widest({ stage: stage.getBoundingClientRect().width, viewport: globalThis.innerWidth }))
      measure()
      const resized = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          resized?.observe(stage)
          globalThis.addEventListener('resize', measure)
        }),
        () =>
          Effect.sync(() => {
            resized?.disconnect()
            globalThis.removeEventListener('resize', measure)
          }),
      )
      return yield* Effect.never
    }),
  ).pipe(Stream.changes),
)

const RoomMessage = UiSchema.TaggedEnum({ Measured: { widest: Schema.Number } })

/** The measure as a part of its own, as the handle is: the column's scene owns no mount it would have to settle. */
const ContextColumnRoom = Html.component({
  name: 'ContextColumnRoom',
  props: Schema.Struct({}),
  model: Schema.Null,
  message: RoomMessage,
  events: RoomMessage,
}).make({
  init: $ => $.set(null),
  update: { Measured: ($, { widest }) => $.emit(RoomMessage.Measured({ widest })) },
  view: h =>
    h.span
      .attr('data-part', 'context-room')
      .attr('aria-hidden', 'true')
      .onMount(MeasureRoom({}).pipe(Mount.map(widest => RoomMessage.Measured({ widest })))),
})

const ticks = wallSeconds.pipe(Stream.map(now => ContextColumnMessage.Ticked({ now })))

/** The new order: the ids already shown keep their place, new ones join in the answer's order (needs first). */
const orderOf = (order: ReadonlyArray<string>, cards: Cards): ReadonlyArray<string> => {
  const ids = new Set(cards.map(card => card.id))
  const kept = order.filter(id => ids.has(id))
  return [...kept, ...cards.map(card => card.id).filter(id => !kept.includes(id))]
}

/** A body a plugin draws for the card (its island or a `context.card:<id>` slot item), which reads on its own. */
const bodyReadsItself = (card: Cards[number], threadId: string) =>
  card.island !== null || slotSource().ordered(`context.card:${card.id}`, { threadId, card: card.id }).length > 0

/**
 * A card that ran out of time before it ever answered is only its title: it may well have nothing to say (a thread linked
 * to no work), so it waits for an answer instead of drawing an empty card that the next read takes away again.
 */
const hasSomethingToShow = (card: Cards[number], threadId: string) => card.unread !== true || bodyReadsItself(card, threadId)

/**
 * The cards in their order. While the run card answers a question in place, a card that declares `answeredInPlace` says
 * only that counter: the question is said once, on the run card, so it leaves Needs you and draws no rows.
 */
const ordered = (
  model: ContextColumnModel,
  options: { readonly threadId: string; readonly answering: boolean; readonly arrangement: CardArrangement },
): Cards =>
  ContextArrangement.drawn({
    cards: model.order.flatMap(id =>
      model.cards
        .filter(card => card.id === id && hasSomethingToShow(card, options.threadId))
        .map(card => (options.answering && card.answeredInPlace !== undefined ? { ...card, needs: null, summary: card.answeredInPlace, rows: [] } : card)),
    ),
    arrangement: options.arrangement,
  })

/** The cards on their one line (as the person left them, unless something new needs them), and those the run card speaks for. */
const foldedOf = (model: ContextColumnModel, props: Props): ReadonlyArray<string> => {
  const folded = model.cards.filter(card => !ContextCardFolds.isOpen(card, props.folds)).map(card => card.id)
  return props.answering ? [...folded, ...model.cards.flatMap(card => (card.answeredInPlace === undefined ? [] : [card.id]))] : folded
}

/** The clipboard write behind a fact's copy: typed, so a test or a replay reads what it copied. */
export const CopyFact = Command.make('ContextColumnCopyFact', { args: { label: Schema.String, text: Schema.String } }, ({ label, text }) =>
  Effect.map(copyText(text), copied => ContextColumnMessage.Copied({ label, copied })),
)

/**
 * The places a panel opened from a card can go (VS Code's Open to the Side, JetBrains' Move to): the dock's five. A plain
 * press opens it where its view declares (`opensIn`), or focuses it where it already is.
 */
const places = [
  { to: 'main', label: 'Main area', icon: 'tab' },
  { to: 'beside', label: 'Split right', icon: 'splitRight' },
  { to: 'left', label: 'Left sidebar', icon: 'sidebar' },
  { to: 'right', label: 'Right sidebar', icon: 'sidebar' },
  { to: 'bottom', label: 'Bottom panel', icon: 'terminal' },
] as const

const opensPanel = (command: string) => command === 'page.panel.open'

const commandName = (command: string) => command.replace(/^page\./u, '')

/** A card's icon by its name, when the page knows one; an unknown name draws none. */
const iconOf = (name: string | null): string | undefined => (name === null ? undefined : Object.entries(iconMasks).find(([key]) => key === name)?.[1])

const markTone = (state: string | null): 'running' | 'done' | 'failed' | 'waiting' | 'idle' => {
  if (state === null) return 'idle'
  if (['running', 'in_progress', 'queued', 'started'].includes(state)) return 'running'
  if (['passed', 'completed', 'done', 'succeeded'].includes(state)) return 'done'
  if (['failed', 'error', 'timed-out', 'cancelled'].includes(state)) return 'failed'
  if (['waitingApproval', 'waiting', 'blocked'].includes(state)) return 'waiting'
  return 'idle'
}

const markBase = { flex: 'none', width: '8px', height: '8px', borderRadius: 'round' } as const
const marks = {
  // DESIGN's state marks: a still accent dot is working, a diamond waits on you.
  running: css.class(markBase, { backgroundColor: 'accent' }),
  // DESIGN's check for done: the answered glyph, never a dot.
  done: classes(iconMasks.check, css.class({ color: 'success' })),
  // A failed row takes the cross the checks card draws, the counterpart of done's check (a red dot read as "running").
  failed: classes(iconMasks.close, css.class({ color: 'danger' })),
  waiting: css.class(markBase, { width: '7px', height: '7px', borderRadius: 'px', backgroundColor: 'warning', transform: 'rotate(45deg)' }),
  idle: css.class(markBase, { borderWidth: '1px', borderStyle: 'solid', borderColor: 'border-strong' }),
}

const iconBox = { flex: 'none', width: '14px', height: '14px', color: 'fg-subtle' } as const

/** The cards' scroll, on a wide pane and in a phone's sheet. */
const columnBase = {
  display: 'flex',
  flexDirection: 'column',
  gap: 1.5,
  boxSizing: 'border-box',
  width: '100%',
  overflowY: 'auto',
  overscrollBehavior: 'contain',
  paddingTop: 1,
  paddingBottom: 2,
  paddingInline: 1.5,
} as const

const styles = {
  column: css.class(columnBase, { position: 'relative', height: '100%' }),
  failed: css.class({ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 0.5 }),
  head: css.class({ display: 'flex', alignItems: 'center', gap: 1, minHeight: '28px', color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium' }),
  headTitle: css.class({ flex: 1, minWidth: 0 }),
  iconButton: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 'none',
    width: '28px',
    height: '28px',
    padding: 0,
    border: 'none',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
    phone: { width: 'tap', height: 'tap' },
  }),
  // A section of the column, not a box (DESIGN.md principle 15): a hairline between two sections, as Linear's issue
  // sidebar and Zed's panels divide theirs, so the controls inside are the only bordered things.
  // One column, each part on its own line; from 21rem the title row also holds the card's head actions (`head`).
  card: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) auto',
    alignContent: 'start',
    containerType: 'inline-size',
    paddingBlock: 0.5,
    '& + &': { paddingTop: 1.5, borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  cardHead: css.class({
    gridColumn: '1 / -1',
    display: 'flex',
    flexWrap: 'nowrap',
    alignItems: 'center',
    columnGap: 1,
    rowGap: 0.25,
    width: '100%',
    minHeight: '28px',
    paddingBlock: 0.5,
    paddingInline: 1,
    border: 'none',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontSize: 'xs',
    fontWeight: 'medium',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent', outlineOffset: '-2px' },
    '@container (inline-size >= 21rem)': { '&:has(+ [data-part="context-card-head-actions"])': { gridColumn: '1', gridRow: '1' } },
    '&:has(+ [data-part="context-card-head-actions"][data-quiet])': { gridColumn: '1', gridRow: '1' },
  }),
  // A mouse resting on a card's head swaps its chevron for the grip (Linear's sidebar): the head drags, in the same slot.
  headGrip: css.class({ display: 'none', '@media (hover: hover)': { '[data-part="context-card-head"]:hover > &': { display: 'inline-flex' } } }),
  chevron: css.class(iconBox, {
    '@media (hover: hover)': { '[data-part="context-card-head"][data-grip]:hover > &': { display: 'none' } },
    transition: 'transform 120ms ease-out',
    '[aria-expanded="false"] > &': { transform: 'rotate(-90deg)' },
  }),
  icon: css.class(iconBox),
  // A labelled verb's icon, and the main verb's always, is in its button's own ink, as the kit's buttons draw theirs: the
  // page on a primary's fill.
  actionIcon: css.class(iconBox, { color: 'inherit' }),
  cardTitle: css.class({ flex: 'none', color: 'fg' }),
  cardSummary: css.class({ flex: 1, minWidth: 0, color: 'fg-muted', fontSize: 'xs', fontWeight: 'normal' }),
  settled: css.class({ width: '12px', height: '12px', marginRight: 0.5, verticalAlign: '-2px' }),
  /** A card that needs the person says so in its own header, once: the count is its only accent. */
  // Never cut: a narrow pane moves the day marker under it instead ("3 question…" hid the one number that mattered).
  // The count in ink, one emphasis: the new dot is the header's only colour, as in the Questions panel.
  cardNeeds: css.class({ flex: 'none', color: 'fg', fontSize: 'xs', fontWeight: 'medium', whiteSpace: 'nowrap' }),
  delta: css.class({ flex: 'none', color: 'fg-subtle', fontSize: 'xs', fontWeight: 'normal', whiteSpace: 'nowrap' }),
  /**
   * The title, what it needs and what is new, as one line that never wraps ("Questions · 3 waiting · 1 new"): a wrapped
   * header left a "·" dangling at a line's end.
   */
  headLine: css.class({
    display: 'flex',
    alignItems: 'baseline',
    flex: '1 1 auto',
    minWidth: 0,
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    // An open card whose rows already count what its summary says keeps the summary for a column wide enough to hold it.
    '&[data-rows-say-it] > *:not(:first-child)': { display: 'none' },
    '@container (inline-size >= 21rem)': { '&[data-rows-say-it] > *:not(:first-child)': { display: 'inline' } },
  }),
  /**
   * The delta's whole anchor ("since today 18:06, your last visit"), quiet under the header, drawn only where it fits
   * whole: a card narrower than its words drops it (the header's tip still has it) rather than cut or wrap it.
   */
  anchor: css.class({
    gridColumn: '1 / -1',
    margin: 0,
    // On the questions' text edge (past the rows' mark and avatar columns), on a desk card and a sheet's only card alike.
    paddingInlineStart: '56px',
    paddingInlineEnd: '8px',
    paddingBottom: 0.5,
    color: 'fg-subtle',
    fontSize: '2xs',
    whiteSpace: 'nowrap',
    '@container (inline-size < 16rem)': { display: 'none' },
  }),
  body: css.class({ gridColumn: '1 / -1', display: 'flex', flexDirection: 'column', paddingTop: 0.5, paddingBottom: 1 }),
  // Linear's property row: a muted label column, the value in the page's text, its copy on hover.
  fact: css.class({
    display: 'grid',
    gridTemplateColumns: '72px minmax(0, 1fr) auto',
    alignItems: 'center',
    // The words sit in the middle of the line whatever its height, so a card's facts are evenly spaced.
    alignContent: 'center',
    gap: 1,
    minHeight: '28px',
    paddingInline: 1,
    fontSize: 'sm',
    // A card with a fact to press gives each of its facts a touch target's height; words alone keep the line's height.
    phone: { '[data-part]:has(> [data-context-fact] button) > &': { minHeight: 'tap' } },
    // Above rows led by a verb, the labels take the verbs' column, so every value starts on one edge.
    '&[data-lead]': { gridTemplateColumns: '60px minmax(0, 1fr) auto' },
  }),
  // The label is a size smaller than its value: both sit on the value's baseline, as each centred alone would land a
  // rounded pixel apart (owner 2026-12-19).
  factLabel: css.class({ alignSelf: 'baseline', color: 'fg-muted', fontSize: 'xs' }),
  factValue: css.class({ display: 'flex', alignItems: 'center', alignSelf: 'baseline', gap: 0.75, minWidth: 0, color: 'fg' }),
  factWords: css.class({ alignSelf: 'baseline' }),
  factOpen: css.class({
    display: 'flex',
    alignItems: 'center',
    alignSelf: 'baseline',
    gap: 0.75,
    minWidth: 0,
    minHeight: '24px',
    // Its words fill the press's height (24px in sm type, 44px on a phone), so they stay centred on its icon while they set
    // the row's baseline.
    lineHeight: 1.715,
    // Its hover pad sits outside the value column, so its icon and words line up with the facts that do not open.
    paddingInline: 0.5,
    marginInlineStart: '-4px',
    marginInlineEnd: '-4px',
    border: 'none',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
    phone: { minHeight: 'tap', lineHeight: 3.143 },
    _hover: { backgroundColor: 'bg-hover' },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
  }),
  copy: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '24px',
    height: '24px',
    padding: 0,
    border: 'none',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    cursor: 'pointer',
    opacity: 0,
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _groupHover: { opacity: 1 },
    '&:focus-visible': { opacity: 1 },
    touch: { opacity: 1 },
    phone: { width: 'tap', height: 'tap', opacity: 1 },
  }),
  factActions: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.25 }),
  factAction: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '24px',
    height: '24px',
    padding: 0,
    border: 'none',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
    phone: { width: 'tap', height: 'tap' },
  }),
  rule: css.class({ height: '1px', marginBlock: 0.5, marginInline: 1, backgroundColor: 'border' }),
  arrange: css.class({ display: 'flex', flexDirection: 'column', gap: 1 }),
  arrangeRows: css.class({ display: 'flex', flexDirection: 'column', margin: 0, padding: 0, listStyle: 'none' }),
  // The rail's Organize row: grip, icon, name, then its arrows and its switch at the end; a card taken off reads muted.
  arrangeRow: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.75,
    minHeight: '32px',
    paddingInline: 0.5,
    borderRadius: 'sm',
    color: 'fg',
    fontSize: 'sm',
    phone: { minHeight: 'tap' },
    _hover: { backgroundColor: 'bg-hover' },
    '&[data-hidden]': { color: 'fg-muted' },
    '& button[disabled]': { opacity: 0.4, cursor: 'default' },
  }),
  arrangeGrip: css.class({ cursor: 'grab' }),
  arrangeTitle: css.class({ flex: 1, minWidth: 0 }),
  arrowUp: css.class({ transform: 'rotate(180deg)' }),
  arrangeFoot: css.class({ display: 'flex', justifyContent: 'flex-end', gap: 0.75, paddingInline: 0.5 }),
  rows: css.class({ display: 'flex', flexDirection: 'column', margin: 0, padding: 0, listStyle: 'none' }),
  // The count before its state on one line, a chip that never wraps inside, the line of chips wrapping between them.
  stats: css.class({ display: 'flex', flexWrap: 'wrap', gap: 0.5, margin: 0, paddingInline: 1, listStyle: 'none' }),
  stat: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    flex: 'none',
    minHeight: '28px',
    paddingInline: 1,
    border: 'none',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    whiteSpace: 'nowrap',
    '&:is(button)': { cursor: 'pointer', backgroundColor: 'bg-muted', _hover: { backgroundColor: 'bg-active' } },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent', outlineOffset: '-2px' },
  }),
  statValue: css.class({ fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  statLabel: css.class({ fontSize: 'xs', color: 'fg-muted' }),
  // One rhythm with the facts and the Subagents rows: 28 px a line, the words in the page's small size, the detail under
  // them a step smaller (Linear's issue sidebar, Zed's agent panel).
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    // A row that opens nothing is a div: without this its padding pushed the value past the card's edge.
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '28px',
    paddingInline: 1,
    paddingBlock: 0.5,
    border: 'none',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    fontSize: 'sm',
    textAlign: 'left',
    '&:is(button)': { cursor: 'pointer', _hover: { backgroundColor: 'bg-hover' } },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent', outlineOffset: '-2px' },
    // The verb that leads sits on the first line of the words, however many lines they take.
    '&[data-lead]': { alignItems: 'baseline' },
  }),
  rowText: css.class({ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0 }),
  /** The 6 px mark on a row that changed since this viewer last looked: the panel draws the same dot. */
  rowNew: css.class({
    flex: 'none',
    width: '6px',
    height: '6px',
    borderRadius: 'full',
    backgroundColor: 'accent',
    '&[data-new="false"]': { visibility: 'hidden' },
  }),
  // A settled row's answer is the content, in the body colour, and the question above an answer steps back; other details stay quiet.
  rowLabel: css.class({ '[data-state="done"] &': { color: 'fg-muted' } }),
  /** A question wraps to a second line before it is cut: two lines, then an ellipsis, the whole in the tip. */
  rowClamp: css.class({ display: '-webkit-box', overflow: 'hidden', overflowWrap: 'anywhere', $raw: { WebkitLineClamp: '2', WebkitBoxOrient: 'vertical' } }),
  /** A detail its card lets wrap (`rows.wrap`): three lines, then an ellipsis. */
  rowDetailClamp: css.class({
    display: '-webkit-box',
    overflow: 'hidden',
    overflowWrap: 'anywhere',
    $raw: { WebkitLineClamp: '3', WebkitBoxOrient: 'vertical' },
  }),
  // Under "Latest answer" the quoted answer is the strongest line: the body ink, one step larger than the question above it.
  // The answer under a quote rule: a quiet 1 px hairline and 8 px to the words.
  rowDetail: css.class({
    color: 'fg-subtle',
    fontSize: 'xs',
    // The rows' own type scale: the answer differs by ink and its rule, not by size, so the card keeps one rhythm.
    '[data-state="done"] &': {
      color: 'fg',
      marginBlock: 0.25,
      paddingInlineStart: '8px',
      borderInlineStartWidth: '1px',
      borderInlineStartStyle: 'solid',
      borderInlineStartColor: 'border',
    },
  }),
  markCell: css.class({ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: 'none', width: '12px' }),
  /** The work a row points at (the commit it was answered with), under its words: an id reads as a link and is one. */
  // Under the row's words, aligned with them past the dot's gutter: one more meta line, not a second control row.
  rowLinks: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    margin: 0,
    paddingInlineStart: '28px',
    paddingInlineEnd: '8px',
    // Past the identity tile too, when the row has one: the meta line keeps the row's text edge.
    '&[data-avatar]': { paddingInlineStart: '56px' },
    listStyle: 'none',
    color: 'fg-subtle',
    fontSize: 'xs',
  }),
  // A revision it names is a link: the link colour, underlined on hover, and a press opens the graph on it.
  rowLink: css.class({
    padding: 0,
    border: 'none',
    backgroundColor: 'transparent',
    color: 'accent',
    font: 'inherit',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    textDecorationLine: 'none',
    textUnderlineOffset: '2px',
    cursor: 'pointer',
    _hover: { textDecorationLine: 'underline' },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent', outlineOffset: '2px' },
    // The 44 px target reaches over its neighbours without spacing the line: it sits tight under the answer.
    phone: { minHeight: 'tap', minWidth: 'tap', marginTop: '-1.5', marginBottom: '-1.5' },
  }),
  // A narrow right column (`40m`, `2d`): the words keep the width and show whole in their tip when cut.
  rowValue: css.class({
    flex: 'none',
    minWidth: '24px',
    textAlign: 'right',
    color: 'fg-muted',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    '&[data-tone="danger"]': { color: 'danger-ink', fontWeight: 'medium' },
    '&[data-tone="warning"]': { color: 'warning-ink', fontWeight: 'medium' },
    // A value that leads its row (`rows.lead`): one left column of verbs.
    '&[data-lead]': { width: '60px', textAlign: 'left' },
  }),
  // A row's own actions (Run now, Cancel), quiet buttons beside its words; under the row when it itself opens a view.
  rowActions: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5, flex: 'none', paddingInlineEnd: '8px' }),
  rowWithActions: css.class({ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', alignItems: 'center', minWidth: 0 }),
  /** A row's words as their own press when the row opens nothing: the row's look, no button chrome. */
  rowTextPress: css.class({
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    color: 'inherit',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
    // Its own touch target on a phone: the row around it takes no press.
    phone: { minHeight: 'tap', justifyContent: 'center' },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent', outlineOffset: '2px' },
  }),
  /** Unfolded words: every line, wrapped wherever it must. */
  rowWhole: css.class({ overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }),
  rowAction: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    minHeight: '24px',
    paddingInline: 0.75,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'xs',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
    // Pressed and at work: still readable and focused, it takes no second press.
    '&[aria-disabled="true"]': { cursor: 'default', color: 'fg-subtle', backgroundColor: 'transparent' },
  }),
  /** A row action with an icon is the icon alone (Raycast's accessories): its name is its label and its tip. */
  rowActionIcon: css.class({ justifyContent: 'center', width: '24px', paddingInline: 0, phone: { width: 'tap' } }),
  rowValueInline: css.class({ fontVariantNumeric: 'tabular-nums' }),
  /** Who and when under a row's words ("coder · 40m"), as the panel's meta line: the name in ink, the rest quiet. */
  rowMeta: css.class({ display: 'flex', alignItems: 'baseline', minWidth: 0, color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  rowMetaName: css.class({ color: 'fg', fontWeight: 'medium' }),
  // The transcript's decision row in the panel: the question muted, "✓ You answered · now", then the answer.
  decisionRow: css.class({ alignItems: 'flex-start', paddingBlock: 0.5 }),
  decisionMarkCell: css.class({ height: '16px' }),
  decisionAsked: css.class({ color: 'fg-muted' }),
  decisionLine: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    minWidth: 0,
    marginTop: 0.25,
    color: 'fg-subtle',
    fontVariantNumeric: 'tabular-nums',
  }),
  decisionCheck: css.class({ width: '12px', height: '12px' }),
  decisionAnswer: css.class({ marginTop: 0.25, color: 'fg', fontWeight: 'medium', overflowWrap: 'anywhere' }),
  /** A thin rule with a label, before the rows a card groups apart (the newest answer). */
  divider: css.class({ display: 'flex', alignItems: 'center', gap: 1, marginTop: 1.5, marginBottom: 0.25, paddingInline: 1 }),
  dividerLabel: css.class({ flex: 'none', color: 'fg-subtle', fontSize: '2xs' }),
  dividerLine: css.class({ flex: 1, height: '1px', backgroundColor: 'border' }),
  more: css.class({ paddingInline: 1, color: 'fg-subtle', fontSize: 'xs' }),
  // The card's footer, apart from its properties: small bordered buttons, a panel's place menu a segment of its button.
  actions: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    gap: 0.75,
    marginTop: 0.5,
    paddingTop: 1,
    paddingInline: 1,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    // Only a way into a fuller view (Open in Questions): the card's footer row, its hairline as far from the rows above as
    // the button is from it and from the card's edge below.
    '&[data-quiet]': { marginTop: 1 },
  }),
  /**
   * A card's head actions (Land, Review, VCS graph): its footer, after the body, in a narrow column, and hidden while it
   * is folded; from 21rem, the end of its title row, folded or not (GitHub's PR header, Linear's issue toolbar).
   */
  headActions: css.class({
    gridColumn: '1 / -1',
    order: 1,
    '&[data-folded]': { display: 'none' },
    '@container (inline-size >= 21rem)': {
      order: 0,
      gridColumn: '2',
      gridRow: '1',
      alignSelf: 'center',
      flexWrap: 'nowrap',
      marginTop: 0,
      paddingTop: 0,
      paddingInlineStart: 0,
      borderTopWidth: 0,
      '&[data-folded]': { display: 'flex' },
      '&[data-quiet]': { marginTop: 0 },
      // Beside the title a verb is as tall as the title; a lone verb that is not the main one is a bare icon (VS Code's view
      // toolbar), a verb with places keeps its split box (GitHub's merge button).
      '& [data-context-action], & [data-context-place]': { minHeight: '22px' },
      '& [data-context-action]:not([data-primary]):not(:has(+ button))': { borderColor: 'transparent' },
    },
    // Only a way into a fuller view (the Branch map's icon): it fits the title row at any width, so it never makes a footer.
    '&[data-quiet]': {
      order: 0,
      gridColumn: '2',
      gridRow: '1',
      alignSelf: 'center',
      flexWrap: 'nowrap',
      marginTop: 0,
      paddingTop: 0,
      paddingInlineStart: 0,
      borderTopWidth: 0,
    },
    '&[data-quiet][data-folded]': { display: 'flex' },
  }),
  actionLabelHidden: css.class({ position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clipPath: 'inset(50%)', whiteSpace: 'nowrap' }),
  actionGroup: css.class({ position: 'relative', display: 'inline-flex', alignItems: 'stretch' }),
  action: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    // A phone's 44 px target is wider than an icon alone.
    justifyContent: 'center',
    gap: 0.75,
    minHeight: '28px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
    // The card's main verb (GitHub's Merge, Linear's primary button): the page's ink as the fill.
    '&[data-primary]': { backgroundColor: 'fg', borderColor: 'fg', color: 'bg', _hover: { backgroundColor: 'fg', opacity: 0.88 } },
    '&:has(+ button)': { borderTopRightRadius: 0, borderBottomRightRadius: 0 },
    // A way into a fuller view (Open in Questions): text in the muted ink, no box, the page's ink on hover.
    '&[data-quiet]': { borderColor: 'transparent', paddingInline: 0.5, color: 'fg-muted', _hover: { backgroundColor: 'bg-hover', color: 'fg' } },
  }),
  placeSegment: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '22px',
    padding: 0,
    borderWidth: '1px',
    borderLeftWidth: 0,
    borderStyle: 'solid',
    borderColor: 'border',
    borderTopRightRadius: 'sm',
    borderBottomRightRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    cursor: 'pointer',
    phone: { width: '36px' },
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
  }),
  /** The places menu's card, in the top layer: no card or column clips it. */
  placeMenu: css.class({
    display: 'flex',
    flexDirection: 'column',
    minWidth: '168px',
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    outline: 'none',
  }),
  placeEntry: css.class({
    boxSizing: 'border-box',
    cursor: 'pointer',
    outline: 'none',
    '&[data-highlighted]': { backgroundColor: 'bg-hover' },
    phone: { minHeight: 'tap' },
  }),
  folded: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 1,
    paddingTop: 1,
  }),
  // The folded strip's cards, under its toggle: one 28 px icon each, a dot on the one that needs you or failed.
  stripRule: css.class({ width: '16px', height: '1px', backgroundColor: 'border', marginBlock: 0.5 }),
  stripSlot: css.class({ position: 'relative', display: 'flex', justifyContent: 'center', width: '100%' }),
  stripIcon: css.class({
    position: 'relative',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '32px',
    height: '32px',
    padding: 0,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&[aria-expanded="true"]': { backgroundColor: 'bg-active', color: 'fg' },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
  }),
  stripGlyph: css.class(iconBox, { width: '18px', height: '18px', color: 'inherit' }),
  stripFlag: css.class({
    position: 'absolute',
    top: '4px',
    right: '4px',
    width: '6px',
    height: '6px',
    borderRadius: 'round',
    backgroundColor: 'warning',
    '&[data-flag="failed"]': { backgroundColor: 'danger' },
  }),
  // The card floating beside the strip: over the conversation, never moving it; it fades in after a short rest so a
  // pointer passing over the strip shows nothing.
  peek: css.class({
    position: 'absolute',
    top: 0,
    // Flush with the strip: a gap between the icon and the float would close it on the way across.
    right: '100%',
    zIndex: 20,
    animation: 'enter 120ms ease-out 200ms both',
  }),
  // The edge the column is dragged by: a 12 px strip along its left border, inside the scroll so nothing clips it.
  edge: css.class({
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 0,
    width: '12px',
    zIndex: 2,
    overflow: 'hidden',
    '& [data-part="column-line"]': { left: 0 },
    // A phone has no column edge to drag: its context is a sheet, as the other column handles hide there.
    phone: { display: 'none' },
  }),
  // A phone hides the strip while it only says Where (machine, folder, Open in editor): the folder is in the composer's ⋯,
  // and an editor would open on the server's screen. Another card (a plan, a question) still shows it.
  stripRow: css.class({ phoneLayout: { '&:has(> [data-tip="Where"])': { display: 'none' } } }),
  strip: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    minHeight: '44px',
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
    // A row of the open Status box, whose frame is the only one: a hairline over it (`stackCard`).
    '[data-part="thread-status"][data-open]:not(:has([data-dock-approval])) &': {
      borderInlineWidth: 0,
      borderBottomWidth: 0,
      borderRadius: 0,
      backgroundColor: 'bg',
      position: 'relative',
      minHeight: '36px',
      paddingInlineStart: '40px',
      paddingInlineEnd: '14px',
    },
    '[data-phone] [data-part="thread-status"][data-open]:not(:has([data-dock-approval])) &': {
      gap: 0.75,
      minHeight: 'tap',
      paddingInlineEnd: '22px',
      backgroundColor: 'transparent',
    },
  }),
  /** The mark; in the open Status box it stands in the rows' column of marks, so every title starts on one x (`stackBanner.mark`). */
  stripLead: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    '[data-part="thread-status"][data-open]:not(:has([data-dock-approval])) &': {
      position: 'absolute',
      insetInlineStart: '20px',
      top: 0,
      bottom: 0,
      width: '20px',
    },
  }),
  /** The card's name before what it says, bold as the titles of the rows beside it. */
  stripTitle: css.class({ '[data-part="thread-status"][data-open]:not(:has([data-dock-approval])) &': { fontWeight: 'semibold' } }),
  stripLine: css.class({ display: 'flex', flex: 1, minWidth: 0, whiteSpace: 'nowrap' }),
  stripText: css.class({ flex: '0 1 auto', minWidth: 0 }),
  stripAnchor: css.class({ flex: '0 1000 auto', minWidth: 0, color: 'fg-muted' }),
  stripRest: css.class({ flex: '0 100 auto', minWidth: 0 }),
  // The sheet's scroll: room under the last card so its action is never cut, and a fade at the bottom edge that says the
  // list scrolls on while it does.
  sheetFooter: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    gap: 0.75,
    flex: 'none',
    paddingBlock: 1,
    paddingInline: 2,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
  }),
  // No `height: 100%`: it shrinks to the room the sheet leaves above its pinned footer and scrolls there, so the last row
  // ends above the footer instead of under it.
  sheetColumn: css.class(columnBase, {
    flex: '1 1 auto',
    minHeight: 0,
    // No bottom padding: the last card's own 4 px and its link's 44 px press (which hangs 12 px under the line) end the list
    // on the footer's rule.
    paddingBottom: 0,
    // The cards' 12 px apart as their own margin, not the column's gap, so no gap sits before the fade.
    gap: 0,
    '& > [data-context-card] + [data-context-card]': { marginTop: 1.5 },
    // The sheet is the container: its cards drop their own box, so there is one edge, not two.
    '& > [data-context-card]': { borderWidth: 0, borderRadius: 0, backgroundColor: 'transparent' },
    // Stuck over the cards' bottom edge while the list scrolls on; at the end its margin takes back its own height, so it
    // lies over the last card's padding and adds no empty band above the footer.
    '&::after': {
      content: '""',
      position: 'sticky',
      bottom: 0,
      flex: 'none',
      height: '12px',
      marginTop: '-1.5',
      pointerEvents: 'none',
      backgroundImage: 'linear-gradient(to bottom, transparent, var(--notre-color-bg))',
    },
  }),
  sheetLayer: css.class({
    position: 'fixed',
    inset: 0,
    width: 'auto',
    height: 'auto',
    margin: 0,
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    overflow: 'visible',
    // The layer paints its own interactive scrim beneath the sheet, so suppress the phone's blurred popover backdrop.
    '&:is(:root[data-phone-nav] *)[popover]:popover-open::backdrop': { backgroundColor: 'transparent', backdropFilter: 'none' },
  }),
  scrim: css.class({ position: 'fixed', inset: 0, zIndex: 40, backgroundColor: 'backdrop' }),
  sheet: css.class({
    position: 'fixed',
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 41,
    display: 'flex',
    flexDirection: 'column',
    boxSizing: 'border-box',
    // The first stop leaves the newest turn in view and a three-question card whole, its latest answer's meta line
    // included (at 50% the fade sat on it); the grabber takes it to 92% when the person wants the whole list.
    maxHeight: '60dvh',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    borderTopLeftRadius: 'lg',
    borderTopRightRadius: 'lg',
    backgroundColor: 'bg',
    boxShadow: 'raised',
    overscrollBehavior: 'contain',
    $raw: { paddingBottom: 'max(12px, env(safe-area-inset-bottom))' },
  }),
  sheetTall: css.class({ maxHeight: '92dvh' }),
  /** The sheet's drag handle: a 44 px target holding a 36 × 4 px pill, pressed (or dragged up) for the second stop. */
  grabber: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '100%',
    minHeight: '44px',
    padding: 0,
    border: 'none',
    backgroundColor: 'transparent',
    cursor: 'grab',
    touchAction: 'none',
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent', outlineOffset: '-2px' },
  }),
  grabberBar: css.class({ width: '36px', height: '4px', borderRadius: 'full', backgroundColor: 'border-strong' }),
  sheetHead: css.class({ display: 'flex', alignItems: 'center', gap: 1, minHeight: '44px', paddingInline: 2, fontSize: 'sm', fontWeight: 'semibold' }),
  /** One card names itself: the close button sits in the grabber's row, so no empty title row sits above the card. */
  sheetHeadFloat: css.class({ position: 'absolute', top: 0, right: 0 }),
}

const ContextColumnDef = Html.component({
  name: 'ContextColumn',
  props: ContextColumnProps,
  model: ContextColumnModel,
  message: ContextColumnMessage,
  events: ContextColumnEvents,
})

type H = Html.H<ContextColumnMessage>
type Props = typeof ContextColumnProps.Type

const timerOf = (since: number | null, now: number) => (since === null || now === 0 || now < since ? null : TextKit.elapsed({ since, now }))

/** The one `·` of a meta line, inline: the same spacing as between the line's own items. */
const sepOf = (h: H) => () => h.span.class(Meta.sep).attr('aria-hidden', 'true').children('·')

/** Whose a row is: the shared identity tile (the Questions panel draws the same one), its name for a screen reader. */
const avatarView = (h: H, avatar: { readonly id: string; readonly name: string }) => {
  const identity = Identity.of(avatar.id === '' ? avatar.name : avatar.id)
  return h.span
    .class(identity.className)
    .attr('data-part', 'context-row-avatar')
    .attr('data-agent', identity.agent ? 'true' : undefined)
    .children(h.span.attr('aria-hidden', 'true').children(avatar.name.slice(0, 1)), h.span.class(srOnly).children(avatar.name))
}

/** A row's name in the column's state: its card and its words, which stay put from one read to the next. */
/** One pressed action of a row: what it runs, so two rows with the same words stay apart. */
const actionKey = (action: { readonly command: string; readonly input: unknown }) => `${action.command}\u0000${JSON.stringify(action.input)}`

const rowKey = (card: string, row: Cards[number]['rows'][number]) => `${card}\u0000${row.label}`

/**
 * One row of a card: its mark, its words, a live timer or its value, and a press when the card names one. A row that
 * opens nothing unfolds its words whole on a press. Its own actions always end the line, outside its press, so a long
 * label is cut before them and they never move (owner 2026-12-17: Run now and Cancel jumped left of the words).
 */
const rowView = (
  h: H,
  row: Cards[number]['rows'][number],
  place: {
    readonly now: number
    readonly card: string
    readonly key: string
    readonly unfolded: ReadonlyArray<string>
    readonly working: ContextColumnModel['working']
  },
) => {
  const now = place.now
  const tone = markTone(row.state)
  const linked = row.links.length > 0
  const value = timerOf(row.since, now) ?? row.value ?? ''
  // A row with an avatar reads as the panel's: who and when on a meta line under its words, no right-hand column.
  // A settled row with its answer is the transcript's decision row: the asker's mark and the question, muted, then
  // "✓ You answered · now" on one line and the answer whole on its own line below, as the transcript draws it.
  const decision = tone === 'done' && row.detail !== null && row.avatar !== null
  const withMeta = row.avatar !== null || decision
  const metaUnder = linked || withMeta
  const valuePieces = () =>
    Meta.join(
      value
        .split(' · ')
        .map((piece, index) =>
          index === 0 && row.avatar !== null && piece === row.avatar.name ? h.span.class(styles.rowMetaName).children(piece) : h.span.children(piece),
        ),
      sepOf(h),
    )
  // One fixed 12 px column before the words: a row's state glyph when it has one, else the dot that only means new. A row
  // with an avatar has one leading marker, the avatar: its state is said in words, never a second glyph beside it.
  const askerBrand = row.avatar === null ? null : BrandMarks.of({ agent: row.avatar.name })
  const answer = row.detail ?? ''
  // The transcript's order: who answered, then the rest of the value (its age).
  const [who = '', ...after] = value === '' || linked ? [] : value.split(' · ')
  const open = row.open
  const rowActions = decision ? [] : (row.actions ?? [])
  const unfolded = place.unfolded.includes(place.key)
  const actionButtons = () =>
    rowActions.map(action => {
      const icon = iconOf(action.icon)
      const named = h.button
        .attr('type', 'button')
        .class(classes(styles.rowAction, icon !== undefined && styles.rowActionIcon, phoneTargets))
        .attr('data-context-row-action', action.id)
        .attr('data-quiet', action.quiet ? '' : undefined)
      const busy = action.busy !== undefined && place.working.some(each => each.key === actionKey(action))
      const title = busy ? (action.busy ?? action.title) : action.title
      const button = busy
        ? named.attr('aria-disabled', 'true').attr('data-busy', '')
        : action.busy === undefined
          ? named.on('click', ContextColumnMessage.PressedRow({ command: action.command, input: action.input }))
          : named.on('click', ContextColumnMessage.PressedBusyAction({ card: place.card, command: action.command, input: action.input }))
      return icon === undefined
        ? button.attr('aria-label', action.busy === undefined ? undefined : `${title} ${row.label}`).children(title)
        : button
            .attr('aria-label', action.busy === undefined ? title : `${title} ${row.label}`)
            .attr('data-tip', title)
            .children(h.span.class(classes(styles.icon, icon)).attr('aria-hidden', 'true'), busy && h.span.class(srOnly).children(title))
    })
  // A row that opens nothing: its words are their own press, which unfolds them whole.
  const words =
    open === null
      ? h.button
          .attr('type', 'button')
          .class(classes(styles.rowText, styles.rowTextPress))
          .attr('data-part', 'context-row-words')
          .attr('aria-expanded', String(unfolded))
          .on('click', ContextColumnMessage.ToggledRow({ row: place.key }))
      : h.span.class(styles.rowText)
  const decisionChildren = () => [
    h.span
      .class(classes(styles.markCell, styles.decisionMarkCell))
      .attr('aria-hidden', 'true')
      .children(askerBrand !== null && BrandMarks.mark(h, { brand: askerBrand, size: 'sm' }).attr('data-part', 'context-row-asker')),
    h.span.class(srOnly).children(row.state ?? ''),
    h.span.class(styles.rowText).children(
      h.span.class(classes(styles.decisionAsked, styles.rowClamp)).attr('data-tip', row.label).attr('data-tip-when', 'cut').children(row.label),
      h.span
        .class(styles.decisionLine)
        .attr('data-part', 'context-row-decision')
        .children(
          h.span.class(classes(marks.done, styles.decisionCheck)).attr('aria-hidden', 'true').attr('data-part', 'context-row-mark'),
          ...Meta.join(
            [who, ...after].filter(piece => piece !== '').map(piece => h.span.children(piece)),
            sepOf(h),
          ),
        ),
      h.span.class(styles.decisionAnswer).attr('data-part', 'context-row-answer').children(answer),
    ),
  ]
  const lead = row.lead === true ? '' : undefined
  const valueView = () =>
    h.span
      .class(styles.rowValue)
      .attr('data-lead', lead)
      .attr('data-part', 'context-row-value')
      .attr('data-tone', row.tone)
      .children(timerOf(row.since, now) ?? row.value ?? '')
  const children = decision
    ? decisionChildren()
    : [
        row.lead === true
          ? valueView()
          : h.span
              .class(styles.markCell)
              .attr('aria-hidden', 'true')
              .children(
                row.state === null || row.avatar !== null
                  ? h.span
                      .class(styles.rowNew)
                      .attr('data-new', row.new ? 'true' : 'false')
                      .attr('data-part', 'context-row-new')
                  : h.span.class(marks[tone]).attr('data-part', 'context-row-mark'),
              ),
        ...(row.state === null ? [] : [h.span.class(srOnly).children(row.state)]),
        row.avatar === null ? null : avatarView(h, row.avatar),
        words.children(
          // One line each, cut with an ellipsis and whole in the tip, so the value column stays one straight edge.
          h.span
            .class(classes(row.detail !== null && styles.rowLabel, unfolded ? styles.rowWhole : styles.rowClamp))
            .attr('data-tip', unfolded ? undefined : row.label)
            .attr('data-tip-when', 'cut')
            .children(row.label),
          row.detail !== null &&
            h.span
              .class(classes(styles.rowDetail, unfolded ? styles.rowWhole : row.wrap === true ? styles.rowDetailClamp : truncate))
              .attr('data-tip', unfolded ? undefined : row.detail)
              .attr('data-tip-when', 'cut')
              .children(row.detail),
          !(!withMeta || linked || value === '') &&
            h.span
              .class(styles.rowMeta)
              .attr('data-part', 'context-row-meta')
              .children(...valuePieces()),
        ),
        // A row with work under it says its value on that line ("5m · commit 373bd54b"), so it reads as one more meta line.
        metaUnder || row.lead === true ? null : valueView(),
      ]
  const line =
    open === null
      ? h.div
          .class(classes(styles.row, decision && styles.decisionRow))
          .attr('data-lead', lead)
          .children(...children)
      : Link.on(
          h.button
            .attr('type', 'button')
            .class(classes(styles.row, phoneTargets, decision && styles.decisionRow))
            .attr('data-lead', lead)
            .attr('data-part', 'context-row')
            .attr('data-context-row-open', '')
            .attr('data-list-row', ''),
          { as: 'button', activate: intent => ContextColumnMessage.PressedRow({ command: open.command, input: open.input, intent }) },
        ).children(...children)
  return h.li.attr('data-state', tone).children(
    row.divider !== null &&
      h.div
        .class(styles.divider)
        .attr('data-part', 'context-row-divider')
        .children(h.span.class(styles.dividerLabel).children(row.divider), h.span.class(styles.dividerLine).attr('aria-hidden', 'true')),
    // The row and its own actions in one grid: the row takes what is left and cuts its words, the actions keep the end.
    rowActions.length === 0
      ? line
      : h.div.class(styles.rowWithActions).children(
          line,
          h.span
            .class(styles.rowActions)
            .attr('data-part', 'context-row-actions')
            .children(...actionButtons()),
        ),
    // The work a row names, under its words and outside its press: a commit id reads as a link and is one.
    row.links.length !== 0 &&
      h.ul
        .class(styles.rowLinks)
        .attr('data-avatar', row.avatar === null ? undefined : '')
        .children(
          ...Meta.join(
            [
              value === ''
                ? null
                : h.li
                    .class(styles.rowValueInline)
                    .attr('data-part', 'context-row-value')
                    .children(...valuePieces()),
              ...row.links.map((link, index) =>
                h.li.key(`${link.command}:${link.label}:${String(index)}`).children(
                  Link.on(h.button.attr('type', 'button').class(styles.rowLink).attr('data-part', 'context-row-link'), {
                    as: 'button',
                    activate: intent => ContextColumnMessage.PressedRow({ command: link.command, input: link.input, intent }),
                  }).children(link.label),
                ),
              ),
            ],
            () => h.li.class(Meta.sep).attr('aria-hidden', 'true').children('·'),
          ),
        ),
  )
}

/** A card's rows beyond this many fold into "N more": a 50-step plan stays a card, not a page. */
const rowsShown = 8

const cardView = (
  h: H,
  card: Cards[number],
  options: {
    readonly threadId: string
    readonly folded: boolean
    readonly now: number
    readonly id: string
    readonly placing: string
    readonly copied: string
    readonly unfolded: ReadonlyArray<string>
    readonly working: ContextColumnModel['working']
    readonly tabs: { readonly [card: string]: string }
    readonly phone: boolean
    readonly pinned: string
    readonly single: boolean
    /** The column's drag, or `null` where a card does not move (a peek, a phone's sheet). */
    readonly drag: DragPreview | null
  },
) => {
  const icon = iconOf(card.icon)
  // An open card's facts or island say what its summary would; a card that lists rows, or draws nothing else, says it in the header.
  const bodySaysIt = card.facts.length > 0 || card.island !== null
  // A body a plugin draws for the card reads on its own: a header that ran out of time has nothing to add to it.
  const readsItself = card.unread === true && bodyReadsItself(card, options.threadId)
  const summary = readsItself ? '' : (card.needs ?? (options.folded || card.rows.length > 0 || !bodySaysIt ? (card.summary ?? '') : ''))
  const age = card.kept && card.readAt !== undefined ? timerOf(card.readAt, options.now) : null
  const headWords = [
    icon === undefined ? null : h.span.class(classes(styles.icon, icon)).attr('aria-hidden', 'true'),
    h.span.class(styles.headLine).children(
      ...Meta.join(
        [
          h.span.class(styles.cardTitle).children(card.title),
          card.needs === null && summary === ''
            ? null
            : h.span
                .class(card.needs === null ? classes(styles.cardSummary, truncate) : styles.cardNeeds)
                .attr('data-part', 'context-card-summary')
                .attr('data-tip', card.needs ?? card.summary ?? undefined)
                .attr('data-tip-when', 'cut')
                // The count that needs the person is the card's one accent; its other line takes the quiet spot. A card
                // that declares its work done (`settled`) leads it with the answered check, as the strip does.
                .children(
                  card.needs === null &&
                    card.settled !== undefined &&
                    h.span.class(classes(marks.done, styles.settled)).attr('data-part', 'context-card-settled').attr('aria-hidden', 'true'),
                  summary,
                ),
          card.delta === null
            ? null
            : h.span
                .class(styles.delta)
                .attr('data-part', 'context-card-delta')
                .attr('data-tip', card.deltaTip ?? undefined)
                .children(card.delta),
        ],
        sepOf(h),
      ),
    ),
  ]
  // "since today 18:06, your last visit": the anchor of "new", quiet under the header, only while the card is open.
  const anchor = card.deltaTip === null ? null : h.p.class(styles.anchor).attr('data-part', 'context-card-anchor').children(card.deltaTip)
  // The only card of a phone's sheet is the sheet: the grabber folds it, so its head draws no second chevron.
  if (options.single)
    return h.section
      .key(card.id)
      .attr('id', `${options.id}-${card.id.replace(/[^a-z0-9-]/giu, '-')}`)
      .class(styles.card)
      .attr('data-context-card', card.id)
      .attr('aria-label', card.title)
      .children(
        h.div
          .class(classes(styles.cardHead, phoneTargets))
          .attr('data-part', 'context-card-head')
          .attr('data-tip', age === null ? undefined : `Updated ${age} ago`)
          .children(...headWords),
        headActionsView(h, card, options),
        anchor,
        bodyView(h, card, options),
      )
  const drag = options.drag
  const head = h.button
    .attr('type', 'button')
    .class(classes(styles.cardHead, phoneTargets, drag !== null && grabHandle))
    .attr('data-grip', drag === null ? undefined : '')
    .attr('aria-expanded', options.folded ? 'false' : 'true')
    .attr('data-part', 'context-card-head')
    .attr('data-tip', age === null ? undefined : `Updated ${age} ago`)
    .on('click', ContextColumnMessage.PressedFold({ card: card.id, folded: !options.folded, attention: ContextCardFolds.attentionOf(card) }))
    .on('contextmenu', ({ x, y }) => ContextColumnMessage.OpenedCardMenu({ card: card.id, x, y }), { preventDefault: true })
    .children(
      h.span.class(classes(styles.chevron, iconMasks.chevronDown)).attr('aria-hidden', 'true'),
      drag !== null && h.span.class(classes(styles.headGrip, gripGlyph)).attr('data-part', 'context-card-grip').attr('aria-hidden', 'true'),
      ...headWords,
    )
  const section = h.section
    .key(card.id)
    .ref(ContextCardSection(options.id, card.id))
    .attr('id', `${options.id}-${card.id.replace(/[^a-z0-9-]/giu, '-')}`)
    .class(classes(styles.card, dragPreviewRow))
    .attr('data-context-card', card.id)
    .attr('aria-label', card.title)
  return (
    drag === null
      ? section
      : section
          .attr('data-dragging', DragPreviews.draggingAttr(drag, card.id))
          .attr('data-drop-edge', DragPreviews.dropEdgeAttr(drag, card.id))
          .dropTarget({ accepts: [cardDrag], dropEffect: 'move' })
          .on('dragover', ({ y, height }) => ContextColumnMessage.DraggedOverCard({ card: card.id, edge: DragPreviews.edgeAt({ y, height }) }))
          .on('dragleave', () => ContextColumnMessage.DragLeftCard({ card: card.id }))
          .on('drop', drop => droppedOn(card.id, drop))
  ).children(
    drag === null
      ? head
      : head
          .draggable({ [cardDrag]: card.id }, { effectAllowed: 'move' })
          .on('dragstart', () => ContextColumnMessage.DraggedCard({ card: card.id }))
          .on('dragend', () => ContextColumnMessage.DragEndedCard()),
    headActionsView(h, card, options),
    !options.folded && anchor,
    !options.folded && bodyView(h, card, options),
  )
}

/** One property row: its label, its value (a press when it opens a view, the whole value on hover), its copy and its own actions. */
const factView = (
  h: H,
  fact: Cards[number]['facts'][number],
  options: { readonly copied: string; readonly actions: Cards[number]['actions']; readonly led: boolean },
) => {
  const copied = options.copied
  const icon = iconOf(fact.icon)
  const value = [
    icon === undefined ? null : h.span.class(classes(styles.icon, icon)).attr('aria-hidden', 'true'),
    h.span.class(classes(truncate, styles.factWords)).children(fact.value),
  ]
  const tip = fact.tip ?? fact.value
  const openFact = fact.open
  return h.div
    .class(classes('group', styles.fact))
    .attr('data-lead', options.led ? '' : undefined)
    .attr('data-context-fact', fact.label)
    .children(
      h.span.class(styles.factLabel).children(fact.label),
      openFact === null
        ? h.span
            .class(styles.factValue)
            .attr('data-context-fact-value', fact.label)
            .attr('data-tip', tip)
            .attr('data-tip-when', fact.tip === null ? 'cut' : undefined)
            .children(...value)
        : Link.on(
            h.button
              .attr('type', 'button')
              .class(styles.factOpen)
              .attr('data-context-fact-value', fact.label)
              .attr('data-tip', tip)
              .attr('data-tip-when', fact.tip === null ? 'cut' : undefined),
            { as: 'button', activate: intent => ContextColumnMessage.PressedRow({ command: openFact.command, input: openFact.input, intent }) },
          ).children(...value),
      h.span.class(styles.factActions).children(
        fact.copy !== null &&
          h.button
            .attr('type', 'button')
            .class(styles.copy)
            .attr('data-context-copy', fact.label)
            .attr('aria-label', copied === fact.label ? `${fact.label} copied` : `Copy ${fact.label.toLowerCase()} path`)
            .attr('data-tip', copied === fact.label ? 'Copied' : 'Copy path')
            .on('click', ContextColumnMessage.PressedCopy({ label: fact.label, text: fact.copy }))
            .children(h.span.class(classes(styles.icon, copied === fact.label ? iconMasks.check : iconMasks.copy)).attr('aria-hidden', 'true')),
        // The fact's own verbs (Open in editor on the folder), beside its copy: no footer button that belongs to nothing.
        ...options.actions.map(action =>
          Link.on(
            h.button
              .attr('type', 'button')
              .class(classes(styles.factAction, phoneTargets))
              .attr('data-context-action', action.id)
              .attr('aria-label', action.title)
              .attr('data-tip', action.title),
            { as: 'button', activate: intent => ContextColumnMessage.PressedRow({ command: action.command, input: action.input, intent }) },
          ).children(h.span.class(classes(styles.icon, iconOf(action.icon) ?? stackIcons.external)).attr('aria-hidden', 'true')),
        ),
      ),
    )
}

/** The places menu's last row: the kind forgets this device's place, so it opens where its view declares next time. */
const resetPlace = 'reset'

/** One action: a quiet button; one that opens a panel has a chevron with the dock's places (VS Code's Open to the Side). */
const actionView = (
  h: H,
  card: Cards[number],
  action: Cards[number]['actions'][number],
  options: { readonly scope: string; readonly placing: string; readonly phone: boolean; readonly inHead?: boolean },
) => {
  const { placing, phone } = options
  const icon = iconOf(action.icon)
  const key = `${card.id}:${action.id}`
  // A head verb the page draws an icon for is that icon alone, at any width, so the head's verbs keep one row; its words are
  // its name and tip. An icon the page has no mask for keeps the words, never an empty box.
  const iconOnly = options.inHead === true && icon !== undefined
  const button = Link.on(
    h.button
      .attr('type', 'button')
      .class(classes(styles.action, phoneTargets))
      .attr('data-context-action', action.id)
      .attr('data-primary', action.primary ? '' : undefined)
      .attr('data-quiet', action.quiet ? '' : undefined)
      .attr('data-tip', iconOnly ? action.title : undefined)
      // Beside the end of a title row the tip opens to its left, as the column's own head button's does.
      .attr('data-tip-side', iconOnly ? 'left' : undefined),
    { as: 'button', activate: intent => ContextColumnMessage.PressedRow({ command: action.command, input: action.input, intent }) },
  ).children(
    icon !== undefined && h.span.class(classes(iconOnly && !action.primary ? styles.icon : styles.actionIcon, icon)).attr('aria-hidden', 'true'),
    iconOnly ? h.span.class(styles.actionLabelHidden).children(action.title) : action.title,
  )
  if (!opensPanel(action.command) || !action.places) return button
  const kind = typeof action.input['kind'] === 'string' ? action.input['kind'] : ''
  const open = placing === key
  const triggerId = `${options.scope}-${card.id.replace(/[^a-z0-9-]/giu, '-')}-place-${action.id}`
  const picked = ({ value }: { readonly value: string }) =>
    value === resetPlace
      ? ContextColumnMessage.PickedPlace({ command: 'panel.place.reset', input: { kind } })
      : ContextColumnMessage.PickedPlace({ command: action.command, input: { ...action.input, to: value } })
  // The kit's menu, as the thread row's ⋯ and the start bar's Runs on: a popover in the top layer, so no card or column
  // clips it, placed against the chevron and flipped or shifted to stay inside the window; it takes the focus, closes on
  // Escape or a press outside, and gives the focus back to the chevron.
  const menu = open
    ? Menu(h, {
        key: `place:${triggerId}`,
        props: {
          open: true,
          id: `${triggerId}-menu`,
          triggerId,
          anchor: triggerId,
          items: [
            ...places.map(place => ({ value: place.to, label: place.label })),
            ...(kind === '' ? [] : [{ value: resetPlace, label: 'Reset to default place' }]),
          ],
          // A phone's sheet has no room under its last card: the places open above the chevron there.
          side: phone ? 'top' : 'bottom',
          align: 'end',
          sideOffset: 4,
          collisionPadding: 8,
          collisionAvoidance: { side: 'flip', align: 'shift', fallbackAxisSide: 'none' },
        },
        onEmit: {
          Picked: picked,
          Highlighted: () => undefined,
          RequestedQuery: () => undefined,
          Settled: () => undefined,
          RequestedOpen: () => undefined,
          // The chevron's own click closes it: a press on the chevron is not one outside.
          RequestedClose: ({ reason }) => (reason === 'trigger-press' ? undefined : ContextColumnMessage.PressedPlace({ action: '' })),
        },
        view: menu =>
          menu.positioner(h.div.class(headerChip.positioner)).children(
            menu
              .popup(h.div.class(classes(styles.placeMenu, popupHeight)))
              .attr('data-context-place-menu', phone ? 'above' : 'below')
              .attr('aria-label', `Open ${action.title} in`)
              .children(
                ...places.map(place =>
                  menu
                    .item({ element: h.div, value: place.to })
                    .class(classes(styles.row, styles.placeEntry))
                    .attr('data-context-place-item', place.to)
                    .children(h.span.class(classes(styles.icon, iconOf(place.icon) ?? '')).attr('aria-hidden', 'true'), place.label),
                ),
                // A view whose place this device already remembers gets the way back (VS Code's Reset Location).
                ...(kind === ''
                  ? []
                  : [
                      menu.separator(h.div.class(styles.rule)),
                      menu
                        .item({ element: h.div, value: resetPlace })
                        .class(classes(styles.row, styles.placeEntry))
                        .attr('data-context-place-reset', '')
                        .children(h.span.class(classes(styles.icon, iconMasks.refresh)).attr('aria-hidden', 'true'), 'Reset to default place'),
                    ]),
              ),
          ),
      })
    : null
  const segment = h.button
    .attr('type', 'button')
    .attr('id', triggerId)
    .class(classes(styles.placeSegment, phoneTargets))
    .attr('data-context-place', action.id)
    .attr('data-quiet', action.quiet ? '' : undefined)
    .attr('aria-haspopup', 'menu')
    .attr('aria-expanded', open ? 'true' : 'false')
    .attr('aria-label', `Open ${action.title} in…`)
    // A split verb in the title row tips that verb's icon ("Review"): its chevron is already said to open a menu.
    .attr('data-tip', iconOnly ? action.title : `Open ${action.title} in…`)
    .attr('aria-controls', open ? `${triggerId}-menu` : undefined)
    .on('click', ContextColumnMessage.PressedPlace({ action: open ? '' : key }))
    .children(h.span.class(classes(styles.icon, iconMasks.chevronDown)).attr('aria-hidden', 'true'))
  return h.span.class(styles.actionGroup).children(button, segment, menu)
}

/** A card's rows, under its tab strip when it declares tabs: each tab says how many rows it holds. */
const rowsView = (
  h: H,
  input: {
    readonly card: Cards[number]
    readonly tab: NonNullable<Cards[number]['tabs']>[number] | undefined
    readonly tabs: NonNullable<Cards[number]['tabs']>
    readonly more: number
    readonly rows: View.Children<ContextColumnMessage>[number]
  },
): View.Children<ContextColumnMessage> => {
  const more = input.more > 0 && h.span.class(styles.more).children(`${input.more} more`)
  if (input.tab === undefined) return [input.rows, more]
  return [
    cardTabs(h, {
      key: `context-card-tabs:${input.card.id}`,
      label: input.card.title,
      value: input.tab.value,
      tabs: input.tabs.map(each => ({ value: each.value, label: each.label, count: each.rows.length })),
      onSelect: tab => ContextColumnMessage.SelectedCardTab({ card: input.card.id, tab }),
      body: [input.rows, more],
    }),
  ]
}

/** A card of a few counts (`rowsAs: 'stats'`): one line of chips, each its state mark, count and label, pressed to open. */
const statsView = (h: H, rows: Cards[number]['rows']) =>
  h.ul
    .class(styles.stats)
    .attr('data-part', 'context-stats')
    .children(
      ...rows.map(row => {
        const open = row.open
        const words = [
          h.span.class(marks[markTone(row.state)]).attr('data-part', 'context-stat-mark').attr('aria-hidden', 'true'),
          h.span
            .class(styles.statValue)
            .attr('data-part', 'context-stat-value')
            .children(row.value ?? ''),
          h.span.class(styles.statLabel).attr('data-part', 'context-stat-label').children(row.label),
        ]
        const chip =
          open === null
            ? h.span
                .class(styles.stat)
                .attr('data-part', 'context-stat')
                .attr('data-context-stat', row.label)
                .children(...words)
            : Link.on(
                h.button
                  .attr('type', 'button')
                  .class(classes(styles.stat, phoneTargets))
                  .attr('data-part', 'context-stat')
                  .attr('data-context-stat', row.label),
                { as: 'button', activate: intent => ContextColumnMessage.PressedRow({ command: open.command, input: open.input, intent }) },
              ).children(...words)
        return h.li.children(chip)
      }),
    )

/** A card's footer: its actions but those drawn on the row of the fact they name (`beside`). */
const footerActions = (card: Cards[number]) =>
  card.actions.filter(action => action.beside === undefined || !card.facts.some(fact => fact.label === action.beside))

/** The card whose footer the phone sheet pins: the first with something to press. */
const pinnedOf = (cards: Cards) => cards.find(card => footerActions(card).length > 0)

/** The most led rows the sheet's first stop shows whole, under its title and the card's facts. */
const firstStopRows = 2

/** A pinned plan (`rows.lead`) longer than the first stop opens at the second: its button must not outrun what it does. */
const opensTall = (cards: Cards) => (pinnedOf(cards)?.rows.filter(row => row.lead === true).length ?? 0) > firstStopRows

/**
 * The actions a card draws in its title row where it is wide enough (`head`), else after its body; none on a pinned card.
 */
const headActionsView = (
  h: H,
  card: Cards[number],
  options: { readonly id: string; readonly placing: string; readonly phone: boolean; readonly pinned: string; readonly folded: boolean },
) => {
  const inHead = card.actions.filter(action => action.head === true)
  if (inHead.length === 0 || options.pinned === card.id) return null
  const quiet = inHead.every(action => action.quiet)
  return h.div
    .class(classes(styles.actions, styles.headActions))
    .attr('data-part', 'context-card-head-actions')
    .attr('data-folded', options.folded ? '' : undefined)
    .attr('data-quiet', quiet ? '' : undefined)
    .children(...inHead.map(action => actionView(h, card, action, { scope: options.id, placing: options.placing, phone: options.phone, inHead: true })))
}

const bodyView = (
  h: H,
  card: Cards[number],
  options: {
    readonly threadId: string
    readonly id: string
    readonly now: number
    readonly placing: string
    readonly copied: string
    readonly unfolded: ReadonlyArray<string>
    readonly working: ContextColumnModel['working']
    readonly tabs: { readonly [card: string]: string }
    readonly phone: boolean
    readonly pinned: string
  },
) => {
  const tabs = card.tabs ?? []
  const tab = tabs.find(each => each.value === options.tabs[card.id]) ?? tabs[0]
  const listed = tab === undefined ? card.rows : tab.rows
  const shown = listed.slice(0, rowsShown)
  const besideOf = (label: string) => card.actions.filter(action => action.beside === label)
  const footer = footerActions(card).filter(action => action.head !== true)
  const generic = () => [
    ...card.facts.map(fact => factView(h, fact, { copied: options.copied, actions: besideOf(fact.label), led: card.rows.some(row => row.lead === true) })),
    card.facts.length > 0 && shown.length > 0 && h.div.class(styles.rule).attr('aria-hidden', 'true'),
    ...(card.rowsAs === 'stats' && tab === undefined
      ? [statsView(h, card.rows)]
      : rowsView(h, {
          card,
          tab,
          tabs,
          more: listed.length - shown.length,
          rows:
            shown.length !== 0 &&
            h.ul
              .class(styles.rows)
              .attr('data-list', '')
              .children(
                ...shown.map(row =>
                  rowView(h, row, { now: options.now, card: card.id, key: rowKey(card.id, row), unfolded: options.unfolded, working: options.working }),
                ),
              ),
        })),
  ]
  // A card whose body a plugin contributes (`context.card:<card>`) draws that body in place of its facts and rows, and
  // those rows (the data its count comes from) while the body's chunk loads.
  const contributed = slotItems(h, {
    slot: `context.card:${card.id}`,
    params: { threadId: options.threadId, card: card.id },
    key: `context-card:${card.id}`,
    onEmit: event => {
      if (event._tag === 'OpenPanel') return ContextColumnMessage.PressedRow({ command: 'page.panel.open', input: { kind: event.kind, params: event.params } })
      if (event._tag === 'RunCommand') return ContextColumnMessage.PressedRow({ command: event.command, input: event.input })
      return undefined
    },
    pending: () => h.div.attr('data-part', 'context-card-pending').children(...generic()),
  })
  return h.div
    .class(styles.body)
    .attr('data-part', 'context-card-body')
    .children(
      ...(contributed.length > 0
        ? [
            h.div
              .key('contributed')
              .attr('data-part', 'context-card-contributed')
              .children(...contributed),
          ]
        : generic()),
      // A card whose actions the phone sheet pins in its footer does not draw them a second time.
      !(footer.length === 0 || options.pinned === card.id) &&
        h.div
          .class(styles.actions)
          .attr('data-quiet', footer.every(action => action.quiet) ? '' : undefined)
          .children(...footer.map(action => actionView(h, card, action, { scope: options.id, placing: options.placing, phone: options.phone }))),
    )
}

/**
 * The one line a phone shows above the composer: what needs you first, then the first card's line. The first need's
 * short anchor ("since Sun") follows its count, apart, so the line can cut the anchor before the count.
 */
const stripText = (cards: Cards, model: ContextColumnModel, props: Props) => {
  // A need or a summary that starts with a count ("3 wait", "1 running") names no subject: the strip, with no header,
  // adds its card's name. What is new rides with its need ("Questions · 3 wait · 2 new"), as the card's header says it.
  const named = (card: Cards[number], text: string) => (/^\d/u.test(text) ? `${card.title} · ${text}` : text)
  const inStrip = (card: Cards[number]) => card.strip === 'always' || (card.strip === 'phone' && props.phone)
  const needing = cards
    .filter(card => card.needs !== null && inStrip(card))
    .map(card => {
      const need = named(card, card.needs ?? '')
      return card.delta === null ? need : `${need} · ${card.delta}`
    })
  // A settled card's summary ("answered") names no subject: it gets its card's name, as a need does. A card nobody has
  // looked at yet has nothing to say here, and "Not looked up yet" beside another card's line reads as that card's.
  const lines = cards
    .filter(card => card.needs === null && inStrip(card) && card.summary !== null && card.unknown !== true)
    .map(card => ({
      text: card.settled === undefined ? named(card, card.summary ?? '') : `${card.title} · ${card.summary ?? ''}`,
      settled: card.settled !== undefined,
    }))
  const said = [...needing.map(text => ({ text, settled: false })), ...lines].slice(0, 2)
  // Only the leading line owns the strip's icon: a second settled card never paints a green check onto an unrelated first card.
  const settled = said[0]?.settled === true
  // Nothing left to say beyond what the header and the rows over the strip show: it says what it opens, not their names
  // again. Its tip and its accessible name keep them.
  if (said.length === 0) {
    // The column leaves unanswered cards without a body out of its rows. Name them in the existing phone strip
    // until they answer. A slow refresh keeps the earlier answer in keptViews.
    if (props.phone) {
      const late = model.cards.filter(
        card => inStrip(card) && !(props.answering && card.answeredInPlace !== undefined) && !hasSomethingToShow(card, props.threadId),
      )
      const reading = ContextArrangement.drawn({ cards: late, arrangement: props.arrangement })
        .slice(0, 2)
        .map(card => cardStillReading(card.title))
        .join(' · ')
      if (reading !== '') return { whole: reading, text: reading, anchor: null, rest: '', settled }
    }
    const titles = cards
      .filter(card => card.summary !== null)
      .map(card => card.title)
      .slice(0, 3)
      .join(' · ')
    return { whole: titles, text: 'Thread context', anchor: null, rest: '', settled }
  }
  const whole = said.map(line => line.text).join(' · ')
  const first = cards.find(card => card.needs !== null)
  const anchor = first?.deltaShort ?? null
  if (anchor === null || first === undefined) return { whole, text: whole, anchor, rest: '', settled }
  // With its anchor the count needs the room: "3 waiting · 1 new since Sun", the card's name kept for its accessible name.
  const own = first.delta === null ? (first.needs ?? '') : `${first.needs ?? ''} · ${first.delta}`
  return {
    whole,
    text: own,
    anchor,
    rest: said
      .slice(1)
      .map(line => line.text)
      .join(' · '),
    settled,
  }
}

const cardsView = (
  h: H,
  model: ContextColumnModel,
  options: {
    readonly threadId: string
    readonly id: string
    readonly folded: ReadonlyArray<string>
    readonly phone: boolean
    readonly answering: boolean
    readonly arrangement: CardArrangement
    readonly pinned?: string
    readonly single?: boolean
  },
) => {
  const cards = ordered(model, options)
  return cards.map(card =>
    cardView(h, card, {
      threadId: options.threadId,
      folded: options.folded.includes(card.id),
      now: model.now,
      id: options.id,
      placing: model.placing,
      copied: model.copied,
      unfolded: model.unfolded,
      working: model.working,
      tabs: model.tabs,
      phone: options.phone,
      pinned: options.pinned ?? '',
      single: options.single ?? false,
      drag: options.phone || options.single === true ? null : model.drag,
    }),
  )
}

/**
 * The cards' place while the read is out: the frame is the first paint, so the conversation beside it never moves when they
 * land (`Ui.skeletonStack`, the page's one loading look).
 */
const loadingView = (h: H) =>
  h.div
    .attr('data-part', 'context-loading')
    .attr('aria-busy', 'true')
    .attr('aria-label', 'Loading the thread context')
    .class(Ui.skeletonStack)
    .children(...Ui.skeletonWidths.map(width => h.div.class(classes(Ui.skeletonBar, width))))

/** A read that failed before any card answered: why, and Retry, in the frame the skeleton held. */
const failedView = (h: H, failure: string) =>
  h.div
    .attr('data-part', 'context-failed')
    .attr('role', 'status')
    .class(styles.failed)
    .children(
      h.p.class(Ui.stateText).children(`Could not read the thread context: ${failure}`),
      h.button
        .attr('type', 'button')
        .attr('data-part', 'context-retry')
        .class(buttonClasses.ghostSm)
        .on('click', ContextColumnMessage.PressedRetry())
        .children('Retry'),
    )

/** A thread no card has anything to say about keeps the frame its measure already took, and says why it is empty. */
const emptyView = (h: H) => h.p.class(Ui.stateText).attr('data-part', 'context-empty').children('Nothing to show for this thread yet.')

/** A card head's right-click menu (VS Code's Hide on a view's title): opened at the pointer, Hide its one entry. */
const cardMenuView = (h: H, model: ContextColumnModel) => {
  const open = model.cardMenu
  const card = open === null ? undefined : model.cards.find(each => each.id === open.card)
  return Menu(h, {
    key: 'context-card-menu',
    props: {
      open: card !== undefined,
      items: [{ value: 'hide', label: 'Hide' }],
      anchor: { x: open?.x ?? 0, y: open?.y ?? 0, width: 0, height: 0 },
      side: 'bottom',
      align: 'start',
    },
    onEmit: {
      Picked: ({ value }) => ContextColumnMessage.PickedCardMenu({ value }),
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
      RequestedOpen: () => undefined,
      RequestedClose: () => ContextColumnMessage.ClosedCardMenu(),
    },
    view: menu =>
      menu.positioner(h.div.class(headerChip.positioner)).children(
        menu
          .popup(h.div.class(headerChip.popup))
          .attr('data-part', 'context-card-menu')
          .attr('aria-label', card === undefined ? 'Card actions' : `${card.title} actions`)
          .children(menu.item({ element: h.div, value: 'hide' }).class(headerChip.entry).attr('data-menu-item', 'hide').children('Hide')),
      ),
  })
}

/** The HTML drag data type an arranged card's row, or a card's head, carries: its id. */
const cardDrag = 'application/x-notrecode-context-card'

const droppedOn = (target: string, drop: { readonly data: { readonly [type: string]: string }; readonly y: number; readonly height: number }) => {
  const dragged = drop.data[cardDrag]
  return dragged === undefined || dragged === target
    ? ContextColumnMessage.DragEndedCard()
    : ContextColumnMessage.DroppedCard({ card: dragged, target, edge: DragPreviews.edgeAt(drop) })
}

/**
 * Arrange (VS Code's view menu, the rail's Organize): one row per card, dragged by its grip or moved with its arrows into
 * the person's order, its switch taking it off the column or putting it back. Done writes it; Reset forgets it.
 */
const arrangeView = (h: H, model: ContextColumnModel, arranging: CardArrangement) => {
  const titled = arranging.order.flatMap(id => model.cards.filter(card => card.id === id))
  return h.div
    .class(styles.arrange)
    .attr('data-part', 'context-arrange-list')
    .children(
      h.ol.class(styles.arrangeRows).children(
        ...titled.map((card, index) => {
          const shown = !arranging.hidden.includes(card.id)
          const icon = iconOf(card.icon)
          return h.li
            .key(`arrange:${card.id}`)
            .class(classes(styles.arrangeRow, dragPreviewRow))
            .attr('data-context-arrange', card.id)
            .attr('data-hidden', shown ? undefined : '')
            .attr('data-dragging', DragPreviews.draggingAttr(model.drag, card.id))
            .attr('data-drop-edge', DragPreviews.dropEdgeAttr(model.drag, card.id))
            .draggable({ [cardDrag]: card.id }, { effectAllowed: 'move' })
            .on('dragstart', () => ContextColumnMessage.DraggedCard({ card: card.id }))
            .on('dragend', () => ContextColumnMessage.DragEndedCard())
            .dropTarget({ accepts: [cardDrag], dropEffect: 'move' })
            .on('dragover', ({ y, height }) => ContextColumnMessage.DraggedOverCard({ card: card.id, edge: DragPreviews.edgeAt({ y, height }) }))
            .on('dragleave', () => ContextColumnMessage.DragLeftCard({ card: card.id }))
            .on('drop', drop => droppedOn(card.id, drop))
            .children(
              h.span.class(classes(styles.arrangeGrip, gripGlyph)).attr('aria-hidden', 'true'),
              icon === undefined ? h.span.class(styles.icon) : h.span.class(classes(styles.icon, icon)).attr('aria-hidden', 'true'),
              h.span.class(classes(styles.arrangeTitle, truncate)).children(card.title),
              h.button
                .attr('type', 'button')
                .class(classes(styles.iconButton, phoneTargets))
                .attr('data-context-arrange-up', card.id)
                .attr('aria-label', `Move ${card.title} up`)
                .attr('disabled', index === 0 ? '' : undefined)
                .on('click', ContextColumnMessage.SteppedCard({ card: card.id, by: -1 }))
                .children(h.span.class(classes(styles.icon, styles.arrowUp, iconMasks.arrowDown)).attr('aria-hidden', 'true')),
              h.button
                .attr('type', 'button')
                .class(classes(styles.iconButton, phoneTargets))
                .attr('data-context-arrange-down', card.id)
                .attr('aria-label', `Move ${card.title} down`)
                .attr('disabled', index === titled.length - 1 ? '' : undefined)
                .on('click', ContextColumnMessage.SteppedCard({ card: card.id, by: 1 }))
                .children(h.span.class(classes(styles.icon, iconMasks.arrowDown)).attr('aria-hidden', 'true')),
              switchControl(h, {
                id: `context-arrange-shown-${card.id.replace(/[^a-z0-9-]/giu, '-')}`,
                label: `Show ${card.title}`,
                checked: shown,
                onToggle: ContextColumnMessage.ToggledShown({ card: card.id, shown: !shown }),
                showLabel: false,
                size: 'small',
              }),
            )
        }),
      ),
      h.div
        .class(styles.arrangeFoot)
        .children(
          h.button
            .attr('type', 'button')
            .class(buttonClasses.ghostSm)
            .attr('data-part', 'context-arrange-reset')
            .on('click', ContextColumnMessage.PressedArrangeReset())
            .children('Reset'),
          h.button
            .attr('type', 'button')
            .class(buttonClasses.primarySm)
            .attr('data-part', 'context-arrange-done')
            .on('click', ContextColumnMessage.PressedArrangeDone())
            .children('Close'),
        ),
    )
}

/**
 * One card's icon in the folded strip (VS Code's activity bar, Linear's collapsed rail): the card's own icon, a dot when it
 * needs you or failed (VS Code badges the view it belongs to, never a total above them), its title and summary as its
 * name. Resting on it floats the card itself beside the strip, over the conversation and never moving it; pressing pins
 * the column open on that card.
 */
const stripIconView = (
  h: H,
  model: ContextColumnModel,
  card: Cards[number],
  options: { readonly threadId: string; readonly id: string; readonly phone: boolean },
) => {
  const icon = iconOf(card.icon) ?? iconMasks.dots
  const failed = card.rows.some(row => markTone(row.state) === 'failed')
  const flag = card.needs !== null ? 'needs' : failed ? 'failed' : undefined
  // The dot is colour alone, so the name says what it means.
  const title = flag === 'needs' ? `${card.title}, needs you` : flag === 'failed' ? `${card.title}, failed` : card.title
  const name = [title, card.needs ?? card.summary ?? ''].filter(each => each !== '').join(': ')
  const peeking = model.peek.open === card.id
  return h.div
    .key(`strip:${card.id}`)
    .class(styles.stripSlot)
    .attr('data-part', 'context-strip-slot')
    .attr('data-strip-slot', card.id)
    .on('mouseleave', payload => ContextColumnMessage.LeftStrip({ card: card.id, at: hoverIntent.at(payload) }))
    .children(
      h.button
        .attr('type', 'button')
        .class(styles.stripIcon)
        .attr('data-part', 'context-strip-icon')
        .attr('data-card', card.id)
        .attr('data-flag', flag)
        .attr('aria-label', name)
        .attr('aria-expanded', peeking ? 'true' : 'false')
        .on('mouseenter', ContextColumnMessage.PointedStrip({ card: card.id }))
        .on('focus', ({ focusVisible }) => (focusVisible ? ContextColumnMessage.FocusedStrip({ card: card.id }) : undefined))
        .on('click', ContextColumnMessage.PressedStripIcon({ card: card.id }))
        .children(
          h.span.class(classes(styles.stripGlyph, icon)).attr('aria-hidden', 'true'),
          flag !== undefined && h.span.class(styles.stripFlag).attr('data-flag', flag).attr('aria-hidden', 'true'),
        ),
      peeking &&
        h.div
          .class(classes(hoverCard.popup, styles.peek))
          .attr('data-part', 'context-peek')
          .attr('data-context-peek', options.id)
          .on('mouseenter', ContextColumnMessage.PointedStrip({ card: card.id }))
          .attr('role', 'dialog')
          .attr('aria-label', card.title)
          .children(
            cardView(h, card, {
              threadId: options.threadId,
              folded: false,
              now: model.now,
              id: options.id,
              placing: model.placing,
              copied: model.copied,
              unfolded: model.unfolded,
              working: model.working,
              tabs: model.tabs,
              phone: options.phone,
              pinned: '',
              single: true,
              drag: null,
            }),
          ),
    )
}

/**
 * The column, drawn from the device's fold and never from its cards: the frame takes its 320 px (or its 40 px toggle) on the
 * first paint, its cards fill it as they answer, and an empty thread keeps it. A column that waited for `ui.contextCards`
 * pushed the conversation aside half a second after the thread opened.
 */
const columnView = (h: H, model: ContextColumnModel, props: Props) => {
  const id = `context-${props.panel}`
  const widest = model.widest ?? Math.max(props.width, ContextColumnBounds.initial)
  const cards = ordered(model, props)
  if (props.open === false)
    return h.aside
      .attr('data-part', 'context-column')
      .attr('data-folded', '')
      .attr('aria-label', 'Thread context')
      .class(styles.folded)
      .children(
        h.button
          .attr('type', 'button')
          .class(styles.iconButton)
          .attr('data-part', 'context-open')
          .attr('aria-label', 'Show the context column')
          .attr('data-tip', 'Show the context column')
          .attr('data-tip-side', 'left')
          .on('click', ContextColumnMessage.PressedToggle({ open: true }))
          .children(h.span.class(classes(styles.icon, iconMasks.sidebar)).attr('aria-hidden', 'true')),
        model.loaded && cards.length > 0 && h.span.class(styles.stripRule).attr('aria-hidden', 'true'),
        ...(model.loaded ? cards.map(card => stripIconView(h, model, card, { threadId: props.threadId, id, phone: props.phone })) : []),
      )
  return h.aside
    .attr('data-part', 'context-column')
    .attr('data-loading', model.loaded ? undefined : '')
    .attr('data-empty', model.loaded && cards.length === 0 ? '' : undefined)
    .attr('aria-label', 'Thread context')
    .class(styles.column)
    .children(
      // Its left edge (VS Code's secondary side bar): dragged, nudged or double-clicked back to the default width.
      h.div
        .class(styles.edge)
        .attr('data-part', 'context-edge')
        .children(
          ContextColumnRoom(h, { key: `context-room:${props.panel}`, props: {}, onEmit: event => ContextColumnMessage.Roomed({ widest: event.widest }) }),
          ColumnHandle(h, {
            key: `context-handle:${props.panel}`,
            props: {
              id: `${id}-handle`,
              // What is drawn: a width kept on a wider window shows clamped to the room here, and the keys move from it.
              width: Math.min(props.width, widest),
              min: ContextColumnBounds.min,
              max: widest,
              // The stage, not the column: its right edge is the column's, and its width is how far the column may grow.
              scope: '[data-part="thread-stage"]',
              track: null,
              anchor: 'end',
              label: 'Context column width',
              tip: 'Drag to widen or narrow the context column; double-click to reset',
            },
            onEmit: event => ContextColumnMessage.Resized({ width: event.width }),
          }),
        ),
      h.div.class(styles.head).children(
        h.span.class(styles.headTitle).children('Context'),
        model.loaded &&
          model.cards.length > 0 &&
          h.button
            .attr('type', 'button')
            .class(styles.iconButton)
            .attr('data-part', 'context-arrange')
            .attr('aria-pressed', model.arranging === null ? 'false' : 'true')
            .attr('aria-label', 'Arrange the context cards')
            .attr('data-tip', 'Arrange cards')
            .attr('data-tip-side', 'left')
            .on('click', model.arranging === null ? ContextColumnMessage.PressedArrange() : ContextColumnMessage.PressedArrangeDone())
            .children(h.span.class(classes(styles.icon, iconMasks.layers)).attr('aria-hidden', 'true')),
        h.button
          .attr('type', 'button')
          .class(styles.iconButton)
          .attr('data-part', 'context-fold')
          .attr('aria-label', 'Fold the context column')
          .attr('data-tip', 'Fold the context column')
          .attr('data-tip-side', 'left')
          .on('click', ContextColumnMessage.PressedToggle({ open: false }))
          .children(h.span.class(classes(styles.icon, iconMasks.sidebar)).attr('aria-hidden', 'true')),
      ),
      ...(model.loaded
        ? model.arranging !== null
          ? [arrangeView(h, model, model.arranging)]
          : cards.length === 0
            ? [emptyView(h)]
            : cardsView(h, model, {
                threadId: props.threadId,
                id,
                folded: foldedOf(model, props),
                phone: props.phone,
                answering: props.answering,
                arrangement: props.arrangement,
              })
        : [model.failure === '' ? loadingView(h) : failedView(h, model.failure)]),
      model.cardMenu !== null && cardMenuView(h, model),
    )
}

const stripView = (h: H, model: ContextColumnModel, props: Props) => {
  // While the run card asks in place it sits right above the strip: "1 waiting" there would only repeat it.
  const cards = ordered(model, props).filter(card => !(props.answering && card.answeredInPlace !== undefined))
  if (cards.length === 0) return h.div.attr('data-part', 'context-strip').attr('data-empty', '')
  const strip = stripText(cards, model, props)
  if (strip.whole === '') return h.div.attr('data-part', 'context-strip').attr('data-empty', '')
  const needs = cards.some(card => card.needs !== null && (card.strip === 'always' || (card.strip === 'phone' && props.phone)))
  const text = strip.whole
  // "since Sun 19:54, your last visit": what the strip's "new" counts from, in its name and its tip, as the card says it.
  const anchor = cards.find(card => card.needs !== null && card.deltaTip !== null)?.deltaTip ?? null
  const named = anchor === null ? text : `${text}, ${anchor}`
  // The first card with something to press: a card above it that only informs does not leave the footer empty.
  const pinned = pinnedOf(cards)
  const title = /^\d/u.test(strip.text) ? '' : (strip.text.split(' · ')[0] ?? '')
  const mark = needs ? 'waiting' : strip.settled ? 'done' : 'idle'
  return h.div
    .class(styles.stripRow)
    .attr('data-part', 'context-strip')
    .children(
      h.button
        .attr('type', 'button')
        .class(styles.strip)
        .attr('aria-haspopup', 'dialog')
        .attr('aria-expanded', model.sheet ? 'true' : 'false')
        .attr('aria-label', `Thread context: ${named}`)
        .attr('data-tip', named)
        .attr('data-context-strip', props.panel)
        .ref(StripButton)
        .on('click', ContextColumnMessage.OpenedSheet({ open: true }))
        .children(
          // A card that declares its work done (`settled`, the Questions card once every one is answered) gives the strip the
          // answered check, not the hollow pending ring.
          h.span
            .class(styles.stripLead)
            .children(h.span.class(marks[mark]).attr('data-part', 'context-strip-mark').attr('data-mark', mark).attr('aria-hidden', 'true')),
          // One line: the short anchor gives way first ("since S…"), then what follows it, the count last.
          h.span.class(styles.stripLine).children(
            h.span
              .class(classes(styles.stripText, truncate))
              .attr('data-part', 'context-strip-text')
              .children(title !== '' && h.span.class(styles.stripTitle).children(title), strip.text.slice(title.length)),
            strip.anchor !== null &&
              h.span.class(classes(styles.stripAnchor, truncate)).attr('data-part', 'context-strip-anchor').children(`\u00a0${strip.anchor}`),
            strip.rest !== '' && h.span.class(classes(styles.stripRest, truncate)).children(`\u00a0· ${strip.rest}`),
          ),
          // It opens a sheet: an arrow to elsewhere, not the up or down of a row that unfolds in place.
          h.span.class(classes(styles.icon, iconMasks.chevronDown)).style({ transform: 'rotate(-90deg)' }).attr('aria-hidden', 'true'),
        ),
      model.sheet &&
        (typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.showPopover !== 'function' ? h.div : h.div.popover('manual', true))
          .class(styles.sheetLayer)
          .attr('data-part', 'context-sheet-layer')
          .children(
            h.div
              .class(styles.scrim)
              .attr('aria-hidden', 'true')
              .on('click', ContextColumnMessage.OpenedSheet({ open: false })),
            h.div
              .class(classes(styles.sheet, model.sheetTall && styles.sheetTall))
              .attr('role', 'dialog')
              .attr('aria-modal', 'true')
              .attr('aria-label', 'Thread context')
              .attr('data-part', 'context-sheet')
              .attr('data-context-sheet', props.panel)
              .attr('data-tall', model.sheetTall ? 'true' : undefined)
              .on('keydown', ({ key }: { readonly key: string }) => (key === 'Escape' ? ContextColumnMessage.PressedKey({ key }) : undefined))
              .children(
                h.button
                  .attr('type', 'button')
                  .class(styles.grabber)
                  .attr('data-part', 'context-sheet-grabber')
                  .attr('aria-label', model.sheetTall ? 'Collapse the context sheet' : 'Expand the context sheet')
                  .on('click', ContextColumnMessage.ToggledSheet())
                  .children(h.span.class(styles.grabberBar).attr('aria-hidden', 'true')),
                h.div.class(classes(styles.sheetHead, cards.length === 1 && styles.sheetHeadFloat)).children(
                  // One card: the sheet is that card and its own header names it, so the sheet adds no second title.
                  cards.length !== 1 && h.span.class(styles.headTitle).attr('data-part', 'context-sheet-title').children('Context'),
                  h.button
                    .attr('type', 'button')
                    .class(classes(styles.iconButton, phoneTargets))
                    .attr('data-part', 'context-sheet-close')
                    .attr('aria-label', 'Close')
                    .ref(SheetCloseButton)
                    .on('click', ContextColumnMessage.OpenedSheet({ open: false }))
                    .children(h.span.class(classes(styles.icon, iconMasks.close)).attr('aria-hidden', 'true')),
                ),
                h.div
                  .class(styles.sheetColumn)
                  .attr('data-part', 'context-sheet-cards')
                  .children(
                    ...cardsView(h, model, {
                      threadId: props.threadId,
                      id: `context-sheet-${props.panel}`,
                      folded: foldedOf(model, props),
                      phone: props.phone,
                      answering: props.answering,
                      arrangement: props.arrangement,
                      pinned: pinned?.id ?? '',
                      single: cards.length === 1,
                    }),
                  ),
                // The first actions sit in the sheet's footer: never cut by the first stop, however long the cards above.
                pinned !== undefined &&
                  h.div
                    .class(styles.sheetFooter)
                    .attr('data-part', 'context-sheet-footer')
                    .children(
                      ...footerActions(pinned).map(action =>
                        actionView(h, pinned, action, { scope: `context-sheet-${props.panel}-footer`, placing: model.placing, phone: true }),
                      ),
                    ),
              ),
          ),
    )
}

const focusSheet = (open: boolean) => HtmlCommand.focus(open ? SheetCloseButton : StripButton, () => ContextColumnMessage.Focused())

/**
 * A card whose read ran past its budget (`unread`) keeps the view it last answered: a slow query once in a while never
 * turns a card that listed rows into "Could not read now" over the same rows its body still draws (owner 2026-12-17).
 */
const keptViews = (previous: Cards, cards: Cards): Cards =>
  cards.map(card => {
    if (!card.unread) return card
    const known = previous.find(each => each.id === card.id && !each.unread)
    return known === undefined ? card : { ...known, kept: true }
  })

const withCards = (model: ContextColumnModel, cards: Cards): ContextColumnModel => {
  const kept = keptViews(model.cards, cards)
  // An action at work is over once a read no longer offers it.
  const offered = new Set(kept.flatMap(card => [card, ...(card.tabs ?? [])]).flatMap(each => each.rows.flatMap(row => (row.actions ?? []).map(actionKey))))
  const working = model.working.filter(each => offered.has(each.key))

  return { ...model, cards: kept, working, loaded: true, failure: '', order: orderOf(model.order, kept) }
}

/** The cards with the late ones in their places; a late card that turned out to have nothing to say leaves. */
const withLateCards = (model: ContextColumnModel, asked: ReadonlyArray<string>, late: Cards): ContextColumnModel =>
  withCards(
    model,
    model.cards.flatMap(card => (asked.includes(card.id) ? late.filter(each => each.id === card.id) : [card])),
  )

type Update = Component.Update<ContextColumnModel, ContextColumnMessage, typeof ContextColumnEvents.Type, Props>

const readKey = (threadId: string, since: number | null) => `${threadId}:${since ?? ''}`

/** The kept views, not the raw answer: a strip or a re-mounted column must not get back a card the server had no time for. */
const share = ($: Update, model: ContextColumnModel) => {
  cardChannels.of($.props.panel).publish(model.cards)
  rememberedCards.set(rememberedKey($.props), { since: $.props.since, cards: model.cards, order: model.order })
}

/** An empty reply for one late card says nothing about the others still on their way. */
const showCards = ($: Update, model: ContextColumnModel, late: ReadonlyArray<string>) => {
  const waits = !$.model.loaded && late.length > 0 && !model.cards.some(card => hasSomethingToShow(card, $.props.threadId))
  if (!waits) share($, model)
  return $.set({ ...model, loaded: !waits, late })
}

export const ContextColumnNoDeps = ContextColumnDef.make({
  init: $ => {
    const empty = {
      cards: [],
      loaded: false,
      asks: 0,
      late: [],
      failure: '',
      order: [],
      now: 0,
      sheet: false,
      sheetTall: false,
      placing: '',
      copied: '',
      unfolded: [],
      working: [],
      rereading: false,
      tabs: {},
      answeredInPlace: false,
      peek: hoverIntent.idle,
      widest: null,
      seeded: '',
      arranging: null,
      revealing: '',
      drag: DragPreviews.idle,
      cardMenu: null,
    }
    if ($.props.part === 'strip') {
      const known = cardChannels.of($.props.panel).current()
      return $.set(known === null ? empty : withCards(empty, known))
    }
    const remembered = rememberedCards.get(rememberedKey($.props))
    if (remembered === undefined || remembered.since !== $.props.since) return $.set(empty)
    return $.set({ ...withCards({ ...empty, order: remembered.order }, remembered.cards), seeded: readKey($.props.threadId, $.props.since) })
  },
  subscriptions: $ => {
    const timed = $.model.cards.some(card => card.kept || card.rows.some(row => row.since !== null))
    return [
      // Started over once the viewer's last read arrives (`threads.seen`): what each card counts as new.
      $.props.part === 'column'
        ? Subscription.make('read', [$.props.threadId, $.props.since, $.model.asks] as const, ([threadId, since, asks]) =>
            cardsRead({ panel: $.props.panel, threadId, since, alreadyRead: asks === 0 && $.model.seeded === readKey(threadId, since) }),
          )
        : false,
      $.props.part === 'column' && !$.model.loaded && $.model.failure === '' && $.model.cards.length === 0
        ? Subscription.make('unanswered', $.model.asks, () => unanswered)
        : false,
      $.props.part === 'column'
        ? Subscription.make('answering', $.props.answering, answering => Stream.make(ContextColumnMessage.AnsweringChanged({ answering })))
        : false,
      $.model.working.length > 0 ? Subscription.make('working', workingTick) : false,
      $.props.part === 'strip'
        ? Subscription.make(
            'cards',
            cardChannels.of($.props.panel).changes.pipe(
              Stream.filter(cards => cards !== null),
              Stream.map(cards => ContextColumnMessage.Received({ cards })),
            ),
          )
        : false,
      $.props.part === 'column' && $.props.open !== false && $.model.revealing !== ''
        ? Subscription.make('reveal', $.model.revealing, card => Stream.make(ContextColumnMessage.Revealed({ card })))
        : false,
      timed ? Subscription.make('tick', ticks) : false,
      // The places menu closes itself on Escape (the kit's menu); this one is the sheet's.
      $.model.sheet || $.model.peek.open !== '' ? Subscription.make('escape', escapes) : false,
      ...hoverIntent.subscriptions({
        key: 'peek',
        state: $.model.peek,
        card: `[data-context-peek=${JSON.stringify(`context-${$.props.panel}`)}]`,
        rested: card => ContextColumnMessage.RestedOnStrip({ card }),
        closed: () => ContextColumnMessage.ClosedPeek(),
      }),
    ]
  },
  update: {
    Loaded: ($, { cards }) => {
      const asked = cards.filter(card => card.unread === true).map(card => card.id)
      return showCards($, withCards($.model, cards), asked)
    },
    LoadedLate: ($, { threadId, asked, cards }) => {
      if (threadId !== $.props.threadId) return $.evolve({ rereading: false })
      // A card still late, or one read again for an action at work; any other came with a newer answer meanwhile.
      const open = asked.filter(id => $.model.late.includes(id) || $.model.working.some(each => each.card === id))
      const late = $.model.late.filter(id => !open.includes(id))
      return showCards($, { ...withLateCards($.model, open, cards), rereading: false }, late)
    },
    LoadFailed: ($, { message }) => $.evolve({ failure: message }),
    PressedRetry: $ => $.evolve({ failure: '', asks: $.model.asks + 1 }),
    Received: ($, { cards }) => $.set(withCards($.model, cards)),
    // Codex-ask12: the card stopped answering in place because the question was answered; the folded card still held
    // "1 waiting" from its last read until the next tool call or the 30 s tick.
    AnsweringChanged: ($, { answering }) => {
      if (answering) return $.evolve({ answeredInPlace: true })
      if (!$.model.answeredInPlace) return $.evolve({})
      return $.evolve({ answeredInPlace: false, asks: $.model.asks + 1 })
    },
    Ticked: ($, { now }) => $.evolve({ now }),
    PressedToggle: ($, { open }) => $.emit(ContextColumnEvents.Ran({ command: 'context.toggle', input: { open } })),
    PressedFold: ($, { card, folded, attention }) => $.emit(ContextColumnEvents.Ran({ command: 'context.fold', input: { card, folded, attention } })),
    // A row's or an action's command: the sheet makes way for what it opens.
    PressedRow: ($, { command, input, intent }) => {
      const mapped = Link.command({ command: commandName(command), input }, intent ?? 'current')
      return $.evolve({ sheet: false, placing: '' }).emit(ContextColumnEvents.Ran(mapped))
    },
    PressedBusyAction: ($, { card, command, input }) => {
      const key = actionKey({ command, input })
      if ($.model.working.some(each => each.key === key)) return $.evolve({})
      return $.evolve({ working: [...$.model.working, { key, card, reads: workingReads }] }).emit(
        ContextColumnEvents.Ran({ command: commandName(command), input }),
      )
    },
    WaitedOnAction: $ => {
      if ($.model.rereading) return $.evolve({})
      const working = $.model.working.flatMap(each => (each.reads === 0 ? [] : [{ ...each, reads: each.reads - 1 }]))
      if (working.length === 0) return $.evolve({ working })
      const cards = [...new Set(working.map(each => each.card))]
      return $.evolve({ working, rereading: true }).run(RereadCards.make({ threadId: $.props.threadId, since: $.props.since, cards }))
    },
    PickedPlace: ($, { command, input }) => $.evolve({ sheet: false, placing: '' }).emit(ContextColumnEvents.Ran({ command: commandName(command), input })),
    PressedPlace: ($, { action }) => $.evolve({ placing: action }),
    PressedCopy: ($, { label, text }) => $.run(CopyFact.make({ label, text })),
    Copied: ($, { label, copied }) => $.evolve({ copied: copied ? label : '' }),
    SelectedCardTab: ($, { card, tab }) => $.evolve({ tabs: { ...$.model.tabs, [card]: tab } }),
    ToggledRow: ($, { row }) =>
      $.evolve({ unfolded: $.model.unfolded.includes(row) ? $.model.unfolded.filter(each => each !== row) : [...$.model.unfolded, row] }),
    OpenedSheet: ($, { open }) => $.evolve({ sheet: open, sheetTall: open && opensTall(ordered($.model, $.props)) }).run(focusSheet(open)),
    ToggledSheet: $ => $.evolve({ sheetTall: !$.model.sheetTall }),
    PressedKey: $ => {
      if ($.model.peek.open !== '') return $.evolve({ peek: hoverIntent.closed() })
      return $.model.placing !== '' ? $.evolve({ placing: '' }) : $.evolve({ sheet: false }).run(focusSheet(false))
    },
    PointedStrip: ($, { card }) => $.evolve({ peek: hoverIntent.pointed($.model.peek, card) }),
    FocusedStrip: ($, { card }) => $.evolve({ peek: hoverIntent.focused(card) }),
    LeftStrip: ($, { card, at }) => $.evolve({ peek: hoverIntent.left($.model.peek, card, at) }),
    RestedOnStrip: ($, { card }) => $.evolve({ peek: hoverIntent.rested($.model.peek, card) }),
    ClosedPeek: $ => $.evolve({ peek: hoverIntent.closed() }),
    // Pinned open on the card pressed: unfolded, then the column shown.
    PressedStripIcon: ($, { card }) => {
      const pressed = $.model.cards.find(each => each.id === card)
      const attention = pressed === undefined ? null : ContextCardFolds.attentionOf(pressed)
      return $.evolve({ peek: hoverIntent.closed(), revealing: card })
        .emit(ContextColumnEvents.Ran({ command: 'context.fold', input: { card, folded: false, attention } }))
        .emit(ContextColumnEvents.Ran({ command: 'context.toggle', input: { open: true } }))
    },
    Resized: ($, { width }) => $.emit(ContextColumnEvents.Ran({ command: 'context.width', input: { width } })),
    Roomed: ($, { widest }) => $.evolve({ widest }),
    PressedArrange: $ =>
      $.evolve({
        arranging: { order: ContextArrangement.arrangedIds({ seen: $.model.order, order: $.props.arrangement.order }), hidden: $.props.arrangement.hidden },
      }),
    ToggledShown: ($, { card, shown }) =>
      $.model.arranging === null ? $ : $.evolve({ arranging: ContextArrangement.shown({ arrangement: $.model.arranging, card, hidden: !shown }) }),
    SteppedCard: ($, { card, by }) =>
      $.model.arranging === null
        ? $
        : $.evolve({ arranging: { ...$.model.arranging, order: ContextArrangement.stepped({ order: $.model.arranging.order, card, by }) } }),
    DraggedCard: ($, { card }) => $.evolve({ drag: DragPreviews.started(card) }),
    DraggedOverCard: ($, { card, edge }) => $.evolve({ drag: DragPreviews.pointed($.model.drag, { id: card, edge }) }),
    DragLeftCard: ($, { card }) => $.evolve({ drag: DragPreviews.left($.model.drag, card) }),
    DragEndedCard: $ => $.evolve({ drag: DragPreviews.idle }),
    DroppedCard: ($, { card, target, edge }) => {
      const arranging = $.model.arranging
      if (arranging !== null)
        return $.evolve({
          drag: DragPreviews.idle,
          arranging: { ...arranging, order: DragPreviews.placed({ order: arranging.order, dragged: card, target, edge }) },
        })
      const order = ContextArrangement.arrangedIds({ seen: $.model.order, order: $.props.arrangement.order })
      return $.evolve({ drag: DragPreviews.idle }).emit(
        ContextColumnEvents.Ran({
          command: 'context.arrange',
          input: { order: [...DragPreviews.placed({ order, dragged: card, target, edge })], hidden: [...$.props.arrangement.hidden] },
        }),
      )
    },
    OpenedCardMenu: ($, { card, x, y }) => $.evolve({ cardMenu: { card, x, y } }),
    ClosedCardMenu: $ => $.evolve({ cardMenu: null }),
    PickedCardMenu: ($, { value }) => {
      const open = $.model.cardMenu
      if (open === null || value !== 'hide') return $.evolve({ cardMenu: null })
      const arrangement = $.props.arrangement
      return $.evolve({ cardMenu: null }).emit(
        ContextColumnEvents.Ran({
          command: 'context.arrange',
          input: { order: [...arrangement.order], hidden: [...ContextArrangement.shown({ arrangement, card: open.card, hidden: true }).hidden] },
        }),
      )
    },
    PressedArrangeDone: $ => {
      const arranging = $.model.arranging
      if (arranging === null) return $
      return $.evolve({ arranging: null }).emit(
        ContextColumnEvents.Ran({ command: 'context.arrange', input: { order: [...arranging.order], hidden: [...arranging.hidden] } }),
      )
    },
    PressedArrangeReset: $ => $.evolve({ arranging: null }).emit(ContextColumnEvents.Ran({ command: 'context.arrange', input: { order: [], hidden: [] } })),
    Focused: $ => $,
    Revealed: ($, { card }) =>
      $.evolve({ revealing: '' }).run(
        HtmlCommand.scrollIntoView(ContextCardSection(`context-${$.props.panel}`, card), () => ContextColumnMessage.Focused(), { block: 'nearest' }),
      ),
  },
  view: (h, model) => (h.props.part === 'strip' ? stripView(h, model, h.props) : columnView(h, model, h.props)),
})

/** The context column on Effect UI: its reads go through the page's connection, provided by the panel at mount. */
export const ContextColumn = ContextColumnNoDeps.pipe(Component.provide(RereadCards.layer))
