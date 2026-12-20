import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html, HtmlSubscription } from '@effect/ui/html'
import { Menu } from '@notrecode/web-plugin/menu'
import { css } from '@notrecode/design/css'
import { threadsGet } from '@notrecode/threads/contracts'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { tabStrip } from '@notrecode/web-plugin/tab-strip'
import { KernelClient } from '@notrecode/web-plugin/client'
import { CountBadge } from '@notrecode/web-plugin/count-badge'
import { describeError } from '@notrecode/web-plugin/errors'
import { Array, Clock, Effect, Option, Schema, Stream } from 'effect'
import { type AttentionKind, inboxArchive, inInboxTab, inboxCounts, InboxItem, inboxList, inboxMarkAllRead, inboxMarkRead } from '../contracts.ts'
import { settledInbox } from './inbox-feed.ts'
import { revealOf } from './row-anchor.ts'

/**
 * The rail foot's Notifications (owner round 11): the bell keeps its unread pill and opens the inbox in place, as
 * Linear's and Notion's inbox popovers do, instead of a whole panel. Three tabs (multiplayer M10, Linear's For you beside
 * its agents): For you (mentions, notices), Needs action (approvals you may decide) and Agents (finished and failed
 * runs); the pill counts the unread For you and Needs action rows, never the agents' runs, which keep their tab count. Rows
 * grouped by day, each with its kind, title, thread, age and an unread dot; a row opens its thread and reads it, and its
 * hover actions mark it read or archive it. "Mark all read" heads the list, a day's "Mark read" heads its unread rows
 * (owner 2026-12-17), and "Open in a tab" opens the full
 * Notifications panel.
 *
 * A wide screen draws a 30 px rail square and the kit's Menu (keyboard rows, Escape and an outside press close it); the
 * phone's menu draws a worded row and a bottom sheet. Every read and write is an `inbox.*` operation.
 */

const Filter = Schema.Literals(['for-you', 'needs-action', 'agents'])
type Filter = typeof Filter.Type

const Row = Schema.Struct({ item: InboxItem, threadTitle: Schema.NullOr(Schema.String) })
type Row = typeof Row.Type

export const BellMessage = UiSchema.TaggedEnum({
  Configured: { compact: Schema.Boolean },
  Changed: {},
  Counted: { unread: Schema.Number, forYou: Schema.Number, needsAction: Schema.Number, agents: Schema.Number },
  Toggled: { open: Schema.Boolean },
  Filtered: { filter: Filter },
  /** `now` is when the list was read: the day headings count from it, so a redraw never moves a row to another day. */
  Listed: { filter: Filter, rows: Schema.Array(Row), now: Schema.Number },
  Failed: { message: Schema.String },
  /** A read or archive the server refused: the counts read again, as the rows will on the next list. */
  Unwritten: { message: Schema.String },
  Picked: { value: Schema.String },
  PressedRead: { ids: Schema.Array(Schema.String) },
  PressedArchive: { id: Schema.String },
  Done: {},
})
type BellMessage = typeof BellMessage.Type

const Counts = Schema.Struct({
  unread: Schema.Number,
  forYou: Schema.Number,
  needsAction: Schema.Number,
  agents: Schema.Number,
})
type Counts = typeof Counts.Type

const countsKey = 'notrecode.inbox.bell-counts'
const noCounts: Counts = { unread: 0, forYou: 0, needsAction: 0, agents: 0 }
const decodeCounts = Schema.decodeUnknownOption(Schema.fromJsonString(Counts))

/**
 * The counts this device last saw (owner r70 #3: the pill came 1–2 s after the bell): the bell draws them with its
 * first frame, and `inbox.counts` replaces them when it answers. None when nothing is stored or storage is refused.
 */
const lastCounts = (): Counts => {
  try {
    return Option.getOrElse(decodeCounts(globalThis.localStorage.getItem(countsKey) ?? ''), () => noCounts)
  } catch {
    return noCounts
  }
}

/** Keeps an answer of `inbox.counts` for the next load's first frame. */
export const rememberCounts = (counts: Counts) =>
  Effect.sync(() => {
    try {
      globalThis.localStorage.setItem(countsKey, JSON.stringify(counts))
    } catch {
      // No storage: the next load draws its pill when inbox.counts answers.
    }
  })

