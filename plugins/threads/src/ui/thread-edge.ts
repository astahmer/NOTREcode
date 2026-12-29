import { Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { ThreadBands, ThreadBandView } from '@notrecode/runtime-contracts/thread-bands'
import { classes, srOnly, truncate } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Effect, Queue, Schema, Stream } from 'effect'
import { lineCards, lineViews } from './line-views.ts'

/**
 * The buttons on the composer's top edge while the reader is back in the messages (plans/work/web-thread-ux.md RM-6): the
 * way back to the newest message, which counts the messages below, and what failed or needs the person, by its name,
 * which opens Status. Between them, the way to the person's own last message (Telegram's and Slack's one press to a place
 * far off), or what a jump under way waits for. At the row's start stand Your messages (where `web.threadMarksPlace` asks
 * for it there) and Back after a jump. They float over the messages, which run on behind them and between them; the row
 * (`jumps` in `thread-panel-part.ts`) keeps its height in every place, and the scroller reaches down behind it (`underJumps`),
 * so no place asks a row's height of the messages. Either way they never cover a draft or the newest message, and move
 * nothing as they come and go. Focus panel drops the thread's line, so there the second one also shows at the newest message.
 *
 * Each is an icon and a word on a quiet, solid fill. On a phone and in a narrow pane the word stands under its icon, as in a phone's
 * tab bar, and every button has a place of its own (`places`) that stays empty while it is away, so none moves under a finger.
 * There, in a small pane, and wherever four or more stand in the row, a button shows its short word; its spoken name begins
 * with that word. Where more than one thing needs the person, their number stands after "Needs you", or beside the icon where
 * the word stands under it: the number the thread's line says in full.
 *
 * The two newest buttons show while the reader is back in the messages, and a keyboard that has just Tabbed onto one of them
 * keeps it: the reader reaching the newest message while the focus is there (`held`) changes nothing under the focus, and the
 * next Tab is the composer's. A press's focus is not the keyboard's, so a button pressed and done with still goes at once.
 */

const ThreadEdgeProps = Schema.Struct({
  threadId: Schema.String,
  /** The reader is back in the messages. */
  away: Schema.Boolean,
  /** Messages that arrived since the reader left the newest one. */
  fresh: Schema.Number,
  /** The id of the element the messages scroll in: the count of those below is read from its rows. */
  scroller: Schema.String,
  /** The messages stop before the newest one, whose page is not loaded: the count is the least there is, with a `+`. */
  partial: Schema.Boolean,
  /** The person sent a message in this thread: one press goes to the last one. */
  own: Schema.Boolean,
  /** What a jump under way waits for. Empty when none is. */
  going: Schema.String,
  /** What the run does, for a phone or a small pane with nothing new to count: "Working". Empty at rest. */
  working: Schema.String,
  /** Status is open. */
  open: Schema.Boolean,
  /** The two buttons' ids, the band buttons' id prefix, and the id of what the second one opens. */
  bottomId: Schema.String,
  urgentId: Schema.String,
  bandId: Schema.String,
  controls: Schema.String,
  /** Band ids (`<plugin>.<band>`) that stand as buttons in this row while live (`threads.edgeBands`). */
  edgeBands: Schema.Array(Schema.String),
  /** The Your messages button, by its id, whether its list is open and how many messages it holds. */
  messages: Schema.NullOr(Schema.Struct({ id: Schema.String, open: Schema.Boolean, count: Schema.Number })),
  /** Back after a jump: when the turn it returns to began, and the moment its day is read against. */
  back: Schema.NullOr(Schema.Struct({ at: Schema.Number, now: Schema.Number })),
})

export const ThreadEdgeMessage = UiSchema.TaggedEnum({
  Counted: { below: Schema.Number },
  Said: { views: Schema.Array(ThreadBandView) },
  /** What the context cards that need the person said last: named only when no band failed or needs. */
  SaidCards: { cards: Schema.Array(ThreadBandView) },
  /** The keyboard's focus came to one of the row's buttons. */
  Held: {},
  /** It left the row, or went out with a button that went away: the row draws what the reader's place asks for again. */
  Released: {},
  PressedBottom: {},
  PressedOwn: {},
  PressedUrgent: {},
  /** The band's own button: Status opens with that band's strip unfolded. */
  PressedBand: { opener: Schema.String, strip: Schema.String },
  Left: {},
  PressedMessages: {},
  PressedBack: {},
})

