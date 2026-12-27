import type { View } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { type DragPreview, type DropEdge, DragPreviews, dragPreviewRow } from '@notrecode/web-plugin/drag-preview'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { grabHandle, gripGlyph } from '@notrecode/web-plugin/grip'
import { switchControl } from '@notrecode/web-plugin/switch'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { AccountNames } from '../account-names.ts'
import { MistralCredit } from '../mistral-credit.ts'
import { QuotaLanes } from '../quota-lanes.ts'
import { QuotaSummary } from '../quota-summary.ts'
import type { AccountKind, AccountView, QuotaWindow } from '../contracts.ts'
import { panelGlyphs } from './panel-styles.ts'
import { AccountParts } from './parts.ts'
import { QuotaWindowView } from './quota-window.ts'

/**
 * The AI accounts list (owner 2026-12-11: the cards were cramped, the resets wrapped and the person scrolled to compare
 * 15 accounts): the whole width, one group per provider in routing order, and inside a group one row per account with a
 * column per quota window the provider reports, so Session sits under Session and Weekly under Weekly (Datadog's
 * monitor status cells, Linear's grouped list, Cloudflare's resource table). A row opens the account's detail in place.
 */

const styles = {
  groups: css.class({ display: 'flex', flexDirection: 'column', gap: 2, margin: 0, padding: 0, listStyle: 'none' }),
  group: css.class({
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg',
    overflow: 'hidden',
  }),
  // One template for the head and every row of a group: the window columns depend on the provider, so the row names
  // them in `--account-columns`; a narrow pane puts the name and the switch on one line and the windows under them.
  // Each grid's narrow layout lives in its own class: two atomic classes setting one property do not say which wins.
  rowGrid: css.class({
    display: 'grid',
    gridTemplateColumns: 'var(--account-columns)',
    alignItems: 'center',
    columnGap: 2,
    paddingInline: 1.5,
    paneCompact: { gridTemplateColumns: 'minmax(0, 1fr) auto auto', columnGap: 1 },
  }),
  // The head names the window columns; on a narrow pane its labels sit over the windows' own line.
  headGrid: css.class({
    display: 'grid',
    gridTemplateColumns: 'var(--account-columns)',
    alignItems: 'center',
    columnGap: 2,
    rowGap: 0.5,
    paddingInline: 1.5,
    paddingBlock: 0.75,
    paneCompact: { gridTemplateColumns: 'var(--account-windows)', columnGap: 1.5 },
  }),
  windows: css.class({
    display: 'contents',
    paneCompact: { display: 'grid', order: 1, gridColumn: '1 / -1', gridTemplateColumns: 'var(--account-windows)', columnGap: 1.5 },
  }),
  head: css.class({
    backgroundColor: 'bg-muted',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    color: 'fg-muted',
    fontSize: '3xs',
    fontWeight: 'medium',
    whiteSpace: 'nowrap',
    phone: { fontSize: '2xs' },
  }),
  headName: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.75,
    minWidth: 0,
    color: 'fg',
    fontSize: 'xs',
    fontWeight: 'semibold',
    paneCompact: { gridColumn: '1 / -1' },
  }),
  headCount: css.class({ color: 'fg-muted', fontWeight: 'normal', fontVariantNumeric: 'tabular-nums' }),
  headLabel: css.class({ overflow: 'hidden', textOverflow: 'ellipsis' }),
  rows: css.class({ margin: 0, padding: 0, listStyle: 'none' }),
  row: css.class({
    minHeight: '48px',
    paddingBlock: 0.75,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    cursor: 'grab',
    _hover: { backgroundColor: 'bg-hover' },
    _active: { cursor: 'grabbing' },
    '&[data-disabled] [data-dim]': { opacity: 0.5 },
    // A phone stacks the windows under the name: two lines, never a sideways scroll.
    paneCompact: { rowGap: 0.75 },
  }),
  nameCell: css.class({ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0 }),
  // The name opens the account: the row's one link-like target, so the switch and the menu stay their own controls.
  open: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minWidth: 0,
    minHeight: '32px',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px', borderRadius: 'sm' },
    '& > span:last-child': { minWidth: 0 },
    phone: { minHeight: '44px' },
  }),
  nameLine: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0 }),
  name: css.class({ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 'sm', fontWeight: 'medium' }),
  meta: css.class({ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'fg-muted', fontSize: '3xs', phone: { fontSize: '2xs' } }),
  // An account that read nothing says why across the window columns (`--account-span`), or the whole line when narrow.
  empty: css.class({
    gridColumn: 'var(--account-span)',
    color: 'fg-muted',
    fontSize: 'xs',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    paneCompact: { gridColumn: '1 / -1' },
  }),
  // A count of units says more than a percent (`75% · 5,234 left`, `1,766 of 7,000 used`): it runs on into a column its group leaves empty.
  wide: css.class({ gridColumn: 'span 2', minWidth: 0, paneCompact: { gridColumn: 'auto' } }),
  none: css.class({ color: 'fg-subtle', fontSize: 'xs' }),
  // A signed-out account's own line under its windows: how old they are, and the way to read them again.
  signedOut: css.class({
    order: 1,
    gridColumn: '2 / -1',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 1,
    minWidth: 0,
    color: 'fg-muted',
    fontSize: 'xs',
    paneCompact: { gridColumn: '1 / -1' },
  }),
  // The state and the tools keep the last two columns, however many windows the row fills before them.
  state: css.class({
    gridColumn: '-3',
    justifySelf: 'end',
    fontSize: '3xs',
    fontWeight: 'medium',
    whiteSpace: 'nowrap',
    color: 'fg-muted',
    '&[data-health="limited"]': { color: 'danger-ink' },
    '&[data-health="down"]': { color: 'danger-ink' },
    phone: { fontSize: '2xs' },
    // A narrow pane gives the name the space: the words fold to a dot in their tone, kept as its label and title.
    paneCompact: {
      '&:not(:empty)': {
        width: '8px',
        height: '8px',
        overflow: 'hidden',
        borderRadius: 'full',
        backgroundColor: 'currentColor',
        textIndent: '100%',
      },
    },
  }),
  tools: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 0.5, gridColumn: '-2' }),
  menu: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    height: '28px',
    padding: 0,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-active', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    phone: { width: '44px', height: '44px' },
    touch: { width: '44px', height: '44px' },
  }),
}