/** Where the item sits: the left rail's foot (`compact`), or a row of the phone's menu. */
export class Configure extends Command.Service<Configure>()('inbox-bell/Configure', { args: {}, success: BellMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () => Effect.succeed(BellMessage.Configured({ compact: params.compact !== 'false' }))
    }),
  )
}

export class Count extends Command.Service<Count>()('inbox-bell/Count', { args: {}, success: BellMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client => () =>
        client.invoke(inboxCounts, {}).pipe(
          Effect.map(counts => ({
            unread: counts.unread,
            forYou: counts.forYou,
            needsAction: counts.needsAction,
            agents: counts.agents,
          })),
          Effect.tap(rememberCounts),
          Effect.map(counts => BellMessage.Counted(counts)),
          Effect.orElseSucceed(() => BellMessage.Counted(noCounts)),
        ),
    ),
  )
}

/** The newest rows of one filter, read and unread, each with its thread's title (one read per thread, at most a page). */
export class List extends Command.Service<List>()('inbox-bell/List', { args: { filter: Filter }, success: BellMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client =>
        ({ filter }) =>
          client.invoke(inboxList, { status: 'all', view: filter, limit: 30 }).pipe(
            Effect.flatMap(page => {
              const threads = [...new Set(page.items.flatMap(item => (item.thread === null ? [] : [item.thread])))]
              return Effect.forEach(
                threads,
                thread =>
                  client.invoke(threadsGet, { thread }).pipe(
                    Effect.map(found => [thread, found.title] as const),
                    Effect.orElseSucceed(() => [thread, null] as const),
                  ),
                { concurrency: 4 },
              ).pipe(
                Effect.flatMap(titles =>
                  Effect.map(Clock.currentTimeMillis, now => {
                    const titleOf = new Map(titles)
                    const rows = page.items.map(item => ({ item, threadTitle: item.thread === null ? null : (titleOf.get(item.thread) ?? null) }))
                    return BellMessage.Listed({ filter, rows, now })
                  }),
                ),
              )
            }),
            Effect.catch(error =>
              Effect.succeed(BellMessage.Failed({ message: `The inbox could not be read (${describeError(error)}). Open it again to retry.` })),
            ),
          ),
    ),
  )
}

/** The person's own writes: read some rows (one, or a day's), archive one, or read them all. Each answers Done; the watch redraws the rest. */
export class Write extends Command.Service<Write>()('inbox-bell/Write', {
  args: { write: Schema.Literals(['read', 'archive', 'readAll']), ids: Schema.Array(Schema.String) },
  success: BellMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(KernelClient, client => input => {
      const written = (args: typeof input) => {
        if (args.write === 'readAll') return client.invoke(inboxMarkAllRead, {})
        if (!Array.isReadonlyArrayNonEmpty(args.ids)) return Effect.void
        if (args.write === 'archive') return client.invoke(inboxArchive, { ids: args.ids })
        return client.invoke(inboxMarkRead, { ids: args.ids })
      }
      return written(input).pipe(
        Effect.as(BellMessage.Done()),
        Effect.catch(error => Effect.succeed(BellMessage.Unwritten({ message: `${describeError(error)} Try again, or open the Notifications panel.` }))),
      )
    }),
  )
}

/** Any burst of changes to the person's inbox: the pill and an open list read again, once. */
const watchInbox = settledInbox.pipe(
  Stream.map(() => BellMessage.Changed()),
  Stream.catchCause(() => Stream.empty),
)

const mask = {
  display: 'inline-flex',
  flex: 'none',
  width: '16px',
  height: '16px',
  backgroundColor: 'currentColor',
  maskRepeat: 'no-repeat',
  maskPosition: 'center',
  maskSize: 'contain',
} as const

const glyphs = {
  bell: css.class(mask, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M18 9a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9'/%3E%3Cpath d='M10 21h4'/%3E%3C/svg%3E")`,
  }),
  check: css.class(mask, {
    width: '14px',
    height: '14px',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M20 6 9 17l-5-5'/%3E%3C/svg%3E")`,
  }),
  archive: css.class(mask, {
    width: '14px',
    height: '14px',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect width='20' height='5' x='2' y='3' rx='1'/%3E%3Cpath d='M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8'/%3E%3Cpath d='M10 12h4'/%3E%3C/svg%3E")`,
  }),
}

