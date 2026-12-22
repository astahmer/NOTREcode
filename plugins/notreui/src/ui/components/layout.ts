import type { View } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { Button, Collapsible, CollapsibleEvents, Tabs, TabsEvents } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Coerce } from '../../lang/coerce.ts'
import type { BindingValue, Json, Value } from '../../lang/types.ts'
import type { Drawn, RenderContext, Renderers } from '../render-types.ts'
import { type Board, badge, boardOf, type Child, icon, isList, moveCard, peelOptions, titled, toneOf } from './content-rich.ts'

const { isBinding, isComponent, list, number, text, truthy, unbind } = Coerce

/**
 * The layout components, ported from `rune-betterui` `components.js` (MIT): Card, Section, Columns, Grid, Row, Group,
 * Header, Divider, Spacer, Tabs, Accordion/Panel, Disclosure and Kanban. One look (apps/web/DESIGN.md): flat, a single
 * token surface, hairlines between parts, no shadow; upstream's themes are dropped. Tabs, accordions and the board keep
 * their open item in presentation state, so they keep working on a locked card.
 */

const focusRing = { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' } as const
const hairlineAbove = { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' } as const

// Written out per column count: a computed one is not folded at build time and ships the whole CSS runtime with the page.
const gridBase = { display: 'grid', gap: 1.5, minWidth: 0 } as const

const styles = {
  card: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5, minWidth: 0, '& + &': { ...hairlineAbove, paddingTop: 1.5 } }),
  cardFramed: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    minWidth: 0,
    padding: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg',
  }),
  body: css.class({ display: 'flex', flexDirection: 'column', gap: 1.25, minWidth: 0 }),
  footer: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, ...hairlineAbove, paddingTop: 1.25, color: 'fg-muted', fontSize: 'xs' }),
  header: css.class({ display: 'flex', alignItems: 'flex-start', gap: 1, minWidth: 0 }),
  headerIcon: css.class({ display: 'inline-flex', flex: 'none', color: 'fg-muted', paddingTop: 0.25 }),
  headerText: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0, flex: '1 1 auto' }),
  title: css.class({ margin: 0, fontSize: 'base', fontWeight: 'medium', lineHeight: 'snug', color: 'fg', overflowWrap: 'anywhere' }),
  subtitle: css.class({ margin: 0, fontSize: 'sm', lineHeight: 'snug', color: 'fg-muted', overflowWrap: 'anywhere' }),
  headerBadge: css.class({ display: 'inline-flex', flex: 'none' }),
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }),
  sectionTitle: css.class({ margin: 0, fontSize: 'sm', fontWeight: 'medium', lineHeight: 'snug', color: 'fg' }),
  group: css.class({ display: 'flex', flexDirection: 'column', gap: 1.25, minWidth: 0 }),
  row: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, minWidth: 0 }),
  grid: [
    css.class(gridBase, { gridTemplateColumns: 'minmax(0, 1fr)' }),
    css.class(gridBase, { gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', phone: { gridTemplateColumns: 'minmax(0, 1fr)' } }),
    css.class(gridBase, { gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', phone: { gridTemplateColumns: 'minmax(0, 1fr)' } }),
    css.class(gridBase, { gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', phone: { gridTemplateColumns: 'minmax(0, 1fr)' } }),
  ] as const,
  gridTiles: [
    css.class(gridBase, { gridTemplateColumns: 'minmax(0, 1fr)' }),
    css.class(gridBase, { gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' }),
    css.class(gridBase, { gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', phone: { gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' } }),
    css.class(gridBase, { gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', phone: { gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' } }),
  ] as const,
  divider: css.class({ width: '100%', margin: 0, borderWidth: 0, ...hairlineAbove }),
  tabs: css.class({ display: 'flex', flexDirection: 'column', gap: 1.25, minWidth: 0 }),
  tabList: css.class({
    display: 'flex',
    alignItems: 'flex-end',
    gap: 2,
    minWidth: 0,
    overflowX: 'auto',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    scrollbarWidth: 'none',
  }),
  tab: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    flex: 'none',
    minHeight: '30px',
    padding: 0,
    $raw: { marginBottom: '-1px' },
    borderWidth: 0,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'transparent',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    _hover: { color: 'fg' },
    _focusVisible: focusRing,
    '&[aria-selected="true"]': { color: 'fg', borderBottomColor: 'fg' },
    phone: { minHeight: '44px' },
    touch: { minHeight: '44px' },
  }),
  tabPanel: css.class({ display: 'flex', flexDirection: 'column', gap: 1.25, minWidth: 0, _focusVisible: { outline: 'none' } }),
  accordion: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0, '& > * + *': hairlineAbove }),
  disclosure: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0 }),
  trigger: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    minHeight: '36px',
    paddingBlock: 0.75,
    paddingInline: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { color: 'fg' },
    _focusVisible: focusRing,
    phone: { minHeight: '44px' },
    touch: { minHeight: '44px' },
  }),
  chevron: css.class({ display: 'inline-flex', flex: 'none', color: 'fg-muted' }),
  chevronOpen: css.class({ display: 'inline-flex', flex: 'none', color: 'fg-muted', transform: 'rotate(90deg)' }),
  triggerText: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0, flex: '1 1 auto' }),
  triggerTitle: css.class({ fontWeight: 'medium', overflowWrap: 'anywhere' }),
  triggerSubtitle: css.class({ fontSize: 'xs', color: 'fg-muted' }),
  disclosurePanel: css.class({ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0, paddingBottom: 1.25, paddingLeft: 3 }),
  board: css.class({ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }),
  boardScroll: css.class({ display: 'flex', gap: 1.5, minWidth: 0, maxWidth: '100%', overflowX: 'auto', paddingBottom: 0.5 }),
  column: css.class({ display: 'flex', flexDirection: 'column', gap: 1, flex: '1 0 160px', minWidth: '160px' }),
  columnHead: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 1,
    minHeight: '24px',
    fontSize: 'sm',
    fontWeight: 'medium',
  }),
  columnCards: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75, margin: 0, padding: 0, listStyleType: 'none' }),
  boardCard: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    minHeight: '36px',
    paddingBlock: 0.5,
    paddingLeft: 1,
    paddingRight: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    fontSize: 'sm',
  }),
  boardCardText: css.class({ flex: '1 1 auto', minWidth: 0, overflowWrap: 'anywhere' }),
  move: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 'none',
    width: '28px',
    height: '28px',
    padding: 0,
    borderWidth: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: focusRing,
    _disabled: { opacity: 0.4, cursor: 'default', backgroundColor: 'transparent' },
    phone: { width: '44px', height: '44px' },
    touch: { width: '44px', height: '44px' },
  }),
  empty: css.class({ fontSize: 'xs', color: 'fg-muted', paddingBlock: 0.5 }),
}

