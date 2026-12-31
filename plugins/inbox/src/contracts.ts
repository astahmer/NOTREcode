import { defineOperation } from '@notrecode/kernel/operation'
import { ParticipantRef } from '@notrecode/threads/contracts'
import { Schema } from 'effect'
import { NoticeLook } from '@notrecode/runtime-contracts/notification-kind-data'
import {
  type NotificationAction,
  NotificationClick,
  NotificationSeverity,
  notifyAct,
  notifyPublish,
  notifyResolve,
} from '@notrecode/runtime-contracts/notifications'
import { ActionNotAllowed, NotificationActionFailed, NotificationClosed } from './center/actions-contracts.ts'
import { CenterFields, InboxSnooze, InboxTab, InboxView } from './center/storage-contract.ts'

const Millis = Schema.Int
const Title = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(200))
const Body = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(2_000))

/** What an attention item asks of its recipient. Drives the ordering ("needs you" first) and the icon a UI shows. */
export const attentionKinds = ['needsApproval', 'failed', 'mentioned', 'replied', 'finished', 'notification'] as const
export const AttentionKind = Schema.Literals(attentionKinds)
export type AttentionKind = typeof AttentionKind.Type

/**
 * A kind needs the recipient: only an item that waits on their decision (approvals, questions and decide asks, all
 * mapped to `needsApproval`). A failed run is inspected in Agents, a mention or a reply in a discussion they are in read
 * in For you.
 */
const needsYouKinds: ReadonlySet<AttentionKind> = new Set(['needsApproval'])
export const needsYou = (kind: AttentionKind): boolean => needsYouKinds.has(kind)

/** Mail a person receives from another participant: the only notice kind For you keeps. */
export const mailNoticeKind = 'mail.received'

/** What one tab classifier needs of a row: its kind, and the notice behind it when it has one. */
export interface InboxTabRow {
  readonly kind: AttentionKind
  readonly notification?: { readonly kind: string } | null | undefined
}

/**
 * The inbox's three tabs (multiplayer M10): For you holds mentions, replies in a discussion the human is in and mail
 * addressed to them, Needs action holds only what waits on the owner's decision (`needsApproval`), and Agents holds
 * finished and failed runs plus agent and system notices. Every kind sits in exactly one tab, so the three lists cover
 * the inbox and the pill counts every unread row.
 */
export const inInboxTab = (tab: InboxTab, row: InboxTabRow): boolean => {
  const mail = row.kind === 'notification' && row.notification?.kind === mailNoticeKind
  const addressed = row.kind === 'mentioned' || row.kind === 'replied' || mail
  switch (tab) {
    case 'for-you':
      return addressed
    case 'needs-action':
      return row.kind === 'needsApproval'
    case 'agents':
      return row.kind !== 'needsApproval' && !addressed
  }
}

/**
 * `inbox.badge`: what the notification badges count. `for-you` is what waits on the person, so only the unread For you
 * and Needs action rows, never the agents' runs; `everything` is every unread row.
 */
export const InboxBadge = Schema.Literals(['for-you', 'everything'])
export type InboxBadge = typeof InboxBadge.Type

/**
 * The badges' rules, decided here once: `inbox.counts` answers `badge` and `badgeTabs` from them, and every surface draws
 * that number, so no view adds two tab counts of its own.
 */
export class InboxBadges {
  /** The tabs a badge counts: the ones that ask the person something, or all three. */
  static readonly tabs = (badge: InboxBadge): ReadonlyArray<InboxTab> =>
    badge === 'everything' ? ['for-you', 'needs-action', 'agents'] : ['for-you', 'needs-action']

  /**
   * The number of unread rows those tabs hold. A kind sits in exactly one tab (`inInboxTab`), so a row one tab claims is
   * never counted twice, whatever the badge counts. A row that stands for several says how many in `count`.
   */
  static readonly of = (badge: InboxBadge, unread: ReadonlyArray<InboxTabRow & { readonly count?: number }>): number => {
    const tabs = InboxBadges.tabs(badge)
    return unread.reduce((sum, row) => (tabs.some(tab => inInboxTab(tab, row)) ? sum + (row.count ?? 1) : sum), 0)
  }
}

