import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { type Person, ProfilePictures } from '@notrecode/web-plugin/profile-pictures'
import { tabStrip } from '@notrecode/web-plugin/tab-strip'
import { Array, Effect, Schema } from 'effect'
import { type AttentionKind, inboxArchive, type InboxItem, inInboxTab, type InboxTabRow, inboxMarkAllRead, inboxMarkRead, RepeatedAsks } from '../contracts.ts'

/**
 * What the bell's popover and the Notifications panel share (owner 2026-12-20: the panel reuses the popover's rows, tabs
 * and grouping at full width): the three tabs and their counts, the kind marks, the day headings, the hover actions, the
 * writes they run, whose picture a row leads with and the fold that draws a repeated ask or failure once.
 */

export const InboxFilter = Schema.Literals(['for-you', 'needs-action', 'agents'])
export type InboxFilter = typeof InboxFilter.Type

export const TabCounts = Schema.Struct({
  unread: Schema.Number,
  forYou: Schema.Number,
  needsAction: Schema.Number,
  agents: Schema.Number,
  /** The number every badge draws (`inbox.counts`' `badge`): the server's, never two tab counts added here. */
  badge: Schema.Number,
  /** The tabs that number counts (`inbox.counts`' `badgeTabs`), so a read drops exactly what the badge counted. */
  badgeTabs: Schema.Array(InboxFilter),
})
export type TabCounts = typeof TabCounts.Type

const filterTabs = [
  ['for-you', 'For you'],
  ['needs-action', 'Needs action'],
  ['agents', 'Agents'],
] as const satisfies ReadonlyArray<readonly [InboxFilter, string]>

export const emptyNotes = {
  'for-you': 'You’re all caught up.',
  'needs-action': 'Nothing needs you.',
  agents: 'No finished turns.',
} as const satisfies Record<InboxFilter, string>

export const countOf = (counts: TabCounts, filter: InboxFilter) =>
  filter === 'for-you' ? counts.forYou : filter === 'needs-action' ? counts.needsAction : counts.agents

/** What each kind asks, as a mark and its tone: the ones that need the person in the status inks. A notice draws its icon. */
const kinds = {
  needsApproval: { mark: '?', label: 'Needs approval', tone: 'warning' },
  failed: { mark: '!', label: 'Failed', tone: 'danger' },
  mentioned: { mark: '@', label: 'Mentioned you', tone: 'accent' },
  replied: { mark: '↩', label: 'Replied', tone: 'accent' },
  finished: { mark: '✓', label: 'Finished', tone: 'success' },
  notification: { mark: null, label: 'Notice', tone: 'neutral' },
} as const satisfies Record<AttentionKind, { readonly mark: string | null; readonly label: string; readonly tone: string }>

const iconMask = {
  display: 'inline-flex',
  flex: 'none',
  width: '16px',
  height: '16px',
  backgroundColor: 'currentColor',
  maskRepeat: 'no-repeat',
  maskPosition: 'center',
  maskSize: 'contain',
} as const

const failed = {
  strip: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.5,
    paddingBlock: 1,
    paddingInline: 1.5,
    borderRadius: 'md',
    fontSize: 'sm',
    overflowWrap: 'anywhere',
    '&[data-tone="warning"]': { backgroundColor: 'warning-subtle' },
    '&[data-tone="danger"]': { backgroundColor: 'danger-subtle' },
  }),
  /** Level with the title's first line, also when the words wrap. */
  icon: css.class({
    display: 'inline-flex',
    alignSelf: 'flex-start',
    flex: 'none',
    paddingTop: 0.25,
    '&[data-tone="warning"]': { color: 'warning-ink' },
    '&[data-tone="danger"]': { color: 'danger-ink' },
  }),
  words: css.class({ display: 'grid', gap: 0.25, flex: 1, minWidth: 0 }),
  title: css.class({ margin: 0, fontWeight: 'medium', color: 'fg' }),
  reason: css.class({ margin: 0, color: 'fg-muted' }),
  retry: css.class({ flex: 'none', phone: { minHeight: '44px', minWidth: '44px' } }),
}

