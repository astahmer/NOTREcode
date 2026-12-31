import { EventBus, type EventBusShape, EventTopic } from '@notrecode/events-bus'
import { contribute, contributeEach } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Participant } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { processState } from '@notrecode/kernel/process-state'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { migrate } from '@notrecode/storage'
import { followThreadPurge } from '@notrecode/runtime-contracts/thread-purge'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Clock, Effect, Option, Result, Schema, Semaphore, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import type { Doc } from 'yjs'
import {
  type DraftEvent,
  DraftComposerOff,
  DraftInputInvalid,
  draftTitleKey,
  DraftNotFound,
  draftsAppend,
  draftsClaim,
  draftsCreate,
  draftsCursor,
  draftsGet,
  draftsKeep,
  draftsKept,
  draftsKeptWatch,
  draftsList,
  draftsOpen,
  draftsRemove,
  draftsSnapshot,
  DraftStorageFailure,
  type DraftSummary,
  draftsUpdate,
  draftsWatch,
  type KeptDraft,
  operations,
} from './contracts.ts'
import { type DraftCoauthor, draftCoauthorsKind } from './coauthors.ts'
import { defaultsOf, DraftsOptions, type DraftsOptions as DraftsOptionsType } from './settings.ts'
import { DraftDocuments } from './document.ts'
import { type KeptOwner, keptOwnerOf, type KeptStore, makeKeptStore } from './kept-store.ts'
import { type DraftBounds, type DraftStore, makeStore, migrations } from './store.ts'
import { composerBinder } from './ui-metadata.ts'

/**
 * The drafts plugin: shared drafts several people and agents co-edit, with Yjs as the CRDT (adopted, see the README and
 * plans/09-decisions.md). Every write is one CRDT update appended to a bounded log; the text itself is never merged by
 * this plugin, Yjs decides concurrent order from the update bytes.
 *
 * Setup needs the `SqlClient` the entry point provides and applies this plugin's migrations. The `EventBus`, when
 * the entry point provides one, carries the change notices between processes; without it each process keeps its own bus
 * and a watcher reconciles from the store on reconnect.
 */

/** Rows one watcher reads per round; the loop keeps reading until the log has nothing after its cursor. */
const readBatch = 256

const boundsOf = (options: DraftsOptionsType): DraftBounds => ({
  maxLogUpdates: options.maxLogUpdates ?? defaultsOf.maxLogUpdates,
  maxDrafts: options.maxDrafts ?? defaultsOf.maxDrafts,
  maxCachedDocuments: options.maxCachedDocuments ?? defaultsOf.maxCachedDocuments,
})

/**
 * The change feed. A notice carries an identity and a log position, never the bytes: a watcher reads the log it can
 * resume from, so a dropped notice costs a re-read, not a lost edit, and the bus table stays small.
 */
export const draftsTopicName = 'drafts.changes'

/** Who an edit credits: the caller as its invocation names it, never a name the update carries. */
const writerOf = (participant: Participant): DraftCoauthor =>
  participant.installation === undefined
    ? { id: participant.id, kind: participant.kind }
    : { id: participant.id, kind: participant.kind, installation: participant.installation }

/**
 * What the co-author hook reads of a `messages.send` input, without a dependency on the threads plugin that defines it
 * (threads depends on drafts). A part is read for its tag, its words and its extension kind only; the input is passed on
 * whole.
 */
const SendShape = Schema.Struct({
  thread: Schema.String,
  parts: Schema.Array(Schema.Struct({ _tag: Schema.String, text: Schema.optionalKey(Schema.String), kind: Schema.optionalKey(Schema.String) })),
})
const decodeSend = Schema.decodeUnknownOption(SendShape)

/** What the kept draft reads of an `agent.queue.add` input: the words wait in the queue now, not in the composer. */
const decodeQueued = Schema.decodeUnknownOption(Schema.Struct({ threadId: Schema.String, text: Schema.String }))

/** The words a person's message or queued message takes out of their composer, whichever operation carried them. */
// oxlint-disable-next-line antislop/no-unknown-parameters -- the decoder entry: an observed call's input is decoded here, by the operation that carried it
const wordsSent = (operationId: string, input: unknown): { readonly thread: string; readonly text: string } | undefined => {
  if (operationId === 'agent.queue.add') {
    const queued = Option.getOrUndefined(decodeQueued(input))
    return queued === undefined ? undefined : { thread: queued.threadId, text: queued.text }
  }
  const sent = Option.getOrUndefined(decodeSend(input))
  if (sent === undefined) return undefined
  return { thread: sent.thread, text: sent.parts.flatMap(part => (part._tag === 'Text' && part.text !== undefined ? [part.text] : [])).join('\n') }
}