/** Draws each argument as children, keyed by its index (`render(value, "2")`). */
const each = <M>(ctx: RenderContext<M>, values: ReadonlyArray<Value>, offset = 0): ReadonlyArray<Child<M>> =>
  values.flatMap((value, index) => ctx.render(value, String(index + offset)))

/** The items a layout takes: one list argument, or the arguments themselves. */
const itemsOf = (args: ReadonlyArray<Value>): ReadonlyArray<Value> => (args.length === 1 ? list(args[0]) : args)

// --- header and card ----------------------------------------------------------------------------------------------

const header = <M>(
  h: Html.H<M>,
  input: { readonly title: string | null; readonly subtitle: string | null; readonly icon?: Value | undefined; readonly badge?: string | null | undefined },
): View.Content<M> | null => {
  if (input.title === null && input.subtitle === null) return null
  const glyph = icon(h, input.icon)
  return h.header
    .class(styles.header)
    .children(
      glyph !== null && h.span.class(styles.headerIcon).children(glyph),
      h.div
        .class(styles.headerText)
        .children(
          input.title !== null && h.h3.class(styles.title).children(input.title),
          input.subtitle !== null && h.p.class(styles.subtitle).children(input.subtitle),
        ),
      input.badge !== null &&
        input.badge !== undefined &&
        input.badge !== '' &&
        h.span.class(styles.headerBadge).children(badge(h, input.badge, toneOf(input.badge) ?? 'neutral')),
    )
}