const glyphs = {
  check: css.class(iconMask, {
    width: '14px',
    height: '14px',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M20 6 9 17l-5-5'/%3E%3C/svg%3E")`,
  }),
  archive: css.class(iconMask, {
    width: '14px',
    height: '14px',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect width='20' height='5' x='2' y='3' rx='1'/%3E%3Cpath d='M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8'/%3E%3Cpath d='M10 12h4'/%3E%3C/svg%3E")`,
  }),
}

const inboxRowClasses = {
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
  /** Mark read and Archive: shown under the pointer and to the keyboard, always on a finger's screen. */
  actions: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.25,
    opacity: 0,
    _groupHover: { opacity: 1 },
    '&:focus-within': { opacity: 1 },
    touch: { opacity: 1 },
  }),
  beside: css.class({ paddingRight: 0.5 }),
  /** The actions over the row's end, so a narrow list keeps its words' width; beside them where they always show. */
  over: css.class({
    position: 'absolute',
    right: '4px',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg-raised',
    touch: { position: 'static', borderColor: 'transparent', backgroundColor: 'transparent' },
  }),
  /** Beside the row's first line. */
  top: css.class({ top: '4px' }),
  /** On the line of the row's step, centred on its 28 px button. */
  foot: css.class({ bottom: '7px' }),
}

/** Words cut after two lines. */
export const twoLines = css.class({ display: '-webkit-box', overflow: 'hidden', $raw: { WebkitLineClamp: '2', WebkitBoxOrient: 'vertical' } })

const dayOf = new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'short' })
const dayMillis = 86_400_000

/** Today, Yesterday, then the weekday and date: Linear's and Notion's inbox headings. */
const dayLabel = (at: number, now: number) => {
  const start = new Date(now)
  start.setHours(0, 0, 0, 0)
  if (at >= start.getTime()) return 'Today'
  if (at >= start.getTime() - dayMillis) return 'Yesterday'
  return dayOf.format(new Date(at))
}

export const InboxWrite = Schema.Literals(['read', 'archive', 'readAll'])

/** The parts both lists draw and the writes they run. */
export class InboxRows {
  /** The counts once these rows are read, before the server answers (owner 2026-12-19): a refusal counts again. */
  static readonly countsAfterReading = (input: { readonly counts: TabCounts; readonly read: ReadonlyArray<InboxTabRow> }): TabCounts => {
    const less = (count: number, tab: InboxFilter) => Math.max(0, count - input.read.filter(row => inInboxTab(tab, row)).length)
    // The badge drops by the rows of the tabs `inbox.counts` named, so a tab it does not count (the agents' runs under
    // `for-you`) leaves the pill alone: the rule is the server's, this only follows the tab it wrote down.
    const counted = input.read.filter(row => input.counts.badgeTabs.some(tab => inInboxTab(tab, row))).length
    return {
      unread: Math.max(0, input.counts.unread - input.read.length),
      forYou: less(input.counts.forYou, 'for-you'),
      needsAction: less(input.counts.needsAction, 'needs-action'),
      agents: less(input.counts.agents, 'agents'),
      badge: Math.max(0, input.counts.badge - counted),
      badgeTabs: input.counts.badgeTabs,
    }
  }

  /**
   * Whose picture a row shows (multiplayer M37, the bell's since M41): the person who wrote what a mention or a reply
   * is about, by id and the installation they came from; an agent keeps the row's mark, and a row recorded before the
   * writer was kept has none.
   */
  static readonly writerOf = (item: InboxItem): Person | undefined =>
    (item.kind === 'mentioned' || item.kind === 'replied') && item.from !== undefined && item.from.kind !== 'agent'
      ? { id: item.from.id, installation: item.from.installation }
      : undefined

  /** The people the rows name, once each, in the rows' order. */
  static readonly writersOf = (items: ReadonlyArray<InboxItem>): ReadonlyArray<Person> => [
    ...new Map(items.flatMap(item => InboxRows.writerOf(item) ?? []).map(person => [ProfilePictures.keyOf(person), person] as const)).values(),
  ]

  /** What a row is, in a word or two: its kind's, or the one its notice declares. */
  static readonly labelOf = (item: InboxItem): string => item.look?.label ?? kinds[item.kind].label

