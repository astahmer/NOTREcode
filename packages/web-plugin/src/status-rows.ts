import { Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Popover } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { type StatusItem, type StatusRow, StatusRows } from '@notrecode/runtime-contracts/status-items'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Clock, Effect, Schema, Stream } from 'effect'
import { anchoredPanel } from './anchored-panel.ts'
import { KernelClient } from './client.ts'
import { classes, truncate } from './design.ts'
import { FocusedThread } from './focused-thread.ts'
import { iconMasks } from './icons.ts'
import { IslandEvents, type IslandModule } from './island.ts'
import { routeIcons } from './provider-icon.ts'
import { queryAnswers } from './query-answers.ts'
import { statusChip } from './status-chip.ts'
import { statusDot } from './status-dot.ts'
import { StatusItemAnswers } from './status-item.ts'
import { PageVisibility } from './visibility.ts'

/**
 * A `StatusItem` that names a `rows` query: its chip opens a list of those rows, each a thing by its name with what it
 * does and since when, in groups by state; a press on a row opens it. The pointer resting on the chip opens the list as a
 * preview, a press or Enter pins it and moves the focus in, a phone gets a bottom sheet. The rows are read only while the
 * list is open.
 */

type RowsItem = StatusItem & { readonly rows: NonNullable<StatusItem['rows']> }

/** How often an open list is read again beside its watch: a turn that goes on to its next tool sends no run event. */
const readAgainEvery = '10 seconds'

export const StatusRowsMessage = UiSchema.TaggedEnum({
  Answered: { text: Schema.NullOr(Schema.String) },
  /** The rows as they are at `now`; `null` when they could not be read. */
  Listed: { rows: Schema.NullOr(StatusRows), now: Schema.Number },
  Opened: {},
  Closed: {},
  ToggledGroup: { group: Schema.String },
  PressedRow: { command: Schema.String, input: Schema.Record(Schema.String, Schema.Json) },
  PressedMore: {},
})

const Model = Schema.Struct({
  text: Schema.NullOr(Schema.String),
  open: Schema.Boolean,
  /** `reading` until the first answer; an open list keeps its last rows while it is read again. */
  list: Schema.Literals(['reading', 'ready', 'failed']),
  rows: StatusRows,
  now: Schema.Number,
  /** The groups a person folded or unfolded against how they came. */
  toggled: Schema.Array(Schema.String),
})

const decodeRows = Schema.decodeUnknownOption(StatusRows)