/**
 * `Card(title?, subtitle?, icon?, badge?, ...children, options?)`: the frame of every program. A trailing options map
 * (`{id, theme, card}`) is consumed: `theme` is dropped (one look), `card: true` draws the one hairline frame.
 */
const Card = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => {
  const { args: rest0, options } = peelOptions(args)
  const { title, subtitle, rest: afterTitle } = titled(rest0)
  let rest = afterTitle
  let glyph: Value | undefined
  let label: string | null = null
  if (rest.length > 1 && typeof rest[0] === 'string') {
    glyph = rest[0]
    rest = rest.slice(1)
  }
  if (rest.length > 1 && typeof rest[0] === 'string') {
    label = rest[0]
    rest = rest.slice(1)
  }
  const offset = rest0.length - rest.length
  const footer = options['footer']
  const footerNodes = footer === undefined ? [] : ctx.render(footer, 'footer')
  const { h } = ctx
  return h.section
    .class(truthy(options['card']) ? styles.cardFramed : styles.card)
    .attr('data-notreui-card', '')
    .attr('aria-label', title ?? undefined)
    .children(
      header(h, { title, subtitle, icon: glyph, badge: label }),
      h.div.class(styles.body).children(...each(ctx, rest, offset)),
      footerNodes.length > 0 && h.footer.class(styles.footer).children(...footerNodes),
    )
}

const Header = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => {
  const title = text(args[0])
  const subtitle = text(args[1])
  return header(ctx.h, { title: title === '' ? null : title, subtitle: subtitle === '' ? null : subtitle, icon: args[2], badge: text(args[3]) })
}

/** `Section(title?, subtitle?, ...children)`: a heading over its children, no frame. */
const Section = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => {
  const { h } = ctx
  const { title, subtitle, rest } = titled(args)
  return h.section
    .class(styles.section)
    .attr('aria-label', title ?? undefined)
    .children(
      title !== null && h.h4.class(styles.sectionTitle).children(title),
      subtitle !== null && h.p.class(styles.subtitle).children(subtitle),
      ...each(ctx, rest, args.length - rest.length),
    )
}

const Group = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => ctx.h.div.class(styles.group).children(...each(ctx, itemsOf(args)))

const Row = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => ctx.h.div.class(styles.row).children(...each(ctx, itemsOf(args)))

/** Up to four columns side by side; one column on a phone. */
const Columns = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => {
  const items = itemsOf(args).slice(0, 4)
  if (items.length === 0) return null
  return ctx.h.div
    .class(styles.grid[items.length - 1] ?? null)
    .children(...items.map((item, index) => ctx.h.div.class(styles.group).children(...ctx.render(item, String(index)))))
}

/** `Grid(items, cols = 2)`: tiles in 1–4 columns, at most two on a phone. */
const Grid = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => {
  const items = list(args[0])
  const columns = Math.min(4, Math.max(1, Math.round(args[1] === undefined ? 2 : number(args[1])) || 2))
  return ctx.h.div.class(styles.gridTiles[columns - 1] ?? null).children(...each(ctx, items))
}

const Divider = <M>(ctx: RenderContext<M>): Drawn<M> => ctx.h.hr.class(styles.divider)

const Spacer = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => {
  const size = Math.min(48, Math.max(2, args[0] === undefined ? 8 : number(args[0])))
  return ctx.h.div
    .attr('aria-hidden', 'true')
    .attr('data-notreui-spacer', '')
    .style({ height: `${String(size)}px`, flex: 'none' })
}

