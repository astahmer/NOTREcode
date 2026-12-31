import { Component, Mount, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { MenuTrigger } from '@effect/ui-kit'
import { Menu } from '@notrecode/web-plugin/menu'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { TurnScope, turnScopeLabels } from './turn-scope.ts'
import { Duration, Effect, Queue, Schema, Stream } from 'effect'
import { classes } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { registryVersions, slotItems } from '@notrecode/web-plugin/slot-items'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { watchInView } from '@notrecode/web-plugin/in-view'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { TurnSummary } from '../contracts.ts'
import { railCountsOf, railOf } from './rail-marks.ts'

/**
 * DSH's minimap as an Effect UI component (owner round 3, r3-img14), covering the whole thread (owner, 2026-12-22): the
 * marks are read from `threads.turns`, one light row per turn of the entire thread, instead of from the messages this page
 * happens to hold. A thread of a few turns draws a mark each; a longer one groups its turns by the finest time slot that
 * fits `railMarks` marks (`rail-buckets.ts`), so the column stays aimable at hundreds of turns. A mark's card (hover,
 * focus or a finger) names what the turn did, its time — and the day where the day changes — the person's words and the
 * start of the answer, with what plugins put beside the kind (`timeline.rail.meta`, `{ threadId, at }`); a press reports
 * the turn's message, and the thread panel reads the messages around it when it has not loaded it. Above the track the
 * split filter toggles the scopes, and ↑ ↓ step across the marks.
 */

const TurnRailProps = Schema.Struct({
  threadId: Schema.String,
  panel: Schema.String,
  turnScope: TurnScope,
  /** The thread's turns, oldest first: the marks are made here, so the page's first load carries none of that. */
  turns: Schema.Array(TurnSummary),
  /** The run that answers the newest one failed, which the turns read cannot know. */
  failedLatest: Schema.Boolean,
  /** What the panel adds to its rows' ids: this part draws again on its own, outside the panel's `withIdScope`. */
  rowSuffix: Schema.String,
})

/** What a rail drew its marks from (`rail-marks.ts`). */
const RailSpan = Schema.Struct({ from: Schema.Number, to: Schema.Number, slot: Schema.Number })

const TurnRailModel = Schema.Struct({
  current: Schema.String,
  menu: Schema.Boolean,
  registry: Schema.Number,
  now: Schema.Number,
  /** The marks a hand is on, kept as drawn; of one thread and scope, since another one's marks are not these. */
  held: Schema.NullOr(Schema.Struct({ threadId: Schema.String, scope: TurnScope, span: RailSpan })),
})

/** The held span, while the rail still shows the thread and the scope it was drawn for. */
const heldOf = (props: typeof TurnRailProps.Type, { held }: typeof TurnRailModel.Type) =>
  held !== null && held.threadId === props.threadId && held.scope === props.turnScope ? held.span : null

const drawnOf = (props: typeof TurnRailProps.Type, model: typeof TurnRailModel.Type) =>
  railOf({ turns: props.turns, scope: props.turnScope, failedLatest: props.failedLatest, rowSuffix: props.rowSuffix, held: heldOf(props, model) })

const TurnRailMessage = UiSchema.TaggedEnum({
  Pressed: { seq: Schema.Number },
  Scrolled: { current: Schema.String },
  /** The pointer, a finger or the keyboard focus is in the rail: its marks stay as they were drawn. */
  Held: {},
  /** None of them is any more: the marks are made from every turn again. */
  Released: {},
  ScopePicked: { scope: TurnScope },
  MessagesPicked: {},
  MenuToggled: {},
  MenuClosed: {},
  Stepped: { delta: Schema.Number },
  /** Plugin UI arrived: the cards read their slot again. */
  RegistryChanged: { version: Schema.Number },
})

const TurnRailEvents = UiSchema.TaggedEnum({
  Pressed: { seq: Schema.Number },
  ScopePicked: { scope: TurnScope },
  /** The filter's last row: the person's messages as a list (`message-list-component.ts`). */
  OpenedMessages: {},
  /** A hand reached the marks: their cards are about to show the turns' words, which a thread opened on its marks reads now. */
  Reached: {},
})

/** How long after the last hand left the rail lets its marks go: a finger's click comes after the finger lifted. */
const releaseAfter = Duration.millis(350)

/**
 * Whether a hand is in the rail: a mouse or pen over it, a finger on it, or the keyboard's focus in it. Older turns of a
 * long thread arrive after the newest ones, and a rail that regroups under a hand opens another turn than the mark showed
 * (2026-12-25). This stream lets the marks go, and holds them again after a change of thread or scope; the first hold is
 * the rail's own event handlers', since on a busy page a stream's message waits behind the drawing of the late turns.
 */
const watchHands = (rail: HTMLElement): Stream.Stream<typeof TurnRailMessage.Type> =>
  Stream.callback<() => boolean>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => {
        let pointer = false
        let fingers = 0
        const listening = new AbortController()
        const { signal } = listening
        // A click gives its mark the focus too, but not the keyboard's: that one must not keep the marks for good.
        const inside = () => pointer || fingers > 0 || rail.querySelector(':focus-visible') !== null
        const tell = () => {
          Queue.offerUnsafe(queue, inside)
        }
        // A finger's pointer is cancelled as soon as it scrolls the rail, so fingers are counted by their touches.
        const pointed = (over: boolean) => (event: PointerEvent) => {
          if (event.pointerType === 'touch') return
          pointer = over
          tell()
        }
        const touched = (event: TouchEvent) => {
          fingers = [...event.touches].filter(touch => touch.target instanceof Node && rail.contains(touch.target)).length
          tell()
        }
        rail.addEventListener('pointerover', pointed(true), { signal })
        rail.addEventListener('pointerdown', pointed(true), { signal })
        rail.addEventListener('pointerleave', pointed(false), { signal })
        rail.addEventListener(
          'touchstart',
          event => {
            touched(event)
            // On the pressed element itself: a lift is reported there even when it was taken out of the rail meanwhile.
            if (!(event.target instanceof HTMLElement)) return
            event.target.addEventListener('touchend', touched, { signal })
            event.target.addEventListener('touchcancel', touched, { signal })
          },
          { passive: true, signal },
        )
        // A tap sends a mouse's enter too, and nothing when it is over: what the rail held for it is let go from here.
        rail.addEventListener('mouseenter', tell, { signal })
        rail.addEventListener('focusin', tell, { signal })
        // The focus has moved on only after this event.
        rail.addEventListener('focusout', () => queueMicrotask(tell), { signal })
        return listening
      }),
      listening => Effect.sync(() => listening.abort()),
    ).pipe(Effect.andThen(Effect.never)),
  ).pipe(
    Stream.switchMap(inside =>
      inside()
        ? Stream.succeed(TurnRailMessage.Held())
        : // Asked again when the time is up: a hand may be back before this stream has heard of it.
          Stream.fromEffect(
            Effect.delay(
              Effect.sync(() => (inside() ? TurnRailMessage.Held() : TurnRailMessage.Released())),
              releaseAfter,
            ),
          ),
    ),
  )