/** The kinds in DSH's order, so a group stays where it was when an account of another provider is added. */
const kindOrder: ReadonlyArray<AccountKind> = ['claude', 'codex', 'opencode', 'copilot', 'vibe', 'antigravity', 'api']

const kindNames = {
  claude: 'Claude',
  codex: 'Codex',
  opencode: 'OpenCode',
  copilot: 'GitHub Copilot',
  vibe: 'Mistral',
  antigravity: 'Google Antigravity',
  api: 'API keys',
} satisfies Record<AccountKind, string>

/** At most this many window columns: a provider with more (Claude's per-model weeks) keeps its most binding ones. */
const maxColumns = 3

/** A group's columns: every window id its accounts report, plan windows first, as their first reading names them. */
const columnsOf = (views: ReadonlyArray<AccountView>) => {
  const seen = new Map<string, QuotaWindow>()
  for (const view of views) for (const window of view.quota?.windows ?? []) if (!seen.has(window.id)) seen.set(window.id, window)
  const rank = (window: QuotaWindow) => ['session', 'weekly', 'monthly', 'model', 'other'].indexOf(window.kind)
  return [...seen.values()].toSorted((left, right) => rank(left) - rank(right)).slice(0, maxColumns)
}

/** The grid of a group: the name, a column per window, the state, then the switch and the menu. */
const template = (columns: number) => `minmax(180px, 1.2fr) repeat(${columns}, minmax(112px, 1fr)) 96px 64px`

/** A narrow pane: the windows on their own line under the name, side by side. */
const compactTemplate = (columns: number) => (columns === 0 ? 'minmax(0, 1fr)' : `repeat(${columns}, minmax(0, 1fr))`)

