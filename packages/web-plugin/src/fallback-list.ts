import { Mount, type View } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Combobox } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { classes, truncate } from '@notrecode/web-plugin/design'
import { dragPreviewRow } from '@notrecode/web-plugin/drag-preview'
import { chromeMasks } from '@notrecode/web-plugin/agent-glyphs'
import { gripGlyph } from '@notrecode/web-plugin/grip'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { BrandMarks } from '@notrecode/web-plugin/provider-icon'
import { DragRows, RowDrag, RowDrags, rowGrip } from '@notrecode/web-plugin/row-drag'
import { statusDot } from '@notrecode/web-plugin/status-dot'

/**
 * A model list with fallbacks, drawn once for every host that needs one: the agent editor's Models (Apple's preferred
 * networks, Requesty's fallback policy) and the title model setting. The first row runs, the next ones take over when the
 * one before cannot; a row reads as a number, a mark, its name, what holds it back now and who pays, and opening it shows
 * what changes it. A host that hands the list an `order` gets a grip on each row and the keys that move one: the rows are
 * then put in order by hand, and the list says where the row carried would land. Every message is the host's: the list is
 * handed the message each gesture sends, and the open row's fields are the host's own, so a host keeps its own controls
 * (the agent editor's account chip and runtime, the title setting's picker) instead of a copy of them.
 */

/** One model under the account that pays for it, as the add menu offers it; `value` is `account|model`. */
interface FallbackOffer {
  readonly value: string
  readonly model: string
  readonly account: string
}

export interface FallbackGroup {
  readonly key: string
  readonly title: string
  readonly rows: ReadonlyArray<FallbackOffer>
}

export class FallbackRoutes {
  /** `account|model`: what tells two rows of one model apart, and what the add menu leaves out. */
  static readonly value = (account: string, model: string) => `${account}|${model}`

  /**
   * Every model each paying account can call, one group per account in the main picker's order (providers as `models.list`
   * lists them, then each provider's accounts in their own order), so two accounts of one provider each offer the same
   * model and it can be a route twice. A provider no account pays for (a local server, a key in the environment) is its
   * own group. Every search word must land in the account name or the model id; a model already routed through that
   * account (`routed`, as `account|model`) is left out.
   */
  static readonly groups = (input: {
    readonly models: ReadonlyArray<{ readonly id: string; readonly provider: string }>
    readonly accounts: ReadonlyArray<{ readonly id: string; readonly name: string; readonly provider: string }>
    readonly routed: ReadonlyArray<string>
    readonly query: string
  }): ReadonlyArray<FallbackGroup> => {
    const terms = input.query
      .trim()
      .toLowerCase()
      .split(/\s+/u)
      .filter(term => term !== '')
    const providers = [...new Set(input.models.map(model => model.provider))]
    const routed = new Set(input.routed)
    return providers.flatMap(provider => {
      const models = input.models.filter(model => model.provider === provider)
      const payers = input.accounts.filter(account => account.provider === provider)
      const owners = payers.length === 0 ? [{ id: '', name: provider }] : payers
      return owners.flatMap(owner => {
        const rows = models
          .map(model => ({ value: FallbackRoutes.value(owner.id, model.id), model: model.id, account: owner.id }))
          .filter(row => !routed.has(row.value) && terms.every(term => `${owner.name} ${row.model}`.toLowerCase().includes(term)))
        return rows.length === 0 ? [] : [{ key: `${provider}:${owner.id}`, title: owner.name, rows }]
      })
    })
  }
}