  /** A row's colour: its kind's; a notice has one only when it says it is pressing. */
  static readonly toneOf = (item: InboxItem) => (item.kind === 'notification' ? item.notification?.urgency : undefined) ?? kinds[item.kind].tone

  static readonly kindMark = <M>(h: Html.H<M>, item: InboxItem) =>
    h.span
      .class(inboxRowClasses.mark)
      .attr('data-part', 'kind')
      .attr('data-tone', InboxRows.toneOf(item))
      .attr('aria-label', InboxRows.labelOf(item))
      .attr('data-tip', InboxRows.labelOf(item))
      .children(kinds[item.kind].mark ?? h.span.class(iconMasks[item.look?.icon ?? 'bell']).attr('data-icon', item.look?.icon ?? 'bell'))

  /** The three tabs with their counts; `marker` is the attribute each tab carries its filter in. */
  static readonly tabList = <M>(
    h: Html.H<M>,
    options: {
      readonly active: InboxFilter
      readonly counts: TabCounts
      readonly marker: string
      readonly className?: string
      readonly onPick: (filter: InboxFilter) => M
    },
  ) =>
    h.div
      .class(tabStrip.list, options.className)
      .attr('role', 'tablist')
      .attr('aria-label', 'Show')
      .children(
        ...filterTabs.map(([filter, label]) =>
          h.button
            .key(filter)
            .attr('type', 'button')
            .attr('role', 'tab')
            .attr('aria-selected', String(options.active === filter))
            .attr(options.marker, filter)
            .class(tabStrip.tab)
            .on('click', options.onPick(filter))
            .children(label, countOf(options.counts, filter) !== 0 && h.span.class(tabStrip.count).children(String(countOf(options.counts, filter)))),
        ),
      )

  /** A row's Mark read (while unread) and Archive, keyed by the row's id. */
  static readonly rowActions = <M>(
    h: Html.H<M>,
    options: { readonly id: string; readonly title: string; readonly unread: boolean; readonly read: M; readonly archive: M; readonly over?: 'top' | 'foot' },
  ) =>
    h.span
      .class(inboxRowClasses.actions, ...(options.over === undefined ? [inboxRowClasses.beside] : [inboxRowClasses.over, inboxRowClasses[options.over]]))
      .children(
        options.unread &&
          h.button
            .attr('type', 'button')
            .attr('aria-label', `Mark “${options.title}” read`)
            .attr('data-tip', 'Mark read')
            .attr('data-inbox-read', options.id)
            .class(buttonClasses.iconSm)
            .on('click', options.read)
            .children(h.span.class(glyphs.check).attr('aria-hidden', 'true')),
        h.button
          .attr('type', 'button')
          .attr('aria-label', `Archive “${options.title}”`)
          .attr('data-tip', 'Archive')
          .attr('data-inbox-archive', options.id)
          .class(buttonClasses.iconSm)
          .on('click', options.archive)
          .children(h.span.class(glyphs.archive).attr('aria-hidden', 'true')),
      )

  /** A read that failed: what the rows below it are, why, and Retry beside both, in the popover, the sheet and the panel. */
  static readonly failedRead = <M>(h: Html.H<M>, options: { readonly reason: string; readonly stale: boolean; readonly retry: M }) => {
    // Rows that may be old still work: a warning. No rows at all is the failure itself.
    const tone = options.stale ? 'warning' : 'danger'

    return h.div
      .key('failed-read')
      .attr('role', 'alert')
      .attr('data-tone', tone)
      .class(failed.strip)
      .children(
        h.span.attr('aria-hidden', 'true').attr('data-tone', tone).class(failed.icon).children(h.span.class(iconMasks.triangleAlert)),
        h.div
          .class(failed.words)
          .children(
            h.p.class(failed.title).children(options.stale ? 'Couldn’t refresh. This list may be old.' : 'Couldn’t read your notifications.'),
            h.p.class(failed.reason).children(`${options.reason.charAt(0).toUpperCase()}${options.reason.slice(1).replace(/\.$/u, '')}.`),
          ),
        h.button.attr('type', 'button').class(buttonClasses.secondarySm, failed.retry).on('click', options.retry).children('Retry'),
      )
  }