interface ListInput<M> {
  readonly views: ReadonlyArray<AccountView>
  readonly now: number
  readonly onOpen: (account: string) => M
  readonly onToggle: (account: string, enabled: boolean) => M
  /** Let threads use one lane of an account shown as two cards, or keep them off it. */
  readonly onLane: (account: string, lane: string, enabled: boolean) => M
  readonly onMenu: (account: string, at: { readonly x: number; readonly y: number }) => M
  /** Put `account` in front of `before` in its kind, or at the end when `before` is null: a drop. */
  readonly onPlace: (account: string, before: string | null) => M
  /** One place earlier or later in its kind: Alt+↑/↓. */
  readonly onStep: (account: string, direction: 'earlier' | 'later') => M
  /** Sign in again: where the account's sign-in line is. */
  readonly onSignIn: M
  /** The account a row drag carries, or empty. */
  readonly drag: DragPreview
  readonly onDrag: (account: string) => M
  readonly onDragOver: (account: string, edge: DropEdge) => M
  readonly onDragLeave: (account: string) => M
  readonly onDragEnd: M
  /**
   * The group's second line, the models this provider allows (`provider-models-row.ts`): the page keeps that row's own
   * state, so the list stays a list of accounts and knows nothing of a list of models.
   */
  readonly providerRow: (kind: AccountKind) => View.Input<M>
}

/** What a dragged row carries, per kind: a row drops only among the accounts of its own kind. */
const dragTypeOf = (kind: AccountKind) => `application/x-notrecode-account-${kind}`

/** One card of the list: an account, or one of its lanes when the person asked for a card each. */
interface Card {
  readonly view: AccountView
  readonly lane: string | null
}

const cardsOf = (view: AccountView): ReadonlyArray<Card> =>
  MistralCredit.bills(view.account) && view.account.cards === 'two'
    ? QuotaLanes.declaredLanes(view.account).map(lane => ({ view: laneView(view, lane), lane }))
    : [{ view, lane: null }]

/** What one lane's card reads: its own windows, and a spend only when it is this lane's. */
const laneView = (view: AccountView, lane: string): AccountView => {
  if (view.quota === null) return view
  const windows = view.quota.windows.filter(window => {
    const lanes = QuotaLanes.lanesOf(window)
    return lanes.length === 0 || lanes.some(gate => QuotaLanes.covers(gate, lane))
  })
  const { limitedRoutes, ...quota } = view.quota
  const limited = (limitedRoutes ?? []).filter(gate => QuotaLanes.covers(gate, lane))
  return { ...view, quota: { ...quota, windows, ...(limited.length === 0 ? {} : { limitedRoutes: limited }) } }
}

/** The lanes a person keeps threads off, by name: what a card for the whole account says beside its name. */
const lanesOff = (account: AccountView['account']) =>
  MistralCredit.bills(account) ? QuotaLanes.declaredLanes(account).filter(lane => MistralCredit.laneIsOff(account, lane)) : []

