import { agentRun } from '@notrecode/agent-loop/contracts'
import { Participants, CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { type UsageCorrection, usageReport } from '@notrecode/runtime-contracts/usage'
import { DecisionAdvice } from '@notrecode/runtime-contracts/decision-advice'
import { runsGet } from '@notrecode/runs/contracts'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { projectsList } from '@notrecode/threads/projects'
import { type Review, reviewsAccept } from '@notrecode/reviews/contracts'
import { workspacesCreate, workspacesGet } from '@notrecode/workspace/contracts'
import { Clock, Effect, FileSystem, Option, Path, PubSub, Random, Schema, Semaphore } from 'effect'
import { type BoardShape, BoardRules } from './board.ts'

const { byPriority, hasLink, renderTemplate, withLink, withoutLink, workflowPrompt } = BoardRules
import {
  type Activity,
  type ActivityKind,
  type BacklogChange,
  BacklogFailure,
  ClaimConflict,
  type ColumnCategory,
  type Comment,
  type FieldChange,
  type Item,
  ItemInvalid,
  ItemNotFound,
  type ItemDetail,
  type Principal,
  type ReconcileFlag,
  RevisionConflict,
  TransitionRefused,
  type backlogCreate,
  type backlogDone,
  type backlogList,
  type backlogReady,
  type backlogReorder,
  type backlogRestore,
  type backlogCapture,
  type backlogTriage,
  type TriageEntry,
  type backlogSplit,
  backlogStart,
  type backlogUpdate,
  type backlogVersion,
  type ImportedItem,
  type StartSelection,
  type backlogStartSelection,
} from './contracts.ts'
import { Capture } from './capture.ts'
import { ItemVersions } from './changes.ts'
import { TrackerWords } from './tracker.ts'
import type { ImportedBacklogRecord } from './import-dsh.ts'
import { ItemRefs } from './refs.ts'
import { type BacklogSettings, defaultColumns, defaultPrompt } from './settings.ts'
import type { Store } from './store.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { callerDecides } from '@notrecode/runtime-contracts/person-only'
import { isGuestSubject } from '@notrecode/runtime-contracts/guests'

const backlogService: Principal = { id: 'service:backlog', kind: 'service' }

/** Who created an imported item: the other app's backlog, as a service, never a made-up person. */
const dshImportActor: Principal = { id: 'dshfiles', kind: 'service' }

const caller = Effect.map(
  Effect.service(CurrentInvocation),
  invocation => ({ id: invocation.participant.id, kind: invocation.participant.kind }) satisfies Principal,
)

const minute = 60_000

/** The hosts an item's attempts count against: one per `host` attempt link, or `local` when a start named none. */
const hostsOf = (item: Item) => item.links.flatMap(link => (link.type === 'host' && link.relation === 'attempt' ? [link.target] : []))

/**
 * The attempts holding a host's slots: a doing item with a running attempt counted against that host, or a start that
 * reserved the host and is still preparing — its claim is live and no attempt thread exists yet. A start reserves before
 * it creates anything, so a second start sees the first one's slot; a start that failed released its claim, which frees
 * the slot it reserved.
 */
const runningOn = (items: ReadonlyArray<Item>, host: string, board: BoardShape, now: number) => {
  // A slot is one attempt, and one attempt may be several items: the items of one thread share its slot, and a start
  // still preparing before its thread exists claimed its whole group under one claim id, so the members of that group
  // hold one slot between them. A claim written before that id existed groups by its clock reading, as it did before.
  const held = items.flatMap(item => {
    if (board.isClosed(item)) return []
    const hosts = hostsOf(item)
    if (hosts.length === 0 ? host !== 'local' : !hosts.includes(host)) return []
    const thread = item.links.find(link => link.type === 'thread' && link.relation === 'attempt')
    if (thread !== undefined) return board.categoryOf(item.status) === 'doing' ? [{ item, group: `thread:${thread.target}` }] : []
    const started = item.links.some(link => (link.type === 'thread' || link.type === 'run') && link.relation === 'attempt')
    if (!started && hosts.length > 0 && item.claim !== null && item.claim.until > now) return [{ item, group: `start:${item.claim.id ?? item.claim.at}` }]
    return []
  })
  const onePerGroup = new Map(held.map(each => [each.group, each.item]))
  return [...onePerGroup.values()]
}

/** The item with `host` as the only host its attempt holds a slot on: a start reserves one worker, never two. */
const reserving = (item: Item, host: string, at: number) =>
  withLink({ ...item, links: item.links.filter(link => link.type !== 'host') }, { type: 'host', target: host, relation: 'attempt', at })

type Integration = NonNullable<Review['integration']>

/**
 * One landing entry, as the queue answers it: the fields that decide an item, not the whole ledger row. `description` is
 * what names the item a landing is for (`b:<id> …`, the description the accept enqueues with), `enqueuedAt` orders a
 * thread's entries so the newest one decides.
 */
const LandingEntry = Schema.Struct({
  id: Schema.String,
  status: Schema.String,
  description: Schema.NullOr(Schema.String),
  note: Schema.NullOr(Schema.String),
  conflicts: Schema.Array(Schema.String),
  enqueuedAt: Schema.Number,
})
type LandingEntry = typeof LandingEntry.Type
const EnqueuedLanding = Schema.Struct({ integration: Schema.NullOr(LandingEntry) })
const decodeEnqueuedLanding = Schema.decodeUnknownEffect(EnqueuedLanding)
const LandingEntries = Schema.Array(LandingEntry)
const decodeLandingEntries = Schema.decodeUnknownEffect(LandingEntries)
const InnerFailure = Schema.Struct({ _tag: Schema.String, message: Schema.optionalKey(Schema.String), hint: Schema.optionalKey(Schema.String) })
const decodeInnerFailure = Schema.decodeUnknownOption(InnerFailure)

/** Every status a landing run leaves behind: the two still in flight are `queued` and `running`. */
const inFlightLanding = (status: string) => status === 'queued' || status === 'running'

/** The item a landing's own description names (`b:<id> …`), so a thread's entries settle their own item and no other. */
const itemNamedBy = (entry: LandingEntry): string | undefined => {
  const [ref] = (entry.description ?? '').split(' ')
  return ref?.startsWith('b:') === true && ref.length > 2 ? ref.slice(2) : undefined
}

/**
 * Every note this file writes on an item that is waiting for a landing, and the one check that reads them back: a settle
 * may touch an item whose note came from here and no other, so `review … waits for a decision` is never a landing's to
 * write over. A wording is added here, or it cannot break the check again.
 */
const LandingWait = {
  queued: (entryId: string) => `accepted; queued for landing as integration ${entryId.slice(0, 8)}, it moves to done when that lands`,
  notIntegrated: (why: string, thread: string, itemId: string) =>
    `accepted but not integrated: ${why}. Fix it, enqueue it again with landing.enqueue for thread ${thread}, then move b:${itemId} to done`,
  parked: (entryId: string, status: string, why: string, thread: string, itemId: string) =>
    `landing ${entryId.slice(0, 8)} parked (${status}): ${why}. Fix it, enqueue it again with landing.enqueue for thread ${thread}, then move b:${itemId} to done`,
  /** The three families above, recognised as written: an item waiting on a decision is nobody's landing. */
  is: (attention: string, note: string | null): boolean =>
    attention === 'blocked' &&
    note !== null &&
    (note.startsWith('accepted; queued for landing as integration ') ||
      note.startsWith('accepted but not integrated: ') ||
      (note.startsWith('landing ') && note.includes(' parked ('))),
}

/** When the item's newest review opened: a landing enqueued before it is older than the decision still to come. */
const newestReviewAt = (item: Item): number | undefined => {
  const times = item.links.filter(link => link.type === 'review').map(link => link.at)
  return times.length === 0 ? undefined : Math.max(...times)
}

const messageOf = (error: { readonly _tag: string }): string => ('message' in error && typeof error.message === 'string' ? error.message : error._tag)
const hintOf = (error: { readonly _tag: string }): string | undefined => ('hint' in error && typeof error.hint === 'string' ? error.hint : undefined)

/** A thread, workspace, message or agent failure during a start, as the backlog's own error with the cause's recovery hint. */
const asStartError = (error: { readonly _tag: string }) =>
  error instanceof ClaimConflict ||
  error instanceof ItemNotFound ||
  error instanceof ItemInvalid ||
  error instanceof RevisionConflict ||
  error instanceof TransitionRefused ||
  error instanceof BacklogFailure
    ? error
    : new BacklogFailure({
        message: `starting the item failed at ${error._tag}: ${messageOf(error)}`,
        hint: hintOf(error) ?? 'fix the cause, then run backlog.start again; the claim was released',
      })

/** A child item to create in the same commit as its parent: the parent's own values fill in what the child omits. */
interface ChildItemSpec {
  title: string
  status: string
  priority: Item['priority']
  tags: ReadonlyArray<string>
  parent: string
  body?: string
  project?: string
  budgetMicros?: number
}

/** One captured entry as the item it creates: what the grammar found, and the column the caller named. */
interface CaptureSpec {
  title: string
  body: string
  tags: ReadonlyArray<string>
  priority?: Item['priority']
  status?: string
  project?: string
}

export interface BacklogOptions {
  readonly store: Store
  readonly settings: BacklogSettings
}

/** The backlog's behavior behind its operations; every write goes through `commit`, one at a time. */
export const makeBacklog = Effect.fn('backlog make')(function* (options: BacklogOptions) {
  const store = options.store
  const settings = options.settings
  const board: BoardShape = BoardRules.make(settings.columns ?? defaultColumns)
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const writes = yield* Semaphore.make(1)
  // Watchers re-read on a change, so a slow one may drop the oldest notices: only the latest state matters.
  const changes = yield* PubSub.sliding<BacklogChange>(1024)
  const leaseMillis = (settings.leaseMinutes ?? 120) * minute
  const serialized = <A, E, R>(effect: Effect.Effect<A, E, R>) => Semaphore.withPermit(writes)(effect)
  const readinessAdvice = settings.readinessAdvice ?? 'off'
  const triageMode = settings.triage ?? 'off'
  /**
   * Answers already paid for, keyed by item id and revision: the start that follows an inspection reuses its verdict
   * instead of asking again, and an edit to the item asks once more.
   */
  const adviceAnswered = new Map<string, Option.Option<string>>()

  const nextId = Effect.gen(function* () {
    const taken = yield* store.ids()
    const draws: Array<number> = []
    // Draw enough randomness up front: minting itself stays pure.
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- a handful of draws, order irrelevant
    for (let index = 0; index < 40; index += 1) draws.push(yield* Random.nextIntBetween(0, 1_000_000))

    let cursor = 0
    return ItemRefs.mint({
      taken,
      pick: bound => {
        const value = draws[cursor % draws.length] ?? 0
        cursor += 1
        return (value + Math.floor(cursor / draws.length)) % bound
      },
    })
  })

  const load = (raw: string) =>
    Effect.gen(function* () {
      const id = ItemRefs.parse(raw)
      if (id === undefined) return yield* new ItemNotFound({ id: raw, hint: 'pass an item id such as k3f9 or b:k3f9; backlog.list shows them' })
      const found = yield* store.find(id)
      if (Option.isNone(found)) return yield* new ItemNotFound({ id, hint: 'the item does not exist (or was removed); backlog.list shows the current items' })

      return found.value
    })

  /**
   * A second opinion on an item the rules already call ready, through the `decide.ask` seam by id (the backlog depends
   * on no judge plugin, and a kernel without one still starts items). It returns the judge's reason when it reads the
   * item as underspecified; a missing implementation, an abstain, a refusal (budget, timeout) or an unreadable answer
   * returns `None`, and the item starts exactly as before. The verdict never authorizes, waives or blocks anything.
   */
  const askReadiness = (item: Item) =>
    Effect.gen(function* () {
      if (readinessAdvice !== 'decide') return Option.none<string>()
      const key = `${item.id}:${item.revision}`
      const answered = adviceAnswered.get(key)
      if (answered !== undefined) return answered
      const kernel = yield* Kernel
      const answer = yield* DecisionAdvice.ask(kernel, {
        caller: 'backlog/readiness',
        question: 'Is this backlog item specified enough to start?',
        criteria:
          'A pass needs a concrete outcome and a way to tell it is done: acceptance criteria, a reproduction, or a linked spec the attempt can read. A title with no described outcome is underspecified.',
        evidence: `Title: ${item.title}\nBody: ${item.body === '' ? '(empty)' : item.body.slice(0, 2_000)}\nTags: ${item.tags.length === 0 ? '(none)' : item.tags.join(', ')}`,
      }).pipe(
        Effect.timeoutOption('30 seconds'),
        Effect.catchCause(cause => Effect.logDebug(`backlog ${item.id}: the readiness advice abstained`, cause).pipe(Effect.as(Option.none<unknown>()))),
      )
      const unspecific = Option.isNone(answer)
        ? Option.none<string>()
        : Option.flatMap(DecisionAdvice.reasoned(answer.value), verdict => (verdict.verdict === 'pass' ? Option.none() : Option.some(verdict.reason)))
      yield* Effect.sync(() => {
        // A board seen for a day would otherwise keep every revision it ever showed.
        if (adviceAnswered.size > 256) adviceAnswered.clear()
        adviceAnswered.set(key, unspecific)
      })

      return unspecific
    }).pipe(Effect.withSpan('backlog readiness advice', { attributes: { itemId: item.id } }))

  /** The line an attempt reads when the judge found the item underspecified; absent when nothing is advised. */
  const advised = (reason: string, instructions: string | undefined) => [`advisor: ${reason}`, instructions ?? ''].filter(text => text !== '').join('\n\n')

  const record = (
    item: string,
    attribution: {
      readonly actor: Principal
      readonly kind: ActivityKind
      readonly text: string
      readonly changes?: ReadonlyArray<FieldChange>
      readonly onBehalfOf?: Principal
      readonly reason?: string
    },
  ) =>
    Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis
      const activity: Activity = {
        id: WallClock.randomId(),
        item,
        at,
        actor: attribution.actor,
        kind: attribution.kind,
        text: attribution.text,
        changes: attribution.changes ?? [],
        onBehalfOf: attribution.onBehalfOf ?? null,
        reason: attribution.reason ?? null,
      }
      yield* store.addActivity(activity)
    })

  type CommitActivity = {
    readonly actor: Principal
    readonly kind: ActivityKind
    readonly text: string
    readonly onBehalfOf?: Principal
    readonly reason?: string
  }

  /** Writes the next state of an item: +1 revision, fresh `updatedAt`, activity with what changed, live change. */
  const commit: (
    next: Item,
    activity: CommitActivity | null,
    options?: { readonly synced?: boolean; readonly comments?: ReadonlyArray<Comment> },
  ) => Effect.Effect<Item, BacklogFailure> = (next, activity, options = {}) =>
    Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis
      // A sync stamps `syncedAt` with the write's own time, so `updatedAt > syncedAt` later means a local change: an edit in
      // the sync's own millisecond is stamped one later, or the next sync would take the tracker's text over it.
      const updatedAt = Math.max(at, next.updatedAt, options.synced === true || next.external === null ? 0 : next.external.syncedAt + 1)
      const external = options.synced === true && next.external !== null ? { ...next.external, syncedAt: updatedAt } : next.external
      const written: Item = { ...next, external, revision: next.revision + 1, updatedAt }
      // A child closing may finish its parent: the roll-up runs after the write, through `move`, so a grandparent
      // rolls up in turn.
      const before = yield* store.find(next.id)
      const write = Effect.gen(function* () {
        yield* store.put(written)
        // The item's earlier versions are these rows: what this write changed, old and new, in the fields a person reads.
        if (activity !== null) yield* record(written.id, { ...activity, changes: ItemVersions.between(Option.getOrUndefined(before), written) })
        if (options.comments !== undefined) yield* Effect.forEach(options.comments, store.addComment, { discard: true })
      })
      // Publish only after the item, activity, links and imported comments are durable together.
      yield* options.comments === undefined ? write : store.transaction(write)
      yield* PubSub.publish(changes, { _tag: 'Changed', id: written.id, revision: written.revision, removed: false })
      if (written.parent !== null && board.isClosed(written) && !(Option.isSome(before) && board.isClosed(before.value))) yield* rollup(written)

      return written
    })

  const checkRevision = (item: Item, expected: number | undefined) =>
    expected === undefined || expected === item.revision
      ? Effect.void
      : Effect.fail(
          new RevisionConflict({
            id: item.id,
            expected,
            actual: item.revision,
            hint: 'someone changed the item since you read it: read it again (backlog.get), then retry',
          }),
        )

  const checkColumn = (status: string) =>
    board.categoryOf(status) === undefined
      ? Effect.fail(new ItemInvalid({ message: `no column "${status}"`, hint: `use one of ${board.columns.map(column => column.id).join(', ')}` }))
      : Effect.void

  const checkParent = (id: string, parent: string | null | undefined) =>
    Effect.gen(function* () {
      if (parent === undefined || parent === null) return parent
      const target = yield* load(parent)
      if (target.id === id) return yield* new ItemInvalid({ message: 'an item cannot be its own parent', hint: 'pick another parent or pass null' })
      let ancestor: Item | undefined = target
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- walking a parent chain is sequential
      for (let depth = 0; ancestor !== undefined && depth < 10; depth += 1) {
        if (ancestor.parent === id)
          return yield* new ItemInvalid({ message: 'that parent is a descendant of this item', hint: 'pick a parent outside its subtree' })
        ancestor = ancestor.parent === null ? undefined : Option.getOrUndefined(yield* store.find(ancestor.parent))
      }

      return target.id
    })

  /** `b:<id>` in a text becomes `related` item links (those that exist). */
  const refLinks = (item: Item, text: string, at: number) =>
    Effect.gen(function* () {
      let next = item
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- a few refs per text
      for (const ref of ItemRefs.inText(text)) {
        if (ref === item.id || Option.isNone(yield* store.find(ref))) continue
        next = withLink(next, { type: 'item', target: ref, relation: 'related', at })
      }

      return next
    })

  const move = (item: Item, category: ColumnCategory, actor: Principal, text: string, patch: Partial<Item> = {}) => {
    const status = board.columnFor(category)
    return commit({ ...item, ...patch, status }, { actor, kind: 'moved', text: `${text} → ${status}` })
  }

  /**
   * A parent notices its children finishing: once every child is closed and one is done, the parent moves according to
   * `parentWhenChildrenDone` (`review` by default: a person decides, an agent never closes a parent on its own).
   */
  const rollup = (child: Item): Effect.Effect<void, BacklogFailure> =>
    Effect.gen(function* () {
      const mode = settings.parentWhenChildrenDone ?? 'review'
      if (mode === 'off' || child.parent === null) return
      const found = yield* store.find(child.parent)
      if (Option.isNone(found)) return
      const parent = found.value
      if (board.isClosed(parent)) return
      const siblings = (yield* store.all()).filter(item => item.parent === parent.id)
      if (siblings.some(item => !board.isClosed(item))) return
      if (!siblings.some(item => board.categoryOf(item.status) === 'done')) return
      const list = siblings.map(item => `b:${item.id}`).join(', ')
      if (mode === 'done') {
        yield* move(parent, 'done', backlogService, `all children done (${list})`, { claim: null, attention: 'none', attentionNote: null })
        return
      }
      if (board.categoryOf(parent.status) === 'review') return
      yield* move(parent, 'review', backlogService, `all children done (${list})`, {
        attention: 'review',
        attentionNote: `all children are done (${list}): move b:${parent.id} to done, or reopen a child`,
      })
    })

  // ── Operations ──

  const list = (input: typeof backlogList.input.Type) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const all = yield* store.all()

      const at = board.index(all)
      const search = input.search?.toLowerCase()
      const items = all
        .filter(item => input.status === undefined || input.status.includes(item.status))
        .filter(item => input.tag === undefined || item.tags.includes(input.tag))
        .filter(item => input.assignee === undefined || item.assignee?.id === input.assignee)
        .filter(item => input.attention !== true || item.attention !== 'none')
        .filter(item => input.ready !== true || board.isReady(item, at, now))
        .filter(item => search === undefined || `b:${item.id}\n${item.title}\n${item.body}`.toLowerCase().includes(search))
        .filter(item => input.thread === undefined || item.links.some(link => link.type === 'thread' && link.target === input.thread))
        .toSorted(byPriority)
      const limit = input.limit ?? 1000

      return { columns: board.columns, items: items.slice(0, limit), ...(items.length > limit ? { more: true } : {}) }
    })

  /** Readiness with its reasons, for one item or every open one; ready items first, then highest priority. */
  const ready = (input: typeof backlogReady.input.Type) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const all = yield* store.all()
      const at = board.index(all)
      const items = input.id === undefined ? all.filter(item => !board.isClosed(item)) : [yield* load(input.id)]
      const entries = items.map(item => ({ item, reasons: board.readiness(item, at, now) }))
      const ordered = entries
        .toSorted((left, right) => Number(right.reasons.length === 0) - Number(left.reasons.length === 0) || byPriority(left.item, right.item))
        .slice(0, input.limit ?? 1000)
      // One item inspected on its own is what a person or an agent is about to start: the readiness advice asks there,
      // and never for a whole board, which is a render rather than an inspection.
      if (input.id !== undefined) {
        const [entry] = ordered
        if (entry !== undefined && entry.reasons.length === 0) yield* askReadiness(entry.item)
      }

      return ordered.map(({ item, reasons }) => ({
        id: item.id,
        title: item.title,
        status: item.status,
        priority: item.priority,
        ready: reasons.length === 0,
        reasons,
        dependsOn: [...(at.blockers.get(item.id) ?? [])].toSorted(),
        children: at.children.get(item.id) ?? [],
      }))
    })

  const get = (raw: string) =>
    Effect.gen(function* () {
      const item = yield* load(raw)
      const [comments, activity, receipts, all] = yield* Effect.all([store.comments(item.id), store.activity(item.id), store.receipts(item.id), store.all()])

      // A receipt holds its thread's running total, so a thread with several attempts counts once, by its newest receipt.
      const newest = new Map(receipts.map(receipt => [receipt.threadId, receipt]))
      const spent = [...newest.values()].reduce(
        (sum, receipt) => ({
          calls: sum.calls + receipt.calls,
          tokens: sum.tokens + receipt.inputTokens + receipt.outputTokens,
          costMicros: sum.costMicros + receipt.costMicros,
        }),
        { calls: 0, tokens: 0, costMicros: 0 },
      )
      const children = all.filter(each => each.parent === item.id).map(each => each.id)
      const source = item.external === null ? undefined : (settings.sources ?? []).find(each => each.id === item.external?.source)
      return {
        item,
        comments,
        // A description of ten thousand characters is read on demand (`backlog.version`): fifty edits of it would otherwise
        // be a megabyte in every answer.
        activity: activity.map(entry => ({ ...entry, changes: entry.changes.map(ItemVersions.sent) })),
        receipts,
        spent,
        children,
        tracker: item.external === null || source === undefined ? null : { id: source.id, kind: source.kind, push: source.push === true },
      } satisfies ItemDetail
    })

  /** Creates one item under the caller (already inside `serialized`); `create` and `split` both land here. */
  const createItem = (
    input: {
      readonly title: string
      readonly body?: string
      readonly status?: string
      readonly priority?: Item['priority']
      readonly tags?: ReadonlyArray<string>
      readonly assignee?: Principal
      readonly parent?: string
      readonly project?: string
      readonly budgetMicros?: number
      readonly estimate?: number
      readonly dueOn?: string
    },
    actor: Principal,
    at: number,
  ) =>
    Effect.gen(function* () {
      const status = input.status ?? board.columns[0]?.id ?? 'inbox'
      yield* checkColumn(status)
      const id = yield* nextId
      const parent = yield* checkParent(id, input.parent)
      const base: Item = {
        id,
        title: input.title,
        body: input.body ?? '',
        status,
        priority: input.priority ?? 'none',
        tags: input.tags === undefined ? [] : [...input.tags],
        assignee: input.assignee ?? null,
        parent: parent ?? null,
        project: input.project ?? null,
        attention: 'none',
        attentionNote: null,
        links: [],
        claim: null,
        external: null,
        budgetMicros: input.budgetMicros ?? null,
        estimate: input.estimate ?? null,
        dueOn: input.dueOn ?? null,
        rank: 0,
        revision: 0,
        createdBy: actor,
        createdAt: at,
        updatedAt: at,
      }
      return yield* commit(yield* refLinks(base, base.body, at), { actor, kind: 'created', text: `created in ${status}` })
    })

  const create = (input: typeof backlogCreate.input.Type) =>
    serialized(
      Effect.gen(function* () {
        const actor = yield* caller
        const at = yield* Clock.currentTimeMillis
        const project = yield* checkedProject(input.project)
        return yield* createItem({ ...input, ...(project === null ? {} : { project }) }, actor, at)
      }),
    )

  /** Decomposes an item into children (parent link set), optionally each waiting on the previous one. */
  const split = (input: typeof backlogSplit.input.Type) =>
    serialized(
      Effect.gen(function* () {
        const actor = yield* caller
        const at = yield* Clock.currentTimeMillis
        const parent = yield* load(input.id)
        yield* checkRevision(parent, input.expectedRevision)
        if (board.isClosed(parent))
          return yield* new TransitionRefused({
            id: parent.id,
            message: `b:${parent.id} is ${parent.status}`,
            hint: 'reopen it with backlog.move before splitting it into children',
          })
        const children: Array<Item> = []
        // NOTE: sequential by construction: each child's link points at the child created before it.
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- children are minted one by one, ids depend on the previous
        for (const child of input.children) {
          const spec: ChildItemSpec = {
            title: child.title,
            status: board.columnFor('todo'),
            priority: child.priority ?? parent.priority,
            tags: child.tags ?? parent.tags,
            parent: parent.id,
            // A child is the parent's work, in the parent's project: a start of it runs where the parent runs.
            ...(parent.project === null ? {} : { project: parent.project }),
          }
          if (child.body !== undefined) spec.body = child.body
          if (child.budgetMicros !== undefined) spec.budgetMicros = child.budgetMicros
          const created = yield* createItem(spec, actor, at)
          const previous = children[children.length - 1]
          children.push(
            input.sequential === true && previous !== undefined
              ? yield* commit(withLink(created, { type: 'item', target: previous.id, relation: 'depends-on', at }), null)
              : created,
          )
        }
        const ids = children.map(child => `b:${child.id}`).join(', ')
        const written = yield* commit(parent, { actor, kind: 'updated', text: `split into ${ids}` })

        return {
          parent: written,
          children: yield* Effect.forEach(children, child => load(child.id)),
        }
      }),
    )

  /**
   * One edit of an item's fields, as `backlog.update` makes it and as a restore makes it again. `note` is the line the
   * activity reads (`restored the earlier title`); it is not the operation's input, because the kernel calls a
   * contributed run with a second argument of its own.
   */
  const edit = (input: typeof backlogUpdate.input.Type, note?: string) =>
    serialized(
      Effect.gen(function* () {
        const actor = yield* caller
        const at = yield* Clock.currentTimeMillis
        const item = yield* load(input.id)
        yield* checkRevision(item, input.expectedRevision)
        const parent = yield* checkParent(item.id, input.parent)
        const added = (input.addLinks ?? []).map(link => ({ ...link, relation: link.relation ?? ('related' as const) }))
        // An item link must name an existing item (a `b:` prefix is the same target) and never itself.
        for (const link of added) {
          if (link.type !== 'item') continue
          const target = ItemRefs.parse(link.target)
          if (target === item.id) return yield* new ItemInvalid({ message: 'an item cannot depend on itself', hint: 'pick another item, or remove the link' })
          if (target === undefined || Option.isNone(yield* store.find(target)))
            return yield* new ItemInvalid({
              message: `no item ${link.target}`,
              hint: 'link an existing item (backlog.list shows ids)',
            })
        }
        let next: Item = {
          ...item,
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.body === undefined ? {} : { body: input.body }),
          ...(input.priority === undefined ? {} : { priority: input.priority }),
          ...(input.tags === undefined ? {} : { tags: input.tags }),
          ...(input.assignee === undefined ? {} : { assignee: input.assignee }),
          ...(parent === undefined ? {} : { parent }),
          ...(input.attention === undefined ? {} : { attention: input.attention }),
          ...(input.attentionNote === undefined ? {} : { attentionNote: input.attentionNote }),
          ...(input.budgetMicros === undefined ? {} : { budgetMicros: input.budgetMicros }),
        }
        if (input.estimate !== undefined) next = { ...next, estimate: input.estimate }
        if (input.dueOn !== undefined) next = { ...next, dueOn: input.dueOn }
        if (input.project !== undefined) {
          const project = yield* checkedProject(input.project)
          next = { ...next, project }
        }
        for (const link of input.removeLinks ?? []) next = withoutLink(next, link.type, link.target)
        for (const link of added) next = withLink(next, { type: link.type, target: ItemRefs.parse(link.target) ?? link.target, relation: link.relation, at })
        if (input.body !== undefined) next = yield* refLinks(next, input.body, at)
        // A dependency edge that closes a loop would leave every item on it waiting forever: refuse the write.
        const touchesDependencies = added.some(link => link.type === 'item' && (link.relation === 'depends-on' || link.relation === 'blocks'))
        if (touchesDependencies || parent !== undefined) {
          const all = yield* store.all()
          const loop = BoardRules.cycle(all.map(each => (each.id === next.id ? next : each)))
          if (loop !== undefined)
            return yield* new ItemInvalid({
              message: `that would make a dependency cycle: ${loop.map(id => 'b:' + id).join(' → ')}`,
              hint: 'remove one of those links (backlog.update removeLinks) or pick another parent',
            })
        }
        const fields = Object.keys(input).filter(key => key !== 'id' && key !== 'expectedRevision')
        return yield* commit(next, { actor, kind: 'updated', text: note ?? `updated ${fields.join(', ')}` })
      }),
    )

  const update = (input: typeof backlogUpdate.input.Type) => edit(input)

  /** Whether the judge reads one kept capture as actionable work; any abstain, refusal or unreadable answer is a no. */
  const judgedActionable = (item: Item) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const answer = yield* DecisionAdvice.ask(kernel, {
        caller: 'backlog/capture',
        question: 'Is this backlog capture actionable work (not a note, an idea or a question to discuss)?',
        criteria: 'A pass is a concrete change someone could start: a fix, a feature, a chore with a describable outcome.',
        evidence: `Title: ${item.title}\nBody: ${item.body === '' ? '(empty)' : item.body.slice(0, 2_000)}\nTags: ${item.tags.length === 0 ? '(none)' : item.tags.join(', ')}`,
      }).pipe(
        Effect.timeoutOption('30 seconds'),
        Effect.catchCause(cause => Effect.logDebug(`backlog ${item.id}: the triage judge abstained`, cause).pipe(Effect.as(Option.none<unknown>()))),
      )

      return Option.isSome(answer) && Option.exists(DecisionAdvice.reasoned(answer.value), verdict => verdict.verdict === 'pass')
    }).pipe(Effect.withSpan('backlog triage judge', { attributes: { itemId: item.id } }))

  /**
   * Linear's triage over the inbox (plugins/backlog/README.md L13–L14): a suspected duplicate is linked and
   * flagged, never closed; a prioritised bug or task is accepted into the todo column; the judge, when the board opts
   * in, accepts a kept capture it reads as work. Items outside the inbox are skipped.
   */
  const entry = (id: string, outcome: TriageEntry['outcome'], reason: string): TriageEntry => ({ id, outcome, reason })

  /** A suggestion the person turned down stays down until the item changes: the dismissal is still its last activity. */
  const dismissalText = 'triage: suggestion dismissed'
  const dismissed = (item: Item) => Effect.map(store.activity(item.id), activity => activity.at(-1)?.text === dismissalText)

  const triage = (input: typeof backlogTriage.input.Type) =>
    Effect.gen(function* () {
      const actor = yield* caller
      const all = yield* store.all()
      const mode = input.mode ?? 'apply'
      const inInbox = (item: Item) => board.columns.find(column => column.id === item.status)?.category === 'backlog'
      const chosen = input.ids === undefined ? all.filter(inInbox) : yield* Effect.forEach(input.ids, raw => load(raw))
      return yield* Effect.forEach(chosen, item =>
        Effect.gen(function* () {
          if (!inInbox(item)) return entry(item.id, 'skipped', `in ${item.status}, not the inbox`)
          if (mode === 'dismiss') {
            yield* serialized(Effect.flatMap(load(item.id), latest => commit(latest, { actor, kind: 'attention', text: dismissalText })))
            return entry(item.id, 'skipped', 'suggestion dismissed')
          }
          if (mode === 'preview' && (yield* dismissed(item))) return entry(item.id, 'skipped', 'suggestion dismissed')
          const key = Capture.titleKey(item.title)
          const twin = all.find(
            other =>
              other.id !== item.id && !board.isClosed(other) && Capture.titleKey(other.title) === key && (!inInbox(other) || other.createdAt < item.createdAt),
          )
          if (twin !== undefined) {
            const reason = `possible duplicate of b:${twin.id}`
            if (mode === 'preview') return entry(item.id, 'duplicate', reason)
            yield* serialized(
              Effect.gen(function* () {
                const latest = yield* load(item.id)
                const at = yield* Clock.currentTimeMillis
                const linked = BoardRules.hasLink(latest, 'item', twin.id)
                  ? latest
                  : BoardRules.withLink(latest, { type: 'item', target: twin.id, relation: 'related', at })
                yield* commit({ ...linked, attention: 'needs-input', attentionNote: reason }, { actor, kind: 'attention', text: `triage: ${reason}` })
              }),
            )
            return entry(item.id, 'duplicate', reason)
          }
          const work = !item.tags.some(tag => tag === 'note' || tag === 'idea' || tag === 'question')
          const prioritised = work && item.priority !== 'none'
          const judged = !prioritised && mode === 'apply' && triageMode === 'decide' && !item.tags.includes('note') && (yield* judgedActionable(item))
          if (!prioritised && !judged) return entry(item.id, 'kept', work ? 'no priority yet' : 'a note, idea or question stays in the inbox')
          const reason = prioritised ? `a ${item.priority} ${item.tags.includes('bug') ? 'bug' : 'task'}` : 'the judge read it as actionable work'
          if (mode === 'preview') return entry(item.id, 'accepted', reason)
          yield* moveTo({ id: item.id, status: board.columnFor('todo') })

          return entry(item.id, 'accepted', reason)
        }),
      )
    })

  /** A brain dump as inbox items (dshfiles' grammar, `capture.ts`), triaged on the spot when the board says so. */
  const capture = (input: typeof backlogCapture.input.Type) =>
    Effect.gen(function* () {
      const parsed = Capture.parse(input.text)
      if (parsed.length === 0) return yield* new ItemInvalid({ message: 'nothing to capture', hint: 'write a title, or one list entry per item' })
      const project = yield* checkedProject(input.project)
      const created = yield* serialized(
        Effect.gen(function* () {
          const actor = yield* caller
          const at = yield* Clock.currentTimeMillis
          return yield* Effect.forEach(parsed, entry => {
            const spec: CaptureSpec = {
              title: entry.title,
              body: entry.body,
              tags: entry.tags,
            }
            if (entry.priority !== undefined) spec.priority = entry.priority
            if (input.status !== undefined) spec.status = input.status
            if (project !== null) spec.project = project
            return createItem(spec, actor, at)
          })
        }),
      )
      if (triageMode === 'off') return created
      yield* triage({ ids: created.map(item => item.id) })
      return yield* Effect.forEach(created, item => load(item.id))
    })

  /**
   * The shared manual order: the board as it reads now (rank, then priority and recency for equal ranks), the moved
   * items cut out and put back after the anchor, then every rank renumbered and only the changed items written. A
   * reorder records no activity and keeps `updatedAt`: it changes where a card sits, not the work, so neither the
   * "updated" ordering nor a tracker sync reads it as an edit.
   */
  const reorder = (input: typeof backlogReorder.input.Type) =>
    serialized(
      Effect.gen(function* () {
        const moved = yield* Effect.forEach(input.ids, raw => Effect.map(load(raw), item => item.id))
        const after = input.after === null ? null : (yield* load(input.after)).id
        if (after !== null && moved.includes(after))
          return yield* new ItemInvalid({ message: `b:${after} cannot be placed after itself`, hint: 'anchor the move on an item that is not being moved' })
        const all = (yield* store.all()).toSorted((left, right) => left.rank - right.rank || BoardRules.byPriority(left, right))
        const byId = new Map(all.map(item => [item.id, item]))
        const rest = all.filter(item => !moved.includes(item.id))
        const at = after === null ? 0 : rest.findIndex(item => item.id === after) + 1
        const ordered = [...rest.slice(0, at), ...moved.flatMap(id => byId.get(id) ?? []), ...rest.slice(at)]
        const changed = ordered.flatMap((item, index) => (item.rank === (index + 1) * 1024 ? [] : [{ ...item, rank: (index + 1) * 1024 }]))
        return yield* Effect.forEach(changed, item =>
          Effect.gen(function* () {
            const written: Item = { ...item, revision: item.revision + 1 }
            yield* store.put(written)
            yield* PubSub.publish(changes, { _tag: 'Changed', id: written.id, revision: written.revision, removed: false })

            return written
          }),
        )
      }),
    )

  const reviewAccepted = (item: Item) =>
    Effect.map(store.activity(item.id), activity => activity.findLast(entry => entry.kind === 'review')?.text.startsWith('accepted') === true)

  /** The review of the item's latest attempt when it still waits for a decision. */
  const pendingReview = (item: Item) =>
    Effect.map(store.activity(item.id), activity => {
      const last = activity.findLast(entry => entry.kind === 'review')
      const review = item.links.findLast(link => link.type === 'review')
      return last !== undefined && review !== undefined && last.text === `opened ${review.target}` ? review.target : undefined
    })

  /** Reviews this plugin accepted for a `backlog.move`; their observed accept is already settled here. */
  const settledByMove = new Set<string>()

  /** A move through the review gate; `note` is the line the activity reads in place of `from → to` (a restore names itself). */
  const gatedMove = (
    input: { readonly id: string; readonly status: string; readonly expectedRevision?: number; readonly acceptReview?: boolean },
    note?: string,
  ) =>
    Effect.gen(function* () {
      const item = yield* load(input.id)
      yield* checkColumn(input.status)
      const review = board.categoryOf(input.status) === 'done' ? yield* pendingReview(item) : undefined
      if (review === undefined || !(yield* operationLoaded(reviewsAccept.id))) return yield* moveNow(input, note)
      if (input.acceptReview !== true)
        return yield* new TransitionRefused({
          id: item.id,
          message: `b:${item.id} has review ${review} waiting for a decision`,
          hint: `decide the review first: accept it (reviews.accept ${review}, or backlog.move with acceptReview: true, which accepts it and lets the accept move the item), request changes or reject it`,
        })
      yield* checkRevision(item, input.expectedRevision)
      // Accepting outside the write lock: the accept's own effects (integration) may take a while.
      settledByMove.add(review)
      const kernel = yield* Kernel
      const outcome = yield* kernel.invoke(reviewsAccept, { reviewIds: [review] }).pipe(
        Effect.map(output => output.outcomes[0]),
        Effect.tapError(() => Effect.sync(() => settledByMove.delete(review))),
        Effect.mapError(
          error =>
            new TransitionRefused({
              id: item.id,
              message: `accepting review ${review} failed: ${messageOf(error)}`,
              hint: hintOf(error) ?? 'a person accepts the review (reviews.accept), then the item moves',
            }),
        ),
      )
      if (outcome === undefined || outcome._tag !== 'Accepted') {
        yield* Effect.sync(() => settledByMove.delete(review))
        return yield* new TransitionRefused({
          id: item.id,
          message: `accepting review ${review} failed: ${outcome?.message ?? 'no outcome was returned'}`,
          hint: outcome?.hint ?? 'a person accepts the review (reviews.accept), then the item moves',
        })
      }
      const accepted = outcome.review
      yield* onReviewDecided({
        threadId: accepted.threadId,
        runId: accepted.runId,
        reviewId: accepted.id,
        decision: 'accepted',
        note: accepted.note,
        integration: accepted.integration,
      })
      return yield* load(item.id)
    })

  const moveTo = (input: { readonly id: string; readonly status: string; readonly expectedRevision?: number; readonly acceptReview?: boolean }) =>
    gatedMove(input)

  const moveNow = (input: { readonly id: string; readonly status: string; readonly expectedRevision?: number }, note?: string) =>
    serialized(
      Effect.gen(function* () {
        const actor = yield* caller
        const item = yield* load(input.id)
        yield* checkRevision(item, input.expectedRevision)
        yield* checkColumn(input.status)
        const category = board.categoryOf(input.status)
        if (category === 'done' && !(yield* callerDecides) && !(yield* reviewAccepted(item)))
          return yield* new TransitionRefused({
            id: item.id,
            message: `${actor.kind} ${actor.id} cannot mark b:${item.id} done without an accepted review`,
            hint: 'move it to the review column (or start it with backlog.start, which ends in review) and let a person accept it; for a move by hand, ask the person with a question',
          })
        const closing = category === 'done' || category === 'dropped'
        const next: Item = closing
          ? { ...item, status: input.status, claim: null, attention: 'none', attentionNote: null }
          : // Moving the item is the person's answer to a tracker disagreement: the next sync pushes its column.
            { ...item, status: input.status, ...(item.attention === 'tracker' ? { attention: 'none' as const, attentionNote: null } : {}) }
        return yield* commit(next, { actor, kind: 'moved', text: note ?? `${item.status} → ${input.status}` })
      }),
    )

  /**
   * The attributed branch of the done rule: `backlog.done` moves an item to a done column for the person accountable
   * for it. The activity keeps the real actor (the plugin that verified the work), the person, and the reason; an
   * agent still cannot mark work done, because the person behind the move is the one the rule checks.
   */
  const doneOnBehalf = (input: typeof backlogDone.input.Type) =>
    serialized(
      Effect.gen(function* () {
        const actor = yield* caller
        const item = yield* load(input.id)
        yield* checkRevision(item, input.expectedRevision)
        yield* checkColumn(input.status)
        if (board.categoryOf(input.status) !== 'done')
          return yield* new ItemInvalid({
            message: `b:${item.id}: backlog.done only moves an item to a done column, and ${input.status} is not one`,
            hint: `move it with backlog.move, or pass the board's done column (backlog.list lists them)`,
          })
        if (input.onBehalfOf.kind !== 'human' || isGuestSubject(input.onBehalfOf.id))
          return yield* new TransitionRefused({
            id: item.id,
            message: `${input.onBehalfOf.kind} ${input.onBehalfOf.id} cannot have b:${item.id} marked done on its behalf`,
            hint: 'the done rule needs a person accountable for the item: have a person publish the task with doneWhen: verified, or move it to the review column and let a person accept it',
          })
        // The review still holds: an attributed done is not a second way around a pending review.
        const review = yield* pendingReview(item)
        if (review !== undefined && !(yield* reviewAccepted(item)))
          return yield* new TransitionRefused({
            id: item.id,
            message: `b:${item.id} has review ${review} waiting for a decision`,
            hint: `decide the review first: a person accepts it (reviews.accept ${review}), or moves the item to done by hand`,
          })
        const next: Item = { ...item, status: input.status, claim: null, attention: 'none', attentionNote: null }
        return yield* commit(next, {
          actor,
          kind: 'moved',
          text: `${item.status} → ${input.status} on behalf of ${input.onBehalfOf.id}: ${input.reason}`,
          onBehalfOf: input.onBehalfOf,
          reason: input.reason,
        })
      }),
    )

  /**
   * An earlier value of one field, put back (plans/work/backlog-versions.md, ask00043): a new edit, never a rewrite of
   * the history. Any version of the field may be picked, not only the newest: its `before` is what gets written, checked
   * against the item's revision like every other write. It runs through `backlog.update`, or `backlog.move` for a column,
   * so it has their rights (an agent still cannot put an item back to done) and it records a version of its own. Our text
   * stays ours; a column that crosses the tracker's own state is what the next sync sends, and `pushes` says which.
   */
  const restore = (input: typeof backlogRestore.input.Type) =>
    Effect.gen(function* () {
      const item = yield* load(input.id)
      const version = (yield* store.activity(item.id)).find(entry => entry.id === input.change)
      if (version === undefined)
        return yield* new ItemInvalid({
          message: `b:${item.id} has no activity ${input.change}`,
          hint: 'backlog.get lists its activity, and each row that changed something carries the `id` a restore takes.',
        })
      const change = version.changes.find(entry => entry.field === input.field)
      if (change === undefined)
        return yield* new ItemInvalid({
          message: `that change of b:${item.id} moved no ${input.field}`,
          hint: `it changed ${version.changes.map(entry => entry.field).join(', ') || 'nothing a restore puts back'}; name one of those fields.`,
        })
      const name = ItemVersions.label(input.field).toLowerCase()
      const earlier = change.before
      const current = ItemVersions.asText(input.field, item)
      if (earlier === current)
        return yield* new ItemInvalid({
          message: `the ${input.field} of b:${item.id} already reads what that version holds`,
          hint: 'pick another version of it, or nothing: backlog.get lists the item’s activity, newest last.',
        })
      // What the next sync sends, said before anything is written: a column crossing the tracker's own state, where it pushes.
      const source = item.external === null ? undefined : (settings.sources ?? []).find(each => each.id === item.external?.source)
      const push =
        input.field !== 'status' || earlier === null || source === undefined || item.external === null
          ? null
          : TrackerWords.pushSentence({
              status: earlier,
              closed: board.isClosed({ ...item, status: earlier }),
              tracker: { name: TrackerWords.of(source.kind), push: source.push === true },
              external: { key: item.external.key, state: item.external.state },
            })
      if (input.apply !== true) return { applied: false, field: input.field, from: current, to: earlier, item, pushes: push }
      const reason = `restored the earlier ${name}`
      if (input.field === 'status') {
        if (earlier === null) return yield* new ItemInvalid({ message: 'that version of the column is empty', hint: 'Move the item by hand (backlog.move).' })
        // Through the review gate like `backlog.move`: an earlier done column is no way around a pending review.
        yield* gatedMove({ id: item.id, status: earlier, expectedRevision: item.revision }, reason)
      } else {
        const write = ItemVersions.writeOf(input.field, earlier)
        if (write === undefined)
          return yield* new ItemInvalid({
            message: `the ${input.field} of b:${item.id} is not a field an edit writes back`,
            hint: 'A title, description, priority, label list, assignee, parent, project, estimate or due day restores; a claim, a link and an attention flag keep their own operations.',
          })
        yield* edit({ id: item.id, ...write, expectedRevision: item.revision }, reason)
      }

      return { applied: true, field: input.field, from: current, to: earlier, item: yield* load(item.id), pushes: push }
    })

  /**
   * The whole text of one change (`backlog.version`): `backlog.get` sends a long value as its size, and the item's page
   * reads it here when a person asks to see it before restoring it. A read, and nothing more.
   */
  const version = (input: typeof backlogVersion.input.Type) =>
    Effect.gen(function* () {
      const item = yield* load(input.id)
      const entry = (yield* store.activity(item.id)).find(each => each.id === input.change)
      const change = entry?.changes.find(each => each.field === input.field)
      if (change === undefined)
        return yield* new ItemNotFound({
          id: item.id,
          hint: `no activity ${input.change} of b:${item.id} moved its ${input.field}; backlog.get lists its activity, and each change row carries the field names.`,
        })

      return { field: change.field, before: change.before, after: change.after }
    })

  const comment = (input: { readonly id: string; readonly body: string; readonly image?: string }) =>
    serialized(
      Effect.gen(function* () {
        const actor = yield* caller
        const at = yield* Clock.currentTimeMillis
        const item = yield* load(input.id)
        if (!input.body.trim() && !input.image) return yield* new ItemInvalid({ message: 'Empty comment', hint: 'Write a comment or attach a picture.' })
        const created: Comment = {
          ...(input.image ? { image: input.image } : {}),
          id: WallClock.randomId(),
          item: item.id,
          author: actor,
          body: input.body,
          at,
          externalId: null,
        }
        yield* store.addComment(created)
        yield* commit(yield* refLinks(item, input.body, at), { actor, kind: 'commented', text: input.body.slice(0, 120) })

        return created
      }),
    )

  const remove = (input: { readonly ids: readonly string[]; readonly confirm?: true }) =>
    serialized(
      Effect.gen(function* () {
        const ids = new Set(input.ids.map(raw => ItemRefs.parse(raw) ?? raw))
        const results = yield* Effect.forEach(ids, id =>
          Effect.gen(function* () {
            const item = yield* load(id)
            if (input.confirm !== true) return { id, status: 'preview' as const, message: item.title }
            yield* store.remove(item.id)
            yield* PubSub.publish(changes, { _tag: 'Changed', id: item.id, revision: item.revision + 1, removed: true })

            return { id, status: 'removed' as const, message: item.title }
          }).pipe(
            Effect.catch(error => Effect.succeed({ id, status: 'failed' as const, message: error._tag === 'ItemNotFound' ? error.hint : error.message })),
          ),
        )

        return { results }
      }),
    )

  /** The attempt links an item already carries, as a start names them: what a refused repeat has to reconcile. */
  const attemptsNamed = (item: Item) =>
    item.links.filter(link => link.relation === 'attempt' && (link.type === 'thread' || link.type === 'run')).map(link => `${link.type} ${link.target}`)

  /**
   * The claim a `backlog.start` takes, under the id of that one start: its items share the id, so the host it reserves
   * counts them as the one attempt they are, while two starts in the same millisecond stay apart. Unlike `backlog.claim`,
   * which renews the holder's own lease, a start never takes an item that is already claimed: a live claim means one
   * attempt owns it — an earlier start still in flight — so the repeat is refused before a thread, workspace or turn
   * exists instead of running the item twice.
   */
  const claimForStart = (item: Item, holder: Principal, at: number, until: number, id: string) => {
    const current = item.claim
    if (current === null || current.until <= at) return Effect.succeed({ ...item, claim: { id, holder, at, until } } satisfies Item)
    const attempts = attemptsNamed(item)
    return Effect.fail(
      new ClaimConflict({
        id: item.id,
        holder: current.holder,
        until: current.until,
        hint:
          attempts.length === 0
            ? `reconcile the start of b:${item.id} first: ${current.holder.id} holds it until the lease ends, and a start runs one attempt. Read it (backlog.get b:${item.id}), then release the claim (backlog.release b:${item.id}), wait for the lease, or pick other work (backlog.list ready: true)`
            : `b:${item.id} already has an attempt in flight (${attempts.join(', ')}) held by ${current.holder.id}, and a second start would run the item twice. Reconcile it (backlog.reconcile, then backlog.get b:${item.id}), or release the claim (backlog.release b:${item.id}) once that attempt is really gone; if it is not yours, pick other work (backlog.list ready: true)`,
      }),
    )
  }

  const claimFor = (item: Item, holder: Principal, minutes: number | undefined, now: number) =>
    Effect.gen(function* () {
      const current = item.claim
      if (current !== null && current.until > now && current.holder.id !== holder.id)
        return yield* new ClaimConflict({
          id: item.id,
          holder: current.holder,
          until: current.until,
          hint: `b:${item.id} is claimed by ${current.holder.id}; do not retry, pick other work (backlog.list ready: true) or ask them to release it`,
        })

      return {
        ...item,
        claim: { id: WallClock.randomId(), holder, at: now, until: now + (minutes === undefined ? leaseMillis : minutes * minute) },
      } satisfies Item
    })

  const claim = (input: { readonly id: string; readonly holder?: Principal; readonly leaseMinutes?: number }) =>
    serialized(
      Effect.gen(function* () {
        const actor = yield* caller
        const now = yield* Clock.currentTimeMillis
        const item = yield* load(input.id)
        if (board.isClosed(item))
          return yield* new TransitionRefused({
            id: item.id,
            message: `b:${item.id} is ${item.status}`,
            hint: 'move it back to an open column before claiming it',
          })
        const holder = input.holder ?? actor
        const next = yield* claimFor(item, holder, input.leaseMinutes, now)
        const renews = item.claim !== null && item.claim.until > now
        return yield* commit(next, { actor, kind: renews ? 'renewed' : 'claimed', text: `${renews ? 'renewed' : 'claimed'} by ${holder.id}` })
      }),
    )

  /** Whether the caller took the claim the item has now: whoever starts an item takes it for the agent that works on it. */
  const tookClaim = (item: Item, actor: Principal) =>
    Effect.map(store.activity(item.id), activity => {
      const taken = activity.findLast(entry => entry.kind === 'claimed')?.actor
      return taken !== undefined && taken.id === actor.id && taken.kind === actor.kind
    })

  const release = (input: { readonly id: string }) =>
    serialized(
      Effect.gen(function* () {
        const actor = yield* caller
        const now = yield* Clock.currentTimeMillis
        const item = yield* load(input.id)
        if (item.claim === null) return item
        const may = item.claim.until <= now || item.claim.holder.id === actor.id || (yield* callerDecides) || (yield* tookClaim(item, actor))
        if (!may)
          return yield* new ClaimConflict({
            id: item.id,
            holder: item.claim.holder,
            until: item.claim.until,
            hint: 'only its holder, who took it, or a person can release a claim: ask the person with a question, or pick other work (backlog.list ready: true)',
          })
        return yield* commit({ ...item, claim: null }, { actor, kind: 'released', text: `released (held by ${item.claim.holder.id})` })
      }),
    )

  /**
   * The first message of an attempt: the item as the project's WORKFLOW.md (or the board's template) renders it, then
   * every other item the one thread starts, named by its reference and title, then what the caller added.
   */
  const promptFor = (item: Item, project: string | undefined, instructions: string | undefined, also: ReadonlyArray<Item> = []) =>
    Effect.gen(function* () {
      const workflow =
        project === undefined
          ? Option.none<string>()
          : yield* fs.readFileString(path.join(project, 'WORKFLOW.md')).pipe(
              Effect.map(text => Option.some(workflowPrompt(text))),
              Effect.orElseSucceed(() => Option.none<string>()),
            )
      const comments = yield* store.comments(item.id)

      const text = renderTemplate(
        Option.getOrElse(workflow, () => settings.promptTemplate ?? defaultPrompt),
        {
          ref: item.id,
          title: item.title,
          body: item.body,
          tags: item.tags.join(', '),
          comments: comments.length === 0 ? '' : `Comments:\n${comments.map(each => `- ${each.author.id}: ${each.body}`).join('\n')}\n`,
        },
      )
      const starts =
        also.length === 0 ? '' : `\n\nThis thread starts ${also.length + 1} items:\n${[item, ...also].map(each => `- b:${each.id} ${each.title}`).join('\n')}`
      return instructions === undefined ? `${text}${starts}` : `${text}${starts}\n\n${instructions}`
    })

  const operationLoaded = (id: string) => Effect.flatMap(Effect.service(Kernel), kernel => Effect.map(Effect.option(kernel.operation(id)), Option.isSome))

  /**
   * The project an item names, checked: the folders `projects.list` knows are the projects this installation has, and a
   * folder it does not name is refused with the one command that adds it, so a start never runs in a folder nobody
   * meant. An installation without the projects plugin owns no projects: what it is given is kept as it is.
   */
  const checkedProject = (project: string | null | undefined) =>
    Effect.gen(function* () {
      if (project === null || project === undefined) return null
      if (!(yield* operationLoaded(projectsList.id))) return project
      const kernel = yield* Kernel
      // Loaded and failing is not the same as absent: a folder nobody could check is refused, so a start never runs in
      // one by accident of a read that failed.
      const listed = yield* kernel.invoke(projectsList, { images: false }).pipe(
        Effect.catchCause(cause =>
          Effect.logDebug(`backlog: projects.list could not be read for ${project}`, cause).pipe(
            Effect.andThen(
              Effect.fail(
                new ItemInvalid({
                  message: `the projects could not be read, so ${project} could not be checked, and nothing was written`,
                  hint: 'try again in a moment: `notre projects list` names the folders this installation runs in, and the same call with the same folder works once it answers',
                }),
              ),
            ),
          ),
        ),
      )
      if (listed.projects.some(each => each.path === project)) return project
      return yield* new ItemInvalid({
        message: `${project} is not a project this installation knows`,
        hint: `add the folder first (\`notre projects add ${project}\`), then set it again; every folder a thread already runs in is a known project too`,
      })
    })

  /**
   * The attempt's JJ workspace path, or null. A workspace that workspace already provisioned for the new thread
   * (its `autoWorkspace` wraps `threads.create`) is the attempt's: creating a second one would fail with
   * WorkspaceExists, and ignoring it would leave the item without the workspace its tools run in.
   */
  const attemptWorkspace = (input: {
    readonly thread: string
    readonly project: { readonly path: string; readonly explicit: boolean } | undefined
    readonly base: string | undefined
    readonly wanted: boolean
  }) =>
    Effect.gen(function* () {
      const none = (skipped: string | null) => ({ path: null, skipped })
      if (!(yield* operationLoaded(workspacesCreate.id))) return none(null)
      const kernel = yield* Kernel
      const existing = yield* kernel.invoke(workspacesGet, { thread: input.thread }).pipe(
        Effect.map(workspace => workspace.path),
        Effect.catchTag('WorkspaceNotFound', () => Effect.succeed(null)),
      )
      if (existing !== null) return { path: existing, skipped: null }
      const project = input.project
      if (project === undefined || !input.wanted) return none(null)
      const created = kernel.invoke(workspacesCreate, {
        thread: input.thread,
        project: project.path,
        ...(input.base === undefined ? {} : { base: input.base }),
      })
      // A project named in the call must get its workspace. The caller's project scope is a default: a project that
      // is not a JJ repository runs the attempt in place, and the item's activity says why.
      if (project.explicit) return { path: (yield* created).path, skipped: null }
      return yield* created.pipe(
        Effect.map(workspace => ({ path: workspace.path, skipped: null })),
        Effect.catch(error => Effect.succeed(none(`no JJ workspace in ${project.path} (${error._tag}): ${hintOf(error) ?? messageOf(error)}`))),
      )
    })

  /**
   * Every item a start names, each once: the one it starts, then `alsoIds` (one thread for several items,
   * `backlog.startSelection` mode `one`). Two names for one item would start it twice, so a repeat is refused before
   * anything is claimed.
   */
  const startGroup = (input: { readonly id: string; readonly alsoIds?: ReadonlyArray<string> | undefined }) =>
    Effect.gen(function* () {
      const ids = [input.id, ...(input.alsoIds ?? [])].map(raw => ItemRefs.parse(raw) ?? raw)
      const repeated = ids.find((id, index) => ids.indexOf(id) !== index)
      if (repeated !== undefined)
        return yield* new ItemInvalid({
          message: `b:${repeated} is named twice, so it would start twice`,
          hint: 'name each item once: the item the thread starts, then alsoIds without it or another repeat',
        })
      return yield* Effect.forEach(ids, load)
    })

  const start = (input: typeof backlogStart.input.Type) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const actor = yield* caller
      if (!(yield* operationLoaded(agentRun.id)))
        return yield* new BacklogFailure({
          message: 'no agent loop is loaded',
          hint: 'enable the agent-loop plugin (notre plugins enable agent-loop), then start the item again',
        })
      // Nothing runs on a default nobody picked (owner, 2026-12-15): a start that is not an agent's own names what runs.
      const named = input.agent ?? input.route?.model ?? input.model ?? input.execution?.model ?? input.execution?.account
      if (actor.kind !== 'agent' && named === undefined)
        return yield* new ItemInvalid({
          message: `b:${input.id}: backlog.start names no model, so nothing was started`,
          hint: `Pick what runs: Start agent on the board asks for the model, account and effort; from the CLI pass --model <provider/model> or --agent <id> (notre backlog start b:${input.id} --model <provider/model>); an MCP or API call passes route { model, account, effort }.`,
        })
      const agent = actor.kind === 'agent' && input.agent === undefined ? actor.id : (named ?? actor.id)
      const holder: Principal = actor.kind === 'agent' ? actor : { id: agent, kind: 'agent' }
      // A binding and the legacy fields say different things about where the turn runs: refusing beats picking one.
      if (input.execution !== undefined && (input.host !== undefined || input.model !== undefined))
        return yield* new ItemInvalid({
          message: `b:${input.id}: backlog.start takes either \`execution\` or \`host\` and \`model\`, not both`,
          hint: 'Name the worker, account and model in execution (`{ workerId, account, model }`), or start without execution to use the legacy `host` and `model` fields.',
        })
      if (input.route !== undefined && (input.model !== undefined || input.execution !== undefined))
        return yield* new ItemInvalid({
          message: `b:${input.id}: backlog.start takes a route, a model or an execution, not several`,
          hint: 'Name what runs once: route (`{ model, account, effort }`) as the model picker picks it, model alone, or execution for a bound worker.',
        })
      // A named executor's worker is the host its attempt holds a slot on: one name, so a start cannot book one host and
      // run on another.
      const host = input.execution?.workerId ?? input.host ?? 'local'
      const model = input.execution === undefined ? input.model : input.execution.model
      const cap = (settings.slots ?? {})[host]
      // Every item this one thread starts: the one it names, then `alsoIds`. The claim below takes them all or none.
      const group = yield* startGroup(input)
      // One thread runs in one project: its items have to agree on it, and one that disagrees is a question for the
      // person, never a guess. `backlog.startSelection` mode `one` is this start (`alsoIds`), so the rule lives here and
      // both meet it.
      if (input.project === undefined && group.length > 1) {
        const projects = new Set(group.map(item => item.project ?? ''))
        if (projects.size > 1)
          return yield* new ItemInvalid({
            message: `the items of one thread are in ${projects.size} projects: ${[...projects].map(project => (project === '' ? 'no project' : project)).join(', ')}`,
            hint: 'name the project the one thread runs in (`project`), or start one thread for each item (`mode: each`)',
          })
      }
      // The readiness advice asks about an item the rules already call ready, before the claim (a claimed item is not
      // ready anymore) and outside the write lock, since it spends model tokens. A refusal to start is decided below.
      const advice = yield* Effect.gen(function* () {
        if (readinessAdvice !== 'decide') return Option.none<string>()
        const now = yield* Clock.currentTimeMillis
        const item = yield* load(input.id)
        if (board.readiness(item, board.index(yield* store.all()), now).length > 0) return Option.none<string>()
        return yield* askReadiness(item)
      }).pipe(
        Effect.catchCause(cause => Effect.logDebug(`backlog ${input.id}: the readiness advice was skipped`, cause).pipe(Effect.as(Option.none<string>()))),
      )
      // Claim under the write lock: of two concurrent starts exactly one gets each item. Every item is checked before any
      // claim is written, and the claims of one start are written together, so a start of several takes all of them or
      // none: a refusal on the last item never leaves the earlier ones held until their lease ends.
      const claimedItems = yield* serialized(
        Effect.gen(function* () {
          // One clock reading and one claim id for the whole group: its members are the one attempt a still preparing
          // start counts as (`runningOn`), and two starts in the same millisecond stay two attempts.
          const now = yield* Clock.currentTimeMillis
          const claimId = WallClock.randomId()
          const until = now + leaseMillis
          const items = yield* Effect.forEach(group, item => load(item.id))
          yield* Effect.forEach(items, item =>
            Effect.gen(function* () {
              if (board.isClosed(item))
                return yield* new TransitionRefused({ id: item.id, message: `b:${item.id} is ${item.status}`, hint: 'move it back to todo before starting it' })
              if (input.ignoreReadiness !== true) {
                const blocking = board
                  .readiness(item, board.index(yield* store.all()), now)
                  .filter(reason => reason._tag === 'BlockedBy' || reason._tag === 'OpenChildren')
                if (blocking.length > 0) {
                  const ids = blocking
                    .flatMap(reason =>
                      reason._tag === 'BlockedBy' ? [`b:${reason.item}`] : reason._tag === 'OpenChildren' ? reason.items.map(id => `b:${id}`) : [],
                    )
                    .join(', ')
                  return yield* new TransitionRefused({
                    id: item.id,
                    message: `b:${item.id} is not ready`,
                    hint: `finish ${ids} first (backlog.ready b:${item.id}), start a ready child, or pass ignoreReadiness: true`,
                  })
                }
              }
            }),
          )
          // One start is one attempt, however many items it carries: it takes one slot, not one per item.
          if (cap !== undefined) {
            const running = runningOn(yield* store.all(), host, board, now)
            if (running.length + 1 > cap)
              return yield* new TransitionRefused({
                id: input.id,
                message: `b:${input.id} waits: ${host} runs ${running.length} of ${cap} attempts (${running.map(each => `b:${each.id}`).join(', ')})`,
                hint: `start it when one reaches review (notre backlog list --status doing), on another machine with --host <name> (or execution.workerId), or raise plugins.builtin.backlog.config.slots.${host}`,
              })
          }
          // The slot is held from here on, not once the items are doing: a start that is still creating its thread and
          // workspace already runs on that host, and each commit reserves it in the same write that takes the claim.
          // Every claim is taken before any is written, so a conflict on the last item is found while nothing is held.
          const claims = yield* Effect.forEach(items, item => claimForStart(item, holder, now, until, claimId))
          const taken: Array<Item> = []
          return yield* Effect.forEach(claims, item =>
            commit(reserving(item, host, now), { actor, kind: 'claimed', text: `claimed by ${holder.id} to start work` }).pipe(
              Effect.tap(written => Effect.sync(() => taken.push(written))),
            ),
          ).pipe(
            // A write that fails after its neighbours landed gives those claims back. Already under the write lock here:
            // taking it again would wait for itself.
            Effect.tapError(error =>
              Effect.forEach(taken, held => releaseOne(held, `start failed: ${messageOf(error)}`), { discard: true }).pipe(Effect.ignore),
            ),
          )
        }),
      )
      const claimed = claimedItems[0]
      if (claimed === undefined)
        return yield* new BacklogFailure({ message: `b:${input.id}: this start claimed no item`, hint: 'name the item to start (backlog.list shows the ids)' })
      const alsoClaimed = claimedItems.slice(1)
      const releaseOnFailure = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.tapError(effect, error =>
          serialized(Effect.forEach(claimedItems, held => releaseOne(held, `start failed: ${messageOf(error)}`), { discard: true })).pipe(Effect.ignore),
        )
      // What the attempt runs in: the project the caller names, else the item's own, else the caller's project scope
      // (which is what the board and `notre backlog start` give when they pass none). Only a project the caller named is
      // `explicit`: it must get its workspace, while a default that is no JJ repository runs the attempt in place.
      const scoped = (yield* CurrentInvocation).scope.project
      const project = input.project ?? claimed.project ?? scoped ?? undefined
      const attemptProject = project === undefined ? undefined : { path: project, explicit: input.project !== undefined }
      return yield* releaseOnFailure(
        Effect.gen(function* () {
          // One thread for every item of the start: its title names them by ref, the primary item's title after them.
          const refs = claimedItems.map(item => `b:${item.id}`).join(' ')
          const thread = yield* kernel.invoke(threadsCreate, {
            title: `${refs} ${claimed.title}`.slice(0, 120),
            ...(project === undefined ? {} : { project }),
          })
          const attempt = yield* attemptWorkspace({ thread: thread.id, project: attemptProject, base: input.base, wanted: input.workspace !== false })
          const workspace = attempt.path
          const prompt = yield* promptFor(
            claimed,
            workspace ?? project,
            Option.match(advice, { onNone: () => input.instructions, onSome: reason => advised(reason, input.instructions) }),
            alsoClaimed,
          )
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: prompt }] })
          const at = yield* Clock.currentTimeMillis
          const where = workspace !== null ? ` in ${workspace}` : attempt.skipped === null ? '' : `; ${attempt.skipped}`
          const linked = yield* serialized(
            Effect.forEach(claimedItems, each =>
              Effect.gen(function* () {
                let next = withLink(yield* load(each.id), { type: 'thread', target: thread.id, relation: 'attempt', at })
                next = withLink(next, { type: 'host', target: host, relation: 'attempt', at })
                if (workspace !== null) next = withLink(next, { type: 'workspace', target: workspace, relation: 'attempt', at })
                return yield* commit(next, { actor, kind: 'linked', text: `thread ${thread.id}${where}` })
              }),
            ),
          )
          // The thread carries the sum of the budgets its items name: every item with a budget counts, so one thread for
          // several items is capped by what they ask for together, and a cap nobody set never hides one somebody did.
          const caps = linked.flatMap(item => (item.budgetMicros === null ? [] : [item.budgetMicros]))
          const limit = caps.reduce((sum, each) => sum + each, 0)
          if (caps.length > 0 && (yield* operationLoaded('budgets.set')))
            yield* kernel
              .invokeEncoded('budgets.set', {
                budget: {
                  id: `backlog-${linked[0]?.id ?? claimed.id}-${thread.id}`.toLowerCase().slice(0, 64),
                  scope: 'thread',
                  subject: thread.id,
                  metric: 'costMicros',
                  window: 'total',
                  limit,
                },
              })
              .pipe(Effect.catchCause(cause => Effect.logWarning('backlog: the item budget was not set; the run is not capped', { cause: String(cause) })))
          const unbound: typeof agentRun.input.Type = {
            threadId: thread.id,
            ...(input.agent === undefined ? {} : { agent: input.agent }),
            ...(model === undefined ? {} : { model }),
            ...(input.route === undefined ? {} : { route: input.route }),
            ...(input.wait === undefined ? {} : { wait: input.wait }),
          }
          // The binding rides down to the external turn, which leases exactly that account on that worker.
          const runInput: typeof agentRun.input.Type = input.execution === undefined ? unbound : { ...unbound, execution: input.execution }
          const run = yield* kernel.invoke(agentRun, runInput)
          const items = yield* serialized(
            Effect.forEach(claimedItems, each =>
              Effect.gen(function* () {
                const latest = yield* load(each.id)
                const withRun = withLink(latest, { type: 'run', target: run.runId, relation: 'attempt', at })
                // A `wait: true` start may already be in review (the observer moved it); only a fresh start moves to doing.
                if (board.categoryOf(latest.status) === 'review' || board.isClosed(latest))
                  return yield* commit(withRun, { actor, kind: 'started', text: `run ${run.runId}` })
                return yield* move(withRun, 'doing', actor, `started run ${run.runId}`, { assignee: holder, attention: 'none', attentionNote: null })
              }),
            ),
          )
          const item = items[0] ?? claimed

          return {
            item,
            threadId: thread.id,
            runId: run.runId,
            workspace,
            openThreadOnStart: settings.openThreadOnStart === true,
            reviewMode: settings.reviewMode ?? 'human',
          }
        }).pipe(Effect.mapError(asStartError)),
      )
    })

  /**
   * Gives back a claim a start took: the item records why it did not start, and its claim goes. Only this start's claim
   * is ours to give back — a claim its holder renewed, or one another agent took after the lease ended, belongs to that
   * attempt now and stays.
   */
  const releaseOne = (held: Item, note: string) =>
    Effect.gen(function* () {
      const latest = yield* load(held.id)
      const own = latest.claim !== null && latest.claim.id === held.claim?.id && latest.claim.holder.id === held.claim?.holder.id
      if (!own) return yield* commit({ ...latest, attention: 'blocked', attentionNote: note }, { actor: backlogService, kind: 'attention', text: note })
      return yield* commit(
        { ...latest, claim: null, attention: 'blocked', attentionNote: note },
        { actor: backlogService, kind: 'released', text: 'released: the start failed' },
      )
    })

  /**
   * A start from a selection (owner ask `ask00055`): one thread for each item, or one thread for all of them. The rule
   * lives here rather than in a view, so the board, the CLI and an agent ask for the same two modes, and every start is a
   * `backlog.start` through the kernel: its guards, its claim, its readiness rule, its per-host slots and what it must
   * name all apply, unchanged.
   */
  const startSelection = (input: typeof backlogStartSelection.input.Type) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const mode = input.mode ?? 'each'
      const choices = {
        ...(input.agent === undefined ? {} : { agent: input.agent }),
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(input.route === undefined ? {} : { route: input.route }),
        ...(input.project === undefined ? {} : { project: input.project }),
        ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
        ...(input.base === undefined ? {} : { base: input.base }),
        ...(input.instructions === undefined ? {} : { instructions: input.instructions }),
        ...(input.host === undefined ? {} : { host: input.host }),
        ...(input.execution === undefined ? {} : { execution: input.execution }),
        ...(input.ignoreReadiness === undefined ? {} : { ignoreReadiness: input.ignoreReadiness }),
      }
      // The same item twice would start twice, and a second press arrives as its own call: it is refused before any of
      // them starts, so a repeated press starts nothing a second time.
      const ids = [...new Set(input.ids.map(raw => ItemRefs.parse(raw) ?? raw))]
      if (ids.length !== input.ids.length)
        return yield* new ItemInvalid({
          message: 'the same item is picked twice, so it would start twice',
          hint: 'pick each item once, then start the selection again',
        })
      const items = yield* Effect.forEach(ids, load)
      if (mode === 'each') {
        // One start for each item, in turn: each is its own claim, thread, workspace and run, one that fails does not
        // stop the others, and the answer says which failed and why.
        const outcomes = yield* Effect.forEach(items, item => kernel.invoke(backlogStart, { ...choices, id: item.id }).pipe(Effect.result))
        const results = items.map((item, index) => ({ item, outcome: outcomes[index] }))
        const threads = results.flatMap(({ item, outcome }) =>
          outcome?._tag === 'Success' ? [{ threadId: outcome.success.threadId, runId: outcome.success.runId, items: [item.id] }] : [],
        )
        const started = results.flatMap(({ item, outcome }) => (outcome?._tag === 'Success' ? [item.id] : []))
        const failed = results.flatMap(({ item, outcome }) =>
          outcome === undefined || outcome._tag === 'Success'
            ? []
            : [{ id: item.id, message: messageOf(outcome.failure), hint: hintOf(outcome.failure) ?? 'fix the cause, then start it again (backlog.start)' }],
        )
        yield* Effect.annotateCurrentSpan({ 'backlog.started': started.length, 'backlog.failed': failed.length })

        return { mode, threads, started, failed } satisfies StartSelection
      }
      // One thread for all: `backlog.start` refuses items of different projects unless it is told the one the thread
      // runs in, so the answer is the same whether a person picked the items or a caller named them.
      const [first, ...rest] = items
      if (first === undefined) return yield* new ItemInvalid({ message: 'nothing is picked', hint: 'pick the items to start' })
      const one = yield* kernel.invoke(backlogStart, { ...choices, id: first.id, alsoIds: rest.map(item => item.id) })

      return {
        mode,
        threads: [{ threadId: one.threadId, runId: one.runId, items: items.map(item => item.id) }],
        started: items.map(item => item.id),
        failed: [],
      } satisfies StartSelection
    })

  // ── Lifecycle reactions (observers) ──

  /** Items with an attempt in this thread; usually one. */
  const ofThread = (threadId: string) => Effect.map(store.byLink('thread', threadId), items => items.filter(item => hasLink(item, 'thread', threadId)))

  /**
   * Writes down what the thread has spent. A review moves its items first and writes this after: the usage report takes
   * as long as it takes, and must not keep a finished item in doing. The change it publishes is how a page hears of it.
   */
  const receipt = (item: Item, runId: string, threadId: string) =>
    Effect.gen(function* () {
      if (!(yield* operationLoaded(usageReport.id))) return
      const kernel = yield* Kernel
      const report = yield* kernel.invoke(usageReport, { groupBy: 'thread', thread: threadId })
      const group = report.groups[0]
      const at = yield* Clock.currentTimeMillis
      yield* store.putReceipt({
        item: item.id,
        runId,
        threadId,
        calls: group?.calls ?? 0,
        inputTokens: group?.inputTokens ?? 0,
        outputTokens: group?.outputTokens ?? 0,
        costMicros: group?.costMicros ?? 0,
        at,
      })
      const latest = yield* load(item.id)
      yield* PubSub.publish(changes, { _tag: 'Changed', id: latest.id, revision: latest.revision, removed: false })
    }).pipe(Effect.catchCause(cause => Effect.logWarning('backlog: the receipt was not recorded', { cause: String(cause) })))

  /** The receipts that counted a call whose amounts were corrected; a removed item's are gone with it. */
  const correctReceipts = (call: UsageCorrection) =>
    Effect.gen(function* () {
      for (const id of yield* store.correctReceipts(call)) {
        const latest = yield* load(id)
        yield* PubSub.publish(changes, { _tag: 'Changed', id, revision: latest.revision, removed: false })
      }
    })

  const receipts = (items: ReadonlyArray<Item>, attempt: { readonly runId: string; readonly threadId: string }) =>
    Effect.forEach(items, item => receipt(item, attempt.runId, attempt.threadId), { discard: true })

  const onReviewOpened = (input: { readonly threadId: string; readonly runId: string; readonly reviewId: string }) =>
    Effect.gen(function* () {
      const items = yield* ofThread(input.threadId)
      yield* Effect.forEach(
        items,
        item =>
          serialized(
            Effect.gen(function* () {
              const at = yield* Clock.currentTimeMillis
              // The turn runs before `agent.run` answers `start`, so its review can open first: the run is linked here
              // too, or the item would sit in review without the run the review holds.
              const withRun = withLink(yield* load(item.id), { type: 'run', target: input.runId, relation: 'attempt', at })
              const latest = withLink(withRun, { type: 'review', target: input.reviewId, relation: 'attempt', at })
              // Dogfooding F21: a timer woke the thread of a done item and its review moved the item back to review.
              // Finished work stays finished; a person reopens it, with the review linked for them to decide.
              const category = board.categoryOf(latest.status)
              if (category === 'done' || category === 'dropped')
                return yield* commit(latest, {
                  actor: backlogService,
                  kind: 'review',
                  text: `opened ${input.reviewId} after the item was ${latest.status}; it stays ${latest.status} (reopen it with backlog.move to rework it)`,
                })
              yield* record(item.id, { actor: backlogService, kind: 'review', text: `opened ${input.reviewId}` })
              yield* move(latest, 'review', backlogService, `review ${input.reviewId} opened`, {
                attention: 'review',
                attentionNote: `review ${input.reviewId} waits for a decision`,
              })
            }),
          ),
        { discard: true },
      )
      yield* receipts(items, input)
    })

  /**
   * A run whose review was skipped: `reviews.open` answers `Off` for a run that changed nothing (and for a config that
   * turns reviews off), so no review will ever move the item. It is settled by the rule `reconcileRuns` already applies
   * to a completed run with no review — review, flagged for a person, never done by itself — and the attempt's claim is
   * released: nothing holds the item any more, and a claim left on it kept every pick away from it while the `doing` item
   * held an auto-start slot forever.
   *
   * A run that changed nothing is also just a question in a thread, so only the item's own attempt settles it: the run
   * has to be in the thread the item was last started in, the item has to be in doing or still claimed, and an open
   * review, a closed item or work a person already settled stays as it is. Anything else changes nothing on the item,
   * not even its run links: `reconcileRuns` reads the last run link as the attempt.
   */
  const onReviewSkipped = (input: { readonly threadId: string; readonly runId: string }) =>
    Effect.gen(function* () {
      const items = yield* ofThread(input.threadId)
      yield* Effect.forEach(
        items,
        item =>
          serialized(
            Effect.gen(function* () {
              const latest = yield* load(item.id)
              // A question in an old thread: another attempt holds the item, and this run is not that attempt.
              const attemptThread = latest.links.findLast(link => link.type === 'thread' && link.relation === 'attempt')
              if (attemptThread?.target !== input.threadId) return
              // Finished work stays finished, an open review waits for a person, and an open item nobody claimed (a
              // rejected attempt, a person's move) is not this run's to reopen.
              const category = board.categoryOf(latest.status)
              if (category === 'review' || category === 'done' || category === 'dropped') return
              if (category !== 'doing' && latest.claim === null) return
              const at = yield* Clock.currentTimeMillis
              const withRun = withLink(latest, { type: 'run', target: input.runId, relation: 'attempt', at })
              yield* move(withRun, 'review', backlogService, `run ${input.runId} completed without a review`, {
                claim: null,
                attention: 'review',
                attentionNote: 'the run completed without a review; a person moves it to done or back to todo',
              })
            }),
          ),
        { discard: true },
      )
      yield* receipts(items, input)
    })

  /**
   * Whether the accepted attempt's work is on its base, for `doneWhen: integrated`. The integration `reviews.accept`
   * already ran is reused; otherwise the thread workspace is enqueued through the landing queue, as the accepting person.
   * The entry it queued comes back with the answer, so the waiting note can name the line that will finish the item.
   */
  const integrationOf = (threadId: string, given: Integration | null) =>
    Effect.gen(function* () {
      if (given !== null) return { integration: given, landing: null }
      if (!(yield* operationLoaded('landing.enqueue')))
        return {
          integration: {
            baseAdvanced: false,
            upToDate: false,
            conflicts: 0,
            note: 'the landing queue is not loaded, so nothing was enqueued',
          } satisfies Integration,
          landing: null,
        }
      const kernel = yield* Kernel
      const item = (yield* store.byLink('thread', threadId)).find(each =>
        each.links.some(link => link.type === 'thread' && link.target === threadId && link.relation === 'attempt'),
      )
      const input =
        item === undefined ? { source: 'thread', thread: threadId } : { source: 'thread', thread: threadId, description: `b:${item.id} ${item.title}` }
      const result = yield* Effect.result(Participants.asPartOf('backlog')(kernel.invokeEncoded('landing.enqueue', input)))

      if (result._tag === 'Failure') {
        const inner = result.failure._tag === 'OperationFailed' ? Option.getOrUndefined(decodeInnerFailure(result.failure.error)) : undefined
        const detail = inner === undefined ? result.failure._tag : `${inner._tag}${inner.message === undefined ? '' : `: ${inner.message}`}`
        return {
          integration: {
            baseAdvanced: false,
            upToDate: false,
            conflicts: 0,
            note: `landing.enqueue failed (${detail}); run \`notre landing enqueue ${threadId}\` after fixing it.`,
          } satisfies Integration,
          landing: null,
        }
      }
      const decoded = yield* Effect.result(decodeEnqueuedLanding(result.success))
      if (decoded._tag === 'Failure' || decoded.success.integration === null)
        return {
          integration: {
            baseAdvanced: false,
            upToDate: false,
            conflicts: 0,
            note: 'landing.enqueue answered no integration entry; nothing was enqueued.',
          } satisfies Integration,
          landing: null,
        }
      const entry = decoded.success.integration

      return {
        integration: {
          baseAdvanced: entry.status === 'landed',
          upToDate: false,
          conflicts: entry.conflicts.length,
          note: entry.note ?? `queued for landing as integration ${entry.id.slice(0, 8)} (${entry.status})`,
        } satisfies Integration,
        landing: { id: entry.id, status: entry.status },
      }
    })

  const onReviewDecided = (input: {
    readonly threadId: string
    readonly runId: string
    readonly reviewId: string
    readonly decision: 'accepted' | 'changes-requested' | 'rejected'
    readonly note: string | null
    /** What `reviews.accept` integrated; null when it did not try. */
    readonly integration: Integration | null
  }) =>
    Effect.gen(function* () {
      const actor = yield* caller
      const items = yield* ofThread(input.threadId)
      if (items.length === 0) return
      const decided =
        input.decision === 'accepted' && (settings.doneWhen ?? 'accepted') === 'integrated' ? yield* integrationOf(input.threadId, input.integration) : null
      const integration = decided?.integration ?? null
      const landing = decided?.landing ?? null
      const integrated = integration === null || integration.baseAdvanced || integration.upToDate
      /** A landing this accept queued and the queue will finish: the item waits on it, and a settle right after covers it. */
      const waitingOnLanding = input.decision === 'accepted' && !integrated && landing !== null && inFlightLanding(landing.status)
      yield* Effect.forEach(
        items,
        item =>
          serialized(
            Effect.gen(function* () {
              const latest = yield* load(item.id)
              yield* record(item.id, {
                actor,
                kind: 'review',
                text: `${input.decision} ${input.reviewId}${input.note === null ? '' : `: ${input.note}`}`,
              })
              if (input.decision === 'accepted' && integrated)
                return yield* move(latest, 'done', actor, `review ${input.reviewId} accepted by ${actor.id}${integration === null ? '' : ' and integrated'}`, {
                  claim: null,
                  attention: 'none',
                  attentionNote: null,
                })
              if (input.decision === 'accepted') {
                const why =
                  integration?.note ?? (integration !== null && integration.conflicts > 0 ? `${integration.conflicts} conflicts` : 'the base did not move')
                // A line still in the queue needs no fix: it is on its way, and the settle moves the item when it lands.
                const queued = landing !== null && inFlightLanding(landing.status)
                return yield* commit(
                  {
                    ...latest,
                    attention: 'blocked',
                    attentionNote: queued ? LandingWait.queued(landing.id) : LandingWait.notIntegrated(why, input.threadId, item.id),
                  },
                  { actor: backlogService, kind: 'attention', text: `review ${input.reviewId} accepted; waiting for integration` },
                )
              }
              if (input.decision === 'changes-requested')
                return yield* move(latest, 'doing', actor, `changes requested on ${input.reviewId}`, { attention: 'none', attentionNote: null })
              return yield* move(latest, 'todo', actor, `review ${input.reviewId} rejected`, {
                claim: null,
                attention: 'blocked',
                attentionNote: `review rejected${input.note === null ? '' : `: ${input.note}`}`,
              })
            }),
          ),
        { discard: true },
      )
      // The note is only now what tells a settle its item is the one waiting: a queue that landed it in between left no
      // event of its own to hear, so read the line once here, outside the item's semaphore.
      if (waitingOnLanding) yield* settleLanding(input.threadId)
      yield* receipts(items, input)
    })

  /** The observed decision, unless `backlog.move` accepted that review and settled it itself. */
  const onReviewObserved = (input: Parameters<typeof onReviewDecided>[0]) =>
    Effect.suspend(() => (settledByMove.delete(input.reviewId) ? Effect.void : onReviewDecided(input)))

  /**
   * Settles the items of a thread that wait on a landing, from that thread's newest entry. `integrations.watch` replays
   * every stored entry when a subscriber arrives and says nothing about which came last, so an event is only the reason
   * to look again, and three things keep a replay harmless: only an item whose note this file wrote for a landing is
   * touched (`LandingWait`), only a landing newer than the item's newest review is its to settle (a decision made after
   * the landing was queued wins) unless the item's own note names that very entry — `landing.enqueue` is idempotent, so
   * an accept can be handed an entry queued before its review, and that note is the tie — and an entry names its item
   * (`b:<id>`, what the accept enqueues with) or, for a person re-enqueueing the thread, names none and settles every
   * waiting item of that thread.
   */
  const settleLanding = (thread: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      if (!(yield* operationLoaded('integrations.list'))) return
      const listed = yield* Effect.result(kernel.invokeEncoded('integrations.list', { thread }))
      if (listed._tag === 'Failure') return
      const decoded = yield* Effect.result(decodeLandingEntries(listed.success))
      if (decoded._tag === 'Failure') return
      const newest = decoded.success.reduce<LandingEntry | undefined>(
        (best, entry) => (best === undefined || entry.enqueuedAt >= best.enqueuedAt ? entry : best),
        undefined,
      )
      if (newest === undefined) return
      const named = itemNamedBy(newest)
      const candidates =
        named === undefined ? yield* ofThread(thread) : Option.toArray(yield* store.find(named).pipe(Effect.orElseSucceed(() => Option.none())))
      const short = newest.id.slice(0, 8)
      // A fleet entry may carry whole seconds, so a landing of the same second as the review still counts as newer.
      const enqueuedAtSecond = Math.floor(newest.enqueuedAt / 1_000)
      yield* Effect.forEach(
        candidates,
        item =>
          serialized(
            Effect.gen(function* () {
              const latest = yield* load(item.id).pipe(Effect.option)
              if (Option.isNone(latest)) return
              const current = latest.value
              if (current.status !== 'review' || !LandingWait.is(current.attention, current.attentionNote)) return
              // The accept can be handed the entry the thread already had, queued before its review opened: the note it
              // then writes names that entry, which is the one tie an older landing still has to this item.
              const tied = current.attentionNote === LandingWait.queued(newest.id)
              const review = newestReviewAt(current)
              if (!tied && review !== undefined && enqueuedAtSecond < Math.floor(review / 1_000)) return
              if (newest.status === 'landed') {
                yield* move(current, 'done', backlogService, `landing ${short} landed and integrated`, {
                  claim: null,
                  attention: 'none',
                  attentionNote: null,
                })
                return
              }
              const why = newest.note ?? (newest.conflicts.length > 0 ? `${newest.conflicts.length} conflicts` : newest.status)
              const attentionNote = inFlightLanding(newest.status)
                ? LandingWait.queued(newest.id)
                : LandingWait.parked(newest.id, newest.status, why, thread, current.id)
              if (current.attentionNote === attentionNote) return
              yield* commit(
                { ...current, attention: 'blocked', attentionNote },
                { actor: backlogService, kind: 'attention', text: `landing ${short} ${newest.status}` },
              )
            }),
          ),
        { discard: true },
      )
    })

  /** `b:<id>` in a thread message: link the thread and (by default) move an open item to doing. */
  const onMessage = (input: { readonly thread: string; readonly text: string }) =>
    Effect.gen(function* () {
      const refs = ItemRefs.inText(input.text)
      if (refs.length === 0 || settings.refs?.link === false) return
      const actor = yield* caller
      yield* Effect.forEach(
        refs,
        ref =>
          serialized(
            Effect.gen(function* () {
              const found = yield* store.find(ref)
              if (Option.isNone(found)) return
              const item = found.value
              const at = yield* Clock.currentTimeMillis
              const linked = withLink(item, { type: 'thread', target: input.thread, relation: 'discussed-in', at })
              const category = board.categoryOf(item.status)
              if (settings.refs?.moveToDoing !== false && (category === 'backlog' || category === 'todo'))
                return yield* move(linked, 'doing', actor, `referenced in thread ${input.thread}`)
              if (linked !== item) yield* commit(linked, { actor, kind: 'linked', text: `referenced in thread ${input.thread}` })
            }),
          ),
        { discard: true },
      )
    })

  // ── Reconcile: runs and claims ──

  const reconcileRuns = Effect.gen(function* () {
    const kernel = yield* Kernel
    const now = yield* Clock.currentTimeMillis
    const flags: Array<ReconcileFlag> = []
    const expired: Array<string> = []
    const runsLoaded = yield* operationLoaded(runsGet.id)
    const all = yield* store.all()
    yield* Effect.forEach(
      all,
      item =>
        Effect.gen(function* () {
          const attempt = item.links.findLast(link => link.type === 'run' && link.relation === 'attempt')
          const thread = item.links.findLast(link => link.type === 'thread' && link.relation === 'attempt')
          if (board.categoryOf(item.status) === 'doing' && attempt !== undefined && runsLoaded) {
            const fetched = yield* Effect.result(kernel.invoke(runsGet, { runId: attempt.target }))
            // Dogfooding F8: a one-shot `notre backlog start` forked its run and exited before `runs.start` recorded it;
            // the item sat in doing with a run nobody would ever finish. An attempt whose run does not exist failed.
            if (fetched._tag === 'Failure' && fetched.failure._tag === 'RunNotFound') {
              const reason = `run ${attempt.target} was never recorded (the process that started it ended first)`
              yield* serialized(
                Effect.flatMap(load(item.id), latest =>
                  move(latest, 'todo', backlogService, reason, { claim: null, attention: 'blocked', attentionNote: `${reason}; retry with backlog.start` }),
                ),
              )
              flags.push({ id: item.id, reason })
              return
            }
            const run = fetched._tag === 'Success' ? Option.some(fetched.success) : Option.none()
            if (Option.isSome(run)) {
              const state = run.value.state
              const reviewed = item.links.some(link => link.type === 'review' && link.target.startsWith(`${attempt.target}-r`))
              if (state === 'completed' && !reviewed) {
                if (thread !== undefined) yield* receipt(item, attempt.target, thread.target)
                yield* serialized(
                  Effect.flatMap(load(item.id), latest =>
                    move(latest, 'review', backlogService, `run ${attempt.target} completed without a review`, {
                      attention: 'review',
                      attentionNote: 'the run completed without a review; a person moves it to done or back to todo',
                    }),
                  ),
                )
                flags.push({ id: item.id, reason: `run ${attempt.target} completed without a review` })
                return
              }
              if (state === 'failed' || state === 'cancelled') {
                if (thread !== undefined) yield* receipt(item, attempt.target, thread.target)
                const reason = `run ${attempt.target} ${state}${run.value.reason === null ? '' : `: ${run.value.reason}`}`
                yield* serialized(
                  Effect.flatMap(load(item.id), latest =>
                    move(latest, 'todo', backlogService, reason, { claim: null, attention: 'blocked', attentionNote: `${reason}; retry with backlog.start` }),
                  ),
                )
                flags.push({ id: item.id, reason })
                return
              }
              // Still active: the lease follows the run.
              if (item.claim !== null && item.claim.until <= now)
                yield* serialized(
                  Effect.flatMap(load(item.id), latest =>
                    commit({ ...latest, claim: latest.claim === null ? null : { ...latest.claim, until: now + leaseMillis } }, null),
                  ),
                )
              return
            }
          }
          if (item.claim !== null && item.claim.until <= now) {
            yield* serialized(
              Effect.flatMap(load(item.id), latest =>
                commit({ ...latest, claim: null }, { actor: backlogService, kind: 'released', text: `lease of ${item.claim?.holder.id ?? '?'} expired` }),
              ),
            )
            expired.push(item.id)
          }
        }).pipe(Effect.catchTag('ItemNotFound', error => Effect.logDebug(`backlog: b:${error.id} was removed during reconcile`))),
      { discard: true },
    )

    return { runs: flags, expired }
  })

  // ── Import: another backlog's items ──

  /**
   * Stores mapped records from another backlog, one at a time: each gets a fresh id, its dates stay the source's, a
   * `created` activity records where it came from and the (source, source id) key makes a rerun skip it. `dryRun`
   * reports what it would create and writes nothing.
   */
  const importBatch = (input: { readonly source: string; readonly records: ReadonlyArray<ImportedBacklogRecord>; readonly dryRun?: boolean | undefined }) =>
    serialized(
      Effect.gen(function* () {
        const known = yield* store.importedKeys(input.source)
        const now = yield* Clock.currentTimeMillis
        const items: Array<ImportedItem> = []
        let imported = 0
        let skipped = 0
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each item mints its id from the ones already written
        for (const record of input.records) {
          const existing = known.get(record.sourceId)
          if (existing !== undefined) {
            skipped += 1
            items.push({ sourceId: record.sourceId, ref: record.ref, item: existing, state: 'existing' })
            continue
          }
          if (input.dryRun === true) {
            imported += 1
            items.push({ sourceId: record.sourceId, ref: record.ref, item: null, state: 'would-create' })
            continue
          }
          const id = yield* nextId
          const status = board.categoryOf(record.dshStatus) === undefined ? (board.columns[0]?.id ?? 'inbox') : record.dshStatus
          const written: Item = {
            id,
            title: record.title,
            body: record.body,
            status,
            priority: record.priority,
            tags: [...record.tags],
            assignee: null,
            parent: null,
            project: null,
            attention: 'none',
            attentionNote: null,
            links: record.links.map(link => ({ ...link, relation: 'related' as const, at: record.createdAt })),
            claim: null,
            external: null,
            budgetMicros: null,
            estimate: null,
            dueOn: null,
            rank: 0,
            revision: 1,
            createdBy: dshImportActor,
            createdAt: record.createdAt,
            updatedAt: Math.max(record.createdAt, record.lastActivityAt),
          }
          yield* store.put(written)
          yield* store.addActivity({
            id: WallClock.randomId(),
            item: id,
            at: now,
            actor: dshImportActor,
            kind: 'created',
            text: `imported from dshfiles backlog #${record.ref} (${record.sourceId}), ${record.dshStatus} there`,
            changes: [],
            onBehalfOf: null,
            reason: null,
          })
          yield* store.recordImport({ source: input.source, sourceKey: record.sourceId, item: id, at: now })
          yield* PubSub.publish(changes, { _tag: 'Changed', id, revision: written.revision, removed: false })
          imported += 1
          items.push({ sourceId: record.sourceId, ref: record.ref, item: id, state: 'created' })
        }

        return { imported, skipped, items }
      }),
    )

  return {
    board,
    store,
    changes,
    serialized,
    commit,
    record,
    load,
    correctReceipts,
    receiptCount: store.receiptCount,
    nextId,
    list,
    get,
    ready,
    split,
    create,
    update,
    restore,
    version,
    reorder,
    capture,
    triage,
    moveTo,
    doneOnBehalf,
    comment,
    remove,
    claim,
    release,
    start,
    startSelection,
    onReviewOpened,
    onReviewSkipped,
    onReviewDecided: onReviewObserved,
    settleLanding,
    onMessage,
    reconcileRuns,
    importBatch,
  }
})

export type Backlog = Effect.Success<ReturnType<typeof makeBacklog>>