const itemStatuses = ['unread', 'read'] as const
export const ItemStatus = Schema.Literals(itemStatuses)
export type ItemStatus = typeof ItemStatus.Type

/**
 * What produced a notification, so a UI can badge it: a managed process (`process`, id = its name), a shell command
 * (`shell`), an external agent CLI (`agent`, id = the agent id), or any other producer a plugin names.
 */
export const NotificationSource = Schema.Struct({
  kind: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,39}$/)),
  id: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200)),
})
export type NotificationSource = typeof NotificationSource.Type

/** Where a notification can reach its recipient: the OS, a browser or phone subscription, or the in-app badge. */
const notificationChannels = ['desktop', 'push', 'inApp'] as const
export const NotificationChannel = Schema.Literals(notificationChannels)
export type NotificationChannel = typeof NotificationChannel.Type

/**
 * One notification category: an ordered rule that picks the channels and sound for the rows it matches first. Categories
 * are data, so a user overrides the defaults from config instead of forking a plugin.
 */
export const NotificationCategory = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,39}$/)),
  title: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(80)),
  kinds: Schema.NonEmptyArray(AttentionKind),
  /** Matches the item's source kind; absent means any source (and no source at all). */
  sources: Schema.optionalKey(Schema.Array(NotificationSource.fields.kind)),
  channels: Schema.Array(NotificationChannel),
  /** `null` = no sound: the desktop tap passes none and web push sends `silent: true`. A name is an OS sound (macOS ships Glass, Basso, Ping…) or `default`. */
  sound: Schema.NullOr(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9 _-]{1,40}$/))),
})
export type NotificationCategory = typeof NotificationCategory.Type

/** What one row gets: the category that matched first, and the channels and sound it names. */
export const NotificationRoute = Schema.Struct({
  category: Schema.String.annotate({ description: 'The notification category this route belongs to, as `notifications.route` names it.' }),
  channels: Schema.Array(NotificationChannel),
  sound: Schema.NullOr(Schema.String).annotate({ description: 'The sound the notification plays, or null for none.' }),
})
export type NotificationRoute = typeof NotificationRoute.Type

/**
 * Where in its thread a row opens (multiplayer M27): the message or the tool call (its call id) a comment's discussion
 * hangs on, so pressing the row brings it into view. A discussion on a file line has none: its row opens the thread.
 */
export const InboxAnchor = Schema.Struct({ kind: Schema.Literals(['message', 'toolCall']), id: Schema.NonEmptyString })
export type InboxAnchor = typeof InboxAnchor.Type

/**
 * One inbox row for one recipient. The same event can produce one row per participant and thread; a row is deduplicated
 * by recipient + source (`run:<participant>:<runId>`, `mention:<participant>:<messageId>`, `reply:<participant>:<commentId>`,
 * `notification:<id>`), so a
 * run that changes state updates its row instead of piling up.
 */
export const AttentionItem = Schema.Struct({
  id: Schema.String,
  /** Whose inbox holds it. Only that participant sees the row through `inbox.list` and `inbox.watch`. */
  participant: ParticipantRef,
  /** The thread the item belongs to; null when it has no thread (a plain notification, a run started without one). */
  thread: Schema.NullOr(Schema.String),
  /** The run that produced it, for `runs.get`/`runs.approve`; null for mentions and notifications. */
  runId: Schema.NullOr(Schema.String),
  kind: AttentionKind,
  /** Precomputed from `kind` so the ordering is one indexed column, not a CASE in every query. */
  needsYou: Schema.Boolean,
  title: Schema.String,
  body: Schema.String,
  /** A deep link a notification or UI can open; null for derived items, which carry `thread`/`runId` instead. */
  url: Schema.NullOr(Schema.String),
  /** What produced a notification (a process, a command, an agent CLI); null for derived rows and plain notifications. */
  source: Schema.NullOr(NotificationSource),
  status: ItemStatus,
  createdAt: Millis,
  updatedAt: Millis,
  /** The tool a `needsApproval` run waits on (`question`, `fs.write`); absent on every other row. */
  waitingOn: Schema.optionalKey(Schema.String),
  /** Where in the thread the row opens: a comment's message or tool call; absent on every other row. */
  anchor: Schema.optionalKey(InboxAnchor),
  /**
   * Who wrote what a `mentioned` or `replied` row is about, so the row shows their picture (M37); absent on every other
   * row and on a row recorded before it was kept.
   */
  from: Schema.optionalKey(ParticipantRef),
})
export type AttentionItem = typeof AttentionItem.Type