export const ThreadEdgeEvents = UiSchema.TaggedEnum({
  /** Back to the newest message. */
  Returned: {},
  /** To the person's own last message. */
  WentToOwn: {},
  /** What failed or needs the person was pressed: Status opens, or closes again. */
  PressedStatus: {},
  /** A band's button was pressed: Status opens with its strip unfolded. */
  PressedBand: { opener: Schema.String, strip: Schema.String },
  /** Escape on the second button: Status closes. */
  LeftStatus: {},
  /** Messages was pressed: its list opens, or closes again. */
  PressedMessages: {},
  /** Back to where the reader was before the jump. */
  PressedBack: {},
})

/** Which message Back goes to, by the day and the time the list gives it: a time the reader may never have seen, so only a hint says it. */
const backTip = (place: { readonly at: number; readonly now: number }): string | undefined => {
  if (place.at === 0) return undefined
  const time = TextKit.time(place)
  const day = TextKit.day(place)
  if (day === 'Today') return `The message of ${time}`
  return `The message of ${day === 'Yesterday' ? 'yesterday' : day}, ${time}`
}

const stackedEdge = { display: 'grid', gridTemplateColumns: 'subgrid', columnGap: 0.5, height: '44px', justifyContent: 'normal' } as const

/** The word under its icon, a finger's 44 px high. */
const stackedButton = { flexDirection: 'column', justifyContent: 'center', gap: 0.5, height: '44px', paddingInline: 0.25 } as const

/** Beside the icon of a stacked button, which keeps its place and its word's room. */
const besideIcon = { position: 'absolute', top: '4px', insetInlineStart: 'calc(50% + 10px)', lineHeight: 'snug' } as const

/**
 * What stands over the messages: a solid fill, so no word shows through, and a thin edge of the page's own colour, unseen on
 * the page, which keeps it apart from a word beside it and from a person's message, whose fill is the same. The edge is not
 * drawn below: the message box's focus ring runs there.
 */
const surface = {
  borderRadius: 'md',
  backgroundColor: 'bg-muted',
  $raw: { boxShadow: '0 -2px 0 0 var(--notre-color-bg), -2px 0 0 0 var(--notre-color-bg), 2px 0 0 0 var(--notre-color-bg)' },
} as const

