import { contributeUi } from '@maocode/runtime-contracts/ui'
import { messagesPaletteScope, phoneLandingThreads, threadListPanel, threadRowKind, threadsPaletteScope } from './ui-metadata.ts'
import {
  contribute,
  contributeEach,
  CurrentInvocation,
  delegationChain,
  definePlugin,
  InvalidInput,
  Kernel,
  KernelHandle,
  localParticipant,
  type Participant,
  Verdict,
  whenLoaded,
} from '@maocode/kernel'
import { leftoverFailure, leftoversOwnerGone } from '@maocode/leftovers'
import { EventBus, type EventBusShape, EventTopic } from '@maocode/events-bus'
import { migrate } from '@maocode/storage'
import { Clock, Context, Effect, Option, Semaphore, Stream, type Types } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  Message,
  MessageAttachmentFailed,
  type MessagesEvent,
  messagesList,
  messagesSend,
  messagesWatch,
  operations,
  type ParticipantRef,
  presenceGet,
  Thread,
  threadExportFormat,
  type ThreadProjectUnavailable,
  threadsArchive,
  threadsArchiveHolds,
  threadsCreate,
  threadsDiff,
  threadsLink,
  threadsTree,
  threadsModel,
  threadsReplay,
  type ThreadsEvent,
  threadsExport,
  threadsFork,
  threadsGet,
  threadsImport,
  threadsList,
  threadsPurge,
  threadsPurgeable,
  threadsHousekeeping,
  threadsRename,
  threadsSetProject,
  threadsSearch,
  type ThreadSearchHit,
  threadsUnarchive,
  threadsWatch,
  ThreadsStorageFailure,
} from './contracts.ts'
import { seenOperations, threadsSee, threadsSeen } from './seen-contracts.ts'
import { emptyFacts, threadsCounts, threadsFacts, threadsMark } from './facts-contracts.ts'
import { ThreadLineage } from './lineage.ts'
import { ThreadModels } from './thread-model.ts'
import { ReplayIndex } from './replay-index.ts'
import { Housekeeping, type ThreadsHousekeepingOptions } from './housekeeping.ts'
import { makePresence } from './presence.ts'
import { ThreadSearch, ThreadSearchIndex } from './search.ts'
import { makeStore, migrations } from './store.ts'
import { checkRemoteProject, projectContributions, projectsMigrations } from './projects.ts'
import { projectOperations } from './projects-contracts.ts'

const defaultPageSize = 50
const defaultSearchLimit = 20
const defaultPurgeDays = 30
const defaultPurgeLimit = 200
const dayMillis = 24 * 60 * 60 * 1000

/**
 * What reads or changes the thread's folder: its file and shell tools, and `workspace.root` itself, which the prompt's
 * instruction files, the turn checkpoint and a CLI runtime's working directory resolve through. A plain chat asks for a
 * folder before any of them runs, so none of them falls back to the server's own folder.
 */
const folderOperations = new Set([
  'workspace.root',
  'fs.read',
  'fs.readImage',
  'fs.readText',
  'fs.list',
  'fs.watch',
  'fs.write',
  'fs.edit',
  'fs.applyPatch',
  'fs.glob',
  'fs.grep',
  'shell.run',
])

export interface ThreadsOptions {
  /**
   * The installation's own participant (`participant` in config): its calls are local for `projects.*` whatever door
   * they came through, like artifacts' `path` sources. Absent, the kernel's `local` participant.
   */
  readonly installation?: Participant
  /** The server's own project (the runtime's): a remote caller may always start a thread there. */
  readonly serverProject?: string | undefined
  /**
   * `auto` (default) indexes threads and messages with SQLite FTS5 when the build has it and falls back to LIKE
   * otherwise; `like` always takes the fallback, which tests use to prove both paths return the same result.
   */
  readonly search?: 'auto' | 'like'
  /** Auto-archive settled threads; absent, no fiber runs and `threads.housekeeping` reports `enabled: false`. */
  readonly housekeeping?: ThreadsHousekeepingOptions
}

const toRef = (participant: Participant): ParticipantRef => ({
  id: participant.id,
  kind: participant.kind,
  installation: participant.installation ?? null,
})

/** A fork keeps the source title but must stay inside the 200-character contract. */
const forkTitle = (title: string): string => `${title.slice(0, 190)} (fork)`