/**
 * One answer a row waiting on a tool offers instead of Approve and Reject, as that tool's `ApprovalView` declares it with
 * the run filled in: the words, what a press runs (`page.*` or an operation id) and the `notre` line a terminal prints.
 */
export const InboxAnswer = Schema.Struct({
  label: Schema.String,
  command: Schema.String,
  input: Schema.Record(Schema.String, Schema.Json),
  primary: Schema.Boolean,
  quiet: Schema.Boolean,
  cli: Schema.optionalKey(Schema.String),
  /** What the press leads to, as its tooltip ("The agent continues without an answer"). */
  hint: Schema.optionalKey(Schema.String),
})
export type InboxAnswer = typeof InboxAnswer.Type

export const InboxItem = Schema.Struct({
  ...AttentionItem.fields,
  ...CenterFields,
  /** `inbox.list` only: the declared answers of the tool a `needsApproval` row waits on (`waitingOn`), when one is declared. */
  answers: Schema.optionalKey(Schema.Array(InboxAnswer)),
  /** A complete single request the person can answer here. Echo the key and digest the row showed. */
  decision: Schema.optionalKey(Schema.Struct({ approval: Schema.String, request: Schema.String, details: Schema.String })),
  /** `inbox.list` only: who asks, on a notice that is the one row of a run's question (`codex asked you`). */
  reason: Schema.optionalKey(Schema.String),
  /** `inbox.list` only: the agent that asks (`codex`), drawn as the row's avatar. */
  actor: Schema.optionalKey(Schema.String),
  /** `inbox.list` only: the title of the thread an ask's row waits in ("Docs style"). */
  threadTitle: Schema.optionalKey(Schema.String),
  /** `inbox.list` only: a question one choice answers, each choice as its answer in place (`questions.answer`). */
  choices: Schema.optionalKey(Schema.Array(InboxAnswer)),
  /** `inbox.list` only: the icon and the short word a notice's kind declares, on a `notification` row whose kind has them. */
  look: Schema.optionalKey(NoticeLook),
})
export type InboxItem = typeof InboxItem.Type

/** What a fold needs of a row: the thread it waits in, its words, when it came, and the notice that says it is an ask. */
interface FoldableRow {
  readonly thread: string | null
  readonly title: string
  readonly createdAt: number
  readonly notification?: { readonly kind: string } | null | undefined
}

/** One row as drawn and counted: the newest of the asks that repeat one question in one thread, how many, and the first's time. */
interface FoldedRow<Row extends FoldableRow> {
  readonly item: Row
  readonly repeats: number
  readonly firstAt: number
}

/**
 * An agent that asked the same question again in one thread: the Notifications page, the bell and the thread row's badge
 * fold the asks on one key, so each counts a repeated ask once (Linear's grouped notifications, GitHub's "and 1 more").
 */
export class RepeatedAsks {
  /** The notice an asked question leaves in the inbox. */
  static readonly noticeKind = 'questions.asked'

  /** The key two rows share when they ask the same question in one thread; null for every other row. */
  static readonly key = (row: Omit<FoldableRow, 'createdAt'>): string | null =>
    row.notification?.kind === RepeatedAsks.noticeKind && row.thread !== null ? `${row.thread}\u0000${row.title}` : null

  /** One row per repeated ask, the newest, counted; every other row stands alone, in the order given. */
  static readonly fold = <Row extends FoldableRow>(items: ReadonlyArray<Row>): ReadonlyArray<FoldedRow<Row>> => {
    const rows: Array<FoldedRow<Row>> = []
    const seat = new Map<string, number>()
    for (const item of items) {
      const key = RepeatedAsks.key(item)
      const at = key === null ? undefined : seat.get(key)
      const row = at === undefined ? undefined : rows[at]
      if (at === undefined || row === undefined) {
        if (key !== null) seat.set(key, rows.length)
        rows.push({ item, repeats: 1, firstAt: item.createdAt })
        continue
      }
      rows[at] = { item: item.createdAt > row.item.createdAt ? item : row.item, repeats: row.repeats + 1, firstAt: Math.min(row.firstAt, item.createdAt) }
    }
    return rows
  }
}