// --- tabs ---------------------------------------------------------------------------------------------------------

/**
 * `Tabs(labels, contents, $tab?)`: one content at a time. With a binding the pick is written through it, so the program
 * can read it; otherwise it stays in presentation state. A locked card keeps switching, locally.
 */
const TabsRenderer = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => {
  const { h } = ctx
  if (!Array.isArray(unbind(args[0]))) return null
  const labels = list(args[0]).map(label => text(label))
  if (labels.length === 0) return null
  const contents = list(args[1])
  const binding = isBinding(args[2]) ? args[2] : null
  const key = `${ctx.path}:tab`
  const local = ctx.ui(key)
  const bound = binding === null ? '' : text(binding.value)
  const picked =
    typeof local === 'string' && labels.includes(local) && (binding === null || ctx.locked) ? local : labels.includes(bound) ? bound : (labels[0] ?? '')
  const index = Math.max(0, labels.indexOf(picked))
  const select = (value: string): M => {
    const label = labels[Number(value)] ?? picked
    return binding !== null && !ctx.locked ? ctx.bind(binding, label) : ctx.setUi(key, label)
  }
  return Tabs(h, {
    key: `${ctx.path}:tabs`,
    props: { value: String(index), tabs: labels.map((_, at) => ({ value: String(at) })) },
    onEmit: { Selected: ({ value }) => select(value) },
    view: tabs =>
      tabs.root(h.div.class(styles.tabs)).children(
        tabs
          .list(h.div.class(styles.tabList))
          .attr('aria-label', 'Tabs')
          .children(...labels.map((label, at) => tabs.tab({ element: h.button.class(styles.tab), value: String(at) }).children(label))),
        tabs.panel({ element: h.div.class(styles.tabPanel), value: String(index) })?.children(...ctx.render(contents[index], String(index))),
      ),
  })
}

// --- disclosure and accordion -------------------------------------------------------------------------------------

const disclosure = <M>(
  ctx: RenderContext<M>,
  input: { readonly key: string; readonly title: string; readonly subtitle: string; readonly content: Value | undefined; readonly contentKey: string },
): View.Content<M> => {
  const { h } = ctx
  const open = ctx.ui(input.key) === true
  return Collapsible(h, {
    key: input.key,
    props: { open },
    onEmit: { Toggled: ({ open: next }) => ctx.setUi(input.key, next), Settled: () => undefined },
    view: c =>
      c.root(h.div.class(styles.disclosure).attr('data-notreui-disclosure', open ? 'open' : 'closed')).children(
        c
          .trigger(h.button.class(styles.trigger))
          .attr('aria-label', input.subtitle === '' ? input.title : `${input.title}, ${input.subtitle}`)
          .children(
            h.span.class(open ? styles.chevronOpen : styles.chevron).children(h.span.class(iconMasks.chevron).attr('aria-hidden', 'true')),
            h.span
              .class(styles.triggerText)
              .children(
                h.span.class(styles.triggerTitle).children(input.title),
                input.subtitle !== '' && h.span.class(styles.triggerSubtitle).children(input.subtitle),
              ),
          ),
        c.panel(h.div.class(styles.disclosurePanel))?.children(...ctx.render(input.content, input.contentKey)),
      ),
  })
}

/** `Disclosure(title, content, subtitle?)` (and `Panel`): a row that opens to show its content. */
const Disclosure = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => {
  const title = text(args[0])
  if (title === '') return null
  return disclosure(ctx, { key: `${ctx.path}:open`, title, subtitle: text(args[2]), content: args[1], contentKey: '1' })
}

/** `Accordion([Panel(title, content, subtitle?) | [title, content] | title])`: disclosures between hairlines. */
const Accordion = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => {
  const rows = itemsOf(args).flatMap((item, index) => {
    const parts: ReadonlyArray<Value> = isComponent(item) ? item.args : isList(item) ? item : [item]
    const title = text(parts[0])
    if (title === '') return []
    return [disclosure(ctx, { key: `${ctx.path}/${String(index)}:open`, title, subtitle: text(parts[2]), content: parts[1], contentKey: `${String(index)}/1` })]
  })
  if (rows.length === 0) return null
  return ctx.h.div.class(styles.accordion).children(...rows)
}