const row = <M>(
  h: Html.Tags<M>,
  { view, lane }: Card,
  peers: ReadonlyArray<AccountView>,
  columns: ReadonlyArray<QuotaWindow>,
  width: number,
  input: ListInput<M>,
) => {
  const account = view.account
  const dragType = dragTypeOf(account.kind)
  const key = lane === null ? account.id : `${account.id}:${lane}`
  const title = lane === null ? account.displayName : `${account.displayName} · ${QuotaLanes.laneName(lane)}`
  // A lane of an account that is off is off with it: the switch turns the account on first.
  const laneSwitch = account.enabled ? lane : null
  const on = account.enabled && (lane === null || !MistralCredit.laneIsOff(account, lane))
  const at = peers.findIndex(peer => peer.account.id === account.id)
  const status = AccountParts.accountStatus(view)
  const windows = view.quota?.windows ?? []
  const plan = view.quota?.plan ?? view.auth?.plan
  const off = lane === null && account.enabled ? lanesOff(account).map(QuotaLanes.laneName) : []
  const meta = [off.length === 0 ? null : `${off.join(' and ')} off`, plan === undefined ? null : AccountParts.planLabel(plan), status.identity]
    .filter(part => part !== null)
    .join(' · ')
  // What the row says beside its windows: only what is not already in them (a healthy account says nothing, and a spent
  // one whose column reads Spent does not say Limit reached again).
  const spentShown = windows.some(window => columns.some(column => column.id === window.id) && QuotaSummary.isSpent(window, input.now))
  const stateWords = !on ? 'Off' : status.health === 'healthy' || (status.health === 'limited' && spentShown) ? '' : status.label
  const name = h.button
    .attr('type', 'button')
    .attr('data-account-open', account.id)
    .attr('aria-label', `Open ${title}`)
    .class(styles.open)
    .on('click', input.onOpen(account.id))
    .children(
      AccountParts.providerMark(h, { kind: account.kind, provider: account.provider, size: 'glyph', label: AccountNames.product(account) }),
      h.span.class(styles.nameLine).children(h.span.class(styles.name).children(title), h.span.class(styles.meta).children(meta)),
    )
  // A signed-out account says so once, at the row's end; an account that read nothing else says why across its columns.
  const cells =
    windows.length === 0
      ? [
          h.span
            .key('none')
            .class(styles.empty)
            .attr('data-dim', '')
            .children(status.health === 'down' ? '' : (status.detail ?? 'No quota reading yet')),
        ]
      : columns.map(column => {
          const window = windows.find(each => each.id === column.id)
          // The other card holds this column: nothing is missing here.
          if (window === undefined && lane !== null && !QuotaLanes.lanesOf(column).some(gate => QuotaLanes.covers(gate, lane)))
            return h.span.key(column.id).attr('data-window-elsewhere', column.id)
          return window === undefined
            ? h.span
                .key(column.id)
                .class(styles.none)
                .attr('data-dim', '')
                .attr('data-window-unreported', column.id)
                .attr('data-tip', `${account.displayName}'s last reading names no ${QuotaWindowView.labelOf(column)} limit`)
                .children('Not reported')
            : h.div
                .key(column.id)
                .class(columns.length === 1 && width > 1 && QuotaWindowView.unitsOf(window) !== undefined ? styles.wide : '')
                .attr('data-dim', '')
                .children(QuotaWindowView.cell(h, { maximums: account.maximums, window, now: input.now }))
        })
  // A key has no sign-in to renew: its card in Settings names the secret instead.
  const signedOut =
    status.health !== 'down' || account.kind === 'api'
      ? null
      : h.div
          .key('signed-out')
          .class(styles.signedOut)
          .children(
            h.span
              .attr('data-part', 'account-old-reading')
              .children(
                windows.length === 0 || view.quota?.checkedAt == null
                  ? 'No quota reading yet'
                  : `Old reading, from ${TextKit.age({ now: input.now, at: view.quota.checkedAt, style: 'detail' })}`,
              ),
            h.button
              .attr('type', 'button')
              .attr('data-sign-in-again', account.id)
              .attr('aria-label', `Sign in to ${account.displayName} again`)
              .class(buttonClasses.secondarySm)
              .on('click', input.onSignIn)
              .children('Sign in again'),
          )
  const tip = (status.health === 'down' ? status.detail : undefined) ?? (stateWords === '' ? undefined : stateWords)
  const state = h.span
    .class(styles.state)
    .attr('data-health', on ? status.health : 'off')
    .attr('data-part', 'account-state')
    .attr('data-tip', tip)
    .attr('role', stateWords === '' ? undefined : 'img')
    .attr('aria-label', stateWords === '' ? undefined : stateWords)
    .children(stateWords)
  const tools = h.div.class(styles.tools).children(
    switchControl(h, {
      id: `account-shown-${key}`,
      label: `Turn ${on ? 'off' : 'on'} ${laneSwitch === null ? account.displayName : title}`,
      checked: on,
      onToggle: laneSwitch === null ? input.onToggle(account.id, !account.enabled) : input.onLane(account.id, laneSwitch, !on),
      showLabel: false,
      size: 'small',
    })
      .attr('data-account-enable', key)
      .attr('data-tip', on ? 'On · used for model routing' : 'Off · not used for model routing'),
    h.button
      .attr('type', 'button')
      .attr('aria-label', 'Account actions')
      .attr('aria-haspopup', 'menu')
      .attr('data-account-menu', account.id)
      .class(styles.menu)
      .on('click', ({ x, y }) => input.onMenu(account.id, { x, y }))
      .children(h.span.class(panelGlyphs.more).attr('aria-hidden', 'true')),
  )
  return h.li
    .key(key)
    .class(styles.rowGrid, styles.row, dragPreviewRow)
    .attr('data-account-row', account.id)
    .attr('data-account-lane', lane ?? undefined)
    .attr('data-disabled', on ? undefined : '')
    .attr('aria-keyshortcuts', 'Alt+ArrowUp Alt+ArrowDown')
    .attr('data-dragging', DragPreviews.draggingAttr(input.drag, account.id))
    .attr('data-drop-edge', DragPreviews.dropEdgeAttr(input.drag, account.id))
    .draggable({ [dragType]: account.id }, { effectAllowed: 'move' })
    .on('dragstart', () => input.onDrag(account.id))
    .on('dragend', () => input.onDragEnd)
    .dropTarget({ accepts: [dragType], dropEffect: 'move' })
    .on('dragover', ({ y, height }) => input.onDragOver(account.id, DragPreviews.edgeAt({ y, height })))
    .on('dragleave', () => input.onDragLeave(account.id))
    .on('drop', ({ data, y, height }) => {
      // The landing queue's halves: the upper half drops in front of this row, the lower half behind it.
      const dragged = data[dragType] ?? ''
      if (dragged === '' || dragged === account.id) return undefined
      const rest = peers.filter(peer => peer.account.id !== dragged)
      const behind = rest[rest.findIndex(peer => peer.account.id === account.id) + 1]?.account.id ?? null
      return input.onPlace(dragged, DragPreviews.edgeAt({ y, height }) === 'before' ? account.id : behind)
    })
    .on(
      'keydown',
      ({ key, alt, editable }) => {
        if (!alt || editable) return undefined
        if (key === 'ArrowUp' && at > 0) return input.onStep(account.id, 'earlier')
        if (key === 'ArrowDown' && at < peers.length - 1) return input.onStep(account.id, 'later')
        return undefined
      },
      { preventDefault: true },
    )
    .style({
      '--account-columns': template(width),
      '--account-windows': compactTemplate(windows.length === 0 ? 0 : columns.length),
      '--account-span': `2 / span ${width}`,
    })
    .children(
      h.div.class(styles.nameCell).children(h.span.class(gripGlyph, grabHandle).attr('data-account-grip', account.id).attr('aria-hidden', 'true'), name),
      h.div
        .class(styles.windows)
        .attr('data-part', 'account-windows')
        .children(...cells, signedOut),
      state,
      tools,
    )
}