/** The child a fork must land on, and the request it answers: supplied in process, never read from an operation input. */
export interface ForkIdentityShape {
  readonly requestId: string
  readonly threadId: string
}

/**
 * The mark a checked host route installs around `threads.fork` so the child gets the stable id that route computed
 * from the request it authorized. Absent for a local caller, where the fork names its own child; a remote caller cannot
 * pass an id as JSON, so it can never choose where the row lands.
 */
export const ForkIdentity = Context.Reference<ForkIdentityShape | undefined>('maocode/threads/ForkIdentity', {
  defaultValue: () => undefined,
})

/** The change feeds on the event bus: every process sharing the bus backend sees them. */
const threadsTopic = EventTopic.make({ name: 'threads.threads', schema: Thread })
const messagesTopic = EventTopic.make({ name: 'threads.messages', schema: Message })

/** Live state of one database in this process: the bus, the write order and presence. */
interface Live {
  readonly bus: EventBusShape
  /** Insert and publish happen under one permit, so the feed carries each thread's messages in seq order. */
  readonly writes: Semaphore.Semaphore
  readonly presence: ReturnType<typeof makePresence>
}

/**
 * Keyed by the `SqlClient` the entry point provides once for every generation, so a reload of any plugin keeps the
 * feeds: subscriptions opened before it still receive what mutations publish after it.
 */
const lives = new WeakMap<SqlClient.SqlClient, Live>()

const liveFor = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const existing = lives.get(sql)
    if (existing) return existing
    const created: Live = { bus: yield* EventBus, writes: yield* Semaphore.make(1), presence: makePresence() }
    const live = lives.get(sql) ?? created
    lives.set(sql, live)
    return live
  })

/**
 * Threads, messages, search, fork and export/import over SQLite. Setup needs the `SqlClient` the entry point provides
 * and applies this plugin's migrations. Live updates go through the `EventBus` the entry point provides (in process
 * by default; the `sqlite` backend reaches every process on the same database).
 */