/** What each kind asks, as a mark and its tone: the ones that need the person in the status inks. */
const kinds = {
  needsApproval: { mark: '?', label: 'Needs approval', tone: 'warning' },
  failed: { mark: '!', label: 'Failed', tone: 'danger' },
  mentioned: { mark: '@', label: 'Mentioned you', tone: 'accent' },
  replied: { mark: '↩', label: 'Replied', tone: 'accent' },
  finished: { mark: '✓', label: 'Finished', tone: 'success' },
  notification: { mark: '•', label: 'Notice', tone: 'neutral' },
} as const satisfies Record<AttentionKind, { readonly mark: string; readonly label: string; readonly tone: string }>

const styles = {
  host: css.class({ display: 'contents' }),
  /** The rail square: the shell's 30 px header button, with the pill over its top right corner. */
  rail: css.class({ position: 'relative', justifyContent: 'center' }),
  railBadge: css.class({ position: 'absolute', top: '-2px', right: '-4px' }),
  /** The phone menu's row: the words, then the pill at the row's end. */
  menuRow: css.class({ flex: 1, minWidth: 0, justifyContent: 'flex-start' }),
  menuBadge: css.class({ marginLeft: 'auto' }),
  positioner: css.class({ margin: 0, padding: 0, border: 0, backgroundColor: 'transparent', overflow: 'visible', outline: 'none' }),
  popup: css.class({
    display: 'flex',
    flexDirection: 'column',
    width: 'min(380px, calc(100vw - 16px))',
    maxHeight: 'min(560px, 80vh)',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    outline: 'none',
    overflow: 'hidden',
  }),
  head: css.class({ display: 'flex', alignItems: 'center', gap: 1, paddingInline: 1.5, paddingTop: 1.25, paddingBottom: 0.75 }),
  title: css.class({ flex: '1 1 auto', margin: 0, fontSize: 'md', fontWeight: 'semibold' }),
  tabs: css.class({ flex: 'none', paddingInline: 1 }),
  list: css.class({ flex: '1 1 auto', minHeight: 0, overflowY: 'auto', padding: 0.5 }),
  day: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingInline: 1,
    paddingTop: 1,
    paddingBottom: 0.5,
    color: 'fg-muted',
    fontSize: 'xs',
    fontWeight: 'medium',
  }),
  row: css.class({ position: 'relative', display: 'flex', alignItems: 'stretch', borderRadius: 'sm', _hover: { backgroundColor: 'bg-hover' } }),
  /** The row's press: its mark, title, thread and age. The hover actions sit beside it, never inside it. */
  open: css.class({
    display: 'flex',
    alignItems: 'flex-start',
    gap: 1,
    flex: '1 1 auto',
    minWidth: 0,
    paddingBlock: 1,
    paddingLeft: 1.5,
    paddingRight: 1,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    fontFamily: 'sans',
    textAlign: 'left',
    cursor: 'pointer',
    outline: 'none',
    '&[data-highlighted], &:focus-visible': { backgroundColor: 'bg-hover' },
    phone: { minHeight: '56px' },
  }),
  unreadDot: css.class({ position: 'absolute', left: '4px', top: '18px', width: '6px', height: '6px', borderRadius: 'round', backgroundColor: 'accent' }),
  mark: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 'none',
    width: '22px',
    height: '22px',
    borderRadius: 'sm',
    fontSize: 'xs',
    fontWeight: 'semibold',
    '&[data-tone="warning"]': { backgroundColor: 'warning-subtle', color: 'warning-ink' },
    '&[data-tone="danger"]': { backgroundColor: 'danger-subtle', color: 'danger-ink' },
    '&[data-tone="accent"]': { backgroundColor: 'accent-subtle', color: 'accent-ink' },
    '&[data-tone="success"]': { backgroundColor: 'success-subtle', color: 'success-ink' },
    '&[data-tone="neutral"]': { backgroundColor: 'bg-muted', color: 'fg-muted' },
  }),
  text: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, flex: '1 1 auto', minWidth: 0 }),
  rowTitle: css.class({
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: 'sm',
    color: 'fg-muted',
    '&[data-unread="true"]': { color: 'fg', fontWeight: 'medium' },
  }),
  rowMeta: css.class({ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'fg-muted', fontSize: 'xs' }),
  age: css.class({ flex: 'none', color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums', paddingTop: 0.25 }),
  /** Mark read and Archive: shown under the pointer and to the keyboard, always on a finger's screen. */
  actions: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.25,
    paddingRight: 0.5,
    opacity: 0,
    _groupHover: { opacity: 1 },
    '&:focus-within': { opacity: 1 },
    touch: { opacity: 1 },
  }),
  note: css.class({ paddingInline: 1.5, paddingBlock: 2, color: 'fg-muted', fontSize: 'sm', textAlign: 'center' }),
  foot: css.class({ display: 'flex', borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border', padding: 0.5 }),
  footItem: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 1,
    height: '32px',
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontFamily: 'sans',
    fontSize: 'sm',
    cursor: 'pointer',
    outline: 'none',
    '&[data-highlighted], &:focus-visible': { backgroundColor: 'bg-hover', color: 'fg' },
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    phone: { height: '44px' },
  }),
  /**
   * The phone sheet's top-layer box: the drawer behind it sets its own stacking context (`zIndex: 20`), so a sheet drawn
   * in place is below the drawer's fixed status foot (`zIndex: 21`) and its "Open in a tab" press hits the bar.
   */
  layer: css.class({
    position: 'fixed',
    inset: 0,
    width: 'auto',
    height: 'auto',
    margin: 0,
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    overflow: 'visible',
    outline: 'none',
  }),
  backdrop: css.class({ position: 'fixed', inset: 0, zIndex: 40, backgroundColor: 'backdrop' }),
  sheet: css.class({
    position: 'fixed',
    insetInline: 0,
    bottom: 0,
    zIndex: 41,
    display: 'flex',
    flexDirection: 'column',
    maxHeight: '80vh',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    borderTopLeftRadius: 'lg',
    borderTopRightRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'palette',
    animation: 'enter 200ms',
    animationTimingFunction: 'drawer',
  }),
  grabber: css.class({ alignSelf: 'center', width: '36px', height: '4px', marginTop: 1, borderRadius: 'full', backgroundColor: 'border-strong' }),
}