/** Client affordances only. The transport and target operation still authorize and validate the invocation. */
export class InboxActions {
  /** The actions a surface may offer as one press: no typed confirmation, no field to fill, on an open item. */
  static readonly oneClick = (item: InboxItem, now: number): ReadonlyArray<NotificationAction> =>
    item.resolvedAt !== null || (item.expiresAt !== null && now >= item.expiresAt)
      ? []
      : (item.notification?.actions.filter(action => action.confirmation === undefined && action.fields.length === 0) ?? [])

  /** The actions that ask for a confirmation first: no field to fill, and `inbox.act` refuses the click without `confirm`. */
  static readonly confirmed = (item: InboxItem, now: number): ReadonlyArray<NotificationAction> =>
    item.resolvedAt !== null || (item.expiresAt !== null && now >= item.expiresAt)
      ? []
      : (item.notification?.actions.filter(action => action.confirmation !== undefined && action.fields.length === 0) ?? [])

  /** The operation and input one press of `actionId` sends, or undefined when the item no longer offers it. */
  static readonly call = (item: InboxItem, actionId: string, now: number) => {
    const notice = item.notification
    if (notice === null) return undefined
    const action = InboxActions.oneClick(item, now).find(candidate => candidate.id === actionId)
    if (action === undefined) return undefined
    return { id: item.id, eventId: notice.eventId, action: action.id }
  }

  /** The same reference for a confirmed action, marked confirmed: the caller shows the descriptor's prompt before this. */
  static readonly callConfirmed = (item: InboxItem, actionId: string, now: number) => {
    const notice = item.notification
    if (notice === null) return undefined
    const action = InboxActions.confirmed(item, now).find(candidate => candidate.id === actionId)
    if (action === undefined) return undefined
    return { id: item.id, eventId: notice.eventId, action: action.id, confirm: true }
  }
}

/** A subscription element. `cursor` is the position in the item-change log, so a resume never repeats a change. */
const WatchedItem = Schema.Struct({
  ...AttentionItem.fields,
  notification: Schema.optionalKey(CenterFields.notification),
  seenAt: Schema.optionalKey(CenterFields.seenAt),
  archivedAt: Schema.optionalKey(CenterFields.archivedAt),
  snooze: Schema.optionalKey(CenterFields.snooze),
  expiresAt: Schema.optionalKey(CenterFields.expiresAt),
  resolvedAt: Schema.optionalKey(CenterFields.resolvedAt),
  resolution: Schema.optionalKey(CenterFields.resolution),
})
export const InboxEvent = Schema.Union([
  Schema.TaggedStruct('Snapshot', { items: Schema.Array(WatchedItem), cursor: Millis }),
  Schema.TaggedStruct('Upserted', { item: WatchedItem, cursor: Millis }),
  Schema.TaggedStruct('Removed', { id: Schema.String, cursor: Millis }),
])
export type InboxEvent = typeof InboxEvent.Type

const InboxCounts = Schema.Struct({
  unseen: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  unread: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  needsYou: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** Unread rows per tab (`inInboxTab`): a tab's own count. */
  forYou: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  needsAction: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  agents: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /**
   * The one number every surface draws for the person's inbox: the unread rows of `badgeTabs`, which `inbox.badge` names
   * (`for-you` by default: For you plus Needs action, never the agents' runs). The server decides it; no view adds two
   * numbers of its own.
   */
  badge: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** The tabs `badge` counts: what a surface drops when it reads rows before this answer comes again. */
  badgeTabs: Schema.Array(InboxTab),
  /** One entry per kind, in `attentionKinds` order, counting unread rows only. */
  byKind: Schema.Array(Schema.Struct({ kind: AttentionKind, unread: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) })),
})

export class InboxStorageFailure extends Schema.TaggedError<InboxStorageFailure>()('InboxStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class InboxItemNotFound extends Schema.TaggedError<InboxItemNotFound>()('InboxItemNotFound', {
  ids: Schema.Array(Schema.String),
  hint: Schema.String,
}) {}

const InboxError = Schema.Union([InboxStorageFailure, InboxItemNotFound])