/**
 * The mark in view, the hands in the rail (`watchHands`), and the rail's keyboard. In view is the last mark whose turn's
 * row has passed the middle of the transcript, where a pressed mark's row is put (`call-reveal.ts`), read on scroll once per frame from the scroll box the rail sits beside, so a mark whose turn the page has not loaded is
 * simply skipped and the nearest loaded one is marked. ↑ ↓ Home End walk the marks from the one in the tab order — the
 * roving tabindex VS Code's and GitHub's mark lists use, so a thread of hundreds of marks is one Tab stop, not hundreds.
 */
export const WatchTurns = Mount.makeStream('WatchTurns', { args: {} }, (rail: HTMLElement) =>
  Stream.merge(
    watchInView(rail, {
      scroller: () => rail.closest('[data-thread-panel]')?.querySelector<HTMLElement>('[id^="thread-scroll"]') ?? null,
      marks: '[data-turn-mark]',
      targetOf: m => document.getElementById(m.dataset['turnMark'] ?? ''),
      idOf: m => m.dataset['turnMark'] ?? '',
      line: s => s.getBoundingClientRect().top + s.clientHeight / 2,
      atEnd: s => !s.hasAttribute('data-has-later'),
    }).pipe(Stream.map(current => TurnRailMessage.Scrolled({ current }))),
    Stream.merge(
      watchHands(rail),
      Stream.callback<never>(() =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const onKey = (event: KeyboardEvent) => {
              const mark = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-turn-mark]') : null
              if (mark === null || mark === undefined) return
              const marks = [...rail.querySelectorAll<HTMLElement>('[data-turn-mark]')]
              const at = marks.indexOf(mark)
              let target: HTMLElement | undefined
              if (event.key === 'Home') target = marks[0]
              else if (event.key === 'End') target = marks.at(-1)
              else if (event.key === 'ArrowDown' || event.key === 'ArrowRight') target = marks[at + 1]
              else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') target = marks[at - 1]
              if (target === undefined) return
              event.preventDefault()
              for (const other of marks) other.tabIndex = other === target ? 0 : -1
              target.focus()
            }
            rail.addEventListener('keydown', onKey)
            return () => rail.removeEventListener('keydown', onKey)
          }),
          remove => Effect.sync(remove),
        ).pipe(Effect.andThen(Effect.never)),
      ),
    ),
  ),
)