const Model = Schema.Struct({
  compact: Schema.NullOr(Schema.Boolean),
  unread: Schema.Number,
  forYou: Schema.Number,
  needsAction: Schema.Number,
  agents: Schema.Number,
  open: Schema.Boolean,
  filter: Filter,
  rows: Schema.NullOr(Schema.Array(Row)),
  now: Schema.Number,
  error: Schema.String,
})
type Model = typeof Model.Type

const Def = Html.component({ name: 'InboxBell', model: Model, message: BellMessage, events: IslandEvents })
type BellH = Html.H<BellMessage>

const dayOf = new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'short' })
const timeOf = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' })
const dayMillis = 86_400_000

/** Today, Yesterday, then the weekday and date: Linear's and Notion's inbox headings. */
const dayLabel = (at: number, now: number) => {
  const start = new Date(now)
  start.setHours(0, 0, 0, 0)
  if (at >= start.getTime()) return 'Today'
  if (at >= start.getTime() - dayMillis) return 'Yesterday'
  return dayOf.format(new Date(at))
}

/** Rows in their day groups, newest day first, each group keeping the list's order. */
const byDay = (rows: ReadonlyArray<Row>, now: number) => {
  const groups = new Map<string, globalThis.Array<Row>>()
  for (const row of rows.toSorted((left, right) => right.item.updatedAt - left.item.updatedAt)) {
    const label = dayLabel(row.item.updatedAt, now)
    groups.set(label, [...(groups.get(label) ?? []), row])
  }
  return [...groups.entries()]
}

const rowContent = (h: BellH, row: Row) => {
  const kind = kinds[row.item.kind]
  const unread = row.item.status === 'unread'
  return [
    unread ? h.span.class(styles.unreadDot).attr('aria-label', 'Unread') : null,
    h.span.class(styles.mark).attr('data-tone', kind.tone).attr('aria-label', kind.label).attr('data-tip', kind.label).children(kind.mark),
    h.span
      .class(styles.text)
      .children(
        h.span.class(styles.rowTitle).attr('data-unread', String(unread)).children(row.item.title),
        h.span.class(styles.rowMeta).children(row.threadTitle ?? (row.item.body === '' ? kind.label : row.item.body)),
      ),
    h.span.class(styles.age).children(timeOf.format(new Date(row.item.updatedAt))),
  ]
}

