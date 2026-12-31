import { contribute, type EachContribution } from '@notrecode/kernel/contribution'
import { CallerGrant, CurrentInvocation, type Invocation, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { invoke, Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { repeatWhileCurrent } from '@notrecode/kernel/repeat-while-current'
import { definePlugin } from '@notrecode/kernel/plugin'
import { processState } from '@notrecode/kernel/process-state'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { leftoverFailure, leftoversRelease, leftoversReleaseCheck, type OwnedRecord } from '@notrecode/leftovers/contracts'
import { reportHealth } from '@notrecode/health/contracts'
import { ApprovalQuestions } from '@notrecode/runtime-contracts/approval-buttons'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { type ApprovalView, contributeUi, type UiContribution } from '@notrecode/runtime-contracts/ui'
import { ApprovalViews, uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { entries as catalogRows } from './exposures.ts'
import { threadFactsContribution } from './thread-facts.ts'
import { emailSettingsSection, needsYouStatus, notificationsLauncher, notificationsPanel, rowBadge, unreadStatus } from './ui-metadata.ts'
import { migrate } from '@notrecode/storage'
import { decodePageSettingsUrl } from '@notrecode/web-plugin/page-settings-url'
import {
  type NotificationEvent,
  type NotificationKind,
  type NotificationRecipient,
  notifyAct,
  notifyPublish,
  notifyResolve,
  type PublishReceipt,
  type RouteRequest,
} from '@notrecode/runtime-contracts/notifications'
import { approvalDigest } from '@notrecode/runs/authoring'
import {
  runsApprove,
  runsAsked,
  runsCancel,
  runsList,
  runsPause,
  runsRecover,
  runsReject,
  runsResume,
  runsRetry,
  runsStart,
  type RunSummary,
} from '@notrecode/runs/contracts'
import { runsRested } from '@notrecode/runs/rested'
import { threadsAncestry } from '@notrecode/threads/ancestry'
import { type Message, messagesList, messagesSend, ParticipantRef, presenceGet, type Thread, threadsGet, threadsMany } from '@notrecode/threads/contracts'
import { EventBus, type EventBusShape, EventTopic } from '@notrecode/events-bus'
import { Array, Clock, Effect, Option, Queue, Ref, Result, Schema, Semaphore, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { effectiveCategories, routeFor } from './categories.ts'
import {
  type AttentionItem,
  type DeliveredEvent,
  type InboxAnchor,
  type InboxAnswer,
  type AttentionKind,
  attentionKinds,
  inboxAct,
  inboxArchive,
  inboxCounts,
  RepeatedAsks,
  inboxGet,
  type InboxItem,
  inboxList,
  inboxMarkAllRead,
  inboxMarkRead,
  inboxMarkSeen,
  inboxMarkUnread,
  inboxReadCommitted,
  type InboxReadReceipt,
  inboxSnooze,
  inboxThreadCounts,
  inboxThreadBadges,
  inboxChanges,
  ThreadBadges,
  inboxUnarchive,
  InboxEvent,
  inboxWatch,
  InboxStorageFailure,
  type InboxBadge,
  needsYou,
  inInboxTab,
  InboxBadges,
  notificationsCategories,
  notificationsDeliver,
  notificationsRoute,
  notificationsSend,
  type NotificationCategory,
  type NotificationChannel,
  type NotificationRoute,
  type NotificationSource,
  notificationsTerminal,
  operations,
} from './contracts.ts'
import { type MentionCandidate, parseMentions, resolveMentions } from './mentions.ts'
import { RunTitles } from './run-titles.ts'
import { executeAction, neutralRefusal } from './center/actions.ts'
import { CenterModel } from './center/model.ts'
import { type AudienceResolver, type InboxTab, routeRequestOf } from './center/storage-contract.ts'
import { type InboxChange, type InboxRemoval, InboxStoreIdentity, type ItemFilter, makeStore, migrations, type RecipientChange } from './store.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { isGuestSubject } from '@notrecode/runtime-contracts/guests'

/** What a mention comes from: a message or a comment, in a thread, by an author (who is never notified of it). */
interface MentionSource {
  readonly thread: string
  readonly author: ParticipantRef
  readonly onBehalfOf: ParticipantRef | null
}

/** One text another plugin wrote in a thread, whose `@name` mentions become `mentioned` rows like a message's. */
interface Mention extends MentionSource {
  /** Unique per source (a comment id): one row per mentioned participant and source. */
  readonly id: string
  readonly text: string
  /** The row's title: "Lee mentioned you in a comment". */
  readonly title: string
  /** Where in the thread the rows open: the message or tool call the text hangs on. */
  readonly anchor?: InboxAnchor | undefined
  /**
   * On a reply (multiplayer M27): the people already in its discussion, each with their row's title ("Sam replied to your
   * comment"). Each who may still read the thread gets a `replied` row, unless the text mentions them or they wrote it.
   */
  readonly discussion?: ReadonlyArray<{ readonly participant: ParticipantRef; readonly title: string }> | undefined
}

/**
 * A plugin's observer of its own write, handed the inbox's recorder: the composition wires it (the comments plugin's
 * `comments.add`), so neither plugin imports the other.
 */
type MentionObserver = (record: (mention: Mention) => Effect.Effect<void, never, Kernel>) => EachContribution

const { itemNotFound, recipientKey } = InboxStoreIdentity

/** How many threads one `threads.many` call takes. */
const threadsPerRead = 100

export interface InboxOptions {
  /**
   * Participants `@name` mentions can resolve to even before they post in the thread. A thread's own participants
   * (creator, message authors, watchers) are always resolved; this directory adds names and agents outside it.
   */
  readonly directory?: ReadonlyArray<MentionCandidate> | undefined
  /**
   * Record what programs ask for with terminal escapes (OSC 9/99/777, through `notifications.terminal`). Default true:
   * a program only sends one when it wants attention. `false` records nothing; the escapes are still stripped from
   * displayed output.
   */
  readonly terminalNotifications?: boolean | undefined
  /**
   * What `inbox.counts` names as the person's number, the one every badge draws: `for-you` (default) counts the unread
   * For you and Needs action rows, never the agents' runs; `everything` counts every unread row.
   */
  readonly badge?: InboxBadge | undefined
  /**
   * Notification categories, in match order: which rows go to the desktop, to web push and to the in-app badge, and
   * which OS sound plays (`null` = silent). An entry whose id matches a default replaces it; the remaining defaults
   * follow the configured entries. Absent = the defaults.
   */
  readonly categories?: ReadonlyArray<NotificationCategory> | undefined
  /** Trusted construction-time allowlist; remote grants cannot act as a producer. */
  readonly notificationKinds?: ReadonlyArray<{ readonly kind: NotificationKind<unknown>; readonly owner: ParticipantRef }> | undefined
  /** Other plugins' texts whose mentions reach the inbox (a person's comment on a message), each observing its own write. */
  readonly mentionObservers?: ReadonlyArray<MentionObserver> | undefined
  /** Installation owner for the default Owner audience; never inferred from the publisher. */
  readonly notificationOwner?: Participant | undefined
  /**
   * Optional trusted audience resolver, replacing the default Participant, Caller and configured Owner support. It takes
   * the routing contract's question and answers the routing contract's recipients, so the same composed resolver serves
   * the center and the router.
   */
  readonly resolveAudience?: AudienceResolver | undefined
  /**
   * The delivery policy: who a committed notice may interrupt and on which channels, asked once per published event. The
   * runtime composes the installed router here, because the router is a plugin and the center must neither import it nor
   * be its only caller. Absent, each category routes alone, exactly as it did before routing existed.
   */
  readonly deliveryPolicy?: DeliveryPolicy | undefined
  /**
   * When an hourly pass archives rows nobody needs to see again (`store.autoArchive`). Nothing is deleted: an archived row
   * stays listable and a material new event unarchives it. Each age at 0 turns its rule off.
   */
  readonly autoArchive?:
    | { readonly readHours?: number | undefined; readonly unreadDays?: number | undefined; readonly failedReadDays?: number | undefined }
    | undefined
}

/** One recipient a policy allows to be interrupted, with the channels it allows here, in the inbox's own vocabulary. */
interface ReviewedRecipient {
  readonly participant: NotificationRecipient
  readonly channels: ReadonlyArray<NotificationChannel>
}

/**
 * Why the installed policy could not answer: `problem` is bounded so a policy that keeps refusing folds into one health
 * row, `detail` carries the specific reason, and `hint` the one next step.
 */
interface DeliveryRefusal {
  readonly problem: string
  readonly hint: string
  readonly detail: string
}

/**
 * The delivery-policy seam. `review` answers `None` when nothing routes notifications (the categories then decide alone)
 * and fails with the typed refusal when the router refused, could not read its rows or could not name an audience.
 */
interface DeliveryPolicy {
  readonly review: (request: RouteRequest) => Effect.Effect<Option.Option<ReadonlyArray<ReviewedRecipient>>, DeliveryRefusal, Kernel>
}

/** What the row of an ask reads of its question (`questions.get`): decoded here, so the inbox carries no agent-loop contract. */
const decodeAskedQuestion = Schema.decodeUnknownOption(
  Schema.Struct({
    id: Schema.String,
    question: Schema.String,
    status: Schema.String,
    multiSelect: Schema.Boolean,
    options: Schema.Array(Schema.Struct({ label: Schema.String, description: Schema.optionalKey(Schema.String) })),
    /** A visual review: the row's Open shows it over its thread instead of a form (`page.agentloop.review.open`). */
    review: Schema.optionalKey(Schema.Unknown),
    /** A mockup set, opened over its thread the same way. */
    mockup: Schema.optionalKey(Schema.Unknown),
  }),
)

const Published = Schema.Struct({ participant: Schema.String, cursor: Schema.Number, id: Schema.String, kind: Schema.optionalKey(Schema.String) })

/** The change feed on the event bus: every process sharing the bus backend sees it. */
const inboxTopic = EventTopic.make({ name: 'inbox.center.changes', schema: Published })

/** The bus and the write order for one database, kept across kernel reloads by the shared `SqlClient`. */
interface Live {
  readonly bus: EventBusShape
  readonly writes: Semaphore.Semaphore
  /** Wakes the auto-archive pass early when a row lands here; the pass also looks once an hour on its own. One signal. */
  readonly poke: Queue.Queue<void>
}

const lives = processState({ key: '@notrecode/inbox/plugin#lives', make: () => new WeakMap<SqlClient.SqlClient, Live>() })

const liveFor = Effect.fn('live for')(function* (sql: SqlClient.SqlClient) {
  const existing = lives.get(sql)
  if (existing) return existing
  // One pending signal, never a backlog: a pass reads the whole table, so a hundred rows landing wake it once.
  const created: Live = { bus: yield* EventBus, writes: yield* Semaphore.make(1), poke: yield* Queue.sliding<void>(1) }

  const live = lives.get(sql) ?? created
  lives.set(sql, live)
  return live
})

/**
 * How much each of the inbox's own rows asks of quiet hours: the severity is what the router weighs against a person's
 * quiet window (its default breakthrough is `blocking`). An approval is not `blocking` here on purpose: no DECIDED
 * decision lets an approval interrupt quiet hours (PR #82 review), so it waits like a mention until the person's own
 * window says it may break through, or the owner decides otherwise.
 */
const ownSeverity = {
  needsApproval: 'info',
  failed: 'failed',
  mentioned: 'info',
  replied: 'info',
  finished: 'ready',
  notification: 'info',
} satisfies Readonly<Record<AttentionKind, DeliveredEvent['severity']>>

/**
 * What the router is asked about one of the inbox's own rows, and what a per-device channel asks it again: the kind under
 * the inbox's namespace (`inbox.mentioned`, the id `decidersOf` already uses for approvals) and the thing a person mutes
 * (the run, else the thread, else the row). No label: an own row's push shows its title only, as it always did.
 */
const ownEvent = (item: AttentionItem): DeliveredEvent => ({
  kind: `inbox.${item.kind}`,
  severity: ownSeverity[item.kind],
  subject:
    item.runId !== null ? { kind: 'run', id: item.runId } : item.thread !== null ? { kind: 'thread', id: item.thread } : { kind: 'inbox.item', id: item.id },
})

/**
 * The inbox asking in-process on a recipient's behalf, from that recipient's installation (null for this one): a
 * Participant audience is read as the asker's installation, which is how a federated `alice@B` stays herself.
 */
const inboxAsking = (installation: string | null, correlationId: string): Invocation => ({
  participant: installation === null ? { id: 'inbox', kind: 'service' } : { id: 'inbox', kind: 'service', installation },
  scope: {},
  correlationId,
})

const toRef = (participant: Participant): ParticipantRef => ({
  id: participant.id,
  kind: participant.kind,
  installation: participant.installation ?? null,
})

/** The human a participant acts for: itself, or the one its `onBehalfOf` chain reaches (a subagent's subagent has two agents before). */
const humanBehind = (participant: Participant): ParticipantRef | undefined => {
  if (participant.kind === 'human') return toRef(participant)
  return participant.onBehalfOf === undefined ? undefined : humanBehind(participant.onBehalfOf)
}

const directHuman = (participant: Participant): ParticipantRef | undefined => (participant.kind === 'human' ? toRef(participant) : undefined)

const uniqueParticipants = (participants: ReadonlyArray<ParticipantRef>) => [
  ...new Map(participants.map(participant => [recipientKey(participant), participant])).values(),
]

const receipt = { _tag: 'Accepted' } satisfies PublishReceipt
const refused = (message: string): PublishReceipt => ({ _tag: 'Failed', message })
const kindKey = (producer: string, kind: string, version: number) => JSON.stringify([producer, kind, version])

/** The run waits for the person to start it in its project, whose settings no process here applies (`RunSummary.held`). */
const heldForYou = (run: RunSummary) => run.held?.needsYou === true

const attentionKindFor = (run: RunSummary): AttentionKind | undefined => {
  const { state } = run
  if (heldForYou(run)) return 'needsApproval'
  if (state === 'waitingApproval') return 'needsApproval'
  if (state === 'failed') return 'failed'
  if (state === 'completed') return 'finished'
  return undefined
}

/** What one recipient should see for a run, and whether external channels may deliver it. */
interface RunRecipient {
  readonly participant: ParticipantRef
  readonly kind: AttentionKind
  readonly title: string
  readonly body: string
  readonly notify: boolean
  /** The row lands read: the person just answered the question this run waited on, so its end is no news to them. */
  readonly seen?: boolean
}

const runBody = (kind: AttentionKind, run: RunSummary, thread: Thread | undefined, parent: Thread | undefined): string => {
  if (run.held?.needsYou === true)
    return `${run.held.why} ${run.held.untrusted ? 'Trust the project in the thread, or run it' : 'Run it'} from the project folder: \`${run.held.command}\``
  if (kind === 'needsApproval') {
    const reason = run.pendingApproval?.reason ?? `Run ${run.runId} is waiting for a person’s permission.`
    return parent === undefined ? reason : `${reason}\nIn a thread started from “${parent.title}”.`
  }
  if (kind === 'failed') return run.reason ?? `Run ${run.runId} (${run.kind}) failed; retry it with runs.retry.`
  return thread === undefined ? `Run ${run.runId} completed.` : `Completed in “${thread.title}”.`
}

/** `/inbox`: the Notifications panel on the page; a terminal lists what is unread (`--status all` for everything). */
const inboxCommand = {
  _tag: 'ComposerCommand',
  plugin: 'inbox',
  id: 'inbox.open',
  slash: 'inbox',
  title: 'Inbox',
  description: 'What needs you: notifications and questions that wait.',
  icon: 'bell',
  section: 'commands',
  run: { _tag: 'Page', command: 'page.panel.open', input: { kind: 'notification-inbox' } },
  terminal: { _tag: 'Operation', operation: 'inbox.list', input: { status: 'unread' } },
} satisfies UiContribution

/**
 * The inbox: per-participant attention rows derived from run and message events through `observe` contributions (no
 * polling), plus generic notifications and a delivery contribution point. Setup needs the `SqlClient` the entry point
 * provides and applies this plugin's migrations.
 */
export const makeInboxPlugin = (options: InboxOptions = {}) =>
  definePlugin({
    id: 'inbox',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'inbox', migrations })
      const store = makeStore({ sql })
      const live = yield* liveFor(sql)
      const directory = options.directory ?? []
      const categories = effectiveCategories(options.categories)
      const kinds = new Map<string, NonNullable<InboxOptions['notificationKinds']>[number]>()
      const kindOwners = new Map<string, ParticipantRef>()
      yield* Effect.forEach(
        options.notificationKinds ?? [],
        entry => {
          const key = kindKey(entry.kind.producer, entry.kind.id, entry.kind.version)
          const family = JSON.stringify([entry.kind.producer, entry.kind.id])
          const prior = kinds.get(key)
          const owner = kindOwners.get(family)
          if (
            (prior !== undefined && prior.kind.definition !== entry.kind.definition) ||
            (owner !== undefined && (recipientKey(owner) !== recipientKey(entry.owner) || owner.kind !== entry.owner.kind))
          ) {
            return Effect.fail(
              new InboxStorageFailure({
                message: `Conflicting registration for ${entry.kind.id}`,
                hint: 'Configure exactly one producer owner for each notification kind.',
              }),
            )
          }
          kinds.set(key, entry)
          kindOwners.set(family, entry.owner)
          return Effect.void
        },
        { discard: true },
      )
      /** The kinds whose rows offer decisions: what the `answered` view may list once one is answered (M68). */
      const answerable = [...kinds.values()].flatMap(entry =>
        (entry.kind.definition.actions ?? []).length === 0 ? [] : [{ producer: entry.kind.producer, kind: entry.kind.id }],
      )
      const withWrites = <A, E, R>(effect: Effect.Effect<A, E, R>) => Semaphore.withPermit(live.writes)(effect)

      /**
       * What one committed row tells the source it came from: the row's own recipient key, and the provenance of its
       * notice rather than its wording, so only the producer that stored it can act on it.
       */
      const receiptOf = (change: InboxChange, readAt: number): InboxReadReceipt => {
        const notice = change.item.notification
        return {
          item: change.item.id,
          participant: change.item.participant,
          readAt,
          notice:
            notice === null
              ? null
              : {
                  producer: notice.producer,
                  kind: notice.kind,
                  kindVersion: notice.kindVersion,
                  subject: { kind: notice.subject.kind, id: notice.subject.id },
                },
        }
      }

      /**
       * Announces the reads one write committed, after the rows are stored: a contributor settles what a read means for
       * the source it owns (agent-mail marks the message read). Best effort by design, like delivery — the rows are read
       * whether or not a contributor is loaded or succeeds.
       */
      const announceReads = (input: { readonly change: RecipientChange; readonly changes: ReadonlyArray<InboxChange>; readonly at: number }) =>
        input.change._tag !== 'Read' || input.changes.length === 0
          ? Effect.void
          : invoke(inboxReadCommitted, { receipts: input.changes.map(change => receiptOf(change, input.at)) }).pipe(
              Effect.asVoid,
              Effect.catchCause(cause =>
                Effect.logWarning('inbox: announcing a committed read failed; the rows are read and the source keeps its own state', {
                  cause: String(cause),
                }),
              ),
            )

      const logFailure = (what: string) =>
        Effect.catchCause(cause =>
          Effect.andThen(
            Effect.logWarning(`inbox: ${what}; the operation it observed is unaffected`, { cause: String(cause) }),
            reportHealth({
              source: 'inbox.observer',
              problem: `inbox: ${what}`,
              hint: 'The item is missing from the inbox; check that the SQLite database under NOTRECODE_HOME is writable. The run or message itself is unaffected (runs.list, messages.list).',
              cause,
            }),
          ),
        )

      const publish = (change: InboxChange) =>
        Effect.andThen(
          live.bus.publish(inboxTopic, {
            participant: recipientKey(change.item.participant),
            cursor: change.cursor,
            id: change.item.id,
            kind: change.item.kind,
          }),
          // A row that just landed or changed may be the first one a pass waits on: wake it instead of the next hour.
          Queue.offer(live.poke, undefined).pipe(Effect.asVoid),
        )

      const hour = 3_600_000
      const archiveAges = {
        readMs: (options.autoArchive?.readHours ?? 24) * hour,
        unreadMs: (options.autoArchive?.unreadDays ?? 7) * 24 * hour,
        failedReadMs: (options.autoArchive?.failedReadDays ?? 7) * 24 * hour,
      }
      /**
       * The next row's wait from now, never more than an hour: a row landing in this process wakes the pass itself, but a
       * row another process changed - or a machine suspended across the due time - must not leave it asleep for days.
       * A look with nothing due is one read: `null` is an inbox with no row queued, not a pass to run, and a pass there
       * writes an `UPDATE` that matches no row. That write takes SQLite's write lock, which a one-shot `notre` boot
       * behind a running server then waits on.
       */
      const waitForWork = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const due = yield* store.nextArchiveAt(archiveAges)
        if (due === null) return hour
        if (due > now) return Math.min(hour, due - now)
        const changes = yield* withWrites(store.autoArchive({ now, ...archiveAges }))
        yield* Effect.forEach(changes, publish, { discard: true })
        const next = yield* store.nextArchiveAt(archiveAges)

        return next === null ? hour : Math.min(hour, Math.max(1, next - (yield* Clock.currentTimeMillis)))
      })
      const untilNext = yield* Ref.make(hour)
      if (archiveAges.readMs > 0 || archiveAges.unreadMs > 0 || archiveAges.failedReadMs > 0)
        yield* Effect.forkScoped(
          waitForWork.pipe(
            Effect.catchCause(cause =>
              Effect.as(Effect.logWarning('inbox: an auto-archive pass failed; the next one retries', { cause: String(cause) }), hour),
            ),
            // At least one look an hour, sooner when a row is due sooner, and no poke needed for either: nothing due reads
            // once and writes nothing.
            Effect.flatMap(wait => Ref.set(untilNext, wait)),
            repeatWhileCurrent(
              yield* KernelHandle,
              Effect.flatMap(Ref.get(untilNext), wait => Effect.raceFirst(Effect.sleep(`${wait} millis`), Queue.take(live.poke))),
            ),
          ),
        )

      const publishRemoval = (removal: { readonly id: string; readonly cursor: number; readonly participant: string; readonly kind: string }) =>
        live.bus.publish(inboxTopic, {
          participant: removal.participant,
          cursor: removal.cursor,
          id: removal.id,
          kind: removal.kind,
        })

      /**
       * Best effort by design: delivery plugins observe `notifications.deliver`, and their failures must never fail the
       * call that recorded the item. `notify: false` keeps external channels quiet while the row still lands in the inbox.
       */
      const deliver = (item: AttentionItem, notify: boolean, route: NotificationRoute, event?: DeliveredEvent) =>
        invoke(notificationsDeliver, event === undefined ? { item, notify, route } : { item, notify, route, event }).pipe(
          Effect.asVoid,
          Effect.catchCause(cause =>
            Effect.andThen(
              Effect.logWarning('inbox: delivering an item failed; it is recorded and can be read with inbox.list', { cause: String(cause) }),
              reportHealth({
                source: 'inbox.delivery',
                problem: 'a delivery plugin failed to send an inbox item',
                hint: 'The item is still in the inbox (inbox.list); run `notre doctor` for the plugin that delivers it, or `notre plugins enable notification-os` for desktop popups.',
                cause,
              }),
            ),
          ),
        )

      /** Records one row and delivers it; undefined, and nothing delivered, when its key is already recorded. */
      const record = (input: {
        readonly participant: ParticipantRef
        readonly thread: string | null
        readonly runId: string | null
        readonly kind: AttentionKind
        readonly title: string
        readonly body: string
        readonly url: string | null
        readonly source?: NotificationSource | null
        /** Where in the thread the row opens (a comment's message or tool call). */
        readonly anchor?: InboxAnchor | undefined
        /** Who wrote what the row is about (a mention's or a reply's author), whose picture it shows. */
        readonly from?: ParticipantRef | undefined
        /** The route this notice takes instead of the category it matches (a settings surface's test notice). */
        readonly route?: NotificationRoute | null
        readonly dedupeKey: string
        readonly notify: boolean
      }) =>
        Effect.gen(function* () {
          if (input.thread !== null) {
            const thread = yield* threadOf(input.thread)
            if (thread?.temporary === true) return undefined
          }
          const at = yield* Clock.currentTimeMillis
          const route = input.route ?? routeFor({ categories, kind: input.kind, source: input.source ?? null })
          const row: AttentionItem = {
            id: WallClock.randomId(),
            participant: input.participant,
            thread: input.thread,
            runId: input.runId,
            kind: input.kind,
            needsYou: needsYou(input.kind),
            title: TextKit.clip({ text: input.title, max: 200 }),
            body: TextKit.clip({ text: input.body, max: 2_000 }),
            url: input.url,
            source: input.source ?? null,
            status: route.channels.includes('inApp') ? 'unread' : 'read',
            createdAt: at,
            updatedAt: at,
          }
          const anchored = input.anchor === undefined ? row : { ...row, anchor: input.anchor }
          const item = input.from === undefined ? anchored : { ...anchored, from: input.from }
          const change = yield* store.insert({ item, dedupeKey: input.dedupeKey })
          if (change === undefined) return undefined
          yield* publish(change)
          // A route the caller named (a settings surface's test notice) is that test's own; every other row is the
          // inbox's own interruption, which the person's rules and quiet hours decide like any event's.
          yield* input.route === undefined || input.route === null ? deliverOwn(change.item, input.notify, route) : deliver(change.item, input.notify, route)

          return item
        })

      const threadOf = (thread: string | null) =>
        thread === null
          ? Effect.succeed(undefined)
          : invoke(threadsGet, { thread }).pipe(
              Effect.catch(error => Effect.map(Effect.logDebug('inbox: thread unreadable', { error: String(error) }), () => undefined)),
            )

      /** The thread this one was started from: what a person knows it by, when an agent started it. */
      const parentOf = (thread: string) =>
        invoke(threadsAncestry, { threadId: thread }).pipe(
          Effect.flatMap(({ ancestors }) => threadOf(ancestors[0]?.threadId ?? null)),
          Effect.catch(error => Effect.map(Effect.logDebug('inbox: parent thread unreadable', { error: String(error) }), () => undefined)),
        )

      /** Presence is a per-process query; a failure means "nobody is watching", never a broken inbox. */
      const watcherIds = (thread: string) =>
        invoke(presenceGet, { thread }).pipe(
          Effect.map(presence => presence.watchers.map(watcher => watcher.id)),
          Effect.catch(error => Effect.map(Effect.logDebug('inbox: presence unreadable', { error: String(error) }), (): ReadonlyArray<string> => [])),
        )

      /**
       * Who an approval in this thread asks (multiplayer M10): the resolver's Deciders, asked by the inbox itself in-process
       * (never with the transport caller's grant, which may not enumerate people). `undefined` when no resolver is composed
       * or it refuses (no members plugin, nobody it knows): the turn's starter and the thread's creator then, as before.
       */
      const decidersOf = (run: RunSummary, thread: Thread, starter: ParticipantRef | undefined, invocation: Invocation) => {
        const resolve = options.resolveAudience
        if (resolve === undefined) return Effect.succeed(undefined)
        const audience: RouteRequest['audience'] =
          starter === undefined ? { _tag: 'Deciders', thread: thread.id } : { _tag: 'Deciders', thread: thread.id, starter: starter.id }
        const request: RouteRequest = {
          audience,
          kind: 'inbox.needsApproval',
          severity: 'blocking',
          subject: { kind: 'run', id: run.runId },
        }
        return resolve({ request, invocation }).pipe(
          Effect.map(found => found.flatMap(recipient => participantRefOf(recipient) ?? [])),
          Effect.provideService(CallerGrant, undefined),
          Effect.catch(error =>
            Effect.map(Effect.logDebug('inbox: deciders unresolved', { audience: error.audience, reason: error.message }), () => undefined),
          ),
        )
      }

      const recipientsFor = (run: RunSummary, kind: AttentionKind, invocation: Invocation) =>
        Effect.gen(function* () {
          const thread = yield* threadOf(run.threadId)
          const title = heldForYou(run) ? RunTitles.held(run.kind) : RunTitles.of(kind, run.kind)
          const parent = kind === 'needsApproval' && thread !== undefined ? yield* parentOf(thread.id) : undefined
          const body = runBody(kind, run, thread, parent)
          if (kind === 'needsApproval' && thread !== undefined) {
            const deciders = yield* decidersOf(run, thread, humanBehind(invocation.participant), invocation)
            if (deciders !== undefined && deciders.length > 0)
              return deciders.map((participant): RunRecipient => ({ participant, kind, title, body, notify: true }))
          }
          // The owner's rule: a turn's outcome reaches the people who wrote in its thread (or a person who created it before
          // writers were recorded), and a failure also the person who started the run by hand. An agent or MCP caller acting
          // for someone rings them only through an approval.
          // Without resolved deciders an approval asks only its starter and the creator: a writer may not be able to decide.
          const writers = thread === undefined || kind === 'needsApproval' ? [] : yield* store.writersOf(thread.id)
          const people = thread !== undefined && thread.createdBy.kind === 'human' ? [thread.createdBy, ...writers] : writers
          if (kind === 'finished') {
            if (thread === undefined) return [] satisfies ReadonlyArray<RunRecipient>
            const watching = new Set(yield* watcherIds(thread.id))
            return yield* Effect.forEach(uniqueParticipants(people), participant =>
              Effect.map(store.settledNoticeSince({ participant, thread: thread.id, since: run.createdAt }), (seen): RunRecipient => ({
                participant,
                kind,
                title,
                body,
                notify: !watching.has(participant.id) && !seen,
                seen,
              })),
            )
          }

          const actor = kind === 'needsApproval' ? humanBehind(invocation.participant) : directHuman(invocation.participant)
          return uniqueParticipants(actor === undefined ? people : [actor, ...people]).map((participant): RunRecipient => ({
            participant,
            kind,
            title,
            body,
            notify: true,
          }))
        })

      /** How the tools a run can wait on are answered, as plugins declare them; none without the layout plugin. */
      const approvalViews = invoke(uiContributions, {}).pipe(
        Effect.map(ApprovalViews.of),
        Effect.orElseSucceed((): ReadonlyArray<ApprovalView> => []),
      )

      /**
       * One ask, one row: a run waiting on a tool that declares its answers writes no row for a recipient who already
       * holds an open notice about a subject of that tool's name in the same thread (the `question` it asks). That notice
       * is the row, and `inbox.list` hands it the run's answers.
       */
      const notAskedElsewhere = (input: {
        readonly recipients: ReadonlyArray<RunRecipient>
        readonly thread: string
        readonly tool: string
        readonly now: number
      }) =>
        Effect.gen(function* () {
          const held = yield* Effect.forEach(input.recipients, recipient =>
            store.holdsOpenNotice({ participant: recipient.participant, thread: input.thread, subjectKind: input.tool, now: input.now }),
          )
          if (!held.includes(true)) return input.recipients
          if (!(yield* approvalViews).some(view => view.tool === input.tool)) return input.recipients

          return input.recipients.filter((_recipient, index) => held[index] !== true)
        })

      /** The tool an open notice in a thread asks through (`question`): its subject's kind, which names that tool. */
      const askedThrough = (item: InboxItem) =>
        item.notification === null || item.thread === null || item.resolvedAt !== null ? undefined : item.notification.subject.kind

      /**
       * The other half of one row per ask: a notice that lands after its run already parked removes that run's row for
       * the same recipient, when the tool it waits on declares its answers.
       */
      const foldRunRows = (change: InboxChange) =>
        Effect.gen(function* () {
          const tool = askedThrough(change.item)
          if (tool === undefined || change.item.thread === null) return
          const rows = yield* store.runRowsWaitingOn({ participant: change.item.participant, thread: change.item.thread, tool })
          if (rows.length === 0 || !(yield* approvalViews).some(view => view.tool === tool)) return
          const participant = recipientKey(change.item.participant)
          yield* Effect.forEach(
            rows,
            row =>
              Effect.flatMap(store.remove(row.id), removal =>
                removal === undefined ? Effect.void : publishRemoval({ ...removal, participant, kind: row.kind }),
              ),
            { discard: true },
          )
        })

      /**
       * The run as it is now. Observers finish in any order: the ask of a run that failed since would open its row again,
       * and the answer to that ask would then remove the row that says it failed. Read under the write lock, by nobody's grant.
       */
      const runNow = (observed: RunSummary) =>
        invoke(runsList, { runIds: [observed.runId], limit: 1 }).pipe(
          Effect.provideService(CallerGrant, undefined),
          Effect.map(found => found[0] ?? observed),
          Effect.catch(error => Effect.as(Effect.logDebug('inbox: run unreadable', { error: String(error) }), observed)),
        )

      /**
       * One run, one row per recipient: the row follows the run's state (`needsApproval` → `failed` → `finished`), and
       * leaving those states removes it. Re-observing the same state keeps a read row read instead of resurrecting it.
       */
      const syncRun = (observed: RunSummary) =>
        Effect.gen(function* () {
          const run = yield* runNow(observed)
          if (run.threadId !== null) {
            const thread = yield* threadOf(run.threadId)
            if (thread?.temporary === true) return
          }
          const invocation = yield* CurrentInvocation
          const kind = attentionKindFor(run)
          const existing = yield* store.itemsForRun(run.runId)
          const at = yield* Clock.currentTimeMillis
          const recipients: ReadonlyArray<RunRecipient> = kind === undefined ? [] : yield* recipientsFor(run, kind, invocation)
          const tool = kind === 'needsApproval' && !heldForYou(run) ? run.pendingApproval?.request?.tool : undefined
          const wanted =
            tool === undefined || run.threadId === null ? recipients : yield* notAskedElsewhere({ recipients, thread: run.threadId, tool, now: at })
          const keep = new Map(wanted.map(recipient => [recipientKey(recipient.participant), recipient]))
          const stale = existing.filter(item => !keep.has(recipientKey(item.participant)))
          const removals = yield* Effect.forEach(stale, item =>
            Effect.map(store.remove(item.id), (removal): (InboxRemoval & { readonly participant: string; readonly kind: string }) | undefined =>
              removal === undefined ? undefined : { ...removal, participant: recipientKey(item.participant), kind: item.kind },
            ),
          )
          yield* Effect.forEach(removals, removal => (removal === undefined ? Effect.void : publishRemoval(removal)), { discard: true })
          yield* Effect.forEach(wanted, recipient => {
            const prior = existing.find(item => recipientKey(item.participant) === recipientKey(recipient.participant))
            // Same ask, observed again (a redelivered approval, a repeated start): keep the row, and keep it read.
            const waitingOn = recipient.kind === 'needsApproval' ? tool : undefined
            if (
              prior !== undefined &&
              prior.kind === recipient.kind &&
              prior.title === recipient.title &&
              prior.body === recipient.body &&
              prior.waitingOn === waitingOn
            )
              return Effect.void
            const route = routeFor({ categories, kind: recipient.kind, source: null })
            const row: AttentionItem = {
              id: prior?.id ?? WallClock.randomId(),
              participant: recipient.participant,
              thread: run.threadId,
              runId: run.runId,
              kind: recipient.kind,
              needsYou: needsYou(recipient.kind),
              title: TextKit.clip({ text: recipient.title, max: 200 }),
              body: TextKit.clip({ text: recipient.body, max: 2_000 }),
              url: null,
              source: null,
              status: route.channels.includes('inApp') && recipient.seen !== true ? 'unread' : 'read',
              createdAt: prior?.createdAt ?? at,
              updatedAt: at,
            }
            const item: AttentionItem = waitingOn === undefined ? row : { ...row, waitingOn }
            const write: Effect.Effect<InboxChange | undefined, InboxStorageFailure> =
              prior === undefined
                ? store.insert({ item, dedupeKey: `run:${item.participant.id}:${run.runId}` }).pipe(
                    Effect.filterOrFail(
                      change => change !== undefined,
                      () => new InboxStorageFailure({ message: 'another process recorded this run’s row first', hint: 'It is read again by itself.' }),
                    ),
                  )
                : store.update(item)
            return Effect.flatMap(write, change =>
              change === undefined ? Effect.void : Effect.andThen(publish(change), deliverOwn(change.item, recipient.notify, route)),
            )
          })
          // Another process on this home (`notre server drive-held`) can write the same run's row between our read and our
          // write. Read again once: the row then follows the run as it is, instead of keeping what the other one saw.
        }).pipe(Effect.retry({ times: 1 }), withWrites, logFailure('could not update a run’s attention row'))

      /**
       * What a call on a run answers. A run that asks inside its own drive (`pendingApproval.live`) tells `runs.asked`
       * itself, and `runs.approve` answers before that drive reads the decision: its summary would open the row again.
       */
      const followRun = (run: RunSummary) => (run.pendingApproval?.live === true || run.held !== undefined ? Effect.void : syncRun(run))

      /** Everything `@token` can resolve to in this thread: its creator, people who posted, current watchers, the directory. */
      const mentionCandidates = (message: MentionSource, thread: Thread | undefined) =>
        Effect.gen(function* () {
          const candidates = new Map<string, MentionCandidate>()
          const addRef = (participant: ParticipantRef | null | undefined) => {
            if (participant === null || participant === undefined) return
            if (candidates.has(participant.id)) return
            const candidate: MentionCandidate = { id: participant.id, kind: participant.kind }
            if (participant.installation === null) candidates.set(participant.id, candidate)
            else candidates.set(participant.id, { ...candidate, installation: participant.installation })
          }
          for (const entry of directory) candidates.set(entry.id, entry)
          addRef(message.author)
          addRef(message.onBehalfOf)
          addRef(thread?.createdBy ?? undefined)
          const recent = yield* invoke(messagesList, { thread: message.thread, limit: 100, order: 'desc', view: 'authors' }).pipe(
            Effect.catch(error =>
              Effect.map(Effect.logDebug('inbox: thread messages unreadable for mentions', { error: String(error) }), () => ({ messages: [] })),
            ),
          )
          for (const entry of recent.messages) {
            addRef(entry.author)
            addRef(entry.onBehalfOf)
          }
          const watching = yield* invoke(presenceGet, { thread: message.thread }).pipe(
            Effect.map(presence => presence.watchers),
            Effect.catch(error =>
              Effect.map(Effect.logDebug('inbox: presence unreadable for mentions', { error: String(error) }), (): ReadonlyArray<ParticipantRef> => []),
            ),
          )

          for (const watcher of watching) addRef(watcher)
          return [...candidates.values()]
        })

      /**
       * Whether `participant` may still read `thread` (multiplayer D83): the same `threads.get`, asked as them, that a
       * notification recipient passes, without the writer's transport grant, which says what the writer's device may
       * call, not what the person reads. A refusal or a failure is a no.
       */
      const readsThread = (participant: ParticipantRef, thread: string | null) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          const actor =
            participant.installation === null
              ? { id: participant.id, kind: participant.kind }
              : { id: participant.id, kind: participant.kind, installation: participant.installation }
          return yield* threadVisible(thread).pipe(
            withInvocation({ ...invocation, participant: actor }),
            Effect.provideService(CallerGrant, undefined),
            Effect.orElseSucceed(() => false),
          )
        })

      /**
       * A mention row per mentioned participant, deduplicated by source (a message, a comment) and recipient, never for the
       * author. `readers` (a comment's mentions) also leaves out whoever can no longer read the thread. Answers the ids it
       * mentioned, so a reply's rows leave them out.
       */
      const recordMentions = (
        source: MentionSource & {
          readonly id: string
          readonly text: string
          readonly title: (thread: Thread) => string
          readonly anchor?: InboxAnchor | undefined
          readonly readers?: boolean | undefined
        },
      ) =>
        Effect.gen(function* () {
          if (parseMentions(source.text).length === 0) return []
          const thread = yield* threadOf(source.thread)
          const candidates = yield* mentionCandidates(source, thread)
          const mentioned = resolveMentions({ text: source.text, candidates }).filter(candidate => candidate.id !== source.author.id)
          if (mentioned.length === 0) return []
          const title = thread === undefined ? 'You were mentioned' : source.title(thread)
          const body = TextKit.clip({ text: source.text, max: 500 })
          yield* withWrites(
            Effect.forEach(
              mentioned,
              candidate =>
                Effect.gen(function* () {
                  const participant = { id: candidate.id, kind: candidate.kind, installation: candidate.installation ?? null }
                  if (source.readers === true && !(yield* readsThread(participant, source.thread))) return
                  yield* record({
                    participant,
                    thread: source.thread,
                    runId: null,
                    kind: 'mentioned',
                    title,
                    body,
                    url: null,
                    anchor: source.anchor,
                    from: source.author,
                    dedupeKey: `mention:${candidate.id}:${source.id}`,
                    notify: true,
                  })
                }),
              { concurrency: 1, discard: true },
            ),
          )

          return mentioned.map(candidate => candidate.id)
        }).pipe(
          logFailure('could not record a mention'),
          Effect.map(ids => ids ?? []),
        )

      const observeMessage = (message: Message) =>
        recordMentions({
          ...message,
          text: message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n'),
          title: thread => `Mentioned in ${thread.title}`,
        })

      /** Recorded before the send answers, never by a detached observer: a run the message starts may settle first. */
      const recordWriter = (message: Message) =>
        (message.author.kind === 'human'
          ? store.recordWriter({ thread: message.thread, participant: message.author }).pipe(logFailure('could not record a thread writer'))
          : Effect.void
        ).pipe(Effect.as(message))

      /**
       * A reply's rows (multiplayer M27): one `replied` row per person already in the discussion, never its author nor
       * anyone its text mentioned (the mention stands for it), never a guest (an invitation's browser has no inbox), and
       * only while that person may still read the thread (`readsThread`).
       */
      const recordReplies = (mention: Mention, mentioned: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const told = new Set([mention.author.id, ...mentioned])
          const people = [...new Map((mention.discussion ?? []).map(entry => [entry.participant.id, entry])).values()].filter(
            entry => !told.has(entry.participant.id) && !isGuestSubject(entry.participant.id),
          )
          if (people.length === 0) return
          const body = TextKit.clip({ text: mention.text, max: 500 })
          yield* withWrites(
            Effect.forEach(
              people,
              ({ participant, title }) =>
                Effect.gen(function* () {
                  if (!(yield* readsThread(participant, mention.thread))) return
                  yield* record({
                    participant,
                    thread: mention.thread,
                    runId: null,
                    kind: 'replied',
                    title,
                    body,
                    url: null,
                    anchor: mention.anchor,
                    from: mention.author,
                    dedupeKey: `reply:${participant.id}:${mention.id}`,
                    notify: true,
                  })
                }),
              { concurrency: 1, discard: true },
            ),
          )
        }).pipe(logFailure('could not record a reply'))

      /**
       * Another plugin's text (a person's comment) mentions like a message does, under the title it names, but only people
       * who still read the thread; then its replies.
       */
      const recordMention = (mention: Mention) =>
        Effect.flatMap(recordMentions({ ...mention, title: () => mention.title, readers: true }), mentioned => recordReplies(mention, mentioned))

      const threadVisible = (thread: string | null) => {
        if (thread === null) return Effect.succeed(true)
        return invoke(threadsGet, { thread }).pipe(
          Effect.map(found => found.temporary !== true),
          Effect.catchTags({ OperationDenied: () => Effect.succeed(false), ThreadNotFound: () => Effect.succeed(false) }),
          Effect.mapError(() => new InboxStorageFailure({ message: 'Could not verify thread access', hint: 'Check that threads.get is available and retry.' })),
        )
      }

      const visible = <Row extends { readonly thread: string | null }>(items: ReadonlyArray<Row>) =>
        Effect.gen(function* () {
          const threads = [...new Set(items.flatMap(item => (item.thread === null ? [] : [item.thread])))]
          // An inbox names hundreds of threads and every badge asks: they are read a batch at a time. What a batch leaves out
          // (refused, unreadable) is asked alone, so a refusal and a failed read stay told apart.
          const batches = yield* Effect.forEach(Array.chunksOf(threads, threadsPerRead), batch =>
            invoke(threadsMany, { threads: batch }).pipe(Effect.orElseSucceed(() => ({ threads: [], missing: [] }))),
          )
          const readable = new Set(batches.flatMap(batch => batch.threads.map(thread => thread.id)))
          const missing = new Set(batches.flatMap(batch => batch.missing))
          const unanswered = threads.filter(thread => !readable.has(thread) && !missing.has(thread))
          const alone = yield* Effect.forEach(unanswered, thread => Effect.map(threadVisible(thread), ok => (ok ? [thread] : [])), { concurrency: 4 })
          for (const thread of alone.flat()) readable.add(thread)

          return items.filter(item => item.thread === null || readable.has(item.thread))
        })

      /**
       * An ask's row answers in place: its choice chips are the answer, so the main declared answer (the card's own
       * "Answer") goes; a question no chip answers (its own words, several picks) reads "Open" and opens its thread, where
       * the card takes them. A visual review opens over its own thread instead of in a form, so its Open shows the review
       * there — closing it, sending it or its last screen leave the person on that thread. The quiet ones (Skip) stay.
       */
      const askAnswers = (options: {
        readonly answers: ReadonlyArray<InboxAnswer>
        readonly choices: ReadonlyArray<InboxAnswer>
        readonly threadId: string | null
        /** The question's id when it is a visual review or a mockup set: its Open shows that over its thread. */
        readonly review: string | undefined
      }): Pick<InboxItem, 'answers' | 'choices'> => {
        const quiet = options.answers.filter(answer => !answer.primary)
        if (options.choices.length > 0) return { answers: quiet, choices: options.choices }
        if (options.threadId === null) return { answers: options.answers }
        const open: InboxAnswer =
          options.review === undefined
            ? { label: 'Open', command: 'page.thread.open', input: { threadId: options.threadId }, primary: true, quiet: false }
            : {
                label: 'Open',
                command: 'page.agentloop.review.open',
                input: { threadId: options.threadId, questionId: options.review },
                primary: true,
                quiet: false,
              }
        return { answers: [open, ...quiet] }
      }

      /** A thread that lost its model (`agent.routeLost`) opens on its model picker, where the person sets a new one. */
      const withPicker = (item: InboxItem): InboxItem =>
        item.notification?.kind !== 'agent.routeLost' || item.thread === null
          ? item
          : {
              ...item,
              answers: [
                { label: 'Pick a model', command: 'page.thread.open', input: { threadId: item.thread, picker: true }, primary: true, quiet: false },
                ...(item.answers ?? []),
              ],
            }

      /** What the producer of a row's notice declared about its kind. */
      const declaredKind = ({ notification: notice }: InboxItem) =>
        notice === null ? undefined : kinds.get(kindKey(notice.producer, notice.kind, notice.kindVersion))?.kind.definition

      /** A signal's row says what it is about; every other row already says what it asks. */
      const withLook = (item: InboxItem): InboxItem => {
        const look = item.kind === 'notification' ? declaredKind(item)?.look : undefined
        return look === undefined ? item : { ...item, look }
      }

      /**
       * A notice of no thread whose address names a Settings section has one press that opens it, here and from the bell,
       * in the words its kind declares.
       */
      const withSettings = (item: InboxItem): InboxItem => {
        if (item.thread !== null || item.url === null || !item.url.startsWith('/?')) return item
        const section = decodePageSettingsUrl(item.url.slice(1)).settings
        if (section === '') return item
        const label = declaredKind(item)?.settingsLabel ?? 'Open Settings'
        const open: InboxAnswer = { label, command: 'page.settings.section', input: { section }, primary: true, quiet: false }
        return { ...item, answers: [open, ...(item.answers ?? [])] }
      }

      /**
       * The rows waiting on a tool whose plugin declares how it is answered (`ApprovalView`) carry those answers, filled
       * from the row's run: a run row from its own run, an open notice about a subject of that tool's name (the question
       * a run asks, the one row for that ask) from the run of its thread waiting on that tool, with the reason that run
       * gives (`codex asked you`). One `ui.contributions` read per page that has such a row, one `runs.list` per thread
       * with such a notice, none without; without the layout plugin the rows keep no answers, as an undeclared tool's do.
       */
      const withAnswers = (items: ReadonlyArray<InboxItem>) =>
        Effect.gen(function* () {
          const asking = items.filter(item => askedThrough(item) !== undefined)
          if (asking.length === 0 && !items.some(item => item.waitingOn !== undefined && item.runId !== null)) return items
          const views = yield* approvalViews
          // A run summary omits arguments. Only a proven empty argument list can be shown in full here.
          const runIds = items.flatMap(item =>
            item.participant.kind === 'human' &&
            item.kind === 'needsApproval' &&
            item.waitingOn !== undefined &&
            item.runId !== null &&
            item.resolvedAt === null &&
            !views.some(view => view.tool === item.waitingOn)
              ? [item.runId]
              : [],
          )
          const calls =
            runIds.length === 0
              ? []
              : yield* invoke(runsList, { runIds, states: ['waitingApproval'], limit: runIds.length }).pipe(Effect.orElseSucceed(() => []))
          const pending = new Map(calls.map(run => [run.runId, run.pendingApproval] as const))
          const waitKey = (thread: string, tool: string) => JSON.stringify([thread, tool])
          const lookups = new Map(
            asking.flatMap(item => {
              const tool = askedThrough(item)
              return item.thread === null || tool === undefined || !views.some(view => view.tool === tool)
                ? []
                : [[waitKey(item.thread, tool), { thread: item.thread, tool }] as const]
            }),
          )
          const waiting = new Map<string, ReadonlyArray<{ readonly runId: string; readonly agent: string | undefined; readonly reason: string }>>()
          yield* Effect.forEach(
            lookups,
            ([key, lookup]) =>
              invoke(runsList, { threadId: lookup.thread, states: ['waitingApproval'] }).pipe(
                Effect.map(runs =>
                  runs.flatMap(run =>
                    run.pendingApproval?.request?.tool === lookup.tool
                      ? [{ runId: run.runId, agent: run.pendingApproval.request.agent ?? undefined, reason: run.pendingApproval.reason }]
                      : [],
                  ),
                ),
                Effect.orElseSucceed(() => []),
                Effect.map(runs => waiting.set(key, runs)),
              ),
            { concurrency: 4, discard: true },
          )
          const asks = yield* Effect.forEach(asking, item => askOf(item), { concurrency: 4 })

          const askById = new Map(asking.map((item, index) => [item.id, asks[index]] as const))
          return items.map(item => {
            const asked = askedThrough(item)
            // The run waiting on this notice's own question: several runs of one thread may each wait on one.
            const question = askById.get(item.id)?.question
            const wait =
              asked === undefined || item.thread === null
                ? undefined
                : waiting.get(waitKey(item.thread, asked))?.find(run => question === undefined || run.reason === question)
            const tool = asked ?? (item.kind === 'needsApproval' ? item.waitingOn : undefined)
            const runId = asked === undefined ? item.runId : wait?.runId
            if (runId === null || runId === undefined || tool === undefined) return item
            const answers = ApprovalViews.buttons({ views, tool, runId, threadId: item.thread ?? '' })
            if (answers === undefined) {
              const call = pending.get(runId)
              const request = call?.request
              if (
                asked !== undefined ||
                call === undefined ||
                call === null ||
                call.live === true ||
                call.reason === '' ||
                call.reason !== item.body ||
                request === undefined ||
                request.tool !== tool ||
                request.change !== undefined ||
                request.until !== undefined ||
                (request.alike?.length ?? 0) > 0 ||
                request.digest !== approvalDigest({ tool, input: {}, cwd: request.cwd })
              )
                return item
              const details = [tool, request.agent && `Agent: ${request.agent}`, request.cwd, request.account && `Account: ${request.account}`]
                .filter(Boolean)
                .join(' · ')
              return { ...item, decision: { approval: call.key, request: request.digest, details } }
            }
            const answered = {
              ...item,
              answers: answers.map((answer): InboxAnswer => {
                const drawn = { label: answer.label, command: answer.command, input: answer.input, primary: answer.primary, quiet: answer.quiet }
                const withCli = answer.cli === undefined ? drawn : { ...drawn, cli: answer.cli }
                return answer.hint === undefined || answer.hint === '' ? withCli : { ...withCli, hint: answer.hint }
              }),
            }
            if (wait?.agent === undefined || wait.agent === '') return answered
            // The reason says who asks, so the row reads the question itself, without the asker's stored prefix.
            const agent = wait.agent
            const named: InboxItem = {
              ...answered,
              title: ApprovalQuestions.text({ text: item.title, agent }),
              body: ApprovalQuestions.text({ text: item.body, agent }),
              reason: `${agent} asked you`,
              actor: agent,
            }
            const ask = askById.get(item.id)
            if (ask === undefined) return named
            const titled: InboxItem = ask.threadTitle === undefined ? named : { ...named, threadTitle: ask.threadTitle }
            return {
              ...titled,
              ...askAnswers({ answers: titled.answers ?? [], choices: ask.choices, threadId: item.thread, review: ask.review }),
            }
          })
        })

      /**
       * What the one row of an ask names besides the question: its thread's title ("Docs style · codex asked you"), and,
       * for a question one choice answers, each choice as an answer in place (`questions.answer`, the card's own call). The
       * question is read by id when the questions plugin is loaded; without it the row keeps its declared answers only.
       */
      const askOf = (item: InboxItem) =>
        Effect.gen(function* () {
          const thread = yield* threadOf(item.thread)
          const threadTitle = thread === undefined || thread.title.trim() === '' ? undefined : thread.title
          const questionId = item.notification?.subject.kind === 'question' ? item.notification.subject.id : undefined
          const kernel = yield* Kernel
          const read =
            questionId === undefined || Option.isNone(yield* Effect.option(kernel.operation('questions.get')))
              ? Option.none()
              : yield* Effect.option(kernel.invokeEncoded('questions.get', { id: questionId }))

          const question = Option.flatMap(read, decodeAskedQuestion)
          const text = Option.getOrUndefined(Option.map(question, found => found.question))
          const choices = Option.match(question, {
            onNone: (): ReadonlyArray<InboxAnswer> => [],
            onSome: found =>
              found.status !== 'open' || found.multiSelect
                ? []
                : found.options.map((option): InboxAnswer => {
                    const chip = {
                      label: option.label,
                      command: 'questions.answer',
                      input: { id: found.id, selected: [option.label] },
                      primary: false,
                      quiet: false,
                    }
                    // The option's description stays under its chip ("Short pages."), as the card shows it.
                    return option.description === undefined || option.description.trim() === '' ? chip : { ...chip, hint: option.description }
                  }),
          })
          // A visual review or a mockup set is shown over its thread rather than answered in place (`page.agentloop.review.open`).
          const review = Option.getOrUndefined(Option.map(question, found => (found.review === undefined && found.mockup === undefined ? undefined : found.id)))
          return { threadTitle, choices, question: text, review }
        }).pipe(Effect.orElseSucceed(() => ({ threadTitle: undefined, choices: [], question: undefined, review: undefined })))

      const filterFor = (input: typeof inboxWatch.input.Type | typeof inboxList.input.Type) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation

          return {
            participant: toRef(invocation.participant),
            status: input.status ?? 'unread',
            view: input.view,
            thread: input.thread,
            kind: input.kind,
            severity: input.severity,
            subject: input.subject,
            now: yield* Clock.currentTimeMillis,
            answerable,
          } satisfies ItemFilter
        })

      const getOwned = (participant: ParticipantRef, id: string, now: number) =>
        Effect.gen(function* () {
          const item = yield* store.get(participant, id, now)

          return item !== undefined && (yield* threadVisible(item.thread)) ? item : undefined
        })

      const changeSelected = (ids: ReadonlyArray<string>, change: RecipientChange) =>
        Effect.gen(function* () {
          const committed = yield* withWrites(
            Effect.gen(function* () {
              const filter = yield* filterFor({})
              const distinct = [...new Set(ids)]
              const rows = yield* Effect.forEach(distinct, id => getOwned(filter.participant, id, filter.now), { concurrency: 4 })
              const missing = distinct.filter((_id, index) => rows[index] === undefined)
              if (missing.length !== 0) return yield* itemNotFound(missing)
              const changes = yield* store.changeRecipientState({ participant: filter.participant, ids: distinct, change, now: filter.now })
              yield* Effect.forEach(changes, publish, { discard: true })

              return { marked: changes.length, changes, at: filter.now }
            }),
          )
          yield* announceReads({ change, changes: committed.changes, at: committed.at })

          return { marked: committed.marked }
        })

      /**
       * Thread cleanup's verdict on one declared notification: archived (never deleted), and only the remover's own row
       * of the declaring thread that asks nothing of them. A row outside the remover's inbox may be someone else's.
       */
      const judgeRelease = (record: OwnedRecord) =>
        Effect.gen(function* () {
          const filter = yield* filterFor({})
          const item = yield* getOwned(filter.participant, record.key, filter.now)
          if (item === undefined)
            return {
              item,
              filter,
              blocker: `notification ${record.key} is not in your inbox; only its recipient can archive it.`,
              action: `archive notification ${record.key}`,
            }
          const action = item.archivedAt === null ? `archive notification ${item.title}` : `notification ${item.title} is already archived`
          if (item.thread !== record.owner.thread)
            return { item, filter, blocker: `notification ${item.title} belongs to another thread; archive it from the inbox.`, action }
          // A failure, a mention or a reply still asks to be read, though only an approval is a Needs action decision.
          if (item.needsYou || item.kind === 'failed' || item.kind === 'mentioned' || item.kind === 'replied' || item.waitingOn !== undefined)
            return { item, filter, blocker: `notification ${item.title} still needs you; answer it first.`, action }

          return { item, filter, blocker: null, action }
        })

      const release = (record: OwnedRecord) =>
        withWrites(
          Effect.gen(function* () {
            const verdict = yield* judgeRelease(record)
            if (verdict.blocker !== null) return { released: false, message: verdict.blocker }
            if (verdict.item.archivedAt !== null) return { released: true, message: verdict.action }
            const changes = yield* store.changeRecipientState({
              participant: verdict.filter.participant,
              ids: [verdict.item.id],
              change: { _tag: 'Archive' },
              now: verdict.filter.now,
            })
            yield* Effect.forEach(changes, publish, { discard: true })

            return { released: true, message: `archived notification ${verdict.item.title}` }
          }),
        )

      const authenticated = (owner: ParticipantRef | undefined, invocation: Invocation, grant: ReadonlySet<string> | undefined) =>
        owner !== undefined &&
        grant === undefined &&
        owner.kind === invocation.participant.kind &&
        recipientKey(owner) === recipientKey(toRef(invocation.participant))

      const defaultRecipients = (event: NotificationEvent, invocation: Invocation): ReadonlyArray<ParticipantRef> => {
        if (event.audience._tag === 'Owner') {
          const owner = options.notificationOwner
          return owner?.kind === 'human' ? [toRef(owner)] : []
        }
        if (event.audience._tag === 'Participant')
          return [{ id: event.audience.participant, kind: 'human', installation: invocation.participant.installation ?? null }]
        const caller = humanBehind(invocation.participant)
        return event.audience._tag === 'Caller' && caller !== undefined ? [caller] : []
      }

      /**
       * The routing recipients as a stored participant reference, decoded rather than cast: a resolver that names a
       * participant kind this installation does not know is refused, never stored as an actor nobody can decide for.
       */
      const participantRefOf = (recipient: NotificationRecipient) =>
        Option.getOrUndefined(Schema.decodeUnknownOption(ParticipantRef)({ id: recipient.id, kind: recipient.kind, installation: recipient.installation }))

      const recipients = (event: NotificationEvent, invocation: Invocation) =>
        Effect.gen(function* () {
          const resolved =
            options.resolveAudience === undefined
              ? defaultRecipients(event, invocation)
              : yield* options.resolveAudience({ request: routeRequestOf(event), invocation }).pipe(
                  // One tag, one refusal: the resolver's own hint travels to whoever published the event.
                  Effect.mapError(error => `${error.audience}: ${error.message} ${error.hint}`),
                )
          const decoded = resolved.map(recipient => ({ recipient, participant: participantRefOf(recipient) }))
          const unknown = decoded.find(entry => entry.participant === undefined)
          if (unknown !== undefined)
            return yield* Effect.fail(
              `${unknown.recipient.id} was named with the participant kind ${unknown.recipient.kind}, which this installation does not know; an audience names people, agents, devices or peers.`,
            )
          const selected = decoded.flatMap(entry => (entry.participant === undefined ? [] : [entry.participant]))
          if (selected.length > 200) return []
          const unique = [...new Map(selected.map(participant => [recipientKey(participant), participant])).values()]
          const eligible = yield* Effect.forEach(
            unique,
            participant =>
              Effect.gen(function* () {
                const actor =
                  participant.installation === null
                    ? { id: participant.id, kind: participant.kind }
                    : { id: participant.id, kind: participant.kind, installation: participant.installation }
                return (yield* threadVisible(event.subject.thread ?? null).pipe(withInvocation({ ...invocation, participant: actor })))
                  ? participant
                  : undefined
              }),
            { concurrency: 4 },
          )

          return eligible.filter(participant => participant !== undefined)
        })
      const validEvent = (event: NotificationEvent) => {
        const entry = kinds.get(kindKey(event.producer, event.kind, event.kindVersion))
        if (entry === undefined || entry.kind.severity !== event.severity || !CenterModel.safeUrl(event.url) || event.actions.length > 20) return false
        return Option.isSome(Schema.decodeUnknownOption(entry.kind.payload)(event.payload))
      }

      /**
       * What one committed row delivers to one recipient: the channels the policy allows that person, capped by the
       * category that matches the row, which still names the maximum and the sound. `undefined` when the intersection is
       * empty: the row is the whole record and nothing external runs.
       */
      const narrowedRoute = (input: {
        readonly legacy: NotificationRoute
        readonly allowed: ReadonlySet<NotificationChannel>
      }): NotificationRoute | undefined => {
        const channels = input.legacy.channels.filter(channel => input.allowed.has(channel))
        return channels.length === 0 ? undefined : { ...input.legacy, channels }
      }

      /**
       * A policy that refused or could not read its rows: the committed row stands, the interruption does not, and health
       * says why. One problem per refusal, so a router that keeps refusing folds into one health row, not a flood.
       */
      const reportSuppressed = (refusal: DeliveryRefusal) =>
        reportHealth({ source: 'inbox.routing', problem: refusal.problem, hint: refusal.hint, error: refusal.detail })

      /**
       * A center event already reached the desktop when it was published: notification-os observes `notify.publish`. Its
       * row therefore keeps only the channels a receiver decides per recipient (push, in-app), so one event pops once.
       */
      const offDesktop = (route: NotificationRoute): NotificationRoute =>
        route.channels.includes('desktop') ? { ...route, channels: route.channels.filter(channel => channel !== 'desktop') } : route

      /**
       * One row the inbox made itself (a mention, a reply, a run's ask, failure or finish), delivered through the same
       * policy a published event is (PR #82 review): the router decides this person's channels with their rules and quiet
       * hours, the category still caps them, and the push it lets through asks again per device. The desktop was not
       * shown yet, so it stays in the route the policy allows. With no policy, a row that only lands, or a recipient the
       * router cannot interrupt (an agent), the category routes alone as before; a policy that refused keeps the row and
       * says why in health, then delivers by category, exactly as a refused event does.
       */
      const deliverOwn = (item: AttentionItem, notify: boolean, route: NotificationRoute) =>
        Effect.gen(function* () {
          const event = ownEvent(item)
          const policy = options.deliveryPolicy
          if (policy === undefined || !notify || item.participant.kind !== 'human') return yield* deliver(item, notify, route, event)
          const request: RouteRequest = {
            audience: { _tag: 'Participant', participant: item.participant.id },
            kind: event.kind,
            severity: event.severity,
            subject: event.subject,
          }
          // Asked by the inbox in-process, never with the transport caller's grant, and from the recipient's own
          // installation: a Participant audience is the person under the asker's installation, so `alice` from another
          // installation is decided with her rules, never the local `alice`'s.
          const answer = yield* Effect.result(
            policy
              .review(request)
              .pipe(Effect.provideService(CallerGrant, undefined), withInvocation(inboxAsking(item.participant.installation, 'inbox:own-row'))),
          )
          if (Result.isFailure(answer)) {
            yield* reportSuppressed(answer.failure)
            return yield* deliver(item, notify, route, event)
          }
          if (Option.isNone(answer.success)) return yield* deliver(item, notify, route, event)
          const reviewed = answer.success.value.find(recipient => {
            const participant = participantRefOf(recipient.participant)
            return participant !== undefined && recipientKey(participant) === recipientKey(item.participant)
          })
          const narrowed = reviewed === undefined ? undefined : narrowedRoute({ legacy: route, allowed: new Set(reviewed.channels) })
          // Nothing allowed: the row is the whole record, as for an event the policy kept from this person.
          if (narrowed === undefined) return
          yield* deliver(item, true, narrowed, event)
        })

      /**
       * One committed event, delivered through the policy: it answers once per event, and only the intersection of its
       * recipients and channels with what the center already authorized and the category already allows reaches
       * `notifications.deliver`. Nothing here writes a row, and a repeated event carries no `alert`, so a duplicate
       * notifies nobody. With no policy installed the category routes alone, exactly as it did before routing existed.
       */
      const emitAccepted = (input: { readonly event: NotificationEvent; readonly changes: ReadonlyArray<InboxChange & { readonly alert: boolean }> }) =>
        Effect.gen(function* () {
          const alerting = input.changes.filter(change => change.alert)
          if (alerting.length === 0) return
          const legacyOf = (change: InboxChange) => routeFor({ categories, kind: change.item.kind, source: change.item.source ?? null })
          // What a per-device channel asks the router again, and the label it may show: never the body or the payload.
          const delivered: DeliveredEvent = {
            kind: input.event.kind,
            severity: input.event.severity,
            subject:
              input.event.subject.label === undefined
                ? { kind: input.event.subject.kind, id: input.event.subject.id }
                : { kind: input.event.subject.kind, id: input.event.subject.id, label: input.event.subject.label },
          }
          const policy = options.deliveryPolicy
          const reviewed: Option.Option<ReadonlyArray<ReviewedRecipient>> = yield* Effect.gen(function* () {
            if (policy === undefined) return Option.none<ReadonlyArray<ReviewedRecipient>>()
            const answer = yield* Effect.result(policy.review(routeRequestOf(input.event)))
            if (Result.isSuccess(answer)) return answer.success
            yield* reportSuppressed(answer.failure)

            return Option.none<ReadonlyArray<ReviewedRecipient>>()
          })
          if (Option.isNone(reviewed)) {
            yield* Effect.forEach(alerting, change => deliver(change.item, true, offDesktop(legacyOf(change)), delivered), { discard: true })
            return
          }
          const allowed = new Map(
            reviewed.value.flatMap(recipient => {
              const participant = participantRefOf(recipient.participant)
              return participant === undefined ? [] : [[recipientKey(participant), new Set(recipient.channels)] as const]
            }),
          )
          yield* Effect.forEach(
            alerting,
            change => {
              const channels = allowed.get(recipientKey(change.item.participant))
              const narrowed = channels === undefined ? undefined : narrowedRoute({ legacy: legacyOf(change), allowed: channels })
              return narrowed === undefined ? Effect.void : deliver(change.item, true, offDesktop(narrowed), delivered)
            },
            { discard: true },
          )
        })

      const reportStorage = (error: InboxStorageFailure) => Effect.succeed(refused(error.hint))

      const actionStore = {
        kind: (notice: NonNullable<InboxItem['notification']>) => kinds.get(kindKey(notice.producer, notice.kind, notice.kindVersion))?.kind,
        claim: store.claimAction,
        archive: (item: InboxItem, eventId: string, at: number) =>
          withWrites(Effect.flatMap(store.archiveActed(item, eventId, at), change => (change === undefined ? Effect.void : publish(change)))),
      }

      return [
        // The harness catalog's rows moved here (composition wave 6c): `defaults: true` keeps `mcp.defaultExposures: false` dropping them.
        whenLoaded(exposeTools({ name: 'inbox-catalog', defaults: true, entries: catalogRows })),
        contribute(inboxAct).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            executeAction({
              ...actionStore,
              entry: 'inbox.act',
              click: input,
              notFound: () => itemNotFound([input.id]),
              row: now => Effect.flatMap(CurrentInvocation, invocation => getOwned(toRef(invocation.participant), input.id, now)),
            }),
        }),
        contribute(notifyAct).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            executeAction({
              ...actionStore,
              entry: 'notify.act',
              click: input,
              notFound: () => itemNotFound([]),
              row: now =>
                Effect.gen(function* () {
                  const invocation = yield* CurrentInvocation
                  const item = yield* store.getByEvent(toRef(invocation.participant), input, now)

                  return item !== undefined && (yield* threadVisible(item.thread)) ? item : undefined
                }),
            }).pipe(Effect.mapError(neutralRefusal)),
        }),
        contribute(notifyPublish).impl({
          name: 'sqlite',
          strength: 'default',
          run: event =>
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const owner = kindOwners.get(JSON.stringify([event.producer, event.kind]))
              if (!authenticated(owner, invocation, yield* CallerGrant)) return refused('Register and invoke this kind as its trusted in-process producer.')
              if (!validEvent(event)) return refused('Use the registered kind version, payload, severity and a safe app URL.')
              const subjectThread =
                event.subject.thread ?? (event.audience._tag === 'Thread' || event.audience._tag === 'Deciders' ? event.audience.thread : undefined)
              if (subjectThread !== undefined) {
                const thread = yield* threadOf(subjectThread)
                if (thread?.temporary === true) return { _tag: 'Accepted' as const }
              }
              const audience = yield* Effect.result(recipients(event, invocation))
              if (Result.isFailure(audience)) {
                // The store's own failure keeps its tag and its hint; a resolver's refusal is reported with its own.
                if (typeof audience.failure !== 'string') return yield* Effect.fail(audience.failure)
                return refused(audience.failure)
              }
              const targets = audience.success
              if (targets.length === 0) return refused('No authorized recipient; choose an explicit recipient or configure an audience resolver.')
              const now = yield* Clock.currentTimeMillis
              const changes = yield* withWrites(
                Effect.gen(function* () {
                  const accepted = yield* store.accept({
                    producerScope: JSON.stringify(invocation.participant.installation ?? null),
                    event,
                    recipients: targets,
                    now,
                  })
                  yield* Effect.forEach(accepted, publish, { discard: true })
                  yield* Effect.forEach(accepted, foldRunRows, { discard: true })

                  return accepted
                }),
              )
              yield* emitAccepted({ event, changes })

              return receipt
            }).pipe(Effect.catchTag('InboxStorageFailure', reportStorage)),
        }),
        contribute(notifyResolve).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            withWrites(
              Effect.gen(function* () {
                const invocation = yield* CurrentInvocation
                const owner = kindOwners.get(JSON.stringify([input.producer, input.kind]))
                if (owner === undefined || !authenticated(owner, invocation, yield* CallerGrant))
                  return refused('Resolve this kind as its trusted in-process producer.')
                if ((input.dedupeKey === undefined) === (input.eventId === undefined))
                  return refused('Resolve with exactly one source key: dedupeKey or eventId.')
                const changes = yield* store.resolve(owner, input, yield* Clock.currentTimeMillis)
                yield* Effect.forEach(changes, publish, { discard: true })

                return receipt
              }),
            ).pipe(Effect.catchTag('InboxStorageFailure', reportStorage)),
        }),
        contribute(inboxGet).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const filter = yield* filterFor({})
              const item = yield* getOwned(filter.participant, input.id, filter.now)

              return item === undefined ? yield* itemNotFound([input.id]) : item
            }),
        }),
        ...[
          contribute(leftoversReleaseCheck).impl({
            name: 'inbox',
            match: { keys: ['notification'] },
            run: input =>
              judgeRelease(input.record).pipe(
                Effect.map(verdict => ({ blocker: verdict.blocker, action: verdict.action })),
                Effect.mapError(leftoverFailure),
              ),
          }),
          contribute(leftoversRelease).impl({
            name: 'inbox',
            match: { keys: ['notification'] },
            run: input => release(input.record).pipe(Effect.mapError(leftoverFailure)),
          }),
        ].map(whenLoaded),
        contribute(inboxArchive).impl({ name: 'sqlite', strength: 'default', run: input => changeSelected(input.ids, { _tag: 'Archive' }) }),
        contribute(inboxUnarchive).impl({ name: 'sqlite', strength: 'default', run: input => changeSelected(input.ids, { _tag: 'Unarchive' }) }),
        contribute(inboxMarkSeen).impl({ name: 'sqlite', strength: 'default', run: input => changeSelected(input.ids, { _tag: 'Seen' }) }),
        contribute(inboxMarkUnread).impl({ name: 'sqlite', strength: 'default', run: input => changeSelected(input.ids, { _tag: 'Unread' }) }),
        contribute(inboxSnooze).impl({
          name: 'sqlite',
          strength: 'default',
          run: input => changeSelected(input.ids, { _tag: 'Snooze', snooze: input.snooze }),
        }),
        threadFactsContribution,
        // The thread list's unread count, the rail foot's Notifications and the inbox's status items: gone with the plugin.
        contributeUi({
          plugin: 'inbox',
          entries: [rowBadge, notificationsLauncher, notificationsPanel, inboxCommand, unreadStatus, needsYouStatus, emailSettingsSection],
        }),
        contribute(inboxList).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const filter = yield* filterFor(input)
              const limit = input.limit ?? 50
              const candidates = yield* store.list({ ...filter, cursor: input.cursor, limit: limit + 1 })
              const nextCursor = candidates.length > limit ? candidates[limit - 1]?.id : undefined
              const items = (yield* Effect.flatMap(visible(candidates.slice(0, limit)), withAnswers)).map(item => withLook(withSettings(withPicker(item))))

              const page = nextCursor === undefined ? { items } : { items, nextCursor }
              if (input.group !== true) return page
              const groups = new Map<string, Array<string>>()
              for (const item of items) {
                const key = item.notification?.groupKey ?? item.id
                const ids = groups.get(key) ?? []
                ids.push(item.id)
                groups.set(key, ids)
              }
              return { ...page, groups: globalThis.Array.from(groups, ([key, ids]) => ({ key, ids })) }
            }),
        }),
        contribute(inboxThreadCounts).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const filter = yield* filterFor({})
              const counts = yield* store.countByThread(filter, input.threads)

              return {
                counts: input.threads.flatMap(thread => {
                  const count = counts.get(thread)
                  return count === undefined ? [] : [{ thread, count }]
                }),
              }
            }),
        }),
        contribute(inboxThreadBadges).impl({
          name: 'sqlite',
          strength: 'default',
          run: () =>
            Effect.gen(function* () {
              const groups = yield* store.pendingGroups(yield* filterFor({}))

              return { threads: ThreadBadges.of(yield* visible(groups.filter(group => group.unread && group.thread !== null))) }
            }),
        }),
        contribute(inboxChanges).impl({
          name: 'sqlite',
          strength: 'default',
          run: () =>
            Stream.unwrap(
              Effect.gen(function* () {
                const subscription = yield* live.bus.subscribe(inboxTopic)
                const participant = recipientKey((yield* filterFor({})).participant)

                // A lag may have dropped a change of this reader's: it signals too, naming no kind, so nothing waits on a missed one.
                return subscription.pipe(
                  Stream.filter(delivery => delivery._tag === 'Lagged' || delivery.value.participant === participant),
                  Stream.map(delivery => (delivery._tag === 'Lagged' || delivery.value.kind === undefined ? {} : { kind: delivery.value.kind })),
                )
              }),
            ),
        }),
        contribute(inboxWatch).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Stream.unwrap(
              Effect.gen(function* () {
                const subscription = yield* live.bus.subscribe(inboxTopic)
                const filter = yield* filterFor(input)
                const snapshot = yield* store.snapshot(filter)
                const initial = yield* visible(snapshot.items)

                const shown = new Set(initial.map(item => item.id))
                let seen = snapshot.cursor
                const deltas = subscription.pipe(
                  Stream.filter(
                    delivery => delivery._tag === 'Lagged' || (delivery.value.participant === recipientKey(filter.participant) && delivery.value.cursor > seen),
                  ),
                  Stream.filterMapEffect(delivery =>
                    Effect.gen(function* () {
                      const current = { ...filter, now: yield* Clock.currentTimeMillis }
                      if (delivery._tag === 'Lagged') {
                        const next = yield* store.snapshot(current)
                        const items = yield* visible(next.items)
                        shown.clear()
                        for (const item of items) shown.add(item.id)
                        seen = next.cursor
                        return Result.succeed<InboxEvent>({ _tag: 'Snapshot', items, cursor: seen })
                      }
                      const event = delivery.value
                      seen = event.cursor
                      const item = yield* store.match(current, event.id)
                      if (item !== undefined && (yield* threadVisible(item.thread))) {
                        shown.add(item.id)
                        return Result.succeed<InboxEvent>({ _tag: 'Upserted', item, cursor: seen })
                      }

                      return shown.delete(event.id) ? Result.succeed<InboxEvent>({ _tag: 'Removed', id: event.id, cursor: seen }) : Result.fail(undefined)
                    }),
                  ),
                )
                return Stream.concat(Stream.succeed<InboxEvent>({ _tag: 'Snapshot', items: initial, cursor: snapshot.cursor }), deltas)
              }),
            ),
        }),
        contribute(inboxMarkRead).impl({
          name: 'sqlite',
          strength: 'default',
          run: input => changeSelected(input.ids, { _tag: 'Read' }),
        }),
        contribute(inboxMarkAllRead).impl({
          name: 'sqlite',
          strength: 'default',
          run: input => {
            const change: RecipientChange = { _tag: 'Read' }
            return Effect.gen(function* () {
              const committed = yield* withWrites(
                Effect.gen(function* () {
                  const filter = { ...(yield* filterFor({})), thread: input.thread, view: input.view }
                  const items = yield* visible(yield* store.list(filter))
                  const changes = yield* store
                    .changeRecipientState({ participant: filter.participant, ids: items.map(item => item.id), change, now: filter.now })
                    .pipe(
                      Effect.catchTag(
                        'InboxItemNotFound',
                        () => new InboxStorageFailure({ message: 'Inbox changed while marking items read', hint: 'Run inbox.markAllRead again.' }),
                      ),
                    )
                  yield* Effect.forEach(changes, publish, { discard: true })

                  return { marked: changes.length, changes, at: filter.now }
                }),
              )
              yield* announceReads({ change, changes: committed.changes, at: committed.at })

              return { marked: committed.marked }
            })
          },
        }),
        contribute(inboxCounts).impl({
          name: 'sqlite',
          strength: 'default',
          run: () =>
            Effect.gen(function* () {
              const filter = yield* filterFor({})
              // Access is checked per thread, so only the rows counted are read, never every row and thread the inbox kept.
              const active = yield* visible(yield* store.pendingGroups(filter))

              // A question asked again in one thread is one row on the page, so the badges count it once.
              const unread = RepeatedAsks.fold(active.filter(group => group.unread)).map(({ item }) =>
                RepeatedAsks.key(item) === null ? item : { ...item, count: 1 },
              )
              const total = (groups: typeof unread) => groups.reduce((sum, group) => sum + group.count, 0)
              const inTab = (tab: InboxTab) => total(unread.filter(group => inInboxTab(tab, group)))
              const needsAction = inTab('needs-action')
              // The number every surface draws (`inbox.badge`): the server decides it here, once, and no view adds two
              // tab counts of its own (owner 2026-12-22: the agents' runs must not reach the bell's pill).
              const badge = options.badge ?? 'for-you'
              return {
                unread: total(unread),
                unseen: total(active.filter(group => group.unseen)),
                needsYou: needsAction,
                forYou: inTab('for-you'),
                needsAction,
                agents: inTab('agents'),
                badge: InboxBadges.of(badge, unread),
                badgeTabs: InboxBadges.tabs(badge),
                byKind: attentionKinds.map(kind => ({ kind, unread: total(unread.filter(group => group.kind === kind)) })),
              }
            }),
        }),
        contribute(notificationsSend).impl({
          name: 'inbox',
          strength: 'default',
          run: input =>
            withWrites(
              Effect.gen(function* () {
                const item = yield* record({
                  participant: input.participant,
                  thread: input.thread ?? null,
                  runId: null,
                  kind: 'notification',
                  title: input.title,
                  body: input.body,
                  url: input.url ?? null,
                  source: input.source ?? null,
                  route: input.route ?? null,
                  dedupeKey: `notification:${WallClock.randomId()}`,
                  notify: true,
                })
                if (item !== undefined) return item
                if (input.thread !== undefined) {
                  const thread = yield* threadOf(input.thread)
                  if (thread?.temporary === true) {
                    const at = yield* Clock.currentTimeMillis

                    return {
                      id: WallClock.randomId(),
                      participant: input.participant,
                      thread: input.thread,
                      runId: null,
                      kind: 'notification' as const,
                      needsYou: needsYou('notification'),
                      title: TextKit.clip({ text: input.title, max: 200 }),
                      body: TextKit.clip({ text: input.body, max: 2_000 }),
                      url: input.url ?? null,
                      source: input.source ?? null,
                      status: 'read' as const,
                      createdAt: at,
                      updatedAt: at,
                    } satisfies AttentionItem
                  }
                }

                return yield* new InboxStorageFailure({ message: 'the notification was not recorded', hint: 'Send it again.' })
              }),
            ),
        }),
        contribute(notificationsTerminal).impl({
          name: 'inbox',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              if (options.terminalNotifications === false) return { items: [] }
              const recipient = input.participant ?? humanBehind((yield* CurrentInvocation).participant)
              if (recipient === undefined) {
                yield* Effect.logDebug('inbox: a terminal notification has no human to notify; pass `participant`', { source: input.source })
                return { items: [] }
              }
              const fallbackTitle = `${input.source.kind} ${input.source.id}`
              const items = yield* withWrites(
                Effect.forEach(
                  input.notifications,
                  notification => {
                    const title = notification.title.trim() === '' ? fallbackTitle : notification.title.trim()
                    const body = notification.body.trim() === '' ? title : notification.body.trim()
                    return record({
                      participant: recipient,
                      thread: input.thread ?? null,
                      runId: null,
                      kind: 'notification',
                      title,
                      body,
                      url: null,
                      source: input.source,
                      dedupeKey: `terminal:${
                        notification.key === undefined ? WallClock.randomId() : JSON.stringify([input.source.kind, input.source.id, notification.key])
                      }`,
                      notify: true,
                    })
                  },
                  { concurrency: 1 },
                ),
              )

              return { items: items.filter(item => item !== undefined) }
            }),
        }),
        contribute(inboxReadCommitted).impl({
          name: 'inbox',
          strength: 'default',
          run: input => Effect.succeed({ receipts: input.receipts.length }),
        }),
        contribute(notificationsDeliver).impl({ name: 'inbox', strength: 'default', run: input => Effect.succeed(input.item) }),
        contribute(notificationsCategories).impl({
          name: 'inbox',
          strength: 'default',
          run: () => Effect.succeed({ categories }),
        }),
        contribute(notificationsRoute).impl({
          name: 'inbox',
          strength: 'default',
          run: input => Effect.succeed(routeFor({ categories, kind: input.kind, source: input.source ?? null })),
        }),

        contribute(runsAsked).observe({
          name: 'attention',
          tap: event => (event._tag === 'Succeeded' ? syncRun(event.input) : Effect.void),
        }),
        contribute(runsStart).observe({
          name: 'attention',
          tap: event => (event._tag === 'Succeeded' ? followRun(event.output) : Effect.void),
        }),
        contribute(runsResume).observe({
          name: 'attention',
          tap: event => (event._tag === 'Succeeded' ? followRun(event.output) : Effect.void),
        }),
        contribute(runsRetry).observe({
          name: 'attention',
          tap: event => (event._tag === 'Succeeded' ? followRun(event.output) : Effect.void),
        }),
        contribute(runsApprove).observe({
          name: 'attention',
          tap: event => (event._tag === 'Succeeded' ? followRun(event.output.run) : Effect.void),
        }),
        contribute(runsReject).observe({
          name: 'attention',
          tap: event => (event._tag === 'Succeeded' ? followRun(event.output.run) : Effect.void),
        }),
        contribute(runsPause).observe({
          name: 'attention',
          tap: event => (event._tag === 'Succeeded' ? followRun(event.output.run) : Effect.void),
        }),
        contribute(runsCancel).observe({
          name: 'attention',
          tap: event => (event._tag === 'Succeeded' ? followRun(event.output.run) : Effect.void),
        }),
        contribute(runsRecover).observe({
          name: 'attention',
          tap: event => (event._tag === 'Succeeded' ? Effect.forEach(event.output.resumed, followRun, { discard: true }) : Effect.void),
        }),
        contribute(runsRested).observe({
          name: 'attention',
          tap: event => (event._tag === 'Succeeded' ? syncRun(event.input.run) : Effect.void),
        }),
        contribute(messagesSend).finalize({ name: 'thread-writers', map: recordWriter }),
        contribute(messagesSend).observe({
          name: 'mentions',
          tap: event => (event._tag === 'Succeeded' ? observeMessage(event.output) : Effect.void),
        }),
        ...(options.mentionObservers ?? []).map(observer => observer(recordMention)),
      ]
    }),
  })

/** The inbox with no directory beyond the participants a thread already knows. */
export const inboxPlugin = makeInboxPlugin()