const styles = {
  host: css.class({ display: 'contents' }),
  edge: css.class({
    position: 'relative',
    zIndex: 2,
    display: 'flex',
    gap: 0.5,
    boxSizing: 'border-box',
    // Up to Sent at the row's end, its buttons at its end; only the words of what needs the person are cut when they are long.
    flex: 1,
    justifyContent: 'flex-end',
    minWidth: 0,
    height: '28px',
    fontSize: 'xs',
    // Over the row's other places on a phone: only its buttons take a press.
    pointerEvents: 'none',
    gridColumn: '1 / -1',
    gridRow: '1',
    paneNarrow: stackedEdge,
    phoneLayout: stackedEdge,
    // The open Status is a sheet over the message box on a phone: the buttons stand whole on its top edge (`FollowLine`).
    '[data-phone] :has(> [data-part="thread-status"][data-open]):not(:has(> [data-part="thread-status"] [data-dock-approval])) &': {
      // The row under the sheet is hidden (`jumps`); these stay.
      visibility: 'visible',
      position: 'absolute',
      insetInline: 0,
      gridTemplateColumns: 'repeat(var(--jump-places, 4), minmax(0, 1fr))',
      height: '52px',
      paddingBlock: 0.5,
      paddingInline: 2,
      // Never higher than the sheet may be: its measured height is a frame late when the window gets lower (a phone's keyboard).
      bottom: 'min(var(--status-sheet, 70dvh), 70dvh)',
      zIndex: 39,
    },
    '&:not(:has(button))': { display: 'none' },
    // At the newest message the thread's line says it already, except in Focus panel, which has no line, and a
    // static band button, which stands there whatever the scroll.
    '&:not([data-away]):not([data-chip]):not([data-wb-focus] *)': { display: 'none' },
  }),
  button: css.class({
    ...surface,
    position: 'relative',
    zIndex: 2,
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 0.75,
    boxSizing: 'border-box',
    minWidth: 0,
    height: '28px',
    paddingBlock: 0,
    paddingInline: 1.25,
    borderWidth: 0,
    color: 'fg',
    fontSize: 'xs',
    whiteSpace: 'nowrap',
    fontVariantNumeric: 'tabular-nums',
    cursor: 'pointer',
    pointerEvents: 'auto',
    _hover: { backgroundColor: 'border' },
    '&[aria-expanded="true"]': { backgroundColor: 'border' },
    '&[data-new]': { fontWeight: 'medium' },
    '&[data-state]': { flex: '0 1 auto' },
    '&[data-state="needs"]': { fontWeight: 'medium', backgroundColor: 'warning-subtle' },
    '&[data-state="failed"]': { fontWeight: 'medium', backgroundColor: 'danger-subtle' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    paneCompact: { paddingInline: 1 },
    paneNarrow: stackedButton,
    phoneLayout: stackedButton,
    '[data-crowded] &': { paneCompact: { gap: 0.5, paddingInline: 0.5 }, paneNarrow: { paddingInline: 0 }, phoneLayout: { paddingInline: 0 } },
    // A finger's 44 px on a wide touch screen reaches up over the messages' end, not down over the message box.
    touch: { '&::after': { content: '""', position: 'absolute', insetInline: 0, bottom: 0, height: '44px' } },
    // What a jump waits for takes the first two places.
    '&[data-gives-way]': { paneNarrow: { display: 'none' }, phoneLayout: { display: 'none' } },
  }),
  /** A band's own button: in the urgent button's place on a phone and in a narrow pane, the urgent one wins there and the
   * rest of the bands wait. */
  band: css.class({
    // At the row's start on a wide window, with the rest of the row's buttons at its end (`edge` flexes around them).
    marginInlineEnd: 'auto',
    paneNarrow: { marginInlineEnd: 0 },
    phoneLayout: { marginInlineEnd: 0 },
    '[data-urgent] &': { paneNarrow: { display: 'none' }, phoneLayout: { display: 'none' } },
    '&:not([data-first])': { paneNarrow: { display: 'none' }, phoneLayout: { display: 'none' } },
  }),
  icon: css.class({
    width: '14px',
    height: '14px',
    color: 'fg-muted',
    '[data-crowded] [data-part="thread-own"] > &': { paneCompact: { display: 'none' }, paneNarrow: { display: 'block' }, phoneLayout: { display: 'block' } },
    '[data-new] &': { color: 'fg' },
    '[data-state="needs"] > &': { color: 'warning-ink' },
    '[data-state="failed"] > &': { color: 'danger-ink' },
    paneNarrow: { width: '16px', height: '16px' },
    phoneLayout: { width: '16px', height: '16px' },
  }),
  word: css.class({ maxWidth: '100%' }),
  count: css.class({ color: 'fg-muted' }),
  /** The arrow, with the count beside it where the word stands under it. */
  down: css.class({
    '[data-crowded] &': { display: 'none', paneNarrow: { display: 'flex' }, phoneLayout: { display: 'flex' } },
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
  }),
  mobileCount: css.class({ display: 'none', paneNarrow: { display: 'inline' }, phoneLayout: { display: 'inline' } }),
  desktopCount: css.class({ paneNarrow: { display: 'none' }, phoneLayout: { display: 'none' } }),
  /** Holds "Newest" and a count of three digits alike, so the button before it stays where it is as the count changes. */
  newest: css.class({
    '[data-crowded] &': { minWidth: '88px', paddingInline: 0.5, paneNarrow: { minWidth: 0 }, phoneLayout: { minWidth: 0 } },
    minWidth: '120px',
    paneNarrow: { minWidth: 0 },
    phoneLayout: { minWidth: 0 },
  }),
  /** The whole words, and the short ones a phone, a small pane and a row of four or five have room for. */
  long: css.class({ paneCompact: { display: 'none' }, phoneLayout: { display: 'none' }, '[data-crowded] &': { display: 'none' } }),
  short: css.class({
    display: 'none',
    paneCompact: { display: 'inline' },
    phoneLayout: { display: 'inline' },
    '[data-crowded] &': { display: 'inline' },
  }),
  /** How many need the person, wherever the short word is shown: the whole words say it themselves. */
  needing: css.class({
    display: 'none',
    flex: 'none',
    paneCompact: { display: 'inline' },
    phoneLayout: { display: 'inline', ...besideIcon },
    paneNarrow: { display: 'inline', ...besideIcon },
    '[data-crowded] &': { display: 'inline' },
  }),
  going: css.class({
    ...surface,
    alignSelf: 'center',
    minWidth: 0,
    paddingBlock: 0.5,
    paddingInline: 1.25,
    overflow: 'hidden',
    color: 'fg-muted',
    whiteSpace: 'nowrap',
    textOverflow: 'ellipsis',
    paneNarrow: { paddingInline: 1, fontSize: 'sm', whiteSpace: 'normal' },
    phoneLayout: { paddingInline: 1, fontSize: 'sm', whiteSpace: 'normal' },
  }),
}

/**
 * Each button's place on a phone and in a narrow pane, counted from the thumb's side. Sent ends the row: it is the one
 * button that stands there alone, at the newest message, and it stays in place as the others come and go before it.
 */
const places = {
  urgent: css.class({ gridColumn: '1', gridRow: '1' }),
  back: css.class({ gridColumn: '2', gridRow: '1' }),
  // The margin is for a wide row at the newest message, where nothing stands before it.
  messages: css.class({
    gridColumn: '-2 / -1',
    gridRow: '1',
    marginInlineStart: 'auto',
    paneNarrow: { marginInlineStart: 0 },
    phoneLayout: { marginInlineStart: 0 },
  }),
  going: css.class({ gridColumn: '1 / 3', gridRow: '1' }),
  own: css.class({ gridColumn: '-3 / -2', gridRow: '1', '[data-sent] &': { gridColumn: '-4 / -3' } }),
  newest: css.class({ gridColumn: '-2 / -1', gridRow: '1', '[data-sent] &': { gridColumn: '-3 / -2' } }),
}

/**
 * How many messages are below the last one in view: each drawn message once, at its first row. Tool rows, folded steps and
 * an answer still being written carry no message id, so they are not counted. The browser reports only rows that cross the
 * bottom edge (the margin above keeps every row further up inside), so a scroll that crosses none runs nothing here.
 */
const countBelow = (id: string) =>
  Stream.callback<number>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const root = globalThis.document?.getElementById(id)
        if (!root) return
        const rows = new Set<Element>()
        const below = new Set<Element>()
        const publish = () => Queue.offerUnsafe(queue, below.size)
        const observer = new IntersectionObserver(
          entries => {
            for (const entry of entries) {
              if (!rows.has(entry.target)) continue
              // Its height is not asked: a card whose words come later is empty at first, and growing below the edge reports nothing.
              if (!entry.isIntersecting) below.add(entry.target)
              else below.delete(entry.target)
            }
            publish()
          },
          { root, rootMargin: '10000000px 0px -1px' },
        )
        const sync = () => {
          const first = new Map<string, Element>()
          for (const row of root.querySelectorAll('[data-message-id]')) {
            const key = row.getAttribute('data-message-id')
            if (key && !first.has(key)) first.set(key, row)
          }
          const current = new Set(first.values())
          for (const row of rows)
            if (!current.has(row)) {
              observer.unobserve(row)
              rows.delete(row)
              below.delete(row)
            }
          for (const row of current)
            if (!rows.has(row)) {
              rows.add(row)
              observer.observe(row)
            }
          publish()
        }
        const changes = new MutationObserver(records => {
          if (
            records.some(
              record =>
                record.type === 'attributes' ||
                [...record.addedNodes, ...record.removedNodes].some(
                  node => node instanceof Element && (node.matches('[data-message-id]') || node.querySelector('[data-message-id]') !== null),
                ),
            )
          )
            sync()
        })
        changes.observe(root, { subtree: true, childList: true, attributeFilter: ['data-message-id'] })
        sync()
        return () => {
          changes.disconnect()
          observer.disconnect()
        }
      }),
      stop => Effect.sync(() => stop?.()),
    ).pipe(Effect.andThen(Effect.never)),
  ).pipe(
    Stream.changes,
    Stream.map(below => ThreadEdgeMessage.Counted({ below })),
  )