const styles = {
  item: css.class({ phone: { height: 'auto', minHeight: '44px' }, touch: { height: 'auto', minHeight: '44px' } }),
  popup: css.class({ width: 'min(400px, calc(100vw - 24px))', phone: { width: 'auto' } }),
  body: css.class({ minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain', paddingBottom: 0.5 }),
  heading: css.class({
    position: 'sticky',
    top: 0,
    zIndex: 1,
    display: 'flex',
    alignItems: 'center',
    gap: 0.75,
    boxSizing: 'border-box',
    width: '100%',
    margin: 0,
    paddingTop: 1,
    paddingBottom: 0.5,
    paddingInline: 1.5,
    borderWidth: 0,
    backgroundColor: 'bg-raised',
    fontFamily: 'sans',
    fontSize: 'xs',
    fontWeight: 'medium',
    textAlign: 'start',
    '&:is(button)': { cursor: 'pointer', phone: { minHeight: '44px' } },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  }),
  /** A heading's colour is apart from its shape: of two classes that set one property, the sheet's order decides, not the view's. */
  quietHeading: css.class({ color: 'fg-muted', '&:is(button)': { _hover: { color: 'fg' } } }),
  /** The one group a person has to act on. */
  asksHeading: css.class({ color: 'fg' }),
  count: css.class({ fontWeight: 'normal', fontVariantNumeric: 'tabular-nums', color: 'fg-subtle' }),
  chevron: css.class({ flex: 'none', width: '12px', height: '12px' }),
  row: css.class({
    position: 'relative',
    display: 'grid',
    gridTemplateColumns: '11px minmax(0, 1fr) auto',
    columnGap: 1,
    rowGap: 0.25,
    alignItems: 'center',
    boxSizing: 'border-box',
    width: 'calc(100% - 8px)',
    minHeight: '40px',
    marginInline: 0.5,
    marginBlock: 0,
    paddingBlock: 0.5,
    paddingInline: 1,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    fontFamily: 'sans',
    textAlign: 'start',
    phone: { minHeight: '44px', paddingBlock: 0.75 },
    touch: { minHeight: '44px', paddingBlock: 0.75 },
    '&:is(button)': { cursor: 'pointer', _hover: { backgroundColor: 'bg-hover' } },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    // A subagent under its parent: indented, with a hairline down from the parent's mark.
    '&[data-depth="1"]': { paddingLeft: 3 },
    '&[data-depth="2"]': { paddingLeft: 5 },
    '&:not([data-depth="0"])::before': {
      content: '""',
      position: 'absolute',
      top: 0,
      bottom: 0,
      left: '13px',
      borderLeftWidth: '1px',
      borderLeftStyle: 'solid',
      borderLeftColor: 'border-strong',
    },
    '&[data-depth="2"]::before': { left: '29px' },
  }),
  title: css.class({ fontSize: 'sm', lineHeight: 'snug' }),
  age: css.class({ fontSize: 'xs', color: 'fg-muted', fontVariantNumeric: 'tabular-nums' }),
  second: css.class({ gridColumn: '2 / -1', display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0, fontSize: 'xs', color: 'fg-muted' }),
  detail: css.class({ minWidth: 0 }),
  /** Waits on something else than the person: the thread list's hollow amber ring. */
  waits: css.class({
    display: 'inline-block',
    width: '8px',
    height: '8px',
    borderRadius: 'round',
    borderWidth: '1.5px',
    borderStyle: 'solid',
    borderColor: 'warning',
  }),
  totals: css.class({ flex: 1, minWidth: 0, textAlign: 'end', color: 'fg-subtle', fontVariantNumeric: 'tabular-nums' }),
  line: css.class({ margin: 0, padding: 1.5, fontSize: 'sm', color: 'fg-muted' }),
  more: css.class({
    flex: 'none',
    display: 'flex',
    alignItems: 'center',
    gap: 1.5,
    minHeight: '32px',
    paddingInline: 1.5,
    borderWidth: 0,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontFamily: 'sans',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { color: 'fg', backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    phone: { minHeight: '44px', fontSize: 'sm' },
  }),
}

/** From this many rows on, every group folds from its heading and the groups are counted beside the way out of the list. */
const longList = 9
const isLong = ({ groups }: typeof StatusRows.Type) => groups.reduce((sum, group) => sum + group.rows.length, 0) >= longList

/** A long list's groups by their number, so what lies below the fold is known without a scroll; what needs the person is on top anyway. */
const totalsOf = (rows: typeof StatusRows.Type): string =>
  isLong(rows)
    ? rows.groups
        .filter(group => group.id !== 'asks' && !group.folded)
        .map(group => `${String(group.rows.length)} ${group.title.toLowerCase()}`)
        .join(' · ')
    : ''

const dots = {
  asks: statusDot.warning,
  working: statusDot.accent,
  inLine: statusDot.unknown,
  waiting: styles.waits,
} satisfies Record<StatusRow['state'], string>

/** The rows of an open list: at once, on each event of the item's watch, and every few seconds while the page is shown. */
const listed = (item: RowsItem) => {
  const { input, operation } = item.rows
  const again = Stream.unwrap(
    KernelClient.use(client =>
      Effect.succeed(
        PageVisibility.tick(readAgainEvery).pipe(
          Stream.drop(1),
          Stream.mapEffect(() => client.invokeById(operation, input ?? {}, { readOnly: true }).pipe(Effect.orElseSucceed(() => null))),
        ),
      ),
    ),
  )

  return Stream.merge(queryAnswers({ operation, input, watch: item.query.watch, watchSnapshot: item.query.watchSnapshot }), again).pipe(
    Stream.mapEffect(answer => Effect.map(Clock.currentTimeMillis, now => ({ answer, now }))),
    Stream.map(({ answer, now }) => {
      const rows = decodeRows(answer)
      return StatusRowsMessage.Listed({ rows: rows._tag === 'Some' ? rows.value : null, now })
    }),
  )
}

const detailOf = (row: StatusRow, now: number): string => (row.at === null ? row.detail : `${row.detail} ${TextKit.clock({ at: row.at, now })}`)

/** What a row leaves out or cuts short: its whole name, what its time counts from, what started it and the account it runs on. */
const tipOf = (row: StatusRow, now: number): string =>
  [
    row.title,
    detailOf(row, now),
    ...(row.since === null ? [] : [`Since ${TextKit.clock({ at: row.since, now })}`]),
    ...(row.parent === '' ? [] : [`Started by ${row.parent}`]),
    ...(row.account === '' ? [] : [row.account]),
  ].join(' · ')

const drawRow = (h: Html.H<typeof StatusRowsMessage.Type>, row: StatusRow, now: number) => {
  const { command } = row
  const box =
    command === null
      ? h.div
      : h.button
          .attr('type', 'button')
          .attr('data-list-row', '')
          .on('click', StatusRowsMessage.PressedRow({ command: command.command, input: command.input }))

  return box
    .class(styles.row)
    .attr('data-status-row', row.id)
    .attr('data-state', row.state)
    .attr('data-depth', String(Math.min(row.depth, 2)))
    .attr('data-tip', tipOf(row, now))
    .children(
      h.span.class(dots[row.state]).attr('aria-hidden', 'true'),
      h.span.class(classes(styles.title, truncate)).children(row.title),
      h.span.class(styles.age).children(row.since === null ? '' : TextKit.age({ now, at: row.since, style: 'row' })),
      h.span.class(styles.second).children(
        // One mark, the account's own: a route's second one would push the words of its row out of line.
        ...(row.model === '' ? [] : routeIcons(h, { model: row.model }).slice(0, 1)),
        h.span.class(classes(styles.detail, truncate)).children(detailOf(row, now)),
      ),
    )
}

/** One item's chip and its list, without the page around it. */
export const statusRowsComponent = (item: RowsItem) => {
  const triggerId = `status-item-${item.plugin}-${item.id}`

  return Html.component({ name: 'StatusRows', model: Model, message: StatusRowsMessage, events: IslandEvents })
    .make({
      init: $ => $.set({ text: null, open: false, list: 'reading', rows: { groups: [] }, now: 0, toggled: [] }),
      subscriptions: $ => [
        Subscription.make(
          'answers',
          Stream.map(StatusItemAnswers.of(item), ({ text }) => StatusRowsMessage.Answered({ text })),
        ),
        $.model.open && Subscription.make('rows', listed(item)),
      ],
      update: {
        Answered: ($, { text }) => $.evolve({ text: () => text }),
        // A read that fails keeps the rows a person looks at; the next one, seconds later, mends them.
        Listed: ($, { now, rows }) =>
          rows === null
            ? $.evolve({ list: list => (list === 'ready' ? list : 'failed') })
            : $.evolve({ list: () => 'ready' as const, rows: () => rows, now: () => now }),
        Opened: $ => $.evolve({ open: () => true }),
        Closed: $ => $.evolve({ open: () => false, list: () => 'reading' as const, toggled: () => [] }),
        ToggledGroup: ($, { group }) =>
          $.evolve({ toggled: toggled => (toggled.includes(group) ? toggled.filter(each => each !== group) : [...toggled, group]) }),
        PressedRow: ($, { command, input }) =>
          $.evolve({ open: () => false, list: () => 'reading' as const }).emit(IslandEvents.RunCommand({ command: command.replace(/^page\./u, ''), input })),
        PressedMore: $ =>
          item.command === undefined
            ? $
            : $.evolve({ open: () => false, list: () => 'reading' as const }).emit(
                IslandEvents.RunCommand({ command: item.command.command.replace(/^page\./u, ''), input: item.command.input }),
              ),
      },
      view: (h, model) => {
        if (model.text === null) return h.span([])
        const text = model.text
        const body = () => {
          if (model.list === 'reading' && model.rows.groups.length === 0) return h.p.class(styles.line).attr('role', 'status').children('Reading what runs…')
          if (model.list === 'failed')
            return h.p.class(styles.line).attr('role', 'status').children(`This list could not be read. Open ${item.rows.more} instead.`)
          if (model.rows.groups.length === 0) return h.p.class(styles.line).attr('role', 'status').children('Nothing works or waits now.')
          const long = isLong(model.rows)
          return h.div
            .class(styles.body)
            .attr('data-list', '')
            .children(
              ...model.rows.groups.map(group => {
                const folded = group.folded !== model.toggled.includes(group.id)
                const words = [group.title, h.span.class(styles.count).children(String(group.rows.length))]
                return h.div
                  .key(group.id)
                  .attr('role', 'group')
                  .attr('aria-label', group.title)
                  .attr('data-status-group', group.id)
                  .children(
                    group.folded || long
                      ? h.button
                          .attr('type', 'button')
                          .attr('data-list-row', '')
                          .class(classes(styles.heading, group.id === 'asks' ? styles.asksHeading : styles.quietHeading))
                          .attr('aria-expanded', String(!folded))
                          .attr('data-status-fold', group.id)
                          .on('click', StatusRowsMessage.ToggledGroup({ group: group.id }))
                          .children(
                            ...words,
                            h.span.class(classes(folded ? iconMasks.chevron : iconMasks.chevronDown, styles.chevron)).attr('aria-hidden', 'true'),
                          )
                      : h.div.class(classes(styles.heading, group.id === 'asks' ? styles.asksHeading : styles.quietHeading)).children(...words),
                    ...(folded ? [] : group.rows.map(row => h.div.key(row.id).children(drawRow(h, row, model.now)))),
                  )
              }),
            )
        }

        return Popover(h, {
          key: 'status-rows',
          props: {
            open: model.open,
            triggerId,
            side: 'top',
            align: 'start',
            sideOffset: 6,
            collisionPadding: 8,
            collisionAvoidance: { side: 'flip', align: 'shift', fallbackAxisSide: 'none' },
          },
          onEmit: { RequestedOpen: () => StatusRowsMessage.Opened(), RequestedClose: () => StatusRowsMessage.Closed(), Settled: () => undefined },
          view: popover => {
            const portal = popover.portal(h.dialog)
            const button = h.button
              .attr('type', 'button')
              .class(statusChip.chip, styles.item)
              .attr('id', triggerId)
              .attr('data-status-item', `${item.plugin}.${item.id}`)

            return h.span.children(
              popover.trigger({
                element: (item.tone === undefined ? button : button.attr('data-tone', item.tone)).children(text),
                openOnHover: true,
                closeDelay: 150,
              }),
              portal !== undefined &&
                model.open &&
                portal.children(
                  popover.backdrop(h.div.class(anchoredPanel.layer)),
                  popover.positioner(h.div).children(
                    popover
                      .popup(h.div.class(classes(anchoredPanel.popup, styles.popup)))
                      .attr('data-status-rows', `${item.plugin}.${item.id}`)
                      .attr('aria-label', item.title)
                      .attr('aria-busy', String(model.list === 'reading'))
                      .children(
                        h.span.class(anchoredPanel.handle).attr('aria-hidden', 'true'),
                        body(),
                        item.command !== undefined &&
                          h.button
                            .attr('type', 'button')
                            .class(styles.more)
                            .attr('data-status-more', '')
                            .on('click', StatusRowsMessage.PressedMore())
                            .children(
                              item.rows.more,
                              h.span.class(classes(styles.totals, truncate)).attr('data-status-totals', '').children(totalsOf(model.rows)),
                              h.span.class(classes(iconMasks.chevron, styles.chevron)).attr('aria-hidden', 'true'),
                            ),
                      ),
                  ),
                ),
            )
          },
        })
      },
    })
    .pipe(Component.provide([FocusedThread.layer], { local: true }))
}

/** The island the page registers for one declared item that lists rows. */
export const statusRowsIsland = (item: RowsItem) => ({ component: statusRowsComponent(item), events: IslandEvents }) satisfies IslandModule
