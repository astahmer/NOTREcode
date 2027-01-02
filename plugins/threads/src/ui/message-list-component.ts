import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Popover, VirtualList } from '@effect/ui-kit'
import { Option, Schema } from 'effect'
import { viewer } from '@notrecode/web-plugin/viewer'
import { css } from '@notrecode/design/css'
import { TurnSummary } from '../contracts.ts'
import { ClockStyle, TextKit } from '@notrecode/runtime-contracts/text'
import { anchoredPanel } from '@notrecode/web-plugin/anchored-panel'
import { PhoneLook } from '@notrecode/web-plugin/phone-look'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { classes, phoneTargets, srOnly, truncate } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { switchControl } from '@notrecode/web-plugin/switch'
import { LongWork } from './long-work.ts'
import { type MessageRow, MessageRows, TurnsRead } from './message-rows.ts'

/** `pressed`: closed with a mouse or a finger, after which the focus is not put back on the button, where it would draw a ring. */
const Message = UiSchema.TaggedEnum({
  Closed: { pressed: Schema.Boolean },
  Moved: { key: Schema.Literals(['ArrowDown', 'ArrowUp', 'Home', 'End']) },
  Entered: {},
  Picked: { key: Schema.String },
  Typed: { value: Schema.String },
  ToggledCalls: {},
})
const Event = UiSchema.TaggedEnum({
  Closed: {},
  Jumped: { seq: Schema.Number },
  /** The thread itself without its tool calls, or with them again (`turnScope`, the rail's own filter). */
  ToggledCalls: { hidden: Schema.Boolean },
})

/**
 * The thread's Messages list: what the person wrote, newest first, over the whole thread (`threads.turns`), opened with
 * G then M, from the palette, the thread's ⋯, the rail's filter or the Your messages button (`web.threadMarks`; `web.threadMarksPlace` is
 * where that button stands). Typing narrows it. A press on a row moves the thread there; the panel keeps the way
 * back. The field holds the focus and names the list's active row (`aria-activedescendant`), as the model picker does; on
 * a touch screen the list holds it, so its keyboard does not cover the rows before the person asks for it.
 */
const MessageListDef = Html.component({
  name: 'MessageList',
  props: Schema.Struct({
    open: Schema.Boolean,
    panel: Schema.String,
    /** When it was opened (ms since the epoch): what its days are named from, and which opening a moved row belongs to. */
    at: Schema.Number,
    /** `web.clockStyle`: a change reaches this list as a new prop, so every time it draws is redrawn in that form. */
    clockStyle: ClockStyle,
    /** The thread's turns, oldest first; none while the list is closed. */
    turns: Schema.Array(TurnSummary),
    /** Only profiles already resolved for this reader's timeline. */
    names: Schema.optionalKey(Schema.Record(Schema.String, Schema.Struct({ name: Schema.String }))),
    /** Whether those turns are read: an empty list says which of them it is, and one that is not whole yet says so. */
    read: TurnsRead,
    /** The run that answers the newest one failed, which the turns read cannot know. */
    failedLatest: Schema.Boolean,
    /** The message at the top of the pane, null at the newest one. */
    seq: Schema.NullOr(Schema.Number),
    callsHidden: Schema.Boolean,
    /** The list offers to hide the thread's tool calls: only where no rail filter does. */
    offersCalls: Schema.Boolean,
  }),
  model: Schema.Struct({
    moved: Schema.NullOr(Schema.Struct({ at: Schema.Number, key: Schema.String })),
    typed: Schema.NullOr(Schema.Struct({ at: Schema.Number, query: Schema.String })),
    /** The opening a mouse or a finger closed. */
    pressedAt: Schema.NullOr(Schema.Number),
  }),
  message: Message,
  events: Event,
})

/** What the list emits, for a host that mounts it on its own (the scene viewer's island). */
export const MessageListEvents = Event