const rowActions = (h: BellH, row: Row) =>
  h.span.class(styles.actions).children(
    row.item.status === 'unread' &&
      h.button
        .attr('type', 'button')
        .attr('aria-label', `Mark “${row.item.title}” read`)
        .attr('data-tip', 'Mark read')
        .attr('data-inbox-read', row.item.id)
        .class(buttonClasses.iconSm)
        .on('click', BellMessage.PressedRead({ ids: [row.item.id] }))
        .children(h.span.class(glyphs.check).attr('aria-hidden', 'true')),
    h.button
      .attr('type', 'button')
      .attr('aria-label', `Archive “${row.item.title}”`)
      .attr('data-tip', 'Archive')
      .attr('data-inbox-archive', row.item.id)
      .class(buttonClasses.iconSm)
      .on('click', BellMessage.PressedArchive({ id: row.item.id }))
      .children(h.span.class(glyphs.archive).attr('aria-hidden', 'true')),
  )

/** The list's body: its day groups, or the read in flight, the failure or the empty inbox, one at a time. */
const listBody = <A>(h: BellH, model: Model, entry: (row: Row) => A) => {
  if (model.error !== '') return [h.div.class(styles.note).attr('role', 'alert').children(model.error)]
  if (model.rows === null) return [h.div.class(styles.note).attr('aria-busy', 'true').children('Reading your inbox…')]
  if (model.rows.length === 0) return [h.div.class(styles.note).children(emptyNote[model.filter])]
  return byDay(model.rows, model.now).flatMap(([label, rows]) => {
    const unread = rows.filter(row => row.item.status === 'unread').map(row => row.item.id)
    return [
      h.div
        .key(`day:${label}`)
        .class(styles.day)
        .attr('data-inbox-day', label)
        .children(
          h.span.children(label),
          unread.length > 0 &&
            h.button
              .attr('type', 'button')
              .attr('aria-label', `Mark ${label} read`)
              .attr('data-inbox-read-day', label)
              .class(buttonClasses.ghostXs)
              .on('click', BellMessage.PressedRead({ ids: unread }))
              .children('Mark read'),
        ),
      ...rows.map(entry),
    ]
  })
}

const emptyNote = {
  'for-you': 'You’re all caught up.',
  'needs-action': 'Nothing needs you.',
  agents: 'No finished turns.',
} as const satisfies Record<Filter, string>

const tabs = [
  ['for-you', 'For you'],
  ['needs-action', 'Needs action'],
  ['agents', 'Agents'],
] as const satisfies ReadonlyArray<readonly [Filter, string]>

const countOf = (model: Model, filter: Filter) => (filter === 'for-you' ? model.forYou : filter === 'needs-action' ? model.needsAction : model.agents)

const head = (h: BellH, model: Model) => [
  h.div.class(styles.head).children(
    h.h2.class(styles.title).children('Notifications'),
    model.unread > 0 &&
      h.button
        .attr('type', 'button')
        .attr('data-inbox-read-all', '')
        .class(buttonClasses.ghostXs)
        .on('click', BellMessage.Picked({ value: 'read-all' }))
        .children('Mark all read'),
  ),
  h.div
    .class(tabStrip.list, styles.tabs)
    .attr('role', 'tablist')
    .attr('aria-label', 'Show')
    .children(
      ...tabs.map(([filter, label]) =>
        h.button
          .key(filter)
          .attr('type', 'button')
          .attr('role', 'tab')
          .attr('aria-selected', String(model.filter === filter))
          .attr('data-inbox-filter', filter)
          .class(tabStrip.tab)
          .on('click', BellMessage.Filtered({ filter }))
          .children(label, countOf(model, filter) !== 0 && h.span.class(tabStrip.count).children(String(countOf(model, filter)))),
      ),
    ),
]

/** Reads shown before the server answers (owner 2026-12-19): the rows and counts flip at the press, a refusal counts again. */
const readNow = (model: Model, ids: ReadonlyArray<string> | 'all') => {
  const reads = (row: Row) => row.item.status === 'unread' && (ids === 'all' || ids.includes(row.item.id))
  const rows = model.rows?.map(row => (reads(row) ? { ...row, item: { ...row.item, status: 'read' as const } } : row)) ?? null
  if (ids === 'all') return { rows, unread: 0, forYou: 0, needsAction: 0, agents: 0 }
  const kinds = (model.rows ?? []).filter(reads).map(row => row.item.kind)
  const less = (count: number, tab: Filter) => Math.max(0, count - kinds.filter(kind => inInboxTab(tab, kind)).length)
  return {
    rows,
    unread: Math.max(0, model.unread - kinds.length),
    forYou: less(model.forYou, 'for-you'),
    needsAction: less(model.needsAction, 'needs-action'),
    agents: less(model.agents, 'agents'),
  }
}