export const inboxAct = defineOperation({
  id: 'inbox.act',
  kind: 'mutation',
  exposure: ['default'],
  description: 'Run an offered action on your current inbox item. Runs only when the person asked; refresh the item to get its eventId.',
  input: Schema.Struct({ id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)), ...NotificationClick.fields }),
  output: Schema.Void,
  error: Schema.Union([InboxItemNotFound, InboxStorageFailure, ActionNotAllowed, NotificationClosed, NotificationActionFailed]),
})

const StatusFilter = Schema.optionalKey(Schema.Literals(['unread', 'all']))
const Limit = Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 })))
const SeenIds = Schema.NonEmptyArray(Schema.String).check(Schema.isMaxLength(200))
const filters = {
  status: StatusFilter,
  view: Schema.optionalKey(InboxView),
  thread: Schema.optionalKey(Schema.String),
  kind: Schema.optionalKey(Schema.String),
  severity: Schema.optionalKey(NotificationSeverity),
  subject: Schema.optionalKey(Schema.String),
}

const stateMutation = <const Id extends string>(id: Id, description: string) =>
  defineOperation({
    id,
    kind: 'mutation',
    exposure: ['default'],
    description,
    input: Schema.Struct({ ids: SeenIds }),
    output: Schema.Struct({ marked: Schema.Int }),
    error: InboxError,
  })

export const inboxGet = defineOperation({
  id: 'inbox.get',
  kind: 'query',
  exposure: ['default'],
  description: 'Get one item owned by the calling participant.',
  input: Schema.Struct({ id: Schema.String }),
  output: InboxItem,
  error: InboxError,
})
export const inboxMarkSeen = stateMutation('inbox.markSeen', 'Mark your inbox items seen without marking them read. Runs only when the person asked.')
export const inboxMarkUnread = stateMutation('inbox.markUnread', 'Mark your inbox items unread. Runs only when the person asked.')
export const inboxArchive = stateMutation('inbox.archive', 'Archive selected items in your inbox. Runs only when the person asked.')
export const inboxUnarchive = stateMutation('inbox.unarchive', 'Unarchive selected items in your inbox. Runs only when the person asked.')
export const inboxSnooze = defineOperation({
  id: 'inbox.snooze',
  kind: 'mutation',
  exposure: ['default'],
  description: 'Snooze or unsnooze selected items in your inbox. Runs only when the person asked.',
  input: Schema.Struct({ ids: SeenIds, snooze: Schema.NullOr(InboxSnooze) }),
  output: Schema.Struct({ marked: Schema.Int }),
  error: InboxError,
})