/** What the kept draft reads of a `threads.adopt` output, whose contract lives above this plugin. */
const decodeAdopted = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String }))

/** Why an agent is not offered a person's unsent words; the operations refuse it as well (`personOnly`). */
const notForAgents = [
  { channel: 'mcp', reason: 'unsent words are for the person who typed them, not for an agent' },
  { channel: 'tools', reason: 'unsent words are for the person who typed them, not for an agent' },
] as const

/** A kept draft changed: whose, on which thread and at which count, never its words. */
const KeptNotice = Schema.Struct({ participant: Schema.String, installation: Schema.String, thread: Schema.String, seq: Schema.Number })
const draftsKeptTopic = EventTopic.make({ name: 'drafts.kept', schema: KeptNotice })

const DraftNotice = Schema.Struct({ draft: Schema.String, seq: Schema.Number, removed: Schema.Boolean })
const draftsTopic = EventTopic.make({ name: draftsTopicName, schema: DraftNotice })

/**
 * The live cursor feed. Nothing here is stored: a caret is an ephemeral bus message, so a viewer that missed one is
 * simply missing a caret, never an edit. The participant comes from the invocation, never from the caller's input.
 */
const CursorNotice = Schema.Struct({
  draft: Schema.String,
  participant: Schema.Struct({ id: Schema.String, kind: Schema.String }),
  session: Schema.String,
  anchor: Schema.NullOr(Schema.String),
  head: Schema.NullOr(Schema.String),
  at: Schema.Number,
})
const draftsCursorsTopic = EventTopic.make({ name: 'drafts.cursors', schema: CursorNotice })

/**
 * The shortest gap between two announcements for one draft and session: ten a second is faster than a caret moves. A
 * repeat inside the gap is not dropped but held, and the latest one held is published when the gap ends: the client paces
 * itself by its own clock, a loaded server can read two of its paced calls in one tick, and the one it would drop is the
 * caret's final place (after a blur, the only one), which no later call repeats while the caret stays still.
 */
const cursorIntervalMillis = 100

/** Live sessions one process tracks before it forgets the oldest, so the ephemeral maps stay bounded. */
const maxLiveCursors = 512

/** The bus for one database, kept across kernel reloads by the shared `SqlClient` (as the inbox does). */
const buses = processState({ key: '@notrecode/drafts/plugin#buses', make: () => new WeakMap<SqlClient.SqlClient, EventBusShape>() })

const busFor = Effect.fn('bus for')(function* (sql: SqlClient.SqlClient) {
  const existing = buses.get(sql)
  if (existing !== undefined) return existing
  const created = yield* EventBus

  const bus = buses.get(sql) ?? created
  buses.set(sql, bus)
  return bus
})

const corrupt = (what: string) =>
  new DraftStorageFailure({
    message: `the draft ${what} is not valid CRDT data`,
    hint: 'read the draft with drafts.get, then remove and recreate it; the log for it is unusable',
  })

const decodeJsonArray = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Json)))