// --- kanban -------------------------------------------------------------------------------------------------------

const boardJson = (board: Board): Json => board.map(([title, cards]) => [title, [...cards]])

/**
 * `Kanban(board, $board?)` or `Kanban(title, board, $board?)`: columns of cards, each card moved left or right by its
 * buttons (upstream's drag and drop is not ported). The board is written through `$board` when bound, otherwise kept in
 * presentation state. The columns scroll sideways in their own box, so a phone never scrolls the page.
 */
const Kanban = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => {
  const { h } = ctx
  let rest = args
  let title: string | null = null
  if (typeof rest[0] === 'string') {
    title = rest[0]
    rest = rest.slice(1)
  }
  const binding: BindingValue | null = isBinding(rest[1]) ? rest[1] : isBinding(rest[0]) ? rest[0] : null
  const key = `${ctx.path}:board`
  const local = ctx.ui(key)
  const bound = binding === null ? [] : boardOf(binding.value)
  const board: Board = local !== undefined ? boardOf(local) : bound.length > 0 ? bound : boardOf(isBinding(rest[0]) ? null : rest[0])
  if (board.length === 0) return null
  const save = (next: Board): M => (binding !== null ? ctx.bind(binding, boardJson(next)) : ctx.setUi(key, boardJson(next)))
  const moveButton = (card: string, from: number, index: number, to: number, glyph: string) => {
    const target = board[to]
    return Button(h, { props: { type: 'button', disabled: ctx.locked || target === undefined }, onPress: save(moveCard(board, from, index, to)) })
      .class(styles.move)
      .attr('aria-label', target === undefined ? `Move ${card}` : `Move ${card} to ${target[0]}`)
      .children(h.span.class(glyph).attr('aria-hidden', 'true'))
  }
  return h.div.class(styles.board).children(
    title !== null && h.h4.class(styles.sectionTitle).children(title),
    h.div
      .class(styles.boardScroll)
      .attr('role', 'group')
      .attr('aria-label', title ?? 'Board')
      .children(
        ...board.map(([column, cards], from) =>
          h.section
            .class(styles.column)
            .attr('aria-label', column)
            .children(
              h.div.class(styles.columnHead).children(h.span.children(column), badge(h, String(cards.length), 'neutral')),
              cards.length === 0
                ? h.p.class(styles.empty).children('No cards')
                : h.ul.class(styles.columnCards).children(
                    ...cards.map((card, index) =>
                      h.li
                        .class(styles.boardCard)
                        .attr('data-notreui-board-card', card)
                        .children(
                          h.span.class(styles.boardCardText).children(card),
                          moveButton(card, from, index, from - 1, iconMasks.arrowLeft),
                          moveButton(card, from, index, from + 1, iconMasks.arrowRight),
                        ),
                    ),
                  ),
            ),
        ),
      ),
  )
}

export const layoutRenderers: Renderers = {
  Card,
  Header,
  Section,
  Group,
  Row,
  Columns,
  Grid,
  Divider,
  Spacer,
  Tabs: TabsRenderer,
  Accordion,
  Panel: Disclosure,
  Disclosure,
  Kanban,
}

/**
 * For a scene test, which runs no child's update: the kit children Tabs and disclosures draw through, keyed
 * `${path}:tabs` and `${path}:open` (`s.childEmit(layoutChildren.tabs, "root:tabs", layoutChildren.selected(1))`).
 */
export const layoutChildren = {
  tabs: Tabs,
  selected: (index: number) => TabsEvents.Selected({ value: String(index), activationDirection: 'none' }),
  disclosure: Collapsible,
  toggled: (open: boolean) => CollapsibleEvents.Toggled({ open, reason: 'trigger-press' }),
}
