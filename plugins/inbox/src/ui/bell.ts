import { Command, Component, Subscription, UiSchema, type View } from '@effect/ui'
import { Html, HtmlSubscription } from '@effect/ui/html'
import { Menu } from '@notrecode/web-plugin/menu'
import { css } from '@notrecode/design/css'
import { threadsGet } from '@notrecode/threads/contracts'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { CountBadge } from '@notrecode/web-plugin/count-badge'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { LiveRead } from '@notrecode/web-plugin/live-read'
import { ProfilePictures } from '@notrecode/web-plugin/profile-pictures'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Clock, Effect, Option, Schema } from 'effect'
import { inboxCounts, InboxItem, inboxList } from '../contracts.ts'
import { inboxChanged } from './inbox-feed.ts'
import { revealOf } from './row-anchor.ts'
import { emptyNotes, InboxFilter, InboxRows, InboxWrite, TabCounts, twoLines } from './inbox-rows.ts'

/**
 * The rail foot's Notifications (owner round 11): the bell keeps its unread pill and opens the inbox in place, as
 * Linear's and Notion's inbox popovers do, instead of a whole panel. Three tabs (multiplayer M10, Linear's For you beside
 * its agents): For you (mentions, replies in your discussions and mail to you), Needs action (only decisions waiting on you) and Agents (finished and
 * failed runs plus agent notices); the pill draws the number `inbox.counts` names, the unread For you and Needs action
 * rows by default (`inbox.badge`: `for-you`, never the agents' runs, which keep their tab count; `everything` counts them
 * too). Rows are grouped by day, each with its kind, title, thread, age and an unread dot; a row opens its thread and
 * reads it, and its hover actions mark it read or archive it. "Mark all read" heads the list, a day's "Mark read" heads its unread rows
 * (owner 2026-12-17), and "Open in a tab" opens the full
 * Notifications panel. A mention or a reply leads with its writer's picture once read (multiplayer M41, the panel's
 * M37 rows), read only while the list is open.
 *
 * A wide screen draws a 30 px rail square and the kit's Menu (keyboard rows, Escape and an outside press close it); the
 * phone's menu draws a worded row and a bottom sheet. Every read and write is an `inbox.*` operation.
 */

const Row = Schema.Struct({ item: InboxItem, threadTitle: Schema.NullOr(Schema.String) })
type Row = typeof Row.Type

export const BellMessage = UiSchema.TaggedEnum({
  Configured: { compact: Schema.Boolean },
  Counted: {
    unread: Schema.Number,
    forYou: Schema.Number,
    needsAction: Schema.Number,
    agents: Schema.Number,
    /** `inbox.counts`' number for every badge, and the tabs it counts. */
    badge: Schema.Number,
    badgeTabs: Schema.Array(InboxFilter),
  },
  Toggled: { open: Schema.Boolean },
  Filtered: { filter: InboxFilter },
  /** `now` is when the list was read: the day headings count from it, so a redraw never moves a row to another day. */
  Listed: { rows: Schema.Array(Row), now: Schema.Number },
  Failed: { message: Schema.String },
  /** Retry pressed after a failed read. */
  Retried: {},
  /** A read or archive the server refused: the counts and the open list read again, so neither keeps what was not written. */
  Unwritten: { message: Schema.String },
  Picked: { value: Schema.String },
  PressedRead: { ids: Schema.Array(Schema.String) },
  PressedArchive: { id: Schema.String },
  Done: {},
  /** The pictures of the people the open list's mention and reply rows name, by `ProfilePictures.keyOf` (M41). */
  Faces: { pictures: Schema.Record(Schema.String, Schema.String) },
})
type BellMessage = typeof BellMessage.Type

const countsKey = 'notrecode.inbox.bell-counts'
/** Nothing yet, or a value the older shape stored before `inbox.badge` existed: the pill waits for `inbox.counts`. */
const noCounts: TabCounts = { unread: 0, forYou: 0, needsAction: 0, agents: 0, badge: 0, badgeTabs: [] }
const decodeCounts = Schema.decodeUnknownOption(Schema.fromJsonString(TabCounts))