const styles = {
  /** Takes no place of its own in the row of buttons it stands in. */
  // The row it hangs in lets presses through to the messages; the list takes them.
  host: css.class({ display: 'contents', pointerEvents: 'auto' }),
  /** What the thread itself shows, apart from the rows: a switch beside the title read as a filter of this list. */
  footer: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    flex: 'none',
    gap: 1.5,
    paddingBlock: 1,
    paddingInline: 2,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    color: 'fg-muted',
    fontSize: 'sm',
  }),
  list: css.class({
    minHeight: 0,
    // Low enough on a desktop to leave the tabs and the thread's header in sight; a phone's sheet has its own height.
    maxHeight: '410px',
    // While the field narrows it, it keeps the height it opened with, or the field would jump under the typing.
    '&[data-narrowed]': { flex: '0 1 auto', $raw: { height: 'var(--messages-height)' } },
    phone: { maxHeight: 'none' },
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    outline: 'none',
    paddingBlock: 0.5,
    // Not `:focus-visible`: the popup's own focus matches it after a mouse press too.
    '&[data-by-keys] [aria-selected="true"]': { $raw: { boxShadow: 'inset 2px 0 0 var(--notre-color-accent)' } },
  }),
  rows: css.class({ margin: 0, padding: 0, listStyle: 'none' }),
  day: css.class({ paddingInline: 2, paddingTop: 1, paddingBottom: 0.5, color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium' }),
  row: css.class({
    display: 'grid',
    gridTemplateColumns: '58px minmax(0, 1fr) auto',
    columnGap: 1.25,
    alignItems: 'baseline',
    marginInline: 0.5,
    paddingInline: 1.5,
    paddingBlock: 0.75,
    borderRadius: 'sm',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    // Indigo, as selection is elsewhere: grey is the pointer alone, so the agent's work has its clock and no fill.
    '&[aria-selected="true"]': { backgroundColor: 'accent-subtle' },
    phone: { minHeight: 'tap', alignContent: 'center' },
    touch: { minHeight: 'tap', alignContent: 'center' },
  }),
  time: css.class({ color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', textAlign: 'end' }),
  title: css.class({
    color: 'fg',
    fontSize: 'md',
    fontWeight: 'medium',
    // A phone has half the room: a second line keeps the words that tell two messages apart.
    phone: { whiteSpace: 'normal', display: '-webkit-box', $raw: { WebkitLineClamp: '2', WebkitBoxOrient: 'vertical' } },
  }),
  worked: css.class({
    color: 'fg-muted',
    fontSize: 'sm',
    fontVariantNumeric: 'tabular-nums',
    // How long it was is the point of the row: a phone wraps it rather than cut it.
    phone: { whiteSpace: 'normal' },
  }),
  clock: css.class({ justifySelf: 'end', alignSelf: 'center', width: '13px', height: '13px', color: 'fg-muted' }),
  state: css.class({ color: 'fg-muted', fontSize: 'xs', whiteSpace: 'nowrap' }),
  hours: css.class({ fontVariantNumeric: 'tabular-nums' }),
  failed: css.class({ color: 'danger-ink', fontSize: 'xs', whiteSpace: 'nowrap' }),
  second: css.class({ gridColumn: '2 / -1', color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  /** On the second line, so it takes no room from the person's words. */
  here: css.class({ color: 'accent-ink', fontWeight: 'medium' }),
  hit: css.class({ backgroundColor: 'warning-subtle', color: 'warning-ink' }),
  /** The popup's first line is the field itself, as in Raycast and Linear: it opens with the caret in it, so no ring around it. */
  field: css.class({
    flex: '1 1 auto',
    minWidth: 0,
    minHeight: '32px',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    outline: 'none',
    _focusVisible: { outline: 'none' },
    // The browser's own cross stands next to the one that closes the list, and looks the same.
    '&::-webkit-search-cancel-button': { display: 'none' },
    phone: { minHeight: 'tap' },
  }),
  glass: css.class({ flex: 'none', color: 'fg-muted' }),
  adding: css.class({ flex: 'none', margin: 0, paddingInline: 2, paddingBlock: 1, color: 'fg-muted', fontSize: 'sm' }),
  none: css.class({ margin: 0, paddingInline: 2, paddingBlock: 2, color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
}

/** The word at the end of a row's first line, `''` for none. */
const stateOf = (row: Extract<MessageRow, { readonly _tag: 'Message' }>) => {
  if (row.failed) return 'Failed'
  return row.question ? 'Asked you' : ''
}

const sizeOf = (row: MessageRow) => {
  if (row._tag === 'Day') return 28
  if (row._tag === 'Work') return row.last === '' ? 50 : 70
  return row.preview === '' ? 32 : 50
}

const jumpTo = (rows: ReadonlyArray<MessageRow>, key: string) => {
  const row = rows.find(each => each.key === key)
  return row === undefined || row._tag === 'Day' ? undefined : Event.Jumped({ seq: row.seq })
}

/** The active row: the one the keys moved to in this opening, else the one the reader is at. */
const activeOf = (props: { readonly at: number; readonly current: string }, moved: { readonly at: number; readonly key: string } | null) =>
  moved !== null && moved.at === props.at ? moved.key : props.current

const queryOf = (at: number, typed: { readonly at: number; readonly query: string } | null) => (typed !== null && typed.at === at ? typed.query : '')

/** The rows on show and the active one: with words in the field, the newest match until a key moves on. */
const shownOf = (
  {
    at,
    failedLatest,
    seq,
    turns,
  }: { readonly at: number; readonly failedLatest: boolean; readonly seq: number | null; readonly turns: ReadonlyArray<TurnSummary> },
  model: { readonly moved: { readonly at: number; readonly key: string } | null; readonly typed: { readonly at: number; readonly query: string } | null },
) => {
  const rows = MessageRows.of({ turns, failedLatest })
  const current = MessageRows.at(rows, seq)
  const query = queryOf(at, model.typed)
  const shown = MessageRows.matching(rows, query)
  const active = activeOf({ at, current }, model.moved)
  const kept = query.trim() === '' || (model.moved?.at === at && shown.some(row => row.key === active))
  return { rows, current, query, shown, active: kept ? active : (shown.find(row => row._tag !== 'Day')?.key ?? '') }
}

/**
 * What the list hangs from: the Your messages button, wherever `web.threadMarksPlace` put it (the composer's row, the
 * margin beside it, or the row above the box); without one the rail's filter button, which opens it too; without the rail (a
 * narrow pane draws no filter) the row above the composer. The button is read from the page rather than from a prop: the
 * same press opens the list with G then M, from the palette, or from ⋯ where a full phone row folded the button there.
 */
const placeOf = ({ panel }: { readonly panel: string }) => {
  const buttonId = `messages-open-${panel}`
  if ((document.getElementById(buttonId)?.getClientRects().length ?? 0) > 0) return { triggerId: buttonId, side: 'top' } as const
  const filterId = `turn-scopes-trigger-${panel}`
  const drawn = (document.getElementById(filterId)?.getClientRects().length ?? 0) > 0
  return drawn ? ({ triggerId: filterId, side: 'left' } as const) : ({ triggerId: `jumps-${panel}`, side: 'top' } as const)
}

const touchScreen = (): boolean => globalThis.matchMedia?.('(hover: none)').matches ?? false

export const MessageList = MessageListDef.make({
  init: $ => $.set({ moved: null, typed: null, pressedAt: null }),
  update: {
    Closed: ($, { pressed }) => $.evolve({ pressedAt: pressed ? $.props.at : null }).emit(Event.Closed()),
    Moved: ($, { key }) => {
      const { active, shown } = shownOf($.props, $.model)
      // A key pressed before the rows are here moves nothing: the list still opens on the reader's own row.
      if (shown.length === 0) return $
      return $.evolve({ moved: { at: $.props.at, key: MessageRows.step(shown, active, key) } })
    },
    Typed: ($, { value }) => $.evolve({ moved: null, typed: { at: $.props.at, query: value } }),
    Entered: $ => {
      const { active, rows } = shownOf($.props, $.model)
      const jump = jumpTo(rows, active)
      return jump === undefined ? $ : $.evolve({ pressedAt: null }).emit(jump)
    },
    Picked: ($, { key }) => {
      const jump = jumpTo(shownOf($.props, $.model).rows, key)
      return jump === undefined ? $ : $.evolve({ pressedAt: $.props.at }).emit(jump)
    },
    ToggledCalls: $ => $.emit(Event.ToggledCalls({ hidden: !$.props.callsHidden })),
  },
  view: (h, model) => {
    const { at, callsHidden, offersCalls, open, panel, read, turns } = h.props
    const { side, triggerId } = placeOf(h.props)
    const titleId = `messages-title-${panel}`
    const rowId = (key: string) => `messages-row-${panel}-${key}`
    const listId = `messages-list-${panel}`
    const { active, current, query, rows, shown } = shownOf(h.props, model)
    const narrowed = query.trim() !== ''
    const reader = Option.getOrUndefined(viewer.participant)
    const authors = new Map<number, string>()
    for (const turn of turns) {
      const author = MessageRows.author(turn.by, reader, h.props.names)
      if (author !== undefined) authors.set(turn.seq, author)
    }
    const marked = (text: string) => MessageRows.marked(text, query).map(piece => (piece.hit ? h.mark.class(styles.hit).children(piece.text) : piece.text))
    const cells = (row: MessageRow) => {
      if (row._tag === 'Day') return []
      if (row._tag === 'Work')
        return [
          h.span.class(classes(iconMasks.clock, styles.clock)).attr('aria-hidden', 'true'),
          h.span.class(classes(truncate, styles.worked)).children(`Agent worked ${LongWork.worked(row.to - row.from)}`),
          h.span.class(classes(styles.state, styles.hours)).children(LongWork.hours(row)),
          h.span.class(classes(styles.second, truncate)).children(LongWork.counts(row)),
          ...(row.last === '' ? [] : [h.span.class(classes(styles.second, truncate)).children(...marked(row.last))]),
        ]
      const state = stateOf(row)
      const author = authors.get(row.seq)
      // Stays on the reader's own row while the keys move the fill.
      const here = row.key === current
      return [
        h.span.class(styles.time).children(TextKit.time({ at: row.at })),
        h.span.class(classes(truncate, styles.title)).children(author === undefined ? '' : `${author}: `, ...marked(row.title)),
        ...(state === '' ? [] : [h.span.class(state === 'Failed' ? styles.failed : styles.state).children(state)]),
        ...(row.preview === '' && !here
          ? []
          : [
              h.span
                .class(classes(styles.second, truncate))
                .children(
                  ...(here ? [h.span.class(styles.here).children('You are here')] : []),
                  ...(here && row.preview !== '' ? [' · '] : []),
                  ...(row.preview === '' ? [] : ['Agent: ', ...marked(row.preview)]),
                ),
            ]),
      ]
    }
    const onKey = ({ key }: { readonly key: string }) => {
      // Home and End move the cursor in a field that holds words.
      if (key === 'ArrowDown' || key === 'ArrowUp' || (!narrowed && (key === 'Home' || key === 'End'))) return Message.Moved({ key })
      return key === 'Enter' ? Message.Entered() : undefined
    }
    return Popover(h, {
      key: 'messages',
      props: {
        open,
        id: `messages-${panel}`,
        triggerId,
        anchor: triggerId,
        side,
        align: 'start',
        sideOffset: 6,
        collisionPadding: 12,
        ...(model.pressedAt === at ? { finalFocus: false } : {}),
      },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: ({ reason }) => Message.Closed({ pressed: reason === 'outside-press' }),
        Settled: () => undefined,
      },
      view: parts => {
        const portal = parts.portal(h.dialog)
        if (portal === undefined) return h.span.class(styles.host)
        const touch = touchScreen()
        const onTouch = <E extends Parameters<typeof parts.initialFocus>[0]>(element: E) => (touch ? parts.initialFocus(element) : element)
        const list = VirtualList(h, {
          key: 'rows',
          props: {
            keys: shown.map(row => row.key),
            itemSize: 50,
            sizes: shown.map(sizeOf),
            overscan: 6,
            initialCount: 20,
            // Opens on the reader's own row, in the middle; a key moves no further than the edge.
            scrollTo: { target: { _tag: 'Key', key: active }, align: model.moved?.at === at ? 'nearest' : 'center', id: `${String(at)}:${active}` },
          },
          view: virtual =>
            onTouch(virtual.viewport(h.div.class(styles.list)))
              // Always a Tab stop, also when the rows fit: the keys act on it too.
              .attr('tabindex', '0')
              .attr('id', listId)
              .attr('data-narrowed', narrowed ? '' : undefined)
              .style({ '--messages-height': `${String(rows.reduce((sum, row) => sum + sizeOf(row), 8))}px` })
              .attr('role', 'listbox')
              .attr('data-part', 'message-list')
              .attr('data-by-keys', model.moved?.at === at ? '' : undefined)
              .attr('aria-labelledby', titleId)
              .attr('aria-activedescendant', active === '' ? undefined : rowId(active))
              .on('keydown', onKey, { preventDefault: true })
              .children(
                ...(shown.length === 0
                  ? [
                      h.p
                        .class(styles.none)
                        .attr('role', 'status')
                        .children(MessageRows.none({ query, read, turns: turns.length })),
                    ]
                  : []),
                virtual.list(h.ul.class(styles.rows).attr('role', 'presentation')).children(
                  virtual.items.flatMap(index => {
                    const row = shown[index]
                    if (row === undefined) return []
                    const item = virtual.item({ element: h.li.key(row.key), index })
                    if (row._tag === 'Day')
                      return [
                        item
                          .attr('role', 'presentation')
                          .class(styles.day)
                          .children(TextKit.day({ at: row.at, now: at })),
                      ]
                    return [
                      item
                        .attr('role', 'option')
                        .attr('id', rowId(row.key))
                        .attr('data-message-row', row._tag === 'Work' ? 'work' : 'message')
                        .attr('aria-selected', String(row.key === active))
                        .class(styles.row)
                        .on('click', Message.Picked({ key: row.key }))
                        .children(...cells(row)),
                    ]
                  }),
                ),
              ),
        })
        const input = h.input
          .attr('type', 'search')
          .attr('role', 'combobox')
          .attr('data-part', 'message-search')
          .attr('aria-label', 'Search messages')
          .attr('aria-controls', listId)
          .attr('aria-expanded', 'true')
          .attr('aria-autocomplete', 'list')
          .attr('aria-activedescendant', active === '' ? undefined : rowId(active))
          .attr(
            'placeholder',
            turns.length === 0 || read === 'partial' ? 'Search messages' : `Search ${TextKit.plural({ count: turns.length, one: 'message' })}`,
          )
          .class(styles.field)
          .value(query)
          .on('input', ({ value }) => Message.Typed({ value }))
          .on('keydown', onKey, { preventDefault: true })
        const field = touch ? input : parts.initialFocus(input)
        return h.span.class(styles.host).children(
          portal.children(
            parts.backdrop(h.div.class(anchoredPanel.layer)),
            parts.positioner(h.div.class(anchoredPanel.positioner)).children(
              parts
                .popup(h.div.class(classes(anchoredPanel.popup, phoneTargets)))
                .attr('data-part', 'messages')
                .attr('aria-labelledby', titleId)
                .children(
                  PhoneLook.sheet()?.handle(h, () => Message.Closed({ pressed: true })) ?? h.div.class(anchoredPanel.handle).attr('aria-hidden', 'true'),
                  h.div.class(anchoredPanel.header).children(
                    h.h2.attr('id', titleId).class(srOnly).children('Messages'),
                    h.span.class(classes(iconMasks.search, styles.glass)).attr('aria-hidden', 'true'),
                    field,
                    h.button
                      .attr('type', 'button')
                      .attr('aria-label', 'Close')
                      .attr('data-tip', 'Close')
                      .class(buttonClasses.iconSm)
                      .on('click', ({ pointerType }) => Message.Closed({ pressed: pointerType !== '' }))
                      .children(h.span.class(iconMasks.close).attr('aria-hidden', 'true')),
                  ),
                  list,
                  read === 'partial' && shown.length > 0 && h.p.class(styles.adding).attr('role', 'status').children(MessageRows.adding),
                  offersCalls &&
                    h.div.class(styles.footer).children(
                      h.span.attr('aria-hidden', 'true').children('Hide tool calls in the thread'),
                      switchControl(h, {
                        id: `messages-calls-${panel}`,
                        label: 'Hide tool calls in the thread',
                        checked: callsHidden,
                        onToggle: Message.ToggledCalls(),
                        showLabel: false,
                        size: 'small',
                      }),
                    ),
                ),
            ),
          ),
        )
      },
    })
  },
})