export const makePortableThreadsPlugin = (
  options: ThreadsOptions & {
    /** Local runtimes may validate a project label as a checkout path. */
    readonly checkProject?: (project: string | undefined) => Effect.Effect<string | undefined, ThreadProjectUnavailable>
    /** Local runtimes browse and check the server's folders for `projects.*`; elsewhere a project path is a label. */
    readonly localFolders?: boolean
  } = {},
) =>
  definePlugin({
    id: 'threads',
    version: '0.3.0',
    operations: [...operations, ...seenOperations, threadsFacts, threadsMark, threadsCounts, ...projectOperations],
    setup: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'threads', migrations: [...migrations, ...projectsMigrations] })
      yield* ThreadSearchIndex.backfill(sql)
      const fullTextSearch = options.search === 'like' ? false : yield* ThreadSearchIndex.prepare(sql)
      const store = makeStore({ sql, fullTextSearch })
      const live = yield* liveFor(sql)
      // The sweeper reaches the kernel once it is live; `KernelHandle.ready` never resumes during generation 1.
      const housekeeping = options.housekeeping
      if (housekeeping !== undefined) {
        const handle = yield* KernelHandle
        yield* Effect.forkScoped(
          Effect.flatMap(handle.ready, kernel => Effect.provideService(Housekeeping.loop({ ...housekeeping, store }), Kernel, kernel)).pipe(
            Effect.catchCause(cause => Effect.logWarning('threads: the auto-archive fiber stopped; it sweeps again after a restart', cause)),
          ),
        )
      }
      const publishThread = (thread: Thread) => Effect.as(live.bus.publish(threadsTopic, thread), thread)
      /** Every message of a thread as the caller reads it, oldest first: `messages.list` with its guards and views. */
      const readableMessages = (thread: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const all: Array<Message> = []
          let cursor: number | undefined
          while (true) {
            const page = yield* kernel.invoke(messagesList, cursor === undefined ? { thread, limit: 500 } : { thread, limit: 500, cursor })
            all.push(...page.messages)
            if (page.next === null) return all
            cursor = page.next
          }
        })
      const changeThread = <E>(change: (at: number) => Effect.Effect<Thread, E>) =>
        Clock.currentTimeMillis.pipe(Effect.flatMap(change), Effect.flatMap(publishThread), Semaphore.withPermit(live.writes))

      const projects = {
        sql,
        localFolders: options.localFolders === true,
        installation: options.installation ?? localParticipant,
        serverProject: options.serverProject,
      }
      return [
        ...projectContributions(projects),
        // The thread list and its phone landing, `@t:` mentions and DSH's `/archive` in the composer's menus.
        contributeUi({
          plugin: 'threads',
          entries: [
            threadListPanel,
            threadRowKind,
            phoneLandingThreads,
            threadsPaletteScope,
            messagesPaletteScope,
            // The composer's `@t:` lists the other threads by title, with their project and age.
            {
              _tag: 'MentionSource',
              plugin: 'threads',
              id: 'threads.threads',
              kind: 'thread',
              alias: 't',
              title: 'Threads and files',
              icon: 'chat',
              rank: 20,
              operation: 'threads.list',
              input: { limit: 100 },
              list: 'threads',
              target: 'id',
              label: ['{title}'],
              detail: ['{project|tail}', '{updatedAt|ago}'],
              needsThread: true,
              chip: {
                read: { operation: 'threads.get', input: { thread: '{target}' } },
                label: ['{title}'],
                card: ['{project|tail}', 'Updated {updatedAt|ago}'],
                open: { command: 'page.thread.open', input: { threadId: '{target}', newTab: true } },
              },
            },
            {
              _tag: 'ComposerCommand',
              plugin: 'threads',
              id: 'threads.archive',
              slash: 'archive',
              title: 'Archive',
              description: 'Archive this thread without stopping any running work.',
              icon: 'archive',
              section: 'commands',
              run: { _tag: 'Operation', operation: 'threads.archive', input: { thread: '{threadId}' } },
              needsThread: true,
            },
            {
              // The page opens the fork form (which message to branch at); a terminal forks the whole thread, or at
              // `--at-seq <n>`, and moves to the branch.
              _tag: 'ComposerCommand',
              plugin: 'threads',
              id: 'threads.fork',
              slash: 'fork',
              title: 'Fork',
              description: 'Branch this thread and continue in the branch; the source keeps its history.',
              icon: 'branch',
              section: 'thread',
              run: { _tag: 'Page', command: 'page.palette.tool', input: { operation: 'threads.fork' } },
              terminal: { _tag: 'Operation', operation: 'threads.fork', input: { threadId: '{threadId}' } },
              opens: 'id',
              needsThread: true,
            },
          ],
        }),
        contribute(threadsCreate).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const project = options.checkProject === undefined ? input.project : yield* options.checkProject(input.project)
              yield* checkRemoteProject(projects, project)
              return yield* changeThread(at => {
                const thread: Types.Mutable<Thread> = {
                  id: crypto.randomUUID(),
                  title: input.title,
                  project: project ?? null,
                  archivedAt: null,
                  forkedFrom: null,
                  importedFrom: null,
                  createdBy: toRef(invocation.participant),
                  createdAt: at,
                  updatedAt: at,
                }
                if (project === undefined && input.folder === 'none') thread.folder = 'none'
                return store.createThread(thread)
              })
            }),
        }),
        contribute(threadsGet).impl({ name: 'sqlite', strength: 'default', run: input => store.resolveThread(input.thread) }),
        // A reader's place in a thread: the participant is the caller, never an input, so no one moves another's place.
        contribute(threadsSeen).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const thread = yield* store.resolveThread(input.thread)
              const invocation = yield* CurrentInvocation
              const seen = yield* store.seenOf({ thread: thread.id, participant: invocation.participant.id })
              return { thread: thread.id, ...seen }
            }),
        }),
        // A row's facts: unread is this plugin's own (the caller's place against the newest message someone else posted);
        // the other plugins fill theirs in a finalize. A thread that is gone answers nothing rather than failing the page.
        contribute(threadsFacts).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const me = invocation.participant.id
              const now = yield* Clock.currentTimeMillis
              const facts = yield* Effect.forEach(input.threads, thread =>
                Effect.gen(function* () {
                  const seen = yield* store.seenOf({ thread, participant: me })
                  const marks = yield* store.marksOf({ thread, participant: me })
                  const unseen = yield* store.latestMessages({ thread, after: seen.seq, limit: 20 })
                  // Done holds until someone else posts after it was marked.
                  const sinceDone = marks.doneSeq === null ? [] : yield* store.latestMessages({ thread, after: marks.doneSeq, limit: 20 })
                  const [newest] = yield* store.latestMessages({ thread, after: 0, limit: 1 })
                  return {
                    ...emptyFacts(thread),
                    parent: yield* store.parentOf(thread),
                    empty: newest === undefined,
                    unread: seen.seq > 0 && unseen.some(message => message.author.id !== me),
                    pinned: marks.pinned,
                    done: marks.doneSeq !== null && !sinceDone.some(message => message.author.id !== me),
                    snoozedUntil: marks.snoozedUntil !== null && marks.snoozedUntil > now ? marks.snoozedUntil : null,
                  }
                }).pipe(Effect.orElseSucceed(() => emptyFacts(thread))),
              )
              return { facts }
            }),
        }),
        contribute(threadsCounts).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const counts = yield* store.counts({ participant: invocation.participant.id, project: input.project ?? null })
              return { ...counts, working: 0, attention: 0 }
            }),
        }),
        contribute(threadsMark).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const thread = yield* store.resolveThread(input.thread)
              const invocation = yield* CurrentInvocation
              const participant = invocation.participant.id
              const marks = yield* store.marksOf({ thread: thread.id, participant })
              const [newest] = yield* store.latestMessages({ thread: thread.id, after: 0, limit: 1 })
              const doneSeq = input.done === undefined ? marks.doneSeq : input.done ? (newest?.seq ?? 0) : null
              const next = {
                pinned: input.pinned ?? marks.pinned,
                doneSeq,
                snoozedUntil: input.snoozedUntil === undefined ? marks.snoozedUntil : input.snoozedUntil,
              }
              yield* store.mark({ thread: thread.id, participant, ...next })
              if (input.unread === true) {
                // Back to just before the newest message someone else posted, so the facts read it unread again.
                const recent = yield* store.latestMessages({ thread: thread.id, after: 0, limit: 50 })
                const theirs = recent.find(message => message.author.id !== participant)
                if (theirs !== undefined)
                  yield* store.placeAt({ thread: thread.id, participant, seq: Math.max(1, theirs.seq - 1), at: yield* Clock.currentTimeMillis })
              }
              return { thread: thread.id, pinned: next.pinned, done: next.doneSeq !== null, snoozedUntil: next.snoozedUntil }
            }),
        }),
        contribute(threadsSee).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const thread = yield* store.resolveThread(input.thread)
              const invocation = yield* CurrentInvocation
              const at = yield* Clock.currentTimeMillis
              yield* store.see({ thread: thread.id, participant: invocation.participant.id, seq: input.seq, at })
              return { thread: thread.id, ...(yield* store.seenOf({ thread: thread.id, participant: invocation.participant.id })) }
            }),
        }),
        /**
         * Whether the thread that owns a leftover still exists: `leftovers.list` asks this once per item, so a process or
         * workspace whose thread was archived or purged reads as an orphan instead of a record nobody explains.
         */
        whenLoaded(
          contribute(leftoversOwnerGone).impl({
            name: 'threads',
            match: { keys: ['thread'] },
            run: owner =>
              Effect.gen(function* () {
                if (owner.thread === null) return { state: 'unknown' as const, reason: 'this owner names no thread' }
                const thread = yield* store.resolveThread(owner.thread).pipe(
                  Effect.map(Option.some),
                  Effect.catchTag('ThreadNotFound', () => Effect.succeed(Option.none())),
                )
                if (Option.isNone(thread)) return { state: 'gone' as const, reason: `thread ${owner.thread} no longer exists` }
                const archivedAt = thread.value.archivedAt
                return archivedAt === null
                  ? { state: 'live' as const, reason: `thread ${owner.thread} is open` }
                  : { state: 'gone' as const, reason: `thread ${owner.thread} was archived on ${new Date(archivedAt).toISOString()}` }
              }).pipe(
                // A read that fails answers "unknown", never "gone": the preview keeps what it cannot judge.
                Effect.catch(error =>
                  Effect.succeed({ state: 'unknown' as const, reason: `thread ${owner.thread} could not be read: ${leftoverFailure(error).message}` }),
                ),
              ),
          }),
        ),
        contribute(threadsList).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const page = yield* store.listThreadsPage({
                project: input.project,
                includeArchived: input.includeArchived,
                limit: input.limit ?? defaultPageSize,
                cursor: input.cursor,
              })
              // The drafts on this page, read with it: a thread missing from the count has no message, so the list can
              // group it apart on the first draw instead of moving the row once its facts arrive.
              const counts = yield* store.messageCounts(page.threads.map(thread => thread.id))
              return { ...page, empty: page.threads.flatMap(thread => (counts.has(thread.id) ? [] : [thread.id])) }
            }),
        }),
        contribute(threadsSearch).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const limit = input.limit ?? defaultSearchLimit
              // A pasted id or link names one thread, archived or not: it leads, ahead of the text matches.
              const candidate = ThreadSearch.namedThread(input.query)
              const named =
                candidate === undefined ? null : yield* store.resolveThread(candidate).pipe(Effect.catchTag('ThreadNotFound', () => Effect.succeed(null)))
              const idHits =
                named === null || (input.project !== undefined && (named.project ?? '') !== input.project)
                  ? []
                  : [{ thread: named, snippet: named.title, matches: 1 }]
              const withNamed = (hits: ReadonlyArray<ThreadSearchHit>) => ({
                hits: [...idHits, ...hits.filter(hit => hit.thread.id !== named?.id)].slice(0, limit),
              })
              const terms = ThreadSearch.queryTerms(input.query)
              if (terms.length === 0) return withNamed([])
              const scope = { project: input.project, includeArchived: input.includeArchived }
              if (!store.fullTextSearch) {
                const rows = yield* store.searchLike({ terms, ...scope })
                return withNamed(ThreadSearch.rankHits({ rows, terms, limit }))
              }
              const match = ThreadSearch.ftsMatchExpression(terms)
              if (match === undefined) return withNamed([])
              const rows = yield* store.searchFullText({ match, ...scope })
              return withNamed(ThreadSearch.rankHits({ rows, terms, limit }))
            }),
        }),
        contribute(threadsWatch).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Stream.unwrap(
              Effect.gen(function* () {
                // Subscribe before reading the snapshot so no change falls between the two; upserts are idempotent.
                const changes = yield* live.bus.subscribe(threadsTopic)
                const snapshot = yield* store.listThreads(input)
                // A lagged watcher missed changes: a fresh snapshot replaces its list, as after a restart.
                const deltas = changes.pipe(
                  Stream.filter(delivery => delivery._tag === 'Lagged' || input.project === undefined || delivery.value.project === input.project),
                  Stream.mapEffect((delivery): Effect.Effect<ThreadsEvent, ThreadsStorageFailure> => {
                    if (delivery._tag === 'Lagged') return Effect.map(store.listThreads(input), threads => ({ _tag: 'Snapshot', threads }))
                    const thread = delivery.value
                    return Effect.succeed(
                      thread.archivedAt !== null && input.includeArchived !== true ? { _tag: 'Removed', thread: thread.id } : { _tag: 'Upserted', thread },
                    )
                  }),
                )
                return Stream.concat(Stream.succeed<ThreadsEvent>({ _tag: 'Snapshot', threads: snapshot }), deltas)
              }),
            ),
        }),
        contribute(threadsExport).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const thread = yield* store.getThread(input.threadId)
              const messages = yield* store.listMessages({ thread: thread.id, cursor: undefined, order: 'asc', limit: -1 })
              return { format: threadExportFormat, version: 1, exportedAt: yield* Clock.currentTimeMillis, thread, messages }
            }),
        }),
        contribute(threadsImport).impl({
          name: 'sqlite',
          strength: 'default',
          // `asNew: true` in the input is the explicit opt-in: nothing is imported without it.
          run: input =>
            Effect.gen(function* () {
              const document = input.document
              const thread: Thread = {
                id: crypto.randomUUID(),
                title: document.thread.title,
                project: document.thread.project,
                createdBy: document.thread.createdBy,
                createdAt: document.thread.createdAt,
                updatedAt: document.thread.updatedAt,
                archivedAt: document.thread.archivedAt,
                // Lineage travels with the document; the source ids stay visible as provenance.
                forkedFrom: document.thread.forkedFrom,
                importedFrom: { threadId: document.thread.id, exportedAt: document.exportedAt, messageIds: document.messages.map(message => message.id) },
              }
              const created = yield* store.createThreadWithMessages({
                thread,
                messages: document.messages.map(message => ({
                  id: crypto.randomUUID(),
                  thread: thread.id,
                  seq: message.seq,
                  parts: message.parts,
                  author: message.author,
                  onBehalfOf: message.onBehalfOf,
                  chain: message.chain ?? null,
                  correlationId: message.correlationId,
                  at: message.at,
                })),
              })
              return yield* publishThread(created)
            }).pipe(Semaphore.withPermit(live.writes)),
        }),
        /**
         * A fork copies what its caller reads (`messages.list` as that caller), not the store: a reader whose view of the
         * thread is redacted (a tool call's arguments for someone who cannot approve it, multiplayer D24) forks that view.
         */
        contribute(threadsFork).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const identity = yield* ForkIdentity
              const source = yield* store.getThread(input.threadId)
              const all = yield* readableMessages(source.id)
              const atSeq = input.atSeq
              const kept = atSeq === undefined ? all : all.filter(message => message.seq <= atSeq)
              const forkedAt = kept.at(-1)?.seq ?? 0
              const id = identity?.threadId ?? crypto.randomUUID()
              // A second delivery of the same authorized request lands on the child the first one made: no second copy
              // of the messages, no second change on the feed. Only a child of this exact source cut is reused.
              if (identity !== undefined) {
                const known = yield* store.getThread(id).pipe(
                  Effect.map(Option.some),
                  Effect.catchTag('ThreadNotFound', () => Effect.succeed(Option.none())),
                )
                if (Option.isSome(known)) {
                  const forked = known.value.forkedFrom
                  if (forked !== null && forked.threadId === source.id && forked.seq === forkedAt) return known.value
                  return yield* new ThreadsStorageFailure({
                    message: `thread ${id} already exists and is not the fork of ${source.id} at seq ${forkedAt}`,
                    hint: 'retry the fork with a new requestId; a child is reused only for the exact same source cut',
                  })
                }
              }
              const at = yield* Clock.currentTimeMillis
              const thread: Thread = {
                id,
                title: forkTitle(source.title),
                project: source.project,
                createdBy: toRef(invocation.participant),
                createdAt: at,
                updatedAt: at,
                archivedAt: null,
                forkedFrom: { threadId: source.id, seq: forkedAt },
                importedFrom: null,
              }
              const created = yield* store.createThreadWithMessages({
                thread,
                messages: kept.map(message => ({
                  id: crypto.randomUUID(),
                  thread: thread.id,
                  seq: message.seq,
                  parts: message.parts,
                  author: message.author,
                  onBehalfOf: message.onBehalfOf,
                  chain: message.chain ?? null,
                  correlationId: message.correlationId,
                  at: message.at,
                })),
              })
              return yield* publishThread(created)
            }).pipe(Semaphore.withPermit(live.writes)),
        }),
        contribute(threadsLink).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const seq = input.seq ?? null
              yield* ThreadLineage.refuseCycle(store, { thread: input.threadId, parent: input.parentId })
              yield* store.link({ thread: input.threadId, parent: input.parentId, kind: input.kind, seq, at: yield* Clock.currentTimeMillis })
              return { threadId: input.parentId, kind: input.kind, seq }
            }),
        }),
        contribute(threadsTree).impl({ name: 'sqlite', strength: 'default', run: input => ThreadLineage.tree(store, input) }),
        contribute(threadsModel).impl({ name: 'messages', strength: 'default', run: ThreadModels.report }),
        contribute(threadsReplay).impl({ name: 'messages', strength: 'default', run: ReplayIndex.read }),
        contribute(threadsDiff).impl({ name: 'sqlite', strength: 'default', run: input => ThreadLineage.diff(store, input) }),
        contribute(threadsRename).impl({
          name: 'sqlite',
          strength: 'default',
          run: input => changeThread(at => store.renameThread({ thread: input.thread, title: input.title, at })),
        }),
        // A plain chat has no folder: its file and shell tools ask the person for one instead of working in the server's
        // own folder. Selected by id, so the threads plugin needs no tools package; every other caller is untouched.
        contributeEach({
          select: operation => folderOperations.has(operation.id),
          build: () => ({
            phase: 'admit',
            name: 'plain-chat-folder',
            guard: () =>
              Effect.gen(function* () {
                const thread = (yield* CurrentInvocation).scope.thread
                if (thread === undefined) return Verdict.allow
                const found = yield* store.resolveThread(thread).pipe(Effect.option)
                return Option.isSome(found) && found.value.folder === 'none' && found.value.project === null
                  ? Verdict.deny(
                      `this thread has no folder yet: it started as a plain chat. Pick a folder for this thread: its folder chip in the web UI (page.thread.folder { project }), or \`mao threads set-project ${thread} <folder>\`; then ask again.`,
                    )
                  : Verdict.allow
              }),
          }),
        }),
        contribute(threadsSetProject).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const project = options.checkProject === undefined ? input.project : yield* options.checkProject(input.project)
              const folder = project ?? input.project
              yield* checkRemoteProject(projects, folder)
              return yield* changeThread(at => store.setProject({ thread: input.thread, project: folder, at }))
            }),
        }),
        contribute(threadsArchive).impl({
          name: 'sqlite',
          strength: 'default',
          run: input => changeThread(at => store.setArchived({ thread: input.thread, archivedAt: at, at })),
        }),
        contribute(threadsUnarchive).impl({
          name: 'sqlite',
          strength: 'default',
          run: input => changeThread(at => store.setArchived({ thread: input.thread, archivedAt: null, at })),
        }),
        contribute(threadsPurgeable).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const olderThanDays = input.olderThanDays ?? defaultPurgeDays
              const limit = input.limit ?? defaultPurgeLimit
              const before = (yield* Clock.currentTimeMillis) - olderThanDays * dayMillis
              // One extra row says whether another page exists without a COUNT.
              const rows = yield* store.archivedBefore({ before, project: input.project, limit })
              const page = rows.slice(0, limit)
              const counts = yield* store.messageCounts(page.map((thread: Thread) => thread.id))
              return {
                threads: page.map(thread => ({ thread, messages: counts.get(thread.id)?.messages ?? 0 })),
                more: rows.length > limit,
              }
            }),
        }),
        contribute(threadsPurge).impl({
          name: 'sqlite',
          strength: 'default',
          // `confirm: true` in the input is the explicit opt-in: nothing is deleted without it.
          run: input =>
            Effect.gen(function* () {
              // Sequential on purpose: each purge is one transaction, and a failure names the thread it stopped at.
              const outcomes = yield* Effect.forEach(input.threads, thread => store.purge(thread).pipe(Effect.map(result => ({ thread, result }))), {
                concurrency: 1,
              })
              const purged = outcomes.filter(outcome => outcome.result.purged).map(outcome => outcome.thread)
              const skipped = outcomes
                .filter(outcome => !outcome.result.purged)
                .map(outcome => ({ thread: outcome.thread, reason: outcome.result.known ? ('not-archived' as const) : ('not-found' as const) }))
              yield* Effect.annotateCurrentSpan({ purged: purged.length, skipped: skipped.length })
              return { purged, skipped }
            }).pipe(Effect.withSpan('threads purge'), Semaphore.withPermit(live.writes)),
        }),
        contribute(threadsHousekeeping).impl({
          name: 'sqlite',
          strength: 'default',
          run: input => Housekeeping.state({ store, config: options.housekeeping, project: input.project }),
        }),
        // No hold of its own: each plugin that owns unfinished work on a thread appends one with a finalize.
        contribute(threadsArchiveHolds).impl({ name: 'none', strength: 'default', run: () => Effect.succeed({ holds: [] }) }),

        contribute(messagesSend).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              // A storing plugin (artifacts) turns attachments into AttachmentRef parts in `prepare`; left over, nothing can store them.
              if ((input.attachments?.length ?? 0) > 0)
                return yield* new MessageAttachmentFailed({
                  message: `${input.attachments?.length} attachment(s) were not stored: no artifact store is loaded`,
                  hint: 'Enable the artifacts plugin (mao plugins enable artifacts), or send the file content as text.',
                })
              if (input.parts.length === 0)
                return yield* new InvalidInput({
                  operationId: messagesSend.id,
                  by: 'threads',
                  message: 'a message needs at least one part or attachment',
                  hint: 'Write some text, attach a file or annotate a passage before sending.',
                })
              // Provenance comes from the authenticated invocation; the input has no field for it.
              const invocation = yield* CurrentInvocation
              const onBehalfOf = invocation.participant.onBehalfOf
              const appended = yield* store.appendMessage({
                id: crypto.randomUUID(),
                thread: input.thread,
                parts: input.parts,
                author: toRef(invocation.participant),
                onBehalfOf: onBehalfOf === undefined ? null : toRef(onBehalfOf),
                chain: onBehalfOf === undefined ? null : delegationChain(onBehalfOf).map(toRef),
                correlationId: invocation.correlationId,
                at: yield* Clock.currentTimeMillis,
              })
              yield* live.bus.publish(messagesTopic, appended.message)
              yield* live.bus.publish(threadsTopic, appended.thread)
              return appended.message
            }).pipe(Semaphore.withPermit(live.writes)),
        }),
        contribute(messagesList).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              yield* store.getThread(input.thread)
              const limit = input.limit ?? defaultPageSize
              // One extra row says whether another page exists without a COUNT.
              const rows = yield* store.listMessages({
                thread: input.thread,
                cursor: input.cursor,
                order: input.order ?? 'asc',
                limit: limit + 1,
                correlationId: input.correlationId,
              })
              const messages = rows.slice(0, limit)
              const last = messages.at(-1)
              return { messages, next: rows.length > limit && last ? last.seq : null }
            }),
        }),
        contribute(messagesWatch).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Stream.unwrap(
              Effect.gen(function* () {
                // Subscribe before reading the snapshot: a message committed before the read is in the snapshot and its
                // delta is dropped by seq; one committed after is only a delta.
                const changes = yield* live.bus.subscribe(messagesTopic)
                yield* store.getThread(input.thread)
                const after = input.cursor ?? 0
                // A bounded open reads the newest page only: `desc` from the thread's end, reversed to seq ascending so
                // every reader still sees one page in the same order. The extra row is the one *below* the page, which
                // says whether anything older exists without a `COUNT`.
                const tail = input.tail
                const page =
                  tail === undefined
                    ? { messages: yield* store.listMessages({ thread: input.thread, cursor: after, order: 'asc', limit: -1 }), earlier: undefined }
                    : yield* Effect.map(store.latestMessages({ thread: input.thread, after, limit: tail + 1 }), rows => {
                        const kept = rows.slice(0, tail).toReversed()
                        return { messages: kept, earlier: rows.length > tail ? (kept[0]?.seq ?? null) : null }
                      })
                const messages = page.messages
                const cursor = Math.max(after, messages.at(-1)?.seq ?? 0)
                const invocation = yield* CurrentInvocation
                const watcherId = crypto.randomUUID()
                yield* Effect.acquireRelease(
                  Effect.sync(() => live.presence.watch(input.thread, { watcherId, participant: toRef(invocation.participant) })),
                  () => Effect.sync(() => live.presence.unwatch(input.thread, watcherId)),
                )
                // A seq jump means messages this process never saw (another process wrote to the same database without a
                // shared bus) and a `Lagged` means the bus dropped some for this slow watcher: either way, read them from
                // the store after the last delivered seq, so deltas stay contiguous and a resume cursor never skips one.
                const deltas = changes.pipe(
                  Stream.filter(delivery => delivery._tag === 'Lagged' || delivery.value.thread === input.thread),
                  Stream.mapAccumEffect(
                    () => cursor,
                    (last, delivery): Effect.Effect<readonly [number, ReadonlyArray<Message>], ThreadsStorageFailure> => {
                      if (delivery._tag === 'Lagged')
                        return Effect.map(store.listMessages({ thread: input.thread, cursor: last, order: 'asc', limit: -1 }), missed => [
                          missed.at(-1)?.seq ?? last,
                          missed,
                        ])
                      const message = delivery.value
                      if (message.seq <= last) return Effect.succeed([last, []])
                      if (message.seq === last + 1) return Effect.succeed([message.seq, [message]])
                      return Effect.map(store.listMessages({ thread: input.thread, cursor: last, order: 'asc', limit: message.seq - last }), missed => [
                        missed.at(-1)?.seq ?? last,
                        missed,
                      ])
                    },
                  ),
                  Stream.map((message): MessagesEvent => ({ _tag: 'Delta', message, cursor: message.seq })),
                )
                const snapshot: MessagesEvent =
                  page.earlier === undefined
                    ? { _tag: 'Snapshot', thread: input.thread, messages, cursor }
                    : { _tag: 'Snapshot', thread: input.thread, messages, cursor, earlier: page.earlier }
                return Stream.concat(Stream.succeed(snapshot), deltas)
              }),
            ),
        }),

        contribute(presenceGet).impl({
          name: 'actor',
          strength: 'default',
          run: input => Effect.map(store.getThread(input.thread), () => live.presence.read(input.thread)),
        }),
      ]
    }),
  })