/**
 * The counts this device last saw (owner r70 #3: the pill came 1–2 s after the bell): the bell draws them with its
 * first frame, and `inbox.counts` replaces them when it answers. None when nothing is stored or storage is refused.
 */
const lastCounts = (): TabCounts => {
  try {
    return Option.getOrElse(decodeCounts(globalThis.localStorage.getItem(countsKey) ?? ''), () => noCounts)
  } catch {
    return noCounts
  }
}

/** Keeps an answer of `inbox.counts` for the next load's first frame. */
export const rememberCounts = (counts: TabCounts) =>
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

/** The counts, read again as the inbox changes; a failed read keeps the ones on screen. */
const countsRead = () =>
  LiveRead.follow({
    changes: inboxChanged,
    read: KernelClient.use(client => client.invoke(inboxCounts, {}, { maxAge: 5_000 })).pipe(
      Effect.map(counts => ({
        unread: counts.unread,
        forYou: counts.forYou,
        needsAction: counts.needsAction,
        agents: counts.agents,
        // The number the pill draws, and the tabs it counts: the server decides both (`inbox.counts`).
        badge: counts.badge,
        badgeTabs: counts.badgeTabs,
      })),
      Effect.tap(rememberCounts),
      Effect.map(counts => BellMessage.Counted(counts)),
    ),
  })

/** The newest rows of one filter, read and unread, each with its thread's title (one read per thread, at most a page). */
const listRead = (filter: InboxFilter) =>
  LiveRead.follow({
    changes: inboxChanged,
    read: Effect.gen(function* () {
      const client = yield* KernelClient
      const page = yield* client.invoke(inboxList, { status: 'all', view: filter, limit: 30 })
      const threads = [...new Set(page.items.flatMap(item => (item.thread === null ? [] : [item.thread])))]
      const titles = yield* Effect.forEach(
        threads,
        thread =>
          client.invoke(threadsGet, { thread }).pipe(
            Effect.map(found => [thread, found.title] as const),
            Effect.orElseSucceed(() => [thread, null] as const),
          ),
        { concurrency: 4 },
      )
      const titleOf = new Map(titles)
      const rows = page.items.map(item => ({ item, threadTitle: item.thread === null ? null : (titleOf.get(item.thread) ?? null) }))

      return BellMessage.Listed({ rows, now: yield* Clock.currentTimeMillis })
    }),
    failed: error => BellMessage.Failed({ message: describeError(error) }),
  })