/** The row that opens the Messages list. */
const messagesChoice = { value: 'messages', label: 'Your messages…', disabled: false }

const styles = {
  rail: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 0.5,
    height: '100%',
    // A phone's rail is the column itself: no filter, no arrows, and every mark a 44 px target (turns, below).
    '@container (inline-size < 768px)': { paddingInline: 0 },
  }),
  filters: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.25,
    '@container (inline-size < 768px)': { gap: 0, borderRadius: 'md', backgroundColor: 'bg-muted' },
  }),
  /** The step arrows and the filter are a wide screen's: a phone scrolls its marks instead. */
  wide: css.class({ '@container (inline-size < 768px)': { display: 'none' } }),
  menuItem: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 2,
    minHeight: '32px',
    paddingInline: 1,
    borderRadius: 'sm',
    cursor: 'pointer',
    outline: 'none',
    '&[data-highlighted]': { backgroundColor: 'bg-hover' },
    '&[aria-disabled="true"]': { color: 'fg-muted', cursor: 'default' },
    phone: { minHeight: 'tap' },
  }),
  menuRule: css.class({ height: '1px', marginBlock: 0.5, backgroundColor: 'border' }),
  menuPopup: css.class({
    minWidth: '168px',
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    fontSize: 'sm',
    outline: 'none',
  }),
  menuPositioner: css.class({ margin: 0, padding: 0, border: 0, backgroundColor: 'transparent', overflow: 'visible', outline: 'none' }),
  phoneLabel: css.class({ display: 'none', phone: { display: 'inline' } }),
  scopeControl: css.class({
    phone: { width: 'auto', display: 'flex', justifyContent: 'center', gap: 0.5, paddingInline: 1, whiteSpace: 'nowrap', fontSize: 'sm' },
  }),
  count: css.class({ color: 'fg-muted', fontVariantNumeric: 'tabular-nums' }),
  check: css.class({ display: 'inline-block', width: '16px' }),
  // A quiet 28 px control above and below the pill: the filter, ↑ and ↓.
  control: css.class({
    display: 'grid',
    placeItems: 'center',
    flex: 'none',
    width: '28px',
    height: '28px',
    padding: 0,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&:is([aria-pressed="true"], [data-active])': { color: 'accent-ink', backgroundColor: 'accent-subtle' },
    '&:disabled': { opacity: 0.4, cursor: 'default' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    phone: { width: 'tap', height: 'tap' },
  }),
  up: css.class({ transform: 'rotate(180deg)' }),
  // DSH's pill: the marks on a rounded track, scrolling inside it when the thread's day holds more than fit.
  track: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 0.25,
    minHeight: 0,
    maxHeight: '100%',
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    scrollbarWidth: 'none',
    paddingBlock: 1,
    paddingInline: 0.5,
    borderRadius: 'lg',
    backgroundColor: 'bg-muted',
    '@container (inline-size < 768px)': { paddingBlock: 0, paddingInline: 0, gap: 0, backgroundColor: 'transparent' },
  }),
  // The line between two days' turns: the rail's one landmark, drawn where the day changes.
  dayRule: css.class({
    flex: 'none',
    width: '18px',
    height: '1px',
    marginBlock: 0.5,
    backgroundColor: 'border',
    '@container (inline-size < 768px)': { width: '28px', marginBlock: 0 },
  }),
  mark: css.class({
    position: 'relative',
    display: 'flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '24px',
    height: '10px',
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    cursor: 'pointer',
    touchAction: 'manipulation',
    userSelect: 'none',
    '&::after': { content: '""', width: '12px', height: '3px', borderRadius: 'full', backgroundColor: 'border-strong' },
    '&[data-changed]::after': { backgroundColor: 'fg-subtle' },
    '&[data-current]::after': { width: '18px', backgroundColor: 'fg' },
    // A pointer thickens the drawn tick and tints it; a finger must not, so it rides `hoverable`: `_hover` would compose
    // `&::after` into `::after:is(:hover, [data-hover])`, a pseudo-element that can never be hovered.
    hoverable: { '&:hover::after': { width: '18px', backgroundColor: 'fg-muted' } },
    _hover: { '& > [data-part="turn-card"]': { visibility: 'visible', opacity: 1, transform: 'translate(0, -50%)' } },
    '&:focus-visible > [data-part="turn-card"]': { visibility: 'visible', opacity: 1, transform: 'translate(0, -50%)' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    // A finger gets 44 px of mark to land on, with the tick it draws still 3 px tall.
    '@container (inline-size < 768px)': { width: '44px', height: '44px' },
  }),
  // A mark's card, to the rail's left: the kind and its time, the day where it changes, the words and two lines of the answer.
  card: css.class({
    position: 'fixed',
    zIndex: 30,
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    boxSizing: 'border-box',
    width: '300px',
    marginRight: 1,
    padding: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    color: 'fg',
    textAlign: 'left',
    pointerEvents: 'none',
    visibility: 'hidden',
    opacity: 0,
    transform: 'translate(4px, -50%)',
    transitionProperty: 'opacity, transform, visibility',
    transitionDuration: 'fast',
    transitionTimingFunction: 'out',
  }),
  cardHead: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 1,
    color: 'fg-muted',
    fontSize: 'sm',
  }),
  cardWhen: css.class({ minWidth: 0, color: 'fg-muted', fontSize: 'sm', whiteSpace: 'nowrap' }),
  /** The time a mark of several turns covers: a line of its own that wraps, since two days and two times outgrow the card. */
  cardRange: css.class({ flex: '1 0 100%', minWidth: 0, color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  /** What the agent did on its own afterwards, under a line: the person's message and its answer read first. */
  cardWork: css.class({
    display: 'grid',
    gap: 0.5,
    marginTop: 0.5,
    paddingTop: 1,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    color: 'fg-muted',
    fontSize: 'sm',
    fontVariantNumeric: 'tabular-nums',
  }),
  cardWorked: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', justifyContent: 'space-between', columnGap: 1 }),
  cardSaid: css.class({ color: 'fg', fontWeight: 'medium' }),
  cardTitle: css.class({ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 'semibold', fontSize: 'md' }),
  // Two lines of the answer, as DSH's card shows.
  cardPreview: css.class({ maxHeight: '2lh', overflow: 'hidden', color: 'fg-muted', fontSize: 'sm' }),
}

/** The card sits left of its mark at the mark's height: placed on hover or focus, since the card is fixed. */
export const PlaceCard = Mount.makeStream('PlaceTurnCard', { args: {} }, (rail: HTMLElement) =>
  Stream.callback<never>(() =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const place = (event: Event) => {
          const mark = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-turn-mark]') : null
          const card = mark?.querySelector<HTMLElement>('[data-part="turn-card"]')
          if (mark === null || mark === undefined || card === null || card === undefined) return
          const box = mark.getBoundingClientRect()
          card.style.top = `${box.top + box.height / 2}px`
          const edge = rail.closest('[data-part="turn-rail"]')?.getBoundingClientRect().left ?? box.left
          card.style.right = `${globalThis.innerWidth - edge}px`
        }
        rail.addEventListener('pointerover', place)
        rail.addEventListener('focusin', place)
        return () => {
          rail.removeEventListener('pointerover', place)
          rail.removeEventListener('focusin', place)
        }
      }),
      remove => Effect.sync(remove),
    ).pipe(Effect.andThen(Effect.never)),
  ),
)