export const inboxList = defineOperation({
  id: 'inbox.list',
  kind: 'query',
  exposure: ['default'],
  description:
    'Your inbox, needs-you first (permission requests, questions and decisions awaiting you), then newest. Unread unless status="all". Instead choose a tab: for-you (mentions, replies in your discussions, direct mail), needs-action (permission requests, questions and decisions awaiting you), agents (finished/failed runs, agent/system notifications), needs-you, unread, snoozed, archived or answered (requests with who answered). Filter by thread.',
  input: Schema.Struct({ ...filters, limit: Limit, cursor: Schema.optionalKey(Schema.String), group: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Struct({
    items: Schema.Array(InboxItem),
    nextCursor: Schema.optionalKey(Schema.String),
    groups: Schema.optionalKey(Schema.Array(Schema.Struct({ key: Schema.String, ids: Schema.Array(Schema.String) }))),
  }),
  error: InboxStorageFailure,
})

/** How many unread inbox rows the caller holds per thread: one grouped read for a whole page of thread rows. */
export const inboxThreadCounts = defineOperation({
  id: 'inbox.threadCounts',
  kind: 'query',
  description:
    'Internal to `threads.facts`: how many unread inbox rows the calling participant holds on each of these threads, in one grouped read. Not exposed. Read-only.',
  input: Schema.Struct({ threads: Schema.Array(Schema.String).check(Schema.isMaxLength(100)) }),
  output: Schema.Struct({ counts: Schema.Array(Schema.Struct({ thread: Schema.String, count: Schema.Int })) }),
  error: InboxStorageFailure,
})

export const inboxWatch = defineOperation({
  id: 'inbox.watch',
  kind: 'subscription',
  exposure: ['default'],
  description:
    'Live feed of the calling participant’s inbox: a snapshot of the current rows, then one event per change. Reconnect with the last `cursor` you saw to resume without gaps or duplicates.',
  input: Schema.Struct({ after: Schema.optionalKey(Millis), ...filters }),
  output: InboxEvent,
  error: InboxStorageFailure,
  // A reload restarts from the last cursor and re-sends the snapshot, so new contributions apply without replaying.
  onGenerationChange: 'restart',
  resume: { cursor: event => String(event.cursor), from: (input, cursor) => ({ ...input, after: Number(cursor) }) },
})

/**
 * The page's change signal: one element per change to the caller's inbox, naming the changed row's kind, never the row.
 * The bell, the thread rows' badges and every declared count read their own small answer on it, so a closed Notifications
 * panel costs no snapshot. A count of one kind skips the other kinds in the page, so all of them share one subscription.
 * Served to `ui`, the audience a page carries: an island that follows it must be allowed to call it, or the bell and
 * the row badges leave their slots on the refusal. A plain client token gains nothing, since it never follows it.
 */
export const inboxChanges = defineOperation({
  id: 'inbox.changes',
  kind: 'subscription',
  exposure: ['ui'],
  description:
    'One event per change to the calling participant’s inbox, with the `kind` of the changed row when it is known: a signal to read counts again. Internal to the web UI.',
  input: Schema.Struct({}),
  output: Schema.Struct({ kind: Schema.optionalKey(Schema.String) }),
  error: InboxStorageFailure,
  onGenerationChange: 'restart',
})

/** One thread's badge: its unread unsettled rows, a repeated ask counted once. */
export const ThreadBadge = Schema.Struct({
  thread: Schema.String,
  /** Every unread unsettled row, a repeated ask once: the count a thread row shows. */
  unread: Schema.Int,
  /** The ones that wait on the person (an approval): all an open thread still shows. */
  waiting: Schema.Int,
  /** Rows the person reads by picking the thread: the unread ones that do not wait. */
  readable: Schema.Int,
})
export type ThreadBadge = typeof ThreadBadge.Type

/**
 * The thread rows' badges in one grouped read: counts only, so a page with every row drawn reads a few hundred bytes.
 * Served to `ui`, the audience a page carries: the row badge island reads it, and a refusal takes the badge away.
 */
export const inboxThreadBadges = defineOperation({
  id: 'inbox.threadBadges',
  kind: 'query',
  exposure: ['ui'],
  description: 'Internal to the thread rows: per thread, how many unread inbox rows the calling participant holds and how many wait on them. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ threads: Schema.Array(ThreadBadge) }),
  error: InboxStorageFailure,
})

export class ThreadBadges {
  /** The badges of the active groups given (`count` rows alike each): a repeated ask counts once, an approval also as waiting. */
  static readonly of = (
    groups: ReadonlyArray<Omit<FoldableRow, 'createdAt'> & { readonly kind: string; readonly unread: boolean; readonly count: number }>,
  ): ReadonlyArray<ThreadBadge> => {
    const threads = new Map<string, { asks: Set<string>; waitingAsks: Set<string>; unread: number; waiting: number; readable: number }>()
    for (const group of groups) {
      if (group.thread === null || !group.unread) continue
      const badge = threads.get(group.thread) ?? { asks: new Set<string>(), waitingAsks: new Set<string>(), unread: 0, waiting: 0, readable: 0 }
      threads.set(group.thread, badge)
      const waits = group.kind === 'needsApproval'
      const ask = RepeatedAsks.key(group)
      if (ask === null) {
        badge.unread += group.count
        if (waits) badge.waiting += group.count
      } else {
        badge.asks.add(ask)
        if (waits) badge.waitingAsks.add(ask)
      }
      if (!waits) badge.readable += group.count
    }
    return Array.from(threads, ([thread, badge]) => ({
      thread,
      unread: badge.unread + badge.asks.size,
      waiting: badge.waiting + badge.waitingAsks.size,
      readable: badge.readable,
    }))
  }
}

export const inboxMarkRead = defineOperation({
  id: 'inbox.markRead',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Mark inbox rows read. Unknown ids, or ids of another participant, fail with `InboxItemNotFound` and nothing changes. Runs only when the person asked.',
  // A non-empty array, spelled so the JSON Schema keeps `items` and no `prefixItems`: the CLI reads that as
  // `notre inbox read <id…>` (a variadic argument, repeatable as `--ids`), while a tuple-narrowed array would make the ids
  // one `--ids` JSON flag. The rule is the same one `SeenIds` needs to move to when its write verbs get their spelling.
  input: Schema.Struct({ ids: Schema.Array(Schema.String).check(Schema.isMinLength(1)) }),
  output: Schema.Struct({ marked: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }),
  error: InboxError,
})

export const inboxMarkAllRead = defineOperation({
  id: 'inbox.markAllRead',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Mark every unread inbox row read, or only the rows of one `thread` or one `view` (the same tabs as `inbox.list`). Runs only when the person asked.',
  input: Schema.Struct({
    thread: Schema.optionalKey(Schema.String),
    view: Schema.optionalKey(InboxView).annotate({
      description: 'Mark only one tab of `inbox.list` read (`for-you`, `needs-action`, `agents` or another); omitted marks every unread row.',
    }),
  }),
  output: Schema.Struct({ marked: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }),
  error: InboxStorageFailure,
})

export const inboxCounts = defineOperation({
  id: 'inbox.counts',
  kind: 'query',
  exposure: ['default'],
  description: 'Badge counts for the calling participant’s inbox: unread rows, how many need the participant, and unread rows per kind.',
  input: Schema.Struct({}),
  output: InboxCounts,
  error: InboxStorageFailure,
})

/** The provenance of the notice a row carries: who stored it, which of its kinds, and the subject a surface would open. */
const ReadReceiptNotice = Schema.Struct({
  producer: Schema.String,
  kind: Schema.String,
  kindVersion: Schema.Int,
  subject: Schema.Struct({ kind: Schema.String, id: Schema.String }),
})

/**
 * One read transition the inbox committed: the row, its full recipient key (installation and participant id), when it
 * changed, and the provenance of its notice. A contributor settles what a read means for the source it stores; the
 * notice's display text never travels, so a row's wording cannot claim another producer's fact.
 */
export const InboxReadReceipt = Schema.Struct({
  item: Schema.String,
  participant: ParticipantRef,
  readAt: Millis,
  /** The stored notice's provenance; null for a derived row (a run's attention row, a mention). */
  notice: Schema.NullOr(ReadReceiptNotice),
})
export type InboxReadReceipt = typeof InboxReadReceipt.Type

/**
 * The committed-read seam: every read the inbox commits — `inbox.markRead` and `inbox.markAllRead` alike — announces the
 * rows that actually changed, one receipt each. A plugin that stores what a notice is about contributes a `finalize` tap
 * to settle it (agent-mail marks the message read from the notice's producer, kind and subject, and from the receipt's
 * recipient). Internal: the inbox is the only emitter, and no transport, CLI, MCP or peer exposure names it.
 */
export const inboxReadCommitted = defineOperation({
  id: 'inbox.readCommitted',
  kind: 'mutation',
  description:
    'Internal to the inbox plugin: the read transitions the inbox just committed, one receipt per changed row with its full recipient key and its notification’s provenance. Contribute a finalize tap to settle what a read means for a source. Runs only when the recipient marks items read.',
  input: Schema.Struct({ receipts: Schema.Array(InboxReadReceipt) }),
  output: Schema.Struct({ receipts: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }),
})

export const notificationsSend = defineOperation({
  id: 'notifications.send',
  kind: 'mutation',
  description:
    'Record a notification in a participant’s inbox and hand it to the delivery plugins. Delivery is best effort and never fails the call. Runs only when the person asked to notify.',
  input: Schema.Struct({
    participant: ParticipantRef,
    title: Title,
    body: Body,
    url: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2_000))),
    /** The thread the notification belongs to, so the thread's unread badge counts it. */
    thread: Schema.optionalKey(Schema.String),
    source: Schema.optionalKey(NotificationSource),
    /**
     * The channels and sound this one notice uses, instead of the category a kind and source match: what a settings
     * surface's test notice needs, so it reaches exactly the channels that row has checked.
     */
    route: Schema.optionalKey(NotificationRoute),
  }),
  output: AttentionItem,
  error: InboxStorageFailure,
})