  /** A day's heading, with "Mark read" while the day holds unread rows. */
  static readonly dayHeading = <M>(h: Html.H<M>, options: { readonly label: string; readonly unread: boolean; readonly read: M }) =>
    h.div
      .key(`day:${options.label}`)
      .class(inboxRowClasses.day)
      .attr('data-inbox-day', options.label)
      .children(
        h.span.children(options.label),
        options.unread &&
          h.button
            .attr('type', 'button')
            .attr('aria-label', `Mark ${options.label} read`)
            .attr('data-inbox-read-day', options.label)
            .class(buttonClasses.ghostXs)
            .on('click', options.read)
            .children('Mark read'),
      )

  /** Rows in their day groups, newest day first, each group keeping the list's order. */
  static readonly byDay = <Row>(rows: ReadonlyArray<Row>, options: { readonly at: (row: Row) => number; readonly now: number }) => {
    const groups = new Map<string, globalThis.Array<Row>>()
    for (const row of rows.toSorted((left, right) => options.at(right) - options.at(left))) {
      const label = dayLabel(options.at(row), options.now)
      groups.set(label, [...(groups.get(label) ?? []), row])
    }
    return [...groups.entries()]
  }

  /** The person's own writes: read some rows, archive some, or read them all (one tab when `view` names it). */
  static readonly write = (input: { readonly write: typeof InboxWrite.Type; readonly ids: ReadonlyArray<string>; readonly view?: InboxFilter | undefined }) =>
    Effect.flatMap(KernelClient, client => {
      if (input.write === 'readAll') return Effect.asVoid(client.invoke(inboxMarkAllRead, input.view === undefined ? {} : { view: input.view }))
      if (!Array.isReadonlyArrayNonEmpty(input.ids)) return Effect.void
      if (input.write === 'archive') return Effect.asVoid(client.invoke(inboxArchive, { ids: input.ids }))
      return Effect.asVoid(client.invoke(inboxMarkRead, { ids: input.ids }))
    })
}

interface FoldableRow {
  readonly kind: AttentionKind
  readonly thread: string | null
  readonly title: string
  readonly body: string
  readonly createdAt: number
  readonly notification?: { readonly kind: string } | null | undefined
}

/**
 * A failure's error with what changes from run to run taken out (ids, counts, the recovery after " — "): two runs that
 * failed the same way share it.
 */
const errorShape = (body: string) =>
  (body.split('\n')[0] ?? '')
    .split(' — ')[0]
    ?.replaceAll(/\b[0-9a-f]{6,}(?:-[0-9a-f]+)*\b/giu, '#')
    .replaceAll(/\d+/gu, '#')
    .slice(0, 160)

/**
 * Rows drawn once for what repeats: an ask asked again in its thread (`RepeatedAsks`), and runs that failed the same way,
 * in any thread (owner 2026-12-20: the panel held a paragraph per "no anthropic account" failure). The newest row stands
 * for its group, at the newest's place; `members` keeps every row, newest first, so each run stays one press away.
 */
export class RepeatedRows {
  static readonly key = (row: FoldableRow): string | null =>
    RepeatedAsks.key(row) ?? (row.kind === 'failed' ? `failed\u0000${row.title}\u0000${errorShape(row.body)}` : null)

  static readonly fold = <Row extends FoldableRow>(
    items: ReadonlyArray<Row>,
  ): ReadonlyArray<{ readonly item: Row; readonly members: ReadonlyArray<Row>; readonly firstAt: number }> => {
    const groups = new Map<string, globalThis.Array<Row>>()
    const order: globalThis.Array<globalThis.Array<Row>> = []
    for (const item of items) {
      const key = RepeatedRows.key(item)
      const group = key === null ? undefined : groups.get(key)
      if (group !== undefined) {
        group.push(item)
        continue
      }
      const fresh = [item]
      if (key !== null) groups.set(key, fresh)
      order.push(fresh)
    }
    return order.flatMap(group => {
      const members = group.toSorted((left, right) => right.createdAt - left.createdAt)
      const newest = members[0]
      return newest === undefined ? [] : [{ item: newest, members, firstAt: Math.min(...members.map(member => member.createdAt)) }]
    })
  }
}