const styles = {
  /** The rows as a list to read: hairlines and no frame, the name over who pays, its state at the end. */
  list: css.class({ width: '100%', margin: 0, padding: 0, listStyle: 'none', borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' }),
  row: css.class({
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    '&[data-open="true"]': { backgroundColor: 'bg-hover' },
  }),
  /** A row's line: its grip, when the host puts the rows in order, then the button that opens it. The hover covers both. */
  line: css.class({
    display: 'flex',
    alignItems: 'center',
    _hover: { backgroundColor: 'bg-hover' },
    // A phone's grip is wider than a pointer's, so the line keeps its mark's room beside the name.
    '&[data-grips="true"]': { phone: { paddingLeft: 0.75 } },
  }),
  head: css.class({
    display: 'grid',
    gridTemplateColumns: '16px 16px minmax(0, 1fr) auto 16px',
    alignItems: 'center',
    columnGap: 1.25,
    rowGap: 0.25,
    boxSizing: 'border-box',
    flex: '1',
    minWidth: 0,
    width: '100%',
    paddingBlock: 1,
    paddingInline: 0.5,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    textAlign: 'start',
    cursor: 'pointer',
    _focusVisible: { outline: '2px solid', outlineColor: 'focus', outlineOffset: '-2px' },
    phone: { paddingBlock: 1.5, paddingInline: 0 },
    '&[data-off="true"]': { color: 'fg-muted' },
  }),
  order: css.class({ alignSelf: 'baseline', color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums', textAlign: 'center' }),
  // The mark has its own column, so the name and who pays share one left edge, with a mark or without.
  mark: css.class({ gridColumn: '2', gridRow: '1', alignSelf: 'start', display: 'inline-flex', alignItems: 'center', height: '1lh' }),
  name: css.class({
    gridColumn: '3',
    gridRow: '1',
    alignSelf: 'baseline',
    minWidth: 0,
    fontWeight: 'medium',
    overflowWrap: 'anywhere',
    phone: { gridColumn: '3 / 5' },
    paneNarrow: { gridColumn: '3 / 5' },
  }),
  // Who pays is what tells two rows of one model apart, so it keeps the page's ink; what runs it stays quiet.
  payer: css.class({ gridColumn: '3 / 5', gridRow: '2', minWidth: 0, fontSize: 'sm' }),
  runner: css.class({ color: 'fg-muted' }),
  state: css.class({
    gridColumn: '4',
    gridRow: '1',
    alignSelf: 'baseline',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    color: 'fg-muted',
    fontSize: 'sm',
    whiteSpace: 'nowrap',
    '&[data-state="next"]': { color: 'fg' },
    '&[data-state="waits"]': { color: 'warning-ink' },
    phone: { gridColumn: '3 / 5', gridRow: '3' },
    paneNarrow: { gridColumn: '3 / 5', gridRow: '3' },
  }),
  chevron: css.class({
    gridColumn: '5',
    gridRow: '1 / 3',
    display: 'inline-flex',
    color: 'fg-subtle',
    phone: { gridRow: '1 / 4' },
    paneNarrow: { gridRow: '1 / 4' },
    '[aria-expanded="true"] > &': { transform: 'rotate(180deg)' },
  }),
  menu: css.class({ display: 'flex', flexDirection: 'column', width: '320px', maxHeight: 'min(360px, 60vh)', phone: { width: 'calc(100vw - 24px)' } }),
  search: css.class({
    boxSizing: 'border-box',
    flex: 'none',
    width: '100%',
    height: '32px',
    marginBottom: 0.5,
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    outline: 'none',
    _focusVisible: { borderColor: 'focus' },
    phone: { height: '44px', fontSize: 'lg' },
  }),
  offers: css.class({ display: 'flex', flexDirection: 'column', minHeight: 0, overflowY: 'auto' }),
  // An account's heading reads apart from its models: a rule above every group but the first, the name in medium weight.
  heading: css.class({
    marginTop: 0.5,
    paddingInline: 1.25,
    paddingTop: 1,
    paddingBottom: 0.5,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    color: 'fg-muted',
    fontSize: 'xs',
    fontWeight: 'semibold',
    '&:first-child': { marginTop: 0, paddingTop: 0.5, borderTopWidth: 0 },
  }),
  note: css.class({ margin: 0, paddingBlock: 0.75, color: 'fg-muted', fontSize: 'sm' }),
}

/** What a row says about itself beyond its model: who pays, what runs it, and what holds it back now. */
export interface FallbackRowView {
  readonly model: string
  readonly enabled: boolean
  /** "Any account", the account's name, or who pays it today. */
  readonly payer: string
  /** What runs it, when that is not the host's own loop; `''` leaves it out. */
  readonly runner: string
  /** What holds it back now, `state` one of `next`, `waits` or another host word; `null` says nothing. */
  readonly state: { readonly state: string; readonly text: string } | null
}

/** The attributes a host's tests read off the list; one set per host, so `data-agent-route` stays the editor's. */
interface FallbackListAttributes {
  readonly list: string
  readonly row: string
  readonly toggle: string
  readonly model: string
  readonly enabled: string
  readonly name: string
  readonly state: string
  readonly payer: string
}

export interface FallbackListInput<M, R = never> {
  /** The id of the element that names the list, for `aria-labelledby`; the host's own label, when it draws one. */
  readonly label?: string
  readonly attributes: FallbackListAttributes
  readonly rows: ReadonlyArray<FallbackRowView>
  readonly open: number | null
  readonly onToggleRow: (index: number) => M
  /** The panel the open row draws, the host's own fields. */
  readonly panel?: (index: number) => View.Children<M, R>
  /** The button's ref, so a host can put the focus back on its row after a move or a change of who pays. */
  readonly rowRef?: (index: number) => string
  /** The open row's panel, as `aria-controls` names it. */
  readonly panelId?: (index: number) => string
  readonly mark: (h: Html.H<M>, model: string) => View.Content<M, R> | null
  readonly chevron: (h: Html.H<M>) => View.Content<M, R>
  /** The rows put in order by hand; left out, the list has no grip and no keys for it. */
  readonly order?: {
    /** The attribute that marks a row's grip. */
    readonly grip: string
    /** The row carried and the place it hovers, or `null`; the host's own state. */
    readonly drag: { readonly from: number; readonly over: number } | null
    /** Whether the row at `from` may take the place `to`. */
    readonly canMove: (from: number, to: number) => boolean
    readonly onDrag: (drag: RowDrag) => M
    /** Alt with an arrow key on a row's own button. */
    readonly onStep: (index: number, delta: number) => M
  }
}

/**
 * The models in order, one row each: the number, the mark, the name, what holds it back now, who pays and a chevron;
 * opening a row shows the host's fields under it. A host that asks for an order gets a grip before each row, the row it
 * carries faded, the line where it would land, and Alt with an arrow key to move it from the keyboard.
 */
export const FallbackList = <M, R = never>(h: Html.H<M>, input: FallbackListInput<M, R>): View.Content<M, R> => {
  const order = input.order
  // One row has no order to change: no grip, no keys, and the line was never needed.
  const stepping = order === undefined || input.rows.length < 2 ? null : order
  const drag = stepping?.drag ?? null
  const list = h.ol
    // Keyed: a save redraws the rows it re-read, and the list keeps its element, its drag and the focus in it.
    .key('fallback-list')
    .attr('aria-labelledby', input.label)
    .attr(input.attributes.list, '')
    .class(styles.list)
    .children(
      ...input.rows.map((row, index) => {
        const open = input.open === index
        const panelId = input.panelId?.(index)
        const carried = drag !== null && drag.from === index
        const button = h.button
          .attr('type', 'button')
          .attr('aria-expanded', String(open))
          .attr('aria-controls', open ? panelId : undefined)
          .attr(input.attributes.toggle, String(index))
          .attr('data-off', String(!row.enabled))
          .class(styles.head)
          .on('click', input.onToggleRow(index))
        const clicked = input.rowRef === undefined ? button : button.ref(Html.ref(input.rowRef(index), 'button'))
        // The row's own arrow keys: a keyboard moves a model without opening it, and a place it may not take is left alone.
        const keys =
          stepping === null
            ? clicked
            : clicked.attr('aria-keyshortcuts', 'Alt+ArrowUp Alt+ArrowDown').on(
                'keydown',
                ({ key, alt }) => {
                  if (!alt) return undefined
                  if (key === 'ArrowUp') return stepping.canMove(index, index - 1) ? stepping.onStep(index, -1) : undefined
                  if (key === 'ArrowDown') return stepping.canMove(index, index + 1) ? stepping.onStep(index, 1) : undefined

                  return undefined
                },
                { preventDefault: true },
              )
        const head = keys.children(
          h.span.class(styles.order).children(String(index + 1)),
          h.span.class(styles.mark).children(input.mark(h, row.model)),
          h.span.class(styles.name).attr(input.attributes.name, String(index)).attr('data-tip', row.model).children(shortModel(row.model)),
          row.state === null
            ? []
            : h.span
                .attr(input.attributes.state, String(index))
                .attr('data-state', row.state.state)
                .class(styles.state)
                .children(row.state.state === 'next' ? h.span.attr('aria-hidden', 'true').class(statusDot.accent) : [], row.state.text),
          // An open row names both in its fields.
          open
            ? []
            : h.span
                .attr(input.attributes.payer, String(index))
                .class(styles.payer)
                .children(row.payer, row.runner === '' ? [] : h.span.class(styles.runner).children(`, runs in ${row.runner}`)),
          h.span.class(styles.chevron).children(input.chevron(h)),
        )
        return (
          h.li
            // By place: changing who pays keeps the row, its open menu and the focus in it.
            .key(`route-${String(index)}`)
            .attr(input.attributes.row, String(index))
            .attr(input.attributes.model, row.model)
            .attr(input.attributes.enabled, String(row.enabled))
            .attr('data-open', String(open))
            .attr('data-dragging', carried ? '' : undefined)
            // The line shows only where the row could land: a host may refuse a place its own rules keep free.
            .attr(
              'data-drop-edge',
              drag === null || !stepping?.canMove(drag.from, drag.over) ? undefined : RowDrags.edge({ from: drag.from, over: drag.over, row: index }),
            )
            .class(stepping === null ? styles.row : classes(styles.row, dragPreviewRow))
            .children(
              h.div
                .class(styles.line)
                .attr('data-grips', stepping === null ? undefined : 'true')
                .children(
                  stepping === null
                    ? []
                    : h.span
                        .class(rowGrip)
                        .attr(stepping.grip, String(index))
                        .attr('data-tip', 'Drag to reorder')
                        .attr('aria-hidden', 'true')
                        .children(h.span.class(gripGlyph)),
                  head,
                ),
              open && input.panel !== undefined ? input.panel(index) : [],
            )
        )
      }),
    )

  // The drag of the rows themselves: a press on a grip, a move, a drop or an Escape.
  return stepping === null ? list : list.onMount(DragRows({ row: input.attributes.row, grip: stepping.grip }).pipe(Mount.map(drag => stepping.onDrag(drag))))
}

/** The small down chevron a row shows, and a field-shaped trigger after the model it shows. */
export const chevronDown = <M>(h: Html.H<M>): View.Content<M> => h.span.attr('aria-hidden', 'true').class(chromeMasks.down)

/** `provider/model` as a row reads it: the heading above it already names the account, and so the provider. */
const shortModel = (id: string) => id.slice(id.indexOf('/') + 1)

/** The mark a model carries, or nothing when the brand has no mark. */
export const modelMark = <M>(h: Html.H<M>, model: string): View.Content<M> | null => {
  const brand = BrandMarks.of({ provider: model.split('/')[0] ?? '', model, kind: 'api' })

  return brand === null ? null : BrandMarks.mark(h, { brand, size: 'md' })
}

interface FallbackMenuAttributes {
  /** The document reads an argument's `data-agent-action` on its page, so the host names its own. */
  readonly action: string
  readonly popup: string
  readonly search: string
  readonly group: string
  readonly option: string
  readonly empty: string
}

export interface FallbackMenuInput<M> {
  /** Names the combobox and its search field for the page. */
  readonly id: string
  readonly open: boolean
  readonly query: string
  readonly groups: ReadonlyArray<FallbackGroup>
  /** The `account|model` row picked now, or `null`. */
  readonly value: string | null
  /** The button that opens it, as the host draws it (an action that adds, or a field showing the model picked now). */
  readonly trigger: View.Children<M, never>
  /** The attributes the host's own page and tests read off the menu; one set per host. */
  readonly attributes: FallbackMenuAttributes
  /** What the trigger names itself in that attribute: the host's own action, e.g. `add-model`. */
  readonly actionName: string
  /** The label a field-shaped trigger announces, when it shows the model picked now. */
  readonly triggerLabel?: string
  readonly triggerClass?: string
  readonly onPick: (row: FallbackOffer) => M | undefined
  readonly onQuery: (value: string) => M | undefined
  readonly onOpen: (open: boolean) => M | undefined
}

/**
 * Every model by the account that pays for it, searchable: what adds a fallback and what changes a row's model.
 */
export const FallbackMenu = <M>(h: Html.H<M>, input: FallbackMenuInput<M>): View.Content<M> => {
  const offered = input.groups.flatMap(group => group.rows)
  const items = offered.map(row => ({ value: row.value, label: row.model }))
  return Combobox(h, {
    key: input.id,
    props: {
      open: input.open,
      inputValue: input.query,
      items,
      filteredItems: items,
      value: input.value,
      inputInPopup: true,
      autoHighlight: true,
      id: input.id,
      side: 'bottom',
      align: 'start',
      sideOffset: 4,
    },
    onEmit: {
      Picked: ({ value }) => {
        const row = offered.find(each => each.value === value)
        return row === undefined ? undefined : input.onPick(row)
      },
      RequestedInputValue: ({ inputValue, reason }) => (reason === 'input-change' ? input.onQuery(inputValue) : undefined),
      RequestedOpen: () => input.onOpen(true),
      RequestedClose: ({ reason }) => (reason === 'none' ? undefined : input.onOpen(false)),
      Highlighted: () => undefined,
      Settled: () => undefined,
    },
    view: combobox =>
      h.span.children(
        combobox
          .trigger(h.button)
          .attr('type', 'button')
          .attr(input.attributes.action, input.actionName)
          .attr('aria-label', input.triggerLabel)
          .class(input.triggerClass ?? buttonClasses.ghostSm)
          .children(input.trigger),
        combobox.positioner(h.div.class(headerChip.positioner)).children(
          combobox
            .popup(h.div.class(classes(headerChip.popup, styles.menu)))
            .attr(input.attributes.popup, '')
            .children(
              combobox
                .input(h.input)
                .attr('id', `${input.id}-search`)
                .attr('aria-label', 'Search models and accounts')
                .attr('placeholder', 'Search models…')
                .attr('autocomplete', 'off')
                .attr('spellcheck', 'false')
                .attr(input.attributes.search, '')
                .class(styles.search),
              combobox.list(h.div.class(styles.offers)).children(
                ...input.groups.flatMap(group => [
                  h.div.class(styles.heading).attr('aria-hidden', 'true').attr(input.attributes.group, group.key).children(group.title),
                  ...group.rows.map(row =>
                    combobox
                      .item({ element: h.div, value: row.value })
                      .class(headerChip.entry)
                      .attr(input.attributes.option, row.value)
                      .attr('aria-label', `${row.model}, ${group.title}`)
                      // The heading names the account and so the provider: the row keeps the model's own name.
                      .children(h.span.class(truncate).children(shortModel(row.model))),
                  ),
                ]),
              ),
              offered.length === 0 && h.p.class(styles.note).attr(input.attributes.empty, '').children('No model matches.'),
            ),
        ),
      ),
  })
}

/** What an open row's buttons send; the host's own message for each. */
export interface FallbackRowActions<M> {
  readonly moveUp: M
  readonly moveDown: M
  readonly canMoveUp: boolean
  readonly canMoveDown: boolean
  /** Whether the row may run now: the button says what pressing it does. */
  readonly enabled?: boolean
  readonly toggleEnabled?: M
  readonly remove: M
}

/** Move, switch and remove, in a row's panel: the same three shapes under every list. */
export const FallbackRowButtons = <M>(
  h: Html.H<M>,
  input: FallbackRowActions<M> & { readonly attributes?: { readonly move?: string; readonly switch?: string; readonly remove?: string } },
): View.Children<M, never> => {
  const attrs = input.attributes ?? {}
  const move = (direction: 'up' | 'down', label: string, move: M, allowed: boolean) =>
    h.button
      .attr('type', 'button')
      .attr(`data-row-${direction}`, '')
      .attr('aria-label', `Move ${direction}`)
      .attr('disabled', allowed ? undefined : '')
      .class(buttonClasses.secondarySm)
      .on('click', move)
      .children(label)
  return [
    h.div.class(actions).children(
      move('up', 'Up', input.moveUp, input.canMoveUp),
      move('down', 'Down', input.moveDown, input.canMoveDown),
      input.toggleEnabled === undefined
        ? []
        : h.button
            .attr('type', 'button')
            .attr(attrs.switch ?? 'data-row-switch', '')
            .class(buttonClasses.secondarySm)
            .on('click', input.toggleEnabled)
            .children(input.enabled === false ? 'Switch on' : 'Switch off'),
      h.button
        .attr('type', 'button')
        .attr(attrs.remove ?? 'data-row-remove', '')
        .class(classes(buttonClasses.dangerGhost, removeStyle))
        .on('click', input.remove)
        .children('Remove'),
    ),
  ]
}

const actions = css.class({ display: 'flex', flexWrap: 'wrap', gap: 1, paddingTop: 0.5, paddingBottom: 1 })
const removeStyle = css.class({ marginLeft: 'auto' })