/** The person's own writes: read some rows (one, or a day's), archive one, or read them all. Each answers Done; the watch redraws the rest. */
export class Write extends Command.Service<Write>()('inbox-bell/Write', {
  args: { write: InboxWrite, ids: Schema.Array(Schema.String), view: Schema.optionalKey(InboxFilter) },
  success: BellMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client => input =>
        InboxRows.write(input).pipe(
          Effect.provideService(KernelClient, client),
          Effect.as(BellMessage.Done()),
          Effect.catch(error => Effect.succeed(BellMessage.Unwritten({ message: `${describeError(error)} Retry, or open the Notifications panel.` }))),
        ),
    ),
  )
}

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
  /** One shade over the whole row, its button's line too, under the pointer and to the keyboard. */
  row: css.class({
    position: 'relative',
    borderRadius: 'sm',
    _hover: { backgroundColor: 'bg-hover' },
    '&:has([data-highlighted]), &:has(:focus-visible)': { backgroundColor: 'bg-hover' },
  }),
  line: css.class({ display: 'flex', alignItems: 'stretch' }),
  /** The row's one step, under its words and beside its press, never inside it. */
  step: css.class({ display: 'flex', marginLeft: 1.25, paddingLeft: 4, paddingBottom: 1 }),
  stepButton: css.class({ phone: { minHeight: 'tap' } }),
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
    phone: { minHeight: '56px' },
  }),
  unreadDot: css.class({ position: 'absolute', left: '4px', top: '16px', width: '6px', height: '6px', borderRadius: 'round', backgroundColor: 'accent' }),
  text: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, flex: '1 1 auto', minWidth: 0 }),
  oneLine: css.class({ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  rowTitle: css.class({
    fontSize: 'sm',
    color: 'fg-muted',
    '&[data-unread="true"]': { color: 'fg', fontWeight: 'medium' },
  }),
  rowMeta: css.class({ color: 'fg-muted', fontSize: 'xs' }),
  age: css.class({ flex: 'none', color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums', paddingTop: 0.25 }),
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
    phone: { height: 'tap' },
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
  /** A writer's picture in the kind mark's 22 px box, so a row with one lines up with a row without. */
  lead: css.class({ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: 'none', width: '22px', height: '22px' }),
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
  /** The pill's number, `inbox.counts`' `badge`: what waits on the person, never a sum this view makes. */
  badge: Schema.Number,
  /** The tabs that number counts (`inbox.counts`' `badgeTabs`): a read drops exactly them. */
  badgeTabs: Schema.Array(InboxFilter),
  open: Schema.Boolean,
  filter: InboxFilter,
  rows: Schema.NullOr(Schema.Array(Row)),
  now: Schema.Number,
  /** The last read of the list, when it failed. */
  error: Schema.String,
  /** The last write, when the server refused it: it stays beside the rows read after it. */
  refusal: Schema.String,
  /** Counted up to read at once: the counts and the open list are keyed by it. */
  asked: Schema.Number,
  /** The rows' writers' pictures from the last read, by `ProfilePictures.keyOf`; a row without one keeps its mark. */
  faces: Schema.Record(Schema.String, Schema.String),
})
type Model = typeof Model.Type

const Def = Html.component({ name: 'InboxBell', model: Model, message: BellMessage, events: IslandEvents })
type BellH = Html.H<BellMessage>

/**
 * The step a row's press takes instead of opening its thread, in the words of its button: a Settings section, a question's
 * visual review (which opens over that thread, `page.agentloop.review.open`), or a thread's model picker.
 */
const stepOf = (item: InboxItem) =>
  item.answers?.find(
    answer =>
      answer.primary &&
      (answer.command === 'page.settings.section' ||
        answer.command === 'page.agentloop.review.open' ||
        (answer.command === 'page.thread.open' && answer.input['picker'] === true)),
  )

const firstSentence = (text: string): string => text.split(/(?<=[.?!])\s/u, 1)[0] ?? text

const rowContent = (h: BellH, model: Model, row: Row) => {
  const unread = row.item.status === 'unread'
  const writer = InboxRows.writerOf(row.item)
  const picture = writer === undefined ? undefined : model.faces[ProfilePictures.keyOf(writer)]
  // A notice of no thread has no thread to read on in: its words are all there is, so they may take two lines.
  const lines = row.item.kind === 'notification' && row.item.thread === null ? twoLines : styles.oneLine
  return [
    unread ? h.span.class(styles.unreadDot).attr('aria-label', 'Unread') : null,
    // A mention or a reply leads with who wrote it once their picture is read, as the panel's row does (M37), else its mark.
    picture === undefined ? InboxRows.kindMark(h, row.item) : h.span.class(styles.lead).children(ProfilePictures.face(h, picture)),
    h.span.class(styles.text).children(
      h.span.class(styles.rowTitle, lines).attr('data-unread', String(unread)).children(row.item.title),
      h.span.class(styles.rowMeta, lines).children(row.threadTitle ?? (row.item.body === '' ? InboxRows.labelOf(row.item) : row.item.body)),
      // What waits on the person says why under its thread, as the panel's row does: its first sentence, on one line.
      row.item.kind === 'needsApproval' &&
        row.threadTitle !== null &&
        row.item.body !== '' &&
        h.span.attr('data-part', 'why').class(styles.rowMeta, styles.oneLine).children(firstSentence(row.item.body)),
    ),
    h.span
      .class(styles.age)
      .attr('data-tip', TextKit.timestamp({ at: row.item.updatedAt }))
      .children(TextKit.age({ now: model.now, at: row.item.updatedAt, style: 'row' })),
  ]
}

const actionsOf = (h: BellH, row: Row) =>
  InboxRows.rowActions(h, {
    id: row.item.id,
    title: row.item.title,
    unread: row.item.status === 'unread',
    read: BellMessage.PressedRead({ ids: [row.item.id] }),
    archive: BellMessage.PressedArchive({ id: row.item.id }),
    over: true,
  })

/** One row: its press with the hover actions, then its step's button when it has one. */
const rowOf = (h: BellH, model: Model, row: Row, press: View.Content<BellMessage>) => {
  const step = stepOf(row.item)
  return h.div
    .key(row.item.id)
    .class('group', styles.row)
    .children(
      h.div.class(styles.line).children(press, actionsOf(h, row)),
      step !== undefined &&
        h.div.class(styles.step).children(
          h.button
            .attr('type', 'button')
            .attr('data-inbox-step', row.item.id)
            .attr('aria-label', `${step.label} “${row.item.title}”`)
            .class(buttonClasses.secondarySm, styles.stepButton)
            .on('click', BellMessage.Picked({ value: row.item.id }))
            .children(step.label),
        ),
    )
}

/** The list's body: its day groups, the read in flight or the empty inbox, under what failed; a failure keeps the rows. */
const listBody = <A>(h: BellH, model: Model, entry: (row: Row) => A) => {
  const alerts = [
    ...(model.refusal === '' ? [] : [h.div.key('refusal').class(styles.note).attr('role', 'alert').children(model.refusal)]),
    ...(model.error === '' ? [] : [InboxRows.failedRead(h, { reason: model.error, stale: (model.rows ?? []).length > 0, retry: BellMessage.Retried() })]),
  ]
  if (model.rows === null) return model.error === '' ? [...alerts, h.div.class(styles.note).attr('aria-busy', 'true').children('Reading your inbox…')] : alerts
  if (model.rows.length === 0) return model.error === '' ? [...alerts, h.div.class(styles.note).children(emptyNotes[model.filter])] : alerts
  const days = InboxRows.byDay(model.rows, { at: row => row.item.updatedAt, now: model.now }).flatMap(([label, rows]) => {
    const unread = rows.filter(row => row.item.status === 'unread').map(row => row.item.id)
    return [InboxRows.dayHeading(h, { label, unread: unread.length > 0, read: BellMessage.PressedRead({ ids: unread }) }), ...rows.map(entry)]
  })
  return [...alerts, ...days]
}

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
  InboxRows.tabList(h, {
    active: model.filter,
    counts: model,
    marker: 'data-inbox-filter',
    className: styles.tabs,
    onPick: filter => BellMessage.Filtered({ filter }),
  }),
]

/** Reads shown before the server answers (owner 2026-12-19): the rows and counts flip at the press, a refusal counts again. */
const readNow = (model: Model, ids: ReadonlyArray<string> | 'all') => {
  const reads = (row: Row) => row.item.status === 'unread' && (ids === 'all' || ids.includes(row.item.id))
  const rows = model.rows?.map(row => (reads(row) ? { ...row, item: { ...row.item, status: 'read' as const } } : row)) ?? null
  if (ids === 'all') return { rows, ...noCounts }
  return { rows, ...InboxRows.countsAfterReading({ counts: model, read: (model.rows ?? []).filter(reads).map(row => row.item) }) }
}

export const InboxBellNoDeps = Def.make({
  init: $ =>
    $.set({ compact: null, ...lastCounts(), open: false, filter: 'for-you', rows: null, now: 0, error: '', refusal: '', asked: 0, faces: {} }).run(
      Configure.make(),
    ),
  subscriptions: ({ model }) => [
    Subscription.make('inbox-counts', model.asked, countsRead),
    // Opening reads the list again: a notice may have landed since the last look.
    model.open && Subscription.make('inbox-list', [model.filter, model.asked], ([filter]) => listRead(filter)),
    model.open &&
      model.rows !== null &&
      InboxRows.writersOf(model.rows.map(row => row.item)).length !== 0 &&
      ProfilePictures.watch(InboxRows.writersOf(model.rows.map(row => row.item)), pictures => BellMessage.Faces({ pictures })),
    // The sheet is a dialog: Escape closes it wherever the focus is (the wide menu handles its own).
    model.open &&
      model.compact === false &&
      HtmlSubscription.onDocument('keydown', ({ key }) => (key === 'Escape' ? BellMessage.Toggled({ open: false }) : undefined)),
  ],
  update: {
    Configured: ($, { compact }) => $.evolve({ compact }),
    Counted: ($, { unread, forYou, needsAction, agents, badge, badgeTabs }) => $.evolve({ unread, forYou, needsAction, agents, badge, badgeTabs }),
    Toggled: ($, { open }) => (open ? $.evolve({ open, error: '', refusal: '' }) : $.evolve({ open })),
    Filtered: ($, { filter }) => ($.model.filter === filter ? $ : $.evolve({ filter, rows: null, error: '', refusal: '' })),
    Listed: ($, { rows, now }) => $.evolve({ rows, now, error: '' }),
    Failed: ($, { message }) => $.evolve({ error: message }),
    Retried: $ => $.evolve({ asked: $.model.asked + 1 }),
    Unwritten: ($, { message }) => $.evolve({ refusal: message, asked: $.model.asked + 1 }),
    Picked: ($, { value }) => {
      if (value === 'read-all') return $.evolve(readNow($.model, 'all')).run(Write.make({ write: 'readAll', ids: [] }))
      if (value === 'open-tab') return $.evolve({ open: false }).emit(IslandEvents.OpenPanel({ kind: 'notification-inbox', params: {} }))
      const row = $.model.rows?.find(candidate => candidate.item.id === value)
      if (row === undefined) return $
      const closed = $.evolve({ open: false })
      const read = row.item.status === 'unread' ? closed.evolve(readNow($.model, [row.item.id])).run(Write.make({ write: 'read', ids: [row.item.id] })) : closed
      // The row and its button take the same step, as the row's button does in the panel.
      const step = stepOf(row.item)
      if (step !== undefined) return read.emit(IslandEvents.RunCommand({ command: step.command.slice('page.'.length), input: step.input }))
      if (row.item.thread === null) return read.emit(IslandEvents.OpenPanel({ kind: 'notification-inbox', params: {} }))
      // A comment's row opens at its discussion: the message or tool call it hangs on comes into view.
      return read.emit(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: row.item.thread } }), ...revealOf(row.item.anchor))
    },
    PressedRead: ($, { ids }) => $.evolve(readNow($.model, ids)).run(Write.make({ write: 'read', ids })),
    PressedArchive: ($, { id }) => $.evolve({ rows: $.model.rows?.filter(row => row.item.id !== id) ?? null }).run(Write.make({ write: 'archive', ids: [id] })),
    Done: $ => $,
    Faces: ($, { pictures }) => $.evolve({ faces: pictures }),
  },
  view: (h, model) => {
    if (model.compact === null) return h.span.attr('hidden', '')
    // The pill draws `inbox.counts`' number (owner 2026-12-22: the agents' runs must not reach it): `inbox.badge` says
    // what it counts, and the phone's menu row and the panel's badge draw the same one.
    const count = model.badge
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
          .children(h.span.attr('aria-hidden', 'true').children(h.span.class(iconMasks.bell)), 'Notifications', pill(styles.menuBadge)),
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
                      rowOf(
                        h,
                        model,
                        row,
                        h.button
                          .attr('type', 'button')
                          .attr('data-inbox-row', row.item.id)
                          .class(styles.open)
                          .on('click', BellMessage.Picked({ value: row.item.id }))
                          .children(...rowContent(h, model, row)),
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
            .children(h.span.attr('aria-hidden', 'true').children(h.span.class(iconMasks.bell)), pill(styles.railBadge)),
          menu.positioner(h.div.class(styles.positioner)).children(
            menu
              .popup(h.div.class(styles.popup))
              .attr('aria-label', 'Notifications')
              .attr('data-inbox-popover', '')
              .children(
                ...head(h, model),
                h.div.class(styles.list).children(
                  ...listBody(h, model, row =>
                    rowOf(
                      h,
                      model,
                      row,
                      menu
                        .item({ element: h.div, value: row.item.id })
                        .attr('data-inbox-row', row.item.id)
                        .class(styles.open)
                        .children(...rowContent(h, model, row)),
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
export const InboxBell = InboxBellNoDeps.pipe(Component.provide([Configure.layer, Write.layer], { local: true }))

export default { component: InboxBell, events: IslandEvents } satisfies IslandModule