const TurnRailDef = Html.component({
  name: 'TurnRail',
  props: TurnRailProps,
  model: TurnRailModel,
  message: TurnRailMessage,
  events: TurnRailEvents,
})

export const TurnRail = TurnRailDef.make({
  init: $ => $.set({ current: '', menu: false, registry: 0, now: WallClock.currentTimeMillis(), held: null }),
  subscriptions: () => [Subscription.make('registry', registryVersions.pipe(Stream.map(version => TurnRailMessage.RegistryChanged({ version }))))],
  update: {
    RegistryChanged: ($, { version }) => $.evolve({ registry: version }),
    Pressed: ($, { seq }) => $.emit(TurnRailEvents.Pressed({ seq })),
    Scrolled: ($, { current }) => $.evolve({ current }),
    // A hold that still counts is kept: the hand that rests in the rail meets the marks it came to.
    Held: $ => {
      if (heldOf($.props, $.model) !== null) return $
      const { span } = drawnOf($.props, $.model)
      return span === null ? $ : $.evolve({ held: { threadId: $.props.threadId, scope: $.props.turnScope, span } }).emit(TurnRailEvents.Reached())
    },
    Released: $ => $.evolve({ held: null }),
    ScopePicked: ($, { scope }) => $.evolve({ menu: false }).emit(TurnRailEvents.ScopePicked({ scope })),
    MessagesPicked: $ => $.evolve({ menu: false }).emit(TurnRailEvents.OpenedMessages()),
    MenuToggled: $ => $.evolve({ menu: !$.model.menu }),
    MenuClosed: $ => $.evolve({ menu: false }),
    Stepped: ($, { delta }) => {
      const { marks } = drawnOf($.props, $.model)
      const at = marks.findIndex(mark => mark.elementId === $.model.current)
      // From the mark in view; with none (or one the filter hides), ↑ goes to the last and ↓ to the first.
      const next = at === -1 ? (delta < 0 ? marks.at(-1) : marks[0]) : marks[at + delta]
      // The mark stepped to counts at once: a second press before the scroll is read goes one further.
      return next === undefined ? $ : $.evolve({ current: next.elementId }).emit(TurnRailEvents.Pressed({ seq: next.seq }))
    },
  },
  view: (h, model) => {
    const scope = h.props.turnScope
    const { marks } = drawnOf(h.props, model)
    const counts = railCountsOf(h.props.turns)
    const menuId = `turn-scopes-${h.props.panel}`
    const triggerId = `turn-scopes-trigger-${h.props.panel}`
    const countOf = (value: TurnScope) => counts.find(each => each.scope === value)?.count ?? 0
    const choices = TurnScope.literals.map(value => ({
      value,
      label: turnScopeLabels[value],
      count: countOf(value),
      disabled: value !== scope && countOf(value) === 0,
    }))
    // The mark in the tab order: the turn in view, else the first. ↑ ↓ move from it (`WatchTurns`' keys).
    const step = marks.findIndex(mark => mark.elementId === model.current)
    return (
      h.nav
        .class(styles.rail)
        .attr('aria-label', 'Turns')
        .attr('data-part', 'turn-rail')
        // Handled within the event itself, before anything else can be drawn. A finger's press is a `pointerdown` as well.
        .on('mouseenter', TurnRailMessage.Held())
        .on('pointerdown', TurnRailMessage.Held())
        .on('focusin', TurnRailMessage.Held())
        .onMount(WatchTurns({}))
        .children(
          h.div.class(classes(styles.filters, styles.wide)).children(
            MenuTrigger(h, {
              element: h.button
                .attr('id', triggerId)
                .attr('type', 'button')
                .class(classes(styles.control, styles.scopeControl))
                .attr('data-part', 'turn-scopes')
                .attr('data-final-focus', menuId)
                .attr('aria-label', `Turn scopes: ${turnScopeLabels[scope]}`)
                .attr('data-tip', `Turn scopes: ${turnScopeLabels[scope]}`)
                .attr('data-active', scope !== 'all' ? '' : undefined),
              props: { open: model.menu, popupId: menuId },
              onPress: TurnRailMessage.MenuToggled(),
            }).children(h.span.class(iconMasks.filter).attr('aria-hidden', 'true'), h.span.class(styles.phoneLabel).children(turnScopeLabels[scope])),
          ),
          Menu(h, {
            key: 'turn-scopes',
            props: { open: model.menu, id: menuId, triggerId, side: 'bottom', align: 'end', items: [...choices, messagesChoice] },
            onEmit: {
              Picked: ({ value }) => {
                if (value === messagesChoice.value) return TurnRailMessage.MessagesPicked()
                const picked = choices.find(choice => choice.value === value)
                return picked === undefined ? undefined : TurnRailMessage.ScopePicked({ scope: picked.value })
              },
              RequestedClose: ({ reason }) => (reason === 'item-press' ? undefined : TurnRailMessage.MenuClosed()),
              Highlighted: () => undefined,
              RequestedQuery: () => undefined,
              Settled: () => undefined,
              RequestedOpen: () => undefined,
            },
            view: menu =>
              menu.positioner(h.div.class(styles.menuPositioner)).children(
                menu
                  .popup(h.div.class(styles.menuPopup))
                  .attr('aria-label', 'Turn filters')
                  .children(
                    ...choices.map(choice =>
                      menu
                        .item({ element: h.div, value: choice.value })
                        .class(styles.menuItem)
                        .attr('data-turn-scope', choice.value)
                        .attr('role', 'menuitemradio')
                        .attr('aria-checked', String(scope === choice.value))
                        .children(
                          h.span.children(
                            h.span
                              .class(styles.check)
                              .attr('aria-hidden', 'true')
                              .children(scope === choice.value ? '✓' : ''),
                            choice.label,
                          ),
                          h.span.class(styles.count).children(String(choice.count)),
                        ),
                    ),
                    h.div.class(styles.menuRule).attr('role', 'separator'),
                    menu
                      .item({ element: h.div, value: messagesChoice.value })
                      .class(styles.menuItem)
                      .attr('data-part', 'turn-messages')
                      .children(
                        h.span.children(h.span.class(styles.check).attr('aria-hidden', 'true'), messagesChoice.label),
                        h.span.class(styles.count).attr('aria-hidden', 'true').children('G M'),
                      ),
                  ),
              ),
          }),
          h.button
            .attr('type', 'button')
            .class(classes(styles.control, styles.wide))
            .disabled(marks.length === 0)
            .attr('data-part', 'turn-previous')
            .attr('aria-label', 'Previous turn')
            .attr('data-tip', 'Previous turn')
            .on('click', TurnRailMessage.Stepped({ delta: -1 }))
            .children(h.span.class(classes(iconMasks.chevronDown, styles.up)).attr('aria-hidden', 'true')),
          h.div
            .class(styles.track)
            .style(marks.length === 0 ? { display: 'none' } : {})
            .attr('inert', model.menu ? '' : undefined)
            .onMount(PlaceCard({}).pipe(Mount.map(() => Component.noop)))
            .children(
              ...marks.flatMap((mark, index) => {
                const changesDay = index === 0 || mark.day !== marks[index - 1]?.day
                return [
                  // The day's first mark carries a line: the rail reads as days, which is how a reader finds "1am" again.
                  changesDay && index > 0
                    ? h.span.key(`day:${mark.key}`).class(styles.dayRule).attr('data-rail-day', mark.day).attr('aria-hidden', 'true')
                    : null,
                  h.button
                    .key(mark.key)
                    .attr('type', 'button')
                    .class(styles.mark)
                    .attr('data-turn-mark', mark.elementId)
                    .attr('data-turn-seq', String(mark.seq))
                    .attr('data-turn-day', mark.day)
                    .attr('data-turns', String(mark.turns))
                    .attr('data-current', mark.elementId === model.current ? '' : undefined)
                    .attr('data-changed', mark.changed ? '' : undefined)
                    .attr('tabindex', index === (step === -1 ? 0 : step) ? '0' : '-1')
                    .attr('aria-label', scope === 'users' ? mark.title : `${mark.kind}: ${mark.title}`)
                    .attr('aria-description', mark.at > 0 ? TextKit.fullDate({ at: mark.at }) : undefined)
                    .attr('aria-current', mark.elementId === model.current ? 'true' : undefined)
                    .on('click', TurnRailMessage.Pressed({ seq: mark.seq }))
                    .children(
                      h.span
                        .class(styles.card)
                        .attr('data-part', 'turn-card')
                        .attr('aria-hidden', 'true')
                        .children(
                          h.span.class(styles.cardHead).children(
                            // Long work of its own has a part of the card below: its head stays the person's message.
                            h.span.children(scope === 'users' || mark.work?.own === true ? 'User message' : mark.kind),
                            ...slotItems(h, {
                              slot: 'timeline.rail.meta',
                              params: { threadId: h.props.threadId, at: String(mark.at) },
                              key: `rail-meta:${mark.key}`,
                              inline: true,
                            }),
                            // The day only where it changes: a card otherwise names the time alone, as DSH's did. A mark that
                            // joins several turns names its days in the range below.
                            ...(changesDay && mark.turns === 1
                              ? [
                                  h.span
                                    .key('day')
                                    .class(styles.cardWhen)
                                    .children(TextKit.day({ at: mark.at, now: model.now })),
                                ]
                              : []),
                            ...(mark.turns > 1
                              ? [
                                  h.span
                                    .key('turns')
                                    .class(styles.cardRange)
                                    .children(
                                      `${String(mark.turns)} turns · ${TextKit.clock({ at: mark.at, now: model.now })}–${TextKit.clock({ at: mark.to, now: model.now })}`,
                                    ),
                                ]
                              : []),
                          ),
                          h.span.class(styles.cardTitle).children(mark.title),
                          ...(scope === 'users' || mark.preview === '' ? [] : [h.span.class(styles.cardPreview).children(mark.preview)]),
                          ...(scope === 'users' || mark.work === null
                            ? []
                            : [
                                h.span
                                  .key('work')
                                  .class(styles.cardWork)
                                  .attr('data-part', 'turn-work')
                                  .children(
                                    h.span
                                      .class(styles.cardWorked)
                                      .children(h.span.class(styles.cardSaid).children(mark.work.said), h.span.children(mark.work.hours)),
                                    h.span.children(mark.work.counts),
                                    ...(mark.work.last === '' ? [] : [h.span.class(styles.cardPreview).children(mark.work.last)]),
                                  ),
                              ]),
                        ),
                    ),
                ]
              }),
            ),
          h.button
            .attr('type', 'button')
            .class(classes(styles.control, styles.wide))
            .disabled(marks.length === 0)
            .attr('data-part', 'turn-next')
            .attr('aria-label', 'Next turn')
            .attr('data-tip', 'Next turn')
            .on('click', TurnRailMessage.Stepped({ delta: 1 }))
            .children(h.span.class(iconMasks.chevronDown).attr('aria-hidden', 'true')),
        )
    )
  },
})