export const ThreadEdge = Html.component({
  name: 'ThreadEdge',
  props: ThreadEdgeProps,
  model: Schema.Struct({
    below: Schema.Number,
    views: Schema.Array(ThreadBandView),
    cards: Schema.Array(ThreadBandView),
    /**
     * The keyboard's focus is on one of the row's buttons. The reader reaching the newest message takes those buttons
     * away, so a keyboard that had just Tabbed onto one was left with nothing: this keeps them drawn until it moves on.
     */
    held: Schema.Boolean,
  }),
  message: ThreadEdgeMessage,
  events: ThreadEdgeEvents,
}).make({
  init: $ => $.set({ views: lineViews.of($.props.threadId).current(), cards: lineCards.of($.props.threadId).current(), held: false, below: 0 }),
  // What the thread's line read last: it stays mounted at the end of the messages, so nothing is read twice.
  subscriptions: $ => [
    ...($.props.away ? [Subscription.make('below', $.props.scroller, countBelow)] : []),
    Subscription.make('said', $.props.threadId, id =>
      Stream.merge(
        lineViews.of(id).changes.pipe(Stream.map(views => ThreadEdgeMessage.Said({ views }))),
        lineCards.of(id).changes.pipe(Stream.map(cards => ThreadEdgeMessage.SaidCards({ cards }))),
      ),
    ),
  ],
  update: {
    Counted: ($, { below }) => $.evolve({ below }),
    Said: ($, { views }) => $.evolve({ views }),
    SaidCards: ($, { cards }) => $.evolve({ cards }),
    Held: $ => $.evolve({ held: true }),
    Released: $ => $.evolve({ held: false }),
    PressedBottom: $ => $.emit(ThreadEdgeEvents.Returned()),
    PressedOwn: $ => $.emit(ThreadEdgeEvents.WentToOwn()),
    PressedUrgent: $ => $.emit(ThreadEdgeEvents.PressedStatus()),
    PressedBand: ($, { opener, strip }) => $.emit(ThreadEdgeEvents.PressedBand({ opener, strip })),
    Left: $ => $.emit(ThreadEdgeEvents.LeftStatus()),
    PressedMessages: $ => $.emit(ThreadEdgeEvents.PressedMessages()),
    PressedBack: $ => $.emit(ThreadEdgeEvents.PressedBack()),
  },
  view: (h, model) => {
    const { away: reading, own, going, fresh, working, open, bottomId, urgentId, bandId, edgeBands, controls, messages, back } = h.props
    // A jump asked for at the newest message is under way like one from further back, and Back to the newest ends it.
    const away = reading || going !== ''
    // A button never goes out from under the keyboard: while the keyboard's focus is on one, the row draws what it drew,
    // though the reader's place has moved on to the newest message.
    const stay = away || model.held
    // What failed or needs the person comes first, a card's need as much as a band's: a live band never hides it.
    const urgent = ThreadBands.pick([...model.views, ...model.cards], model.views.length + model.cards.length).facts.find(
      fact => fact.state === 'failed' || fact.state === 'needs',
    )
    const needing = urgent?.count ?? 0
    const partial = reading && h.props.partial
    // A page not loaded holds one message at the least.
    const below = reading ? Math.max(model.below, partial ? 1 : 0) : 0
    const count = below > 0 ? `${String(below)}${partial ? '+' : ''}` : ''
    // A phone with nothing below to count says what the run does; a wider screen has it in sight elsewhere.
    const short = count === '' && fresh === 0 && working !== '' ? working : 'Newest'
    const description = `${[
      short,
      count !== '' && `${partial ? 'at least ' : ''}${String(below)} ${below === 1 ? 'message' : 'messages'} below`,
      fresh > 0 && `${String(fresh)} new since you scrolled up`,
    ]
      .filter(part => part !== false)
      .join(', ')}: back to the newest message`
    // A listed band stands as a static button while it is live and its own data says it stands (running, never waiting).
    const chips = [...new Set(edgeBands)].flatMap(id => {
      const view = model.views.find(each => each.id === id)
      return view !== undefined && view.state === 'live' && view.edge !== undefined ? [{ view, edge: view.edge }] : []
    })
    const givesWay = going === '' ? undefined : ''
    const icon = (mask: string) => h.span.class(classes(mask, styles.icon)).attr('aria-hidden', 'true')
    const bandMask = (name: string) => {
      // SAFETY: `icon` is a band's declared mask name; an unknown name falls back to `users`.
      return iconMasks[name as keyof typeof iconMasks] ?? iconMasks.users
    }
    const word = (long: string, short: string, count = '') =>
      h.span.class(classes(truncate, styles.word)).children(
        h.span
          .class(styles.long)
          .attr('data-word', 'long')
          .children(long, count !== '' && h.span.class(styles.count).children(` · ${count}`)),
        h.span.class(styles.short).attr('data-word', 'short').children(short),
      )
    const edge = h.div
      .class(styles.edge)
      .attr('data-part', 'thread-edge')
      .attr('data-away', stay ? '' : undefined)
      .attr('data-chip', chips.length > 0 ? '' : undefined)
      .attr('data-urgent', urgent !== undefined ? '' : undefined)
      // The keyboard's focus leaving the row is what lets it draw the newest message's own buttons again; a move between
      // the row's own buttons (`within`) keeps them where they are.
      .on('focusout', ({ within }) => (within ? undefined : ThreadEdgeMessage.Released()))
      .children(
        ...chips.map(({ view, edge }, index) => {
          const id = `${bandId}-${view.id}`
          const split = edge.text.indexOf(' ')
          const number = split < 0 ? '' : edge.text.slice(0, split)
          const unit = split < 0 ? edge.text : edge.text.slice(split + 1)
          return h.button
            .key(`band:${view.id}`)
            .attr('type', 'button')
            .attr('id', id)
            .attr('data-part', 'thread-band')
            .attr('data-band', view.id)
            .attr('data-first', index === 0 ? '' : undefined)
            .class(classes(styles.button, styles.band, places.urgent))
            .attr('data-tip', 'Show it in Status')
            .attr('aria-label', `${edge.text} running, open Status`)
            .attr('aria-expanded', open ? 'true' : 'false')
            .attr('aria-controls', controls)
            .on('click', ThreadEdgeMessage.PressedBand({ opener: id, strip: edge.strip ?? '' }))
            .on('keydown', ({ key }) => (key === 'Escape' && open ? ThreadEdgeMessage.Left() : undefined))
            .children(
              icon(bandMask(edge.icon)),
              number !== '' && h.span.class(styles.needing).attr('data-part', 'band-count').children(number),
              h.span
                .class(classes(truncate, styles.word))
                .children(
                  h.span.class(styles.long).attr('data-word', 'long').children(edge.text),
                  h.span.class(styles.short).attr('data-word', 'short').children(unit),
                ),
            )
        }),
        urgent !== undefined &&
          h.button
            .key('urgent')
            .attr('type', 'button')
            .attr('id', urgentId)
            .class(classes(styles.button, places.urgent))
            .attr('data-band', urgent.id)
            .attr('data-state', urgent.state)
            .attr('data-gives-way', givesWay)
            .attr('data-tip', 'Show it in Status')
            .attr('aria-label', `${urgent.state === 'failed' ? 'Failed' : 'Needs you'}: ${urgent.text}`)
            .attr('aria-expanded', open ? 'true' : 'false')
            .attr('aria-controls', controls)
            .on('click', ThreadEdgeMessage.PressedUrgent())
            .on('keydown', ({ key }) => (key === 'Escape' && open ? ThreadEdgeMessage.Left() : undefined))
            .children(
              icon(iconMasks.alert),
              word(urgent.text, urgent.state === 'failed' ? 'Failed' : 'Needs you'),
              needing > 1 && h.span.class(styles.needing).attr('data-part', 'needs-count').children(String(needing)),
            ),
        going !== '' && h.span.key('going').class(classes(styles.going, places.going)).attr('data-part', 'thread-going').children(going),
        stay &&
          own &&
          going === '' &&
          h.button
            .key('own')
            .attr('type', 'button')
            .attr('data-part', 'thread-own')
            .class(classes(styles.button, places.own))
            .attr('data-tip', 'Go to your last message')
            .attr('aria-label', 'Last sent: go to your last message')
            .on('click', ThreadEdgeMessage.PressedOwn())
            .on('focus', ({ focusVisible }) => (focusVisible ? ThreadEdgeMessage.Held() : undefined))
            .children(icon(iconMasks.arrowUp), word('Your last message', 'Last sent')),
        stay &&
          h.button
            .key('bottom')
            .attr('type', 'button')
            .attr('id', bottomId)
            .class(classes(styles.button, styles.newest, places.newest))
            .attr('data-new', fresh > 0 ? '' : undefined)
            .attr('aria-label', description)
            .attr('data-tip', description)
            .on('click', ThreadEdgeMessage.PressedBottom())
            .on('focus', ({ focusVisible }) => (focusVisible ? ThreadEdgeMessage.Held() : undefined))
            .children(
              h.span.class(styles.down).children(icon(iconMasks.arrowDown), count !== '' && h.span.class(styles.mobileCount).children(count)),
              word('Newest', short),
              count !== '' && h.span.class(styles.desktopCount).children(`(${count})`),
            ),
      )
    // Said once each, whatever is drawn: that something is new, never each count; what needs the person, never a clock.
    const announced = (key: string, text: string) => h.span.key(key).class(srOnly).attr('role', 'status').attr('data-announced', key).children(text)
    // Counted as if no jump were under way, so the words stay the same while one is. The way to the newest is always the last.
    const crowded = away && [messages !== null, back !== null, urgent !== undefined, own, chips.length > 0].filter(Boolean).length >= 3
    return h.div
      .class(styles.host)
      .attr('data-crowded', crowded ? '' : undefined)
      .attr('data-sent', messages === null ? undefined : '')
      .children(
        back !== null &&
          h.button
            .key('back')
            .attr('type', 'button')
            .attr('data-part', 'jump-back')
            .class(classes(styles.button, places.back))
            .attr('data-gives-way', givesWay)
            .attr('data-tip', backTip(back))
            .attr('aria-label', 'Go back to where you were')
            .on('click', ThreadEdgeMessage.PressedBack())
            .children(icon(iconMasks.undo), word('Back to where you were', 'Go back')),
        edge,
        // Last, for the eye and for the keyboard.
        messages !== null &&
          h.button
            .key('messages')
            .attr('type', 'button')
            .attr('id', messages.id)
            .attr('data-part', 'messages-open')
            .class(classes(styles.button, places.messages))
            .attr('aria-label', `Sent: your messages, ${String(messages.count)}`)
            .attr('aria-haspopup', 'dialog')
            .attr('aria-expanded', String(messages.open))
            .attr('data-tip', 'What you wrote in this thread (G then M)')
            .on('click', ThreadEdgeMessage.PressedMessages())
            .children(icon(iconMasks.list), word('Your messages', 'Sent', String(messages.count))),
        announced('new', away && fresh > 0 ? 'New messages below' : ''),
        announced('going', going),
        announced('urgent', urgent?.text ?? ''),
      )
  },
})