const exposures = exposeTools({
  name: 'drafts',
  entries: [
    {
      _tag: 'Tool',
      operation: draftsList.id,
      title: 'List shared drafts',
      cli: { capabilities: [] },
      render: {
        _tag: 'Table',
        rows: 'drafts',
        // The three things a person scanning a shared draft needs: which one, whose it is, and how stale it is. The
        // editors still in it are live presence (`drafts.watch` carets), which a stored summary cannot answer.
        columns: [
          { label: 'DRAFT', value: '{title}' },
          { label: 'EDITORS', value: '{createdBy}' },
          { label: 'UPDATED', value: '{updatedAt|time}' },
        ],
        empty: 'no shared drafts; next: notre drafts create --text "…"',
      },
    },
    {
      _tag: 'Tool',
      operation: draftsGet.id,
      title: 'Show a shared draft',
      cli: { positional: ['draftId'], capabilities: [] },
      complete: { draftId: { list: draftsList.id, rows: 'drafts' } },
      render: {
        _tag: 'Text',
        lines: [
          '{draft.title}',
          { status: '{seq} · {draft.characters} characters[[ · thread {draft.thread}]][[ · from message {draft.message}]]' },
          '',
          '{text}',
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: draftsOpen.id,
      title: "Open the thread's shared composer draft",
      cli: { positional: ['thread'], capabilities: [] },
      render: {
        _tag: 'Text',
        lines: ['{draft.title}', { status: '{draft.characters} characters · thread {draft.thread} · seq {seq}' }, '', '{text}'],
      },
    },
    {
      _tag: 'Tool',
      operation: draftsCursor.id,
      title: 'Announce your caret in a shared draft',
      cli: { positional: ['draftId', 'session'], capabilities: [] },
      complete: { draftId: { list: draftsList.id, rows: 'drafts' } },
    },
    { _tag: 'Tool', operation: draftsCreate.id, title: 'Create a shared draft', cli: { capabilities: [] } },
    {
      _tag: 'Tool',
      operation: draftsUpdate.id,
      title: 'Apply a co-editing edit',
      cli: { positional: ['draftId'], capabilities: [] },
      complete: { draftId: { list: draftsList.id, rows: 'drafts' } },
    },
    {
      _tag: 'Tool',
      operation: draftsAppend.id,
      title: 'Append to a shared draft',
      cli: { positional: ['draftId'], capabilities: [] },
      complete: { draftId: { list: draftsList.id, rows: 'drafts' } },
      render: {
        _tag: 'Text',
        lines: ['{draft.title}', { status: '{draft.characters} characters · seq {seq}' }],
      },
    },
    {
      _tag: 'Tool',
      operation: draftsClaim.id,
      title: 'Claim a shared draft revision for one send',
      cli: { positional: ['draftId'], capabilities: [] },
      complete: { draftId: { list: draftsList.id, rows: 'drafts' } },
    },
    {
      _tag: 'Tool',
      operation: draftsSnapshot.id,
      title: 'Compact a shared draft',
      cli: { positional: ['draftId'], capabilities: [] },
      complete: { draftId: { list: draftsList.id, rows: 'drafts' } },
      render: { _tag: 'Text', lines: [{ status: 'seq {seq} · {removedUpdates} log rows folded into the snapshot' }] },
    },
    {
      _tag: 'Tool',
      operation: draftsRemove.id,
      title: 'Delete a shared draft',
      destructive: true,
      cli: { positional: ['draftId'], capabilities: [] },
      complete: { draftId: { list: draftsList.id, rows: 'drafts' } },
      render: { _tag: 'Text', lines: [{ status: 'removed {removed.id}' }] },
    },
    {
      _tag: 'Tool',
      operation: draftsKept.id,
      title: 'Show your unsent text in a thread',
      cli: { positional: ['thread'], capabilities: [] },
      omit: notForAgents,
      render: { _tag: 'Text', lines: [{ status: 'change {seq}[[ · empty: {emptied}]]' }, '{text}'] },
    },
    {
      _tag: 'Tool',
      operation: draftsKeep.id,
      title: 'Keep your unsent text in a thread',
      cli: { positional: ['thread'], capabilities: [] },
      omit: notForAgents,
      render: { _tag: 'Text', lines: [{ status: 'kept: {kept|yes:yes}{kept|no:no, it changed since} · change {draft.seq}' }, '{draft.text}'] },
    },
    {
      _tag: 'Internal',
      operation: draftsKeptWatch.id,
      reason: 'subscription: the thread composer follows it across a person’s devices; drafts.kept returns the same draft once',
    },
    {
      _tag: 'Internal',
      operation: draftsWatch.id,
      reason: 'subscription: the co-editing editors and `notre drafts watch` follow it; drafts.get returns the same state once',
    },
  ],
})

/**
 * One watcher's view: the document it mirrors, the log position it reached and the snapshot it opened on. Exported so a
 * test can drive a catch-up deterministically, without depending on when the bus delivers.
 */
export interface Follower {
  /** The first element of a watch: the whole state at the position it opened on. */
  readonly opened: DraftEvent
  /** Every log row after the position reached, as `Updated` events; a fresh `Snapshot` when those rows were folded. */
  readonly catchUp: () => Effect.Effect<ReadonlyArray<DraftEvent>, DraftNotFound | DraftStorageFailure>
}

/**
 * Opens a follower: reads the draft, mirrors it into a local document and remembers the log position to resume from.
 * That position is the snapshot's own `seq`: the stream always opens on the whole state at the head, so a caller's
 * `after` never moves where it resumes.
 */
export const makeFollower = Effect.fn('follower make')(function* (options: {
  readonly id: string
  readonly store: DraftStore
}): Effect.fn.Return<Follower, DraftNotFound | DraftStorageFailure> {
  const crdt = yield* DraftDocuments.load()
  const initial = yield* options.store.get(options.id)
  const state = crdt.state(initial.doc)
  const opened: DraftEvent = { _tag: 'Snapshot', draft: initial.summary, state, seq: initial.summary.seq }
  let cursor = initial.summary.seq
  let local = crdt.empty()
  const restored = crdt.apply(local, state)
  if (Result.isFailure(restored)) return yield* Effect.fail(corrupt('snapshot'))

  let title = initial.summary.title
  let ended = false
  const replace = (current: { readonly summary: DraftSummary; readonly doc: Doc }) => {
    local.destroy()
    local = crdt.empty()
    const currentState = crdt.state(current.doc)
    const applied = crdt.apply(local, currentState)
    if (Result.isFailure(applied)) return undefined
    title = current.summary.title
    cursor = Math.max(cursor, current.summary.seq)
    return {
      _tag: 'Snapshot',
      draft: current.summary,
      state: currentState,
      seq: current.summary.seq,
    } satisfies DraftEvent
  }
  const catchUp = (): Effect.Effect<ReadonlyArray<DraftEvent>, DraftNotFound | DraftStorageFailure> =>
    Effect.gen(function* () {
      if (ended) return []
      const head = yield* options.store.head(options.id)
      if (head === undefined) {
        ended = true
        return [{ _tag: 'Removed', draftId: options.id } satisfies DraftEvent]
      }
      // The rows this cursor needs are folded into the snapshot: a fresh snapshot replaces the client's view.
      if (cursor < head.compactedThrough) {
        const current = yield* options.store.get(options.id)
        const snapshot = replace(current)
        if (snapshot === undefined) return yield* Effect.fail(corrupt('snapshot'))
        return [snapshot]
      }
      const events: Array<DraftEvent> = []
      let rows = yield* options.store.updatesAfter({ id: options.id, cursor, limit: readBatch })
      while (rows.length > 0) {
        // The deltas only merge in log order, and one bad row fails the feed.
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- log order is the contract here
        for (const row of rows) {
          const applied = crdt.apply(local, row.update_base64)
          if (Result.isFailure(applied)) return yield* Effect.fail(corrupt('update'))
          title = crdt.title(local, title)
          events.push({ _tag: 'Updated', draftId: options.id, title, update: row.update_base64, characters: crdt.characters(local), seq: row.seq })
          cursor = row.seq
        }
        rows = yield* options.store.updatesAfter({ id: options.id, cursor, limit: readBatch })
      }

      return events
    })
  return { opened, catchUp }
})

/** Follows one draft: subscribe first, then snapshot, then every log row after the position reached, plus the live
 * carets of the other participants. */
const follow = (options: {
  readonly id: string
  readonly session: string | undefined
  readonly store: DraftStore
  readonly bus: EventBusShape
  /** Runs when the stream ends: a departed participant's caret is cleared for the others, never left on screen. */
  readonly leave: Effect.Effect<void>
}): Stream.Stream<DraftEvent, DraftNotFound | DraftStorageFailure> =>
  Stream.unwrap(
    Effect.gen(function* () {
      // Subscribe before the snapshot: a write committed in between is in the snapshot or has a later log position.
      const subscription = yield* options.bus.subscribe(draftsTopic)
      const cursorSubscription = yield* options.bus.subscribe(draftsCursorsTopic)
      const follower = yield* makeFollower({ id: options.id, store: options.store })

      const notices = subscription.pipe(
        Stream.filter(delivery => delivery._tag === 'Lagged' || delivery.value.draft === options.id),
        Stream.mapEffect(() => follower.catchUp()),
        Stream.flattenIterable,
      )
      // A caret is ephemeral: a lag drops one, never an edit, so there is nothing to re-read.
      const cursors = cursorSubscription.pipe(
        Stream.filterMap(delivery => {
          if (delivery._tag !== 'Event') return Result.fail(undefined)
          const notice = delivery.value
          if (notice.draft !== options.id || notice.session === options.session) return Result.fail(undefined)
          return Result.succeed({
            _tag: 'Cursor',
            participant: notice.participant,
            session: notice.session,
            anchor: notice.anchor,
            head: notice.head,
            at: notice.at,
          } satisfies DraftEvent)
        }),
      )
      return Stream.concat(Stream.succeed(follower.opened), Stream.merge(notices, cursors)).pipe(
        Stream.takeUntil(event => event._tag === 'Removed'),
        Stream.ensuring(options.leave),
      )
    }),
  )

/** Follows one person's kept draft: subscribe first, then the draft as it is, then each later state of it, never an older. */
const followKept = (options: {
  readonly owner: KeptOwner
  readonly thread: string
  readonly store: KeptStore
  readonly bus: EventBusShape
}): Stream.Stream<KeptDraft, DraftStorageFailure> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* options.bus.subscribe(draftsKeptTopic)
      const first = yield* options.store.read(options.owner, options.thread)
      let seq = first.seq
      const later = subscription.pipe(
        Stream.filter(
          delivery =>
            delivery._tag === 'Lagged' ||
            (delivery.value.thread === options.thread &&
              delivery.value.participant === options.owner.participant &&
              delivery.value.installation === options.owner.installation &&
              delivery.value.seq > seq),
        ),
        Stream.mapEffect(() => options.store.read(options.owner, options.thread)),
        Stream.filter(draft => {
          if (draft.seq <= seq) return false
          seq = draft.seq
          return true
        }),
      )

      return Stream.concat(Stream.succeed(first), later)
    }),
  )