const TerminalNotificationInput = Schema.Struct({
  title: Schema.String.check(Schema.isMaxLength(2_000)),
  body: Schema.String.check(Schema.isMaxLength(8_192)),
  key: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(500)).annotate({
      description: 'Names this one notification within its source, so a caller that may read the same output twice records it once. Omitted: always recorded.',
    }),
  ),
})

export const notificationsTerminal = defineOperation({
  id: 'notifications.terminal',
  kind: 'mutation',
  description:
    'Records the notifications a program asked for with terminal escapes (OSC 9, OSC 99, OSC 777) in the inbox of the human behind the call (or `participant`), with their source. Called by plugins that read program output (processes, shell, external agent CLIs); returns nothing recorded when `terminalNotifications` is off. Runs only when a program the person started asked to notify.',
  input: Schema.Struct({
    source: NotificationSource,
    thread: Schema.optionalKey(Schema.String),
    participant: Schema.optionalKey(ParticipantRef),
    notifications: Schema.NonEmptyArray(TerminalNotificationInput),
  }),
  output: Schema.Struct({ items: Schema.Array(AttentionItem) }),
  error: InboxStorageFailure,
})

/**
 * Which center event a delivered row comes from: the routing question again, plus the subject's label. A channel that
 * routes per device (web push) asks the router with it, and a channel that shows the event (a phone push) prints the label
 * a person compares, never the subject id (a request id) nor the body or payload. Absent on rows no event produced.
 */