export const InboxBellNoDeps = Def.make({
  init: $ =>
    $.set({ compact: null, ...lastCounts(), open: false, filter: 'for-you', rows: null, now: 0, error: '' })
      .run(Configure.make())
      .run(Count.make()),
  subscriptions: ({ model }) => [
    Subscription.make('inbox', watchInbox),
    // The sheet is a dialog: Escape closes it wherever the focus is (the wide menu handles its own).
    model.open &&
      model.compact === false &&
      HtmlSubscription.onDocument('keydown', ({ key }) => (key === 'Escape' ? BellMessage.Toggled({ open: false }) : undefined)),
  ],
  update: {
    Configured: ($, { compact }) => $.evolve({ compact }),
    Changed: $ => ($.model.open ? $.run(Count.make()).run(List.make({ filter: $.model.filter })) : $.run(Count.make())),
    Counted: ($, { unread, forYou, needsAction, agents }) => $.evolve({ unread, forYou, needsAction, agents }),
    // Opening reads the list again: a notice may have landed since the last look.
    Toggled: ($, { open }) => (open ? $.evolve({ open, error: '' }).run(List.make({ filter: $.model.filter })) : $.evolve({ open })),
    Filtered: ($, { filter }) => ($.model.filter === filter ? $ : $.evolve({ filter, rows: null, error: '' }).run(List.make({ filter }))),
    // A late answer for the filter the person left is dropped.
    Listed: ($, { filter, rows, now }) => (filter === $.model.filter ? $.evolve({ rows, now, error: '' }) : $),
    Failed: ($, { message }) => $.evolve({ error: message }),
    Unwritten: ($, { message }) => $.evolve({ error: message }).run(Count.make()),
    Picked: ($, { value }) => {
      if (value === 'read-all') return $.evolve(readNow($.model, 'all')).run(Write.make({ write: 'readAll', ids: [] }))
      if (value === 'open-tab') return $.evolve({ open: false }).emit(IslandEvents.OpenPanel({ kind: 'notification-inbox', params: {} }))
      const row = $.model.rows?.find(candidate => candidate.item.id === value)
      if (row === undefined) return $
      const closed = $.evolve({ open: false })
      const read = row.item.status === 'unread' ? closed.evolve(readNow($.model, [row.item.id])).run(Write.make({ write: 'read', ids: [row.item.id] })) : closed
      // A thread that lost its model opens on its picker, as the row's Pick a model does in the panel.
      const picker = row.item.answers?.find(answer => answer.primary && answer.command === 'page.thread.open' && answer.input['picker'] === true)
      if (picker !== undefined) return read.emit(IslandEvents.RunCommand({ command: 'thread.open', input: picker.input }))
      if (row.item.thread === null) return read.emit(IslandEvents.OpenPanel({ kind: 'notification-inbox', params: {} }))
      // A comment's row opens at its discussion: the message or tool call it hangs on comes into view.
      return read.emit(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: row.item.thread } }), ...revealOf(row.item.anchor))
    },
    PressedRead: ($, { ids }) => $.evolve(readNow($.model, ids)).run(Write.make({ write: 'read', ids })),
    PressedArchive: ($, { id }) => $.evolve({ rows: $.model.rows?.filter(row => row.item.id !== id) ?? null }).run(Write.make({ write: 'archive', ids: [id] })),
    Done: $ => $,
  },
  view: (h, model) => {
    if (model.compact === null) return h.span.attr('hidden', '')
    // Only rows the owner's rule admits (2026-12-19) enter the inbox, so every unread row counts, as the panel badges it.
    const count = model.unread
    const label = count === 0 ? 'Notifications' : `Notifications, ${count} waiting`
    const pill = (placement: string) =>
      count === 0
        ? null
        : h.span
            .class(CountBadge.pill, placement)
            .attr('data-badge', 'open-notifications')
            .attr('data-tone', model.needsAction > 0 ? 'danger' : 'accent')
            .children(CountBadge.text(count))
    if (!model.compact)
      return h.span.class(styles.host).children(
        h.button
          .attr('type', 'button')
          .attr('id', 'open-notifications')
          .attr('aria-haspopup', 'dialog')
          .attr('aria-expanded', String(model.open))
          .attr('data-tip', 'Notifications')
          .class(buttonClasses.ghost, styles.menuRow)
          .on('click', BellMessage.Toggled({ open: !model.open }))
          .children(h.span.attr('aria-hidden', 'true').children(h.span.class(glyphs.bell)), 'Notifications', pill(styles.menuBadge)),
        model.open &&
          h.div
            .class(styles.layer)
            .popover('manual', model.open)
            .children(
              h.div
                .class(styles.backdrop)
                .attr('aria-hidden', 'true')
                .on('click', BellMessage.Toggled({ open: false })),
              h.div
                .class(styles.sheet)
                .attr('role', 'dialog')
                .attr('aria-modal', 'true')
                .attr('aria-label', 'Notifications')
                .attr('data-inbox-popover', '')
                .children(
                  h.span.class(styles.grabber).attr('aria-hidden', 'true'),
                  ...head(h, model),
                  h.div.class(styles.list).children(
                    ...listBody(h, model, row =>
                      h.div
                        .key(row.item.id)
                        .class('group', styles.row)
                        .children(
                          h.button
                            .attr('type', 'button')
                            .attr('data-inbox-row', row.item.id)
                            .class(styles.open)
                            .on('click', BellMessage.Picked({ value: row.item.id }))
                            .children(...rowContent(h, row)),
                          rowActions(h, row),
                        ),
                    ),
                  ),
                  h.div.class(styles.foot).children(
                    h.button
                      .attr('type', 'button')
                      .attr('data-inbox-open-tab', '')
                      .class(styles.footItem)
                      .on('click', BellMessage.Picked({ value: 'open-tab' }))
                      .children('Open in a tab'),
                  ),
                ),
            ),
      )
    const rows = model.rows ?? []
    return Menu(h, {
      key: 'inbox-menu',
      props: {
        open: model.open,
        id: 'inbox-menu',
        items: [...rows.map(row => ({ value: row.item.id, label: row.item.title })), { value: 'open-tab', label: 'Open in a tab' }],
        side: 'right',
        align: 'end',
        // Clear of the rail's edge: the rail is 60 px and the bell sits in its middle.
        sideOffset: 22,
      },
      onEmit: {
        Picked: picked => BellMessage.Picked({ value: picked.value }),
        Highlighted: () => undefined,
        RequestedQuery: () => undefined,
        Settled: () => undefined,
        RequestedOpen: () => BellMessage.Toggled({ open: true }),
        RequestedClose: () => BellMessage.Toggled({ open: false }),
      },
      view: menu =>
        h.span.class(styles.host).children(
          menu
            .trigger({ element: h.button })
            .attr('type', 'button')
            .attr('id', 'open-notifications')
            .attr('aria-label', label)
            .attr('data-tip', 'Notifications')
            .attr('data-tip-side', 'right')
            .class(buttonClasses.iconHeader, styles.rail)
            .children(h.span.attr('aria-hidden', 'true').children(h.span.class(glyphs.bell)), pill(styles.railBadge)),
          menu.positioner(h.div.class(styles.positioner)).children(
            menu
              .popup(h.div.class(styles.popup))
              .attr('aria-label', 'Notifications')
              .attr('data-inbox-popover', '')
              .children(
                ...head(h, model),
                h.div.class(styles.list).children(
                  ...listBody(h, model, row =>
                    h.div
                      .key(row.item.id)
                      .class('group', styles.row)
                      .children(
                        menu
                          .item({ element: h.div, value: row.item.id })
                          .attr('data-inbox-row', row.item.id)
                          .class(styles.open)
                          .children(...rowContent(h, row)),
                        rowActions(h, row),
                      ),
                  ),
                ),
                h.div
                  .class(styles.foot)
                  .children(menu.item({ element: h.div, value: 'open-tab' }).attr('data-inbox-open-tab', '').class(styles.footItem).children('Open in a tab')),
              ),
          ),
        ),
    })
  },
})

/** The bell on Effect UI: each placement (rail, phone menu) reads its own params and keeps its own list (`local`). */
export const InboxBell = InboxBellNoDeps.pipe(Component.provide([Configure.layer, Count.layer, List.layer, Write.layer], { local: true }))

export default { component: InboxBell, events: IslandEvents } satisfies IslandModule