/** Every account, grouped by provider in routing order (`accounts.list` answers them by priority). */
const list = <M>(h: Html.Tags<M>, input: ListInput<M>) => {
  const kinds = kindOrder.filter(kind => input.views.some(view => view.account.kind === kind))
  // Every group lays out as many window columns as the widest one, so Session sits under Session down the whole page.
  const width = Math.max(1, ...kinds.map(kind => columnsOf(input.views.filter(view => view.account.kind === kind)).length))
  return h.ul
    .class(styles.groups)
    .attr('data-part', 'account-groups')
    .children(
      ...kinds.map(kind => {
        const views = input.views.filter(view => view.account.kind === kind)
        const columns = columnsOf(views)
        return h.li
          .key(kind)
          .class(styles.group)
          .attr('data-account-group', kind)
          .children(
            h.div
              .class(styles.headGrid, styles.head)
              .attr('aria-hidden', 'true')
              .style({ '--account-columns': template(width), '--account-windows': compactTemplate(columns.length) })
              .children(
                h.span
                  .class(styles.headName)
                  .children(
                    AccountParts.providerMark(h, { kind, size: 'glyph', label: kindNames[kind] }),
                    kindNames[kind],
                    h.span.class(styles.headCount).children(String(views.length)),
                  ),
                ...columns.map(column => h.span.key(column.id).class(styles.headLabel).children(QuotaWindowView.labelOf(column))),
              ),
            input.providerRow(kind),
            h.ul.class(styles.rows).children(...views.flatMap(cardsOf).map(card => row(h, card, views, columns, width, input))),
          )
      }),
    )
}

export class AccountList {
  static readonly list = list
}