export const DeliveredEvent = Schema.Struct({
  kind: Schema.String,
  severity: Schema.Literals(['blocking', 'failed', 'ready', 'info']),
  subject: Schema.Struct({ kind: Schema.String, id: Schema.String, label: Schema.optionalKey(Schema.String) }),
})
export type DeliveredEvent = typeof DeliveredEvent.Type

/**
 * The delivery contribution point: after an item is recorded, the inbox calls this operation so delivery plugins can
 * send it (desktop, web push, mobile). Contribute an `observe` tap on its `Succeeded` event. `notify: false` means the
 * recipient already watches the thread, so external channels stay quiet while the item is still recorded. Internal:
 * callers use `notifications.send`; no plugin implements it (the inbox default echoes the item).
 */
export const notificationsDeliver = defineOperation({
  id: 'notifications.deliver',
  kind: 'mutation',
  description:
    'Internal to the inbox plugin: delivers one recorded item to the configured channels. Contribute an observe tap; delivery must be best effort and isolated. Runs only when the person asked.',
  input: Schema.Struct({ item: AttentionItem, notify: Schema.Boolean, route: NotificationRoute, event: Schema.optionalKey(DeliveredEvent) }),
  output: AttentionItem,
  error: InboxStorageFailure,
})

/** The effective category list: the configured entries first, then every default they do not replace. */
export const notificationsCategories = defineOperation({
  id: 'notifications.categories',
  kind: 'query',
  description:
    'The effective notification categories, in match order: each says which kinds and sources it covers, and which channels and sound a matching row gets. Configure them with `inbox.categories`.',
  input: Schema.Struct({}),
  output: Schema.Struct({ categories: Schema.Array(NotificationCategory) }),
})

/** Which category a kind and source route to: first match wins, `other` when nothing matches. */
export const notificationsRoute = defineOperation({
  id: 'notifications.route',
  kind: 'query',
  description: 'Which channels and sound a notification category uses for one kind and source: the route a recorded row would take. First match wins.',
  input: Schema.Struct({ kind: AttentionKind, source: Schema.optionalKey(NotificationSource) }),
  output: NotificationRoute,
})

export const operations = [
  notifyAct,
  inboxAct,
  notifyPublish,
  notifyResolve,
  inboxGet,
  inboxMarkSeen,
  inboxMarkUnread,
  inboxArchive,
  inboxUnarchive,
  inboxSnooze,
  inboxList,
  inboxThreadCounts,
  inboxThreadBadges,
  inboxWatch,
  inboxChanges,
  inboxMarkRead,
  inboxMarkAllRead,
  inboxReadCommitted,
  inboxCounts,
  notificationsSend,
  notificationsTerminal,
  notificationsDeliver,
  notificationsCategories,
  notificationsRoute,
] as const