/**
 * Shared drafts over SQLite and Yjs. Setup needs the `SqlClient` the entry point provides and applies this plugin's
 * migrations; a reload rebuilds the document cache from the store.
 */
export const makeDraftsPlugin = (options: DraftsOptions = {}) =>
  definePlugin({
    id: 'drafts',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const settings = yield* Schema.decodeUnknownEffect(DraftsOptions)(options)
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'drafts', migrations })
      const store = makeStore({ sql, bounds: boundsOf(settings) })
      const kept = makeKeptStore(sql)
      const bus = yield* busFor(sql)
      const pluginScope = yield* Effect.scope
      const purgeNotes = followThreadPurge({
        plugin: 'drafts',
        kept: 'unsent text',
        operations: { purge: 'threads.delete', read: 'threads.get' },
        notes: {
          purging: threads => kept.purging(threads),
          settled: threads => kept.settled(threads),
          remove: threads => Effect.flatMap(Clock.currentTimeMillis, at => kept.purge({ threads, at })),
          unsettled: kept.unsettled,
        },
      })
      yield* purgeNotes.resume
      const writes = yield* Semaphore.make(1)
      const serialized = <A, E, R>(effect: Effect.Effect<A, E, R>) => Semaphore.withPermit(writes)(effect)
      const announce = (notice: { readonly draft: string; readonly seq: number; readonly removed: boolean }) => bus.publish(draftsTopic, notice)
      const announceKept = (owner: KeptOwner, draft: KeptDraft) => bus.publish(draftsKeptTopic, { ...owner, thread: draft.thread, seq: draft.seq })

      const composer = settings.composer ?? defaultsOf.composer
      /** Live carets announced in this process, per draft and session: memory only, so a caret never reaches storage. */
      const liveCursors = new Map<string, { readonly id: string; readonly kind: string }>()
      /** When each draft and session last announced, for the rate limit. */
      const announcedAt = new Map<string, number>()
      /** The latest announcement a session sent inside its gap, published once the gap ends. */
      const held = new Map<string, typeof CursorNotice.Type>()
      const cursorKey = (draft: string, session: string) => `${draft}\u0000${session}`
      const rememberCursor = (key: string, participant: { readonly id: string; readonly kind: string }, at: number) => {
        liveCursors.delete(key)
        liveCursors.set(key, participant)
        announcedAt.delete(key)
        announcedAt.set(key, at)
        while (liveCursors.size > maxLiveCursors) {
          const oldest = liveCursors.keys().next()
          if (oldest.done === true) break
          liveCursors.delete(oldest.value)
          announcedAt.delete(oldest.value)
        }
      }
      const publishCursor = (notice: typeof CursorNotice.Type) => bus.publish(draftsCursorsTopic, notice)
      /** Clears one session's caret for the others once its watcher ends, so nobody keeps rendering a departed editor. */
      const leaveCursor = (input: { readonly draft: string; readonly session: string | undefined }): Effect.Effect<void> =>
        Effect.gen(function* () {
          if (input.session === undefined) return
          const key = cursorKey(input.draft, input.session)
          const previous = liveCursors.get(key)
          if (previous === undefined) return
          held.delete(key)
          liveCursors.delete(key)
          announcedAt.delete(key)
          const at = yield* Clock.currentTimeMillis
          yield* publishCursor({ draft: input.draft, participant: previous, session: input.session, anchor: null, head: null, at })
        })

      return [
        contribute(draftsList).impl({
          name: 'sqlite',
          strength: 'default',
          run: input => Effect.map(store.list({ search: input.search, thread: input.thread, limit: input.limit ?? 50 }), drafts => ({ drafts })),
        }),
        contribute(draftsGet).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const crdt = yield* DraftDocuments.load()
              const { summary, doc } = yield* store.get(input.draftId)

              return { draft: summary, text: crdt.text(doc), state: crdt.state(doc), seq: summary.seq }
            }),
        }),
        contribute(draftsOpen).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            composer === 'off'
              ? Effect.fail(
                  new DraftComposerOff({
                    reason: 'composer-off',
                    hint: 'set plugins.builtin.drafts.config.composer to auto to share the thread composer, or open a named draft with drafts.create',
                  }),
                )
              : serialized(
                  Effect.gen(function* () {
                    const invocation = yield* CurrentInvocation
                    const at = yield* Clock.currentTimeMillis
                    const opened = yield* store.openForThread({
                      thread: input.thread,
                      purpose: input.purpose,
                      createdBy: invocation.participant.id,
                      at,
                    })
                    // Announcing only a creation keeps an open of an existing composer draft off the feed.
                    if (opened.created) yield* announce({ draft: opened.summary.id, seq: opened.summary.seq, removed: false })

                    return { draft: opened.summary, text: opened.text, state: opened.state, seq: opened.summary.seq }
                  }),
                ),
        }),
        contribute(draftsCursor).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const at = yield* Clock.currentTimeMillis
              // A caret names a draft that must still exist, so a removed draft never keeps a live session alive.
              if ((yield* store.head(input.draftId)) === undefined)
                return yield* Effect.fail(
                  new DraftNotFound({ draftId: input.draftId, hint: 'open the draft with drafts.list or drafts.open; a caret names a draft that exists' }),
                )
              const key = cursorKey(input.draftId, input.session)
              const participant = { id: invocation.participant.id, kind: invocation.participant.kind }
              const notice = { draft: input.draftId, participant, session: input.session, anchor: input.anchor, head: input.head, at }
              const last = announcedAt.get(key)
              if (last !== undefined && at - last < cursorIntervalMillis) {
                const pending = held.has(key)
                held.set(key, notice)
                if (pending) return
                // The held caret leaves at the end of the gap, stamped then, so it is never older than the one before it.
                yield* Effect.sleep(last + cursorIntervalMillis - at).pipe(
                  Effect.andThen(
                    Effect.gen(function* () {
                      const latest = held.get(key)
                      if (latest === undefined) return
                      held.delete(key)
                      const sentAt = yield* Clock.currentTimeMillis
                      rememberCursor(key, latest.participant, sentAt)
                      yield* publishCursor({
                        draft: latest.draft,
                        participant: latest.participant,
                        session: latest.session,
                        anchor: latest.anchor,
                        head: latest.head,
                        at: sentAt,
                      })
                    }),
                  ),
                  Effect.forkIn(pluginScope),
                )
                return
              }
              held.delete(key)
              rememberCursor(key, participant, at)
              yield* publishCursor(notice)
            }),
        }),
        contribute(draftsCreate).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            serialized(
              Effect.gen(function* () {
                const invocation = yield* CurrentInvocation
                const at = yield* Clock.currentTimeMillis
                const created = yield* store.create({
                  title: input.title,
                  text: input.text,
                  thread: input.thread,
                  message: input.message,
                  owner: input.owner,
                  project: input.project,
                  createdBy: invocation.participant.id,
                  at,
                })
                yield* announce({ draft: created.summary.id, seq: created.summary.seq, removed: false })

                return {
                  draft: created.summary,
                  text: input.text ?? '',
                  state: created.state,
                  seq: created.summary.seq,
                }
              }),
            ),
        }),
        contribute(draftsUpdate).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            serialized(
              Effect.gen(function* () {
                const at = yield* Clock.currentTimeMillis
                const writer = writerOf((yield* CurrentInvocation).participant)
                const applied = yield* store.applyUpdate({ id: input.draftId, update: input.update, at, writer })
                yield* announce({ draft: input.draftId, seq: applied.seq, removed: false })

                return { draft: applied.summary, seq: applied.seq, compacted: applied.compacted }
              }),
            ),
        }),
        contribute(draftsAppend).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            serialized(
              Effect.gen(function* () {
                if (input.metaKey === draftTitleKey)
                  return yield* new DraftInputInvalid({
                    message: 'the title is not a list to add to',
                    hint: 'rename a draft with drafts.update, and pick another meta key here',
                  })
                const crdt = yield* DraftDocuments.load()
                const at = yield* Clock.currentTimeMillis
                const writer = writerOf((yield* CurrentInvocation).participant)
                const { summary, doc } = yield* store.get(input.draftId)
                const state = crdt.state(doc)
                let head = { draft: summary, seq: summary.seq }
                const apply = Effect.fn('drafts append apply')(function* (update: string) {
                  const applied = yield* store.applyUpdate({ id: input.draftId, update, at, writer })
                  yield* announce({ draft: input.draftId, seq: applied.seq, removed: false })
                  head = { draft: applied.summary, seq: applied.seq }
                })
                const current = crdt.text(doc)
                if (input.text !== undefined && input.text !== '') {
                  const after = current.trim() === '' ? input.text : `${current}\n\n${input.text}`
                  const delta = crdt.textDelta({ state, current, after })
                  if (Result.isFailure(delta)) return yield* Effect.fail(corrupt('body'))
                  if (delta.success._tag === 'Some') yield* apply(delta.success.value)
                }
                if (input.metaKey !== undefined && input.items !== undefined && input.items.length > 0) {
                  // The meta write reads the state the text edit left behind, so both land on one history.
                  const settled = crdt.state((yield* store.get(input.draftId)).doc)
                  const prior = crdt.meta(settled, input.metaKey)
                  if (Result.isFailure(prior)) return yield* Effect.fail(corrupt('meta'))
                  const kept = typeof prior.success === 'string' ? Option.getOrElse(decodeJsonArray(prior.success), () => []) : []
                  const delta = crdt.metaDelta({ state: settled, key: input.metaKey, value: JSON.stringify([...kept, ...input.items]) })
                  if (Result.isFailure(delta)) return yield* Effect.fail(corrupt('meta'))
                  if (delta.success._tag === 'Some') yield* apply(delta.success.value)
                }

                return head
              }),
            ),
        }),
        contribute(draftsClaim).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const at = yield* Clock.currentTimeMillis
              return yield* store.claim({ id: input.draftId, seq: input.seq, text: input.text, by: invocation.participant.id, at })
            }),
        }),
        // A message sent from the thread's composer names the others whose words it holds (multiplayer M41, D109): the
        // claim of the revision sent recorded them, this send by the claimer takes them. A part the caller wrote is
        // dropped, so a co-author is always derived. Best effort: a send never fails for it.
        contributeEach({
          select: operation => operation.id === 'messages.send',
          build: () => ({
            phase: 'prepare',
            name: 'drafts-coauthors',
            map: (send: { readonly parts: ReadonlyArray<unknown> }) =>
              Effect.gen(function* () {
                const message = Option.getOrUndefined(decodeSend(send))
                if (message === undefined) return send
                const invocation = yield* CurrentInvocation
                const at = yield* Clock.currentTimeMillis
                const texts = message.parts.flatMap(part => (part._tag === 'Text' && part.text !== undefined ? [part.text] : []))
                const people = yield* store
                  .takeCoauthors({ thread: message.thread, by: invocation.participant.id, texts, at })
                  .pipe(Effect.orElseSucceed((): ReadonlyArray<DraftCoauthor> => []))
                const forged = message.parts.some(part => part._tag === 'Extension' && part.kind === draftCoauthorsKind)
                if (people.length === 0 && !forged) return send
                const kept = send.parts.filter((_, index) => {
                  const part = message.parts[index]
                  return !(part?._tag === 'Extension' && part.kind === draftCoauthorsKind)
                })
                const recorded = people.length === 0 ? [] : [{ _tag: 'Extension', kind: draftCoauthorsKind, data: { people } }]

                return { ...send, parts: [...kept, ...recorded] }
              }),
          }),
        }),
        contribute(draftsSnapshot).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            serialized(
              Effect.gen(function* () {
                const compacted = yield* store.snapshot({ id: input.draftId })
                // A lagging watcher has to learn that its cursor fell into the folded range, or it would stay stale.
                yield* announce({ draft: input.draftId, seq: compacted.summary.seq, removed: false })

                return {
                  draft: compacted.summary,
                  text: compacted.text,
                  state: compacted.state,
                  seq: compacted.summary.seq,
                  compactedThrough: compacted.summary.compactedThrough,
                  removedUpdates: compacted.removedUpdates,
                }
              }),
            ),
        }),
        contribute(draftsRemove).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            serialized(
              Effect.gen(function* () {
                const removed = yield* store.remove({ id: input.draftId })
                yield* announce({ draft: removed.id, seq: removed.seq, removed: true })

                return { removed }
              }),
            ),
        }),
        contribute(draftsWatch).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            follow({
              id: input.draftId,
              session: input.session,
              store,
              bus,
              leave: leaveCursor({ draft: input.draftId, session: input.session }),
            }),
        }),
        contribute(draftsKept).impl({
          name: 'sqlite',
          strength: 'default',
          run: input => Effect.flatMap(CurrentInvocation, invocation => kept.read(keptOwnerOf(invocation.participant), input.thread)),
        }),
        contribute(draftsKeep).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const owner = keptOwnerOf((yield* CurrentInvocation).participant)
              const at = yield* Clock.currentTimeMillis
              const answer = yield* kept.keep({ ...input, owner, emptied: input.emptied ?? 'deleted', at })
              if (answer.changed) yield* announceKept(owner, answer.draft)

              return { kept: answer.kept, draft: answer.draft }
            }),
        }),
        contribute(draftsKeptWatch).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Stream.unwrap(
              Effect.map(CurrentInvocation, invocation => followKept({ owner: keptOwnerOf(invocation.participant), thread: input.thread, store: kept, bus })),
            ),
        }),
        // The words left the composer once the message is stored (or waits in the queue), never before: a send that fails
        // keeps them. The server empties the draft, so every device of the person learns it was sent. Best effort: a
        // failure leaves the draft, and the page that sent it empties it a moment later.
        contributeEach({
          select: operation => operation.id === 'messages.send' || operation.id === 'agent.queue.add',
          build: operation => ({
            phase: 'observe',
            name: 'drafts-kept-sent',
            tap: event =>
              event._tag === 'Succeeded'
                ? Effect.gen(function* () {
                    const words = wordsSent(operation.id, event.input)
                    if (words === undefined || words.text.trim() === '') return
                    const owner = keptOwnerOf((yield* CurrentInvocation).participant)
                    const at = yield* Clock.currentTimeMillis
                    const cleared = yield* kept.sent({ owner, ...words, at })
                    if (cleared !== undefined) yield* announceKept(owner, cleared)
                  }).pipe(Effect.ignore)
                : Effect.void,
          }),
        }),
        // A thread deleted for good takes everyone's kept draft with it, before the purge answers.
        purgeNotes.contribution,
        contributeEach({
          select: operation => operation.id === 'threads.adopt',
          build: () => ({
            phase: 'finalize',
            name: 'drafts-kept-revive',
            map: output =>
              Effect.gen(function* () {
                const adopted = decodeAdopted(output)
                if (Option.isSome(adopted)) yield* kept.revive(adopted.value.id)
              }).pipe(
                Effect.catch(error => Effect.logWarning(`drafts: unsent text is not kept on a thread moved back here (${error.message})`)),
                Effect.as(output),
              ),
          }),
        }),
        whenLoaded(exposures),
        // With `off` the composer draws no binder: the page follows no presence and keeps its draft in the browser alone.
        contributeUi({ plugin: 'drafts', entries: composer === 'off' ? [] : [composerBinder] }),
      ]
    }),
  })

/** The drafts plugin with every bound at its default. */
export const draftsPlugin = makeDraftsPlugin()
